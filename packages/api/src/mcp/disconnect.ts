import mongoose from 'mongoose';
import { Constants } from 'librechat-data-provider';
import { getTenantId, logger } from '@librechat/data-schemas';
import type { AppConfig, TokenMethods } from '@librechat/data-schemas';
import type { MCPProviderRevocation } from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';
import type { MCPAllowlistResolver, MCPServersRegistry } from './registry/MCPServersRegistry';
import type { MCPRevocationCredentials, PendingRevocation } from './revocationStore';
import type { getGovernanceMCPOAuthBinding } from '~/governance/authorization';
import type { MCPOAuthHandler, MCPTokenStorage } from './oauth';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from './types';
import { isGovernanceMCPRoutingUrl } from '~/governance/mcp';
import { isGovernancePilotEnabled } from '~/governance/mode';
import { mergeMCPRevocationFailure } from './revocation';
import { mcpRevocationStore } from './revocationStore';
import { sanitizeMCPErrorForLogging } from './utils';

type TokenCommit = NonNullable<Parameters<typeof MCPTokenStorage.getTokens>[0]['commitTokens']>;
type RecordProviderOutcome = (
  outcome: MCPProviderRevocation,
  session?: ClientSession,
) => Promise<void>;
type DisconnectConfig = AppConfig & { mcpServers?: Record<string, ParsedServerConfig> };
type MCPAllowlists = Awaited<ReturnType<MCPAllowlistResolver>>;

interface MCPOAuthDisconnectDependencies {
  getRegistry: () => Pick<
    MCPServersRegistry,
    'getServerConfig' | 'getOAuthServers' | 'resolveAllowlists'
  >;
  getFlowManager: () => Pick<FlowStateManager, 'deleteFlow'>;
  tokenMethods: Pick<TokenMethods, 'findToken' | 'deleteTokens'>;
  handler: Pick<
    typeof MCPOAuthHandler,
    'generateFlowId' | 'generateTokenFlowId' | 'revokeOAuthToken'
  >;
  storage: Pick<
    typeof MCPTokenStorage,
    'getClientInfoAndMetadata' | 'getTokens' | 'getTokensForRevocation' | 'deleteUserTokens'
  >;
  getBinding: typeof getGovernanceMCPOAuthBinding;
}

function hasProviderRevocationEndpoint({
  revocationEndpoint,
}: MCPRevocationCredentials['target']): boolean {
  if (!revocationEndpoint) return false;
  try {
    const url = new URL(revocationEndpoint);
    return (
      ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.hash
    );
  } catch {
    return false;
  }
}

