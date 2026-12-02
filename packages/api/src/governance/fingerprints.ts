import mongoose from 'mongoose';
import { getTenantId } from '@librechat/data-schemas';
import type {
  MCPGovernanceDefinitions,
  MCPGovernanceToolDefinition,
  MCPOptions,
} from 'librechat-data-provider';
import type { MCPServerDocument } from '@librechat/data-schemas';
import type { ClientSession, Model } from 'mongoose';
import type { RequestHandler } from 'express';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import type { GovernanceMCPMutation } from './audit';
import { connectionDefinition, reconcileMCPDefinitions } from './definitions';
import { mutateGovernanceMCP, queueGovernanceMCPAudit } from './audit';
import { isGovernancePilotEnabled } from './mode';

function servers(): Model<MCPServerDocument> {
  return mongoose.models.MCPServer as Model<MCPServerDocument>;
}

type StoredConnection = Pick<
  MCPServerDocument,
  '_id' | 'config' | 'governanceDefinitions' | 'updatedAt'
>;

function snapshot(server: StoredConnection): MCPGovernanceDefinitions {
  return (
    server.governanceDefinitions ??
    reconcileMCPDefinitions(String(server._id), connectionDefinition(server.config), null)
      .definitions
  );
}

async function persist(
  req: ServerRequest,
  server: StoredConnection,
  session: ClientSession,
  tools: readonly MCPGovernanceToolDefinition[] | null,
  previous?: MCPGovernanceDefinitions,
  instructions?: string,
): Promise<MCPGovernanceDefinitions> {
  const id = String(server._id);
  const definition = connectionDefinition(
    server.config,
    tools == null ? { previous: previous?.connection.definition } : { instructions },
  );
  const { definitions, changes } = reconcileMCPDefinitions(id, definition, tools, previous);
  await servers().updateOne(
    { _id: id, managedByGovernance: true },
    { $set: { governanceDefinitions: definitions } },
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
  return (operation, connectionId) =>
    mutateGovernanceMCP(
      req,
      action,
      async (session, disconnect) => {
        if (!session) return operation();
        const previous = serverName
          ? await servers()
              .findOne({ serverName, managedByGovernance: true })
              .session(session)
              .lean<StoredConnection>()
          : null;
        const result = await operation(session, disconnect);
        const id = typeof connectionId === 'function' ? connectionId(result) : connectionId;
        const server = await servers()
          .findOne({ _id: id, managedByGovernance: true })
          .session(session)
          .lean<StoredConnection>();
        if (!server) throw new Error('MCP connection not found');
        await persist(req, server, session, null, previous ? snapshot(previous) : undefined);
        return result;
      },
      connectionId,
      closeLocalConnections,
    );
}

export async function recordMCPDefinitionInspection(
  req: ServerRequest,
  config: ParsedServerConfig,
  tools: readonly MCPGovernanceToolDefinition[] | null,
  instructions?: string,
): Promise<MCPGovernanceDefinitions> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      async () => {
        const server = await servers()
          .findOne({ _id: config.dbId, managedByGovernance: true })
          .session(session)
          .lean<StoredConnection>();
        if (!server || server.updatedAt?.getTime() !== config.updatedAt) {
          throw new Error('MCP configuration changed during inspection');
        }
        const definitions = await persist(
          req,
          server,
          session,
          tools,
          snapshot(server),
          instructions,
        );
        await queueGovernanceMCPAudit(
          req,
          'mcp.inspected',
          String(server._id),
          tools != null ? 'success' : 'failure',
          session,
        );
        return definitions;
      },
      { writeConcern: { w: 'majority' } },
    );
  } finally {
    await session.endSession();
  }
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
      res.json(snapshot(server));
    } catch {
      res.status(503).json({ message: 'MCP governance definitions are unavailable' });
    }
  };
