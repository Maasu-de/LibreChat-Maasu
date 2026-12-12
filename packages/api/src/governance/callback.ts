import { createHash } from 'node:crypto';
import { SystemRoles } from 'librechat-data-provider';
import { getTenantId, tenantStorage, logger } from '@librechat/data-schemas';
import type { AllMethods, IUser, TokenMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { withGovernanceMCPOAuthGeneration } from './oauth';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { storeGovernanceMCPOAuth } from './mcp';
import type { ServerRequest } from '~/types/http';
import {
  GovernanceMCPOAuthStaleError,
  cancelGovernanceMCPOAuthGeneration,
  getGovernanceMCPOAuthGeneration,
} from './oauth';
import {
  isGovernanceMCPAuditConfigured,
  mutateGovernanceMCP,
  recordGovernanceMCPFailure,
} from './audit';
import { getGovernanceMCPOAuthBinding, getGovernedMCPTenant } from './authorization';
import { sameGovernedMCPRuntimeConfig } from './access';
import { isGovernancePilotEnabled } from './mode';
import { isGovernanceRemoteMCP } from './mcp';
import { MCPOAuthHandler } from '~/mcp/oauth';
import { getBasePath } from '~/utils/path';

/** A flow ID is reused across retries. Identify each attempt without exposing its OAuth state. */
export function getGovernanceMCPOAuthAttemptId(state: unknown): string | undefined {
  if (typeof state !== 'string' || !state) return;
  return createHash('sha256').update(state).digest('hex');
}

interface GovernanceMCPOAuthCancellationDependencies {
  getFlowManager: () => FlowStateManager<MCPOAuthTokens | null>;
  getServerConfig: MCPServersRegistry['getServerConfig'];
  getTerminationConfig?: MCPServersRegistry['getGovernedOAuthTerminationConfig'];
}

export function createGovernanceMCPOAuthCancellation(
  deps: GovernanceMCPOAuthCancellationDependencies,
): RequestHandler<{ serverName: string }> {
  return async (req, res) => {
    const request = req as ServerRequest;
    const userId = request.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'User not authenticated' });
      return;
    }
    let connectionId: string | undefined;
    try {
      const { serverName } = req.params;
      const runtime = req.query.view === 'runtime';
      if (runtime) getGovernedMCPTenant(request.user as IUser);
      const config = runtime
        ? await deps.getTerminationConfig?.(serverName)
        : await deps.getServerConfig(serverName, userId);
      const binding = getGovernanceMCPOAuthBinding(config);
      if (!config?.dbId || !binding) {
        if (runtime) {
          res.json({ success: true, message: 'No active OAuth flow to cancel' });
          return;
        }
        res.status(404).json({ error: 'MCP connection not found' });
        return;
      }
      const id = config.dbId;
      const flowId = MCPOAuthHandler.generateFlowId(userId, serverName, getTenantId(), binding);
      const manager = deps.getFlowManager();
      const flow = await manager.getFlowState(flowId, 'mcp_oauth');
      const state = flow?.metadata.state;
      const attemptId = getGovernanceMCPOAuthAttemptId(state);
      if (
        flow?.status !== 'PENDING' ||
        flow.metadata.binding !== binding ||
        flow.metadata.userId !== userId ||
        (runtime && !flow.metadata.governedRuntime) ||
        typeof state !== 'string' ||
        !attemptId
      ) {
        res.json({ success: true, message: 'No active OAuth flow to cancel' });
        return;
      }
      connectionId = id;
      const generation = await getGovernanceMCPOAuthGeneration(userId, id);
      await mutateGovernanceMCP(
        request,
        'mcp.oauth.cancelled',
        async (session) => {
          const cancelled = await cancelGovernanceMCPOAuthGeneration(
            userId,
            id,
            generation,
            attemptId,
            session,
          );
          if (!cancelled) throw new GovernanceMCPOAuthStaleError();
        },
        id,
      );
      try {
        await manager.failFlow(flowId, 'mcp_oauth', 'User cancelled OAuth flow', state);
      } catch {
        logger.warn('[MCP OAuth] Committed cancellation could not be published');
      }
      res.json({ success: true, message: 'MCP OAuth flow cancelled' });
    } catch (error) {
      await recordGovernanceMCPFailure(request, 'mcp.oauth.cancelled', connectionId);
      if (error instanceof GovernanceMCPOAuthStaleError) {
        res.status(409).json({ error: 'MCP OAuth authorization is no longer pending' });
        return;
      }
      logger.error('[MCP OAuth] Failed to cancel governed OAuth flow');
      res.status(500).json({ error: 'Failed to cancel OAuth flow' });
    }
  };
}

