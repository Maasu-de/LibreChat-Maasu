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
  runtime = false,
  userId,
  onSuccess,
}: {
  enabled?: boolean;
  recoverPendingOAuth?: boolean;
  runtime?: boolean;
  userId?: string;
  onSuccess?: (data: MCPConnectionStatusResponse) => void;
} = {}) {
  const { data, isError, isFetching, isSuccess, refetch } = useMCPConnectionStatusQuery(
    {
      enabled,
      onSuccess,
      ...(recoverPendingOAuth && {
        refetchOnMount: 'always',
        refetchInterval: pendingOAuthInterval,
      }),
    },
    runtime,
    userId,
  );

  return {
    connectionStatus: data?.connectionStatus,
    isConnectionStatusSuccess: isSuccess,
    isConnectionStatusError: isError,
    isFetchingConnectionStatus: isFetching,
    refetchConnectionStatus: refetch,
  };
}
