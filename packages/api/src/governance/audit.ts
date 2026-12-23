import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { MCPProviderRevocation } from 'librechat-data-provider';
import type { IGroup, IUser } from '@librechat/data-schemas';
import type { ClientSession } from 'mongoose';
import type { MCPDefinitionChange, MCPDefinitionObservation } from './definitions';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import type { MCPDispatchDenial } from './access';
import { getGovernedMCPTenant } from './authorization';
import { isGovernancePilotEnabled } from './mode';
import { canonicalTenantId, pseudonymizeUserId } from './subjects';

export type GroupMutationAction =
  | 'group.created'
  | 'group.updated'
  | 'group.deleted'
  | 'membership.added'
  | 'membership.removed';

export type MCPAuditAction =
  | 'mcp.created'
  | 'mcp.updated'
  | 'mcp.deleted'
  | 'mcp.inspected'
  | 'mcp.definition.changed'
  | 'mcp.oauth.authorized'
  | 'mcp.oauth.cancelled'
  | 'mcp.oauth.revoked'
  | 'mcp.oauth.disconnected_locally'
  | 'mcp.oauth.provider_revocation';

type GroupDetails = {
  name: string;
  has_description: boolean;
  has_email: boolean;
  has_avatar: boolean;
};
type GroupField = 'name' | 'description' | 'email' | 'avatar';
const groupFields: GroupField[] = ['name', 'description', 'email', 'avatar'];
const groupDetails = (group: IGroup): GroupDetails => ({
  name: group.name,
  has_description: Boolean(group.description),
  has_email: Boolean(group.email),
  has_avatar: Boolean(group.avatar),
});

export function affectedSubjectRef(userId: string): string {
  const secret = process.env.USAGE_PSEUDONYMIZATION_SECRET;
  const tenant = process.env.PILOT_TENANT_ID;
  if (!secret || !tenant) throw new Error('Governance subject references are not configured');
  return pseudonymizeUserId(secret, tenant, userId);
}

interface AuditDeliveryState {
  _id: string;
  destinationTenant?: string | null;
  createdAt: Date;
  status?: 'pending' | 'quarantined';
  retryCount?: number;
  nextAttemptAt?: Date;
  leaseUntil?: Date;
  leaseId?: string;
  lastError?: { kind: 'http' | 'network'; status?: number };
  quarantinedAt?: Date;
}

interface GroupAuditDelivery extends AuditDeliveryState {
  kind?: 'group';
  payload: {
    mutation_id: string;
    occurred_at: string;
    action: GroupMutationAction | MCPAuditAction | MCPExecutionAction;
    outcome?: 'success' | 'failure' | MCPExecutionOutcome;
    execution?: MCPExecutionDetails;
    reason?: MCPProviderRevocation['reason'];
    http_status?: number;
    definition_change?: MCPDefinitionChange;
    actor: { issuer: string; user_id: string };
    resource:
      | {
          type: 'group';
          id: string;
          name: string;
          affected_subject_ref?: string;
          affected_subject_ref_kind?: 'user' | 'unresolved_member';
        }
      | { type: 'mcp_connection'; id: string };
    cause?: 'member_removed' | 'group_deleted';
    before?: GroupDetails;
    after?: GroupDetails;
    changed_fields?: GroupField[];
  };
}

type ChatDeletionScope =
  | { scope: 'conversation'; conversation_id: string }
  | { scope: 'all_conversations'; conversation_ids: string[] };

interface ChatDeletionDelivery extends AuditDeliveryState {
  kind: 'chat_deletion';
  payload: {
    occurred_at: string;
    outcome: 'success';
    actor: { issuer: string; user_id: string };
    resource: ChatDeletionScope & { type: 'chat_deletion'; id: string; deleted_count: number };
  };
}

type AuditDelivery = GroupAuditDelivery | ChatDeletionDelivery;
const auditKinds = ['group', 'chat_deletion'] as const;
type AuditKind = (typeof auditKinds)[number];

