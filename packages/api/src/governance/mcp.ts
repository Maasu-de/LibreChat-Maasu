import mongoose from 'mongoose';
import { Constants, SystemRoles } from 'librechat-data-provider';
import { getTenantId, tenantStorage, logger } from '@librechat/data-schemas';
import type {
  MCPProviderRevocation,
  MCPOptions,
  MCPServerUserInput,
} from 'librechat-data-provider';
import type { AllMethods, IUser } from '@librechat/data-schemas';
import type { RequestHandler, Response } from 'express';
import type { ClientSession } from 'mongoose';
import type { ZodIssue } from 'zod';
import type { ParsedServerConfig, ToolDiscoveryResult } from '~/mcp/types';
import type { createMCPOAuthDisconnect } from '~/mcp/disconnect';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPManager } from '~/mcp/MCPManager';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { ServerRequest } from '~/types/http';
import {
  beginMCPDefinitionInspection,
  createMCPAdminReviewReader,
  createMCPGovernanceDefinitionsReader,
  readMCPDefinitionSnapshot,
  recordMCPDefinitionInspection,
} from './fingerprints';
import {
  getGovernanceMCPOAuthGeneration,
  getStoredGovernanceMCPOAuthGrants,
  claimGovernanceMCPOAuthGeneration,
  advanceGovernanceMCPOAuthGeneration,
} from './oauth';
import {
  isGovernanceMCPAuditConfigured,
  queueGovernanceMCPAudit,
  mutateGovernanceMCP,
  recordGovernanceMCPFailure,
} from './audit';
import {
  isGovernanceMCPRoutingUrl,
  isGovernanceMCPUrl,
  isNonSecretRoutingParameter,
} from './routing';
import { requireApiKeyReentryForRebinding, prepareOAuthSecretReuse } from '~/mcp/registry/binding';
import { getGovernanceMCPOAuthBinding, getGovernedMCPTenant } from './authorization';
import { failGovernanceMCPOAuthAttempt } from './attempt';
import { isGovernancePilotEnabled, isGovernanceMCPExecutionEnabled } from './mode';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPToolDiscoveryIncompleteError } from '~/mcp/errors';
import { MCPOAuthHandler, MCPTokenStorage } from '~/mcp/oauth';
import { validateGovernanceMCPOAuthBrowser } from './browser';
import { mcpRevocationStore } from '~/mcp/revocationStore';
import { observeMCPDefinitions } from './definitions';
import { isMCPDomainAllowed } from '~/auth/domain';
import { PENDING_STALE_MS } from '~/flow/manager';
import { createSafeUser } from '~/utils/env';
import { isOAuthServer } from '~/mcp/utils';
import { getBasePath } from '~/utils/path';

export { isGovernanceMCPRoutingUrl } from './routing';

/** The administrative surface cannot expose execution, sharing, or token retrieval. */
export function isGovernanceMCPApi(method: string, path: string): boolean {
  const normalized = path.replace(/\/+$/, '');
  if (method === 'GET') {
    if (isGovernanceMCPExecutionEnabled() && normalized === '/mcp/tools') return true;
    return (
      /^\/mcp\/servers(?:\/[^/]+(?:\/(?:inspect|definitions))?)?$/.test(normalized) ||
      /^\/mcp\/connection\/status(?:\/[^/]+)?$/.test(normalized) ||
      /^\/mcp\/[^/]+\/oauth\/callback$/.test(normalized) ||
      /^\/mcp\/oauth\/status\/[^/]+$/.test(normalized)
    );
  }
  if (method === 'POST') {
    return (
      normalized === '/mcp/servers' ||
      /^\/mcp\/[^/]+\/(reinitialize|oauth\/(callback|revoke))$/.test(normalized) ||
      /^\/mcp\/oauth\/cancel\/[^/]+$/.test(normalized)
    );
  }
  return ['PATCH', 'DELETE'].includes(method) && /^\/mcp\/servers\/[^/]+$/.test(normalized);
}

