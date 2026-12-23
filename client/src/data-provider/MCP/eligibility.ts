import { useEffect, useMemo } from 'react';
import { useStore } from 'jotai';
import { dataService } from 'librechat-data-provider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { runtimeMCPEligibilityKey } from 'librechat-data-provider/react-query';
import type {
  MCPConnectionStatusResponse,
  MCPServersListResponse,
  MCPServersResponse,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { MCPServerInitState } from '~/store/mcp';
import { runtimeMCPServerInitStatesAtom } from '~/store/mcp';

type RuntimeMCPIdentity = { id: string; tenantId?: string };

export type RuntimeMCPEligibility = {
  servers: MCPServersListResponse;
  status: MCPConnectionStatusResponse;
  tools: MCPServersResponse;
  attemptsAtStart: Record<string, MCPServerInitState>;
};

export const runtimeEligibilityKey = (user?: RuntimeMCPIdentity) =>
  [...runtimeMCPEligibilityKey, user?.id, user?.tenantId] as const;

export function refreshRuntimeMCPEligibility(queryClient: QueryClient, user?: RuntimeMCPIdentity) {
  const filters = { queryKey: runtimeEligibilityKey(user), exact: true };
  void queryClient.cancelQueries(filters);
  return queryClient.invalidateQueries(filters);
}

export function getRuntimeMCPEligibility(queryClient: QueryClient, user?: RuntimeMCPIdentity) {
  const state = queryClient.getQueryState<RuntimeMCPEligibility>(runtimeEligibilityKey(user));
  if (state?.status === 'success' && state.fetchStatus === 'idle' && !state.isInvalidated) {
    return state.data;
  }
}

const pendingMounts = new WeakMap<QueryClient, Set<string>>();

export function useRuntimeMCPEligibility({
  user,
  enabled: requested,
  refreshOnMount = true,
  pollPendingOAuth = false,
}: {
  user?: RuntimeMCPIdentity;
  enabled: boolean;
  refreshOnMount?: boolean;
  pollPendingOAuth?: boolean;
}) {
  const queryClient = useQueryClient();
  const store = useStore();
  const id = user?.id;
  const tenantId = user?.tenantId;
  const identity = useMemo(
    () => (requested && id ? { id, tenantId } : undefined),
    [requested, id, tenantId],
  );
  const key = useMemo(() => runtimeEligibilityKey(identity), [identity]);
  const enabled = identity != null;
  const restart = () => {
    void queryClient.cancelQueries({ queryKey: key, exact: true });
    return 'always' as const;
  };

  const query = useQuery<RuntimeMCPEligibility>({
    queryKey: key,
    async queryFn({ signal }) {
      // Coalesce mounts in one React commit before issuing the three requests.
      await Promise.resolve();
      signal?.throwIfAborted();
      const attemptsAtStart = store.get(runtimeMCPServerInitStatesAtom);
      const [servers, status, tools] = await Promise.all([
        dataService.getMCPServers(true, signal),
        dataService.getMCPConnectionStatus(true, signal),
        dataService.getMCPTools(true, signal),
      ]);
      if (!status.success) throw new Error('MCP connection status is unavailable');
      return { servers, status, tools, attemptsAtStart };
    },
    enabled,
    staleTime: Infinity,
    retry: false,
    structuralSharing: false,
    refetchOnMount: false,
    refetchOnWindowFocus: restart,
    refetchOnReconnect: restart,
    refetchInterval: pollPendingOAuth
      ? (data) =>
          Object.values(data?.status.connectionStatus ?? {}).some(
            ({ requiresOAuth, connectionState, oauthAttempt }) =>
              requiresOAuth && (oauthAttempt != null || connectionState === 'connecting'),
          )
            ? 5000
            : false
      : false,
  });

  useEffect(() => {
    if (!enabled || !refreshOnMount) return;
    const hash = JSON.stringify(key);
    const mounts = pendingMounts.get(queryClient) ?? new Set<string>();
    const fetchStatus = queryClient.getQueryState(key)?.fetchStatus;
    if (mounts.has(hash) && fetchStatus && fetchStatus !== 'idle') return;

    mounts.add(hash);
    pendingMounts.set(queryClient, mounts);
    queueMicrotask(() => mounts.delete(hash));
    void refreshRuntimeMCPEligibility(queryClient, identity);
  }, [enabled, identity, key, queryClient, refreshOnMount]);

  const current =
    enabled &&
    (!refreshOnMount || query.isFetchedAfterMount) &&
    query.isSuccess &&
    !query.isStale &&
    query.fetchStatus === 'idle'
      ? query.data
      : undefined;

  return { query, current };
}

/** All three runtime responses must agree before exposing a usable connection or tool. */
export function eligibleRuntimeMCPTools(data: RuntimeMCPEligibility, serverName: string) {
  const server = Object.hasOwn(data.servers, serverName) ? data.servers[serverName] : undefined;
  const status = Object.hasOwn(data.status.connectionStatus, serverName)
    ? data.status.connectionStatus[serverName]
    : undefined;
  const listing = Object.hasOwn(data.tools.servers, serverName)
    ? data.tools.servers[serverName]
    : undefined;
  if (!server?.dbId || status?.connectionState !== 'connected' || !listing?.authenticated) {
    return [];
  }
  const prefix = `mcp:${server.dbId}:`;
  return listing.tools.filter(
    ({ pluginKey }) =>
      pluginKey.startsWith(prefix) && /^[a-f0-9]{64}$/.test(pluginKey.slice(prefix.length)),
  );
}

export function canAuthorizeRuntimeMCP(data: RuntimeMCPEligibility, serverName: string) {
  const server = Object.hasOwn(data.servers, serverName) ? data.servers[serverName] : undefined;
  const status = Object.hasOwn(data.status.connectionStatus, serverName)
    ? data.status.connectionStatus[serverName]
    : undefined;
  return (
    server?.requiresOAuth === true &&
    status?.requiresOAuth === true &&
    status.connectionState !== 'connected' &&
    Object.hasOwn(data.tools.servers, serverName)
  );
}