function outbox(kind: AuditKind) {
  if (!mongoose.connection.db) throw new Error('Governance audit database unavailable');
  return mongoose.connection.db.collection<AuditDelivery>(`governance_${kind}_audit_outbox`);
}

const auditUrlEnv = {
  group: 'GOVERNANCE_AUDIT_URL',
  mcp: 'GOVERNANCE_MCP_AUDIT_URL',
  chat_deletion: 'GOVERNANCE_CHAT_DELETION_AUDIT_URL',
} as const;

function getGovernanceAuditUrl(kind: AuditKind | 'mcp' = 'group'): string | undefined {
  const chatDeletion = kind === 'chat_deletion';
  const explicit = process.env[auditUrlEnv[kind]]?.trim();
  const groupUrl = chatDeletion ? process.env.GOVERNANCE_AUDIT_URL?.trim() : undefined;
  const configured = explicit || groupUrl || process.env.GOVERNANCE_API_BASE_URL?.trim();
  if (!configured) return;
  try {
    const url = new URL(configured);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return;
    if (explicit) return url.href;

    const path = url.pathname.replace(/\/+$/, '');
    const suffix = groupUrl ? /\/group-audit$/ : /\/v1$/;
    if (!suffix.test(path)) return;
    const route = chatDeletion ? 'chat-deletion-audit' : `${kind}-audit`;
    url.pathname = path.replace(suffix, groupUrl ? `/${route}` : `/api/v1/internal/${route}`);
    return url.href;
  } catch {
    return;
  }
}

export function isGovernanceGroupAuditConfigured(req: ServerRequest): boolean {
  return (
    !isGovernancePilotEnabled() ||
    Boolean(
      getGovernanceAuditUrl() &&
        process.env.LIBRECHAT_SERVICE_CREDENTIAL &&
        process.env.USAGE_PSEUDONYMIZATION_SECRET &&
        canonicalTenantId(process.env.PILOT_TENANT_ID) &&
        req.user?.openidIssuer &&
        req.user.openidId,
    )
  );
}

export function isGovernanceMCPAuditConfigured(req: ServerRequest): boolean {
  return (
    !isGovernancePilotEnabled() ||
    Boolean(
      getGovernanceAuditUrl('mcp') &&
        process.env.LIBRECHAT_SERVICE_CREDENTIAL &&
        req.user?.openidIssuer &&
        req.user.openidId,
    )
  );
}

export async function queueGovernanceMCPAudit(
  req: ServerRequest,
  action: MCPAuditAction,
  connectionId: string,
  outcome: 'success' | 'failure' = 'success',
  session?: ClientSession,
  details?: MCPProviderRevocation | MCPDefinitionChange,
): Promise<void> {
  if (!isGovernancePilotEnabled()) return;
  const actor = req.user;
  if (!isGovernanceMCPAuditConfigured(req) || !actor?.openidIssuer || !actor.openidId) {
    throw new Error('Governance MCP audit is not configured');
  }
  if (!/^[a-fA-F0-9]{24}$/.test(connectionId)) {
    throw new Error('Invalid MCP connection identifier');
  }
  const change = details && 'changed_fields' in details ? details : undefined;
  const provider = details && 'outcome' in details ? details : undefined;
  const occurredAt = new Date();
  const id = randomUUID();
  await outbox('group').insertOne(
    {
      _id: id,
      createdAt: occurredAt,
      status: 'pending',
      retryCount: 0,
      nextAttemptAt: occurredAt,
      payload: {
        mutation_id: id,
        occurred_at: occurredAt.toISOString(),
        action,
        outcome,
        ...(provider?.reason && { reason: provider.reason }),
        ...(provider?.http_status && { http_status: provider.http_status }),
        ...(change && { definition_change: change }),
        actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
        resource: { type: 'mcp_connection', id: connectionId },
      },
    },
    { session },
  );
}

