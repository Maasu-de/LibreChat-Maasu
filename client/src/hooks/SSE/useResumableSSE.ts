import { useEffect, useState, useRef, useCallback } from 'react';
import { v4 } from 'uuid';
import { SSE } from 'sse.js';
import { useSetRecoilState } from 'recoil';
import { useQueryClient } from '@tanstack/react-query';
import {
  request,
  Constants,
  ContentTypes,
  QueryKeys,
  StepEvents,
  apiBaseUrl,
  GOVERNANCE_ENDPOINT,
  UsageEvents,
  createPayload,
  MCP_APPROVAL_HEADER,
  mergeMCPCallProjection,
  removeNullishValues,
} from 'librechat-data-provider';
import type {
  Agents,
  TMessage,
  TPayload,
  TSubmission,
  TConversation,
  EventSubmission,
  TStartupConfig,
  MCPApprovalLookup,
} from 'librechat-data-provider';
import type { EventHandlerParams } from './useEventHandlers';
import type { MutableRefObject } from 'react';
import type { TResData, TPendingDlpReview } from '~/common';
import type {
  AbortStreamCompletion,
  AbortStreamResponse,
  ActiveJobsResponse,
} from '~/data-provider';
import {
  clearAllDrafts,
  removeConvoFromAllQueries,
  upsertConvoInAllQueries,
  countTrailingOutputChars,
  markStreamStartFailedMetadata,
} from '~/utils';
import useEventHandlers, {
  buildCreatedInitialResponse,
  isInitialNewConversationSubmission,
} from './useEventHandlers';
import {
  useGetUserBalance,
  useGetStartupConfig,
  startupConfigKey,
  queueTitleGeneration,
  streamStatusQueryKey,
} from '~/data-provider';
import { useApplyAgentTemplate } from '~/hooks/Agents/useApplyModelSpecAgents';
import { useAuthContext } from '~/hooks/AuthContext';
import useLocalize from '~/hooks/useLocalize';
import useUsageHandler from './useUsageHandler';
import type { ResumeSubmission } from './resume';
import {
  isGovernedMCPSubmission,
  reconcileMCPResponse,
  getGovernedResumeResponseId,
  restoreResumeContent,
  withMCPRetryWarning,
} from './resume';
import store from '~/store';

type ChatHelpers = Pick<
  EventHandlerParams,
  'setMessages' | 'getMessages' | 'setConversation' | 'setIsSubmitting' | 'newConversation'
> & {
  abortCompletion?: MutableRefObject<AbortStreamCompletion | null>;
};

type StreamFinalEvent = NonNullable<AbortStreamResponse['finalEvent']> & {
  dlpReview?: TPendingDlpReview['result'];
  dlpRetryReviewId?: string;
  governanceMCPHistoryUnavailable?: boolean;
};

const getStreamStartFailureData = (
  errorData?: Record<string, unknown>,
  fallback = 'Error connecting to server, try refreshing the page.',
): TResData =>
  ({
    text: errorData ? JSON.stringify(errorData) : fallback,
    metadata: markStreamStartFailedMetadata(),
  }) as unknown as TResData;

const MAX_RETRIES = 5;
const START_GENERATION_NETWORK_RETRIES = 3;
const START_GENERATION_READINESS_TIMEOUT_MS = 120000;
const SERVER_NOT_READY_CODE = 'SERVER_NOT_READY';

type StartedGeneration = { streamId: string; responseMessageId?: string };

type StartGenerationError = {
  code?: string;
  response?: {
    status?: number;
    data?: {
      code?: string;
    };
    headers?: Record<string, string | number | string[] | undefined>;
  };
};

const toStartGenerationError = (error: unknown): StartGenerationError | undefined =>
  error != null && typeof error === 'object' ? (error as StartGenerationError) : undefined;

const isRetryableNetworkError = (error: unknown) => {
  if (!(error instanceof Error)) {
    return false;
  }

  const { code } = toStartGenerationError(error) ?? {};
  return code === 'ERR_NETWORK' || code === 'ERR_INTERNET_DISCONNECTED';
};

const isServerNotReadyError = (error: unknown) => {
  const candidate = toStartGenerationError(error);
  return (
    candidate?.response?.status === 503 && candidate.response?.data?.code === SERVER_NOT_READY_CODE
  );
};

const getRetryAfterDelay = (error: unknown, fallbackDelay: number) => {
  const headers = toStartGenerationError(error)?.response?.headers;
  const rawValue = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const retryAfter = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  const seconds = typeof retryAfter === 'number' ? retryAfter : Number(retryAfter);

  if (!Number.isFinite(seconds) || seconds < 0) {
    return fallbackDelay;
  }

  return Math.min(seconds * 1000, 30000);
};

const waitForRetryDelay = (delay: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }

    function cleanup() {
      signal?.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      clearTimeout(timeout);
      cleanup();
      resolve(false);
    }
    const timeout = setTimeout(() => {
      cleanup();
      resolve(true);
    }, delay);

    signal?.addEventListener('abort', onAbort, { once: true });
  });

const hasConcreteConversationId = (conversationId?: string | null) =>
  !!conversationId &&
  conversationId !== Constants.NEW_CONVO &&
  conversationId !== Constants.PENDING_CONVO;

const isInitialNewConversation = (submission: TSubmission) => {
  const conversationId = submission.conversation?.conversationId;
  return !hasConcreteConversationId(conversationId);
};

const getToolCallName = (toolCall: unknown) =>
  toolCall != null && typeof toolCall === 'object' && 'name' in toolCall
    ? (toolCall.name as unknown)
    : undefined;

const isOAuthToolCallName = (name: unknown) =>
  typeof name === 'string' && name.startsWith(`oauth${Constants.mcp_delimiter}`);

const hasOAuthToolCall = (toolCalls: unknown) =>
  Array.isArray(toolCalls) &&
  toolCalls.some((toolCall) => isOAuthToolCallName(getToolCallName(toolCall)));

const isOAuthStepEvent = (data: unknown) => {
  if (data == null || typeof data !== 'object' || !('event' in data)) {
    return false;
  }

  const event = data.event;
  const payload = 'data' in data ? data.data : undefined;
  if (payload == null || typeof payload !== 'object') {
    return false;
  }

  if (event === StepEvents.ON_RUN_STEP) {
    const stepDetails = 'stepDetails' in payload ? payload.stepDetails : undefined;
    return (
      stepDetails != null &&
      typeof stepDetails === 'object' &&
      'tool_calls' in stepDetails &&
      hasOAuthToolCall(stepDetails.tool_calls)
    );
  }

  if (event === StepEvents.ON_RUN_STEP_DELTA) {
    const delta = 'delta' in payload ? payload.delta : undefined;
    if (delta == null || typeof delta !== 'object') {
      return false;
    }
    return (
      ('auth' in delta && delta.auth != null) ||
      ('tool_calls' in delta && hasOAuthToolCall(delta.tool_calls))
    );
  }

  if (event === StepEvents.ON_RUN_STEP_COMPLETED) {
    const result = 'result' in payload ? payload.result : undefined;
    if (result == null || typeof result !== 'object' || !('tool_call' in result)) {
      return false;
    }
    return isOAuthToolCallName(getToolCallName(result.tool_call));
  }

  return false;
};

