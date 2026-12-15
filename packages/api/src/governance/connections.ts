import { getTenantId } from '@librechat/data-schemas';
import type { MCPOAuthAttempt, MCPServerStatus } from 'librechat-data-provider';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { ParsedServerConfig } from '~/mcp/types';
import { mcpRevocationStore } from '~/mcp/revocationStore';
import { getGovernanceMCPOAuthBinding } from './authorization';
import type { isGovernanceMCPOAuthAuthorized } from './oauth';
import { isGovernanceRemoteMCP, isGovernanceStoredRemoteMCP } from './mcp';

export async function getGovernanceMCPConfigs(
  registry: Pick<MCPServersRegistry, 'getAllServerConfigs'>,
  userId: string,
  role?: string,
): Promise<Record<string, ParsedServerConfig>> {
  const configs = await registry.getAllServerConfigs(userId, undefined, role);
  return Object.fromEntries(
    Object.entries(configs).filter(
      ([, config]) => config.dbId && isGovernanceStoredRemoteMCP(config),
    ),
  );
}

interface GovernanceMCPStatusDependencies {
  isAuthorized: typeof isGovernanceMCPOAuthAuthorized;
  hasPendingProviderRevocation: typeof hasPendingMCPProviderRevocation;
  isReconnecting: (userId: string, serverName: string) => boolean;
  checkFlowStatus: (
    userId: string,
    serverName: string,
    tenantId: string | undefined,
    binding: string,
  ) => Promise<{
    hasActiveFlow: boolean;
    hasFailedFlow: boolean;
    oauthAttempt?: MCPOAuthAttempt;
  }>;
}

export function hasPendingMCPProviderRevocation(
  userId: string,
  connectionId: string,
): Promise<boolean> {
  return mcpRevocationStore(userId, connectionId).hasPending();
}

export async function getGovernanceMCPConnectionStatus(
  userId: string,
  serverName: string,
  config: ParsedServerConfig,
  connection: Pick<MCPServerStatus, 'connectionState'> & { stale: boolean },
  requiresOAuth: boolean,
  deps: GovernanceMCPStatusDependencies,
): Promise<MCPServerStatus> {
  const binding = getGovernanceMCPOAuthBinding(config);
  const [authorizationComplete, providerRevocationPending, flowStatus] =
    requiresOAuth && config.dbId
      ? await Promise.all([
          deps.isAuthorized(userId, config.dbId, binding),
          deps.hasPendingProviderRevocation(userId, config.dbId),
          binding ? deps.checkFlowStatus(userId, serverName, getTenantId(), binding) : undefined,
        ])
      : [];
  let connectionState: MCPServerStatus['connectionState'] = 'error';
  if (isGovernanceRemoteMCP(config)) {
    connectionState =
      connection.stale || authorizationComplete === false
        ? 'disconnected'
        : connection.connectionState || 'disconnected';
  }
  if (connectionState === 'disconnected' && requiresOAuth && !authorizationComplete) {
    if (deps.isReconnecting(userId, serverName)) {
      connectionState = 'connecting';
    } else if (flowStatus?.hasFailedFlow) connectionState = 'error';
    else if (flowStatus?.hasActiveFlow) connectionState = 'connecting';
  }
  return {
    requiresOAuth,
    connectionState,
    ...(authorizationComplete != null ? { authorizationComplete } : {}),
    ...(providerRevocationPending && { providerRevocationPending }),
    ...(flowStatus?.oauthAttempt && { oauthAttempt: flowStatus.oauthAttempt }),
  };
}