type MCPExecutionAction =
  | 'mcp.policy.decided'
  | 'mcp.result.decided'
  | 'mcp.execution.attempted'
  | 'mcp.execution.completed';
type MCPExecutionOutcome = 'SUCCESS' | 'FAILURE' | 'UNKNOWN' | 'NOT_EXECUTED';

export interface MCPExecutionDetails {
  tool_id: string;
  call_id: string;
  policy: { id: string; version: number } | null;
  decision: 'ALLOWED' | 'DENIED' | 'CONFIRMATION_REQUIRED';
  conversation_id?: string;
  run_id?: string;
  denial?: Pick<MCPDispatchDenial, 'reason' | 'resource'>;
  approval_status?: 'INVALID' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';
  result_transfer?: {
    model_id: string;
    tier?: 'S1' | 'S2';
    status:
      | 'AUTHORIZED'
      | 'DENIED'
      | 'UNAVAILABLE'
      | 'UNSUPPORTED'
      | 'CANCELLED'
      | 'REJECTED'
      | 'EXPIRED'
      | 'INVALID';
  };
}

interface PendingExecution {
  events: GroupAuditDelivery[];
  write?: Promise<void>;
}

const pendingExecutions = new Map<string, PendingExecution>();
const maxPendingExecutions = 1000;

interface MCPExecutionAudit {
  record(
    action: MCPExecutionAction,
    execution: MCPExecutionDetails,
    outcome?: MCPExecutionOutcome,
  ): void;
  persist(): Promise<void>;
  flush(): Promise<void>;
}

export function createGovernanceMCPExecutionAudit(
  actor: IUser,
  connectionId: string,
  callId: string,
): MCPExecutionAudit {
  const tenant = getGovernedMCPTenant(actor);
  const destinationTenant = process.env.PILOT_TENANT_ID ?? null;
  const issuer = actor.openidIssuer;
  const userId = actor.openidId;
  if (
    !getGovernanceAuditUrl('mcp') ||
    !process.env.LIBRECHAT_SERVICE_CREDENTIAL ||
    !issuer ||
    !userId ||
    (tenant !== null && tenant !== destinationTenant) ||
    pendingExecutions.size >= maxPendingExecutions
  ) {
    throw new Error('Governance MCP audit is unavailable');
  }
  outbox('group');
  const pending: PendingExecution = { events: [] };
  pendingExecutions.set(callId, pending);
  let lastRecordedAt = 0;
  return {
    record(
      action: MCPExecutionAction,
      execution: MCPExecutionDetails,
      outcome?: MCPExecutionOutcome,
    ) {
      // Keep a superseding decision ordered after admission even in the same millisecond.
      lastRecordedAt = Math.max(Date.now(), lastRecordedAt + 1);
      const occurredAt = new Date(lastRecordedAt);
      const id = randomUUID();
      pending.events.push({
        _id: id,
        destinationTenant,
        createdAt: occurredAt,
        status: 'pending',
        retryCount: 0,
        nextAttemptAt: occurredAt,
        payload: {
          mutation_id: id,
          occurred_at: occurredAt.toISOString(),
          action,
          outcome,
          execution: { ...execution },
          actor: { issuer, user_id: userId },
          resource: { type: 'mcp_connection', id: connectionId },
        },
      });
    },
    persist: () => persistMCPExecutionAudit(callId, pending),
    flush: () => flushMCPExecutionAudit(callId, pending),
  };
}

async function persistMCPExecutionAudit(callId: string, pending: PendingExecution): Promise<void> {
  // Wait for any earlier batch and then include every event present at entry.
  const last = pending.events[pending.events.length - 1];
  while (last && pending.events.includes(last)) {
    pending.write ??= writeMCPExecutionAudit(callId, pending).finally(() => {
      pending.write = undefined;
    });
    await pending.write;
  }
}

