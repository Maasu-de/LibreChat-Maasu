import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSetRecoilState, useRecoilValue, useRecoilCallback } from 'recoil';
import {
  Constants,
  QueryKeys,
  dataService,
  tMessageSchema,
  isAssistantsEndpoint,
} from 'librechat-data-provider';
import type { TMessage, TConversation, TSubmission, Agents } from 'librechat-data-provider';
import type { StreamStatusResponse } from '~/data-provider';
import type { ResumeSubmission } from './resume';
import { getBranchSiblingIndexesForTarget } from '~/utils';
import { useStreamStatus } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';
import {
  getGovernedResumeResponseId,
  hasGovernedMCPContent,
  hasUnresolvedMCPContent,
  reconcileMCPResponse,
  restoreResumeContent,
  withMCPRetryWarning,
} from './resume';
import store from '~/store';

function hasSubmissionUserMessage(
  submission: TSubmission | null,
  messages: TMessage[] | undefined,
  conversationId: string | undefined,
): boolean {
  const userMessageId = submission?.userMessage?.messageId;
  if (!userMessageId || !conversationId || !messages?.length) {
    return false;
  }

  return messages.some(
    (message) =>
      message.isCreatedByUser === true &&
      message.messageId === userMessageId &&
      message.conversationId === conversationId,
  );
}

function resumeStateMatchesSubmission(
  streamStatus: StreamStatusResponse | undefined,
  submission: TSubmission | null,
): boolean {
  const resumeState = streamStatus?.resumeState;
  if (!resumeState || !submission) {
    return false;
  }

  const userMessageId = submission.userMessage?.messageId;
  if (userMessageId && resumeState.userMessage?.messageId === userMessageId) {
    return true;
  }

  const responseMessageId = submission.initialResponse?.messageId;
  return !!responseMessageId && resumeState.responseMessageId === responseMessageId;
}

function getResumeBranchTargetMessageId(
  resumeState: Agents.ResumeState,
  messages: TMessage[],
): string | null | undefined {
  const responseMessageId = resumeState.responseMessageId;
  if (!responseMessageId) {
    return resumeState.userMessage?.parentMessageId;
  }

  const unpaddedResponseMessageId = responseMessageId.replace(/_+$/, '');
  let hasResponseMessage = false;
  let hasUnpaddedResponseMessage = false;

  for (const message of messages) {
    if (message.messageId === responseMessageId) {
      hasResponseMessage = true;
      break;
    }

    if (message.messageId === unpaddedResponseMessageId) {
      hasUnpaddedResponseMessage = true;
    }
  }

  if (hasResponseMessage) {
    return responseMessageId;
  }

  if (hasUnpaddedResponseMessage) {
    return unpaddedResponseMessageId;
  }

  return resumeState.userMessage?.parentMessageId;
}

function preferDefinedString(value?: string | null, fallback?: string): string | undefined {
  return value != null && value !== '' ? value : fallback;
}

function needsFinalizedResponse(message: TMessage): boolean {
  return (
    !message.finalizedMCP &&
    (message.unfinished === true || hasUnresolvedMCPContent(message.content))
  );
}

function hasRecoveryMarker(
  messages: TMessage[],
  conversationId: string,
  id: string,
  parentId: string,
) {
  return messages.some(
    (message) =>
      message.conversationId === conversationId &&
      message.messageId === parentId &&
      message.isCreatedByUser &&
      message.governedMCPResponseIds?.includes(id),
  );
}

function getTerminalTargets(
  messages: TMessage[],
  conversationId: string,
  status: StreamStatusResponse,
) {
  const state = status.resumeState;
  const activeId = status.active ? state?.responseMessageId : undefined;
  if (state?.conversationId && state.conversationId !== conversationId) {
    return [];
  }
  const isActiveReplyUnknown = status.active && !activeId;

  const byId = new Map(
    messages
      .filter((message) => message.conversationId === conversationId)
      .map((message) => [message.messageId, message]),
  );
  const targets = new Map<
    string,
    { id: string; parentId: string; partial?: TMessage; warn: boolean }
  >();
  const add = (id: string, parentId: string, warn: boolean) => {
    const partial = byId.get(id);
    if (
      id === activeId ||
      (partial &&
        (partial.isCreatedByUser ||
          partial.parentMessageId !== parentId ||
          !needsFinalizedResponse(partial)))
    )
      return;
    targets.set(id, { id, parentId, partial, warn: warn && !isActiveReplyUnknown });
  };

  for (const message of byId.values()) {
    if (message.isCreatedByUser) {
      for (const id of message.governedMCPResponseIds ?? []) {
        add(id, message.messageId, true);
      }
    } else if (message.parentMessageId && hasGovernedMCPContent(message.content)) {
      add(message.messageId, message.parentMessageId, true);
    }
  }

  const terminalContent = status.active ? undefined : restoreResumeContent(state);
  const terminalId = !status.active
    ? getGovernedResumeResponseId(state, terminalContent)
    : undefined;
  const parentId = state?.userMessage?.messageId ?? targets.get(terminalId ?? '')?.parentId;
  if (terminalId && parentId && (byId.get(parentId)?.isCreatedByUser || byId.has(terminalId))) {
    const knownOperation =
      hasGovernedMCPContent(byId.get(terminalId)?.content) ||
      hasGovernedMCPContent(terminalContent);
    add(terminalId, parentId, status.status !== 'error' || knownOperation);
  }
  return targets.values();
}

