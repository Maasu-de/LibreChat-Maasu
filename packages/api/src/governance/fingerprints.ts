import mongoose from 'mongoose';
import { decryptV2, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { MCPGovernanceDefinitions, MCPOptions } from 'librechat-data-provider';
import type { MCPServerDocument } from '@librechat/data-schemas';
import type { ClientSession, Model } from 'mongoose';
import type { RequestHandler } from 'express';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import type { MCPDefinitionObservation } from './definitions';
import type { GovernanceMCPMutation } from './audit';
import {
  connectionDefinition,
  projectMCPConnectionDefinition,
  reconcileMCPDefinitions,
} from './definitions';
import { mutateGovernanceMCP, queueGovernanceMCPAudit } from './audit';
import { isGovernancePilotEnabled } from './mode';

function servers(): Model<MCPServerDocument> {
  return mongoose.models.MCPServer as Model<MCPServerDocument>;
}

type StoredConnection = Pick<
  MCPServerDocument,
  | '_id'
  | 'config'
  | 'governanceDefinitions'
  | 'governanceDefinitionComparisonTags'
  | 'updatedAt'
  | 'governanceInspectionSeq'
  | 'governanceAppliedInspectionSeq'
>;

async function snapshot(
  server: StoredConnection,
  decrypted?: MCPOptions,
): Promise<MCPGovernanceDefinitions> {
  if (server.governanceDefinitions) return server.governanceDefinitions;
  // Connections saved before issue #268 have no snapshot yet. Use the actual credentials
  // for redaction if known values also occur in the non-secret projection.
  const { apiKey, oauth } = server.config;
  const config = decrypted ?? {
    ...server.config,
    ...(apiKey?.key && { apiKey: { ...apiKey, key: await decryptV2(apiKey.key) } }),
    ...(oauth?.client_secret && {
      oauth: { ...oauth, client_secret: await decryptV2(oauth.client_secret) },
    }),
  };
  return reconcileMCPDefinitions(String(server._id), connectionDefinition(config), null)
    .definitions;
}

function managedScope() {
  const tenantId = getTenantId();
  return {
    managedByGovernance: true,
    ...(tenantId === SYSTEM_TENANT_ID ? {} : { tenantId: tenantId ?? null }),
  };
}

function managedConnection(id: string) {
  return { ...managedScope(), _id: id };
}

async function persist(
  req: ServerRequest,
  id: string,
  config: MCPOptions,
  session: ClientSession,
  observation: MCPDefinitionObservation | undefined,
  previous: MCPGovernanceDefinitions | undefined,
  appliedSeq: number,
  previousConfig: MCPOptions | undefined,
  previousTags: StoredConnection['governanceDefinitionComparisonTags'],
): Promise<MCPGovernanceDefinitions> {
  const { definition, comparison } = projectMCPConnectionDefinition(config, {
    previous: previous?.connection.definition,
    previousConfig,
    ...(observation && { instructions: observation.serverInstructions }),
  });
  const { definitions, changes, comparisonTags } = reconcileMCPDefinitions(
    id,
    definition,
    observation?.tools ?? null,
    previous,
    comparison,
    {
      previousTags,
      config,
      instructions:
        config.serverInstructions !== false && typeof config.serverInstructions !== 'string'
          ? observation?.instructions
          : undefined,
    },
  );
  await servers().updateOne(
    managedConnection(id),
    {
      $set: {
        governanceDefinitions: definitions,
        governanceDefinitionComparisonTags: comparisonTags,
        governanceAppliedInspectionSeq: appliedSeq,
      },
    },
    { session, timestamps: false },
  );
  for (const change of changes) {
    await queueGovernanceMCPAudit(req, 'mcp.definition.changed', id, 'success', session, change);
  }
  return definitions;
}

export function createMCPDefinitionMutation(
  req: ServerRequest,
  action: 'mcp.created' | 'mcp.updated',
  serverName?: string,
  closeLocalConnections?: Parameters<typeof mutateGovernanceMCP>[4],
): GovernanceMCPMutation {
  return (operation, connectionId, definitionMetadata) =>
    mutateGovernanceMCP(
      req,
      action,
      async (session, disconnect) => {
        if (!session) return operation();
        const previous = serverName
          ? await servers()
              .findOne({ ...managedScope(), serverName })
              .select('+governanceDefinitionComparisonTags')
              .session(session)
              .lean<StoredConnection>()
          : null;
        const result = await operation(session, disconnect);
        const id = typeof connectionId === 'function' ? connectionId(result) : connectionId;
        const server = await servers()
          .findOne(managedConnection(id))
          .session(session)
          .lean<StoredConnection>();
        if (!server) throw new Error('MCP connection not found');
        const metadata = definitionMetadata?.(result);
        if (!metadata) throw new Error('MCP configuration metadata is unavailable');
        await persist(
          req,
          id,
          metadata.config,
          session,
          metadata.observation,
          previous ? await snapshot(previous).catch(() => undefined) : undefined,
          server.governanceInspectionSeq ?? 0,
          previous?.config,
          previous?.governanceDefinitionComparisonTags,
        );
        return result;
      },
      connectionId,
      closeLocalConnections,
    );
}

/** Allocate before network discovery so an older result cannot overwrite a newer one across workers. */
export async function beginMCPDefinitionInspection(config: ParsedServerConfig): Promise<number> {
  if (!config.dbId || config.updatedAt == null)
    throw new Error('MCP connection revision is unavailable');
  const server = await servers()
    .findOneAndUpdate(
      { ...managedConnection(config.dbId), updatedAt: new Date(config.updatedAt) },
      { $inc: { governanceInspectionSeq: 1 } },
      { returnDocument: 'after', timestamps: false, projection: { governanceInspectionSeq: 1 } },
    )
    .lean<Pick<StoredConnection, 'governanceInspectionSeq'>>();
  if (server?.governanceInspectionSeq == null)
    throw new Error('MCP configuration changed during inspection');
  return server.governanceInspectionSeq;
}

export async function recordMCPDefinitionInspection(
  req: ServerRequest,
  config: ParsedServerConfig,
  seq: number,
  observation?: MCPDefinitionObservation,
): Promise<MCPGovernanceDefinitions> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .findOne(managedConnection(config.dbId!))
          .select('+governanceDefinitionComparisonTags')
          .session(session)
          .lean<StoredConnection>();
        if (!server || server.updatedAt?.getTime() !== config.updatedAt) {
          throw new Error('MCP configuration changed during inspection');
        }
        const previous = await snapshot(server, config);
        const current =
          observation && seq > (server.governanceAppliedInspectionSeq ?? 0)
            ? await persist(
                req,
                String(server._id),
                config,
                session,
                observation,
                previous,
                seq,
                config,
                server.governanceDefinitionComparisonTags,
              )
            : previous;
        await queueGovernanceMCPAudit(
          req,
          'mcp.inspected',
          String(server._id),
          observation ? 'success' : 'failure',
          session,
        );
        return current;
      },
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}