async function flushMCPExecutionAudit(callId: string, pending: PendingExecution): Promise<void> {
  try {
    await persistMCPExecutionAudit(callId, pending);
  } catch {
    logger.warn('[Governance MCP] Execution audit enqueue pending');
  }
}

async function writeMCPExecutionAudit(callId: string, pending: PendingExecution): Promise<void> {
  const queued = [...pending.events];
  await outbox('group').bulkWrite(
    queued.map((event) => ({
      updateOne: { filter: { _id: event._id }, update: { $setOnInsert: event }, upsert: true },
    })),
    { writeConcern: { w: 'majority' } },
  );
  pending.events.splice(0, queued.length);
  const lastAction = queued[queued.length - 1]?.payload.action;
  if (lastAction === 'mcp.execution.completed' || lastAction === 'mcp.result.decided') {
    pendingExecutions.delete(callId);
  }
}

export type RecordLocalMCPDisconnect = (connectionId: string, owners: string[]) => Promise<void>;

type CloseLocalMCPConnections = (owners: string[]) => Promise<void>;

type GovernedMCPWrite<T> = (
  session?: ClientSession,
  recordLocalDisconnect?: RecordLocalMCPDisconnect,
) => Promise<T>;

export type GovernanceMCPMutation = <T>(
  operation: GovernedMCPWrite<T>,
  connectionId: string | ((result: T) => string),
  definitionMetadata?: (result: T) => {
    config: ParsedServerConfig;
    observation?: MCPDefinitionObservation;
  },
) => Promise<T>;

/** Commit connection state and its durable audit delivery in the same transaction. */
export async function mutateGovernanceMCP<T>(
  req: ServerRequest,
  action: MCPAuditAction,
  operation: GovernedMCPWrite<T>,
  connectionId: string | ((result: T) => string),
  closeLocalConnections?: CloseLocalMCPConnections,
): Promise<T> {
  if (!isGovernancePilotEnabled()) return operation();
  if (!isGovernanceMCPAuditConfigured(req)) {
    throw new Error('Governance MCP audit is not configured');
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const session = await mongoose.startSession();
    try {
      const committed = await session.withTransaction(
        async () => {
          let disconnectedOwners: string[] = [];
          const result = await operation(session, async (id, owners) => {
            disconnectedOwners = owners;
            await queueGovernanceMCPAudit(
              req,
              'mcp.oauth.disconnected_locally',
              id,
              'success',
              session,
            );
            await queueGovernanceMCPAudit(
              req,
              'mcp.oauth.provider_revocation',
              id,
              'failure',
              session,
              {
                outcome: 'failure',
                reason: 'not_attempted',
              },
            );
          });
          const id = typeof connectionId === 'function' ? connectionId(result) : connectionId;
          await queueGovernanceMCPAudit(req, action, id, 'success', session);
          return { result, disconnectedOwners };
        },
        { writeConcern: { w: 'majority' } },
      );
      if (committed.disconnectedOwners.length && closeLocalConnections) {
        try {
          await closeLocalConnections(committed.disconnectedOwners);
        } catch {
          logger.warn('[Governance MCP] Committed connection cleanup could not close all sessions');
        }
      }
      return committed.result;
    } catch (error) {
      if (
        action !== 'mcp.created' ||
        !(error instanceof mongoose.mongo.MongoServerError) ||
        error.code !== 11000 ||
        error.keyPattern?.serverName !== 1 ||
        attempt === 4
      )
        throw error;
    } finally {
      await session.endSession();
    }
  }
  throw new Error('MCP connection creation could not be completed');
}

export function createGovernanceMCPMutation(
  req: ServerRequest,
  action: MCPAuditAction,
  closeLocalConnections?: CloseLocalMCPConnections,
): GovernanceMCPMutation | undefined {
  if (!isGovernancePilotEnabled()) return;
  return (operation, connectionId) =>
    mutateGovernanceMCP(req, action, operation, connectionId, closeLocalConnections);
}