/**
 * Build a submission object from resume state for reconnected streams.
 * This provides the minimum data needed for useResumableSSE to subscribe.
 */
function buildSubmissionFromResumeState(
  resumeState: Agents.ResumeState,
  streamId: string,
  messages: TMessage[],
  conversationId: string,
): ResumeSubmission {
  const userMessageData = resumeState.userMessage;
  const responseMessageId =
    resumeState.responseMessageId ?? `${userMessageData?.messageId ?? 'resume'}_`;
  const content = restoreResumeContent(resumeState);
  const governedResponseId = getGovernedResumeResponseId(resumeState, content);

  // Try to find existing user message in the messages array (from database)
  const existingUserMessage = messages.find(
    (m) => m.isCreatedByUser && m.messageId === userMessageData?.messageId,
  );

  // Try to find existing response message in the messages array (from database)
  const existingResponseMessage = messages.find(
    (m) =>
      !m.isCreatedByUser &&
      (m.messageId === responseMessageId ||
        (!governedResponseId && m.parentMessageId === userMessageData?.messageId)),
  );

  // Create or use existing user message
  const userMessage: TMessage =
    existingUserMessage ??
    (userMessageData
      ? (tMessageSchema.parse({
          messageId: userMessageData.messageId,
          parentMessageId: userMessageData.parentMessageId ?? Constants.NO_PARENT,
          conversationId: userMessageData.conversationId ?? conversationId,
          text: userMessageData.text ?? '',
          isCreatedByUser: true,
          role: 'user',
        }) as TMessage)
      : (messages[messages.length - 2] ??
        ({
          messageId: 'resume_user_msg',
          conversationId,
          text: '',
          isCreatedByUser: true,
        } as TMessage)));

  // ALWAYS use aggregatedContent from resumeState - it has the latest content from the running job.
  // DB content may be stale (saved at disconnect, but generation continued).
  const initialResponse: TMessage = {
    messageId: existingResponseMessage?.messageId ?? responseMessageId,
    parentMessageId: existingResponseMessage?.parentMessageId ?? userMessage.messageId,
    conversationId,
    text: '',
    // aggregatedContent is authoritative - it reflects actual job state
    content: content ?? [],
    isCreatedByUser: false,
    role: 'assistant',
    sender: existingResponseMessage?.sender ?? resumeState.sender,
    model: preferDefinedString(existingResponseMessage?.model, resumeState.model),
    iconURL: preferDefinedString(existingResponseMessage?.iconURL, resumeState.iconURL),
  } as TMessage;

  const conversation: TConversation = {
    conversationId,
    title: 'Resumed Chat',
    endpoint: null,
  } as TConversation;

  return {
    messages,
    userMessage,
    initialResponse,
    conversation,
    isRegenerate: false,
    isTemporary: false,
    endpointOption: { endpoint: conversation.endpoint },
    // Signal to useResumableSSE to subscribe to existing stream instead of starting new
    resumeStreamId: streamId,
    governedResponseId,
  };
}

/**
 * Hook to resume streaming if navigating to a conversation with active generation.
 * Checks stream status via React Query and sets submission if active job found.
 *
 * This hook:
 * 1. Uses useStreamStatus to check for active jobs on navigation
 * 2. If active job found, builds a submission with streamId and sets it
 * 3. useResumableSSE picks up the submission and subscribes to the stream
 *
 * @param messagesLoaded - Whether the messages query has finished loading (prevents race condition)
 */
