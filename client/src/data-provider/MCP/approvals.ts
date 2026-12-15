import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { MCPApprovalResolutionRequest } from 'librechat-data-provider';

export function useMCPApproval(
  userId: string | undefined,
  conversationId: string,
  messageId: string,
  toolCallId: string,
) {
  const queryClient = useQueryClient();
  const key = [QueryKeys.mcpApproval, userId, conversationId, messageId, toolCallId];
  const pending = useQuery({
    queryKey: key,
    queryFn: () => dataService.getPendingMCPApproval({ conversationId, messageId, toolCallId }),
    enabled: Boolean(userId && conversationId && messageId && toolCallId),
    refetchInterval: 1000,
    retry: false,
    cacheTime: 0,
  });
  const resolve = useMutation({
    mutationKey: [MutationKeys.resolveMCPApproval],
    mutationFn: (request: MCPApprovalResolutionRequest) => dataService.resolveMCPApproval(request),
    onSettled: () => queryClient.invalidateQueries(key),
  });
  return { approval: pending.data?.approval, resolve };
}
