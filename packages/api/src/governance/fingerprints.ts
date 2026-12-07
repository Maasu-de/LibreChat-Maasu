import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { Constants } from 'librechat-data-provider';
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
import { isOAuthServer } from '~/mcp/utils';
import type { MCPDefinitionObservation } from './definitions';
import type { GovernanceMCPMutation } from './audit';
import {
  connectionDefinition,
  currentMCPToolFingerprintParts,
  liveOAuthToolDefinitions,
  observeMCPDefinitions,
  reconcileMCPDefinitions,
  sameMCPDiscoveryConfig,
  safeMCPDefinitionSnapshot,
} from './definitions';
import { mutateGovernanceMCP, queueGovernanceMCPAudit } from './audit';
import { isGovernancePilotEnabled } from './mode';
import { retainMCPDefinitionSnapshots } from './snapshots';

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
  | 'serverName'
  | 'tenantId'
  | 'governanceConnectionDefinition'
  | 'governanceInstructionComparisonTag'
  | 'updatedAt'
  | 'governanceInspectionSeq'
  | 'governanceAppliedInspectionSeq'
  | 'governanceOAuthInspectionSeqs'
>;

function oauthDiscoveryContext(
  req: ServerRequest,
  config: ParsedServerConfig,
  observation?: MCPDefinitionObservation,
): string | undefined {
  const owner = req.user?.id ?? req.user?._id?.toString();
  if (owner && !config.apiKey && isOAuthServer(config) && observation?.oauthGrant) {
    return createHash('sha256')
      .update(JSON.stringify([owner, observation.oauthGrant]))
      .digest('hex');
  }
}

