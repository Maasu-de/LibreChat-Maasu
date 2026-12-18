import { ContentTypes } from 'librechat-data-provider';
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
