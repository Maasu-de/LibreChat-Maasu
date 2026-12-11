import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';
import { z } from 'zod';
import { Constants, SystemRoles } from 'librechat-data-provider';
import { createMethods, decryptV2, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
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
import { MCPConnectionNotFoundError, MCPToolDiscoveryIncompleteError } from '~/mcp/errors';
import { isOAuthServer } from '~/mcp/utils';
import { MCPTokenStorage } from '~/mcp/oauth/tokens';
import type { MCPDefinitionObservation, MCPObservedTool } from './definitions';
import type { GovernanceMCPMutation } from './audit';
import {
  collectMCPRedactions,
  connectionDefinition,
  currentMCPToolFingerprintParts,
  fingerprintMCPGrant,
  liveOAuthToolDefinitions,
  observationComparisonTags,
  observeMCPDefinitions,
  reconcileMCPDefinitions,
  restoreMCPRedactionHistory,
  sameMCPDiscoveryConfig,
  safeMCPDefinitionSnapshot,
} from './definitions';
import { mutateGovernanceMCP, queueGovernanceMCPAudit } from './audit';
import { isGovernancePilotEnabled } from './mode';
import { retainMCPDefinitionSnapshots } from './snapshots';
import { adminInspections, recordAdminInspection } from './adminObservations';
import { isGovernanceMCPOAuthAuthorized } from './oauth';
import { readMCPRedactions, retainMCPRedactions } from './redactions';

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
  | 'governanceAdminReviewSeqs'
  | 'governanceAdminObservationId'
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
  if (includeTags) query.select('+comparisonTags');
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
  if (!server.governanceConnectionDefinition) {
    const definitions = await legacyInventory(server, decrypted);
    await retainMCPDefinitionSnapshots(server.tenantId ?? null, definitions, session);
    return definitions;
  }
  const rows = await storedTools(server._id, session);
  const definitions = safeMCPDefinitionSnapshot(
    {
      connection: server.governanceConnectionDefinition,
      tools: rows.map(({ tool }) => tool),
    },
    savedToolParts(rows),
  );
  if (definitions.tools.some((tool, index) => tool.fingerprint !== rows[index].tool.fingerprint)) {
    await retainMCPDefinitionSnapshots(server.tenantId ?? null, definitions, session);
  }
  return definitions;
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

function requireComparableInventory(connectionId: string, observation?: MCPDefinitionObservation) {
  if (!observation) return;
  const ids = new Set(observation.tools.map((tool) => tool.idForConnection(connectionId)));
  if (observation.unverifiedOAuthDestination || ids.size !== observation.tools.length) {
    throw new MCPToolDiscoveryIncompleteError();
  }
}

async function restoreObservation(
  tenantId: string | null,
  connectionId: string,
  observation: MCPDefinitionObservation,
  session?: ClientSession,
) {
  const tags = observationComparisonTags(connectionId, observation);
  const keys = Object.values(tags.tools ?? {}).flatMap((tool) => Object.values(tool));
  if (tags.serverInstructions) keys.push(tags.serverInstructions);
  const history = await readMCPRedactions(tenantId, keys, session);
  return restoreMCPRedactionHistory(connectionId, observation, tags, history);
}

async function retainObservationEvidence(
  tenantId: string | null,
  definitions: MCPGovernanceDefinitions,
  tags: MCPDefinitionComparisonTags,
  observedTools: readonly MCPObservedTool[],
  session: ClientSession,
) {
  await retainMCPDefinitionSnapshots(tenantId, definitions, session);
  await retainMCPRedactions(
    tenantId,
    collectMCPRedactions(definitions, tags, undefined, observedTools),
    session,
  );
}

/** Retain fresh caller snapshots without publishing a shared observation. */
export async function projectMCPDispatchDefinitions(
  connectionId: string,
  config: ParsedServerConfig,
  observation: MCPDefinitionObservation,
): Promise<{
  connection: MCPGovernanceDefinitions['connection'];
  tool: MCPGovernanceDefinitions['tools'][number];
}> {
  const [observed] = observation.tools;
  if (observation.unverifiedOAuthDestination || !observed || observation.tools.length !== 1) {
    throw new MCPToolDiscoveryIncompleteError();
  }
  const tenantId = getTenantId() ?? null;
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .exists({
            ...managedConnection(connectionId),
            tenantId,
          })
          .session(session);
        if (!server) throw new MCPConnectionNotFoundError();

        const id = observed.idForConnection(connectionId);
        const saved = await tools()
          .findOne({ _id: id, connectionId: server._id })
          .select('+comparisonTags')
          .session(session)
          .lean<MCPGovernanceToolRecord>();
        const restored = await restoreObservation(tenantId, connectionId, observation, session);
        const {
          definitions: { connection },
        } = reconcileMCPDefinitions(
          connectionId,
          observedConnection(config, restored, undefined, undefined),
          null,
        );
        const projected = liveOAuthToolDefinitions(
          connectionId,
          restored.tools,
          saved ? [saved.tool] : [],
          saved?.comparisonTags ? { [id]: saved.comparisonTags } : {},
        );
        const tags = observationComparisonTags(connectionId, observation);
        if (!observedInstructions(config, restored)) delete tags.serverInstructions;
        await retainObservationEvidence(
          tenantId,
          { connection, tools: projected },
          tags,
          restored.tools,
          session,
        );
        return { connection, tool: projected[0] };
      },
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}

