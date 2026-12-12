import { SystemRoles } from 'librechat-data-provider';
import { getTenantId, tenantStorage, logger } from '@librechat/data-schemas';
import type { AllMethods, IUser, TokenMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import type { storeGovernanceMCPOAuth } from './mcp';
import type { getEligibleGovernedMCPOAuth } from './access';
import type { ServerRequest } from '~/types/http';
import {
  GovernanceMCPOAuthStaleError,
  cancelGovernanceMCPOAuthGeneration,
  getGovernanceMCPOAuthAttemptId,
  claimGovernanceMCPOAuthExchange,
  withGovernanceMCPOAuthGeneration,
} from './oauth';
import {
  isGovernanceMCPAuditConfigured,
  mutateGovernanceMCP,
  recordGovernanceMCPFailure,
} from './audit';
import { getGovernanceMCPOAuthBinding, getGovernedMCPTenant } from './authorization';
import { sameGovernedMCPRuntimeConfig } from './access';
import { failGovernanceMCPOAuthAttempt, resolveGovernanceMCPOAuthAttempt } from './attempt';
import { isGovernancePilotEnabled } from './mode';
import { isGovernanceRemoteMCP } from './mcp';
import { MCPOAuthHandler } from '~/mcp/oauth';
import { PENDING_STALE_MS } from '~/flow/manager';
import { getBasePath } from '~/utils/path';

export { getGovernanceMCPOAuthAttemptId } from './oauth';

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
      const resolveConfig = async () =>
        runtime
          ? deps.getTerminationConfig?.(serverName)
          : deps.getServerConfig(serverName, userId);
      let flowId: string;
      let binding: string;
      if (runtime || req.body?.flowId != null || req.body?.attemptId != null) {
        const requestedFlowId = req.body?.flowId;
        const parsed =
          typeof requestedFlowId === 'string' && MCPOAuthHandler.parseFlowId(requestedFlowId);
        if (
          !parsed ||
          parsed.userId !== userId ||
          parsed.serverName !== serverName ||
          parsed.tenantId !== getTenantId() ||
          !parsed.binding ||
          typeof req.body?.attemptId !== 'string' ||
          !req.body.attemptId
        ) {
          res.status(409).json({ error: 'MCP OAuth authorization is no longer pending' });
          return;
        }
        flowId = requestedFlowId;
        binding = parsed.binding;
      } else {
        const config = await resolveConfig();
        const currentBinding = getGovernanceMCPOAuthBinding(config);
        if (!currentBinding) {
          res.status(404).json({ error: 'MCP connection not found' });
          return;
        }
        binding = currentBinding;
        flowId = MCPOAuthHandler.generateFlowId(userId, serverName, getTenantId(), binding);
      }
      const manager = deps.getFlowManager();
      const flow = await manager.getFlowState(flowId, 'mcp_oauth');
      const state = flow?.metadata.state;
      const attemptId = getGovernanceMCPOAuthAttemptId(state);
      if (
        flow?.status !== 'PENDING' ||
        flow.metadata.binding !== binding ||
        flow.metadata.userId !== userId ||
        runtime !== Boolean(flow.metadata.governedRuntime) ||
        typeof state !== 'string' ||
        !attemptId
      ) {
        res.json({ success: true, message: 'No active OAuth flow to cancel' });
        return;
      }
      if (req.body?.attemptId != null && req.body.attemptId !== attemptId) {
        res.status(409).json({ error: 'MCP OAuth authorization is no longer pending' });
        return;
      }
      const attempt = await resolveGovernanceMCPOAuthAttempt(
        flow.metadata as MCPOAuthFlowMetadata,
        resolveConfig,
      );
      if (!attempt) throw new GovernanceMCPOAuthStaleError();
      const id = attempt.connectionId;
      connectionId = id;
      await mutateGovernanceMCP(
        request,
        'mcp.oauth.cancelled',
        async (session) => {
          const cancelled = await cancelGovernanceMCPOAuthGeneration(
            userId,
            id,
            attempt.generation,
            attemptId,
            session,
            attempt.registered,
          );
          if (!cancelled) throw new GovernanceMCPOAuthStaleError();
        },
        id,
      );
      try {
        await manager.publishOAuthAttempt(flowId, attemptId, {
          status: 'FAILED',
          error: 'User cancelled OAuth flow',
          failedAt: Date.now(),
        });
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
  getEligibleConfig?: typeof getEligibleGovernedMCPOAuth;
  getServerConfig: MCPServersRegistry['getServerConfig'];
  getTerminationConfig?: MCPServersRegistry['getGovernedOAuthTerminationConfig'];
  tokenMethods: Pick<TokenMethods, 'createToken' | 'updateToken' | 'findToken'>;
  handler: Pick<
    typeof MCPOAuthHandler,
    'completeOAuthFlow' | 'buildStoredClientMetadata' | 'generateTokenFlowId'
  >;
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
      let verifiedAttempt = false;
      const terminationConfig = () =>
        flowState.governedRuntime && deps.getTerminationConfig
          ? deps.getTerminationConfig(serverName)
          : deps.getServerConfig(serverName, flowState.userId);
      try {
        const pendingFlow = await flowManager.getFlowState(flowId, 'mcp_oauth');
        const age = pendingFlow ? Date.now() - pendingFlow.createdAt : Infinity;
        if (
          pendingFlow?.status !== 'PENDING' ||
          !Number.isFinite(age) ||
          age < 0 ||
          age >= PENDING_STALE_MS ||
          pendingFlow.metadata.state !== state ||
          pendingFlow.metadata.binding !== flowState.binding ||
          !flowState.binding ||
          parsedFlowId.binding !== flowState.binding ||
          parsedFlowId.userId !== flowState.userId ||
          parsedFlowId.serverName !== serverName ||
          flowState.serverName !== serverName ||
          parsedFlowId.tenantId !== flowState.tenantId ||
          (flowState.governedRuntime && getTenantId() !== flowState.tenantId) ||
          flowState.state !== state
        ) {
          throw new GovernanceMCPOAuthStaleError();
        }
        verifiedAttempt = true;
        administrator = await deps.findUser({ _id: flowState.userId });
        const isAdministrator =
          administrator?.role === SystemRoles.GOVERNANCE_ADMIN && !flowState.governedRuntime;
        const eligibility =
          administrator?.provider === 'openid' && !isAdministrator
            ? await deps.getEligibleConfig?.(administrator, serverName, flowState)
            : undefined;
        if (administrator?.provider === 'openid') {
          config = isAdministrator
            ? await deps.getServerConfig(serverName, flowState.userId)
            : eligibility?.config;
        }
        if (
          administrator?.provider !== 'openid' ||
          flowState.userId === 'system' ||
          (flowState.governedRuntime && !flowState.metadata?.token_endpoint) ||
          !config?.dbId ||
          getGovernanceMCPOAuthBinding(config) !== flowState.binding ||
          !isGovernanceMCPAuditConfigured({ user: administrator } as ServerRequest)
        ) {
          throw new Error('OIDC MCP authorization is unavailable');
        }
        const attempt = await resolveGovernanceMCPOAuthAttempt(flowState, async () => config);
        const exchanging = await flowManager.getFlowState(flowId, 'mcp_oauth');
        if (!isGovernanceRemoteMCP(config)) {
          throw new Error('MCP routing is not allowed');
        }
        if (
          attempt?.connectionId !== config.dbId ||
          exchanging?.status !== 'PENDING' ||
          exchanging.metadata.state !== state ||
          !(await claimGovernanceMCPOAuthExchange(
            flowState.userId,
            attempt.connectionId,
            attempt.generation,
            attempt.id,
            attempt.registered,
          ))
        ) {
          throw new GovernanceMCPOAuthStaleError();
        }
        const tokens = await deps.handler.completeOAuthFlow(
          flowId,
          code,
          flowManager,
          flowState.oauthHeaders ?? config.oauth_headers ?? {},
          false,
          { state, routing: eligibility?.routing },
        );
        if (!tokens) throw new Error('OAuth authorization returned no tokens');
        if (!isAdministrator) {
          const current = await deps.getEligibleConfig?.(administrator, serverName, flowState);
          if (!sameGovernedMCPRuntimeConfig(config, current?.config)) {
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
          attempt.generation,
          attempt.id,
          attempt.registered,
        );
        committed = true;
        await flowManager.publishOAuthAttempt(flowId, attempt.id, {
          status: 'COMPLETED',
          result: null,
          completedAt: Date.now(),
        });
        const tokenFlowId = deps.handler.generateTokenFlowId(
          flowState.userId,
          serverName,
          flowState.tenantId,
          flowState.binding,
        );
        await deps.withGeneration(
          flowState.userId,
          config.dbId,
          attempt.generation + 1,
          async () => {
            await flowManager.deleteFlow(tokenFlowId, 'mcp_get_tokens');
            if (tokenFlowId !== flowId) await flowManager.deleteFlow(flowId, 'mcp_get_tokens');
          },
        );
        res.redirect(successUrl);
      } catch (error) {
        if (committed) {
          logger.warn('[MCP OAuth] Committed authorization cache update remains pending');
          res.redirect(successUrl);
          return;
        }
        let failedConnection: string | undefined;
        if (
          verifiedAttempt &&
          (flowState.governedRuntime || administrator?.provider === 'openid') &&
          !(error instanceof GovernanceMCPOAuthStaleError)
        ) {
          try {
            failedConnection = await failGovernanceMCPOAuthAttempt(
              flowManager,
              flowId,
              flowState,
              terminationConfig,
            );
          } catch {
            logger.warn('[MCP OAuth] Failed authorization flow could not be cleared');
          }
        }
        const actor = administrator ?? (req as ServerRequest).user;
        if (actor?.provider === 'openid') {
          await recordGovernanceMCPFailure(
            { user: actor } as ServerRequest,
            'mcp.oauth.authorized',
            failedConnection ?? config?.dbId ?? flowState.governedAttempt?.connectionId,
          );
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