/**
 * Settles a review whose approved turn was on its way, once that turn starts or ends: reopened
 * when the server kept it to be sent again, rejected when the turn ended `unsent`, otherwise
 * dropped. Other reviews are left as they are.
 */
const settleSentDlpReview =
  ({ retryReviewId, unsent = false }: { retryReviewId?: string; unsent?: boolean } = {}) =>
  (review: TPendingDlpReview | null): TPendingDlpReview | null => {
    if (review?.status !== 'sending') {
      return review;
    }
    if (review.result.reviewId === retryReviewId) {
      return { ...review, status: 'failed' };
    }
    return unsent ? { ...review, status: 'rejected' } : null;
  };

const replaceNewConversationUrl = (conversationId: string) => {
  if (window.location.pathname !== `/c/${Constants.NEW_CONVO}`) {
    return;
  }

  window.history.replaceState(
    window.history.state,
    '',
    `/c/${conversationId}${window.location.search}`,
  );
};

const shouldHydrateMessage = (message: TMessage) =>
  !hasConcreteConversationId(message.conversationId);

const hydrateMessageConversationId = (message: TMessage, conversationId: string): TMessage =>
  shouldHydrateMessage(message) ? { ...message, conversationId } : message;

const preferDefinedString = (value?: string | null, fallback?: string): string | undefined =>
  value != null && value !== '' ? value : fallback;

const getOptimisticMessages = (
  submission: TSubmission,
  conversationId: string,
  messages?: TMessage[],
): TMessage[] => {
  const sourceMessages =
    messages && messages.length > 0
      ? messages
      : [submission.userMessage, submission.initialResponse].filter(
          (message): message is TMessage => message != null,
        );

  return sourceMessages.map((message) => hydrateMessageConversationId(message, conversationId));
};

const buildOptimisticConversation = (
  submission: TSubmission,
  conversationId: string,
): TConversation => {
  const now = new Date().toISOString();
  const messageIds = [
    submission.userMessage?.messageId,
    submission.initialResponse?.messageId,
  ].filter((messageId): messageId is string => typeof messageId === 'string' && messageId !== '');

  return {
    ...submission.conversation,
    conversationId,
    endpoint: submission.conversation.endpoint ?? null,
    title: submission.conversation.title ?? 'New Chat',
    messages: messageIds.length > 0 ? messageIds : submission.conversation.messages,
    createdAt: submission.conversation.createdAt ?? now,
    updatedAt: now,
  } as TConversation;
};

const hydrateSubmissionMessages = (
  submission: TSubmission,
  conversationId: string,
): TSubmission => ({
  ...submission,
  conversation: {
    ...submission.conversation,
    conversationId,
  },
  userMessage: hydrateMessageConversationId(submission.userMessage, conversationId),
  initialResponse: submission.initialResponse
    ? hydrateMessageConversationId(submission.initialResponse, conversationId)
    : submission.initialResponse,
});

const buildResumeEventSubmission = (
  currentSubmission: TSubmission,
  currentUserMessage: TMessage,
  resumeState?: Agents.ResumeState | null,
  content?: TMessage['content'],
): EventSubmission => {
  if (!resumeState) {
    return { ...currentSubmission, userMessage: currentUserMessage } as EventSubmission;
  }

  const conversationId =
    resumeState.conversationId ??
    resumeState.userMessage?.conversationId ??
    currentUserMessage.conversationId ??
    currentSubmission.conversation?.conversationId;

  const userMessage = {
    ...currentUserMessage,
    ...resumeState.userMessage,
    conversationId,
    isCreatedByUser: true,
  } as TMessage;

  const responseMessageId =
    resumeState.responseMessageId ??
    currentSubmission.initialResponse?.messageId ??
    `${userMessage.messageId}_`;

  const initialResponse = {
    ...(currentSubmission.initialResponse as TMessage),
    messageId: responseMessageId,
    parentMessageId: userMessage.messageId,
    conversationId,
    content: content ?? currentSubmission.initialResponse?.content,
    sender: resumeState.sender ?? currentSubmission.initialResponse?.sender,
    iconURL: preferDefinedString(currentSubmission.initialResponse?.iconURL, resumeState.iconURL),
    model: preferDefinedString(currentSubmission.initialResponse?.model, resumeState.model),
    isCreatedByUser: false,
  } as TMessage;

  return {
    ...currentSubmission,
    /** Snapshot content already uses server indexes, including on an edited submission. */
    ...(content != null && { editedContent: undefined }),
    conversation: {
      ...currentSubmission.conversation,
      conversationId,
    },
    userMessage,
    initialResponse,
  } as EventSubmission;
};

const mergeResumeMessages = (
  messages: TMessage[],
  userMessage: TMessage,
  responseMessage: TMessage,
): TMessage[] => {
  const nextMessages: TMessage[] = [];
  let userIndex = -1;
  let responseIndex = -1;
  for (const message of messages) {
    if (message.messageId === userMessage.messageId) {
      if (userIndex < 0) {
        userIndex = nextMessages.length;
        nextMessages.push({ ...message, ...userMessage });
      }
    } else if (message.messageId === responseMessage.messageId) {
      if (responseIndex < 0) {
        responseIndex = nextMessages.length;
        nextMessages.push({ ...message, ...responseMessage });
      }
    } else {
      nextMessages.push(message);
    }
  }

  if (userIndex >= 0 && responseIndex >= 0) {
    return nextMessages;
  }

  if (userIndex >= 0) {
    const insertAt = userIndex + 1;
    nextMessages.splice(insertAt, 0, responseMessage);
    return nextMessages;
  }

  if (responseIndex >= 0) {
    nextMessages.splice(responseIndex, 0, userMessage);
    return nextMessages;
  }

  return [...nextMessages, userMessage, responseMessage];
};

/**
 * Hook for resumable SSE streams.
 * Separates generation start (POST) from stream subscription (GET EventSource).
 * Supports auto-reconnection with exponential backoff.
 *
 * Key behavior:
 * - Navigation away does NOT abort the generation (just closes SSE)
 * - Only explicit abort (via stop button → backend abort endpoint) stops generation
 * - Backend emits `done` event with `aborted: true` on abort, handled via finalHandler
 */
