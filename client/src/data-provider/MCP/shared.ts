import { dataService, request } from 'librechat-data-provider';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { runtimeMCPEligibilityKey } from 'librechat-data-provider/react-query';
import { readRuntimeMCPEligibility } from './eligibility';

export const sharedMCPEligibilityKey = (shareId?: string) =>
  [...runtimeMCPEligibilityKey, { shareId }] as const;

export function useSharedMCPEligibility(shareId: string | undefined, enabled: boolean) {
  const queryClient = useQueryClient();
  const queryKey = sharedMCPEligibilityKey(shareId);
  const restart = () => {
    void queryClient.cancelQueries({ queryKey, exact: true });
    return 'always' as const;
  };
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      request.withOptionalShareAuth(async (options) => {
        const user = await dataService.getUser(options);
        if (!user?.id) throw new Error('Shared viewer identity is unavailable');
        signal?.throwIfAborted();
        // Only the authenticated startup response includes the MCP flags.
        const { governancePilotEnabled, governanceMCPExecutionEnabled } =
          await dataService.getStartupConfig(options);
        signal?.throwIfAborted();
        const eligibility =
          governancePilotEnabled === true && governanceMCPExecutionEnabled === true
            ? await readRuntimeMCPEligibility(options)
            : undefined;
        return { governancePilotEnabled, eligibility };
      }, signal),
    enabled: enabled && !!shareId,
    cacheTime: 0,
    staleTime: Infinity,
    refetchOnMount: false,
    retryOnMount: false,
    refetchOnWindowFocus: restart,
    refetchOnReconnect: restart,
    retry: false,
  });

  if (enabled && query.isSuccess && !query.isStale && query.fetchStatus === 'idle') {
    return query.data;
  }
}
