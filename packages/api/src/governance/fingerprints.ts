import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { decryptV2, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { MCPGovernanceDefinitions, MCPOptions } from 'librechat-data-provider';
import type {
  MCPDefinitionComparisonTags,
  MCPGovernanceToolRecord,
  MCPServerDocument,
} from '@librechat/data-schemas';
import type { ClientSession, Model } from 'mongoose';
import type { RequestHandler } from 'express';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import { isPreAuthTenantId } from '~/middleware/preAuthTenant';
import { MCPConnectionNotFoundError } from '~/mcp/errors';
import type { MCPDefinitionObservation } from './definitions';
import type { GovernanceMCPMutation } from './audit';
import {
  connectionDefinition,
  currentMCPToolFingerprintParts,
  reconcileMCPDefinitions,
  sameMCPDiscoveryConfig,
  safeMCPDefinitionSnapshot,
} from './definitions';
import { mutateGovernanceMCP, queueGovernanceMCPAudit } from './audit';
import { isGovernancePilotEnabled } from './mode';

function tools(): Model<MCPGovernanceToolRecord> {
  return mongoose.models.MCPGovernanceTool as Model<MCPGovernanceToolRecord>;
}

function servers(): Model<MCPServerDocument> {
  return mongoose.models.MCPServer as Model<MCPServerDocument>;
}

type StoredConnection = Pick<
  MCPServerDocument,
  | '_id'
  | 'config'
  | 'governanceConnectionDefinition'
  | 'governanceConnectionFingerprintParts'
  | 'governanceInstructionComparisonTag'
  | 'updatedAt'
  | 'governanceInspectionSeq'
  | 'governanceAppliedInspectionSeq'
>;

async function connectionSnapshot(server: StoredConnection, decrypted?: ParsedServerConfig) {
  if (server.governanceConnectionDefinition) return server.governanceConnectionDefinition;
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
  return reconcileMCPDefinitions(
    String(server._id),
    connectionDefinition(config),
    null,
    undefined,
    {
      config,
    },
  ).definitions.connection;
}

async function storedTools(
  id: StoredConnection['_id'],
  session: ClientSession,
  includeTags = false,
) {
  const query = tools()
    .find({ connectionId: id })
    .select('+fingerprintParts')
    .sort({ position: 1 })
    .session(session);
  if (includeTags) query.select('+comparisonTags +oauthDiscoverySources');
  return query.lean<MCPGovernanceToolRecord[]>();
}

function savedToolParts(rows: MCPGovernanceToolRecord[]) {
  return Object.fromEntries(
    rows.flatMap(({ _id, fingerprintParts }) => {
      const parts = currentMCPToolFingerprintParts(fingerprintParts);
      return parts ? [[_id, parts] as const] : [];
    }),
  );
}

async function snapshot(
  server: StoredConnection,
  session: ClientSession,
  decrypted?: ParsedServerConfig,
): Promise<MCPGovernanceDefinitions> {
  const rows = await storedTools(server._id, session);
  return safeMCPDefinitionSnapshot(
    {
      connection: await connectionSnapshot(server, decrypted),
      tools: rows.map(({ tool }) => tool),
    },
    savedToolParts(rows),
  );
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
  config: ParsedServerConfig,
  session: ClientSession,
  observation: MCPDefinitionObservation | undefined,
  previousConnection: MCPGovernanceDefinitions['connection'] | undefined,
  appliedSeq: number,
  previousConfig: ParsedServerConfig | undefined,
  previousInstructionTag: string | undefined,
  previousConnectionParts: StoredConnection['governanceConnectionFingerprintParts'],
): Promise<MCPGovernanceDefinitions> {
  const connectionId = new mongoose.Types.ObjectId(id);
  const rows = previousConnection ? await storedTools(connectionId, session, true) : [];
  const previous = previousConnection && {
    connection: previousConnection,
    tools: rows.map(({ tool }) => tool),
  };
  const previousTags: MCPDefinitionComparisonTags = {
    serverInstructions: previousInstructionTag,
    tools: Object.fromEntries(
      rows.flatMap(({ tool, comparisonTags }) =>
        comparisonTags ? [[tool.id, comparisonTags]] : [],
      ),
    ),
  };
  const unchangedConnectionFields = new Set<
    keyof MCPGovernanceDefinitions['connection']['definition']
  >();
  const definition = connectionDefinition(config, {
    previous: previous?.connection.definition,
    previousConfig,
    ...(observation && { instructions: observation.serverInstructions }),
    authorizationScope: observation?.authorizationScope,
    unchangedFields: unchangedConnectionFields,
  });
  const { definitions, changes, comparisonTags, connectionParts, toolParts } =
    reconcileMCPDefinitions(id, definition, observation?.tools ?? null, previous, {
      previousTags,
      previousConnectionParts,
      previousToolParts: savedToolParts(rows),
      unchangedConnectionFields,
      config,
      instructions:
        config.serverInstructions !== false && typeof config.serverInstructions !== 'string'
          ? observation?.instructions
          : undefined,
    });
  await servers().updateOne(
    managedConnection(id),
    {
      $set: {
        governanceConnectionDefinition: definitions.connection,
        governanceAppliedInspectionSeq: appliedSeq,
        ...(connectionParts && { governanceConnectionFingerprintParts: connectionParts }),
        ...(comparisonTags?.serverInstructions && {
          governanceInstructionComparisonTag: comparisonTags.serverInstructions,
        }),
      },
      $unset: {
        ...(!comparisonTags?.serverInstructions && { governanceInstructionComparisonTag: 1 }),
        ...(!connectionParts && { governanceConnectionFingerprintParts: 1 }),
      },
    },
    { session, timestamps: false },
  );
  const byId = new Map(rows.map((row) => [row._id, row]));
  const oauth = definition.authentication.mode === 'oauth';
  const oauthSource = req.user?.id ?? req.user?._id?.toString();
  const resetSources =
    previousConnection?.definition.authentication.mode !== 'oauth' ||
    (previousConfig != null && !sameMCPDiscoveryConfig(previousConfig, config));
  const changesToTools = definitions.tools.flatMap((tool, position) => {
    const existing = byId.get(tool.id);
    const tags = comparisonTags?.tools?.[tool.id];
    const parts = toolParts?.[tool.id];
    let oauthDiscoverySources = oauth ? existing?.oauthDiscoverySources : undefined;
    if (oauth && resetSources) oauthDiscoverySources = [];
    if (oauth && observation) {
      if (oauthSource && tool.available) {
        oauthDiscoverySources = [
          ...new Set([...(oauthDiscoverySources ?? []), oauthSource]),
        ].sort();
      } else if (!tool.available) {
        // A complete OAuth list can only withdraw this administrator's observation.
        // Older rows with no provenance are retained until a grant sees them again.
        if (oauthSource && oauthDiscoverySources != null) {
          oauthDiscoverySources = oauthDiscoverySources.filter((source) => source !== oauthSource);
          tool.available = oauthDiscoverySources.length > 0;
        } else {
          tool.available = existing?.tool.available ?? false;
        }
      }
    }
    if (
      existing &&
      isDeepStrictEqual(existing.tool, tool) &&
      isDeepStrictEqual(existing.fingerprintParts, parts) &&
      isDeepStrictEqual(existing.comparisonTags, tags) &&
      isDeepStrictEqual(existing.oauthDiscoverySources, oauthDiscoverySources)
    )
      return [];
    const replacement: MCPGovernanceToolRecord = {
      _id: tool.id,
      connectionId,
      position,
      tool,
      ...(parts && { fingerprintParts: parts }),
      ...(tags && { comparisonTags: tags }),
      ...(oauthDiscoverySources && { oauthDiscoverySources }),
    };
    return [{ replaceOne: { filter: { _id: tool.id, connectionId }, replacement, upsert: true } }];
  });
  if (changesToTools.length) {
    await tools().bulkWrite(changesToTools, { session });
  }
  for (const change of changes) {
    await queueGovernanceMCPAudit(req, 'mcp.definition.changed', id, 'success', session, change);
  }
  return definitions;
}

export function createMCPDefinitionMutation(
  req: ServerRequest,
  action: 'mcp.created' | 'mcp.updated',
  update?: {
    connectionId: string;
    inspectionSeq: number;
    closeLocalConnections: Parameters<typeof mutateGovernanceMCP>[4];
  },
): GovernanceMCPMutation {
  return (operation, connectionId, definitionMetadata) =>
    mutateGovernanceMCP(
      req,
      action,
      async (session, disconnect) => {
        if (!session) return operation();
        const previous = update
          ? await servers()
              .findOne(managedConnection(update.connectionId))
              .select('+governanceInstructionComparisonTag +governanceConnectionFingerprintParts')
              .session(session)
              .lean<StoredConnection>()
          : null;
        const result = await operation(session, disconnect);
        const id = typeof connectionId === 'function' ? connectionId(result) : connectionId;
        const server = await servers()
          .findOne(managedConnection(id))
          .session(session)
          .lean<StoredConnection>();
        if (!server || (update && id !== update.connectionId)) {
          throw new MCPConnectionNotFoundError();
        }
        const metadata = definitionMetadata?.(result);
        if (!metadata) throw new Error('MCP configuration metadata is unavailable');
        const appliedSeq = previous?.governanceAppliedInspectionSeq ?? 0;
        // A newer inspection of the old configuration cannot supersede discovery for this edit.
        const newDiscoveryConfig =
          previous && !sameMCPDiscoveryConfig(previous.config, server.config);
        const observation =
          !update || newDiscoveryConfig || update.inspectionSeq > appliedSeq
            ? metadata.observation
            : undefined;
        await persist(
          req,
          id,
          metadata.config,
          session,
          observation,
          previous ? await connectionSnapshot(previous).catch(() => undefined) : undefined,
          observation && update ? Math.max(update.inspectionSeq, appliedSeq) : appliedSeq,
          previous?.config,
          previous?.governanceInstructionComparisonTag,
          previous?.governanceConnectionFingerprintParts,
        );
        return result;
      },
      connectionId,
      update?.closeLocalConnections,
    );
}

async function reserveMCPDefinitionInspection(connectionId: string, updatedAt?: number) {
  const server = await servers()
    .findOneAndUpdate(
      {
        ...managedConnection(connectionId),
        ...(updatedAt != null && { updatedAt: new Date(updatedAt) }),
      },
      { $inc: { governanceInspectionSeq: 1 } },
      { returnDocument: 'after', timestamps: false, projection: { governanceInspectionSeq: 1 } },
    )
    .lean<Pick<StoredConnection, 'governanceInspectionSeq'>>();
  return server?.governanceInspectionSeq;
}

/** Allocate before network discovery so an older result cannot overwrite a newer one across workers. */
export async function beginMCPDefinitionInspection(config: ParsedServerConfig): Promise<number> {
  if (!config.dbId || config.updatedAt == null)
    throw new Error('MCP connection revision is unavailable');
  const sequence = await reserveMCPDefinitionInspection(config.dbId, config.updatedAt);
  if (sequence == null) throw new Error('MCP configuration changed during inspection');
  return sequence;
}

export async function beginMCPDefinitionUpdate(connectionId: string): Promise<number> {
  const sequence = await reserveMCPDefinitionInspection(connectionId);
  if (sequence == null) throw new MCPConnectionNotFoundError();
  return sequence;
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
          .select('+governanceInstructionComparisonTag +governanceConnectionFingerprintParts')
          .session(session)
          .lean<StoredConnection>();
        if (
          !server ||
          server.updatedAt?.getTime() !== config.updatedAt ||
          !sameMCPDiscoveryConfig(server.config, config)
        ) {
          throw new Error('MCP configuration changed during inspection');
        }

        const current =
          observation && seq > (server.governanceAppliedInspectionSeq ?? 0)
            ? await persist(
                req,
                String(server._id),
                config,
                session,
                observation,
                await connectionSnapshot(server, config),
                seq,
                config,
                server.governanceInstructionComparisonTag,
                server.governanceConnectionFingerprintParts,
              )
            : await snapshot(server, session, config);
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

export function deleteMCPDefinitionMutation(
  req: ServerRequest,
  closeLocalConnections: Parameters<typeof mutateGovernanceMCP>[4],
): GovernanceMCPMutation {
  return (operation, connectionId) =>
    mutateGovernanceMCP(
      req,
      'mcp.deleted',
      async (session, disconnect) => {
        const result = await operation(session, disconnect);
        if (session) {
          const id = typeof connectionId === 'function' ? connectionId(result) : connectionId;
          await tools().deleteMany({ connectionId: id }, { session });
        }
        return result;
      },
      connectionId,
      closeLocalConnections,
    );
}

async function readSnapshot(
  filter: ReturnType<typeof managedScope> & { _id: string },
  isStoredRemote?: (config: MCPOptions) => boolean,
): Promise<MCPGovernanceDefinitions | undefined> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers().findOne(filter).session(session).lean<StoredConnection>();
        if (server && (!isStoredRemote || isStoredRemote(server.config))) {
          return snapshot(server, session);
        }
      },
      { readConcern: { level: 'snapshot' }, readPreference: 'primary' },
    );
  } finally {
    await session.endSession();
  }
}

export function readMCPDefinitionSnapshot(
  connectionId: string,
): Promise<MCPGovernanceDefinitions | undefined> {
  return readSnapshot(managedConnection(connectionId));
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
    const tenantHeader = req.headers['x-tenant-id'];
    if (
      tenantHeader !== undefined &&
      (typeof tenantHeader !== 'string' || !isPreAuthTenantId(tenantHeader.trim()))
    ) {
      res.status(400).json({ message: 'Invalid X-Tenant-Id' });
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
      const current = await readSnapshot({ ...scope, _id: connectionId }, isStoredRemote);
      if (!current) {
        res.sendStatus(404);
        return;
      }
      res.json(current);
    } catch {
      res.status(503).json({ message: 'MCP governance definitions are unavailable' });
    }
  };
