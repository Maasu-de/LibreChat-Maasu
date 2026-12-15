const { Router } = require('express');
const { logger, getTenantId, tenantStorage } = require('@librechat/data-schemas');
const {
  CacheKeys,
  Constants,
  PermissionBits,
  PermissionTypes,
  Permissions,
} = require('librechat-data-provider');
const {
  getBasePath,
  isGovernancePilotEnabled,
  isGovernanceMCPExecutionEnabled,
  getEligibleGovernedMCPOAuth,
  sameGovernedMCPRuntimeConfig,
  getGovernanceMCPOAuthBinding,
  bindGovernanceMCPOAuthBrowser,
  isOAuthServer,
  createGovernanceMCPReinitialization,
  getMCPAuthorizationFlowId,
  getGovernanceMCPOAuthAttemptId,
  requireGovernanceMCPAdministrator,
  queueGovernanceMCPAudit,
  storeGovernanceMCPOAuth,
  withGovernanceMCPOAuthGeneration,
  createGovernanceMCPHandlers,
  createGovernanceMCPOAuthFailureHandler,
  createGovernanceMCPOAuthCompletion,
  createGovernanceMCPOAuthCancellation,
  validateGovernanceMCPOAuthBrowser,
  showGovernanceMCPOAuthCallback,
  createSafeUser,
  MCPOAuthHandler,
  MCPTokenStorage,
  setOAuthSession,
  PENDING_STALE_MS,
  mcpConfig: mcpSettings,
  getUserMCPAuthMap,
  validateOAuthCsrf,
  OAUTH_CSRF_COOKIE,
  setOAuthCsrfCookie,
  generateCheckAccess,
  validateOAuthSession,
  OAUTH_SESSION_COOKIE,
} = require('@librechat/api');
const {
  createMCPServerController,
  updateMCPServerController,
  deleteMCPServerController,
  getMCPServersList,
  getMCPServerById,
  getMCPTools,
} = require('~/server/controllers/mcp');
const {
  getOAuthReconnectionManager,
  getMCPServersRegistry,
  getFlowStateManager,
  getMCPManager,
} = require('~/config');
const {
  checkOAuthFlowStatus,
  getServerConnectionStatus,
  resolveAllMcpConfigs,
  resolveConfigServers,
  getMCPSetupData,
  listGovernedMCP,
} = require('~/server/services/MCP');
const { requireJwtAuth, canAccessMCPServerResource } = require('~/server/middleware');
const { getUserPluginAuthValue } = require('~/server/services/PluginService');
const { updateMCPServerTools } = require('~/server/services/Config/mcp');
const { reinitMCPServer } = require('~/server/services/Tools/mcp');
const { getLogStores } = require('~/cache');
const db = require('~/models');

const { maybeUninstallOAuthMCP } = require('~/server/controllers/UserController');
const router = Router();

function governedRuntimeRequest(req) {
  return (
    isGovernancePilotEnabled() && isGovernanceMCPExecutionEnabled() && req.query.view === 'runtime'
  );
}

function regularOAuthConfig(user, serverName, flow) {
  if (!isGovernanceMCPExecutionEnabled() || user?.provider !== 'openid') return;
  return getEligibleGovernedMCPOAuth(
    user,
    serverName,
    flow,
    getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  );
}

router.use((req, res, next) => {
  if (
    !isGovernancePilotEnabled() ||
    (req.method === 'GET' && /^\/[^/]+\/oauth\/callback\/?$/.test(req.path))
  )
    return next();
  return requireJwtAuth(req, res, () => {
    if (
      req.query.view === 'runtime' &&
      req.method === 'POST' &&
      (/^\/[^/]+\/oauth\/revoke\/?$/.test(req.path) || /^\/oauth\/cancel\/[^/]+\/?$/.test(req.path))
    ) {
      return next();
    }
    if (
      isGovernanceMCPExecutionEnabled() &&
      ((req.method === 'POST' && /^\/[^/]+\/oauth\/callback\/?$/.test(req.path)) ||
        (req.method === 'GET' && /^\/oauth\/status\/[^/]+\/?$/.test(req.path)) ||
        (governedRuntimeRequest(req) &&
          ((req.method === 'GET' &&
            ['/servers', '/tools', '/connection/status'].includes(req.path)) ||
            (req.method === 'POST' && /^\/[^/]+\/reinitialize$/.test(req.path)))))
    )
      return next();
    return requireGovernanceMCPAdministrator(req, res, next);
  });
});

const OAUTH_CSRF_COOKIE_PATH = '/api/mcp';
const setMCPSession = (req, res, next) =>
  isGovernancePilotEnabled() ? next() : setOAuthSession(req, res, next);
const failGovernanceMCPOAuth = createGovernanceMCPOAuthFailureHandler({
  getFlowManager: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  findUser: db.findUser,
  getServerConfig: (...args) => getMCPServersRegistry().getServerConfig(...args),
  getTerminationConfig: (serverName) =>
    getMCPServersRegistry().getGovernedOAuthTerminationConfig(serverName),
});

const cancelGovernanceMCPOAuth = createGovernanceMCPOAuthCancellation({
  getFlowManager: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  getServerConfig: (...args) => getMCPServersRegistry().getServerConfig(...args),
  getTerminationConfig: (serverName) =>
    getMCPServersRegistry().getGovernedOAuthTerminationConfig(serverName),
});