export async function readMCPDefinitionSnapshot(
  connectionId: string,
): Promise<MCPGovernanceDefinitions | undefined> {
  const server = await servers().findOne(managedConnection(connectionId)).lean<StoredConnection>();
  return server ? snapshot(server) : undefined;
}

export const createMCPGovernanceDefinitionsReader =
  (isStoredRemote: (config: MCPOptions) => boolean): RequestHandler<{ connectionId?: string }> =>
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { connectionId } = req.params;
    if (!isGovernancePilotEnabled() || (connectionId && !/^[a-f0-9]{24}$/i.test(connectionId))) {
      res.sendStatus(404);
      return;
    }
    try {
      const scope = { managedByGovernance: true, tenantId: getTenantId() ?? null };
      if (!connectionId) {
        const configured = await servers().find(scope).select('_id config').sort('_id').lean();
        res.json({
          connectionIds: configured
            .filter((server) => isStoredRemote(server.config))
            .map((server) => String(server._id)),
        });
        return;
      }
      const server = await servers()
        .findOne({ ...scope, _id: connectionId })
        .lean<StoredConnection>();
      if (!server || !isStoredRemote(server.config)) {
        res.sendStatus(404);
        return;
      }
      res.json(await snapshot(server));
    } catch {
      res.status(503).json({ message: 'MCP governance definitions are unavailable' });
    }
  };