function isGovernanceRemoteConfig(
  config: MCPOptions | MCPServerUserInput,
  acceptsRoutingUrl: (value: string) => boolean,
): config is MCPOptions {
  const candidate = config as MCPOptions;
  if (candidate.type !== 'streamable-http' && candidate.type !== 'http' && candidate.type !== 'sse')
    return false;
  if (!candidate.url) return false;
  if (candidate.obo || candidate.apiKey?.source === 'user' || candidate.customUserVars)
    return false;
  if ('headers' in candidate && Object.keys(candidate.headers ?? {}).length) return false;
  if ('oauth_headers' in candidate && Object.keys(candidate.oauth_headers ?? {}).length)
    return false;
  if (!acceptsRoutingUrl(candidate.url)) return false;
  const oauth = candidate.oauth;
  if (oauth?.redirect_uri && !isGovernanceMCPUrl(oauth.redirect_uri)) return false;
  return [oauth?.authorization_url, oauth?.token_url, oauth?.revocation_endpoint].every(
    (value) => !value || acceptsRoutingUrl(value),
  );
}

export function isGovernanceRemoteMCP(
  config: MCPOptions | MCPServerUserInput,
): config is MCPOptions {
  return isGovernanceRemoteConfig(config, isGovernanceMCPRoutingUrl);
}

/** Keep previously saved remote connections visible for repair and removal when routing rules change. */
export function isGovernanceStoredRemoteMCP(
  config: MCPOptions | MCPServerUserInput,
): config is MCPOptions {
  return isGovernanceRemoteConfig(config, (value) =>
    isGovernanceMCPUrl(value, isNonSecretRoutingParameter),
  );
}

export const readMCPGovernanceDefinitions: RequestHandler<{ connectionId?: string }> =
  createMCPGovernanceDefinitionsReader(isGovernanceStoredRemoteMCP);

export const recheckMCPAdminObservation: RequestHandler = createMCPAdminReviewReader(
  async (config, connection, administrator) => {
    if (!isGovernanceRemoteMCP(config)) return false;
    const destinations = [
      connection.authorizationServer,
      connection.oauth?.authorization_url,
      connection.oauth?.token_url,
      connection.oauth?.revocation_endpoint,
    ].filter((url): url is string => url != null);
    if (!destinations.every(isGovernanceMCPRoutingUrl)) return false;
    const { allowedDomains, allowedAddresses } =
      await MCPServersRegistry.getInstance().resolveAllowlists(administrator);
    if (!(await isMCPDomainAllowed(config, allowedDomains, allowedAddresses))) return false;
    try {
      await Promise.all(
        [...new Set(destinations)].map((url) =>
          MCPOAuthHandler.validateOAuthUrl(url, 'destination', allowedDomains, allowedAddresses),
        ),
      );
      return true;
    } catch {
      return false;
    }
  },
);

export function preserveGovernanceMCPSecrets(
  config: ParsedServerConfig,
  existing?: ParsedServerConfig,
): ParsedServerConfig {
  if (!isGovernancePilotEnabled()) return config;
  if (existing) {
    requireApiKeyReentryForRebinding(existing, config);
    config = prepareOAuthSecretReuse(existing, config);
  }
  return {
    ...config,
    ...(config.apiKey?.source === 'admin' &&
    !config.apiKey.key &&
    existing?.apiKey?.source === 'admin' &&
    existing.apiKey.key
      ? { apiKey: { ...config.apiKey, key: existing.apiKey.key } }
      : {}),
    ...(config.oauth && !config.oauth.client_secret && existing?.oauth?.client_secret
      ? { oauth: { ...config.oauth, client_secret: existing.oauth.client_secret } }
      : {}),
  };
}

export const requireGovernanceMCPAdministrator: RequestHandler = (req, res, next) => {
  if (!isGovernancePilotEnabled()) return next();
  const request = req as ServerRequest;
  if (request.user?.provider !== 'openid' || request.user.role !== SystemRoles.GOVERNANCE_ADMIN) {
    res.status(403).json({ message: 'OIDC administrator entitlement required' });
    return;
  }
  if (!isGovernanceMCPAuditConfigured(request)) {
    res.status(503).json({ message: 'MCP administration audit is unavailable' });
    return;
  }
  next();
};

