import { useCallback, useState, useMemo, useRef, useEffect } from 'react';
import { useAtom, useStore } from 'jotai';
import { useParams } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import {
  Constants,
  QueryKeys,
  MCPOptions,
  Permissions,
  PermissionBits,
  ResourceType,
  PermissionTypes,
  dataService,
} from 'librechat-data-provider';
import {
  invalidateMCPTools,
  useCancelMCPOAuthMutation,
  useUpdateUserPluginsMutation,
  useReinitializeMCPServerMutation,
  useGetAllEffectivePermissionsQuery,
} from 'librechat-data-provider/react-query';
import type {
  TUpdateUserPlugins,
  TPlugin,
  TUser,
  MCPServersResponse,
  MCPServersListResponse,
  MCPConnectionStatusResponse,
  MCPOAuthAttempt,
} from 'librechat-data-provider';
import type { MCPServerInitState } from '~/store/mcp';
import type { ConfigFieldDetail } from '~/common';
import {
  canAuthorizeRuntimeMCP,
  eligibleRuntimeMCPTools,
  getRuntimeMCPEligibility,
  getRuntimeMCPStatusObservation,
  refreshRuntimeMCPEligibility,
  runtimeEligibilityKey,
  useRuntimeMCPEligibility,
} from '~/data-provider/MCP/eligibility';
import {
  useLocalize,
  useHasAccess,
  useMCPSelect,
  useMCPConnectionStatus,
  useAuthContext,
} from '~/hooks';
import {
  getServerInitState,
  mcpServerInitStatesAtom,
  runtimeMCPServerInitStatesAtom,
} from '~/store/mcp';
import {
  refreshMCPServerDefinitions,
  useRevokeMCPAuthorizationMutation,
} from '~/data-provider/MCP';
import { useMCPAdministration } from '~/components/SidePanel/MCPBuilder/administration';
import { useGetStartupConfig, useMCPServersQuery } from '~/data-provider';
import { getResponseStatus } from '~/utils/errors';

export interface MCPServerDefinition {
  serverName: string;
  config: MCPOptions & { updatedAt?: number };
  dbId?: string; // MongoDB ObjectId for database servers (used for permissions)
  effectivePermissions: number; // Permission bits (VIEW=1, EDIT=2, DELETE=4, SHARE=8)
  consumeOnly?: boolean;
}

// Poll intervals are kept local since they're timer references that can't be serialized
// The init states (isInitializing, isCancellable, etc.) are stored in the global Jotai atom
type PollIntervals = Record<string, NodeJS.Timeout | null>;

const ordinaryCatalogKey = [QueryKeys.mcpServers] as const;
const lastOrdinaryCatalog = new WeakMap<
  object,
  { ownerId: string; menuNames: ReadonlySet<string> }
>();

function isSameOAuthAttempt(current: MCPOAuthAttempt | undefined, expected: MCPOAuthAttempt) {
  return current?.id === expected.id && current.flowId === expected.flowId;
}

function isChatMenuServer(config: Pick<MCPOptions, 'chatMenu'>, consumeOnly?: boolean) {
  return config.chatMenu !== false && !consumeOnly;
}

