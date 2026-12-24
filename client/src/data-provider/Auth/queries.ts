import { useRecoilValue } from 'recoil';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import type { QueryObserverResult, UseQueryOptions } from '@tanstack/react-query';
import type t from 'librechat-data-provider';
import store from '~/store';

export const useGetUserQuery = (
  config?: UseQueryOptions<t.TUser>,
): QueryObserverResult<t.TUser> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TUser>([QueryKeys.user], () => dataService.getUser(), {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    retry: false,
    ...config,
    enabled: (config?.enabled ?? true) === true && queriesEnabled,
  });
};

export const sharedViewerQueryKey = (shareId?: string) =>
  [QueryKeys.user, 'share', shareId] as const;

export function useSharedViewerQuery(shareId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: sharedViewerQueryKey(shareId),
    async queryFn({ signal }) {
      const options = { optionalAuth: true, signal };
      const user = await dataService.getUser(options);
      if (!user?.id) throw new Error('Shared viewer identity is unavailable');
      signal?.throwIfAborted();
      // Only the authenticated startup response includes the MCP flags.
      const { governancePilotEnabled, governanceMCPExecutionEnabled } =
        await dataService.getStartupConfig(options);
      return { user, governancePilotEnabled, governanceMCPExecutionEnabled };
    },
    enabled: enabled && !!shareId,
    cacheTime: 0,
    staleTime: Infinity,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchOnMount: false,
    retryOnMount: false,
    retry: false,
  });
}

export interface UseGraphTokenQueryOptions {
  scopes?: string;
  enabled?: boolean;
}

export const useGraphTokenQuery = (
  options: UseGraphTokenQueryOptions = {},
  config?: UseQueryOptions<any>,
): QueryObserverResult<any> => {
  const { scopes, enabled = false } = options;

  return useQuery({
    queryKey: [QueryKeys.graphToken, scopes],
    queryFn: () => dataService.getGraphApiToken({ scopes: scopes ?? '' }),
    enabled,
    staleTime: 50 * 60 * 1000, // 50 minutes (tokens expire in 60 minutes)
    retry: 1,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    ...config,
  });
};