/** Failed creations use an opaque attempt reference because no connection was persisted. */
export async function recordGovernanceMCPFailure(
  req: ServerRequest,
  action: MCPAuditAction,
  connectionId?: string,
): Promise<void> {
  if (!isGovernancePilotEnabled()) return;
  try {
    const reference =
      connectionId ??
      (action === 'mcp.created' ? new mongoose.Types.ObjectId().toHexString() : undefined);
    if (!reference) return;
    await queueGovernanceMCPAudit(req, action, reference, 'failure');
  } catch {
    logger.warn('[Governance MCP] Failed operation could not be recorded');
  }
}

export function groupSessionArgs(session?: ClientSession): [] | [ClientSession] {
  return session ? [session] : [];
}

/** Commit the existing group mutation and its audit delivery atomically in MongoDB. */
export async function mutateGovernanceGroup(
  req: ServerRequest,
  action: GroupMutationAction,
  operation: (session?: ClientSession) => Promise<IGroup | null>,
  previousGroup?: (session?: ClientSession) => Promise<IGroup | null>,
  resolveMembers?: (ids: string[], session: ClientSession) => Promise<Map<string, Set<string>>>,
  inputMemberIds: readonly string[] = [],
): Promise<IGroup | null> {
  if (!isGovernancePilotEnabled()) return operation();
  const actor = req.user;
  if (!isGovernanceGroupAuditConfigured(req) || !actor?.openidIssuer || !actor.openidId) {
    throw new Error('Governance group audit is not configured');
  }
  if (inputMemberIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256)) {
    throw new Error('Invalid affected user identifier');
  }
  const identity = { issuer: actor.openidIssuer, user_id: actor.openidId };
  const session = await mongoose.startSession();
  try {
    const result = await session.withTransaction(
      async () => {
        const before = previousGroup ? await previousGroup(session) : null;
        const group = await operation(session);
        if (!group) return null;
        const oldMembers = new Set(
          (before ?? (action === 'group.deleted' ? group : null))?.memberIds ?? [],
        );
        const newMembers = new Set(action === 'group.deleted' ? [] : (group.memberIds ?? []));
        const changedFields = before
          ? groupFields.filter((field) => (before[field] ?? '') !== (group[field] ?? ''))
          : [];
        const membershipChanged =
          oldMembers.size !== newMembers.size || [...oldMembers].some((id) => !newMembers.has(id));
        const resolved =
          membershipChanged && resolveMembers
            ? await resolveMembers([...new Set([...oldMembers, ...newMembers])], session)
            : new Map<string, Set<string>>();
        const resolvedSubjects = new Set([...resolved.values()].flatMap((ids) => [...ids]));
        const subjects = (members: Set<string>): Set<string> =>
          new Set([...members].flatMap((id) => [...(resolved.get(id) ?? [id])]));
        const previousSubjects = subjects(oldMembers);
        const currentSubjects = subjects(newMembers);
        const events: { action: GroupMutationAction; userId?: string }[] = [];
        if (
          action === 'group.created' ||
          action === 'group.deleted' ||
          (action === 'group.updated' && changedFields.length)
        )
          events.push({ action });
        for (const userId of currentSubjects) {
          if (!previousSubjects.has(userId)) events.push({ action: 'membership.added', userId });
        }
        for (const userId of previousSubjects) {
          if (!currentSubjects.has(userId)) events.push({ action: 'membership.removed', userId });
        }
        if (!events.length) return group;
        const occurredAt = new Date();
        const deliveries: GroupAuditDelivery[] = events.map((event) => {
          const id = randomUUID();
          return {
            _id: id,
            createdAt: occurredAt,
            status: 'pending',
            retryCount: 0,
            nextAttemptAt: occurredAt,
            payload: {
              mutation_id: id,
              occurred_at: occurredAt.toISOString(),
              action: event.action,
              outcome: 'success',
              actor: identity,
              ...(event.action === 'membership.removed'
                ? {
                    cause:
                      action === 'group.deleted'
                        ? ('group_deleted' as const)
                        : ('member_removed' as const),
                  }
                : {}),
              ...(event.action === 'group.updated' && before
                ? {
                    before: groupDetails(before),
                    after: groupDetails(group),
                    changed_fields: changedFields,
                  }
                : {}),
              resource: {
                type: 'group',
                id: group._id.toString(),
                name: group.name,
                ...(event.userId
                  ? {
                      affected_subject_ref: affectedSubjectRef(event.userId),
                      affected_subject_ref_kind: resolvedSubjects.has(event.userId)
                        ? ('user' as const)
                        : ('unresolved_member' as const),
                    }
                  : {}),
              },
            },
          };
        });
        await outbox('group').insertMany(deliveries, { session });
        return group;
      },
      { writeConcern: { w: 'majority' } },
    );
    return result;
  } finally {
    await session.endSession();
  }
}

