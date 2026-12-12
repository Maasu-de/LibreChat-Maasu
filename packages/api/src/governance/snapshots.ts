import mongoose from 'mongoose';
import { getTenantId } from '@librechat/data-schemas';
import type { MCPGovernanceDefinitions } from 'librechat-data-provider';
import type { RequestHandler } from 'express';
import type { ClientSession } from 'mongoose';
import { isPreAuthTenantId } from '~/middleware/preAuthTenant';
import { isGovernancePilotEnabled } from './mode';

type Snapshot =
  | {
      kind: 'MCP_CONNECTION';
      resource_id: string;
      fingerprint: string;
      definition: MCPGovernanceDefinitions['connection']['definition'];
    }
  | {
      kind: 'MCP_TOOL';
      resource_id: string;
      fingerprint: string;
      definition: MCPGovernanceDefinitions['tools'][number]['definition'];
      unverified_schema_fields?: MCPGovernanceDefinitions['tools'][number]['unverifiedSchemaFields'];
      unverified_schema_reasons?: MCPGovernanceDefinitions['tools'][number]['unverifiedSchemaReasons'];
    };

function snapshots() {
  if (!mongoose.connection.db) throw new Error('Database connection is unavailable');
  return mongoose.connection.db.collection<{ _id: string; snapshot: Snapshot }>(
    'governance_mcp_definition_snapshots',
  );
}

function snapshotKey(
  tenantId: string | null,
  kind: Snapshot['kind'],
  resourceId: string,
  fingerprint: string,
): string {
  return JSON.stringify([tenantId, kind, resourceId, fingerprint]);
}

function toolSnapshot({
  id,
  fingerprint,
  definition,
  unverifiedSchemaFields,
  unverifiedSchemaReasons,
}: MCPGovernanceDefinitions['tools'][number]): Snapshot {
  return {
    kind: 'MCP_TOOL',
    resource_id: id,
    fingerprint: `sha256:${fingerprint}`,
    definition,
    ...(unverifiedSchemaFields && { unverified_schema_fields: unverifiedSchemaFields }),
    ...(unverifiedSchemaReasons && { unverified_schema_reasons: unverifiedSchemaReasons }),
  };
}

function snapshotUpsert(tenantId: string | null, snapshot: Snapshot) {
  return {
    filter: {
      _id: snapshotKey(tenantId, snapshot.kind, snapshot.resource_id, snapshot.fingerprint),
    },
    update: { $setOnInsert: { snapshot } },
    upsert: true as const,
  };
}

export async function retainMCPDefinitionSnapshots(
  tenantId: string | null,
  { connection, tools }: MCPGovernanceDefinitions,
  session: ClientSession,
): Promise<void> {
  const retained = tools.map(toolSnapshot);
  retained.unshift({
    kind: 'MCP_CONNECTION',
    resource_id: connection.id,
    fingerprint: `sha256:${connection.fingerprint}`,
    definition: connection.definition,
  });
  await snapshots().bulkWrite(
    retained.map((snapshot) => ({ updateOne: snapshotUpsert(tenantId, snapshot) })),
    { session },
  );
}

export async function getReviewedMCPConnection(
  connectionId: string,
  fingerprint: string,
): Promise<MCPGovernanceDefinitions['connection']['definition'] | undefined> {
  const stored = await snapshots().findOne({
    _id: snapshotKey(getTenantId() ?? null, 'MCP_CONNECTION', connectionId, fingerprint),
  });
  const snapshot = stored?.snapshot;
  return snapshot?.kind === 'MCP_CONNECTION' ? snapshot.definition : undefined;
}

export const readMCPGovernanceSnapshot: RequestHandler<{
  kind: string;
  resourceId: string;
  fingerprint: string;
}> = async (req, res) => {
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
  const { kind, resourceId, fingerprint } = req.params;
  if (
    (kind !== 'MCP_CONNECTION' && kind !== 'MCP_TOOL') ||
    !(kind === 'MCP_CONNECTION' ? /^[a-f0-9]{24}$/ : /^[a-f0-9]{64}$/).test(resourceId) ||
    !/^sha256:[a-f0-9]{64}$/.test(fingerprint)
  ) {
    res.status(400).json({ message: 'Invalid MCP snapshot reference' });
    return;
  }
  const tenantId = getTenantId() ?? null;
  try {
    const stored = await snapshots().findOne({
      _id: snapshotKey(tenantId, kind, resourceId, fingerprint),
    });
    if (stored) {
      res.json({ status: 'FOUND', snapshot: stored.snapshot });
    } else {
      res.json({
        status: 'MISSING',
        reference: { tenant_id: tenantId, kind, resource_id: resourceId, fingerprint },
      });
    }
  } catch {
    res.status(503).json({ message: 'MCP governance snapshots are unavailable' });
  }
};
