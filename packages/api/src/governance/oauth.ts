import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import { escapeRegExp, getTenantId, logger, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { IToken } from '@librechat/data-schemas';
import type { ClientSession } from 'mongoose';
import { getTokenIdentifier } from '~/mcp/oauth/tokens';

interface Authorization {
  _id: string;
  generation: number;
  grantGeneration?: number;
  authorized?: boolean;
  binding?: string;
  publications?: number;
  committedAttempt?: string;
  cancelledAttempt?: string;
  pendingAttempt?: string;
  exchangingAttempt?: string;
}

type GrantIdentity = Pick<Authorization, '_id' | 'binding' | 'grantGeneration'>;
interface PendingRejection {
  grant: GrantIdentity;
  write?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
}

const pendingRejections = new Map<string, PendingRejection>();

function rejectionKey(grant: GrantIdentity): string {
  return JSON.stringify([grant._id, grant.binding, grant.grantGeneration]);
}

function persistGrantRejection(key: string, pending: PendingRejection): Promise<void> {
  if (pending.write) return pending.write;
  const { _id, binding, grantGeneration } = pending.grant;
  pending.write = Promise.resolve()
    .then(() =>
      authorizations().updateOne(
        { _id, authorized: true, binding, grantGeneration: grantGeneration ?? { $exists: false } },
        { $set: { authorized: false } },
        { writeConcern: { w: 'majority' } },
      ),
    )
    .then(() => {
      clearTimeout(pending.retry);
      pendingRejections.delete(key);
    })
    .catch(() => {
      if (pending.retry) return;
      logger.warn('[MCP] Rejected OAuth credential invalidation pending');
      pending.retry = setTimeout(() => {
        pending.retry = undefined;
        void persistGrantRejection(key, pending);
      }, 5000).unref();
    })
    .finally(() => {
      pending.write = undefined;
    });
  return pending.write;
}

/** Fence this generation while a failed durable invalidation awaits retry. */
async function isGrantRejectionPending(grant: GrantIdentity): Promise<boolean> {
  const key = rejectionKey(grant);
  const pending = pendingRejections.get(key);
  if (!pending) return false;
  await persistGrantRejection(key, pending);
  return true;
}

/** A flow ID is reused across retries. Identify each attempt without exposing its OAuth state. */
export function getGovernanceMCPOAuthAttemptId(state: unknown): string | undefined {
  if (typeof state !== 'string' || !state) return;
  return createHash('sha256').update(state).digest('hex');
}

export class GovernanceMCPOAuthStaleError extends Error {
  constructor() {
    super('MCP OAuth authorization is no longer current');
    this.name = 'GovernanceMCPOAuthStaleError';
  }
}

function authorizations() {
  if (!mongoose.connection.db) throw new Error('MCP OAuth authorization storage unavailable');
  return mongoose.connection.db.collection<Authorization>('governance_mcp_oauth_authorizations');
}

export function governanceMCPOAuthScope(userId: string, connectionId: string): string {
  return oauthScope(userId, connectionId, getTenantId());
}

function oauthScope(userId: string, connectionId: string, tenantId?: string): string {
  return JSON.stringify([tenantId ?? null, userId, connectionId]);
}

export function governanceMCPOAuthConnectionScope(connectionId: string): RegExp {
  const tenant = JSON.stringify([getTenantId() ?? null]).slice(0, -1);
  const connection = JSON.stringify([connectionId]).slice(1);
  return new RegExp(`^${escapeRegExp(tenant)},.*,${escapeRegExp(connection)}$`);
}

export function governanceMCPOAuthScopeOwner(scope: string): string {
  const [, owner]: [string | null, string, string] = JSON.parse(scope);
  return owner;
}

export async function getStoredGovernanceMCPOAuthGrants(
  connectionId: string,
  serverName: string,
  { session, userId }: { session?: ClientSession; userId?: string },
): Promise<{ owner: string; binding: string }[]> {
  const grants = await authorizations()
    .find(
      {
        _id: userId
          ? governanceMCPOAuthScope(userId, connectionId)
          : { $regex: governanceMCPOAuthConnectionScope(connectionId) },
        binding: { $type: 'string', $ne: '' },
      },
      { session, projection: { _id: 1, authorized: 1, binding: 1 } },
    )
    .toArray();
  const active: { owner: string; binding: string }[] = [];
  const inactive: typeof active = [];
  for (const grant of grants) {
    if (!grant.binding) continue;
    (grant.authorized ? active : inactive).push({
      owner: governanceMCPOAuthScopeOwner(grant._id),
      binding: grant.binding,
    });
  }
  if (!inactive.length) return active;

  // Rejected grants and older disconnected grants both retain their binding.
  const tenant = getTenantId();
  const stored = await mongoose
    .model<IToken>('Token')
    .find(
      {
        tenantId: tenant === SYSTEM_TENANT_ID ? null : (tenant ?? null),
        $or: inactive.map(({ owner, binding }) => {
          const identifier = getTokenIdentifier(serverName, binding);
          return {
            userId: owner,
            $or: [
              { type: 'mcp_oauth', identifier },
              { type: 'mcp_oauth_refresh', identifier: `${identifier}:refresh` },
              { type: 'mcp_oauth_client', identifier: `${identifier}:client` },
            ],
          };
        }),
      },
      { userId: 1 },
      { session },
    )
    .lean();
  const ownersWithTokens = new Set(stored.map(({ userId }) => userId.toString()));
  return [...active, ...inactive.filter(({ owner }) => ownersWithTokens.has(owner))];
}

export async function getGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
): Promise<number> {
  const _id = governanceMCPOAuthScope(userId, connectionId);
  try {
    const authorization = await authorizations().findOneAndUpdate(
      { _id },
      { $setOnInsert: { generation: 0 } },
      { upsert: true, returnDocument: 'after' },
    );
    if (authorization) return authorization.generation;
  } catch (error) {
    if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
    const authorization = await authorizations().findOne({ _id });
    if (authorization) return authorization.generation;
  }
  throw new Error('MCP OAuth authorization storage unavailable');
}

