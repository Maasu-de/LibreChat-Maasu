import { isDeepStrictEqual } from 'node:util';
import { Constants } from 'librechat-data-provider';
import type { MCPConnection } from '~/mcp/connection';
import type { IUser, TokenMethods } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { MCPGovernanceToolDefinition } from 'librechat-data-provider';
import { MCPManager } from '~/mcp/MCPManager';
import { isOAuthServer, normalizeServerName } from '~/mcp/utils';
import { getMCPToolResourceId } from './definitions';
import { isGovernanceMCPExecutionEnabled } from './mode';
import {
  hasGovernedMCPCredentials,
  loadGovernedMCPAccess,
  loadGovernedMCPConfigs,
  matchesGovernedTool,
} from './access';

export interface GovernedTool {
  name: string;
  connectionId: string;
  connectionFingerprint: string;
  toolFingerprint: string;
  serverName: string;
  definition: MCPGovernanceToolDefinition;
}

export interface GovernedMCPConnections {
  configs: Record<string, ParsedServerConfig>;
  tools: Map<string, GovernedTool>;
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
  if (!isGovernanceMCPExecutionEnabled()) return { configs, tools };
  const access = await loadGovernedMCPAccess(user, signal);
  const candidates = await loadGovernedMCPConfigs(access);
  const manager = MCPManager.getInstance();
  const selected = serverNames ? new Set(serverNames) : undefined;

  for (const [serverName, serverConfig] of Object.entries(candidates)) {
    const connectionId = serverConfig.dbId;
    if (!connectionId || (selected && !selected.has(serverName))) continue;
    signal?.throwIfAborted();
    let connection: MCPConnection | undefined;
    try {
      if (!(await hasGovernedMCPCredentials(user.id, serverConfig))) {
        if (!serverConfig.apiKey && isOAuthServer(serverConfig)) configs[serverName] = serverConfig;
        continue;
      }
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
      const eligible = access.connections[connectionId].tools;
      const observations = await connection.observeToolsForDispatch(
        (name) => Boolean(eligible[getMCPToolResourceId(connectionId, name)]),
        signal,
      );
      if (!observations) continue;
      for (const [toolName, evidence] of observations) {
        const id = getMCPToolResourceId(connectionId, toolName);
        const normalized = `${toolName}${Constants.mcp_delimiter}${normalizeServerName(serverName)}`;
        const name =
          /^[a-zA-Z0-9_-]{1,64}$/.test(normalized) && !tools.has(normalized)
            ? normalized
            : `mcp_${id.slice(0, 60)}`;
        if (tools.has(name)) continue;
        if (
          evidence.status !== 'verified' ||
          !matchesGovernedTool(access, connectionId, id, evidence)
        )
          continue;
        configs[serverName] = serverConfig;
        tools.set(name, {
          name,
          connectionId,
          connectionFingerprint: evidence.connection.fingerprint,
          toolFingerprint: evidence.tool.fingerprint,
          serverName,
          definition: evidence.tool.definition,
        });
      }
    } catch {
      signal?.throwIfAborted();
    } finally {
      await connection?.dispose().catch(() => {});
    }
  }
  const latest = await loadGovernedMCPAccess(user, signal);
  if (!isDeepStrictEqual(access, latest)) {
    return { configs: {}, tools: new Map() };
  }
  const currentConfigs = await loadGovernedMCPConfigs(latest);
  for (const [name, config] of Object.entries(configs)) {
    if (!isDeepStrictEqual(config, currentConfigs[name])) delete configs[name];
  }
  for (const [name, tool] of tools) {
    if (!Object.prototype.hasOwnProperty.call(configs, tool.serverName)) tools.delete(name);
  }
  return { configs, tools };
}