export default function useResumeOnLoad(
  conversationId: string | undefined,
  getMessages: () => TMessage[] | undefined,
  runIndex = 0,
  messagesLoaded = true,
  boundConversationId?: string,
) {
  const queryClient = useQueryClient();
  const localize = useLocalize();
  const setSubmission = useSetRecoilState(store.submissionByIndex(runIndex));
  const currentSubmission = useRecoilValue(store.submissionByIndex(runIndex));
  const currentConversation = useRecoilValue(store.conversationByIndex(runIndex));
  const endpoint = currentConversation?.endpoint;
  const endpointType = currentConversation?.endpointType;
  const actualEndpoint = endpointType ?? endpoint;
  const resumableEnabled = !isAssistantsEndpoint(actualEndpoint);
  // Track conversations we've already processed (either resumed or skipped)
  const processedConvoRef = useRef<string | null>(null);
  const restoreResumeBranch = useRecoilCallback(
    ({ set }) =>
      (resumeState: Agents.ResumeState, messages: TMessage[], activeConversationId: string) => {
        const targetMessageId = getResumeBranchTargetMessageId(resumeState, messages);
        const branchIndexes = getBranchSiblingIndexesForTarget(
          messages,
          targetMessageId,
          activeConversationId,
        );

        for (const { parentMessageId, siblingIdx } of branchIndexes) {
          set(store.messagesSiblingIdxFamily(parentMessageId), siblingIdx);
        }
      },
    [],
  );

  // Check for active stream when conversation changes
  const submissionConvoId = currentSubmission?.conversation?.conversationId;
  const loadedMessages = messagesLoaded ? getMessages() : undefined;
  const hasExplicitSubmissionMatch = !!conversationId && submissionConvoId === conversationId;
  const hasHydratedMessageMatch =
    submissionConvoId == null &&
    hasSubmissionUserMessage(currentSubmission, loadedMessages, conversationId);
  const hasActiveSubmissionForThisConvo =
    !!currentSubmission &&
    (hasExplicitSubmissionMatch ||
      hasHydratedMessageMatch ||
      (!!conversationId && boundConversationId === conversationId));
  const hasStaleSubmissionForDifferentConvo =
    !!currentSubmission && submissionConvoId != null && submissionConvoId !== conversationId;

  const shouldCheck =
    resumableEnabled &&
    messagesLoaded && // Wait for messages to load before checking
    !hasActiveSubmissionForThisConvo && // Allow if no submission or a confirmed stale submission
    !!conversationId &&
    conversationId !== Constants.NEW_CONVO &&
    processedConvoRef.current !== conversationId; // Don't re-check processed convos

  const {
    data: streamStatus,
    isSuccess,
    isFetching,
  } = useStreamStatus(conversationId, shouldCheck);

  useEffect(() => {
    console.log('[ResumeOnLoad] Effect check', {
      resumableEnabled,
      conversationId,
      messagesLoaded,
      hasCurrentSubmission: !!currentSubmission,
      currentSubmissionConvoId: currentSubmission?.conversation?.conversationId,
      isSuccess,
      isFetching,
      streamStatusActive: streamStatus?.active,
      streamStatusStreamId: streamStatus?.streamId,
      processedConvoRef: processedConvoRef.current,
    });

    if (!resumableEnabled || !conversationId || conversationId === Constants.NEW_CONVO) {
      console.log('[ResumeOnLoad] Skipping - not enabled or new convo');
      return;
    }

    // Wait for messages to load to avoid race condition where sync overwrites then DB overwrites
    if (!messagesLoaded) {
      console.log('[ResumeOnLoad] Waiting for messages to load');
      return;
    }

    // Don't resume if we already have an active submission FOR THIS CONVERSATION
    // A stale submission with undefined/different conversationId should not block us
    if (hasActiveSubmissionForThisConvo) {
      console.log('[ResumeOnLoad] Skipping - already have active submission for this conversation');
      // Mark as processed so we don't try again
      processedConvoRef.current = conversationId;
      return;
    }

    // If there's a stale submission for a different conversation, log it but continue
    if (hasStaleSubmissionForDifferentConvo) {
      console.log(
        '[ResumeOnLoad] Found stale submission for different conversation, will check for resume',
        {
          staleConvoId: submissionConvoId,
          currentConvoId: conversationId,
        },
      );
    }

    // Wait for stream status query to complete (including background refetches
    // that may replace a stale cached result with fresh data)
    if (!isSuccess || !streamStatus || isFetching) {
      console.log('[ResumeOnLoad] Waiting for stream status query');
      return;
    }

    if (
      streamStatus.active &&
      streamStatus.streamId &&
      submissionConvoId == null &&
      resumeStateMatchesSubmission(streamStatus, currentSubmission)
    ) {
      console.log('[ResumeOnLoad] Skipping - active submission matches stream status', {
        streamId: streamStatus.streamId,
        currentConvoId: conversationId,
        userMessageId: currentSubmission?.userMessage?.messageId,
      });
      processedConvoRef.current = conversationId;
      return;
    }

    // Don't process the same conversation twice
    if (processedConvoRef.current === conversationId) {
      console.log('[ResumeOnLoad] Skipping - already processed this conversation');
      return;
    }

    const messages = getMessages() ?? [];
    let savedHistory: Promise<TMessage[] | undefined> | undefined;
    for (const { id, parentId, partial, warn } of getTerminalTargets(
      messages,
      conversationId,
      streamStatus,
    )) {
      const key = [QueryKeys.messages, conversationId];
      const wasMarked = hasRecoveryMarker(messages, conversationId, id, parentId);
      const finalized = reconcileMCPResponse(conversationId, id, parentId, { retry: warn });
      void finalized.then(async (response) => {
        if (!response && !warn) return;
        let saved: TMessage | undefined;
        let history: TMessage[] | undefined;
        if (!response) {
          // Retained job status can outlive the reply and its recovery marker.
          savedHistory ??= dataService
            .getMessagesByConvoId(conversationId, AbortSignal.timeout(2000))
            .catch(() => undefined);
          history = await savedHistory;
          saved = history?.find(
            (message) =>
              message.conversationId === conversationId &&
              message.messageId === id &&
              message.parentMessageId === parentId &&
              message.isCreatedByUser === false,
          );
          if (saved && !needsFinalizedResponse(saved)) response = saved;
        }
        queryClient.setQueryData<TMessage[]>(key, (cached) => {
          if (!cached) return cached;
          const index = cached.findIndex((message) => message.messageId === id);
          const current = cached[index];
          if (current) {
            if (
              current.conversationId !== conversationId ||
              current.parentMessageId !== parentId ||
              current.isCreatedByUser ||
              !needsFinalizedResponse(current)
            )
              return cached;
          } else if (
            partial ||
            !cached.some(
              (message) =>
                message.messageId === parentId &&
                message.isCreatedByUser &&
                message.conversationId === conversationId &&
                (!wasMarked || message.governedMCPResponseIds?.includes(id)),
            )
          ) {
            return cached;
          }

          if (!response && !saved) {
            const marked = hasRecoveryMarker(history ?? cached, conversationId, id, parentId);
            if (!marked && history) return current ? cached.filter((_, i) => i !== index) : cached;
            if (!marked && !current) return cached;
          }

          const known = current ?? saved;
          const next: TMessage = response ?? {
            ...known,
            messageId: id,
            parentMessageId: parentId,
            conversationId,
            text: known?.text ?? '',
            isCreatedByUser: false,
            unfinished: true,
            content: withMCPRetryWarning(
              known?.content,
              known?.text,
              localize('com_ui_mcp_tool_retry_warning'),
            ),
          };
          if (!current) return [...cached, next];
          return cached.map((message, i) => (i === index ? { ...current, ...next } : message));
        });
      });
    }

    if (!streamStatus.active || !streamStatus.streamId) {
      console.log('[ResumeOnLoad] No active job to resume for:', conversationId);
      processedConvoRef.current = conversationId;
      return;
    }

    processedConvoRef.current = conversationId;

    console.log('[ResumeOnLoad] Found active job, creating submission...', {
      streamId: streamStatus.streamId,
      status: streamStatus.status,
      runSteps: streamStatus.resumeState?.runSteps?.length ?? 0,
      contentParts: streamStatus.resumeState?.aggregatedContent?.length ?? 0,
    });

    // Build submission from resume state if available
    if (streamStatus.resumeState) {
      restoreResumeBranch(streamStatus.resumeState, messages, conversationId);
      const submission = buildSubmissionFromResumeState(
        streamStatus.resumeState,
        streamStatus.streamId,
        messages,
        conversationId,
      );
      setSubmission(submission);
    } else {
      // Minimal submission without resume state
      const lastUserMessage = [...messages].reverse().find((m) => m.isCreatedByUser);
      const submission = {
        messages,
        userMessage:
          lastUserMessage ?? ({ messageId: 'resume', conversationId, text: '' } as TMessage),
        initialResponse: {
          messageId: 'resume_',
          conversationId,
          text: '',
          content: streamStatus.aggregatedContent ?? [{ type: 'text', text: '' }],
        } as TMessage,
        conversation: { conversationId, title: 'Resumed Chat' } as TConversation,
        isRegenerate: false,
        isTemporary: false,
        endpointOption: {},
        // Signal to useResumableSSE to subscribe to existing stream instead of starting new
        resumeStreamId: streamStatus.streamId,
      } as ResumeSubmission;
      setSubmission(submission);
    }
  }, [
    conversationId,
    resumableEnabled,
    messagesLoaded,
    hasActiveSubmissionForThisConvo,
    submissionConvoId,
    hasStaleSubmissionForDifferentConvo,
    currentSubmission,
    isSuccess,
    isFetching,
    streamStatus,
    getMessages,
    localize,
    queryClient,
    setSubmission,
    restoreResumeBranch,
  ]);

  // Reset processedConvoRef when conversation changes to allow re-checking
  useEffect(() => {
    // Always reset when conversation changes - this allows resuming when navigating back
    if (conversationId !== processedConvoRef.current) {
      console.log('[ResumeOnLoad] Resetting processedConvoRef for new conversation:', {
        old: processedConvoRef.current,
        new: conversationId,
      });
      processedConvoRef.current = null;
    }
  }, [conversationId]);
}