const completeGovernanceMCPOAuth = createGovernanceMCPOAuthCompletion({
  findUser: db.findUser,
  getEligibleConfig: regularOAuthConfig,
  getServerConfig: (...args) => getMCPServersRegistry().getServerConfig(...args),
  getTerminationConfig: (serverName) =>
    getMCPServersRegistry().getGovernedOAuthTerminationConfig(serverName),
  tokenMethods: {
    createToken: db.createToken,
    updateToken: db.updateToken,
    findToken: db.findToken,
  },
  handler: MCPOAuthHandler,
  storeAuthorization: (req, connectionId, params, generation, attemptId, registered) =>
    storeGovernanceMCPOAuth(
      req,
      connectionId,
      {
        ...params,
        lockConnection: (session) =>
          getMCPServersRegistry().lockGovernanceMCPOAuthConnection(
            params.serverName,
            connectionId,
            params.binding,
            session,
          ),
      },
      generation,
      attemptId,
      registered,
    ),
  withGeneration: withGovernanceMCPOAuthGeneration,
});

const getOAuthFlowId = (userId, serverName) =>
  getMCPAuthorizationFlowId(
    userId,
    serverName,
    (...args) => getMCPServersRegistry().getServerConfig(...args),
    MCPOAuthHandler,
  );

const reinitializeGovernanceMCP = createGovernanceMCPReinitialization({
  getRegistry: getMCPServersRegistry,
  getManager: getMCPManager,
  reinitialize: reinitMCPServer,
  getFlowId: getOAuthFlowId,
  getFlowManager: () => getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
  queueAudit: queueGovernanceMCPAudit,
});

const canAccessOAuthFlow = (flowId, userId) => {
  const parsed = MCPOAuthHandler.parseFlowId(flowId);
  if (!parsed) {
    return false;
  }
  if ((isGovernancePilotEnabled() || parsed.tenantId) && parsed.tenantId !== getTenantId()) {
    return false;
  }
  return parsed.userId === userId || (!isGovernancePilotEnabled() && parsed.userId === 'system');
};

const clearGetTokensFlow = async ({ flowManager, flowId, tokens }) => {
  const state = await flowManager.getFlowState(flowId, 'mcp_get_tokens');
  if (state?.type === 'mcp_get_tokens' && state.status === 'PENDING') {
    await flowManager.completeFlow(flowId, 'mcp_get_tokens', tokens);
    return;
  }
  await flowManager.deleteFlow(flowId, 'mcp_get_tokens');
};

const checkMCPUsePermissions = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE],
  getRoleByName: db.getRoleByName,
});

const checkMCPCreate = generateCheckAccess({
  permissionType: PermissionTypes.MCP_SERVERS,
  permissions: [Permissions.USE, Permissions.CREATE],
  getRoleByName: db.getRoleByName,
});

/**
 * Get all MCP tools available to the user
 * Returns only MCP tools, completely decoupled from regular LibreChat tools
 */
async function runtimeConnections(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    return await listGovernedMCP(req);
  } catch {
    res.status(503).json({ error: 'MCP policy is unavailable' });
  }
}

const checkMCPRuntimeOrUse = (req, res, next) =>
  governedRuntimeRequest(req) ? next() : checkMCPUsePermissions(req, res, next);

router.get('/tools', requireJwtAuth, checkMCPRuntimeOrUse, async (req, res) => {
  if (!governedRuntimeRequest(req)) return getMCPTools(req, res);
  const available = await runtimeConnections(req, res);
  if (!available) return;
  const servers = Object.create(null);
  for (const [name, config] of Object.entries(available.configs)) {
    servers[name] = {
      name,
      icon: config.iconPath ?? '',
      authenticated: false,
      authConfig: [],
      tools: [],
    };
  }
  for (const { serverName, connectionId, definition, name } of available.tools.values()) {
    const server = servers[serverName];
    server.authenticated = true;
    server.tools.push({
      name: definition.name,
      pluginKey: `mcp:${connectionId}:${name}`,
      description: definition.description ?? '',
    });
  }
  return res.json({ servers });
});

/**
 * Initiate OAuth flow
 * This endpoint is called when the user clicks the auth link in the UI
 */
