import type { GovernanceDlpReview } from 'librechat-data-provider';

/** SSE streaming event (on_run_step, on_message_delta, etc.) */
export type StreamEvent = {
  event: string;
  data: string | Record<string, unknown>;
};

/** Control event emitted when user message is created and generation starts */
export type CreatedEvent = {
  responseMessageId?: string;
  created: true;
  message: {
    messageId: string;
    parentMessageId?: string;
    conversationId?: string;
    text?: string;
    sender: string;
    isCreatedByUser: boolean;
    /** Quoted excerpts referenced on this turn, carried through resumable job
     *  metadata so reconstructed user messages keep their `MessageQuotes`. */
    quotes?: string[];
  };
  streamId: string;
};

export type FinalMessageFields = {
  messageId?: string;
  parentMessageId?: string;
  conversationId?: string;
  text?: string;
  content?: unknown[];
  sender?: string;
  isCreatedByUser?: boolean;
  unfinished?: boolean;
  /** Per-message error flag — matches TMessage.error (boolean or error text) */
  error?: boolean | string;
  [key: string]: unknown;
};

/** Terminal event emitted when generation completes or is aborted */
export type FinalEvent = {
  final: true;
  requestMessage?: FinalMessageFields | null;
  responseMessage?: FinalMessageFields | null;
  conversation?: { conversationId?: string; [key: string]: unknown } | null;
  title?: string;
  aborted?: boolean;
  earlyAbort?: boolean;
  runMessages?: FinalMessageFields[];
  /** Top-level event error (abort-during-completion edge case) */
  error?: { message: string };
  /** DLP review that ended the turn before the model was called */
  dlpReview?: GovernanceDlpReview;
  /** Approved DLP review whose send failed and that the user can send again */
  dlpRetryReviewId?: string;
  /** Saved tool results could not be authorized before the model call. */
  governanceMCPHistoryUnavailable?: boolean;
};

export type ServerSentEvent = StreamEvent | CreatedEvent | FinalEvent;