async function legacyInventory(
  server: StoredConnection,
  decrypted?: ParsedServerConfig,
): Promise<MCPGovernanceDefinitions> {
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
  const legacy = server.config as ParsedServerConfig;
  const suffix = `${Constants.mcp_delimiter}${server.serverName}`;
  const names = new Set([
    ...(typeof legacy.tools === 'string' ? legacy.tools.split(', ').filter(Boolean) : []),
    ...Object.keys(legacy.toolFunctions ?? {})
      .filter((name) => name.endsWith(suffix) && name.length > suffix.length)
      .map((name) => name.slice(0, -suffix.length)),
  ]);
  // Legacy metadata identifies tools but cannot establish a complete definition.
  const observed = observeMCPDefinitions(
    [...names].map((name) => ({ name, inputSchema: { type: 'object' as const } })),
    config,
  );
  const { definitions } = reconcileMCPDefinitions(
    String(server._id),
    connectionDefinition(config),
    observed.tools,
  );
  return safeMCPDefinitionSnapshot({
    connection: definitions.connection,
    tools: definitions.tools.map((tool) => ({
      ...tool,
      unverifiedSchemaFields: ['inputSchema', 'outputSchema'],
    })),
  });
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
  if (includeTags) query.select('+comparisonTags +observedAtSeq');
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
  saved?: MCPGovernanceToolRecord[],
): Promise<MCPGovernanceDefinitions> {
  const rows = saved ?? (await storedTools(server._id, session));
  if (!server.governanceConnectionDefinition) return legacyInventory(server, decrypted);
  return safeMCPDefinitionSnapshot(
    {
      connection: server.governanceConnectionDefinition,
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
  tenantId: string | null,
  config: ParsedServerConfig,
  session: ClientSession,
  observation: MCPDefinitionObservation | undefined,
  previousServer: StoredConnection | undefined,
  appliedSeq: number,
  inspection?: { sequence: number; lastAppliedSeq: number; oauthContext?: string },
): Promise<MCPGovernanceDefinitions> {
  const connectionId = new mongoose.Types.ObjectId(id);
  const rows = previousServer ? await storedTools(connectionId, session, true) : [];
  let previous: MCPGovernanceDefinitions | undefined;
  if (previousServer) {
    const saved = snapshot(previousServer, session, inspection ? config : undefined, rows);
    // An administrator can re-enter credentials when a legacy configuration cannot be decrypted.
    previous =
      inspection || previousServer.governanceConnectionDefinition
        ? await saved
        : await saved.catch(() => undefined);
  }
  const previousConfig = previousServer?.config;
  const previousTags: MCPDefinitionComparisonTags = {
    serverInstructions: previousServer?.governanceInstructionComparisonTag,
    tools: Object.fromEntries(
      rows.flatMap(({ tool, comparisonTags }) =>
        comparisonTags ? [[tool.id, comparisonTags]] : [],
      ),
    ),
  };
  const definition = connectionDefinition(config, {
    previous: previous?.connection.definition,
    previousConfig,
    ...(observation && { instructions: observation.serverInstructions }),
    authorizationScope: observation?.authorizationScope,
    authorizationServer: observation?.authorizationServer,
    tokenEndpoint: observation?.tokenEndpoint,
  });
  const byId = new Map(rows.map((row) => [row._id, row]));
  const oauth = definition.authentication.mode === 'oauth';
  const updateConnection = !inspection || inspection.sequence > inspection.lastAppliedSeq;
  const observedSeq = inspection?.sequence ?? appliedSeq;
  const canUpdateTool = (toolId: string) => {
    const existing = byId.get(toolId);
    return (
      updateConnection ||
      !existing ||
      observedSeq >= (existing.observedAtSeq ?? inspection?.lastAppliedSeq ?? 0)
    );
  };
  const { definitions, changes, comparisonTags, toolParts } =
    reconcileMCPDefinitions(
      id,
      updateConnection ? definition : previous!.connection.definition,
      observation?.tools ?? null,
      previous,
      {
        previousTags,
        previousToolParts: savedToolParts(rows),
        canUpdateTool,
        // Administrator OAuth observations can add tools, but cannot prove global removal.
        authoritativeInventory: !oauth,
        config,
        instructions:
          updateConnection &&
          config.serverInstructions !== false &&
          typeof config.serverInstructions !== 'string'
            ? observation?.instructions
            : undefined,
      },
    );
  if (!updateConnection) definitions.connection = previous!.connection;
  await servers().updateOne(
    managedConnection(id),
    {
      $set: {
        governanceAppliedInspectionSeq: appliedSeq,
        ...(inspection?.oauthContext && {
          [`governanceOAuthInspectionSeqs.${inspection.oauthContext}`]: inspection.sequence,
        }),
        ...(updateConnection && {
          governanceConnectionDefinition: definitions.connection,
          ...(comparisonTags?.serverInstructions && {
            governanceInstructionComparisonTag: comparisonTags.serverInstructions,
          }),
        }),
      },
      $unset: {
        ...(updateConnection &&
          !comparisonTags?.serverInstructions && { governanceInstructionComparisonTag: 1 }),
        ...(updateConnection && { governanceConnectionFingerprintParts: 1 }),
        ...(!inspection &&
          previousConfig &&
          !sameMCPDiscoveryConfig(previousConfig, config) && {
            governanceOAuthInspectionSeqs: 1,
          }),
      },
    },
    { session, timestamps: false },
  );
  const observedIds = new Set(observation?.tools.map((tool) => tool.idForConnection(id)));
  const changesToTools = definitions.tools.flatMap((tool, position) => {
    const existing = byId.get(tool.id);
    const tags = comparisonTags?.tools?.[tool.id];
    const parts = toolParts?.[tool.id];
    const observed = observedIds.has(tool.id);
    let observedAtSeq = oauth ? existing?.observedAtSeq : undefined;
    if (oauth && observed && canUpdateTool(tool.id)) observedAtSeq = observedSeq;
    if (
      existing &&
      isDeepStrictEqual(existing.tool, tool) &&
      isDeepStrictEqual(existing.fingerprintParts, parts) &&
      isDeepStrictEqual(existing.comparisonTags, tags) &&
      existing.observedAtSeq === observedAtSeq
    )
      return [];
    const replacement: MCPGovernanceToolRecord = {
      _id: tool.id,
      connectionId,
      position,
      tool,
      ...(parts && { fingerprintParts: parts }),
      ...(tags && { comparisonTags: tags }),
      ...(observedAtSeq != null && { observedAtSeq }),
    };
    return [{ replaceOne: { filter: { _id: tool.id, connectionId }, replacement, upsert: true } }];
  });
  if (changesToTools.length) {
    await tools().bulkWrite(changesToTools, { session });
  }
  await retainMCPDefinitionSnapshots(
    tenantId,
    safeMCPDefinitionSnapshot(definitions, toolParts),
    session,
  );
  for (const change of changes) {
    if (!updateConnection && !change.tool_id) continue;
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
              .select('+governanceInstructionComparisonTag')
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
          server.tenantId ?? null,
          metadata.config,
          session,
          observation,
          previous ?? undefined,
          observation && update ? Math.max(update.inspectionSeq, appliedSeq) : appliedSeq,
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
  includeLiveTools = false,
): Promise<{
  governance: MCPGovernanceDefinitions;
  liveTools?: MCPGovernanceDefinitions['tools'];
}> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .findOne(managedConnection(config.dbId!))
          .select(
            '+governanceInstructionComparisonTag +governanceOAuthInspectionSeqs',
          )
          .session(session)
          .lean<StoredConnection>();
        if (
          !server ||
          server.updatedAt?.getTime() !== config.updatedAt ||
          !sameMCPDiscoveryConfig(server.config, config)
        ) {
          throw new Error('MCP configuration changed during inspection');
        }

        const lastAppliedSeq = server.governanceAppliedInspectionSeq ?? 0;
        const oauthContext = oauthDiscoveryContext(req, config, observation);
        const lastComparableSeq = oauthContext
          ? (server.governanceOAuthInspectionSeqs?.[oauthContext] ?? 0)
          : lastAppliedSeq;
        const governance =
          observation && seq > lastComparableSeq
            ? await persist(
                req,
                String(server._id),
                server.tenantId ?? null,
                config,
                session,
                observation,
                server,
                Math.max(seq, lastAppliedSeq),
                { sequence: seq, lastAppliedSeq, oauthContext },
              )
            : await snapshot(server, session, config);
        await queueGovernanceMCPAudit(
          req,
          'mcp.inspected',
          String(server._id),
          observation ? 'success' : 'failure',
          session,
        );
        if (!includeLiveTools || !observation || config.apiKey || !isOAuthServer(config)) {
          return { governance };
        }
        const rows = await storedTools(server._id, session, true);
        const tags = Object.fromEntries(
          rows.map(({ _id, comparisonTags }) => [_id, comparisonTags]),
        );
        return {
          governance,
          liveTools: liveOAuthToolDefinitions(
            String(server._id),
            observation.tools,
            governance.tools,
            tags,
            savedToolParts(rows),
          ),
        };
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