export async function commitAuditedChatDeletion<T>(
  req: Pick<ServerRequest, 'user'>,
  operation: (session: ClientSession) => Promise<{
    result: T;
    resource: ChatDeletionScope;
    deletedCount: number;
  }>,
): Promise<T> {
  const actor = req.user;
  if (
    !getGovernanceAuditUrl('chat_deletion') ||
    !process.env.LIBRECHAT_SERVICE_CREDENTIAL ||
    !actor?.openidIssuer ||
    !actor.openidId
  ) {
    throw new Error('Governance chat deletion audit is not configured');
  }

  const identity = { issuer: actor.openidIssuer, user_id: actor.openidId };
  const id = randomUUID();
  const occurredAt = new Date();
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const { result, resource, deletedCount } = await operation(session);
        if (deletedCount > 0) {
          await outbox('chat_deletion').insertOne(
            {
              _id: id,
              kind: 'chat_deletion',
              createdAt: occurredAt,
              status: 'pending',
              retryCount: 0,
              nextAttemptAt: occurredAt,
              payload: {
                occurred_at: occurredAt.toISOString(),
                outcome: 'success',
                actor: identity,
                resource: { ...resource, type: 'chat_deletion', id, deleted_count: deletedCount },
              },
            },
            { session },
          );
        }
        return result;
      },
      { readPreference: 'primary', writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}

const deliveries: Partial<Record<AuditKind, Promise<void>>> = {};

const RETRY_BASE_MS = 5000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const LEASE_MS = 30000;
const lastQuarantineAlert: Record<AuditKind, number> = { group: 0, chat_deletion: 0 };