router.get('/:serverName/oauth/initiate', requireJwtAuth, setOAuthSession, async (req, res) => {
  try {
    const { serverName } = req.params;
    const { userId, flowId } = req.query;
    const user = req.user;

    // Verify the userId matches the authenticated user
    if (typeof userId !== 'string' || userId !== user.id) {
      return res.status(403).json({ error: 'User mismatch' });
    }

    const expectedFlowId = await getOAuthFlowId(user.id, serverName);
    if (typeof flowId !== 'string' || flowId !== expectedFlowId) {
      logger.error('[MCP OAuth] Invalid flow ID for initiate request', {
        serverName,
        userId,
        flowId,
        expectedFlowId,
      });
      return res.status(403).json({ error: 'Flow mismatch' });
    }

    logger.debug('[MCP OAuth] Initiate request', { serverName, userId, flowId });

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    /** Flow state to retrieve OAuth config */
    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (!flowState) {
      logger.error('[MCP OAuth] Flow state not found', { flowId });
      return res.status(404).json({ error: 'Flow not found' });
    }

    const {
      authorizationUrl: storedAuthorizationUrl,
      serverName: flowServerName,
      userId: flowUserId,
      serverUrl,
      oauth: oauthConfig,
    } = flowState.metadata || {};

    if (flowUserId && flowUserId !== user.id) {
      logger.error('[MCP OAuth] Flow user mismatch', { flowId, userId, flowUserId });
      return res.status(403).json({ error: 'User mismatch' });
    }

    if (flowServerName && flowServerName !== serverName) {
      logger.error('[MCP OAuth] Flow server mismatch', { flowId, serverName, flowServerName });
      return res.status(400).json({ error: 'Invalid flow state' });
    }

    const pendingAge = flowState.createdAt ? Date.now() - flowState.createdAt : Infinity;
    const isFreshPendingFlow = flowState.status === 'PENDING' && pendingAge < PENDING_STALE_MS;
    if (!isFreshPendingFlow) {
      logger.error('[MCP OAuth] Flow is not active for initiation', {
        flowId,
        status: flowState.status,
        pendingAge,
      });
      return res.status(400).json({ error: 'Invalid flow state' });
    }

    if (typeof storedAuthorizationUrl === 'string' && storedAuthorizationUrl.length > 0) {
      logger.debug('[MCP OAuth] Reusing stored authorization URL', {
        serverName,
        userId,
        flowId,
      });
      setOAuthCsrfCookie(res, flowId, OAUTH_CSRF_COOKIE_PATH);
      return res.redirect(storedAuthorizationUrl);
    }

    if (!serverUrl || !oauthConfig) {
      logger.error('[MCP OAuth] Missing server URL or OAuth config in flow state');
      return res.status(400).json({ error: 'Invalid flow state' });
    }

    const configServers = await resolveConfigServers(req);
    const oauthHeaders = await getOAuthHeaders(serverName, userId, configServers);
    const registry = getMCPServersRegistry();
    const { allowedDomains, allowedAddresses } = await registry.resolveAllowlists({
      userId,
      role: req.user?.role,
    });
    const {
      authorizationUrl,
      flowId: oauthFlowId,
      flowMetadata,
    } = await MCPOAuthHandler.initiateOAuthFlow(
      serverName,
      serverUrl,
      userId,
      oauthHeaders,
      oauthConfig,
      allowedDomains,
      undefined,
      allowedAddresses,
      getTenantId(),
    );

    logger.debug(
      '[MCP OAuth] OAuth flow initiated',
      isGovernancePilotEnabled() ? { oauthFlowId } : { oauthFlowId, authorizationUrl },
    );

    const oldState = flowState.metadata?.state;
    if (typeof oldState === 'string') {
      await MCPOAuthHandler.deleteStateMapping(oldState, flowManager);
    }
    const metadataWithUrl = { ...flowMetadata, authorizationUrl, tenantId: getTenantId() };
    await flowManager.initFlow(oauthFlowId, 'mcp_oauth', metadataWithUrl);
    await MCPOAuthHandler.storeStateMapping(flowMetadata.state, oauthFlowId, flowManager);
    setOAuthCsrfCookie(res, oauthFlowId, OAUTH_CSRF_COOKIE_PATH);
    res.redirect(authorizationUrl);
  } catch (error) {
    logger.error(
      '[MCP OAuth] Failed to initiate OAuth',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to initiate OAuth' });
  }
});

/**
 * OAuth callback handler
 * This handles the OAuth callback after the user has authorized the application
 */
router.get('/:serverName/oauth/callback', (req, res) =>
  isGovernancePilotEnabled()
    ? showGovernanceMCPOAuthCallback(req, res)
    : handleOAuthCallback(req, res),
);
router.post('/:serverName/oauth/callback', (req, res) =>
  isGovernancePilotEnabled() ? handleOAuthCallback(req, res) : res.sendStatus(404),
);

async function handleOAuthCallback(req, res) {
  const basePath = getBasePath();
  const governed = isGovernancePilotEnabled();
  if (governed) res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  try {
    const { serverName } = req.params;
    const { code, state, error: oauthError } = (governed ? req.body : req.query) ?? {};

    logger.debug(
      '[MCP OAuth] Callback received',
      isGovernancePilotEnabled()
        ? {
            serverName,
            hasCode: Boolean(code),
            hasState: Boolean(state),
            hasError: Boolean(oauthError),
          }
        : { serverName, code: code ? 'present' : 'missing', state, error: oauthError },
    );

    if (oauthError && isGovernancePilotEnabled()) return failGovernanceMCPOAuth(req, res);

    if (oauthError) {
      const failure = isGovernancePilotEnabled() ? 'authorization_failed' : String(oauthError);
      logger.error('[MCP OAuth] OAuth error received', { error: failure });
      // Gate failFlow behind callback validation to prevent DoS via leaked state
      if (state && typeof state === 'string') {
        try {
          const flowsCache = getLogStores(CacheKeys.FLOWS);
          const flowManager = getFlowStateManager(flowsCache);
          const flowId = await MCPOAuthHandler.resolveStateToFlowId(state, flowManager);
          if (flowId) {
            const parsed = MCPOAuthHandler.parseFlowId(flowId);
            if (!parsed) {
              logger.warn('[MCP OAuth] Invalid flow ID format for OAuth error callback', {
                flowId,
              });
            } else {
              const hasCsrf = validateOAuthCsrf(req, res, flowId, OAUTH_CSRF_COOKIE_PATH);
              const hasSession = !hasCsrf && validateOAuthSession(req, parsed.userId);
              if (hasCsrf || hasSession) {
                await flowManager.failFlow(flowId, 'mcp_oauth', failure);
                logger.debug('[MCP OAuth] Marked flow as FAILED with OAuth error', {
                  flowId,
                  error: failure,
                });
              }
            }
          }
        } catch (err) {
          logger.debug('[MCP OAuth] Could not mark flow as failed', err);
        }
      }
      return res.redirect(`${basePath}/oauth/error?error=${encodeURIComponent(failure)}`);
    }

    if (!code || typeof code !== 'string') {
      logger.error('[MCP OAuth] Missing or invalid code');
      return res.redirect(`${basePath}/oauth/error?error=missing_code`);
    }

    if (!state || typeof state !== 'string') {
      logger.error('[MCP OAuth] Missing or invalid state');
      return res.redirect(`${basePath}/oauth/error?error=missing_state`);
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    const flowId = await MCPOAuthHandler.resolveStateToFlowId(state, flowManager);
    if (!flowId) {
      logger.error(
        '[MCP OAuth] Could not resolve state to flow ID',
        isGovernancePilotEnabled() ? { serverName } : { state },
      );
      return res.redirect(`${basePath}/oauth/error?error=invalid_state`);
    }
    logger.debug('[MCP OAuth] Resolved flow ID from state', { flowId });

    const parsedFlowId = MCPOAuthHandler.parseFlowId(flowId);
    if (!parsedFlowId) {
      logger.error('[MCP OAuth] Invalid flow ID format', { flowId });
      return res.redirect(`${basePath}/oauth/error?error=invalid_state`);
    }

    const hasCsrf = governed
      ? req.user?.id === parsedFlowId.userId && validateGovernanceMCPOAuthBrowser(req, flowId)
      : validateOAuthCsrf(req, res, flowId, OAUTH_CSRF_COOKIE_PATH);
    const hasSession = !governed && !hasCsrf && validateOAuthSession(req, parsedFlowId.userId);
    let hasActiveFlow = false;
    if (!hasCsrf && !hasSession && !isGovernancePilotEnabled()) {
      const pendingFlow = await flowManager.getFlowState(flowId, 'mcp_oauth');
      const pendingAge = pendingFlow?.createdAt ? Date.now() - pendingFlow.createdAt : Infinity;
      hasActiveFlow = pendingFlow?.status === 'PENDING' && pendingAge < PENDING_STALE_MS;
      if (hasActiveFlow) {
        logger.debug(
          '[MCP OAuth] CSRF/session cookies absent, validating via active PENDING flow',
          {
            flowId,
          },
        );
      }
    }

    if (!hasCsrf && !hasSession && !hasActiveFlow) {
      logger.error(
        '[MCP OAuth] CSRF validation failed: no valid CSRF cookie, session cookie, or active flow',
        {
          flowId,
          hasCsrfCookie: !!req.cookies?.[OAUTH_CSRF_COOKIE],
          hasSessionCookie: !!req.cookies?.[OAUTH_SESSION_COOKIE],
        },
      );
      return res.redirect(`${basePath}/oauth/error?error=csrf_validation_failed`);
    }

    logger.debug('[MCP OAuth] Getting flow state for flowId: ' + flowId);
    const flowState = await MCPOAuthHandler.getFlowState(flowId, flowManager);

    if (!flowState) {
      logger.error('[MCP OAuth] Flow state not found for flowId:', flowId);
      return res.redirect(`${basePath}/oauth/error?error=invalid_state`);
    }

    logger.debug('[MCP OAuth] Flow state details', {
      serverName: flowState.serverName,
      userId: flowState.userId,
      hasMetadata: !!flowState.metadata,
      hasClientInfo: !!flowState.clientInfo,
      hasCodeVerifier: !!flowState.codeVerifier,
    });

    /** Check if this flow has already been completed (idempotency protection) */
    const currentFlowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (
      currentFlowState?.status === 'COMPLETED' &&
      (!governed || currentFlowState.metadata?.state === state)
    ) {
      logger.warn('[MCP OAuth] Flow already completed, preventing duplicate token exchange', {
        flowId,
        serverName,
      });
      return res.redirect(`${basePath}/oauth/success?serverName=${encodeURIComponent(serverName)}`);
    }

    if (isGovernancePilotEnabled()) {
      return completeGovernanceMCPOAuth(req, res, {
        flowId,
        code,
        state,
        parsedFlowId,
        flowState,
        flowManager,
      });
    }

    logger.debug('[MCP OAuth] Completing OAuth flow');
    if (!flowState.oauthHeaders) {
      logger.warn(
        '[MCP OAuth] oauthHeaders absent from flow state — config-source server oauth_headers will be empty',
        { serverName, flowId },
      );
    }
    /**
     * Restore tenant context for the callback body. The callback is a cross-origin
     * redirect from the OAuth provider, so SameSite=Strict cookies (including the
     * JWT) are not sent. The tenantId was stored in the flow metadata at initiation
     * time when the user was authenticated.
     */
    const runWithTenant = async (fn) => {
      const flowTenantId = flowState.tenantId;
      if (flowTenantId && !getTenantId()) {
        return tenantStorage.run({ tenantId: flowTenantId }, fn);
      }
      return fn();
    };

    await runWithTenant(async () => {
      const oauthHeaders =
        flowState.oauthHeaders ?? (await getOAuthHeaders(serverName, flowState.userId));
      const tokens = await MCPOAuthHandler.completeOAuthFlow(
        flowId,
        code,
        flowManager,
        oauthHeaders,
      );
      logger.info('[MCP OAuth] OAuth flow completed');

      /** Persist tokens immediately so reconnection uses fresh credentials */
      if (flowState?.userId && tokens) {
        try {
          const tokenData = {
            userId: flowState.userId,
            serverName,
            tokens,
            createToken: db.createToken,
            updateToken: db.updateToken,
            findToken: db.findToken,
            clientInfo: flowState.clientInfo,
            metadata: MCPOAuthHandler.buildStoredClientMetadata(
              flowState.metadata,
              flowState.resourceMetadata,
            ),
          };
          await MCPTokenStorage.storeTokens(tokenData);
          logger.debug('[MCP OAuth] Stored OAuth tokens', {
            serverName,
            userId: flowState.userId,
          });
        } catch (error) {
          logger.error(
            '[MCP OAuth] Failed to store OAuth tokens after callback',
            isGovernancePilotEnabled() ? 'MCP operation failed' : error,
          );
          throw error;
        }
      }

      if (flowState?.userId && tokens) {
        /**
         * Clear any cached `mcp_get_tokens` flow result so subsequent lookups
         * re-fetch the freshly stored credentials instead of returning stale nulls.
         */
        if (typeof flowManager?.deleteFlow === 'function') {
          try {
            const tokenFlowId = MCPOAuthHandler.generateTokenFlowId(
              flowState.userId,
              serverName,
              flowState.tenantId,
            );
            await clearGetTokensFlow({
              flowManager,
              flowId: tokenFlowId,
              tokens,
            });
            if (tokenFlowId !== flowId) {
              await clearGetTokensFlow({
                flowManager,
                flowId,
                tokens,
              });
            }
          } catch (error) {
            logger.warn(
              '[MCP OAuth] Failed to clear cached token flow state',
              isGovernancePilotEnabled() ? 'MCP operation failed' : error,
            );
          }
        }
      }

      try {
        const mcpManager = getMCPManager(flowState.userId);
        logger.debug(`[MCP OAuth] Attempting to reconnect ${serverName} with new OAuth tokens`);

        if (flowState.userId !== 'system') {
          const user = { id: flowState.userId };

          /** Merged config (incl. Config-tier overlays) so the reconnection and
           *  the cache gate both see request-scoped servers the base registry
           *  lookup misses */
          let serverConfig;
          try {
            const allConfigs = await resolveAllMcpConfigs(flowState.userId);
            serverConfig = allConfigs?.[serverName];
          } catch (error) {
            logger.warn(
              `[MCP OAuth] Could not resolve server config for ${serverName} before reconnecting:`,
              isGovernancePilotEnabled() ? 'MCP operation failed' : error,
            );
          }

          const userConnection = await mcpManager.getUserConnection({
            user,
            serverName,
            flowManager,
            serverConfig,
            tokenMethods: {
              findToken: db.findToken,
              updateToken: db.updateToken,
              createToken: db.createToken,
              deleteTokens: db.deleteTokens,
            },
          });

          logger.info(
            `[MCP OAuth] Successfully reconnected ${serverName} for user ${flowState.userId}`,
          );

          const oauthReconnectionManager = getOAuthReconnectionManager();
          oauthReconnectionManager.clearReconnection(flowState.userId, serverName);

          const tools = await userConnection.fetchTools();
          await updateMCPServerTools({
            userId: flowState.userId,
            serverName,
            tools,
            serverConfig,
          });
        } else {
          logger.debug(`[MCP OAuth] System-level OAuth completed for ${serverName}`);
        }
      } catch (error) {
        logger.warn(
          `[MCP OAuth] Failed to reconnect ${serverName} after OAuth, but tokens are saved:`,
          isGovernancePilotEnabled() ? 'MCP operation failed' : error,
        );
      }

      /** ID of the flow that the tool/connection is waiting for */
      const toolFlowId = flowState.metadata?.toolFlowId;
      if (toolFlowId) {
        logger.debug('[MCP OAuth] Completing tool flow', { toolFlowId });
        const completed = await flowManager.completeFlow(toolFlowId, 'mcp_oauth', tokens);
        if (!completed) {
          logger.warn(
            '[MCP OAuth] Tool flow state not found during completion — waiter will time out',
            { toolFlowId },
          );
        }
      }
    }); /* end runWithTenant */

    /** Redirect to success page with flowId and serverName */
    const redirectUrl = `${basePath}/oauth/success?serverName=${encodeURIComponent(serverName)}`;
    res.redirect(redirectUrl);
  } catch (error) {
    logger.error(
      '[MCP OAuth] OAuth callback error',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.redirect(`${basePath}/oauth/error?error=callback_failed`);
  }
}

/**
 * Get OAuth tokens for a completed flow
 * This is primarily for user-level OAuth flows
 */
router.get('/oauth/tokens/:flowId', requireJwtAuth, async (req, res) => {
  try {
    const { flowId } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!canAccessOAuthFlow(flowId, user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (!flowState) {
      return res.status(404).json({ error: 'Flow not found' });
    }

    if (flowState.status !== 'COMPLETED') {
      return res.status(400).json({ error: 'Flow not completed' });
    }

    res.json({ tokens: flowState.result });
  } catch (error) {
    logger.error(
      '[MCP OAuth] Failed to get tokens',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to get tokens' });
  }
});

/**
 * Set CSRF binding cookie for OAuth flows initiated outside of HTTP request/response
 * (e.g. during chat via SSE). The frontend should call this before opening the OAuth URL
 * so the callback can verify the browser matches the flow initiator.
 */
router.post('/:serverName/oauth/bind', requireJwtAuth, setOAuthSession, async (req, res) => {
  try {
    const { serverName } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const flowId = await getOAuthFlowId(user.id, serverName);
    setOAuthCsrfCookie(res, flowId, OAUTH_CSRF_COOKIE_PATH);

    res.json({ success: true });
  } catch (error) {
    logger.error(
      '[MCP OAuth] Failed to set CSRF binding cookie',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to bind OAuth flow' });
  }
});

/**
 * Check OAuth flow status
 * This endpoint can be used to poll the status of an OAuth flow
 */
router.get('/oauth/status/:flowId', requireJwtAuth, async (req, res) => {
  try {
    const { flowId } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    if (!canAccessOAuthFlow(flowId, user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);

    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');
    if (!flowState) {
      return res.status(404).json({ error: 'Flow not found' });
    }

    const governed = isGovernancePilotEnabled();
    if (governed) res.set('Cache-Control', 'no-store');
    if (
      governed &&
      !MCPOAuthHandler.matchesGovernedView(flowState.metadata, req.query.view === 'runtime')
    ) {
      return res.json({
        status: 'FAILED',
        completed: false,
        failed: true,
        superseded: true,
        attemptGeneration: flowState.metadata?.governedAttempt?.attemptGeneration,
      });
    }
    res.json({
      status: flowState.status,
      completed: flowState.status === 'COMPLETED',
      failed: flowState.status === 'FAILED',
      ...(governed && {
        attemptId: getGovernanceMCPOAuthAttemptId(flowState.metadata?.state),
        attemptGeneration: flowState.metadata?.governedAttempt?.attemptGeneration,
      }),
      error: flowState.error && governed ? 'OAuth authorization failed' : flowState.error,
    });
  } catch (error) {
    logger.error(
      '[MCP OAuth] Failed to get flow status',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to get flow status' });
  }
});

/**
 * Cancel OAuth flow
 * This endpoint cancels a pending OAuth flow
 */
router.post('/oauth/cancel/:serverName', requireJwtAuth, async (req, res) => {
  if (isGovernancePilotEnabled()) return cancelGovernanceMCPOAuth(req, res);
  try {
    const { serverName } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    logger.info(`[MCP OAuth Cancel] Cancelling OAuth flow for ${serverName} by user ${user.id}`);

    const flowsCache = getLogStores(CacheKeys.FLOWS);
    const flowManager = getFlowStateManager(flowsCache);
    const flowId = await getOAuthFlowId(user.id, serverName);
    const flowState = await flowManager.getFlowState(flowId, 'mcp_oauth');

    if (!flowState) {
      logger.debug(`[MCP OAuth Cancel] No active flow found for ${serverName}`);
      return res.json({
        success: true,
        message: 'No active OAuth flow to cancel',
      });
    }

    await flowManager.failFlow(flowId, 'mcp_oauth', 'User cancelled OAuth flow');

    logger.info(`[MCP OAuth Cancel] Successfully cancelled OAuth flow for ${serverName}`);

    res.json({
      success: true,
      message: `OAuth flow for ${serverName} cancelled successfully`,
    });
  } catch (error) {
    logger.error(
      '[MCP OAuth Cancel] Failed to cancel OAuth flow',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to cancel OAuth flow' });
  }
});

/**
 * Reinitialize MCP server
 * This endpoint allows reinitializing a specific MCP server
 */
router.post(
  '/:serverName/reinitialize',
  requireJwtAuth,
  checkMCPRuntimeOrUse,
  setMCPSession,
  async (req, res) => {
    if (governedRuntimeRequest(req)) {
      const { serverName } = req.params;
      res.set('Cache-Control', 'no-store');
      try {
        const eligibility = await regularOAuthConfig(req.user, serverName);
        if (!eligibility) {
          return res.status(403).json({ success: false, error: 'OAuth is unavailable' });
        }
        const { config } = eligibility;
        const flowManager = getFlowStateManager(getLogStores(CacheKeys.FLOWS));
        let oauthUrl;
        const connection = await getMCPManager()
          .getUserConnection({
            user: req.user,
            serverName,
            serverConfig: config,
            flowManager,
            tokenMethods: {
              findToken: db.findToken,
              createToken: db.createToken,
              updateToken: db.updateToken,
              deleteTokens: db.deleteTokens,
            },
            ephemeralConnection: true,
            forceOAuthAuthorization: true,
            reviewedOAuthDestination: eligibility.routing,
            returnOnOAuth: true,
            oauthStart: async (url) => {
              oauthUrl = url;
            },
          })
          .catch((error) => {
            if (!oauthUrl) throw error;
          });
        await connection?.dispose();
        if (!oauthUrl) return res.sendStatus(503);
        const flowId = await getMCPAuthorizationFlowId(req.user.id, serverName, async () => config);
        const flow = await flowManager.getFlowState(flowId, 'mcp_oauth');
        const state = new URL(oauthUrl).searchParams.get('state');
        if (
          !flow?.metadata?.governedRuntime ||
          flow.status !== 'PENDING' ||
          flow.metadata.state !== state ||
          !sameGovernedMCPRuntimeConfig(
            config,
            (await regularOAuthConfig(req.user, serverName, flow.metadata))?.config,
          )
        ) {
          return res.status(403).json({ success: false, error: 'OAuth is unavailable' });
        }
        const pending = await MCPOAuthHandler.getPendingGovernedAuthorization(
          flowId,
          flowManager,
          true,
          oauthUrl,
        );
        if (!pending)
          return res.status(503).json({ success: false, error: 'OAuth is unavailable' });
        const id = getGovernanceMCPOAuthAttemptId(pending.metadata.state);
        if (!id) return res.sendStatus(503);
        bindGovernanceMCPOAuthBrowser(req, res, flowId);
        return res.json({
          success: true,
          oauthRequired: true,
          oauthUrl,
          serverName,
          oauthAttempt: {
            id,
            flowId,
            generation: pending.metadata.governedAttempt?.attemptGeneration,
          },
        });
      } catch {
        return res.status(503).json({ success: false, error: 'OAuth is unavailable' });
      }
    }
    if (isGovernancePilotEnabled()) return reinitializeGovernanceMCP(req, res);
    try {
      const { serverName } = req.params;
      const user = createSafeUser(req.user);

      if (!user.id) {
        return res.status(401).json({ error: 'User not authenticated' });
      }

      logger.info(`[MCP Reinitialize] Reinitializing server: ${serverName}`);

      const configServers = await resolveConfigServers(req);
      const serverConfig = await getMCPServersRegistry().getServerConfig(
        serverName,
        user.id,
        configServers,
      );
      if (!serverConfig) {
        return res.status(404).json({
          error: `MCP server '${serverName}' not found in configuration`,
        });
      }

      const mcpManager = getMCPManager();
      await mcpManager.disconnectUserConnection(user.id, serverName);
      logger.info(
        `[MCP Reinitialize] Disconnected existing user connection for server: ${serverName}`,
      );

      /** @type {Record<string, Record<string, string>> | undefined} */
      let userMCPAuthMap;
      if (serverConfig.customUserVars && typeof serverConfig.customUserVars === 'object') {
        userMCPAuthMap = await getUserMCPAuthMap({
          userId: user.id,
          servers: [serverName],
          findPluginAuthsByKeys: db.findPluginAuthsByKeys,
        });
      }

      const result = await reinitMCPServer({
        user,
        serverName,
        serverConfig,
        configServers,
        userMCPAuthMap,
      });

      if (!result) {
        return res.status(500).json({ error: 'Failed to reinitialize MCP server for user' });
      }

      const { success, message, oauthRequired, oauthUrl } = result;
      if (oauthRequired) {
        const flowId = await getOAuthFlowId(user.id, serverName);
        setOAuthCsrfCookie(res, flowId, OAUTH_CSRF_COOKIE_PATH);
      }

      res.json({
        success,
        message,
        oauthUrl,
        serverName,
        oauthRequired,
      });
    } catch (error) {
      logger.error(
        '[MCP Reinitialize] Unexpected error',
        isGovernancePilotEnabled() ? 'MCP operation failed' : error,
      );
      res.status(500).json({ error: 'Internal server error' });
    }
  },
);

/**
 * Get connection status for all MCP servers
 * This endpoint returns all app level and user-scoped connection statuses from MCPManager without disconnecting idle connections
 */
router.get('/connection/status', requireJwtAuth, async (req, res) => {
  try {
    if (governedRuntimeRequest(req)) {
      const available = await runtimeConnections(req, res);
      if (!available) return;
      const userConnections = getMCPManager().getUserConnections(req.user.id) ?? new Map();
      const oauthServers = new Set(
        Object.entries(available.configs)
          .filter(([, config]) => !config.apiKey && isOAuthServer(config))
          .map(([name]) => name),
      );
      const connected = new Set([...available.tools.values()].map(({ serverName }) => serverName));
      const entries = await Promise.all(
        Object.entries(available.configs).map(async ([name, config]) => {
          if (connected.has(name)) {
            const requiresOAuth = oauthServers.has(name);
            const binding = requiresOAuth && getGovernanceMCPOAuthBinding(config);
            const { oauthAttempt } = binding
              ? await checkOAuthFlowStatus(req.user.id, name, getTenantId(), binding, true)
              : {};
            return [
              name,
              {
                connectionState: 'connected',
                requiresOAuth,
                ...(requiresOAuth && { authorizationComplete: true }),
                ...(oauthAttempt && { oauthAttempt }),
              },
            ];
          }
          const status = await getServerConnectionStatus(
            req.user.id,
            name,
            config,
            new Map(),
            userConnections,
            oauthServers,
            true,
          );
          if (available.reauthorization.has(name)) {
            return [
              name,
              {
                ...status,
                connectionState: status.oauthAttempt ? 'connecting' : 'disconnected',
              },
            ];
          }
          return [name, status];
        }),
      );
      return res.json({
        success: true,
        connectionStatus: Object.fromEntries(entries),
        oauthTimeout: mcpSettings.OAUTH_HANDLING_TIMEOUT,
      });
    }
    if (isGovernancePilotEnabled()) res.set('Cache-Control', 'no-store');
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const { mcpConfig, appConnections, userConnections, oauthServers } = await getMCPSetupData(
      user.id,
      { role: user.role, tenantId: getTenantId() },
    );
    const connectionStatus = {};

    for (const [serverName, config] of Object.entries(mcpConfig)) {
      try {
        connectionStatus[serverName] = await getServerConnectionStatus(
          user.id,
          serverName,
          config,
          appConnections,
          userConnections,
          oauthServers,
        );
      } catch (error) {
        const message = `Failed to get status for server "${serverName}"`;
        logger.error(
          `[MCP Connection Status] ${message},`,
          isGovernancePilotEnabled() ? 'MCP operation failed' : error,
        );
        connectionStatus[serverName] = {
          connectionState: 'error',
          requiresOAuth: oauthServers.has(serverName),
          error: message,
        };
      }
    }

    res.json({
      success: true,
      connectionStatus,
      oauthTimeout: mcpSettings.OAUTH_HANDLING_TIMEOUT,
    });
  } catch (error) {
    logger.error(
      '[MCP Connection Status] Failed to get connection status',
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to get connection status' });
  }
});

/**
 * Get connection status for a single MCP server
 * This endpoint returns the connection status for a specific server for a given user
 */
router.get('/connection/status/:serverName', requireJwtAuth, async (req, res) => {
  try {
    const user = req.user;
    const { serverName } = req.params;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const { mcpConfig, appConnections, userConnections, oauthServers } = await getMCPSetupData(
      user.id,
      { role: user.role, tenantId: getTenantId() },
    );

    if (!mcpConfig[serverName]) {
      return res
        .status(404)
        .json({ error: `MCP server '${serverName}' not found in configuration` });
    }

    const serverStatus = await getServerConnectionStatus(
      user.id,
      serverName,
      mcpConfig[serverName],
      appConnections,
      userConnections,
      oauthServers,
    );

    res.json({
      success: true,
      serverName,
      connectionStatus: serverStatus.connectionState,
      requiresOAuth: serverStatus.requiresOAuth,
      ...(serverStatus.authorizationComplete != null
        ? { authorizationComplete: serverStatus.authorizationComplete }
        : {}),
    });
  } catch (error) {
    logger.error(
      `[MCP Per-Server Status] Failed to get connection status for ${req.params.serverName}`,
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to get connection status' });
  }
});

/**
 * Check which authentication values exist for a specific MCP server
 * This endpoint returns only boolean flags indicating if values are set, not the actual values
 */
router.get('/:serverName/auth-values', requireJwtAuth, checkMCPUsePermissions, async (req, res) => {
  try {
    const { serverName } = req.params;
    const user = req.user;

    if (!user?.id) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const configServers = await resolveConfigServers(req);
    const serverConfig = await getMCPServersRegistry().getServerConfig(
      serverName,
      user.id,
      configServers,
    );
    if (!serverConfig) {
      return res.status(404).json({
        error: `MCP server '${serverName}' not found in configuration`,
      });
    }

    const pluginKey = `${Constants.mcp_prefix}${serverName}`;
    const authValueFlags = {};

    if (serverConfig.customUserVars && typeof serverConfig.customUserVars === 'object') {
      for (const varName of Object.keys(serverConfig.customUserVars)) {
        try {
          const value = await getUserPluginAuthValue(user.id, varName, false, pluginKey);
          authValueFlags[varName] = !!(value && value.length > 0);
        } catch (err) {
          logger.error(
            `[MCP Auth Value Flags] Error checking ${varName} for user ${user.id}:`,
            err,
          );
          authValueFlags[varName] = false;
        }
      }
    }

    res.json({
      success: true,
      serverName,
      authValueFlags,
    });
  } catch (error) {
    logger.error(
      `[MCP Auth Value Flags] Failed to check auth value flags for ${req.params.serverName}`,
      isGovernancePilotEnabled() ? 'MCP operation failed' : error,
    );
    res.status(500).json({ error: 'Failed to check auth value flags' });
  }
});

async function getOAuthHeaders(serverName, userId, configServers) {
  const serverConfig = await getMCPServersRegistry().getServerConfig(
    serverName,
    userId,
    configServers,
  );
  return serverConfig?.oauth_headers ?? {};
}

const governanceMCP = createGovernanceMCPHandlers({
  getTerminationConfig: (serverName) =>
    getMCPServersRegistry().getGovernedOAuthTerminationConfig(serverName),
  getRegistry: getMCPServersRegistry,
  getManager: getMCPManager,
  discover: ({ user, serverName, serverConfig }) =>
    getMCPManager().discoverServerTools({
      user,
      serverName,
      serverConfig,
      flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      tokenMethods: {
        findToken: db.findToken,
        createToken: db.createToken,
        updateToken: db.updateToken,
        deleteTokens: db.deleteTokens,
      },
      throwOnError: true,
    }),
  revoke: maybeUninstallOAuthMCP,
});
function requireGovernanceMCPPilot(_req, res, next) {
  return isGovernancePilotEnabled() ? next() : res.sendStatus(404);
}

router.get('/servers/:serverName/inspect', requireGovernanceMCPPilot, governanceMCP.inspect);
router.get(
  '/servers/:serverName/definitions',
  requireGovernanceMCPPilot,
  governanceMCP.definitions,
);
router.post('/:serverName/oauth/revoke', requireGovernanceMCPPilot, governanceMCP.revoke);

/**
MCP Server CRUD Routes (User-Managed MCP Servers)
*/

/**
 * Get list of accessible MCP servers
 * @route GET /api/mcp/servers
 * @param {Object} req.query - Query parameters for pagination and search
 * @param {number} [req.query.limit] - Number of results per page
 * @param {string} [req.query.after] - Pagination cursor
 * @param {string} [req.query.search] - Search query for title/description
 * @returns {MCPServerListResponse} 200 - Success response - application/json
 */
router.get('/servers', requireJwtAuth, checkMCPRuntimeOrUse, async (req, res) => {
  if (!governedRuntimeRequest(req)) return getMCPServersList(req, res);
  const available = await runtimeConnections(req, res);
  if (!available) return;
  return res.json(
    Object.fromEntries(
      Object.entries(available.configs).map(([name, config]) => [
        name,
        {
          type: config.type,
          title: config.title,
          description: config.description,
          iconPath: config.iconPath,
          dbId: config.dbId,
          chatMenu: config.chatMenu,
          requiresOAuth: !config.apiKey && isOAuthServer(config),
        },
      ]),
    ),
  );
});

/**
 * Create a new MCP server
 * @route POST /api/mcp/servers
 * @param {MCPServerCreateParams} req.body - The MCP server creation parameters.
 * @returns {MCPServer} 201 - Success response - application/json
 */
router.post('/servers', requireJwtAuth, checkMCPCreate, createMCPServerController);

/**
 * Get single MCP server by ID
 * @route GET /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @returns {MCPServer} 200 - Success response - application/json
 */
router.get(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPUsePermissions,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.VIEW,
    resourceIdParam: 'serverName',
  }),
  getMCPServerById,
);

/**
 * Update MCP server
 * @route PATCH /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @param {MCPServerUpdateParams} req.body - The MCP server update parameters.
 * @returns {MCPServer} 200 - Success response - application/json
 */
router.patch(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPCreate,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.EDIT,
    resourceIdParam: 'serverName',
  }),
  updateMCPServerController,
);

/**
 * Delete MCP server
 * @route DELETE /api/mcp/servers/:serverName
 * @param {string} req.params.serverName - MCP server identifier.
 * @returns {Object} 200 - Success response - application/json
 */
router.delete(
  '/servers/:serverName',
  requireJwtAuth,
  checkMCPCreate,
  canAccessMCPServerResource({
    requiredPermission: PermissionBits.DELETE,
    resourceIdParam: 'serverName',
  }),
  deleteMCPServerController,
);

module.exports = router;
