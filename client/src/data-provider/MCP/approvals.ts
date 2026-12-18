import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  dataService,
  isTerminalMCPCall,
  mergeMCPCallProjection,
  MutationKeys,
  QueryKeys,
} from 'librechat-data-provider';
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
    refetchInterval: (data: MCPApprovalLookup | undefined) => {
      const operation = data?.operation;
      if (!operation || !isTerminalMCPCall(operation.status)) return 1000;
      // A successful call can still start its own result approval during this run.
      return operation.status === 'SUCCEEDED' &&
        (!operation.resultApprovalStatus || operation.resultApprovalStatus === 'PENDING')
        ? 1000
        : false;
    },
    retry: false,
    cacheTime: 0,
    structuralSharing: (previous: MCPApprovalLookup | undefined, incoming: MCPApprovalLookup) => ({
      ...incoming,
      operation: mergeMCPCallProjection(previous?.operation, incoming.operation),
    }),
  };
}

export function useMCPOperations(
  userId: string | undefined,
  conversationId: string,
  messageId: string,
  toolCallIds: string[],
) {
  const queries = useQueries({
    queries: toolCallIds.map((id) => approvalQuery(userId, conversationId, messageId, id)),
  });
  return new Map(
    queries.flatMap(({ data }) =>
      data?.operation ? [[data.operation.operationId, data.operation] as const] : [],
    ),
  );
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
  return { approval: pending.data?.approval, operation: pending.data?.operation, resolve };
}