export async function storeGovernanceMCPOAuth(
  req: ServerRequest,
  connectionId: string,
  {
    lockConnection,
    ...params
  }: Parameters<typeof MCPTokenStorage.storeTokens>[0] & {
    lockConnection?: (session: ClientSession) => Promise<void>;
  },
  generation: number,
  attemptId?: string,
  registered = false,
): Promise<void> {
  await mutateGovernanceMCP(
    req,
    'mcp.oauth.authorized',
    async (session) => {
      if (session) {
        await lockConnection?.(session);
        await claimGovernanceMCPOAuthGeneration(
          params.userId,
          connectionId,
          generation,
          session,
          params.binding,
          attemptId,
          registered,
        );
      }
      await MCPTokenStorage.storeTokens({
        ...params,
        ...(session && {
          createToken: (token) => params.createToken(token, session),
          updateToken: params.updateToken
            ? (query, token) => params.updateToken!(query, token, session)
            : undefined,
          findToken: params.findToken
            ? (query, options) => params.findToken!(query, { ...options, session })
            : undefined,
        }),
      });
    },
    connectionId,
  );
}

interface GovernanceMCPDependencies {
  getRegistry: () => Pick<MCPServersRegistry, 'getServerConfig'>;
  getTerminationConfig?: MCPServersRegistry['getGovernedOAuthTerminationConfig'];
  getManager: () => Pick<MCPManager, 'disconnectUserConnection'>;
  discover: (params: {
    user: ReturnType<typeof createSafeUser>;
    serverName: string;
    serverConfig: ParsedServerConfig;
  }) => Promise<ToolDiscoveryResult>;
  revoke: ReturnType<typeof createMCPOAuthDisconnect>;
  beginInspection?: typeof beginMCPDefinitionInspection;
  recordInspection?: typeof recordMCPDefinitionInspection;
}