export async function getMCPAuthorizationFlowId(
  userId: string,
  serverName: string,
  getServerConfig: MCPServersRegistry['getServerConfig'],
  handler: Pick<typeof MCPOAuthHandler, 'generateFlowId'> = MCPOAuthHandler,
): Promise<string> {
  let binding: string | undefined;
  if (isGovernancePilotEnabled()) {
    const config = await getServerConfig(serverName, userId);
    binding = getGovernanceMCPOAuthBinding(config);
    if (!binding) throw new Error('MCP connection not found');
  }
  return handler.generateFlowId(userId, serverName, getTenantId(), ...(binding ? [binding] : []));
}

interface GovernanceMCPOAuthCompletionDependencies {
  findUser: AllMethods['findUser'];
  getEligibleConfig?: (
    user: IUser,
    serverName: string,
    tokenEndpoint?: string,
    authorizationServer?: string,
  ) => Promise<ParsedServerConfig | undefined>;
  getServerConfig: MCPServersRegistry['getServerConfig'];
  tokenMethods: Pick<TokenMethods, 'createToken' | 'updateToken' | 'findToken'>;
  handler: Pick<
    typeof MCPOAuthHandler,
    'completeOAuthFlow' | 'buildStoredClientMetadata' | 'generateTokenFlowId'
  >;
  getGeneration: typeof getGovernanceMCPOAuthGeneration;
  storeAuthorization: typeof storeGovernanceMCPOAuth;
  withGeneration: typeof withGovernanceMCPOAuthGeneration;
}

interface GovernanceMCPOAuthCompletion {
  flowId: string;
  code: string;
  state: string;
  parsedFlowId: NonNullable<ReturnType<typeof MCPOAuthHandler.parseFlowId>>;
  flowState: MCPOAuthFlowMetadata;
  flowManager: FlowStateManager<MCPOAuthTokens | null>;
}

