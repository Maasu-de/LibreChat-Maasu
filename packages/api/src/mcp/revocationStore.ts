import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { decryptV2, encryptV2 } from '@librechat/data-schemas';
import type { ClientSession } from 'mongoose';
import type { MCPOAuthHandler, MCPOAuthTokens } from './oauth';
import {
  governanceMCPOAuthConnectionScope,
  governanceMCPOAuthScopeOwner,
  governanceMCPOAuthScope,
} from '~/governance/oauth';

export interface MCPRevocationCredentials {
  tokens: Pick<Partial<MCPOAuthTokens>, 'access_token' | 'refresh_token'>;
  target: Parameters<typeof MCPOAuthHandler.revokeOAuthToken>[3];
  headers?: Parameters<typeof MCPOAuthHandler.revokeOAuthToken>[4];
}

export interface PendingRevocation {
  _id: string;
  scope: string;
  encrypted: string;
}

function pendingRevocations() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('MCP revocation storage unavailable');
  return db.collection<PendingRevocation>('governance_mcp_pending_revocations');
}

export async function getPendingMCPRevocationOwners(
  connectionId: string,
  session: ClientSession,
): Promise<string[]> {
  const scopes = await pendingRevocations().distinct(
    'scope',
    { scope: governanceMCPOAuthConnectionScope(connectionId) },
    { session },
  );
  return scopes.map(governanceMCPOAuthScopeOwner);
}

export async function discardPendingMCPRevocations(
  connectionId: string,
  owners: string[],
  session: ClientSession,
): Promise<void> {
  if (!owners.length) return;
  await pendingRevocations().deleteMany(
    { scope: { $in: owners.map((owner) => governanceMCPOAuthScope(owner, connectionId)) } },
    { session },
  );
}

/** Retry credentials are deliberately absent from normal token lookup and refresh. */
export function mcpRevocationStore(userId: string, connectionId: string) {
  const records = pendingRevocations();
  const scope = governanceMCPOAuthScope(userId, connectionId);
  const encrypt = (_id: string, credentials: MCPRevocationCredentials) =>
    encryptV2(JSON.stringify({ _id, scope, credentials }));
  return {
    async save(credentials: MCPRevocationCredentials, session: ClientSession) {
      const _id = randomUUID();
      const encrypted = await encrypt(_id, credentials);
      await records.insertOne({ _id, scope, encrypted }, { session });
    },
    list() {
      return records.find({ scope });
    },
    async hasPending() {
      return (await records.findOne({ scope }, { projection: { _id: 1 } })) != null;
    },
    async discardPending(session: ClientSession) {
      return (await records.deleteMany({ scope }, { session })).deletedCount > 0;
    },
    async read(record: PendingRevocation): Promise<MCPRevocationCredentials> {
      const decoded = JSON.parse(await decryptV2(record.encrypted));
      if (decoded._id !== record._id || decoded.scope !== scope)
        throw new Error('MCP revocation record does not match');
      return decoded.credentials;
    },
    async remove(record: PendingRevocation, session: ClientSession) {
      const result = await records.deleteOne(
        { _id: record._id, scope, encrypted: record.encrypted },
        { session },
      );
      return result.deletedCount > 0;
    },
    async retain(
      record: PendingRevocation,
      credentials: MCPRevocationCredentials,
      session: ClientSession,
    ) {
      const encrypted = await encrypt(record._id, credentials);
      const result = await records.updateOne(
        { _id: record._id, scope, encrypted: record.encrypted },
        { $set: { encrypted } },
        { session },
      );
      return result.matchedCount > 0;
    },
  };
}