export function createGovernanceMCPHandlers(deps: GovernanceMCPDependencies): {
  inspect: RequestHandler<{ serverName: string }>;
  definitions: RequestHandler<{ serverName: string }>;
  revoke: RequestHandler<{ serverName: string }>;
} {
  const beginInspection = deps.beginInspection ?? beginMCPDefinitionInspection;
  const recordInspection = deps.recordInspection ?? recordMCPDefinitionInspection;
  const inspect: RequestHandler<{ serverName: string }> = async (req, res) => {
    const request = req as ServerRequest;
    const { serverName } = req.params;
    let config: ParsedServerConfig | undefined;
    let sequence: number | undefined;
    res.set('Cache-Control', 'no-store');
    try {
      config = await deps.getRegistry().getServerConfig(serverName, request.user?.id);
      if (!config?.dbId || !isGovernanceStoredRemoteMCP(config)) {
        res.status(404).json({ message: 'MCP connection not found' });
        return;
      }
      const connectionId = config.dbId;
      if (!isGovernanceRemoteMCP(config)) {
        await recordGovernanceMCPFailure(request, 'mcp.inspected', connectionId);
        res.status(400).json({ success: false, tools: [], message: 'MCP routing is not allowed' });
        return;
      }
      if (isGovernancePilotEnabled()) sequence = await beginInspection(config);
      const result = await deps.discover({
        user: createSafeUser(request.user),
        serverName,
        serverConfig: config,
      });
      const tools = result.oauthRequired ? null : result.tools;
      const success = tools != null;
      const observation =
        tools == null || sequence == null
          ? undefined
          : (result.governanceObservation ??
            observeMCPDefinitions(tools, config, result.serverInstructions));
      const recorded =
        sequence == null
          ? undefined
          : await recordInspection(request, config, sequence, observation, true);
      if (recorded?.superseded) {
        res.json({ success: false, superseded: true, tools: [] });
        return;
      }
      const { liveGovernance, adminObservationId } = recorded ?? {};
      const governance = liveGovernance ?? recorded?.governance;
      const reportedTools =
        success && governance
          ? governance.tools
              .filter(({ available }) => available)
              .map(({ definition }) => definition)
          : (observation?.tools.map(({ definition }) => definition) ?? tools ?? []);
      res.json({
        success,
        ...(adminObservationId && { adminObservationId }),
        ...(result.oauthRequired && isOAuthServer(config) && { oauthRequired: true }),
        ...(governance && { governance }),
        ...(liveGovernance && { toolInventoryScope: 'oauth-grant' }),
        tools: reportedTools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    } catch (error) {
      const recorded =
        config?.dbId && sequence != null
          ? await recordInspection(request, config, sequence).catch(() => undefined)
          : undefined;
      if (
        error instanceof MCPToolDiscoveryIncompleteError &&
        config?.dbId &&
        (sequence == null || recorded)
      ) {
        res.json({
          success: false,
          incomplete: true,
          tools: [],
          ...(recorded && { governance: recorded.governance }),
        });
        return;
      }
      if (!recorded) {
        await recordGovernanceMCPFailure(request, 'mcp.inspected', config?.dbId);
      }
      res
        .status(500)
        .json({ success: false, tools: [], message: 'MCP connection inspection failed' });
    }
  };
  const definitions: RequestHandler<{ serverName: string }> = async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const config = await deps
        .getRegistry()
        .getServerConfig(req.params.serverName, (req as ServerRequest).user?.id);
      if (config?.dbId && isGovernanceStoredRemoteMCP(config)) {
        const current = await readMCPDefinitionSnapshot(config.dbId);
        if (current) {
          res.json(current);
          return;
        }
      }
      res.status(404).json({ message: 'MCP connection not found' });
    } catch {
      res.status(503).json({ message: 'MCP governance definitions are unavailable' });
    }
  };
  const revoke: RequestHandler<{ serverName: string }> = async (req, res) => {
    const request = req as ServerRequest;
    const { serverName } = req.params;
    const runtime = req.query.view === 'runtime';
    const discardPending =
      isGovernancePilotEnabled() && req.body?.discardPendingProviderRevocation === true;
    const retryPending =
      isGovernancePilotEnabled() && req.body?.retryPendingProviderRevocation === true;
    if (runtime && (discardPending || retryPending)) {
      res.sendStatus(403);
      return;
    }
    if (discardPending && retryPending) {
      res.status(400).json({ message: 'Choose either retry or discard for pending revocation' });
      return;
    }
    let config: ParsedServerConfig | undefined;
    let terminationBinding: string | undefined;
    let revocationCommitted = false;
    let provider: MCPProviderRevocation = { outcome: 'failure', reason: 'not_attempted' };
    try {
      if (runtime) {
        if (!request.user?.id) {
          res.sendStatus(401);
          return;
        }
        getGovernedMCPTenant(request.user);
        config = await deps.getTerminationConfig?.(serverName);
      } else {
        config = await deps.getRegistry().getServerConfig(serverName, request.user?.id);
      }
      if (!config?.dbId || !request.user?.id) {
        res.status(404).json({ message: 'MCP connection not found' });
        return;
      }
      const userId = request.user.id;
      const connectionId = config.dbId;
      if (isGovernancePilotEnabled() && !discardPending && !retryPending) {
        const [grant] = await getStoredGovernanceMCPOAuthGrants(connectionId, serverName, {
          userId,
        });
        terminationBinding = grant?.binding;
      }
      if (runtime && !terminationBinding) {
        res.status(404).json({ message: 'MCP authorization not found' });
        return;
      }
      if (discardPending) {
        // Drop only this administrator's retry credentials. Do not read the
        // tokens, contact the provider, or change any active authorization.
        const session = await mongoose.startSession();
        let discarded: boolean;
        try {
          discarded = await session.withTransaction(
            async () => {
              if (!(await mcpRevocationStore(userId, connectionId).discardPending(session))) {
                return false;
              }
              await queueGovernanceMCPAudit(
                request,
                'mcp.oauth.provider_revocation',
                connectionId,
                'failure',
                session,
                provider,
              );
              return true;
            },
            { writeConcern: { w: 'majority' } },
          );
        } finally {
          await session.endSession();
        }
        if (!discarded) {
          res.status(409).json({ message: 'No pending provider revocation for this account' });
          return;
        }
        res.json({
          success: false,
          provider_revocation: provider,
          provider_retry_discarded: true,
        });
        return;
      }
      if (isGovernancePilotEnabled()) {
        const recordProviderOutcome = async (
          outcome: MCPProviderRevocation,
          session?: ClientSession,
        ) => {
          provider = outcome;
          await queueGovernanceMCPAudit(
            request,
            'mcp.oauth.provider_revocation',
            connectionId,
            outcome.outcome,
            session,
            outcome,
          );
        };
        if (retryPending) {
          const result = await deps.revoke(
            userId,
            `${Constants.mcp_prefix}${serverName}`,
            undefined,
            undefined,
            recordProviderOutcome,
            connectionId,
          );
          if (!result) {
            res.status(409).json({ message: 'No pending provider revocation for this account' });
            return;
          }
          res.json({ success: result.outcome === 'success', provider_revocation: result });
          return;
        }

        await getGovernanceMCPOAuthGeneration(userId, connectionId);
        provider =
          (await deps.revoke(
            userId,
            `${Constants.mcp_prefix}${serverName}`,
            undefined,
            async (operation) => {
              await mutateGovernanceMCP(
                request,
                'mcp.oauth.disconnected_locally',
                async (session) => {
                  if (!session) throw new Error('MCP OAuth revocation requires a transaction');
                  await advanceGovernanceMCPOAuthGeneration(
                    userId,
                    connectionId,
                    session,
                    terminationBinding,
                  );
                  await deps.getManager().disconnectUserConnection(userId, serverName);
                  await operation(session);
                },
                connectionId,
              );
              revocationCommitted = true;
            },
            recordProviderOutcome,
            undefined,
            terminationBinding ? { config, binding: terminationBinding } : undefined,
          )) ?? provider;
      } else {
        await deps.revoke(userId, `${Constants.mcp_prefix}${serverName}`, request.config);
        await deps.getManager().disconnectUserConnection(userId, serverName);
      }
      res.json({
        success: !isGovernancePilotEnabled() || provider.outcome === 'success',
        ...(isGovernancePilotEnabled()
          ? {
              local_disconnection: { outcome: 'success' },
              provider_revocation: provider,
            }
          : {}),
      });
    } catch {
      if (discardPending || retryPending) {
        await recordGovernanceMCPFailure(request, 'mcp.oauth.provider_revocation', config?.dbId);
        res.status(503).json({
          message: retryPending
            ? 'Could not retry the pending provider revocation'
            : 'Could not discard the pending provider revocation',
        });
        return;
      }
      if (revocationCommitted) {
        logger.warn('[Governance MCP] Provider revocation cleanup remains pending');
        res.status(503).json({
          success: false,
          local_disconnection: { outcome: 'success' },
          provider_revocation: provider,
          message: 'Provider revocation audit could not be recorded',
        });
        return;
      }
      await recordGovernanceMCPFailure(request, 'mcp.oauth.disconnected_locally', config?.dbId);
      res.status(500).json({
        message: 'MCP OAuth revocation failed',
        ...(isGovernancePilotEnabled()
          ? {
              success: false,
              local_disconnection: { outcome: 'failure' },
              provider_revocation: provider,
            }
          : {}),
      });
    }
  };
  return { inspect, definitions, revoke };
}