export async function beginGovernanceMCPOAuthAttempt(
  userId: string,
  connectionId: string,
  attemptId: string,
  publish?: (generation: number, attemptGeneration: number) => Promise<void>,
): Promise<number> {
  const generation = await getGovernanceMCPOAuthGeneration(userId, connectionId);
  const database = mongoose.connection.db;
  if (!database) throw new Error('MCP OAuth authorization storage unavailable');
  const generations = database.collection<{ _id: string; generation: number }>(
    'governance_mcp_oauth_attempt_generations',
  );
  // A retry can use a different connection ID or configuration binding for the same name.
  const owner = { _id: JSON.stringify([getTenantId() ?? null, userId]) };
  await generations
    .updateOne(owner, { $setOnInsert: { generation: 0 } }, { upsert: true })
    .catch((error) => {
      if (!(error instanceof mongoose.mongo.MongoServerError) || error.code !== 11000) throw error;
    });
  const session = await mongoose.startSession();
  const attemptGeneration = await session
    .withTransaction(
      async () => {
        const result = await authorizations().updateOne(
          { _id: governanceMCPOAuthScope(userId, connectionId), generation },
          { $set: { pendingAttempt: attemptId }, $unset: { exchangingAttempt: '' } },
          { session },
        );
        if (result.matchedCount !== 1) throw new GovernanceMCPOAuthStaleError();
        const sequence = await generations.findOneAndUpdate(
          owner,
          { $inc: { generation: 1 } },
          { returnDocument: 'after', session },
        );
        if (!sequence || !Number.isSafeInteger(sequence.generation)) {
          throw new Error('MCP OAuth attempt generation unavailable');
        }
        return sequence.generation;
      },
      { writeConcern: { w: 'majority' } },
    )
    .finally(() => session.endSession());
  await publish?.(generation, attemptGeneration);
  return generation;
}

function matchesPendingAttempt(attemptId: string, registered: boolean) {
  return {
    pendingAttempt: registered ? attemptId : { $exists: false as const },
    committedAttempt: { $ne: attemptId },
    cancelledAttempt: { $ne: attemptId },
  };
}

/** Only one callback can claim a provider exchange for the pending attempt. */
export async function claimGovernanceMCPOAuthExchange(
  userId: string,
  connectionId: string,
  generation: number,
  attemptId: string,
  registered: boolean,
): Promise<boolean> {
  const result = await authorizations().updateOne(
    {
      _id: governanceMCPOAuthScope(userId, connectionId),
      generation,
      ...matchesPendingAttempt(attemptId, registered),
      exchangingAttempt: { $ne: attemptId },
    },
    { $set: { exchangingAttempt: attemptId } },
    { writeConcern: { w: 'majority' } },
  );
  return result.modifiedCount === 1;
}

export async function readGovernanceMCPOAuthAttemptStatus(
  userId: string,
  connectionId: string,
  tenantId: string | undefined,
  generation: number,
  attemptId: string,
): Promise<'PENDING' | 'COMPLETED' | 'FAILED'> {
  const current = await authorizations().findOne(
    { _id: oauthScope(userId, connectionId, tenantId) },
    { readPreference: 'primary', readConcern: { level: 'majority' } },
  );
  if (current?.committedAttempt === attemptId) return 'COMPLETED';
  if (current?.pendingAttempt === attemptId && current.generation === generation) return 'PENDING';
  return 'FAILED';
}