async function deliverPendingAudit(kind: AuditKind): Promise<void> {
  const endpoint = getGovernanceAuditUrl(kind);
  const credential = process.env.LIBRECHAT_SERVICE_CREDENTIAL;
  const mcpEndpoint = kind === 'group' ? getGovernanceAuditUrl('mcp') : undefined;
  if ((!endpoint && !mcpEndpoint) || !credential || mongoose.connection.readyState !== 1) return;
  if (kind === 'group') {
    for (const [callId, pending] of pendingExecutions) {
      await flushMCPExecutionAudit(callId, pending);
    }
  }
  const collection = outbox(kind);
  for (let i = 0; i < 100; i++) {
    const now = new Date();
    const leaseId = randomUUID();
    const record = await collection.findOneAndUpdate(
      {
        status: { $ne: 'quarantined' },
        $and: [
          {
            $or: [
              { destinationTenant: { $exists: false } },
              { destinationTenant: process.env.PILOT_TENANT_ID ?? null },
            ],
          },
          { $or: [{ nextAttemptAt: { $exists: false } }, { nextAttemptAt: { $lte: now } }] },
          { $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
        ],
      },
      { $set: { leaseId, leaseUntil: new Date(now.getTime() + LEASE_MS) } },
      { sort: { createdAt: 1, _id: 1 }, returnDocument: 'after' },
    );
    if (!record) break;
    const filter = { _id: record._id, leaseId };
    let status: number | undefined;
    try {
      const destination =
        record.payload.resource.type === 'mcp_connection' ? mcpEndpoint : endpoint;
      if (!destination) throw new Error('Governance audit endpoint unavailable');
      const response = await fetch(destination, {
        method: 'POST',
        redirect: kind === 'chat_deletion' ? 'manual' : 'follow',
        signal: AbortSignal.timeout(5000),
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          ...record.payload,
          occurred_at: record.payload.occurred_at ?? record.createdAt.toISOString(),
        }),
      });
      status = response.status;
      if (kind === 'chat_deletion' ? status === 204 : response.ok) {
        await collection.deleteOne(filter);
        continue;
      }
    } catch {
      // Store only a fixed error category; provider bodies and credentials stay out of the outbox.
    }
    const retryCount = (record.retryCount ?? 0) + 1;
    // An older receiver may be missing the deletion route during rollout.
    const rejected =
      status != null &&
      status >= 400 &&
      status < 500 &&
      ![408, 425, 429].includes(status) &&
      !(kind === 'chat_deletion' && status === 404);
    const lastError: NonNullable<AuditDeliveryState['lastError']> =
      status == null ? { kind: 'network' } : { kind: 'http', status };
    await collection.updateOne(filter, {
      $set: {
        status: rejected ? 'quarantined' : 'pending',
        retryCount,
        lastError,
        ...(rejected
          ? { quarantinedAt: new Date() }
          : {
              nextAttemptAt: new Date(
                Date.now() +
                  Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(retryCount - 1, 16)),
              ),
            }),
      },
      $unset: { leaseUntil: '', leaseId: '' },
    });
    if (rejected)
      logger.error('[Governance audit] Event quarantined; operator replay required', {
        mutationId: record._id,
        retryCount,
        status,
      });
  }
  if (Date.now() - lastQuarantineAlert[kind] >= 60000) {
    const quarantined = await collection.countDocuments({ status: 'quarantined' });
    if (quarantined)
      logger.error('[Governance audit] Quarantined events require replay', {
        kind,
        count: quarantined,
      });
    lastQuarantineAlert[kind] = Date.now();
  }
}

/** Operator-only recovery after correcting the rejection; preserves identity and chronology. */
export async function replayGovernanceGroupAudit(mutationIds: string[]): Promise<number> {
  if (!mutationIds.length) throw new Error('Specify quarantined mutation IDs to replay');
  const results = await Promise.all(
    auditKinds.map((kind) =>
      outbox(kind).updateMany(
        { _id: { $in: mutationIds }, status: 'quarantined' },
        {
          $set: { status: 'pending', retryCount: 0, nextAttemptAt: new Date() },
          $unset: { quarantinedAt: '', lastError: '', leaseUntil: '', leaseId: '' },
        },
      ),
    ),
  );
  return results.reduce((count, result) => count + result.modifiedCount, 0);
}

function flushAuditQueue(kind: AuditKind): Promise<void> {
  return (deliveries[kind] ??= deliverPendingAudit(kind)
    .catch(() => {
      logger.warn('[Governance audit] Delivery pending; durable events will be retried', { kind });
    })
    .finally(() => {
      delete deliveries[kind];
    }));
}

/** Retain pending events on network failures; duplicate deliveries are deduplicated by the Gateway. */
export async function flushGovernanceGroupAudit(): Promise<void> {
  await Promise.all(auditKinds.map(flushAuditQueue));
}

let worker: ReturnType<typeof setInterval> | undefined;
export function startGovernanceGroupAuditDelivery(): void {
  if (worker || !isGovernancePilotEnabled()) return;
  worker = setInterval(() => {
    void flushGovernanceGroupAudit();
  }, 5000);
  worker.unref();
}
