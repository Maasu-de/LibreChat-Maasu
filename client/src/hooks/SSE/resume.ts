import {
  ContentTypes,
  dataService,
  GOVERNANCE_ENDPOINT,
  isAgentsEndpoint,
  isEphemeralAgentId,
  isTerminalMCPCall,
} from 'librechat-data-provider';
import type {
  Agents,
  TMessage,
  TPayload,
  TStartupConfig,
  TSubmission,
} from 'librechat-data-provider';

export function isGovernedMCPSubmission(payload: TPayload, config?: TStartupConfig): boolean {
  if (payload.endpoint === GOVERNANCE_ENDPOINT) {
    return Boolean(payload.ephemeralAgent?.mcp?.length);
  }
  // Shared agent details can omit tools. A lost start may already have dispatched a call.
  return (
    config?.governancePilotEnabled === true &&
    config.governanceMCPExecutionEnabled === true &&
    isAgentsEndpoint(payload.endpoint) &&
    !isEphemeralAgentId(payload.agent_id)
  );
}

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

async function findFinalizedMCPResponse(
  conversationId: string,
  responseMessageId: string,
  parentMessageId?: string | null,
): Promise<TMessage | undefined> {
  const history = await dataService.getFinalizedMCPResponse(
    conversationId,
    responseMessageId,
    AbortSignal.timeout(2000),
  );
  const response = history.find(
    (message) =>
      message.conversationId === conversationId &&
      message.messageId === responseMessageId &&
      (!parentMessageId || message.parentMessageId === parentMessageId) &&
      message.isCreatedByUser === false,
  );
  return response && { ...response, finalizedMCP: true };
}

const MCP_HISTORY_RETRY_DELAYS = [0, 150, 350, 700, 1400, 2800];

export async function reconcileMCPResponse(
  conversationId: string,
  responseMessageId: string,
  parentMessageId: string | null | undefined,
  {
    shouldContinue = () => true,
    retry = true,
  }: { shouldContinue?: () => boolean; retry?: boolean } = {},
): Promise<TMessage | undefined> {
  for (const delay of retry ? MCP_HISTORY_RETRY_DELAYS : [0]) {
    if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (!shouldContinue()) return;
    try {
      const response = await findFinalizedMCPResponse(
        conversationId,
        responseMessageId,
        parentMessageId,
      );
      if (response && shouldContinue()) return response;
    } catch {
      // The terminal response may still be waiting for a disconnect save.
    }
  }
}

export function withMCPRetryWarning(
  content: TMessage['content'],
  text: string | undefined,
  warning: string,
): NonNullable<TMessage['content']> {
  const textParts: NonNullable<TMessage['content']> = text
    ? [{ type: ContentTypes.TEXT, text }]
    : [];
  const parts = content?.length ? content : textParts;
  return parts.some((part) => part?.type === ContentTypes.TEXT && part.text === warning)
    ? parts
    : [...parts, { type: ContentTypes.TEXT, text: warning }];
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
