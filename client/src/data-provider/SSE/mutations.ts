import { useMutation } from '@tanstack/react-query';
import { apiBaseUrl, request } from 'librechat-data-provider';
import type { TFinalResData } from '~/common';

export interface AbortStreamParams {
  /** The stream ID to abort (if known) */
  streamId?: string;
  /** The conversation ID to abort (backend will look up the job) */
  conversationId?: string;
  /** The reserved governed reply ID, when bound to a particular generation. */
  responseMessageId?: string;
}

export interface AbortStreamResponse {
  success: boolean;
  aborted?: string;
  error?: string;
  finalEvent?: TFinalResData & { aborted?: boolean; earlyAbort?: boolean };
}

export interface AbortStreamCompletion {
  /** Settles when the originating start or resume has supplied its stream identity. */
  ready: Promise<void>;
  streamId?: string;
  responseMessageId?: string;
  apply?: (result?: AbortStreamResponse) => Promise<boolean>;
}

/**
 * Abort an ongoing generation stream.
 * The backend will emit a `done` event with `aborted: true` to the SSE stream,
 * and returns the same event for a managed MCP response.
 *
 * Can pass either streamId or conversationId - backend will find the job.
 */
export const abortStream = async (params: AbortStreamParams): Promise<AbortStreamResponse> => {
  console.log('[abortStream] Calling abort endpoint with params:', params);
  return (await request.post(
    `${apiBaseUrl()}/api/agents/chat/abort`,
    params,
  )) as AbortStreamResponse;
};

/**
 * React Query mutation hook for aborting a generation stream.
 * Use this when the user explicitly clicks the stop button.
 */
export function useAbortStreamMutation() {
  return useMutation({
    mutationFn: abortStream,
  });
}
