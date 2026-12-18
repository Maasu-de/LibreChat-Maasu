import { ContentTypes, dataService, isTerminalMCPCall } from 'librechat-data-provider';
import type { Agents, TMessage, TSubmission } from 'librechat-data-provider';

export type ResumeSubmission = TSubmission & {
  resumeStreamId: string;
  governedResponseId?: string;
};

export function getGovernedResumeResponseId(
  state?: Agents.ResumeState | null,
  content?: TMessage['content'],
): string | undefined {
  return state?.governedMCP || hasGovernedMCPContent(content)
    ? state?.responseMessageId
    : undefined;
}

export function hasGovernedMCPContent(content?: TMessage['content']): boolean {
  return (
    content?.some(
      (part) =>
        part?.type === ContentTypes.TOOL_CALL &&
        part.tool_call != null &&
        'governedMCP' in part.tool_call &&
        part.tool_call.governedMCP != null,
    ) ?? false
  );
}

export function hasUnresolvedMCPContent(content?: TMessage['content']): boolean {
  return (
    content?.some((part) => {
      const call = part?.type === ContentTypes.TOOL_CALL ? part.tool_call : undefined;
      const operation = call && 'governedMCP' in call ? call.governedMCP : undefined;
      return (
        operation &&
        (!isTerminalMCPCall(operation.status) || operation.resultApprovalStatus === 'PENDING')
      );
    }) ?? false
  );
}

export async function findFinalizedMCPResponse(
  conversationId: string,
  responseMessageId: string,
  parentMessageId?: string | null,
): Promise<TMessage | undefined> {
  const history = await dataService.getFinalizedMCPResponse(
    conversationId,
    responseMessageId,
    AbortSignal.timeout(2000),
  );
  return history.find(
    (message) =>
      message.conversationId === conversationId &&
      message.messageId === responseMessageId &&
      (!parentMessageId || message.parentMessageId === parentMessageId) &&
      message.isCreatedByUser === false,
  );
}

export function restoreResumeContent(state?: Agents.ResumeState | null): TMessage['content'] {
  const parts = state?.aggregatedContent as TMessage['content'];
  const indexes = state?.contentPartIndexes;
  if (!parts || !indexes) return parts;

  const content: NonNullable<TMessage['content']> = [];
  parts.forEach((part, position) => {
    content[indexes[position]] = part;
  });
  return content;
}