function observedConnection(
  config: ParsedServerConfig,
  observation: MCPDefinitionObservation | undefined,
  previous: MCPGovernanceDefinitions['connection'] | undefined,
  previousConfig: StoredConnection['config'] | undefined,
) {
  return connectionDefinition(config, {
    previous: previous?.definition,
    previousConfig,
    ...(observation && { instructions: observation.serverInstructions }),
    authorizationScope: observation?.authorizationScope,
    authorizationServer: observation?.authorizationServer,
    tokenEndpoint: observation?.tokenEndpoint,
  });
}

function observedInstructions(
  config: ParsedServerConfig,
  observation: MCPDefinitionObservation | undefined,
) {
  return config.serverInstructions !== false && typeof config.serverInstructions !== 'string'
    ? observation?.instructions
    : undefined;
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
  if (previousServer?.governanceConnectionDefinition) {
    previous = {
      connection: previousServer.governanceConnectionDefinition,
      tools: rows.map(({ tool }) => tool),
    };
  } else if (previousServer) {
    // An administrator can re-enter credentials when a legacy configuration cannot be decrypted.
    previous = inspection
      ? await legacyInventory(previousServer, config)
      : await legacyInventory(previousServer).catch(() => undefined);
    if (previous) await retainMCPDefinitionSnapshots(tenantId, previous, session);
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
  const byId = new Map(rows.map((row) => [row._id, row]));
  const updateConnection = !inspection || inspection.sequence > inspection.lastAppliedSeq;
  const canUpdateTool = (toolId: string) => updateConnection || !byId.has(toolId);
  const observedIds = new Set(observation?.tools.map((tool) => tool.idForConnection(id)));
  const savedTags = rows.flatMap((row) =>
    observedIds.has(row._id) ? [] : Object.values(row.comparisonTags ?? {}),
  );
  const savedRedactions = savedTags.length
    ? await readMCPRedactions(tenantId, savedTags, session)
    : undefined;
  const { definitions, changes, comparisonTags, toolParts } = reconcileMCPDefinitions(
    id,
    updateConnection
      ? observedConnection(config, observation, previous?.connection, previousConfig)
      : previous!.connection.definition,
    observation?.tools ?? null,
    previous,
    {
      previousTags,
      previousToolParts: savedToolParts(rows),
      savedRedactions,
      canUpdateTool,
      refreshAdminAvailability: updateConnection,
      config,
      instructions: updateConnection ? observedInstructions(config, observation) : undefined,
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
        ...(!inspection && { governanceAdminObservationId: 1 }),
        ...(!inspection &&
          previousConfig &&
          !sameMCPDiscoveryConfig(previousConfig, config) && {
            governanceOAuthInspectionSeqs: 1,
          }),
      },
    },
    { session, timestamps: false },
  );
  const changesToTools = definitions.tools.flatMap((tool, position) => {
    const existing = byId.get(tool.id);
    const tags = comparisonTags?.tools?.[tool.id];
    const parts = toolParts?.[tool.id];
    if (
      existing &&
      isDeepStrictEqual(existing.tool, tool) &&
      isDeepStrictEqual(existing.fingerprintParts, parts) &&
      isDeepStrictEqual(existing.comparisonTags, tags)
    )
      return [];
    const replacement: MCPGovernanceToolRecord = {
      _id: tool.id,
      connectionId,
      position,
      tool,
      ...(parts && { fingerprintParts: parts }),
      ...(tags && { comparisonTags: tags }),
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
  const maskedDefinitions = {
    connection: definitions.connection,
    tools: definitions.tools.filter(
      (tool) =>
        canUpdateTool(tool.id) &&
        (observedIds.has(tool.id) ||
          !isDeepStrictEqual(byId.get(tool.id)?.tool.definition, tool.definition)),
    ),
  };
  await retainMCPRedactions(
    tenantId,
    collectMCPRedactions(
      maskedDefinitions,
      comparisonTags && {
        ...comparisonTags,
        serverInstructions: observedInstructions(config, observation)
          ? comparisonTags.serverInstructions
          : undefined,
      },
      toolParts,
    ),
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
        const discovered =
          !update || newDiscoveryConfig || update.inspectionSeq > appliedSeq
            ? metadata.observation
            : undefined;
        requireComparableInventory(id, discovered);
        const observation = discovered
          ? await restoreObservation(server.tenantId ?? null, id, discovered, session)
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
  discovered?: MCPDefinitionObservation,
  includeLiveTools = false,
): Promise<{
  governance: MCPGovernanceDefinitions;
  liveGovernance?: MCPGovernanceDefinitions;
  superseded?: boolean;
  adminObservationId?: string;
}> {
  requireComparableInventory(config.dbId!, discovered);
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .findOne(managedConnection(config.dbId!))
          .select(
            '+governanceInstructionComparisonTag +governanceOAuthInspectionSeqs +governanceAdminObservationId +governanceAdminReviewSeqs',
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

        const observation = discovered
          ? await restoreObservation(
              server.tenantId ?? null,
              String(server._id),
              discovered,
              session,
            )
          : undefined;
        const lastAppliedSeq = server.governanceAppliedInspectionSeq ?? 0;
        const oauthContext = oauthDiscoveryContext(req, config, observation);
        const lastComparableSeq = oauthContext
          ? (server.governanceOAuthInspectionSeqs?.[oauthContext] ?? 0)
          : lastAppliedSeq;
        const applies = observation != null && seq > lastComparableSeq;
        const retainLateObservation = seq < lastAppliedSeq;
        const governance =
          observation && (applies || retainLateObservation)
            ? await persist(
                req,
                String(server._id),
                server.tenantId ?? null,
                config,
                session,
                observation,
                server,
                Math.max(seq, lastAppliedSeq),
                { sequence: seq, lastAppliedSeq, oauthContext: applies ? oauthContext : undefined },
              )
            : await snapshot(server, session, config);
        let adminObservationId: string | undefined;
        const issuer = req.user?.openidIssuer;
        const userId = req.user?.openidId;
        const reviewer =
          issuer && userId
            ? createHash('sha256')
                .update(JSON.stringify([issuer, userId]))
                .digest('hex')
            : undefined;
        const newerForReviewer =
          reviewer != null && seq > (server.governanceAdminReviewSeqs?.[reviewer] ?? 0);
        const publishReview = applies && seq > lastAppliedSeq && (!reviewer || newerForReviewer);
        const recordFailedReview = !observation && newerForReviewer;
        if (publishReview || recordFailedReview) {
          if (publishReview) {
            adminObservationId = await recordAdminInspection(
              req,
              server.tenantId ?? null,
              config,
              observation,
              governance,
              session,
            );
          }
          const currentId = server.governanceAdminObservationId;
          const priorOwned =
            recordFailedReview && currentId
              ? await adminInspections().findOne(
                  {
                    _id: currentId,
                    tenantId: server.tenantId ?? null,
                    'administrator.issuer': issuer,
                    'administrator.user_id': userId,
                  },
                  { session },
                )
              : null;
          const invalidate = !adminObservationId && (publishReview || priorOwned != null);
          await servers().updateOne(
            managedConnection(String(server._id)),
            {
              ...(reviewer && { $max: { [`governanceAdminReviewSeqs.${reviewer}`]: seq } }),
              ...(adminObservationId && {
                $set: { governanceAdminObservationId: adminObservationId },
              }),
              ...(invalidate && { $unset: { governanceAdminObservationId: 1 } }),
            },
            { session, timestamps: false },
          );
        }
        await queueGovernanceMCPAudit(
          req,
          'mcp.inspected',
          String(server._id),
          observation ? 'success' : 'failure',
          session,
        );
        const showLiveTools = includeLiveTools && !config.apiKey && isOAuthServer(config);
        if (!observation || (!showLiveTools && !retainLateObservation)) {
          return { governance, adminObservationId };
        }
        const rows = await storedTools(server._id, session, true);
        const tags = Object.fromEntries(
          rows.map(({ _id, comparisonTags }) => [_id, comparisonTags]),
        );
        const liveTools = liveOAuthToolDefinitions(
          String(server._id),
          observation.tools,
          governance.tools,
          tags,
        );
        let liveConnection = governance.connection;
        if (retainLateObservation) {
          const { definitions } = reconcileMCPDefinitions(
            String(server._id),
            observedConnection(config, observation, governance.connection, server.config),
            null,
            { connection: governance.connection, tools: [] },
            {
              previousTags: { serverInstructions: server.governanceInstructionComparisonTag },
              instructions: observedInstructions(config, observation),
            },
          );
          liveConnection = definitions.connection;
          const lateTags = observationComparisonTags(String(server._id), observation);
          if (!observedInstructions(config, observation)) delete lateTags.serverInstructions;
          await retainObservationEvidence(
            server.tenantId ?? null,
            { connection: liveConnection, tools: liveTools },
            lateTags,
            observation.tools,
            session,
          );
        }
        if (showLiveTools && oauthContext && seq < lastComparableSeq) {
          return { governance, superseded: true };
        }
        return {
          governance,
          ...(showLiveTools && {
            liveGovernance: { connection: liveConnection, tools: liveTools },
          }),
          adminObservationId,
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
): Promise<{ definitions: MCPGovernanceDefinitions; adminObservationId?: string } | undefined> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .findOne(filter)
          .select('+governanceAdminObservationId')
          .session(session)
          .lean<StoredConnection>();
        if (server && (!isStoredRemote || isStoredRemote(server.config))) {
          return {
            definitions: await snapshot(server, session),
            adminObservationId: server.governanceAdminObservationId,
          };
        }
      },
      { readConcern: { level: 'snapshot' }, readPreference: 'primary' },
    );
  } finally {
    await session.endSession();
  }
}

export async function readMCPDefinitionSnapshot(
  connectionId: string,
): Promise<MCPGovernanceDefinitions | undefined> {
  return (await readSnapshot(managedConnection(connectionId)))?.definitions;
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
      if (current.adminObservationId) {
        res.set('X-MCP-Admin-Observation-Id', current.adminObservationId);
      }
      res.json(current.definitions);
    } catch {
      res.status(503).json({ message: 'MCP governance definitions are unavailable' });
    }
  };

const reviewReference = z.object({
  administrator: z.object({
    issuer: z.string().url().max(2048),
    user_id: z.string().min(1).max(512),
  }),
  kind: z.enum(['MCP_CONNECTION', 'MCP_TOOL']),
  resource_id: z.string().regex(/^(?:[a-f0-9]{24}|[a-f0-9]{64})$/),
  fingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  observation_id: z.string().uuid(),
});

export const createMCPAdminReviewReader =
  (
    allowsCurrentRouting: (
      config: MCPOptions,
      connection: MCPGovernanceDefinitions['connection']['definition'],
      administrator: { userId: string; role: string },
    ) => Promise<boolean>,
  ): RequestHandler =>
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isGovernancePilotEnabled()) {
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
    const parsed = reviewReference.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid MCP review reference' });
      return;
    }
    const { administrator, kind, resource_id, fingerprint, observation_id } = parsed.data;
    const tenantId = getTenantId() ?? null;
    const resource = { tenant_id: tenantId, kind, resource_id };
    const unavailable = (reason: 'MISSING' | 'STALE' | 'UNAVAILABLE' | 'UNVERIFIED') => ({
      status: 'UNAVAILABLE',
      resource,
      reason,
    });
    const scope = {
      tenantId,
      'administrator.issuer': administrator.issuer,
      'administrator.user_id': administrator.user_id,
    };
    const session = await mongoose.startSession();
    try {
      const result = await session.withTransaction(
        async () => {
          const inspections = adminInspections();
          const displayed = await inspections.findOne(
            { ...scope, _id: observation_id },
            { session },
          );
          const displayedFingerprint =
            kind === 'MCP_CONNECTION'
              ? displayed?.connectionId === resource_id && displayed.connectionFingerprint
              : displayed?.toolFingerprints[resource_id];
          if (
            !displayed ||
            !displayedFingerprint ||
            `sha256:${displayedFingerprint}` !== fingerprint
          ) {
            return unavailable('MISSING');
          }
          const server = await servers()
            .findOne({ managedByGovernance: true, tenantId, _id: displayed.connectionId })
            .select('+governanceAdminObservationId')
            .session(session)
            .lean<StoredConnection>();
          if (!server) return unavailable('MISSING');
          const currentId = server.governanceAdminObservationId;
          if (!currentId) return unavailable('STALE');
          const current =
            currentId === observation_id
              ? displayed
              : await inspections.findOne(
                  { ...scope, connectionId: displayed.connectionId, _id: currentId },
                  { session },
                );
          if (!current || server.updatedAt?.getTime() !== current.configUpdatedAt) {
            return unavailable('STALE');
          }
          const actor = await mongoose.models.User.findOne({
            _id: current.libreChatUserId,
            openidIssuer: administrator.issuer,
            openidId: administrator.user_id,
          })
            .select('role')
            .session(session)
            .lean<{ role: string }>();
          const definitions = await snapshot(server, session);
          if (
            actor?.role !== SystemRoles.GOVERNANCE_ADMIN ||
            !(await allowsCurrentRouting(server.config, definitions.connection.definition, {
              userId: current.libreChatUserId,
              role: actor.role,
            }))
          ) {
            return unavailable('STALE');
          }
          if (current.grant) {
            const { binding, generation, fingerprint: grantFingerprint } = current.grant;
            const authorized = await isGovernanceMCPOAuthAuthorized(
              current.libreChatUserId,
              current.connectionId,
              binding,
              generation,
              session,
            );
            if (!authorized || !grantFingerprint) return unavailable('STALE');
            const { findToken } = createMethods(mongoose);
            const grant = await MCPTokenStorage.getStoredGrant({
              userId: current.libreChatUserId,
              serverName: server.serverName,
              binding,
              findToken: (query) => findToken(query, { session }),
            });
            if (!grant || fingerprintMCPGrant(generation, grant.scope) !== grantFingerprint) {
              return unavailable('STALE');
            }
          }
          const entry =
            kind === 'MCP_CONNECTION'
              ? definitions.connection
              : definitions.tools.find((tool) => tool.id === resource_id);
          if (!entry?.available) return unavailable('UNAVAILABLE');
          if ('hasUnverifiedSchemaReferences' in entry && entry.hasUnverifiedSchemaReferences) {
            return unavailable('UNVERIFIED');
          }
          const recordedFingerprint =
            kind === 'MCP_CONNECTION'
              ? current.connectionFingerprint
              : current.toolFingerprints[resource_id];
          if (recordedFingerprint !== entry.fingerprint) return unavailable('STALE');
          const currentFingerprint = `sha256:${entry.fingerprint}`;
          if (currentId === observation_id && currentFingerprint === fingerprint) {
            return { status: 'MATCHED', reference: { ...resource, observation_id, fingerprint } };
          }
          return {
            status: 'CHANGED',
            current: {
              observation_id: currentId,
              verified: true,
              observation: {
                available: true,
                snapshot: {
                  kind,
                  resource_id,
                  fingerprint: currentFingerprint,
                  definition: entry.definition,
                },
              },
            },
          };
        },
        { readConcern: { level: 'snapshot' }, readPreference: 'primary' },
      );
      res.json(result);
    } catch {
      res.status(503).json({ message: 'MCP administrator observations are unavailable' });
    } finally {
      await session.endSession();
    }
  };