export async function isGovernanceMCPOAuthAuthorized(
  userId: string,
  connectionId: string,
  binding?: string,
  generation?: number,
  session?: ClientSession,
): Promise<boolean> {
  const authorization = await authorizations().findOne(
    { _id: governanceMCPOAuthScope(userId, connectionId) },
    { session },
  );
  return (
    authorization?.authorized === true &&
    authorization.binding === binding &&
    (generation === undefined || authorization.generation === generation) &&
    !(await isGrantRejectionPending(authorization))
  );
}

export async function getGovernanceMCPOAuthAuthorizedGrant(
  userId: string,
  connectionId: string,
  binding: string,
): Promise<{ generation: number; grantGeneration?: number }> {
  const authorization = await authorizations().findOne({
    _id: governanceMCPOAuthScope(userId, connectionId),
    authorized: true,
    binding,
  });
  if (!authorization || (await isGrantRejectionPending(authorization))) {
    throw new GovernanceMCPOAuthStaleError();
  }
  return {
    generation: authorization.generation,
    grantGeneration: authorization.grantGeneration,
  };
}

export async function getGovernanceMCPOAuthAuthorizedGeneration(
  userId: string,
  connectionId: string,
  binding: string,
): Promise<number> {
  return (await getGovernanceMCPOAuthAuthorizedGrant(userId, connectionId, binding)).generation;
}

/** Invalidate only the credential used by the refused request, keeping registration and attempts. */
export async function rejectGovernanceMCPOAuthGrant(
  userId: string,
  connectionId: string,
  binding: string,
  grantGeneration: number | undefined,
): Promise<void> {
  const grant = { _id: governanceMCPOAuthScope(userId, connectionId), binding, grantGeneration };
  const key = rejectionKey(grant);
  const pending = pendingRejections.get(key) ?? { grant };
  pendingRejections.set(key, pending);
  await persistGrantRejection(key, pending);
}

/** Serialize authorization commits and revocation across backend processes. */
export async function claimGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  generation: number,
  session: ClientSession,
  binding?: string,
  attemptId?: string,
  registered = false,
): Promise<void> {
  const result = await authorizations().updateOne(
    {
      _id: governanceMCPOAuthScope(userId, connectionId),
      generation,
      ...(attemptId && matchesPendingAttempt(attemptId, registered)),
    },
    {
      $inc: { generation: 1 },
      $set: {
        authorized: true,
        grantGeneration: generation + 1,
        ...(binding && { binding }),
        ...(attemptId && { committedAttempt: attemptId }),
      },
      $unset: { pendingAttempt: '', exchangingAttempt: '', ...(!binding && { binding: '' }) },
    },
    { session },
  );
  if (result.modifiedCount !== 1) throw new GovernanceMCPOAuthStaleError();
}

/** Fence a pending exchange without revoking an earlier, still-active grant. */
export async function cancelGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  generation: number,
  attemptId: string,
  session?: ClientSession,
  registered = false,
): Promise<boolean> {
  const result = await authorizations().updateOne(
    {
      _id: governanceMCPOAuthScope(userId, connectionId),
      generation,
      ...matchesPendingAttempt(attemptId, registered),
    },
    {
      $inc: { generation: 1 },
      $set: { cancelledAttempt: attemptId },
      $unset: { pendingAttempt: '', exchangingAttempt: '' },
    },
    session ? { session } : { writeConcern: { w: 'majority' } },
  );
  return result.modifiedCount === 1;
}

export async function advanceGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  session: ClientSession,
  binding?: string,
): Promise<void> {
  const result = await authorizations().updateOne(
    { _id: governanceMCPOAuthScope(userId, connectionId), ...(binding && { binding }) },
    {
      $inc: { generation: 1 },
      $set: { authorized: false },
      $unset: { binding: '', pendingAttempt: '', exchangingAttempt: '' },
    },
    { session },
  );
  if (result.modifiedCount !== 1) throw new Error('MCP OAuth authorization storage unavailable');
}

/** Serialize token writes and flow completion with revocation; never perform remote work here. */
export async function withGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  generation: number,
  operation: (session: ClientSession) => Promise<void>,
  binding?: string,
): Promise<void> {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        const result = await authorizations().updateOne(
          {
            _id: governanceMCPOAuthScope(userId, connectionId),
            generation,
            ...(binding && { authorized: true, binding }),
          },
          { $inc: { publications: 1 } },
          { session },
        );
        if (result.modifiedCount !== 1) throw new GovernanceMCPOAuthStaleError();
        await operation(session);
      },
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
}
