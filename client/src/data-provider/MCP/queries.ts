import { useEffect } from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { runtimeMCPToolsKey } from 'librechat-data-provider/react-query';
import type { QueryClient, UseQueryOptions, QueryObserverResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';

export const mcpServerDefinitionsKey = (serverName: string) =>
  ['mcpServerDefinitions', serverName] as const;

export async function refreshMCPServerDefinitions(queryClient: QueryClient, serverName: string) {
  const filters = { queryKey: mcpServerDefinitionsKey(serverName), exact: true };
  // Invalidating alone can reuse an older in-flight first read with no cached data.
  await queryClient.cancelQueries(filters);
  await queryClient.invalidateQueries(filters);
}

export const useMCPServerDefinitionsQuery = (serverName: string, enabled: boolean) =>
  useQuery(
    mcpServerDefinitionsKey(serverName),
    () => dataService.getMCPServerDefinitions(serverName),
    {
      enabled,
      staleTime: Infinity,
      retry: false,
    },
  );

/**
 * Hook for fetching all accessible MCP servers with permission metadata
 */
export const useMCPServersQuery = <TData = t.MCPServersListResponse>(
  config?: UseQueryOptions<t.MCPServersListResponse, unknown, TData> & { runtime?: boolean },
): QueryObserverResult<TData> => {
  const { runtime = false, ...options } = config ?? {};
  return useQuery<t.MCPServersListResponse, unknown, TData>(
    runtime ? [QueryKeys.mcpServers, 'runtime'] : [QueryKeys.mcpServers],
    () => dataService.getMCPServers(runtime),
    {
      staleTime: runtime ? 0 : 30 * 1000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: false,
      refetchOnMount: true,
      retry: false,
      ...options,
    },
  );
};

async function getRuntimeMCPTools(signal?: AbortSignal) {
  // Mounts in the same commit can replace a fetch before it reaches the server.
  await Promise.resolve();
  if (signal?.aborted) throw new DOMException('Runtime tool lookup cancelled', 'AbortError');
  return dataService.getMCPTools(true, signal);
}

const pendingRuntimeMCPMounts = new WeakSet<QueryClient>();

/**
 * Hook for fetching MCP-specific tools
 * @param config - React Query configuration
 * @returns MCP servers with their tools
 */
export const useMCPToolsQuery = <TData = t.MCPServersResponse>(
  config?: UseQueryOptions<t.MCPServersResponse, unknown, TData> & { runtime?: boolean },
): QueryObserverResult<TData> => {
  const { runtime = false, ...options } = config ?? {};
  const queryClient = useQueryClient();
  const runtimeEnabled = runtime && options.enabled !== false;
  const restartOnFocusOrReconnect = () => {
    void queryClient.cancelQueries(runtimeMCPToolsKey, { exact: true });
    return 'always' as const;
  };
  const result = useQuery<t.MCPServersResponse, unknown, TData>(
    runtime ? runtimeMCPToolsKey : [QueryKeys.mcpTools],
    (context) =>
      runtime ? getRuntimeMCPTools(context.signal) : dataService.getMCPTools(false, undefined),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 5 * 60 * 1000, // 5 minutes
      ...options,
      ...(runtime && {
        refetchOnMount: false,
        refetchOnWindowFocus: restartOnFocusOrReconnect,
        refetchOnReconnect: restartOnFocusOrReconnect,
        staleTime: Infinity,
        retry: false,
      }),
    },
  );

  useEffect(() => {
    if (!runtimeEnabled) return;
    const { fetchStatus } = queryClient.getQueryState(runtimeMCPToolsKey) ?? {};
    if (pendingRuntimeMCPMounts.has(queryClient) && fetchStatus && fetchStatus !== 'idle') return;

    pendingRuntimeMCPMounts.add(queryClient);
    queueMicrotask(() => pendingRuntimeMCPMounts.delete(queryClient));
    void queryClient.cancelQueries(runtimeMCPToolsKey, { exact: true });
    void queryClient.invalidateQueries(runtimeMCPToolsKey, { exact: true });
  }, [queryClient, runtimeEnabled]);

  return result;
};
