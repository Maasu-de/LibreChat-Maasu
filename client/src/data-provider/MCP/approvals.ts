import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { MCPApprovalLookup, MCPApprovalResolutionRequest } from 'librechat-data-provider';

function approvalQuery(
  userId: string | undefined,
  conversationId: string,
  messageId: string,
  toolCallId: string,
) {
  return {
    queryKey: [QueryKeys.mcpApproval, userId, conversationId, messageId, toolCallId],
    queryFn: () => dataService.getPendingMCPApproval({ conversationId, messageId, toolCallId }),
    enabled: Boolean(userId && conversationId && messageId && toolCallId),
    refetchInterval: 1000,
    retry: false,
    cacheTime: 0,
    /** A completion can retire the server outcome just before the stream delivers it. */
    structuralSharing: (previous: MCPApprovalLookup | undefined, next: MCPApprovalLookup) =>
      previous?.outcome && !next.approval && !next.outcome ? previous : next,
  };
}

export function useMCPApprovalOutcomes(
  userId: string | undefined,
  conversationId: string,
  messageId: string,
  toolCallIds: string[],
) {
  const queries = useQueries({
    queries: toolCallIds.map((id) => approvalQuery(userId, conversationId, messageId, id)),
  });
  return new Set(toolCallIds.filter((_, index) => queries[index]?.data?.outcome != null));
}

export function useMCPApproval(
  userId: string | undefined,
  conversationId: string,
  messageId: string,
  toolCallId: string,
) {
  const queryClient = useQueryClient();
  const query = approvalQuery(userId, conversationId, messageId, toolCallId);
  const pending = useQuery(query);
  const resolve = useMutation({
    mutationKey: [MutationKeys.resolveMCPApproval],
    mutationFn: (request: MCPApprovalResolutionRequest) => dataService.resolveMCPApproval(request),
    onSettled: () => queryClient.invalidateQueries(query.queryKey),
  });
  return { approval: pending.data?.approval, outcome: pending.data?.outcome, resolve };
}