export function useMCPServerManager({
  conversationId,
  storageContextKey,
  specName,
  ownsChatSelection = false,
  recoverPendingOAuth = false,
  refreshRuntimeOnMount = true,
}: {
  conversationId?: string | null;
  storageContextKey?: string;
  specName?: string | null;
  ownsChatSelection?: boolean;
  recoverPendingOAuth?: boolean;
  refreshRuntimeOnMount?: boolean;
} = {}) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { conversationId: routeConversationId } = useParams();
  const userId = user?.id;
  const tenantId = user?.tenantId;
  const runtimeIdentity = useMemo(
    () => (userId ? { id: userId, tenantId } : undefined),
    [userId, tenantId],
  );
  const runtimeOwnerId = runtimeIdentity && JSON.stringify([userId, tenantId]);
  const administration = useMCPAdministration();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  /** Retained for `interface.mcpServers.placeholder` used by `placeholderText` below */
  const { data: startupConfig } = useGetStartupConfig();
  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });

  const governedChat = startupConfig?.governancePilotEnabled === true && !administration;
  const runtime = governedChat && startupConfig?.governanceMCPExecutionEnabled === true;
  const mcpEnabled =
    administration || runtime || (canUseMcp && startupConfig != null && !governedChat);
  const serversQuery = useMCPServersQuery({ enabled: mcpEnabled && !runtime });
  const {
    query: runtimeQuery,
    current: currentRuntime,
    statusObservation,
  } = useRuntimeMCPEligibility({
    user: runtimeIdentity,
    enabled: runtime,
    conversationId: conversationId == null ? undefined : (routeConversationId ?? conversationId),
    refreshOnMount: refreshRuntimeOnMount,
    pollPendingOAuth: true,
  });
  const listingQuery = runtime ? runtimeQuery : serversQuery;
  const { isLoading, isError, isFetching: isFetchingServers } = listingQuery;
  const refreshRuntime = useCallback(
    () => refreshRuntimeMCPEligibility(queryClient, runtimeIdentity),
    [queryClient, runtimeIdentity],
  );
  const refetchServers = runtime ? refreshRuntime : serversQuery.refetch;
  const loadedServers = runtime ? currentRuntime?.servers : serversQuery.data;

  // Fetch effective permissions for all MCP servers
  const { data: permissionsMap } = useGetAllEffectivePermissionsQuery(ResourceType.MCPSERVER, {
    enabled: mcpEnabled && !administration && !runtime,
  });

  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [selectedToolForConfig, setSelectedToolForConfig] = useState<TPlugin | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const availableMCPServers: MCPServerDefinition[] = useMemo<MCPServerDefinition[]>(() => {
    const definitions: MCPServerDefinition[] = [];
    if (loadedServers && mcpEnabled && (!runtime || !isError)) {
      for (const [serverName, metadata] of Object.entries(loadedServers)) {
        if (
          currentRuntime &&
          eligibleRuntimeMCPTools(currentRuntime, serverName).length === 0 &&
          !canAuthorizeRuntimeMCP(currentRuntime, serverName)
        ) {
          continue;
        }
        const { dbId, consumeOnly, ...config } = metadata;
        if (
          administration &&
          (!dbId || !['http', 'streamable-http', 'sse'].includes(config.type ?? ''))
        ) {
          continue;
        }

        // Get effective permissions from the permissions map using _id
        // Fall back to 1 (VIEW) for YAML-based servers without _id
        const resourcePermissions = dbId && permissionsMap?.[dbId] ? permissionsMap[dbId] : 1;
        const effectivePermissions = administration
          ? PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE
          : resourcePermissions;

        definitions.push({
          serverName,
          dbId,
          effectivePermissions,
          consumeOnly,
          config,
        });
      }
    }
    return definitions;
  }, [loadedServers, permissionsMap, administration, mcpEnabled, runtime, isError, currentRuntime]);

  // Memoize filtered servers for useMCPSelect to prevent infinite loops
  const menuServers = useMemo(
    () =>
      availableMCPServers.filter(({ config, consumeOnly }) =>
        isChatMenuServer(config, consumeOnly),
      ),
    [availableMCPServers],
  );

  useEffect(() => {
    const servers = serversQuery.data;
    if (!ownsChatSelection || governedChat || !mcpEnabled || !runtimeOwnerId || !servers) return;
    const entry = queryClient.getQueryCache().find(ordinaryCatalogKey);
    if (entry && Object.keys(servers).length > 0) {
      lastOrdinaryCatalog.set(entry, {
        ownerId: runtimeOwnerId,
        menuNames: new Set(menuServers.map(({ serverName }) => serverName)),
      });
    }
  }, [
    ownsChatSelection,
    governedChat,
    mcpEnabled,
    runtimeOwnerId,
    queryClient,
    serversQuery.data,
    menuServers,
  ]);

  const filterOrdinaryChatSelection = useCallback(
    (selection: string[], current: string[]) => {
      // A dialog can finish after unmounting. Keep the composer's last known menu
      // exclusions through an empty response for the same user and cache entry.
      const entry = queryClient.getQueryCache().find<MCPServersListResponse>(ordinaryCatalogKey);
      const live = entry?.state.data;
      const last = entry && lastOrdinaryCatalog.get(entry);
      const canAdd =
        live && Object.keys(live).length > 0
          ? (name: string) =>
              Object.hasOwn(live, name) && isChatMenuServer(live[name], live[name].consumeOnly)
          : last && last.ownerId === runtimeOwnerId
            ? (name: string) => last.menuNames.has(name)
            : undefined;
      // The composer reconciles existing choices with the active model spec.
      return canAdd
        ? selection.filter((name) => current.includes(name) || canAdd(name))
        : selection;
    },
    [queryClient, runtimeOwnerId],
  );

  const selectableServers = useMemo(
    () =>
      currentRuntime
        ? menuServers.filter(
            ({ serverName }) => eligibleRuntimeMCPTools(currentRuntime, serverName).length > 0,
          )
        : menuServers,
    [currentRuntime, menuServers],
  );

  const {
    mcpValues,
    setMCPValues,
    prepareMCPAutoSelection,
    hasUnavailableSelection,
    isPinned,
    setIsPinned,
  } = useMCPSelect({
    conversationId,
    storageContextKey,
    servers: selectableServers,
    allServers: availableMCPServers,
    specName,
    ownsChatSelection,
    governedRuntime: runtime,
    enabled: !administration && startupConfig != null && (!governedChat || runtime),
    discardUnavailable: currentRuntime != null,
    filterChatSelection: governedChat ? undefined : filterOrdinaryChatSelection,
  });

  // Check if specific permission bit is set
  const checkEffectivePermission = useCallback(
    (effectivePermissions: number, permissionBit: number): boolean => {
      return (effectivePermissions & permissionBit) !== 0;
    },
    [],
  );

  const reinitializeMutation = useReinitializeMCPServerMutation(runtime);
  const revokeAuthorizationMutation = useRevokeMCPAuthorizationMutation(runtime, {
    onSuccess: ({ provider_revocation: provider }) => {
      const failed = provider?.outcome === 'failure';
      const retryable = ['provider_unavailable', 'provider_rejected', 'provider_error'];
      const providerFailureMessage = retryable.includes(provider?.reason ?? '')
        ? 'com_ui_mcp_disconnected_provider_retry'
        : 'com_ui_mcp_disconnected_provider_failed';
      const failureMessage =
        provider?.reason === 'not_attempted'
          ? 'com_ui_mcp_disconnected_no_revocation_endpoint'
          : providerFailureMessage;
      showToast({
        message: localize(failed ? failureMessage : 'com_nav_mcp_access_revoked'),
        status: failed ? 'error' : 'success',
      });
    },
    onError: () =>
      showToast({ message: localize('com_nav_mcp_vars_update_error'), status: 'error' }),
  });
  const cancelOAuthMutation = useCancelMCPOAuthMutation(runtime);

  const updateUserPluginsMutation = useUpdateUserPluginsMutation({
    onSuccess: async (_data, variables) => {
      const isRevoke = variables.action === 'uninstall';
      const message = isRevoke
        ? localize('com_nav_mcp_access_revoked')
        : localize('com_nav_mcp_vars_updated');
      showToast({ message, status: 'success' });

      /** Deselect server from mcpValues when revoking access */
      if (isRevoke && variables.pluginKey?.startsWith(Constants.mcp_prefix)) {
        const serverName = variables.pluginKey.replace(Constants.mcp_prefix, '');
        setMCPValues((current) => current.filter((name) => name !== serverName));
      }

      await Promise.all([
        queryClient.invalidateQueries([QueryKeys.mcpServers]),
        invalidateMCPTools(queryClient),
        queryClient.invalidateQueries([QueryKeys.mcpAuthValues]),
        queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]),
      ]);
    },
    onError: (error: unknown) => {
      console.error('Error updating MCP auth:', error);
      showToast({
        message: localize('com_nav_mcp_vars_update_error'),
        status: 'error',
      });
    },
  });

  const initStatesAtom = runtime ? runtimeMCPServerInitStatesAtom : mcpServerInitStatesAtom;
  const [serverInitStates, setServerInitStates] = useAtom(initStatesAtom);
  const serverInitStore = useStore();
  const runtimeOwner = useRef<typeof runtimeIdentity>();
  runtimeOwner.current = runtime ? runtimeIdentity : undefined;
  const isCurrentRuntimeOwner = useCallback(() => {
    if (!runtimeIdentity || runtimeOwner.current !== runtimeIdentity) return false;
    const user = queryClient.getQueryData<TUser>([QueryKeys.user]);
    return !user || (user.id === runtimeIdentity.id && user.tenantId === runtimeIdentity.tenantId);
  }, [queryClient, runtimeIdentity]);
  const getManagedInitState = useCallback(
    (serverName: string) => {
      const state = getServerInitState(serverInitStates, serverName);
      return runtime && (!runtimeOwnerId || state.oauthOwnerId !== runtimeOwnerId)
        ? getServerInitState({}, serverName)
        : state;
    },
    [runtime, runtimeOwnerId, serverInitStates],
  );

  // Poll intervals are kept local (not serializable)
  const pollIntervalsRef = useRef<PollIntervals>({});

  const hiddenPendingOAuthServers = useMemo(() => {
    if (!runtime || !runtimeOwnerId) return [];
    const visible = new Set(menuServers.map(({ serverName }) => serverName));
    const pending = new Set<string>();
    for (const [name, state] of Object.entries(serverInitStates)) {
      if (state.oauthAttempt && state.oauthOwnerId === runtimeOwnerId) pending.add(name);
    }
    return [...pending].filter((name) => !visible.has(name));
  }, [runtime, runtimeOwnerId, menuServers, serverInitStates]);

  const updateServerInitState = useCallback(
    (serverName: string, updates: Partial<MCPServerInitState>) => {
      setServerInitStates((prev) => {
        const currentState = getServerInitState(prev, serverName);
        return {
          ...prev,
          [serverName]: { ...currentState, ...updates },
        };
      });
    },
    [setServerInitStates],
  );

  const stopServerPolling = useCallback((serverName: string) => {
    const timer = pollIntervalsRef.current[serverName];
    if (timer) clearTimeout(timer);
    pollIntervalsRef.current[serverName] = null;
  }, []);

  const cleanupServerState = useCallback(
    (serverName: string, attempt?: MCPOAuthAttempt) => {
      const current = getServerInitState(serverInitStore.get(initStatesAtom), serverName);
      if (runtime && current.oauthOwnerId !== runtimeOwnerId) return;
      if (attempt && !isSameOAuthAttempt(current.oauthAttempt, attempt)) return;

      stopServerPolling(serverName);
      // Reset global init state
      updateServerInitState(serverName, {
        isInitializing: false,
        oauthUrl: null,
        oauthStartTime: null,
        oauthAttempt: undefined,
        localOAuthInitialization: undefined,
        ...(current.oauthAttemptGeneration == null && { oauthOwnerId: undefined }),
        isCancellable: false,
      });
    },
    [
      initStatesAtom,
      serverInitStore,
      stopServerPolling,
      updateServerInitState,
      runtime,
      runtimeOwnerId,
    ],
  );

  const observeRuntimeAttempt = useCallback(
    (
      serverName: string,
      attempt: MCPOAuthAttempt | Pick<MCPOAuthAttempt, 'generation'>,
      previous: MCPServerInitState,
      {
        oauthUrl,
        terminal = false,
        localOAuthInitialization,
      }: {
        oauthUrl?: string;
        terminal?: boolean;
        localOAuthInitialization?: MCPServerInitState['localOAuthInitialization'];
      } = {},
    ) => {
      if (!runtimeOwnerId || !isCurrentRuntimeOwner()) return false;
      const current = getServerInitState(serverInitStore.get(initStatesAtom), serverName);
      if (current.oauthOwnerId && current.oauthOwnerId !== runtimeOwnerId && current !== previous) {
        return false;
      }
      const sameAttempt =
        current.oauthOwnerId === runtimeOwnerId &&
        'id' in attempt &&
        isSameOAuthAttempt(current.oauthAttempt, attempt);
      const highest =
        current.oauthOwnerId === runtimeOwnerId ? current.oauthAttemptGeneration : undefined;
      if (
        highest != null &&
        (attempt.generation == null ||
          attempt.generation < highest ||
          (attempt.generation === highest && !sameAttempt))
      ) {
        return false;
      }
      // An old server or cached flow may omit the generation. Keep the in-flight read guard.
      if (attempt.generation == null && current !== previous && !sameAttempt) return false;
      if (terminal) {
        stopServerPolling(serverName);
        updateServerInitState(serverName, {
          ...getServerInitState({}, serverName),
          oauthAttemptGeneration: attempt.generation,
          oauthOwnerId: runtimeOwnerId,
        });
        return true;
      }
      if (!('id' in attempt) || (sameAttempt && (!oauthUrl || current.oauthUrl))) return false;
      updateServerInitState(serverName, {
        ...getServerInitState({}, serverName),
        oauthUrl: oauthUrl ?? null,
        oauthStartTime: oauthUrl ? Date.now() : null,
        oauthAttempt: attempt,
        oauthAttemptGeneration: attempt.generation,
        oauthOwnerId: runtimeOwnerId,
        localOAuthInitialization:
          localOAuthInitialization ??
          (current.oauthOwnerId === runtimeOwnerId ? current.localOAuthInitialization : undefined),
        isCancellable: true,
        isInitializing: true,
      });
      return true;
    },
    [
      initStatesAtom,
      serverInitStore,
      stopServerPolling,
      updateServerInitState,
      runtimeOwnerId,
      isCurrentRuntimeOwner,
    ],
  );

  const completeRuntimeInitialization = useCallback(
    async ({
      serverName,
      attempt,
      generation,
      isCurrent,
      refreshed,
      confirmed,
      select,
      cleanup,
      successMessage,
    }: {
      serverName: string;
      attempt?: MCPOAuthAttempt;
      generation?: number;
      isCurrent: () => boolean;
      refreshed: Promise<void>;
      confirmed?: Promise<boolean>;
      select: () => void;
      cleanup?: () => void;
      successMessage: 'com_ui_mcp_authenticated_success' | 'com_ui_mcp_initialized_success';
    }) => {
      const filters = { queryKey: runtimeEligibilityKey(runtimeIdentity), exact: true };
      const cache = queryClient.getQueryCache();
      const query = cache.find(filters.queryKey);
      if (!query) return;

      const isApplicable = () =>
        isCurrentRuntimeOwner() && isCurrent() && cache.find(filters.queryKey) === query;
      if (!isApplicable() || (confirmed && !(await confirmed))) return;
      await refreshed;
      // Focus and reconnect cancel the old promise. Join the replacement without restarting it.
      while (isApplicable() && !query.isDisabled() && query.state.fetchStatus !== 'idle') {
        await queryClient.refetchQueries(filters, { cancelRefetch: false });
      }
      if (!isApplicable() || query.state.fetchStatus !== 'idle') return;

      // The status response can report a replacement before the recovery effect has run.
      const observed = getRuntimeMCPStatusObservation(queryClient, runtimeIdentity)?.status
        .connectionStatus[serverName]?.oauthAttempt;
      if (
        observed &&
        (generation == null
          ? !attempt || !isSameOAuthAttempt(observed, attempt)
          : observed.generation != null && observed.generation > generation)
      ) {
        return;
      }

      const latest = getRuntimeMCPEligibility(queryClient, runtimeIdentity);
      const config = latest?.servers[serverName];
      if (!latest || !config || eligibleRuntimeMCPTools(latest, serverName).length === 0) {
        showToast({ message: localize('com_ui_mcp_init_failed'), status: 'error' });
      } else {
        showToast({ message: localize(successMessage, { 0: serverName }), status: 'success' });
        if (isChatMenuServer(config, config.consumeOnly)) select();
      }
      cleanup?.();
    },
    [queryClient, runtimeIdentity, isCurrentRuntimeOwner, showToast, localize],
  );

  const startServerPolling = useCallback(
    function startPolling(
      serverName: string,
      oauthAttempt?: MCPOAuthAttempt,
      selectOnCompletion?: () => void,
    ) {
      stopServerPolling(serverName);

      const recovered = selectOnCompletion == null;
      let pollAttempts = 0;
      let timeoutId: NodeJS.Timeout | null = null;
      const startedAt = Date.now();
      const getCurrentState = () =>
        getServerInitState(serverInitStore.get(initStatesAtom), serverName);
      const isCurrentRuntimeAttempt = () => {
        const current = getCurrentState();
        return (
          isCurrentRuntimeOwner() &&
          current.oauthOwnerId === runtimeOwnerId &&
          oauthAttempt != null &&
          isSameOAuthAttempt(current.oauthAttempt, oauthAttempt)
        );
      };
      const isCurrentPoll = () =>
        pollIntervalsRef.current[serverName] === timeoutId &&
        (runtime
          ? isCurrentRuntimeAttempt()
          : !oauthAttempt || isSameOAuthAttempt(getCurrentState().oauthAttempt, oauthAttempt));

      /** OAuth can take several minutes if the user steps away from the consent screen.
       * Poll for the full server-side handling window (MCP_OAUTH_HANDLING_TIMEOUT
       * default = 10 minutes) with gradual backoff, so the button stays usable as long
       * as the server will accept the callback.
       */
      const getPollInterval = (attempt: number): number => {
        if (attempt < 12) return 5000; // First minute: every 5s (12 polls)
        if (attempt < 22) return 6000; // Second minute: every 6s (10 polls)
        return 7500; // Thereafter: every 7.5s
      };

      /** Honor the server's configured MCP_OAUTH_HANDLING_TIMEOUT (surfaced on the
       * connection-status response) so a tuned deadline isn't capped at the default.
       * The cache may be empty at start, so this is refreshed from the first status
       * refetch below rather than captured once. */
      const getConnectionData = () =>
        runtime
          ? getRuntimeMCPStatusObservation(queryClient, runtimeIdentity)?.status
          : queryClient.getQueryData<MCPConnectionStatusResponse>([QueryKeys.mcpConnectionStatus]);
      const connectionData = getConnectionData();
      let oauthTimeoutMs = connectionData?.oauthTimeout ?? 600000; // default 10 minutes
      // Backstop only; the elapsed-time guard governs. Sized above the worst-case poll count.
      let maxAttempts = Math.ceil(oauthTimeoutMs / 5000) + 5;
      const hasTimedOut = () => Date.now() - startedAt > oauthTimeoutMs;
      const timeoutMessage = () => localize('com_ui_mcp_oauth_timeout', { 0: serverName });

      const finishFailedPoll = (message: string) => {
        cleanupServerState(serverName, oauthAttempt);
        if (runtime && isCurrentRuntimeOwner()) void refreshRuntime();
        showToast({ message, status: 'error' });
      };
      const finishTimedOutPoll = () => finishFailedPoll(timeoutMessage());

      const pollOnce = async () => {
        if (!isCurrentPoll()) return;
        try {
          pollAttempts++;
          /** Stop polling once the handling window or max attempts is exceeded */
          const elapsedTime = Date.now() - startedAt;

          if (pollAttempts > maxAttempts || elapsedTime > oauthTimeoutMs) {
            console.warn(
              `[MCP Manager] OAuth timeout for ${serverName} after ${(elapsedTime / 1000).toFixed(0)}s (attempt ${pollAttempts})`,
            );
            finishTimedOutPoll();
            return;
          }

          const before = getCurrentState();
          if (runtime && !recovered) {
            void queryClient.refetchQueries(
              { queryKey: runtimeEligibilityKey(runtimeIdentity), exact: true },
              { cancelRefetch: false },
            );
          }
          const [, attemptStatus] = await Promise.all([
            runtime || recovered
              ? undefined
              : queryClient.refetchQueries([QueryKeys.mcpConnectionStatus]),
            oauthAttempt ? dataService.getMCPOAuthStatus(oauthAttempt.flowId, runtime) : undefined,
          ]);
          if (administration && oauthAttempt && attemptStatus?.superseded && isCurrentPoll()) {
            cleanupServerState(serverName, oauthAttempt);
            return;
          }
          if (runtime && oauthAttempt && attemptStatus?.superseded) {
            const generation = attemptStatus.attemptGeneration;
            if (generation != null) {
              if (observeRuntimeAttempt(serverName, { generation }, before, { terminal: true })) {
                void refreshRuntime();
                return;
              }
            } else if (isCurrentRuntimeAttempt() && oauthAttempt.generation == null) {
              cleanupServerState(serverName, oauthAttempt);
              void refreshRuntime();
              return;
            }
          }
          const freshConnectionData = getConnectionData();
          // Pick up the configured timeout once the status response lands (cache may have
          // been empty when polling started), so a tuned deadline is honored mid-flight.
          if (typeof freshConnectionData?.oauthTimeout === 'number') {
            oauthTimeoutMs = freshConnectionData.oauthTimeout;
            maxAttempts = Math.ceil(oauthTimeoutMs / 5000) + 5;
          }

          const versionedTerminal =
            runtime &&
            attemptStatus?.attemptGeneration != null &&
            (attemptStatus.completed || attemptStatus.failed);
          if (runtime && oauthAttempt && attemptStatus?.attemptId) {
            const observed = {
              flowId: oauthAttempt.flowId,
              id: attemptStatus.attemptId,
              ...(attemptStatus.attemptGeneration != null && {
                generation: attemptStatus.attemptGeneration,
              }),
            };
            const sameAttempt = isSameOAuthAttempt(oauthAttempt, observed);
            const currentAttempt = sameAttempt && isCurrentRuntimeAttempt();
            if (
              versionedTerminal ||
              (currentAttempt && (attemptStatus.completed || attemptStatus.failed))
            ) {
              const local = currentAttempt ? getCurrentState().localOAuthInitialization : undefined;
              const terminalAttempt = {
                ...observed,
                generation: observed.generation ?? oauthAttempt.generation,
              };
              if (observeRuntimeAttempt(serverName, terminalAttempt, before, { terminal: true })) {
                const terminalState = getCurrentState();
                // Retire pending eligibility reads even while the local reinitialize request is in flight.
                const refreshed = refreshRuntime();
                if (attemptStatus.completed && local) {
                  const confirmed = local.response.then(
                    (response) =>
                      response.success &&
                      response.oauthRequired === true &&
                      !!response.oauthUrl &&
                      isSameOAuthAttempt(response.oauthAttempt, terminalAttempt),
                    () => false,
                  );
                  await completeRuntimeInitialization({
                    serverName,
                    attempt: terminalAttempt,
                    generation: terminalAttempt.generation,
                    isCurrent: () => getCurrentState() === terminalState,
                    refreshed,
                    confirmed,
                    select: local.select,
                    successMessage: 'com_ui_mcp_authenticated_success',
                  });
                } else if (attemptStatus.failed && currentAttempt) {
                  showToast({
                    message: hasTimedOut() ? timeoutMessage() : localize('com_ui_mcp_init_failed'),
                    status: 'error',
                  });
                }
                return;
              }
            } else if (
              !attemptStatus.completed &&
              !attemptStatus.failed &&
              attemptStatus.attemptId !== oauthAttempt.id &&
              observeRuntimeAttempt(serverName, observed, before)
            ) {
              startPolling(serverName, observed);
              return;
            }
          }
          if (!isCurrentPoll()) return;

          const freshConnectionStatus = freshConnectionData?.connectionStatus || {};

          const serverStatus = freshConnectionStatus[serverName];

          const matchesAttempt =
            !versionedTerminal && attemptStatus?.attemptId === oauthAttempt?.id;
          const completed = oauthAttempt
            ? matchesAttempt && attemptStatus?.completed
            : serverStatus?.connectionState === 'connected';
          if (!runtime && completed) {
            if (!selectOnCompletion) {
              cleanupServerState(serverName, oauthAttempt);
              void queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
              void invalidateMCPTools(queryClient);
              return;
            }
            // The parallel status request may have finished before the OAuth grant was committed.
            if (oauthAttempt) {
              await queryClient.refetchQueries([QueryKeys.mcpConnectionStatus]);
              if (!isCurrentPoll()) return;
            }
            if (timeoutId) {
              clearTimeout(timeoutId);
            }

            showToast({
              message: localize('com_ui_mcp_authenticated_success', { 0: serverName }),
              status: 'success',
            });
            selectOnCompletion();

            await invalidateMCPTools(queryClient);

            // This delay is to ensure UI has updated with new connection status before cleanup
            // Otherwise servers will show as disconnected for a second after OAuth flow completes
            if (!isCurrentPoll()) return;
            timeoutId = setTimeout(() => {
              cleanupServerState(serverName, oauthAttempt);
            }, 1000);
            pollIntervalsRef.current[serverName] = timeoutId;
            return;
          }

          // Check for OAuth timeout (should align with maxAttempts)
          if (hasTimedOut()) {
            finishTimedOutPoll();
            return;
          }

          const attemptFailed = matchesAttempt
            ? attemptStatus?.failed === true
            : !runtime || oauthAttempt?.generation == null;
          const failed = oauthAttempt ? attemptFailed : serverStatus?.connectionState === 'error';
          if (failed) {
            finishFailedPoll(localize('com_ui_mcp_init_failed'));
            return;
          }

          // Schedule next poll with smart intervals based on OAuth timing
          const nextInterval = getPollInterval(pollAttempts);

          // Log progress periodically
          if (pollAttempts % 5 === 0 || pollAttempts <= 2) {
            console.debug(
              `[MCP Manager] Polling ${serverName} attempt ${pollAttempts}/${maxAttempts}, next in ${nextInterval / 1000}s`,
            );
          }

          timeoutId = setTimeout(pollOnce, nextInterval);
          pollIntervalsRef.current[serverName] = timeoutId;
        } catch (error) {
          if (!isCurrentPoll()) return;
          const status = getResponseStatus(error);
          if (runtime && hasTimedOut()) {
            finishTimedOutPoll();
            return;
          }
          if (runtime && oauthAttempt && (status == null || status >= 500)) {
            timeoutId = setTimeout(pollOnce, getPollInterval(pollAttempts));
            pollIntervalsRef.current[serverName] = timeoutId;
            return;
          }
          if (oauthAttempt) {
            finishFailedPoll(localize('com_ui_mcp_init_failed'));
          } else {
            console.error(`[MCP Manager] Error polling server ${serverName}:`, error);
            cleanupServerState(serverName, oauthAttempt);
          }
        }
      };

      // Start the first poll
      timeoutId = setTimeout(pollOnce, getPollInterval(0));
      pollIntervalsRef.current[serverName] = timeoutId;
    },
    [
      queryClient,
      showToast,
      localize,
      cleanupServerState,
      stopServerPolling,
      administration,
      runtime,
      runtimeIdentity,
      runtimeOwnerId,
      isCurrentRuntimeOwner,
      refreshRuntime,
      initStatesAtom,
      serverInitStore,
      observeRuntimeAttempt,
      completeRuntimeInitialization,
    ],
  );

  useEffect(() => {
    if (!statusObservation) return;
    for (const [serverName, { oauthAttempt }] of Object.entries(
      statusObservation.status.connectionStatus,
    )) {
      if (
        oauthAttempt &&
        observeRuntimeAttempt(
          serverName,
          oauthAttempt,
          getServerInitState(statusObservation.attemptsAtStart, serverName),
        )
      ) {
        startServerPolling(serverName, oauthAttempt);
      }
    }
  }, [statusObservation, observeRuntimeAttempt, startServerPolling]);

  const legacyStatus = useMCPConnectionStatus({
    enabled: !runtime && !isLoading && availableMCPServers.length > 0,
    recoverPendingOAuth: administration && recoverPendingOAuth,
  });
  const connectionStatus = runtime
    ? currentRuntime?.status.connectionStatus
    : legacyStatus.connectionStatus;
  const isConnectionStatusError = runtime
    ? runtimeQuery.isError
    : legacyStatus.isConnectionStatusError;
  const isFetchingConnectionStatus = runtime
    ? runtimeQuery.fetchStatus !== 'idle'
    : legacyStatus.isFetchingConnectionStatus;
  const refetchConnectionStatus = runtime ? refreshRuntime : legacyStatus.refetchConnectionStatus;

  const initializeServer = useCallback(
    async (serverName: string, autoOpenOAuth: boolean = true) => {
      if (runtime) {
        if (!runtimeOwnerId || !isCurrentRuntimeOwner()) return;
        const eligibility = getRuntimeMCPEligibility(queryClient, runtimeIdentity);
        if (
          !eligibility ||
          (!canAuthorizeRuntimeMCP(eligibility, serverName) &&
            eligibleRuntimeMCPTools(eligibility, serverName).length === 0)
        ) {
          return;
        }
      }
      const getCurrentState = () =>
        getServerInitState(serverInitStore.get(initStatesAtom), serverName);
      const current = getCurrentState();
      const selectOnCompletion = prepareMCPAutoSelection(serverName);
      const localOAuthInitialization = runtime
        ? {
            response: Promise.resolve().then(() => reinitializeMutation.mutateAsync(serverName)),
            select: selectOnCompletion,
          }
        : undefined;
      updateServerInitState(serverName, {
        ...(runtime &&
          current.oauthOwnerId !== runtimeOwnerId &&
          getServerInitState({}, serverName)),
        isInitializing: true,
        ...(runtime && { oauthOwnerId: runtimeOwnerId, localOAuthInitialization }),
      });
      const startingState = getCurrentState();
      const isCurrentOwner = () => !runtime || isCurrentRuntimeOwner();
      const isCurrentInitialization = () =>
        isCurrentOwner() && (!runtime || getCurrentState() === startingState);
      const handleFailure = (unavailable = false) => {
        if (runtime && isCurrentOwner()) void refreshRuntime();
        if (!isCurrentInitialization()) return;
        showToast({
          message: localize(
            unavailable ? 'com_ui_mcp_oauth_unavailable' : 'com_ui_mcp_init_failed',
            {
              0: serverName,
            },
          ),
          status: 'error',
        });
        if (!runtime || !startingState.oauthAttempt) cleanupServerState(serverName);
      };
      try {
        const response = await (localOAuthInitialization?.response ??
          reinitializeMutation.mutateAsync(serverName));
        const runtimeAttempt =
          runtime && response.success && response.oauthRequired && response.oauthUrl
            ? response.oauthAttempt
            : undefined;
        if (
          !response.success ||
          ((administration || runtime) &&
            response.oauthRequired &&
            (!response.oauthUrl || !response.oauthAttempt))
        ) {
          handleFailure();
          return response;
        }
        if (runtime && !response.oauthRequired) {
          if (!isCurrentOwner()) return response;
          const refreshed = refreshRuntime();
          if (!isCurrentInitialization()) return response;
          await completeRuntimeInitialization({
            serverName,
            attempt: startingState.oauthAttempt,
            generation: startingState.oauthAttemptGeneration,
            isCurrent: isCurrentInitialization,
            refreshed,
            select: selectOnCompletion,
            cleanup: () => {
              if (!startingState.oauthAttempt) cleanupServerState(serverName);
            },
            successMessage: 'com_ui_mcp_initialized_success',
          });
          return response;
        }
        if (!isCurrentInitialization() && !runtimeAttempt) return response;

        if (response.oauthRequired && response.oauthUrl) {
          if (runtimeAttempt) {
            const pendingLocal = getCurrentState().localOAuthInitialization;
            if (
              (pendingLocal && pendingLocal !== localOAuthInitialization) ||
              !observeRuntimeAttempt(serverName, runtimeAttempt, startingState, {
                oauthUrl: response.oauthUrl,
                localOAuthInitialization,
              })
            ) {
              return response;
            }
          } else {
            updateServerInitState(serverName, {
              oauthUrl: response.oauthUrl,
              oauthStartTime: Date.now(),
              oauthAttempt: response.oauthAttempt,
              isCancellable: true,
              isInitializing: true,
            });
          }

          if (autoOpenOAuth) {
            window.open(response.oauthUrl, '_blank', 'noopener,noreferrer');
          }

          startServerPolling(
            serverName,
            administration || runtime ? response.oauthAttempt : undefined,
            selectOnCompletion,
          );
        } else {
          await Promise.all([
            queryClient.invalidateQueries([QueryKeys.mcpServers]),
            invalidateMCPTools(queryClient),
            queryClient.invalidateQueries([QueryKeys.mcpAuthValues]),
            queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]),
            ...(administration ? [refreshMCPServerDefinitions(queryClient, serverName)] : []),
          ]);
          if (!isCurrentInitialization()) return response;

          showToast({
            message: localize('com_ui_mcp_initialized_success', { 0: serverName }),
            status: 'success',
          });

          selectOnCompletion();
          cleanupServerState(serverName);
        }
        return response;
      } catch (error) {
        console.error(`[MCP Manager] Failed to initialize ${serverName}:`, error);
        handleFailure(runtime && getResponseStatus(error) === 403);
      }
    },
    [
      administration,
      runtime,
      runtimeOwnerId,
      runtimeIdentity,
      isCurrentRuntimeOwner,
      refreshRuntime,
      initStatesAtom,
      serverInitStore,
      updateServerInitState,
      observeRuntimeAttempt,
      reinitializeMutation,
      startServerPolling,
      queryClient,
      showToast,
      localize,
      cleanupServerState,
      prepareMCPAutoSelection,
      completeRuntimeInitialization,
    ],
  );

  const cancelOAuthFlow = useCallback(
    async (serverName: string) => {
      const state = getServerInitState(serverInitStore.get(initStatesAtom), serverName);
      const attempt =
        state.oauthAttempt ??
        (administration ? connectionStatus?.[serverName]?.oauthAttempt : undefined);
      if (runtime && (!runtimeOwnerId || state.oauthOwnerId !== runtimeOwnerId || !attempt)) return;
      if (administration && !attempt) return;
      try {
        // The dialog can unmount its controls while cancellation is in flight.
        const response = await cancelOAuthMutation.mutateAsync(
          attempt ? { serverName, attempt } : serverName,
        );
        if (!response.success) return;
      } catch (error) {
        if (attempt && getResponseStatus(error) === 409) {
          cleanupServerState(serverName, attempt);
          if (runtime) void refreshRuntime();
          else void queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
        }
        console.error(`[MCP Manager] Failed to cancel OAuth for ${serverName}:`, error);
        showToast({
          message: localize('com_ui_mcp_init_failed', { 0: serverName }),
          status: 'error',
        });
        return;
      }

      cleanupServerState(serverName, attempt);
      if (runtime) void refreshRuntime();
      else
        void Promise.all([
          queryClient.invalidateQueries([QueryKeys.mcpServers]),
          invalidateMCPTools(queryClient),
          queryClient.invalidateQueries([QueryKeys.mcpAuthValues]),
          queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]),
        ]);

      showToast({
        message: localize('com_ui_mcp_oauth_cancelled', { 0: serverName }),
        status: 'warning',
      });
    },
    [
      queryClient,
      cleanupServerState,
      showToast,
      localize,
      cancelOAuthMutation,
      initStatesAtom,
      serverInitStore,
      runtime,
      runtimeOwnerId,
      administration,
      connectionStatus,
      refreshRuntime,
    ],
  );

  const isInitializing = useCallback(
    (serverName: string) => {
      return getManagedInitState(serverName).isInitializing;
    },
    [getManagedInitState],
  );

  const isCancellable = useCallback(
    (serverName: string) => {
      return getManagedInitState(serverName).isCancellable;
    },
    [getManagedInitState],
  );

  const getOAuthUrl = useCallback(
    (serverName: string) => {
      return getManagedInitState(serverName).oauthUrl;
    },
    [getManagedInitState],
  );

  const placeholderText = useMemo(
    () => startupConfig?.interface?.mcpServers?.placeholder || localize('com_ui_mcp_servers'),
    [startupConfig?.interface?.mcpServers?.placeholder, localize],
  );

  const toggleServerSelection = useCallback(
    (serverName: string) => {
      setMCPValues((current) => {
        if (current.includes(serverName)) return current.filter((name) => name !== serverName);
        if (isInitializing(serverName)) return current;
        if (!runtime) return [...current, serverName];
        const latest = getRuntimeMCPEligibility(queryClient, runtimeIdentity);
        return latest &&
          selectableServers.some((server) => server.serverName === serverName) &&
          eligibleRuntimeMCPTools(latest, serverName).length > 0
          ? [...current, serverName]
          : current;
      });
    },
    [setMCPValues, isInitializing, runtime, selectableServers, queryClient, runtimeIdentity],
  );

  const handleConfigSave = useCallback(
    (targetName: string, authData: Record<string, string>) => {
      if (selectedToolForConfig && selectedToolForConfig.name === targetName) {
        const payload: TUpdateUserPlugins = {
          pluginKey: `${Constants.mcp_prefix}${targetName}`,
          action: 'install',
          auth: authData,
        };
        updateUserPluginsMutation.mutate(payload);
      }
    },
    [selectedToolForConfig, updateUserPluginsMutation],
  );

  const handleConfigRevoke = useCallback(
    (targetName: string) => {
      if (selectedToolForConfig && selectedToolForConfig.name === targetName) {
        const payload: TUpdateUserPlugins = {
          pluginKey: `${Constants.mcp_prefix}${targetName}`,
          action: 'uninstall',
          auth: {},
        };
        updateUserPluginsMutation.mutate(payload);
        /** Deselection is now handled centrally in updateUserPluginsMutation.onSuccess */
      }
    },
    [selectedToolForConfig, updateUserPluginsMutation],
  );

  /** Standalone revoke function for OAuth servers - doesn't require selectedToolForConfig */
  const revokeOAuthForServer = useCallback(
    (serverName: string) => {
      if (administration || runtime) {
        revokeAuthorizationMutation.mutate({ serverName });
        return;
      }
      const payload: TUpdateUserPlugins = {
        pluginKey: `${Constants.mcp_prefix}${serverName}`,
        action: 'uninstall',
        auth: {},
      };
      updateUserPluginsMutation.mutate(payload);
    },
    [administration, runtime, revokeAuthorizationMutation, updateUserPluginsMutation],
  );

  const handleSave = useCallback(
    (authData: Record<string, string>) => {
      if (selectedToolForConfig) {
        handleConfigSave(selectedToolForConfig.name, authData);
      }
    },
    [selectedToolForConfig, handleConfigSave],
  );

  const handleRevoke = useCallback(() => {
    if (selectedToolForConfig) {
      handleConfigRevoke(selectedToolForConfig.name);
    }
  }, [selectedToolForConfig, handleConfigRevoke]);

  const handleDialogOpenChange = useCallback((open: boolean) => {
    setIsConfigModalOpen(open);

    if (!open && previousFocusRef.current) {
      setTimeout(() => {
        if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
          previousFocusRef.current.focus();
        }
        previousFocusRef.current = null;
      }, 0);
    }
  }, []);

  const getServerStatusIconProps = useCallback(
    (serverName: string) => {
      const mcpData = runtime
        ? currentRuntime?.tools
        : queryClient.getQueryData<MCPServersResponse>([QueryKeys.mcpTools]);
      const serverData = mcpData?.servers?.[serverName];
      const serverStatus = connectionStatus?.[serverName];
      const serverConfig = loadedServers?.[serverName];

      const handleConfigClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();

        previousFocusRef.current = document.activeElement as HTMLElement;

        /** Minimal TPlugin object for the config dialog */
        const configTool: TPlugin = {
          name: serverName,
          pluginKey: `${Constants.mcp_prefix}${serverName}`,
          authConfig:
            serverData?.authConfig ||
            (serverConfig?.customUserVars
              ? Object.entries(serverConfig.customUserVars).map(([key, config]) => ({
                  authField: key,
                  label: config.title,
                  description: config.description,
                  sensitive: config.sensitive,
                }))
              : []),
          authenticated: serverData?.authenticated ?? false,
        };
        setSelectedToolForConfig(configTool);
        setIsConfigModalOpen(true);
        if (runtime) void refreshRuntime();
      };

      const handleCancelClick = (e: React.MouseEvent) => {
        e.stopPropagation();
        e.preventDefault();
        cancelOAuthFlow(serverName);
      };

      const hasCustomUserVars =
        serverConfig?.customUserVars && Object.keys(serverConfig.customUserVars).length > 0;
      const hasPendingOAuth = administration
        ? serverStatus?.oauthAttempt != null
        : !runtime &&
          serverStatus?.requiresOAuth === true &&
          serverStatus.connectionState === 'connecting';
      const canCancelOAuth = isCancellable(serverName) || hasPendingOAuth;

      return {
        serverName,
        serverStatus,
        tool: serverData
          ? ({
              name: serverName,
              pluginKey: `${Constants.mcp_prefix}${serverName}`,
              icon: serverData.icon,
              authenticated: serverData.authenticated,
            } as TPlugin)
          : undefined,
        onConfigClick: handleConfigClick,
        isInitializing: isInitializing(serverName) || hasPendingOAuth,
        canCancel: canCancelOAuth,
        onCancel: handleCancelClick,
        hasCustomUserVars,
        manageOAuth: runtime,
      };
    },
    [
      queryClient,
      isCancellable,
      isInitializing,
      cancelOAuthFlow,
      connectionStatus,
      loadedServers,
      runtime,
      administration,
      refreshRuntime,
      currentRuntime,
    ],
  );

  const configuredServer = selectedToolForConfig?.name;
  const configUnavailable =
    runtime &&
    configuredServer != null &&
    !menuServers.some((row) => row.serverName === configuredServer);
  const canCancelInConfig =
    configUnavailable && hiddenPendingOAuthServers.includes(configuredServer);
  const checkingConfig = configUnavailable && runtimeQuery.fetchStatus !== 'idle';
  const closeUnavailableConfig = configUnavailable && !canCancelInConfig && !checkingConfig;

  useEffect(() => {
    if (!closeUnavailableConfig) return;
    setIsConfigModalOpen(false);
    setSelectedToolForConfig(null);
    previousFocusRef.current = null;
  }, [closeUnavailableConfig]);

  const getConfigDialogProps = useCallback(() => {
    if (!selectedToolForConfig || closeUnavailableConfig) return null;
    const serverName = selectedToolForConfig.name;

    const fieldsSchema: Record<string, ConfigFieldDetail> = {};
    if (selectedToolForConfig?.authConfig) {
      selectedToolForConfig.authConfig.forEach((field) => {
        fieldsSchema[field.authField] = {
          title: field.label || field.authField,
          description: field.description,
          sensitive: field.sensitive,
        };
      });
    }

    const initialValues: Record<string, string> = {};
    if (selectedToolForConfig?.authConfig) {
      selectedToolForConfig.authConfig.forEach((field) => {
        initialValues[field.authField] = '';
      });
    }

    return {
      serverName,
      serverStatus: configUnavailable ? undefined : connectionStatus?.[serverName],
      isOpen: isConfigModalOpen,
      onOpenChange: handleDialogOpenChange,
      fieldsSchema,
      initialValues,
      onSave: handleSave,
      onRevoke: handleRevoke,
      isSubmitting: updateUserPluginsMutation.isLoading,
      checking: checkingConfig,
      ...(canCancelInConfig && { cancelPendingOAuth: () => cancelOAuthFlow(serverName) }),
    };
  }, [
    selectedToolForConfig,
    configUnavailable,
    canCancelInConfig,
    checkingConfig,
    closeUnavailableConfig,
    cancelOAuthFlow,
    connectionStatus,
    isConfigModalOpen,
    handleDialogOpenChange,
    handleSave,
    handleRevoke,
    updateUserPluginsMutation.isLoading,
  ]);

  return {
    governedRuntime: runtime,
    hiddenPendingOAuthServers,
    availableMCPServers,
    /** MCP servers filtered for chat menu selection (chatMenu !== false && !consumeOnly) */
    selectableServers,
    menuServers,
    availableMCPServersMap: mcpEnabled ? loadedServers : undefined,
    isLoading,
    isError,
    isFetchingServers,
    refetchServers,
    connectionStatus: mcpEnabled ? connectionStatus : undefined,
    isConnectionStatusError,
    isFetchingConnectionStatus,
    refetchConnectionStatus,
    initializeServer,
    cancelOAuthFlow,
    isInitializing,
    isCancellable,
    getOAuthUrl,
    mcpValues,
    hasUnavailableSelection,
    setMCPValues,

    isPinned,
    setIsPinned,
    placeholderText,
    toggleServerSelection,
    localize,

    isConfigModalOpen,
    handleDialogOpenChange,
    selectedToolForConfig,
    setSelectedToolForConfig,
    handleSave,
    handleRevoke,
    revokeOAuthForServer,
    getServerStatusIconProps,
    getConfigDialogProps,
    checkEffectivePermission,
  };
}
