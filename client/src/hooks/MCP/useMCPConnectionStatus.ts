import type { MCPConnectionStatusResponse } from 'librechat-data-provider';
import { useMCPConnectionStatusQuery } from '~/data-provider/Tools/queries';

function pendingOAuthInterval(data?: MCPConnectionStatusResponse): number | false {
  const statuses = Object.values(data?.connectionStatus ?? {});
  return statuses.some(
    ({ requiresOAuth, connectionState, oauthAttempt }) =>
      requiresOAuth && (oauthAttempt != null || connectionState === 'connecting'),
  )
    ? 5000
    : false;
}

export function useMCPConnectionStatus({
  enabled,
  recoverPendingOAuth = false,
}: {
  enabled?: boolean;
  recoverPendingOAuth?: boolean;
} = {}) {
  const { data, isError, isFetching, isSuccess, refetch } = useMCPConnectionStatusQuery({
    enabled,
    ...(recoverPendingOAuth && {
      refetchOnMount: 'always',
      refetchInterval: pendingOAuthInterval,
    }),
  });

  return {
    connectionStatus: data?.connectionStatus,
    isConnectionStatusSuccess: isSuccess,
    isConnectionStatusError: isError,
    isFetchingConnectionStatus: isFetching,
    refetchConnectionStatus: refetch,
  };
}
