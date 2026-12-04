import { useQuery, UseQueryOptions, QueryObserverResult } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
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
  config?: UseQueryOptions<t.MCPServersListResponse, unknown, TData>,
): QueryObserverResult<TData> => {
  return useQuery<t.MCPServersListResponse, unknown, TData>(
    [QueryKeys.mcpServers],
    () => dataService.getMCPServers(),
    {
      staleTime: 30 * 1000, // 30 seconds — short enough to pick up servers that finish initializing after first load
      refetchOnWindowFocus: true,
      refetchOnReconnect: false,
      refetchOnMount: true,
      retry: false,
      ...config,
    },
  );
};

/**
 * Hook for fetching MCP-specific tools
 * @param config - React Query configuration
 * @returns MCP servers with their tools
 */
export const useMCPToolsQuery = <TData = t.MCPServersResponse>(
  config?: UseQueryOptions<t.MCPServersResponse, unknown, TData>,
): QueryObserverResult<TData> => {
  return useQuery<t.MCPServersResponse, unknown, TData>(
    [QueryKeys.mcpTools],
    () => dataService.getMCPTools(),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      staleTime: 5 * 60 * 1000, // 5 minutes
      ...config,
    },
  );
};