export function createMCPOAuthDisconnect(
  deps: MCPOAuthDisconnectDependencies,
): (
  userId: string,
  pluginKey: string,
  appConfig?: DisconnectConfig,
  commitTokenDeletion?: TokenCommit,
  recordProviderOutcome?: RecordProviderOutcome,
  retryPendingConnectionId?: string,
  termination?: { config: ParsedServerConfig; binding: string },
) => Promise<MCPProviderRevocation | void> {
  const clearStoredState = async (
    userId: string,
    serverName: string,
    commitTokenDeletion?: TokenCommit,
    binding?: string,
    beforeTokenDeletion?: Parameters<TokenCommit>[0],
  ): Promise<void> => {
    const deleteStoredTokens: Parameters<TokenCommit>[0] = async (session) => {
      await deps.storage.deleteUserTokens({
        userId,
        serverName,
        ...(binding ? { binding } : {}),
        deleteToken: async (filter) => {
          await deps.tokenMethods.deleteTokens(filter, ...(session ? [session] : []));
        },
      });
    };
    if (!commitTokenDeletion) {
      try {
        await deleteStoredTokens();
      } catch (error) {
        if (isGovernancePilotEnabled()) throw new Error('Failed to clear MCP OAuth authorization');
        logger.warn(
          `[clearStoredMCPOAuthState] Failed to delete MCP OAuth tokens for ${serverName}:`,
          sanitizeMCPErrorForLogging(error),
        );
      }
    }
    const clearFlows = async () => {
      try {
        const manager = deps.getFlowManager();
        const baseFlowId = deps.handler.generateFlowId(userId, serverName);
        const tenantId = getTenantId();
        const tokenFlowId = deps.handler.generateTokenFlowId(
          userId,
          serverName,
          tenantId,
          ...(binding ? [binding] : []),
        );
        const oauthFlowId = deps.handler.generateFlowId(
          userId,
          serverName,
          tenantId,
          ...(binding ? [binding] : []),
        );
        const flowDeletes = [
          [tokenFlowId, 'mcp_get_tokens'],
          [oauthFlowId, 'mcp_oauth'],
          [baseFlowId, 'mcp_get_tokens'],
          [baseFlowId, 'mcp_oauth'],
        ].filter(
          ([flowId, type], index, deletes) =>
            deletes.findIndex(
              ([candidateId, candidateType]) => candidateId === flowId && candidateType === type,
            ) === index,
        );
        const results = await Promise.allSettled(
          flowDeletes.map(([flowId, type]) => manager.deleteFlow(flowId, type)),
        );
        for (const result of results) {
          if (
            isGovernancePilotEnabled() &&
            (result.status === 'rejected' || result.value === false)
          ) {
            throw new Error('Failed to clear MCP OAuth authorization');
          }
          if (result.status === 'rejected') {
            logger.warn(
              `[clearStoredMCPOAuthState] Failed to clear MCP OAuth flow state for ${serverName}:`,
              sanitizeMCPErrorForLogging(result.reason),
            );
          }
        }
      } catch (error) {
        if (isGovernancePilotEnabled()) throw new Error('Failed to clear MCP OAuth authorization');
        logger.warn(
          `[clearStoredMCPOAuthState] Failed to clear MCP OAuth flow state for ${serverName}:`,
          sanitizeMCPErrorForLogging(error),
        );
      }
    };
    if (!commitTokenDeletion) {
      await clearFlows();
      return;
    }
    await commitTokenDeletion(async (session) => {
      await beforeTokenDeletion?.(session);
      await clearFlows();
      await deleteStoredTokens(session);
    });
  };

  const revocationTarget = (
    config: ParsedServerConfig,
    data: NonNullable<Awaited<ReturnType<typeof MCPTokenStorage.getClientInfoAndMetadata>>>,
  ): MCPRevocationCredentials['target'] => {
    const { clientInfo, clientMetadata } = data;
    const storedEndpoint = clientMetadata.revocation_endpoint;
    const storedMethods = clientMetadata.revocation_endpoint_auth_methods_supported;
    return {
      serverUrl: config.url ?? '',
      clientId: clientInfo.client_id,
      clientSecret: clientInfo.client_secret ?? '',
      revocationEndpoint:
        config.oauth?.revocation_endpoint ??
        (typeof storedEndpoint === 'string' ? storedEndpoint : undefined),
      revocationEndpointAuthMethodsSupported:
        config.oauth?.revocation_endpoint_auth_methods_supported ??
        (Array.isArray(storedMethods) && storedMethods.every((method) => typeof method === 'string')
          ? storedMethods
          : undefined),
    };
  };

  const revokeAtProvider = async (
    serverName: string,
    { tokens, target, headers }: MCPRevocationCredentials,
    allowlists?: MCPAllowlists | null,
  ): Promise<{ outcome: MCPProviderRevocation; remaining: MCPRevocationCredentials['tokens'] }> => {
    if (isGovernancePilotEnabled() && !hasProviderRevocationEndpoint(target)) {
      return { outcome: { outcome: 'failure', reason: 'not_attempted' }, remaining: {} };
    }
    let outcome: MCPProviderRevocation = { outcome: 'success' };
    const remaining: MCPRevocationCredentials['tokens'] = {};
    for (const [type, key] of [
      ['access', 'access_token'],
      ['refresh', 'refresh_token'],
    ] as const) {
      const token = tokens[key];
      if (!token) continue;
      try {
        await deps.handler.revokeOAuthToken(
          serverName,
          token,
          type,
          target,
          headers ?? {},
          allowlists?.allowedDomains,
          allowlists?.allowedAddresses,
        );
      } catch (error) {
        remaining[key] = token;
        outcome = mergeMCPRevocationFailure(outcome, error);
        logger.error(
          `[maybeUninstallOAuthMCP] Error revoking OAuth ${type} token for ${serverName}:`,
          sanitizeMCPErrorForLogging(error),
        );
      }
    }
    return { outcome, remaining };
  };

  const processPendingRevocations = async (
    serverName: string,
    store: ReturnType<typeof mcpRevocationStore>,
    config: ParsedServerConfig,
    allowlists: MCPAllowlists,
    recordProviderOutcome?: RecordProviderOutcome,
  ): Promise<MCPProviderRevocation | undefined> => {
    // MongoDB can retry the audit transaction, so keep provider calls outside it.
    const results: {
      record: PendingRevocation;
      outcome: MCPProviderRevocation;
      retry?: MCPRevocationCredentials;
    }[] = [];
    const configuredEndpoint = config.oauth?.revocation_endpoint;
    // Retry credentials may still reference a configured URL whose routing key was removed.
    const blockedEndpoint =
      configuredEndpoint && !isGovernanceMCPRoutingUrl(configuredEndpoint)
        ? configuredEndpoint
        : undefined;
    const records = await store.list().toArray();
    if (!records.length) return;
    for (const record of records) {
      const credentials = await store.read(record);
      const blocked =
        blockedEndpoint != null && credentials.target.revocationEndpoint === blockedEndpoint;
      const { outcome, remaining } = blocked
        ? {
            outcome: { outcome: 'failure', reason: 'not_attempted' } as const,
            remaining: credentials.tokens,
          }
        : await revokeAtProvider(serverName, credentials, allowlists);
      results.push({
        record,
        outcome,
        retry:
          remaining.access_token || remaining.refresh_token
            ? { ...credentials, tokens: remaining }
            : undefined,
      });
    }
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(
        async () => {
          let outcome: MCPProviderRevocation | undefined;
          for (const { record, retry, outcome: result } of results) {
            const changed = retry
              ? await store.retain(record, retry, session)
              : await store.remove(record, session);
            if (!changed) continue;
            if (result.outcome === 'failure' || outcome == null) outcome = result;
          }
          if (outcome) await recordProviderOutcome?.(outcome, session);
          return outcome;
        },
        { writeConcern: { w: 'majority' } },
      );
    } finally {
      await session.endSession();
    }
  };

  return async (
    userId,
    pluginKey,
    appConfig,
    commitTokenDeletion,
    recordProviderOutcome,
    retryPendingConnectionId,
    termination,
  ) => {
    if (!pluginKey.startsWith(Constants.mcp_prefix)) return;
    const finish = async (outcome: MCPProviderRevocation) => {
      await recordProviderOutcome?.(outcome);
      return outcome;
    };
    const serverName = pluginKey.replace(Constants.mcp_prefix, '');
    const registry = deps.getRegistry();
    const serverConfig =
      termination?.config ??
      (await registry.getServerConfig(serverName, userId)) ??
      appConfig?.mcpServers?.[serverName];
    if (retryPendingConnectionId != null) {
      if (!isGovernancePilotEnabled() || serverConfig?.dbId !== retryPendingConnectionId) return;
      // Retry the isolated records without reading or disconnecting the current grant.
      return processPendingRevocations(
        serverName,
        mcpRevocationStore(userId, retryPendingConnectionId),
        serverConfig,
        await registry.resolveAllowlists({ userId }),
        recordProviderOutcome,
      );
    }
    const binding = serverConfig ? deps.getBinding(serverConfig) : undefined;
    if (commitTokenDeletion && termination && termination.binding !== binding) {
      await clearStoredState(userId, serverName, commitTokenDeletion, termination.binding);
      return finish({ outcome: 'failure', reason: 'client_metadata_unavailable' });
    }
    if (isGovernancePilotEnabled() && commitTokenDeletion && serverConfig?.dbId && binding) {
      const allowlists = await registry.resolveAllowlists({ userId });
      const store = mcpRevocationStore(userId, serverConfig.dbId);
      let missing: MCPProviderRevocation['reason'] = 'tokens_unavailable';
      await clearStoredState(userId, serverName, commitTokenDeletion, binding, async (session) => {
        if (!session) throw new Error('MCP revocation requires a transaction');
        const lookup = {
          userId,
          serverName,
          binding,
          findToken: ((query, options) =>
            deps.tokenMethods.findToken(query, {
              ...options,
              session,
            })) satisfies TokenMethods['findToken'],
        };
        const data = await deps.storage.getClientInfoAndMetadata(lookup);
        if (!data) {
          missing = 'client_metadata_unavailable';
          return;
        }
        const target = revocationTarget(serverConfig, data);
        if (!hasProviderRevocationEndpoint(target)) {
          missing = 'not_attempted';
          return;
        }
        const tokens = await deps.storage.getTokensForRevocation(lookup);
        if (!tokens?.access_token && !tokens?.refresh_token) return;
        await store.save(
          {
            tokens,
            target,
            headers: serverConfig.oauth_headers,
          },
          session,
        );
      });

      const outcome = await processPendingRevocations(
        serverName,
        store,
        serverConfig,
        allowlists,
        recordProviderOutcome,
      );
      return outcome ?? finish({ outcome: 'failure', reason: missing });
    }
    const clear = () => clearStoredState(userId, serverName, commitTokenDeletion, binding);
    const oauthServers = await registry.getOAuthServers(userId);
    if (!oauthServers.has(serverName) || !serverConfig) {
      await clear();
      return finish({ outcome: 'failure', reason: 'client_metadata_unavailable' });
    }
    let clientTokenData: Awaited<ReturnType<typeof MCPTokenStorage.getClientInfoAndMetadata>>;
    try {
      clientTokenData = await deps.storage.getClientInfoAndMetadata({
        userId,
        serverName,
        findToken: deps.tokenMethods.findToken,
        ...(binding ? { binding } : {}),
      });
    } catch (error) {
      logger.warn(
        `[maybeUninstallOAuthMCP] Unable to load OAuth client metadata for ${serverName}; clearing local MCP OAuth state only.`,
        sanitizeMCPErrorForLogging(error),
      );
      await clear();
      return finish({ outcome: 'failure', reason: 'client_metadata_unavailable' });
    }
    if (!clientTokenData) {
      logger.info(
        `[maybeUninstallOAuthMCP] Missing OAuth client metadata for ${serverName}; clearing local MCP OAuth state only.`,
      );
      await clear();
      return finish({ outcome: 'failure', reason: 'client_metadata_unavailable' });
    }
    let tokens: Awaited<ReturnType<typeof MCPTokenStorage.getTokensForRevocation>> = null;
    try {
      const lookup = {
        userId,
        serverName,
        findToken: deps.tokenMethods.findToken,
        ...(binding ? { binding } : {}),
      };
      tokens = isGovernancePilotEnabled()
        ? await deps.storage.getTokensForRevocation(lookup)
        : await deps.storage.getTokens(lookup);
    } catch (error) {
      logger.warn(
        `[maybeUninstallOAuthMCP] Unable to load OAuth tokens for ${serverName}; clearing local token state.`,
        sanitizeMCPErrorForLogging(error),
      );
    }
    if (commitTokenDeletion) await clear();
    const provider: MCPProviderRevocation =
      tokens?.access_token || tokens?.refresh_token
        ? (
            await revokeAtProvider(
              serverName,
              {
                tokens,
                target: revocationTarget(serverConfig, clientTokenData),
                headers: serverConfig.oauth_headers,
              },
              appConfig?.mcpSettings,
            )
          ).outcome
        : { outcome: 'failure', reason: 'tokens_unavailable' };
    if (!commitTokenDeletion) await clear();
    return finish(provider);
  };
}