export function createGovernanceMCPOAuthCompletion(
  deps: GovernanceMCPOAuthCompletionDependencies,
): (
  req: Request<{ serverName: string }>,
  res: Response,
  completion: GovernanceMCPOAuthCompletion,
) => Promise<void> {
  return async (req, res, { flowId, code, state, parsedFlowId, flowState, flowManager }) => {
    const { serverName } = req.params;
    const basePath = getBasePath();
    const successUrl = `${basePath}/oauth/success?serverName=${encodeURIComponent(serverName)}`;
    const complete = async () => {
      let administrator: IUser | null = null;
      let config: ParsedServerConfig | undefined;
      let committed = false;
      try {
        administrator = await deps.findUser({ _id: flowState.userId });
        const isAdministrator =
          administrator?.role === SystemRoles.GOVERNANCE_ADMIN && !flowState.governedRuntime;
        if (administrator?.provider === 'openid') {
          config = isAdministrator
            ? await deps.getServerConfig(serverName, flowState.userId)
            : await deps.getEligibleConfig?.(
                administrator,
                serverName,
                flowState.metadata?.token_endpoint,
                flowState.authorizationServer,
              );
        }
        if (
          administrator?.provider !== 'openid' ||
          flowState.userId === 'system' ||
          flowState.serverName !== serverName ||
          (flowState.governedRuntime && !flowState.metadata?.token_endpoint) ||
          !config?.dbId ||
          !flowState.binding ||
          parsedFlowId.binding !== flowState.binding ||
          getGovernanceMCPOAuthBinding(config) !== flowState.binding ||
          !isGovernanceMCPAuditConfigured({ user: administrator } as ServerRequest)
        ) {
          throw new Error('OIDC MCP authorization is unavailable');
        }
        const attemptId = getGovernanceMCPOAuthAttemptId(state);
        const generation = await deps.getGeneration(flowState.userId, config.dbId);
        const pendingFlow = await flowManager.getFlowState(flowId, 'mcp_oauth');
        if (
          !attemptId ||
          pendingFlow?.status !== 'PENDING' ||
          pendingFlow.metadata?.state !== state ||
          pendingFlow.metadata?.binding !== flowState.binding
        ) {
          throw new GovernanceMCPOAuthStaleError();
        }
        if (!isGovernanceRemoteMCP(config)) {
          throw new Error('MCP routing is not allowed');
        }
        const tokens = await deps.handler.completeOAuthFlow(
          flowId,
          code,
          flowManager,
          flowState.oauthHeaders ?? config.oauth_headers ?? {},
          false,
        );
        if (!tokens) throw new Error('OAuth authorization returned no tokens');
        if (!isAdministrator) {
          const current = await deps.getEligibleConfig?.(
            administrator,
            serverName,
            flowState.metadata?.token_endpoint,
            flowState.authorizationServer,
          );
          if (!sameGovernedMCPRuntimeConfig(config, current)) {
            throw new Error('MCP OAuth authorization is no longer eligible');
          }
        }
        const currentFlow = await flowManager.getFlowState(flowId, 'mcp_oauth');
        if (currentFlow?.status !== 'PENDING' || currentFlow.metadata?.state !== state) {
          throw new GovernanceMCPOAuthStaleError();
        }
        await deps.storeAuthorization(
          { user: administrator } as ServerRequest,
          config.dbId,
          {
            userId: flowState.userId,
            serverName,
            tokens,
            ...deps.tokenMethods,
            clientInfo: flowState.clientInfo,
            metadata: deps.handler.buildStoredClientMetadata(
              flowState.metadata,
              flowState.resourceMetadata,
            ),
            binding: flowState.binding,
          },
          generation,
          attemptId,
        );
        committed = true;
        await deps.withGeneration(flowState.userId, config.dbId, generation + 1, async () => {
          try {
            await flowManager.completeFlow(flowId, 'mcp_oauth', null);
          } catch {
            logger.warn('[MCP OAuth] Committed authorization flow could not be published');
          }
          const tokenFlowId = deps.handler.generateTokenFlowId(
            flowState.userId,
            serverName,
            flowState.tenantId,
            flowState.binding,
          );
          await flowManager.deleteFlow(tokenFlowId, 'mcp_get_tokens');
          if (tokenFlowId !== flowId) await flowManager.deleteFlow(flowId, 'mcp_get_tokens');
        });
        res.redirect(successUrl);
      } catch (error) {
        if (committed) {
          logger.warn('[MCP OAuth] Committed authorization cache update remains pending');
          res.redirect(successUrl);
          return;
        }
        if (administrator) {
          await recordGovernanceMCPFailure(
            { user: administrator } as ServerRequest,
            'mcp.oauth.authorized',
            config?.dbId,
          );
          try {
            if (!(error instanceof GovernanceMCPOAuthStaleError)) {
              await flowManager.failFlow(flowId, 'mcp_oauth', 'OAuth authorization failed', state);
            }
          } catch {
            logger.warn('[MCP OAuth] Failed authorization flow could not be cleared');
          }
        }
        logger.error('[MCP OAuth] OAuth callback error', 'MCP operation failed');
        res.redirect(`${basePath}/oauth/error?error=callback_failed`);
      }
    };
    if (flowState.tenantId && !getTenantId()) {
      await tenantStorage.run({ tenantId: flowState.tenantId }, complete);
      return;
    }
    await complete();
  };
}
