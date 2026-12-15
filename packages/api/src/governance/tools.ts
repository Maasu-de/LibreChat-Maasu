import type { MCPGovernanceToolDefinition } from 'librechat-data-provider';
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
  definition: MCPGovernanceToolDefinition;
}

export interface GovernedMCPConnections {
  configs: Record<string, ParsedServerConfig>;
  tools: Map<string, GovernedTool>;
  reauthorization: Set<string>;
  groupIds: string[];
}

export async function loadGovernedMCPConnections({
  user,
  serverNames,
  signal,
  tokenMethods,
  flowManager,
}: {
  user: IUser;
  serverNames?: string[];
  signal?: AbortSignal;
  tokenMethods: TokenMethods;
  flowManager: FlowStateManager<MCPOAuthTokens | null>;
}): Promise<GovernedMCPConnections> {
  const configs = Object.create(null) as GovernedMCPConnections['configs'];
  const tools = new Map<string, GovernedTool>();
  const reauthorization = new Set<string>();
  if (!isGovernanceMCPExecutionEnabled()) return { configs, tools, reauthorization, groupIds: [] };
  const access = await loadGovernedMCPAccess(user, signal);
  if (!access.policy) return { configs, tools, reauthorization, groupIds: access.groupIds };
  const candidates = await loadGovernedMCPConfigs(access);
  const manager = MCPManager.getInstance();
  const selected = serverNames ? new Set(serverNames) : undefined;
  const observed = new Map<
    string,
    { serverName: string; evidence: Extract<MCPToolDispatchObservation, { status: 'verified' }> }
  >();
  const grantChecks = new Map<string, () => Promise<void>>();

  for (const [serverName, serverConfig] of Object.entries(candidates)) {
    const connectionId = serverConfig.dbId;
    if (!connectionId || (selected && !selected.has(serverName))) continue;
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
      const observations = await connection.observeToolsForDispatch(
        (name) => Boolean(eligible[getMCPToolResourceId(connectionId, name)]),
        signal,
      );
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
      definition: evidence.tool.definition,
    });
  }
  return { configs, tools, reauthorization, groupIds: latest.groupIds };
}
