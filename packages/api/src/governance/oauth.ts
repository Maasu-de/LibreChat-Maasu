import mongoose from 'mongoose';
import { escapeRegExp, getTenantId } from '@librechat/data-schemas';
import type { ClientSession } from 'mongoose';

interface Authorization {
  _id: string;
  generation: number;
  authorized?: boolean;
  binding?: string;
  publications?: number;
  committedAttempt?: string;
  cancelledAttempt?: string;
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
  return JSON.stringify([getTenantId() ?? null, userId, connectionId]);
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

export async function getGovernanceMCPOAuthGrantOwners(
  connectionId: string,
  binding: string,
  session: ClientSession,
): Promise<string[]> {
  return authorizations()
    .find(
      {
        _id: { $regex: governanceMCPOAuthConnectionScope(connectionId) },
        authorized: true,
        binding,
      },
      { session, projection: { _id: 1 } },
    )
    .map(({ _id }) => governanceMCPOAuthScopeOwner(_id))
    .toArray();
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
    (generation === undefined || authorization.generation === generation)
  );
}

export async function getGovernanceMCPOAuthAuthorizedGeneration(
  userId: string,
  connectionId: string,
  binding: string,
): Promise<number> {
  const authorization = await authorizations().findOne({
    _id: governanceMCPOAuthScope(userId, connectionId),
    authorized: true,
    binding,
  });
  if (!authorization) throw new GovernanceMCPOAuthStaleError();
  return authorization.generation;
}

/** Serialize authorization commits and revocation across backend processes. */
export async function claimGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  generation: number,
  session: ClientSession,
  binding?: string,
  attemptId?: string,
): Promise<void> {
  const result = await authorizations().updateOne(
    {
      _id: governanceMCPOAuthScope(userId, connectionId),
      generation,
      ...(attemptId && {
        committedAttempt: { $ne: attemptId },
        cancelledAttempt: { $ne: attemptId },
      }),
    },
    {
      $inc: { generation: 1 },
      $set: {
        authorized: true,
        ...(binding && { binding }),
        ...(attemptId && { committedAttempt: attemptId }),
      },
      ...(!binding ? { $unset: { binding: '' } } : {}),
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
): Promise<boolean> {
  const result = await authorizations().updateOne(
    {
      _id: governanceMCPOAuthScope(userId, connectionId),
      generation,
      committedAttempt: { $ne: attemptId },
      cancelledAttempt: { $ne: attemptId },
    },
    { $inc: { generation: 1 }, $set: { cancelledAttempt: attemptId } },
    session ? { session } : { writeConcern: { w: 'majority' } },
  );
  return result.modifiedCount === 1;
}

export async function advanceGovernanceMCPOAuthGeneration(
  userId: string,
  connectionId: string,
  session: ClientSession,
): Promise<void> {
  const result = await authorizations().updateOne(
    { _id: governanceMCPOAuthScope(userId, connectionId) },
    { $inc: { generation: 1 }, $set: { authorized: false } },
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