interface GovernanceMCPOAuthFailureDependencies {
  getFlowManager: () => FlowStateManager<MCPOAuthTokens | null>;
  findUser: AllMethods['findUser'];
  getServerConfig: MCPServersRegistry['getServerConfig'];
  getTerminationConfig?: MCPServersRegistry['getGovernedOAuthTerminationConfig'];
}

/** Only a browser-bound, pending user flow may produce a failed authorization event. */
export function createGovernanceMCPOAuthFailureHandler(
  deps: GovernanceMCPOAuthFailureDependencies,
): RequestHandler<{ serverName: string }> {
  return async (req, res) => {
    const redirect = `${getBasePath()}/oauth/error?error=`;
    const { state, error } = req.body ?? {};
    const { serverName } = req.params;
    try {
      if (typeof state !== 'string' || !state || typeof error !== 'string' || !error) {
        res.redirect(`${redirect}authorization_failed`);
        return;
      }
      const manager = deps.getFlowManager();
      const flowId = await MCPOAuthHandler.resolveStateToFlowId(state, manager);
      const parsed = flowId ? MCPOAuthHandler.parseFlowId(flowId) : null;
      if (!flowId || !parsed || parsed.userId === 'system' || parsed.serverName !== serverName) {
        res.redirect(`${redirect}authorization_failed`);
        return;
      }
      const flow = await manager.getFlowState(flowId, 'mcp_oauth');
      const age = flow ? Date.now() - flow.createdAt : Infinity;
      const tenantId = getTenantId();
      if (
        !flow ||
        flow.type !== 'mcp_oauth' ||
        flow.status !== 'PENDING' ||
        !Number.isFinite(age) ||
        age < 0 ||
        age >= PENDING_STALE_MS ||
        flow.metadata.state !== state ||
        flow.metadata.userId !== parsed.userId ||
        flow.metadata.serverName !== serverName ||
        flow.metadata.tenantId !== parsed.tenantId ||
        (tenantId && tenantId !== parsed.tenantId)
      ) {
        res.redirect(`${redirect}authorization_failed`);
        return;
      }
      const request = req as ServerRequest;
      if (request.user?.id !== parsed.userId || !validateGovernanceMCPOAuthBrowser(req, flowId)) {
        res.redirect(`${redirect}authorization_failed`);
        return;
      }
      const fail = async () => {
        if (!parsed.binding || flow.metadata.binding !== parsed.binding) return;
        const metadata = flow.metadata as MCPOAuthFlowMetadata;
        if (flow.metadata.governedRuntime) {
          getGovernedMCPTenant(request.user as IUser);
          const id = await failGovernanceMCPOAuthAttempt(manager, flowId, metadata, async () =>
            deps.getTerminationConfig?.(serverName),
          );
          if (id) await queueGovernanceMCPAudit(request, 'mcp.oauth.authorized', id, 'failure');
          return;
        }
        const actor = await deps.findUser({ _id: parsed.userId });
        if (actor?.provider !== 'openid' || actor.role !== SystemRoles.GOVERNANCE_ADMIN) return;
        const connection = await deps.getServerConfig(serverName, parsed.userId);
        if (
          !connection?.dbId ||
          !isGovernanceStoredRemoteMCP(connection) ||
          getGovernanceMCPOAuthBinding(connection) !== parsed.binding
        ) {
          return;
        }
        await queueGovernanceMCPAudit(
          { user: actor } as ServerRequest,
          'mcp.oauth.authorized',
          connection.dbId,
          'failure',
        );
        await failGovernanceMCPOAuthAttempt(manager, flowId, metadata, async () => connection);
      };
      if (parsed.tenantId && !tenantId)
        await tenantStorage.run({ tenantId: parsed.tenantId }, fail);
      else await fail();
      res.redirect(`${redirect}authorization_failed`);
    } catch {
      logger.warn('[Governance MCP] Failed authorization could not be recorded');
      res.redirect(`${redirect}callback_failed`);
    }
  };
}

export async function rejectGovernanceMCPUpdate(
  req: ServerRequest,
  res: Response,
  error: { error?: string; message: string; errors?: ZodIssue[] },
  connectionId?: string,
): Promise<void> {
  if (isGovernancePilotEnabled() && connectionId) {
    try {
      await queueGovernanceMCPAudit(req, 'mcp.updated', connectionId, 'failure');
    } catch {
      logger.warn('[Governance MCP] Rejected update could not be recorded');
      res.status(503).json({ message: 'MCP administration audit is unavailable' });
      return;
    }
  }
  res.status(400).json(error);
}
