import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import type { MCPGovernanceDefinitions } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import type { MCPDefinitionObservation } from './definitions';
import { getGovernanceMCPOAuthBinding } from './authorization';

type Administrator = { issuer: string; user_id: string };

interface AdminInspection {
  _id: string;
  tenantId: string | null;
  connectionId: string;
  administrator: Administrator;
  libreChatUserId: string;
  configUpdatedAt: number;
  connectionFingerprint: string;
  toolFingerprints: Record<string, string>;
  grant?: { binding: string; generation: number; fingerprint: string };
}

export function adminInspections() {
  if (!mongoose.connection.db) throw new Error('Database connection is unavailable');
  return mongoose.connection.db.collection<AdminInspection>('governance_mcp_admin_inspections');
}

export async function recordAdminInspection(
  req: ServerRequest,
  tenantId: string | null,
  config: ParsedServerConfig,
  observation: MCPDefinitionObservation,
  definitions: MCPGovernanceDefinitions,
  session: ClientSession,
): Promise<string | undefined> {
  const { user } = req;
  const libreChatUserId = user?.id ?? user?._id?.toString();
  if (!user?.openidIssuer || !user.openidId || !libreChatUserId || config.updatedAt == null) return;

  let grant: AdminInspection['grant'];
  if (definitions.connection.definition.authentication.mode === 'oauth') {
    const binding = getGovernanceMCPOAuthBinding(config);
    if (!binding || observation.oauthGrantGeneration === undefined || !observation.oauthGrant)
      return;
    grant = {
      binding,
      generation: observation.oauthGrantGeneration,
      fingerprint: observation.oauthGrant,
    };
  }
  const id = randomUUID();
  await adminInspections().insertOne(
    {
      _id: id,
      tenantId,
      connectionId: definitions.connection.id,
      administrator: { issuer: user.openidIssuer, user_id: user.openidId },
      libreChatUserId,
      configUpdatedAt: config.updatedAt,
      connectionFingerprint: definitions.connection.fingerprint,
      toolFingerprints: Object.fromEntries(
        definitions.tools.map(({ id, fingerprint }) => [id, fingerprint]),
      ),
      ...(grant && { grant }),
    },
    { session },
  );
  return id;
}