export default function useResumableSSE(
  submission: TSubmission | null,
  chatHelpers: ChatHelpers,
  isAddedRequest = false,
  runIndex = 0,
  onGovernedMCPRejected?: (reason: 'history' | 'comparison', text: string) => void,
) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const applyAgentTemplate = useApplyAgentTemplate();
  const setActiveRunId = useSetRecoilState(store.activeRunFamily(runIndex));

  const { token, isAuthenticated, user } = useAuthContext();
  const { setMessages, getMessages, setConversation, setIsSubmitting, newConversation } =
    chatHelpers;
  const { abortCompletion } = chatHelpers;

  /**
   * Optimistically add a job ID to the active jobs cache.
   * Called when generation starts.
   */
  const addActiveJob = useCallback(
    (jobId: string) => {
      queryClient.setQueryData<ActiveJobsResponse>([QueryKeys.activeJobs], (old) => ({
        activeJobIds: [...new Set([...(old?.activeJobIds ?? []), jobId])],
      }));
    },
    [queryClient],
  );

  /**
   * Optimistically remove a job ID from the active jobs cache.
   * Called when generation completes, aborts, or errors.
   */
  const removeActiveJob = useCallback(
    (jobId: string) => {
      queryClient.setQueryData<ActiveJobsResponse>([QueryKeys.activeJobs], (old) => ({
        activeJobIds: (old?.activeJobIds ?? []).filter((id) => id !== jobId),
      }));
    },
    [queryClient],
  );

  const addOptimisticConversation = useCallback(
    (conversationId: string, currentSubmission: TSubmission): TSubmission => {
      if (!isInitialNewConversation(currentSubmission)) {
        return currentSubmission;
      }

      const startupConfig = queryClient.getQueryData<TStartupConfig>(startupConfigKey(true));
      if (
        !isAddedRequest &&
        startupConfig?.governanceMCPExecutionEnabled &&
        currentSubmission.conversation.endpoint === GOVERNANCE_ENDPOINT
      ) {
        applyAgentTemplate({
          targetId: conversationId,
          sourceId: currentSubmission.conversation.conversationId,
          ephemeralAgent: currentSubmission.ephemeralAgent,
          specName: currentSubmission.conversation.spec,
          startupConfig,
          preserveMCPSelection: true,
        });
      }

      const optimisticConversation = buildOptimisticConversation(currentSubmission, conversationId);
      const optimisticMessages = getOptimisticMessages(
        currentSubmission,
        conversationId,
        getMessages(),
      );

      queryClient.setQueryData<TConversation>(
        [QueryKeys.conversation, conversationId],
        (current) => current ?? optimisticConversation,
      );
      queryClient.setQueryData<TMessage[]>(
        [QueryKeys.messages, conversationId],
        optimisticMessages,
      );
      queryClient.setQueryData<TMessage[]>(
        [QueryKeys.messages, Constants.NEW_CONVO],
        optimisticMessages,
      );
      upsertConvoInAllQueries(queryClient, optimisticConversation);

      return hydrateSubmissionMessages(currentSubmission, conversationId);
    },
    [applyAgentTemplate, getMessages, isAddedRequest, queryClient],
  );
  const [_completed, setCompleted] = useState(new Set());
  const [streamId, setStreamId] = useState<string | null>(null);
  const setAbortScroll = useSetRecoilState(store.abortScrollFamily(runIndex));
  const setSubmission = useSetRecoilState(store.submissionByIndex(runIndex));
  const setDlpReview = useSetRecoilState(store.dlpReviewByIndex(runIndex));
  const setSubmittedFiles = useSetRecoilState(store.submittedFilesByIndex(runIndex));
  const setShowStopButton = useSetRecoilState(store.showStopButtonByIndex(runIndex));

  const sseRef = useRef<SSE | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const submissionRef = useRef<TSubmission | null>(null);
  const optimisticStreamIdsRef = useRef(new Set<string>());
  const createdStreamIdsRef = useRef(new Set<string>());

  const {
    stepHandler,
    finalHandler,
    errorHandler: showError,
    clearStepMaps,
    messageHandler,
    contentHandler,
    createdHandler,
    titleHandler,
    syncStepMessage,
    attachmentHandler,
    resetContentHandler,
  } = useEventHandlers({
    setMessages,
    getMessages,
    setCompleted,
    isAddedRequest,
    setConversation,
    setIsSubmitting,
    newConversation,
    setShowStopButton,
  });

  /** A failed turn also ends an approved review on its way, which then counts as not sent. */
  const errorHandler = useCallback(
    (params: Parameters<typeof showError>[0]) => {
      setDlpReview(settleSentDlpReview({ unsent: true }));
      showError(params);
    },
    [setDlpReview, showError],
  );

  const { data: startupConfig } = useGetStartupConfig();
  const balanceQuery = useGetUserBalance({
    enabled: !!isAuthenticated && startupConfig?.balance?.enabled,
  });
  const {
    contextHandler,
    usageHandler,
    tapStream,
    tapContent,
    finalizeUsage,
    backfillUsage,
    resetLive,
    seedLive,
  } = useUsageHandler();

  /**
   * Subscribe to stream via SSE library (supports custom headers)
   * Follows same auth pattern as useSSE
   * @param isResume - If true, adds ?resume=true to trigger sync event from server
   */
  const subscribeToStream = useCallback(
    (
      currentStreamId: string,
      currentSubmission: TSubmission,
      isResume = false,
      governedResponseId?: string,
    ) => {
      let { userMessage } = currentSubmission;
      let textIndex: number | null = null;
      let finalReceived = false;
      let createdResponseMessageId = governedResponseId;
      let verifiedPromptId: string | undefined;
      let reconciliation: Promise<boolean> | undefined;
      let closing = false;
      const preCreatedStepEvents: Array<Parameters<typeof stepHandler>[0]> = [];
      const replayPreCreatedStepEvents = () => {
        if (preCreatedStepEvents.length === 0) {
          return;
        }

        const submission = { ...currentSubmission, userMessage } as EventSubmission;
        for (const event of preCreatedStepEvents.splice(0)) {
          stepHandler(event, submission);
        }
      };

      const baseUrl = `${apiBaseUrl()}/api/agents/chat/stream/${encodeURIComponent(currentStreamId)}`;
      const params = new URLSearchParams();
      if (isResume) params.set('resume', 'true');
      if (governedResponseId) params.set('responseMessageId', governedResponseId);
      const url = params.size ? `${baseUrl}?${params}` : baseUrl;
      console.log('[ResumableSSE] Subscribing to stream:', url, { isResume });

      const sse = new SSE(url, {
        headers: { Authorization: `Bearer ${token}` },
        method: 'GET',
      });
      sseRef.current = sse;
      const completion = abortCompletion?.current;
      const refreshActiveJob = () => {
        if (createdResponseMessageId) {
          void queryClient.invalidateQueries({ queryKey: [QueryKeys.activeJobs] });
        } else {
          removeActiveJob(currentStreamId);
        }
      };

      const handleFinal = (data: StreamFinalEvent) => {
        if (finalReceived || sseRef.current !== sse) return;
        finalReceived = true;
        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = null;
        }
        reconnectAttemptRef.current = 0;
        console.log('[ResumableSSE] Received FINAL event', {
          aborted: data.aborted,
          conversationId: data.conversation?.conversationId,
          hasResponseMessage: !!data.responseMessage,
        });
        clearAllDrafts(currentSubmission.conversation?.conversationId);
        if (optimisticStreamIdsRef.current.has(currentStreamId)) {
          clearAllDrafts(Constants.NEW_CONVO);
        }
        try {
          const resumedMessages = isResume ? getMessages() : undefined;
          const hasCheckedHistory = resumedMessages?.some(
            (message) => message.finalizedMCP && message.conversationId === currentStreamId,
          );
          const expectedResponseId =
            createdResponseMessageId ??
            (hasCheckedHistory ? currentSubmission.initialResponse?.messageId : undefined);
          if (
            isResume &&
            expectedResponseId === data.responseMessage?.messageId &&
            expectedResponseId != null &&
            !data.runMessages &&
            data.requestMessage?.isCreatedByUser === true &&
            data.responseMessage?.isCreatedByUser === false &&
            data.requestMessage.conversationId === currentStreamId &&
            data.responseMessage.conversationId === currentStreamId &&
            data.requestMessage.messageId === data.responseMessage.parentMessageId
          ) {
            data = {
              ...data,
              runMessages: mergeResumeMessages(
                resumedMessages ?? currentSubmission.messages,
                data.requestMessage,
                data.responseMessage,
              ),
            };
          }
          finalHandler(data, currentSubmission as EventSubmission);
          if (data.dlpReview != null) {
            /** An unsent first message leaves the chat new, not on its stream's optimistic ID. */
            const conversationId = isInitialNewConversationSubmission(currentSubmission)
              ? null
              : (currentSubmission.conversation?.conversationId ?? null);
            setDlpReview({
              result: data.dlpReview,
              text: data.requestMessage?.text ?? userMessage.text,
              conversationId,
              manualSkills: data.requestMessage?.manualSkills ?? currentSubmission.manualSkills,
              files: userMessage.files,
              addedConvo: currentSubmission.addedConvo,
            });
          } else {
            const unsent = data.earlyAbort === true;
            setDlpReview(settleSentDlpReview({ retryReviewId: data.dlpRetryReviewId, unsent }));
            if (unsent && data.governanceMCPHistoryUnavailable) {
              onGovernedMCPRejected?.('history', data.requestMessage?.text ?? userMessage.text);
            }
            /** A sent turn leaves no review that could still restore or delete its files. */
            if (!unsent && data.dlpRetryReviewId == null) {
              setSubmittedFiles(null);
            }
          }
          finalizeUsage(data, { ...currentSubmission, userMessage });
        } catch {
          console.error('[ResumableSSE] Error in finalHandler', { currentStreamId });
          setIsSubmitting(false);
          setShowStopButton(false);
        }
        // Clear handler maps on stream completion to prevent memory leaks
        clearStepMaps();
        refreshActiveJob();
        (startupConfig?.balance?.enabled ?? false) && balanceQuery.refetch();
        sse.close();
        setStreamId(null);
        optimisticStreamIdsRef.current.delete(currentStreamId);
        createdStreamIdsRef.current.delete(currentStreamId);
      };

      const reconcileTerminalResponse = async (responseMessageId: string) => {
        const stillSubscribed = () => !finalReceived && sseRef.current === sse;
        const applyResponse = (responseMessage: TMessage) => {
          const responseParent = responseMessage.parentMessageId;
          const prompt = { ...userMessage, messageId: responseParent ?? userMessage.messageId };
          const messages = (getMessages() ?? []).filter(
            (message) =>
              (message.messageId !== userMessage.messageId ||
                message.messageId === prompt.messageId) &&
              (message.messageId !== currentSubmission.initialResponse?.messageId ||
                message.messageId === responseMessageId),
          );
          handleFinal({
            final: true,
            conversation: { conversationId: currentStreamId },
            requestMessage: prompt,
            responseMessage,
            runMessages: mergeResumeMessages(messages, prompt, responseMessage),
          });
        };

        const response = await reconcileMCPResponse(
          currentStreamId,
          responseMessageId,
          verifiedPromptId,
          { shouldContinue: stillSubscribed },
        );
        if (!stillSubscribed()) return true;
        if (response) {
          applyResponse(response);
          return true;
        }
        const initial = currentSubmission.initialResponse;
        const known =
          getMessages()?.find((message) => message.messageId === responseMessageId) ??
          (initial?.messageId === responseMessageId ? initial : undefined);
        const content = (known?.content ?? []).map((part) => {
          if (
            part?.type !== ContentTypes.TOOL_CALL ||
            !part.tool_call ||
            !('governedMCP' in part.tool_call)
          )
            return part;
          const operation = part.tool_call.governedMCP;
          if (!operation) return part;
          const verified = queryClient.getQueryData<MCPApprovalLookup>([
            QueryKeys.mcpApproval,
            user?.id,
            currentStreamId,
            responseMessageId,
            operation.operationId,
          ])?.operation;
          return {
            ...part,
            tool_call: {
              ...part.tool_call,
              governedMCP: mergeMCPCallProjection(operation, verified),
            },
          };
        });
        applyResponse({
          ...known,
          text: known?.text ?? '',
          messageId: responseMessageId,
          parentMessageId: userMessage.messageId,
          conversationId: currentStreamId,
          content: withMCPRetryWarning(
            content,
            known?.text,
            localize('com_ui_mcp_tool_retry_warning'),
          ),
          unfinished: true,
          isCreatedByUser: false,
        });
        return true;
      };

      const reconcile = () => {
        if (!createdResponseMessageId) return;
        reconciliation ??= reconcileTerminalResponse(createdResponseMessageId);
        return reconciliation;
      };

      const bindResponse = (responseMessageId?: string) => {
        createdResponseMessageId ??= responseMessageId;
        if (completion) {
          completion.streamId = currentStreamId;
          completion.responseMessageId = createdResponseMessageId;
        }
      };
      bindResponse(governedResponseId);
      if (completion) {
        completion.apply = async (result) => {
          if (finalReceived || sseRef.current !== sse) return true;
          const finalEvent = result?.finalEvent;
          if (
            result?.aborted === currentStreamId &&
            finalEvent &&
            (finalEvent.earlyAbort ||
              !createdResponseMessageId ||
              (finalEvent.responseMessage?.messageId === createdResponseMessageId &&
                finalEvent.responseMessage.conversationId === currentStreamId))
          ) {
            handleFinal(finalEvent);
            return true;
          }
          return (await reconcile()) ?? false;
        };
      }

      sse.addEventListener('open', () => {
        if (finalReceived || sseRef.current !== sse) return;
        console.log('[ResumableSSE] Stream connected');
        setAbortScroll(false);
        // Restore UI state on successful connection (including reconnection)
        setIsSubmitting(true);
        setShowStopButton(true);
        reconnectAttemptRef.current = 0;
      });

      sse.addEventListener('message', (e: MessageEvent) => {
        if (finalReceived || sseRef.current !== sse) return;
        try {
          const data = JSON.parse(e.data);

          if (data.final != null) {
            if (
              createdResponseMessageId &&
              data.responseMessage &&
              (data.responseMessage.messageId !== createdResponseMessageId ||
                data.responseMessage.conversationId !== currentStreamId)
            ) {
              void reconcile();
              return;
            }
            handleFinal(data);
            return;
          }

          if (data.created != null) {
            if (
              createdResponseMessageId &&
              data.responseMessageId &&
              createdResponseMessageId !== data.responseMessageId
            ) {
              void reconcile();
              return;
            }
            console.log('[ResumableSSE] Received CREATED event', {
              messageId: data.message?.messageId,
              conversationId: data.message?.conversationId,
            });
            createdStreamIdsRef.current.add(currentStreamId);
            verifiedPromptId = data.message?.messageId;
            setDlpReview(settleSentDlpReview());
            const runId = v4();
            setActiveRunId(runId);
            userMessage = {
              ...userMessage,
              ...data.message,
              overrideParentMessageId: userMessage.overrideParentMessageId,
            };
            const createdInitialResponse = buildCreatedInitialResponse({
              initialResponse: currentSubmission.initialResponse as TMessage,
              userMessage,
              isRegenerate: currentSubmission.isRegenerate,
              responseMessageId: data.responseMessageId,
            });
            currentSubmission = {
              ...currentSubmission,
              userMessage,
              initialResponse: createdInitialResponse,
            };
            submissionRef.current = currentSubmission;
            createdHandler(data, currentSubmission as EventSubmission);
            replayPreCreatedStepEvents();
            return;
          }

          if (data.event === 'attachment' && data.data) {
            attachmentHandler({
              data: data.data,
              submission: currentSubmission as EventSubmission,
            });
            return;
          }

          if (data.event === 'title') {
            titleHandler(data);
            return;
          }

          if (data.event === UsageEvents.ON_CONTEXT_USAGE) {
            contextHandler(data.data, { ...currentSubmission, userMessage });
            return;
          }

          if (data.event === UsageEvents.ON_TOKEN_USAGE) {
            usageHandler(data.data, { ...currentSubmission, userMessage });
            return;
          }

          if (data.event != null) {
            if (
              data.event === StepEvents.ON_MESSAGE_DELTA ||
              data.event === StepEvents.ON_REASONING_DELTA
            ) {
              tapStream(data.data, { ...currentSubmission, userMessage });
            }
            if (!isResume && !createdStreamIdsRef.current.has(currentStreamId)) {
              if (isOAuthStepEvent(data)) {
                preCreatedStepEvents.push(data);
                stepHandler(data, { ...currentSubmission, userMessage } as EventSubmission);
                return;
              }
              preCreatedStepEvents.push(data);
              return;
            }
            stepHandler(data, { ...currentSubmission, userMessage } as EventSubmission);
            return;
          }

          if (data.sync != null) {
            console.log('[ResumableSSE] SYNC received', {
              runSteps: data.resumeState?.runSteps?.length ?? 0,
              pendingEvents: data.pendingEvents?.length ?? 0,
            });

            const snapshot = data.resumeState as Agents.ResumeState | undefined;
            const snapshotContent = restoreResumeContent(snapshot);
            if (
              createdResponseMessageId &&
              snapshot?.responseMessageId &&
              snapshot.responseMessageId !== createdResponseMessageId
            ) {
              void reconcile();
              return;
            }
            bindResponse(getGovernedResumeResponseId(snapshot, snapshotContent));
            if (snapshot?.createdEventEmitted === true) {
              createdStreamIdsRef.current.add(currentStreamId);
              verifiedPromptId = snapshot.userMessage?.messageId;
              setDlpReview(settleSentDlpReview());
            }
            const runId = v4();
            setActiveRunId(runId);
            const resumeSubmission = buildResumeEventSubmission(
              currentSubmission,
              userMessage,
              snapshot,
              snapshotContent,
            );
            currentSubmission = resumeSubmission;
            submissionRef.current = resumeSubmission;
            userMessage = resumeSubmission.userMessage;
            /**
             * Totals rebuild from the persisted backfill at sync. Replayed or
             * gap usage events already represented in the snapshot are skipped
             * via multiset matching; events that raced past the snapshot read
             * still fold so multi-call runs don't undercount.
             */
            /** Fold the run's persisted usage; events also replayed below are
             *  deduped by (runId, seq) inside the handler, so prior prompts in
             *  this conversation keep their usage and gap events still count */
            backfillUsage(data.resumeState?.collectedUsage ?? [], resumeSubmission);
            if (data.resumeState?.contextUsage) {
              /** Already reconciled to the call's real prompt tokens server-side
               *  (GenerationJobManager.persistTokenUsage) when the snapshot's call
               *  completed, so install it as-is — no client backfill reconcile. */
              contextHandler(data.resumeState.contextUsage, resumeSubmission);
            }
            /** Output streamed before this resume is not re-delivered as deltas
             *  — estimate it from the trailing aggregated content. This is
             *  needed even with a snapshot: the snapshot is pre-invoke, so the
             *  in-flight output it precedes rides on the live estimate.
             *  countTrailingOutputChars only counts output at the very end (0
             *  when paused at a tool call), so a snapshot's budget is never
             *  double-counted. */
            seedLive(countTrailingOutputChars(snapshotContent), resumeSubmission);

            if (data.resumeState?.runSteps) {
              for (const runStep of data.resumeState.runSteps) {
                stepHandler({ event: StepEvents.ON_RUN_STEP, data: runStep }, resumeSubmission);
              }
            }

            if (
              snapshotContent &&
              userMessage?.messageId &&
              (snapshot?.createdEventEmitted !== false || snapshotContent.length > 0)
            ) {
              const messages = getMessages() ?? [];
              const userMsgId = userMessage.messageId;
              const serverResponseId = data.resumeState.responseMessageId;

              let responseIdx = -1;
              if (serverResponseId) {
                responseIdx = messages.findIndex((m) => m.messageId === serverResponseId);
              }
              if (responseIdx < 0 && !createdResponseMessageId) {
                responseIdx = messages.findIndex(
                  (m) =>
                    !m.isCreatedByUser &&
                    (m.messageId === `${userMsgId}_` || m.parentMessageId === userMsgId),
                );
              }

              console.log('[ResumableSSE] SYNC update', {
                userMsgId,
                serverResponseId,
                responseIdx,
                foundMessageId: responseIdx >= 0 ? messages[responseIdx]?.messageId : null,
                messagesCount: messages.length,
                aggregatedContentLength: data.resumeState.aggregatedContent?.length,
              });

              if (responseIdx >= 0) {
                const oldContent = messages[responseIdx]?.content;
                const responseMessage = {
                  ...messages[responseIdx],
                  content: snapshotContent,
                  iconURL: preferDefinedString(
                    messages[responseIdx]?.iconURL,
                    data.resumeState.iconURL,
                  ),
                  model: preferDefinedString(messages[responseIdx]?.model, data.resumeState.model),
                } as TMessage;
                const updated = mergeResumeMessages(messages, userMessage, responseMessage);
                console.log('[ResumableSSE] SYNC updating message', {
                  messageId: responseMessage.messageId,
                  oldContentLength: Array.isArray(oldContent) ? oldContent.length : 0,
                  newContentLength: data.resumeState.aggregatedContent?.length,
                });
                setMessages(updated);
                resetContentHandler();
                syncStepMessage(responseMessage);
                console.log('[ResumableSSE] SYNC complete, handlers synced');
              } else {
                const responseId = serverResponseId ?? `${userMsgId}_`;
                const newMessage = {
                  messageId: responseId,
                  parentMessageId: userMsgId,
                  conversationId: currentSubmission.conversation?.conversationId ?? '',
                  text: '',
                  content: snapshotContent,
                  isCreatedByUser: false,
                  iconURL: data.resumeState.iconURL,
                  model: data.resumeState.model,
                } as TMessage;
                setMessages(mergeResumeMessages(messages, userMessage, newMessage));
                resetContentHandler();
                syncStepMessage(newMessage);
              }
            }

            if (data.resumeState?.titleEvent) {
              titleHandler(data.resumeState.titleEvent);
            }

            if (data.resumeState?.replayEvents?.length > 0) {
              console.log(
                `[ResumableSSE] Replaying ${data.resumeState.replayEvents.length} resume events`,
              );
              for (const replayEvent of data.resumeState.replayEvents) {
                if (replayEvent.event === UsageEvents.ON_CONTEXT_USAGE) {
                  contextHandler(replayEvent.data, resumeSubmission);
                } else if (replayEvent.event === UsageEvents.ON_TOKEN_USAGE) {
                  usageHandler(replayEvent.data, resumeSubmission);
                } else if (replayEvent.event != null) {
                  if (
                    replayEvent.event === StepEvents.ON_MESSAGE_DELTA ||
                    replayEvent.event === StepEvents.ON_REASONING_DELTA
                  ) {
                    tapStream(replayEvent.data, resumeSubmission);
                  }
                  stepHandler(replayEvent, resumeSubmission);
                }
              }
            }

            if (data.pendingEvents?.length > 0) {
              console.log(`[ResumableSSE] Replaying ${data.pendingEvents.length} pending events`);
              for (const pendingEvent of data.pendingEvents) {
                if (pendingEvent.event === 'title') {
                  titleHandler(pendingEvent);
                } else if (pendingEvent.event === 'attachment' && pendingEvent.data) {
                  attachmentHandler({ data: pendingEvent.data, submission: resumeSubmission });
                } else if (pendingEvent.event === UsageEvents.ON_CONTEXT_USAGE) {
                  contextHandler(pendingEvent.data, resumeSubmission);
                } else if (pendingEvent.event === UsageEvents.ON_TOKEN_USAGE) {
                  usageHandler(pendingEvent.data, resumeSubmission);
                } else if (pendingEvent.event != null) {
                  if (
                    pendingEvent.event === StepEvents.ON_MESSAGE_DELTA ||
                    pendingEvent.event === StepEvents.ON_REASONING_DELTA
                  ) {
                    tapStream(pendingEvent.data, resumeSubmission);
                  }
                  stepHandler(pendingEvent, resumeSubmission);
                } else if (pendingEvent.type != null) {
                  /** Gap output streamed past the resume snapshot must reach the
                   *  live estimate too, not just the message UI */
                  tapContent(pendingEvent.text, resumeSubmission);
                  contentHandler({ data: pendingEvent, submission: resumeSubmission });
                }
              }
            }

            setIsSubmitting(true);
            setShowStopButton(true);
            return;
          }

          if (data.type != null) {
            const { text, index } = data;
            if (text != null && index !== textIndex) {
              textIndex = index;
            }
            tapContent(text, { ...currentSubmission, userMessage });
            contentHandler({ data, submission: currentSubmission as EventSubmission });
            return;
          }

          if (data.message != null) {
            const text = data.text ?? data.response;
            const initialResponse = {
              ...(currentSubmission.initialResponse as TMessage),
              parentMessageId: data.parentMessageId,
              messageId: data.messageId,
            };
            /** Legacy non-agent streams send cumulative text here — feed the
             *  live estimate like the content path above */
            tapContent(text, { ...currentSubmission, userMessage });
            messageHandler(text, { ...currentSubmission, userMessage, initialResponse });
          }
        } catch {
          console.error('[ResumableSSE] Error processing message', { currentStreamId });
        }
      });

      /**
       * Error event handler - handles BOTH:
       * 1. HTTP-level errors (responseCode present) - 404, 401, network failures
       * 2. Server-sent error events (event: error with data)
       *
       * Order matters: check responseCode first since HTTP errors may also include data
       */
      const handleStreamError = async (
        e: Pick<MessageEvent, 'data'> & { responseCode?: number },
      ) => {
        const responseCode = e.responseCode;

        if (finalReceived || sseRef.current !== sse) {
          console.log('[ResumableSSE] Ignoring transport error after FINAL event', {
            responseCode,
            hasData: !!e.data,
          });
          return;
        }

        (startupConfig?.balance?.enabled ?? false) && balanceQuery.refetch();

        // 404 → job completed & was cleaned up; messages are persisted in DB.
        // Invalidate cache once so react-query refetches instead of showing an error.
        if (responseCode === 404) {
          if (await reconcile()) return;
          const convoId = currentSubmission.conversation?.conversationId;
          console.log('[ResumableSSE] Stream 404, invalidating messages for:', convoId);
          sse.close();
          refreshActiveJob();
          /** Terminal: drop any in-flight live estimate so the gauge doesn't
           *  keep counting stale streamed output after the stream ends */
          resetLive({ ...currentSubmission, userMessage });
          clearAllDrafts(convoId);
          if (optimisticStreamIdsRef.current.has(currentStreamId)) {
            clearAllDrafts(Constants.NEW_CONVO);
          }
          clearStepMaps();
          if (convoId) {
            queryClient.invalidateQueries({ queryKey: [QueryKeys.messages, convoId] });
            queryClient.removeQueries({ queryKey: streamStatusQueryKey(convoId) });
          }
          if (
            !createdStreamIdsRef.current.has(currentStreamId) &&
            optimisticStreamIdsRef.current.has(currentStreamId)
          ) {
            removeConvoFromAllQueries(queryClient, currentStreamId);
          }
          setIsSubmitting(false);
          setShowStopButton(false);
          setStreamId(null);
          optimisticStreamIdsRef.current.delete(currentStreamId);
          createdStreamIdsRef.current.delete(currentStreamId);
          reconnectAttemptRef.current = 0;
          return;
        }

        // Check for 401 and try to refresh token (same pattern as useSSE)
        if (responseCode === 401) {
          try {
            const refreshResponse = await request.refreshToken();
            const newToken = refreshResponse?.token ?? '';
            if (!newToken) {
              throw new Error('Token refresh failed.');
            }
            sse.headers = {
              Authorization: `Bearer ${newToken}`,
            };
            request.dispatchTokenUpdatedEvent(newToken);
            sse.stream();
            return;
          } catch (error) {
            console.log('[ResumableSSE] Token refresh failed:', error);
          }
        }

        /**
         * Server-sent error event (event: error with data) - no responseCode.
         * These may contain a typed error to display to the user.
         * Only check e.data if there's no HTTP responseCode, since HTTP errors may also have body data.
         * Note: responseCode === 0 means transport failure (connection dropped) - treat as network error,
         * not a server-sent error payload. Use `== null` to only match undefined/null (no HTTP status).
         */
        if (responseCode == null && e.data) {
          let errorData: {
            error?: string;
            message?: string;
            beforeMCPOperations?: boolean;
          } | null = null;
          try {
            errorData = JSON.parse(e.data);
          } catch {
            // Preserve unstructured server errors through the normal error handler.
          }
          if (errorData?.beforeMCPOperations !== true && (await reconcile())) return;
          if (finalReceived || sseRef.current !== sse) return;
          finalReceived = true;
          console.log('[ResumableSSE] Server-sent error event received', { currentStreamId });
          sse.close();
          refreshActiveJob();
          resetLive({ ...currentSubmission, userMessage });
          if (
            !createdStreamIdsRef.current.has(currentStreamId) &&
            optimisticStreamIdsRef.current.has(currentStreamId)
          ) {
            removeConvoFromAllQueries(queryClient, currentStreamId);
          }

          errorHandler({
            data: { text: errorData?.error ?? errorData?.message ?? e.data } as unknown as TResData,
            submission: currentSubmission as EventSubmission,
          });

          setIsSubmitting(false);
          setShowStopButton(false);
          setStreamId(null);
          optimisticStreamIdsRef.current.delete(currentStreamId);
          createdStreamIdsRef.current.delete(currentStreamId);
          reconnectAttemptRef.current = 0;
          return;
        }

        // Network failure or unknown HTTP error - attempt reconnection with backoff
        console.log('[ResumableSSE] Stream error (network failure) - will attempt reconnect', {
          responseCode,
          hasData: !!e.data,
        });

        if (reconnectAttemptRef.current < MAX_RETRIES) {
          // Increment counter BEFORE close() so abort handler knows we're reconnecting
          reconnectAttemptRef.current++;
          const delay = Math.min(1000 * Math.pow(2, reconnectAttemptRef.current - 1), 30000);

          console.log(
            `[ResumableSSE] Reconnecting in ${delay}ms (attempt ${reconnectAttemptRef.current}/${MAX_RETRIES})`,
          );

          sse.close();

          reconnectTimeoutRef.current = setTimeout(() => {
            if (submissionRef.current) {
              // Reconnect with isResume=true to get sync event with any missed content
              subscribeToStream(
                currentStreamId,
                submissionRef.current,
                true,
                createdResponseMessageId,
              );
            }
          }, delay);

          // Keep UI in "submitting" state during reconnection attempts
          // so user knows we're still trying (abort handler may have reset these)
          setIsSubmitting(true);
          setShowStopButton(true);
        } else {
          console.error('[ResumableSSE] Max reconnect attempts reached');
          if (await reconcile()) return;
          sse.close();
          errorHandler({ data: undefined, submission: currentSubmission as EventSubmission });
          /** Terminal: clear the in-flight live estimate like the other
           *  stop-reconnecting paths so the gauge doesn't show stale tokens */
          resetLive({ ...currentSubmission, userMessage });
          refreshActiveJob();
          if (
            !createdStreamIdsRef.current.has(currentStreamId) &&
            optimisticStreamIdsRef.current.has(currentStreamId)
          ) {
            removeConvoFromAllQueries(queryClient, currentStreamId);
          }
          setIsSubmitting(false);
          setShowStopButton(false);
          setStreamId(null);
          optimisticStreamIdsRef.current.delete(currentStreamId);
          createdStreamIdsRef.current.delete(currentStreamId);
        }
      };
      sse.addEventListener('error', handleStreamError);

      sse.addEventListener('readystatechange', (e: { readyState: number }) => {
        if (
          e.readyState === SSE.CLOSED &&
          createdResponseMessageId &&
          !closing &&
          !finalReceived &&
          !reconciliation &&
          reconnectAttemptRef.current === 0
        ) {
          void handleStreamError({ data: undefined, responseCode: 0 });
        }
      });

      /**
       * Abort event - fired when sse.close() is called (intentional close).
       * This happens on cleanup/navigation OR when error handler closes to reconnect.
       * Only reset state if we're NOT in a reconnection cycle.
       */
      sse.addEventListener('abort', () => {
        closing = true;
        // If we're in a reconnection cycle, don't reset state
        // (error handler will set up the reconnect timeout)
        if (reconnectAttemptRef.current > 0) {
          console.log('[ResumableSSE] Stream closed for reconnect - preserving state');
          return;
        }

        console.log('[ResumableSSE] Stream aborted (intentional close) - no reconnect');
        // Clear any pending reconnect attempts
        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = null;
        }
        // Reset UI state - useResumeOnLoad will restore if user returns to this conversation
        setIsSubmitting(false);
        setShowStopButton(false);
        setStreamId(null);
        /** Intentional close without a final event (explicit stop, or navigation
         *  while generating): discard the in-flight pending usage so it can't
         *  merge into the next response in this conversation. On a resume the
         *  collected usage is re-folded via backfillUsage, so nothing is lost. */
        resetLive({ ...currentSubmission, userMessage });
      });

      // Start the SSE connection
      sse.stream();

      // Debug hooks for testing reconnection vs clean close behavior (dev only)
      if (import.meta.env.DEV) {
        const debugWindow = window as Window & {
          __sse?: SSE;
          __killNetwork?: () => void;
          __closeClean?: () => void;
        };
        debugWindow.__sse = sse;

        /** Simulate network drop - triggers error event → reconnection */
        debugWindow.__killNetwork = () => {
          console.log('[Debug] Simulating network drop...');
          // @ts-ignore - sse.js types are incorrect, dispatchEvent actually takes Event
          sse.dispatchEvent(new Event('error'));
        };

        /** Simulate clean close (navigation away) - triggers abort event → no reconnection */
        debugWindow.__closeClean = () => {
          console.log('[Debug] Simulating clean close (navigation away)...');
          sse.close();
        };
      }
    },
    [
      token,
      user?.id,
      abortCompletion,
      setAbortScroll,
      setActiveRunId,
      setShowStopButton,
      setDlpReview,
      setSubmittedFiles,
      finalHandler,
      createdHandler,
      attachmentHandler,
      titleHandler,
      stepHandler,
      contentHandler,
      resetContentHandler,
      syncStepMessage,
      clearStepMaps,
      messageHandler,
      errorHandler,
      setIsSubmitting,
      getMessages,
      setMessages,
      startupConfig?.balance?.enabled,
      balanceQuery,
      removeActiveJob,
      queryClient,
      contextHandler,
      usageHandler,
      tapStream,
      tapContent,
      finalizeUsage,
      onGovernedMCPRejected,
      backfillUsage,
      resetLive,
      seedLive,
      localize,
    ],
  );

  /**
   * Start generation (POST request that returns streamId)
   * Uses request.post which has axios interceptors for automatic token refresh.
   * Retries transient network failures and startup readiness responses.
   * Readiness retries honor Retry-After until cleanup or the readiness window expires.
   */
  const startGeneration = useCallback(
    async (
      currentSubmission: TSubmission,
      signal?: AbortSignal,
    ): Promise<StartedGeneration | null> => {
      const payloadData = createPayload(currentSubmission);
      let { payload } = payloadData;
      payload = removeNullishValues(payload) as TPayload;

      clearStepMaps();

      const url = payloadData.server;
      const hasGovernedMCP = isGovernedMCPSubmission(payload, startupConfig);

      let lastError: unknown = null;
      let requestAttempts = 0;
      let networkAttempts = 0;
      let readinessAttempts = 0;
      const readinessDeadline = Date.now() + START_GENERATION_READINESS_TIMEOUT_MS;

      while (!signal?.aborted) {
        requestAttempts += 1;
        try {
          // Use request.post which handles auth token refresh via axios interceptors
          const started = hasGovernedMCP
            ? request.post(url, payload, { headers: { [MCP_APPROVAL_HEADER]: 'v1' } })
            : request.post(url, payload);
          const data = (await started) as StartedGeneration;
          console.log('[ResumableSSE] Generation started:', { streamId: data.streamId });
          return data;
        } catch (error) {
          if (signal?.aborted) {
            return null;
          }

          lastError = error;
          const isNetworkError = isRetryableNetworkError(error);
          const isServerNotReady = isServerNotReadyError(error);
          const remainingReadinessMs = readinessDeadline - Date.now();
          const shouldRetryNetwork =
            !hasGovernedMCP &&
            isNetworkError &&
            networkAttempts < START_GENERATION_NETWORK_RETRIES - 1;
          const shouldRetryServerNotReady = isServerNotReady && remainingReadinessMs > 0;

          if (shouldRetryNetwork || shouldRetryServerNotReady) {
            networkAttempts += isNetworkError ? 1 : 0;
            readinessAttempts += isServerNotReady ? 1 : 0;
            const fallbackDelay = Math.min(1000 * Math.pow(2, requestAttempts - 1), 8000);
            const retryDelay = isServerNotReady
              ? Math.min(getRetryAfterDelay(error, fallbackDelay), remainingReadinessMs)
              : fallbackDelay;
            const reason = isServerNotReady ? 'Server not ready' : 'Network error';
            const attempt = isServerNotReady ? readinessAttempts : networkAttempts;
            const limit = isServerNotReady
              ? `${Math.ceil(START_GENERATION_READINESS_TIMEOUT_MS / 1000)}s readiness window`
              : `${START_GENERATION_NETWORK_RETRIES}`;
            console.log(
              `[ResumableSSE] ${reason} starting generation, retrying in ${retryDelay}ms (attempt ${attempt}/${limit})`,
            );
            const shouldContinue = await waitForRetryDelay(retryDelay, signal);
            if (!shouldContinue) {
              return null;
            }
            continue;
          }

          // Don't retry: either not a network error or max retries reached
          break;
        }
      }

      if (signal?.aborted) {
        return null;
      }

      console.error(
        '[ResumableSSE] Error starting generation',
        toStartGenerationError(lastError)?.code,
      );

      const axiosError = lastError as { response?: { data?: Record<string, unknown> } };
      const errorData = axiosError?.response?.data;
      const historyRejected = errorData?.type === 'governance_mcp_history_unavailable';
      const selectionRejected = errorData?.type === 'governance_mcp_comparison_tools_selected';
      if (onGovernedMCPRejected && (historyRejected || selectionRejected)) {
        setMessages(currentSubmission.messages);
        onGovernedMCPRejected(
          historyRejected ? 'history' : 'comparison',
          currentSubmission.userMessage.text,
        );
      } else {
        errorHandler({
          data: getStreamStartFailureData(
            errorData,
            hasGovernedMCP && isRetryableNetworkError(lastError)
              ? localize('com_ui_mcp_start_unconfirmed')
              : undefined,
          ),
          submission: currentSubmission as EventSubmission,
        });
      }
      setShowStopButton(false);
      setIsSubmitting(false);
      setSubmission(null);
      return null;
    },
    [
      clearStepMaps,
      errorHandler,
      localize,
      onGovernedMCPRejected,
      startupConfig,
      setMessages,
      setIsSubmitting,
      setShowStopButton,
      setSubmission,
    ],
  );

  useEffect(() => {
    if (!submission || Object.keys(submission).length === 0) {
      console.log('[ResumableSSE] No submission, cleaning up');
      // Clear reconnect timeout if submission is cleared
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      // Close SSE but do NOT dispatch cancel - navigation should not abort
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
      }
      setStreamId(null);
      reconnectAttemptRef.current = 0;
      submissionRef.current = null;
      return;
    }

    const { resumeStreamId, governedResponseId } = submission as Partial<ResumeSubmission>;
    console.log('[ResumableSSE] Effect triggered', {
      conversationId: submission.conversation?.conversationId,
      hasResumeStreamId: !!resumeStreamId,
      resumeStreamId,
      userMessageId: submission.userMessage?.messageId,
    });

    submissionRef.current = submission;
    let resolveReady = () => {};
    const completion: AbortStreamCompletion = {
      streamId: resumeStreamId,
      responseMessageId: governedResponseId,
      ready: new Promise<void>((resolve) => {
        resolveReady = resolve;
      }),
    };
    if (abortCompletion) abortCompletion.current = completion;
    const startController = new AbortController();
    const { signal } = startController;

    const initStream = async () => {
      if (signal.aborted) {
        return;
      }

      setIsSubmitting(true);
      setShowStopButton(true);

      if (resumeStreamId) {
        if (signal.aborted) {
          return;
        }
        // Resume: just subscribe to existing stream, don't start new generation
        console.log('[ResumableSSE] Resuming existing stream:', resumeStreamId);
        setStreamId(resumeStreamId);
        // Optimistically add to active jobs (in case it's not already there)
        addActiveJob(resumeStreamId);
        subscribeToStream(resumeStreamId, submission, true, governedResponseId);
      } else {
        // New generation: start and then subscribe
        console.log('[ResumableSSE] Starting NEW generation');
        const startedGeneration = await startGeneration(submission, signal);
        // A Stop already awaiting this POST still needs the originating identity after navigation.
        completion.streamId = startedGeneration?.streamId;
        completion.responseMessageId = startedGeneration?.responseMessageId;
        if (signal.aborted) {
          return;
        }
        if (startedGeneration?.streamId) {
          const { streamId: newStreamId, responseMessageId } = startedGeneration;
          setStreamId(newStreamId);
          // Optimistically add to active jobs
          addActiveJob(newStreamId);
          // Queue title generation if this is a new conversation (first message).
          // Skip temporary conversations — the server never generates titles for
          // them, so polling would 404 indefinitely.
          const isNewConvo = isInitialNewConversation(submission);
          if (isNewConvo && !submission.isTemporary) {
            queueTitleGeneration(newStreamId);
          }
          const streamSubmission = addOptimisticConversation(newStreamId, submission);
          if (isNewConvo) {
            optimisticStreamIdsRef.current.add(newStreamId);
            replaceNewConversationUrl(newStreamId);
          }
          submissionRef.current = streamSubmission;
          subscribeToStream(newStreamId, streamSubmission, false, responseMessageId);
        } else {
          console.error('[ResumableSSE] Failed to get streamId from startGeneration');
        }
      }
    };

    void initStream().finally(resolveReady);

    return () => {
      console.log('[ResumableSSE] Cleanup - closing SSE, resetting UI state');
      startController.abort();
      if (abortCompletion?.current === completion) abortCompletion.current = null;
      // Cleanup on unmount/navigation - close connection but DO NOT abort backend
      // Reset UI state so it doesn't leak to other conversations
      // If user returns to this conversation, useResumeOnLoad will restore the state
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
      // Reset reconnect counter before closing (so abort handler doesn't think we're reconnecting)
      reconnectAttemptRef.current = 0;
      if (sseRef.current) {
        sseRef.current.close();
        sseRef.current = null;
      }
      // Clear handler maps to prevent memory leaks and stale state
      clearStepMaps();
      // Reset UI state on cleanup - useResumeOnLoad will restore if needed
      setIsSubmitting(false);
      setShowStopButton(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submission]);

  return { streamId };
}
