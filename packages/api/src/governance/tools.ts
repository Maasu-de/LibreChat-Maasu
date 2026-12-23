import type { AgentMCPTool, MCPGovernanceToolDefinition } from 'librechat-data-provider';
import type { IUser, TokenMethods } from '@librechat/data-schemas';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPConnection, MCPToolDispatchObservation } from '~/mcp/connection';
import type { ParsedServerConfig } from '~/mcp/types';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { GovernedMCPAccess } from './access';
import {
  hasGovernedMCPCredentials,
  loadGovernedMCPAccess,
  loadGovernedMCPConfigs,
  matchesGovernedTool,
  getReviewedOAuthRouting,
  sameGovernedMCPRuntimeConfig,
} from './access';
import { isGovernanceMCPExecutionEnabled } from './mode';
import { getMCPToolResourceId } from './definitions';
import { MCPManager } from '~/mcp/MCPManager';
import { isOAuthServer } from '~/mcp/utils';

export interface GovernedTool {
  name: string;
  policy: NonNullable<GovernedMCPAccess['policy']>;
  connectionId: string;
  connectionFingerprint: string;
  toolFingerprint: string;
  serverName: string;
  requireConfirmation: boolean;
  definition: MCPGovernanceToolDefinition;
}

export interface GovernedMCPConnections {
  configs: Record<string, ParsedServerConfig>;
  tools: Map<string, GovernedTool>;
  reauthorization: Set<string>;
  groupIds: string[];
}

type MCPRuntime = {
  user: IUser;
  tokenMethods: TokenMethods;
  flowManager: FlowStateManager<MCPOAuthTokens | null>;
};

export async function listAgentMCPTools(
  runtime: MCPRuntime,
  toolKeys?: string[],
): Promise<AgentMCPTool[]> {
  const { tools } = await loadGovernedMCPConnections({ ...runtime, forAssignment: true, toolKeys });
  return Array.from(
    tools.values(),
    ({ serverName, connectionId, name, definition, requireConfirmation }) => ({
      serverName,
      pluginKey: `mcp:${connectionId}:${name}`,
      name: definition.name,
      requireConfirmation,
    }),
  );
}

export async function canAssignAgentMCPTools(
  getRuntime: () => MCPRuntime,
  tools: string[] = [],
  existing: string[] = [],
): Promise<boolean> {
  const previous = new Set(existing);
  const added = tools.filter((key) => !previous.has(key));
  if (!added.length) return true;
  const available = await listAgentMCPTools(getRuntime(), added);
  const allowed = new Set(available.map(({ pluginKey }) => pluginKey));
  return added.every((key) => allowed.has(key));
}

export async function loadGovernedMCPConnections({
  user,
  serverNames,
  toolKeys,
  forAssignment,
  signal,
  tokenMethods,
  flowManager,
}: MCPRuntime & {
  serverNames?: string[];
  toolKeys?: string[];
  forAssignment?: boolean;
  signal?: AbortSignal;
}): Promise<GovernedMCPConnections> {
  const configs = Object.create(null) as GovernedMCPConnections['configs'];
  const tools = new Map<string, GovernedTool>();
  const reauthorization = new Set<string>();
  if (!forAssignment && !isGovernanceMCPExecutionEnabled()) {
    return { configs, tools, reauthorization, groupIds: [] };
  }
  const access = await loadGovernedMCPAccess(user, signal);
  if (!access.policy) return { configs, tools, reauthorization, groupIds: access.groupIds };
  const candidates = await loadGovernedMCPConfigs(access);
  const manager = MCPManager.getInstance();
  const selected = serverNames ? new Set(serverNames) : undefined;
  const assigned = toolKeys && new Set(toolKeys);
  const connectionIds = toolKeys && new Set(toolKeys.map((key) => key.split(':')[1]));
  const observed = new Map<
    string,
    { serverName: string; evidence: Extract<MCPToolDispatchObservation, { status: 'verified' }> }
  >();
  const grantChecks = new Map<string, () => Promise<void>>();

  for (const [serverName, serverConfig] of Object.entries(candidates)) {
    const connectionId = serverConfig.dbId;
    if (
      !connectionId ||
      (selected && !selected.has(serverName)) ||
      (connectionIds && !connectionIds.has(connectionId))
    ) {
      continue;
    }
    signal?.throwIfAborted();
    let connection: MCPConnection | undefined;
    const oauth = !serverConfig.apiKey && isOAuthServer(serverConfig);
    try {
      const requireAuthorization = async () => {
        if (
          !oauth ||
          !(await getReviewedOAuthRouting(user, access, serverName, serverConfig, {
            flowManager,
            signal,
          }))
        )
          return;
        reauthorization.add(serverName);
      };
      if (!(await hasGovernedMCPCredentials(user.id, serverConfig))) {
        await requireAuthorization();
        continue;
      }
      try {
        connection = await manager.getUserConnection({
          user,
          serverName,
          serverConfig,
          flowManager,
          tokenMethods,
          signal,
          ephemeralConnection: true,
          allowInteractiveOAuth: false,
        });
      } catch {
        signal?.throwIfAborted();
        await requireAuthorization();
        continue;
      }
      const eligible = access.connections[connectionId].tools;
      const observations = await connection.observeToolsForDispatch((name) => {
        const id = getMCPToolResourceId(connectionId, name);
        return Boolean(eligible[id]) && (!assigned || assigned.has(`mcp:${connectionId}:${id}`));
      }, signal);
      if (!(observations instanceof Map)) {
        await requireAuthorization();
        continue;
      }
      for (const [toolName, evidence] of observations) {
        const id = getMCPToolResourceId(connectionId, toolName);
        if (evidence.status !== 'verified') continue;
        observed.set(id, { serverName, evidence });
        if (evidence.assertCurrentGrant) grantChecks.set(serverName, evidence.assertCurrentGrant);
      }
    } catch {
      signal?.throwIfAborted();
    } finally {
      await connection?.dispose().catch(() => {});
    }
  }
  const latest = await loadGovernedMCPAccess(user, signal);
  const currentConfigs = await loadGovernedMCPConfigs(latest);
  const staleGrants = new Set<string>();
  await Promise.all(
    Array.from(grantChecks, async ([name, check]) => {
      try {
        await check();
      } catch {
        staleGrants.add(name);
      }
    }),
  );
  signal?.throwIfAborted();
  for (const name of reauthorization) {
    const config = candidates[name];
    const current = currentConfigs[name];
    const id = config.dbId!;
    if (
      sameGovernedMCPRuntimeConfig(config, current) &&
      latest.connections[id]?.reviewed_fingerprint === access.connections[id].reviewed_fingerprint
    ) {
      configs[name] = current;
      continue;
    }
    reauthorization.delete(name);
  }
  for (const [id, { serverName, evidence }] of observed) {
    const current = currentConfigs[serverName];
    const connectionId = evidence.connection.id;
    if (
      !latest.policy ||
      staleGrants.has(serverName) ||
      !sameGovernedMCPRuntimeConfig(candidates[serverName], current) ||
      !matchesGovernedTool(latest, connectionId, id, evidence)
    ) {
      continue;
    }
    configs[serverName] = current;
    tools.set(id, {
      name: id,
      policy: latest.policy,
      connectionId,
      connectionFingerprint: evidence.connection.fingerprint,
      toolFingerprint: evidence.tool.fingerprint,
      serverName,
      requireConfirmation: latest.connections[connectionId].tools[id].require_confirmation,
      definition: evidence.tool.definition,
    });
  }
  return { configs, tools, reauthorization, groupIds: latest.groupIds };
}
