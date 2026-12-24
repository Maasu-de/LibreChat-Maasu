import { useEffect, useCallback } from 'react';
import { v4 } from 'uuid';
import { cloneDeep } from 'lodash';
import { useNavigate } from 'react-router-dom';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useSetRecoilState, useRecoilState, useRecoilValue, useRecoilCallback } from 'recoil';
import {
  Constants,
  QueryKeys,
  ContentTypes,
  EModelEndpoint,
  GOVERNANCE_ENDPOINT,
  getEndpointField,
  isAgentsEndpoint,
  isTerminalMCPCall,
  parseCompactConvo,
  replaceSpecialVars,
  isAssistantsEndpoint,
  getDefaultParamsEndpoint,
} from 'librechat-data-provider';
import type {
  TMessage,
  TSubmission,
  TConversation,
  TStartupConfig,
  TEndpointOption,
  TEndpointsConfig,
  EndpointSchemaKey,
} from 'librechat-data-provider';
import type { SetterOrUpdater } from 'recoil';
import type { TAskFunction, ExtendedFile } from '~/common';
import {
  logger,
  getApprovedDlpText,
  hasStreamStartFailed,
  settleDlpReviewFiles,
  getRouteChatProjectId,
  createDualMessageContent,
} from '~/utils';
import useFocusRegeneratedResponse from '~/hooks/Chat/useFocusRegeneratedResponse';
import { startupConfigKey, useDeleteFilesMutation } from '~/data-provider';
import useSetFilesToDelete from '~/hooks/Files/useSetFilesToDelete';
import useGetSender from '~/hooks/Conversations/useGetSender';
import store, { useGetEphemeralAgent } from '~/store';
import { useAuthContext, useLocalize } from '~/hooks';
import useUserKey from '~/hooks/Input/useUserKey';

/** A review is kept while the chat stays on its conversation; a new chat has no ID yet. */
const dlpConversationKey = (conversationId?: string | null) =>
  conversationId == null || conversationId === '' ? Constants.NEW_CONVO : conversationId;

const logChatRequest = (request: Record<string, unknown>) => {
  logger.log('=====================================\nAsk function called with:');
  logger.dir(request);
  logger.log('=====================================');
};

const getAppendParentMessageId = ({
  latestMessage,
  currentMessages,
}: {
  latestMessage: TMessage | null;
  currentMessages: TMessage[];
}) => {
  if (!latestMessage) {
    return Constants.NO_PARENT;
  }

  if (!hasStreamStartFailed(latestMessage)) {
    return latestMessage.messageId;
  }

  const failedUserMessage = currentMessages.find(
    (message) => message.messageId === latestMessage.parentMessageId,
  );
  if (failedUserMessage?.isCreatedByUser !== true) {
    return latestMessage.messageId;
  }

  return failedUserMessage.parentMessageId ?? Constants.NO_PARENT;
};

const hasPendingAssistantParent = (message: TMessage | null) =>
  !!message?.messageId &&
  message.isCreatedByUser !== true &&
  message.messageId.endsWith('_') &&
  message.createdAt == null &&
  message.updatedAt == null &&
  !hasStreamStartFailed(message);

function hasUnsupportedToolHistory(
  messages: TMessage[],
  parentId: string,
  executionEnabled: boolean,
): boolean {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const visited = new Set<string>();
  let message = byId.get(parentId);
  while (message && !visited.has(message.messageId)) {
    if (
      message.content?.some((part) => {
        if (part?.type !== ContentTypes.TOOL_CALL) return false;
        const call = part.tool_call;
        if (!executionEnabled || !call || !('governedMCP' in call)) return true;
        const operation = call.governedMCP;
        if (!operation || !isTerminalMCPCall(operation.status)) return true;
        if (operation.status !== 'SUCCEEDED') return false;
        const source = operation.resultSource;
        return (
          !operation.operationId ||
          !source?.connectionId ||
          !source.toolId ||
          !source.connectionFingerprint ||
          !source.toolFingerprint ||
          (source.format !== 'text' && source.format !== 'json') ||
          typeof call.output !== 'string'
        );
      })
    )
      return true;
    visited.add(message.messageId);
    message = byId.get(message.parentMessageId ?? '');
  }
  return false;
}

type RegenerateTargetResponseArgs = {
  messages: TMessage[];
  parentMessageId?: string | null;
  targetResponseMessageId?: string | null;
  latestMessage?: TMessage | null;
};

const isAssistantResponseForParent = (
  message: TMessage | null | undefined,
  parentMessageId?: string | null,
): message is TMessage =>
  !!message &&
  !message.isCreatedByUser &&
  !!parentMessageId &&
  message.parentMessageId === parentMessageId;

export function getPreliminaryRegenerateResponseMessageId(
  responseMessageId?: string | null,
): string | null {
  if (typeof responseMessageId !== 'string' || responseMessageId.length === 0) {
    return null;
  }

  return `${responseMessageId.replace(/_+$/, '')}_`;
}

export function getRegenerateTargetResponseMessage({
  messages,
  parentMessageId,
  targetResponseMessageId,
  latestMessage,
}: RegenerateTargetResponseArgs): TMessage | null {
  if (!parentMessageId) {
    return null;
  }

  if (targetResponseMessageId) {
    const targetResponse = messages.find(
      (message) =>
        message.messageId === targetResponseMessageId &&
        isAssistantResponseForParent(message, parentMessageId),
    );
    if (targetResponse) {
      return targetResponse;
    }
  }

  if (isAssistantResponseForParent(latestMessage, parentMessageId)) {
    return latestMessage;
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isAssistantResponseForParent(message, parentMessageId)) {
      return message;
    }
  }

  return null;
}

export function getRegenerateSubmissionMessages({
  messages,
  targetResponseMessage,
  initialResponseId,
}: {
  messages: TMessage[];
  targetResponseMessage?: TMessage | null;
  initialResponseId?: string | null;
}): TMessage[] {
  if (targetResponseMessage?.messageId) {
    /**
     * Remove the response being regenerated and its descendants only — NOT a
     * flat `slice(0, targetIndex)`, which also drops unrelated sibling branches
     * that merely sit later in the array. That collapse made the optimistic
     * render briefly lose other branches mid-regenerate (visible flash, and the
     * scroll jumping to the shrunken content). Keeping them holds the thread —
     * and scroll — steady. This array is render-only; the server regenerates
     * from `parentMessageId`, so removing by subtree never affects the payload.
     */
    const removed = new Set<string>([targetResponseMessage.messageId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const message of messages) {
        const parentMessageId = message.parentMessageId;
        if (
          parentMessageId != null &&
          removed.has(parentMessageId) &&
          !removed.has(message.messageId)
        ) {
          removed.add(message.messageId);
          grew = true;
        }
      }
    }
    return messages.filter((message) => !removed.has(message.messageId));
  }

  return messages.filter((msg) => msg.messageId !== initialResponseId);
}

export default function useChatFunctions({
  index = 0,
  files,
  setFiles,
  getMessages,
  setMessages,
  isSubmitting,
  latestMessage,
  setSubmission,
  conversation: immutableConversation,
}: {
  index?: number;
  isSubmitting: boolean;
  paramId?: string | undefined;
  conversation: TConversation | null;
  latestMessage: TMessage | null;
  getMessages: () => TMessage[] | undefined;
  setMessages: (messages: TMessage[]) => void;
  files?: Map<string, ExtendedFile>;
  setFiles?: SetterOrUpdater<Map<string, ExtendedFile>>;
  setSubmission: SetterOrUpdater<TSubmission | null>;
}) {
  const navigate = useNavigate();
  const localize = useLocalize();
  const getSender = useGetSender();
  const { showToast } = useToastContext();
  const { user } = useAuthContext();
  const queryClient = useQueryClient();
  const [dlpReview, setDlpReview] = useRecoilState(store.dlpReviewByIndex(index));
  const setSubmittedFiles = useSetRecoilState(store.submittedFilesByIndex(index));
  /** The review the user has to decide on, hidden while its approved turn is on its way. */
  const pendingDlpReview =
    dlpReview?.status === 'sending' || dlpReview?.status === 'rejected' ? null : dlpReview;
  const { mutate: deleteFiles } = useDeleteFilesMutation();
  const setFilesToDelete = useSetFilesToDelete();
  const getEphemeralAgent = useGetEphemeralAgent();
  const isTemporary = useRecoilValue(store.isTemporary);
  const { getExpiry } = useUserKey(immutableConversation?.endpoint ?? '');
  const setIsSubmitting = useSetRecoilState(store.isSubmittingFamily(index));
  const setShowStopButton = useSetRecoilState(store.showStopButtonByIndex(index));
  const focusRegeneratedResponse = useFocusRegeneratedResponse();

  /**
   * Atomically read + reset the per-conversation queue of manually-invoked
   * skills from the `$` popover. Reading and resetting in a single Recoil
   * snapshot guarantees that if the user selects more skills between here and
   * the next submission, their picks are never silently lost into a reset atom.
   *
   * The `hasValue` guard is defensive: this atom has a synchronous default of
   * `[]` so `.contents` is always the resolved value in practice, but reading
   * `.contents` on a loading/errored loadable yields a Promise/Error, which
   * would make the `string[]` cast unsound.
   */
  const drainPendingManualSkills = useRecoilCallback(
    ({ snapshot, reset }) =>
      (convoId: string): string[] => {
        const loadable = snapshot.getLoadable(store.pendingManualSkillsByConvoId(convoId));
        const skills = loadable.state === 'hasValue' ? (loadable.contents as string[]) : [];
        if (skills.length > 0) {
          reset(store.pendingManualSkillsByConvoId(convoId));
        }
        return skills;
      },
    [],
  );

  /**
   * Atomically read + reset the per-conversation queue of quoted excerpts the
   * user added via the "Add to chat" selection popup. Mirrors
   * `drainPendingManualSkills`: a single snapshot read + reset so excerpts
   * added between here and submission are never lost into a reset atom.
   */
  const drainPendingQuotes = useRecoilCallback(
    ({ snapshot, reset }) =>
      (convoId: string): string[] => {
        const loadable = snapshot.getLoadable(store.pendingQuotesByConvoId(convoId));
        const quotes = loadable.state === 'hasValue' ? (loadable.contents as string[]) : [];
        if (quotes.length > 0) {
          reset(store.pendingQuotesByConvoId(convoId));
        }
        return quotes;
      },
    [],
  );

  const ask: TAskFunction = (
    {
      text,
      overrideConvoId,
      overrideUserMessageId,
      parentMessageId = null,
      conversationId = null,
      messageId = null,
    },
    {
      editedContent = null,
      editedMessageId = null,
      isRegenerate = false,
      isContinued = false,
      isEdited = false,
      overrideMessages,
      overrideFiles,
      targetResponseMessageId,
      overrideManualSkills,
      overrideQuotes,
      addedConvo,
      dlpReviewId,
    } = {},
  ) => {
    setShowStopButton(false);

    text = text.trim();
    if (!!isSubmitting || text === '') {
      return;
    }

    const conversation = cloneDeep(immutableConversation);

    const endpoint = conversation?.endpoint;
    if (endpoint === null) {
      console.error('No endpoint available');
      return;
    }

    conversationId = conversationId ?? conversation?.conversationId ?? null;
    if (conversationId == 'search') {
      console.error('cannot send any message under search view!');
      return;
    }

    if (isContinued && !latestMessage) {
      console.error('cannot continue AI message without latestMessage!');
      return;
    }

    if (parentMessageId == null && hasPendingAssistantParent(latestMessage)) {
      logger.warn(
        '[useChatFunctions] Refusing to append to a preliminary assistant message',
        latestMessage,
      );
      return false;
    }

    const ephemeralAgent = getEphemeralAgent(conversationId ?? Constants.NEW_CONVO);
    const startupConfig = queryClient.getQueryData<TStartupConfig>(startupConfigKey(true));
    const selectedMCP =
      startupConfig?.governanceMCPExecutionEnabled && endpoint === GOVERNANCE_ENDPOINT
        ? ephemeralAgent?.mcp
        : undefined;
    let currentMessages: TMessage[] = overrideMessages ?? getMessages() ?? [];
    parentMessageId ??= getAppendParentMessageId({ latestMessage, currentMessages });
    if (startupConfig?.governancePilotEnabled) {
      if (addedConvo && selectedMCP?.length) {
        showToast({ message: localize('com_ui_mcp_comparison_deselect'), status: 'warning' });
        return false;
      }
      if (
        conversationId !== Constants.NEW_CONVO &&
        hasUnsupportedToolHistory(
          currentMessages,
          parentMessageId,
          startupConfig.governanceMCPExecutionEnabled === true,
        )
      ) {
        showToast({ message: localize('com_ui_mcp_history_unavailable'), status: 'warning' });
        return false;
      }
    }
    /**
     * Manual skill selection resolution:
     *  - Explicit `overrideManualSkills` wins (regenerate / save-and-submit
     *    pass the original user message's persisted `manualSkills` so the
     *    resubmitted turn primes the same skills — the pills are still
     *    visible to the user, it would be strange to quietly drop them).
     *  - Regenerate / continue / edit without an override → empty, and the
     *    compose-time atom is deliberately NOT drained (those flows replay
     *    a prior turn, not compose a new one).
     *  - Fresh submit → drain the per-convo atom into the message.
     */
    let manualSkills = overrideManualSkills;
    if (manualSkills == null) {
      manualSkills =
        isRegenerate || isContinued || isEdited
          ? []
          : drainPendingManualSkills(conversationId ?? Constants.NEW_CONVO);
    }
    /**
     * Quoted-excerpt resolution mirrors manual skills, but is skipped entirely
     * for Assistants endpoints: those bypass the `BaseClient` merge, so the
     * quote UI is hidden there and a selection queued on another endpoint must
     * not silently ride along on a fresh submit. The pending atom is left
     * untouched so the queue survives if the user switches back.
     *  - Explicit `overrideQuotes` wins (regenerate / resubmit replay the
     *    original user message's persisted quotes so the same context is sent).
     *  - Regenerate / continue / edit without an override → empty (those flows
     *    replay a prior turn; the compose-time atom is left untouched).
     *  - Fresh submit → drain the per-convo atom into the message.
     */
    const quotesSupported = !isAssistantsEndpoint(endpoint);
    let quotes: string[] = [];
    if (quotesSupported) {
      if (overrideQuotes != null) {
        quotes = overrideQuotes;
      } else if (!isRegenerate && !isContinued && !isEdited) {
        quotes = drainPendingQuotes(conversationId ?? Constants.NEW_CONVO);
      }
    }
    const isEditOrContinue = isEdited || isContinued;

    if (conversation?.promptPrefix) {
      conversation.promptPrefix = replaceSpecialVars({
        text: conversation.promptPrefix,
        user,
      });
    }

    const chatProjectId =
      conversationId === Constants.NEW_CONVO
        ? getRouteChatProjectId()
        : (conversation?.chatProjectId ?? null);
    const conversationForPayload =
      chatProjectId != null ? { ...(conversation ?? {}), chatProjectId } : (conversation ?? {});

    // construct the query message
    // this is not a real messageId, it is used as placeholder before real messageId returned
    const intermediateId = overrideUserMessageId ?? v4();
    logChatRequest({
      index,
      conversation,
      latestMessage,
      conversationId,
      intermediateId,
      parentMessageId,
      currentMessages,
    });

    if (conversationId == Constants.NEW_CONVO) {
      parentMessageId = Constants.NO_PARENT;
      currentMessages = [];
      conversationId = null;
      const projectSearch = chatProjectId ? `?projectId=${encodeURIComponent(chatProjectId)}` : '';
      navigate(`/c/new${projectSearch}`, { state: { focusChat: true } });
    }

    const targetParentMessageId = isRegenerate ? messageId : latestMessage?.parentMessageId;
    /**
     * If the user regenerated or resubmitted the message, the current parent is technically
     * the latest user message, which is passed into `ask`; otherwise, we can rely on the
     * latestMessage to find the parent.
     */
    const targetParentMessage = currentMessages.find(
      (msg) => msg.messageId === targetParentMessageId,
    );
    const targetResponseMessage = isRegenerate
      ? getRegenerateTargetResponseMessage({
          messages: currentMessages,
          parentMessageId: messageId,
          targetResponseMessageId,
          latestMessage,
        })
      : null;

    let thread_id = targetParentMessage?.thread_id ?? latestMessage?.thread_id;
    if (thread_id == null) {
      thread_id = currentMessages.find((message) => message.thread_id)?.thread_id;
    }

    const endpointsConfig = queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]);
    const endpointType = getEndpointField(endpointsConfig, endpoint, 'type');
    const iconURL = conversation?.iconURL;
    const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, endpoint);

    /** This becomes part of the `endpointOption` */
    const convo = parseCompactConvo({
      endpoint: endpoint as EndpointSchemaKey,
      endpointType: endpointType as EndpointSchemaKey,
      conversation: conversationForPayload,
      defaultParamsEndpoint,
    });

    const { modelDisplayLabel } = endpointsConfig?.[endpoint ?? ''] ?? {};
    const endpointOption = Object.assign(
      {
        endpoint,
        endpointType,
        overrideConvoId,
        overrideUserMessageId,
      },
      convo,
      chatProjectId ? { chatProjectId } : {},
    ) as TEndpointOption;
    if (endpoint !== EModelEndpoint.agents) {
      endpointOption.key = getExpiry();
      endpointOption.thread_id = thread_id;
      endpointOption.modelDisplayLabel = modelDisplayLabel;
    } else {
      endpointOption.key = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    }
    const responseSender = getSender({ model: conversation?.model, ...endpointOption });

    const currentMsg: TMessage = {
      text,
      sender: 'User',
      clientTimestamp: new Date().toLocaleString('sv').replace(' ', 'T'),
      isCreatedByUser: true,
      parentMessageId,
      conversationId,
      messageId: isContinued && messageId != null && messageId ? messageId : intermediateId,
      thread_id,
      error: false,
      /**
       * UI-only metadata. Survives reload because the backend persists the
       * field on the message schema, and `SkillPills` reads straight
       * off the message so there's no Recoil state to clean up. Runtime
       * skill resolution reads the top-level `manualSkills` payload field.
       */
      manualSkills:
        !startupConfig?.governancePilotEnabled && manualSkills.length > 0
          ? manualSkills
          : undefined,
      /**
       * Quoted excerpts the user referenced this turn. Persisted on the
       * message (backend echoes it back on `req.body.quotes`) so `MessageQuotes`
       * renders the references on the user bubble after reload. The backend
       * also merges these into the model-facing user text at request time.
       */
      quotes: quotes.length > 0 ? quotes : undefined,
    };

    const submissionFiles = overrideFiles ?? targetParentMessage?.files;
    const reuseFiles =
      (isRegenerate || (overrideFiles != null && overrideFiles.length)) &&
      submissionFiles &&
      submissionFiles.length > 0;

    if (setFiles && reuseFiles === true) {
      currentMsg.files = [...submissionFiles];
      setFiles(new Map());
      setFilesToDelete({});
    } else if (setFiles && files && files.size > 0) {
      currentMsg.files = Array.from(files.values()).map((file) => ({
        file_id: file.file_id,
        filepath: file.filepath,
        type: file.type ?? '', // Ensure type is not undefined
        height: file.height,
        width: file.width,
      }));
      setSubmittedFiles(new Map(files));
      setFiles(new Map());
      setFilesToDelete({});
    } else {
      setSubmittedFiles(null);
    }

    const responseMessageId =
      editedMessageId ??
      (isRegenerate
        ? getPreliminaryRegenerateResponseMessageId(
            targetResponseMessage?.messageId ?? targetResponseMessageId,
          )
        : null) ??
      null;
    const initialResponseId =
      responseMessageId ?? `${isRegenerate ? messageId : intermediateId}`.replace(/_+$/, '') + '_';

    const initialResponse: TMessage = {
      sender: responseSender,
      text: '',
      endpoint: endpoint ?? '',
      parentMessageId: isRegenerate ? messageId : intermediateId,
      messageId: initialResponseId,
      thread_id,
      conversationId,
      unfinished: false,
      isCreatedByUser: false,
      model: convo?.model,
      error: false,
      iconURL,
      /**
       * Seed the assistant placeholder with the turn's manually-invoked
       * skill names so `ContentParts` can render interim `SkillCall` cards
       * from the very first render — no round-trip through the `created`
       * SSE event required. Rides along with every subsequent spread
       * (`useStepHandler` response construction, `updateContent` result
       * spreads) and drops out naturally at `finalHandler` when the
       * server-backed `responseMessage` replacement takes over.
       */
      manualSkills:
        !startupConfig?.governancePilotEnabled && manualSkills.length > 0
          ? manualSkills
          : undefined,
    };

    if (isAssistantsEndpoint(endpoint)) {
      initialResponse.model = conversation?.assistant_id ?? '';
      initialResponse.text = '';
      initialResponse.content = [
        {
          type: ContentTypes.TEXT,
          [ContentTypes.TEXT]: {
            value: '',
          },
        },
      ];
    } else if (endpoint != null) {
      initialResponse.model = isAgentsEndpoint(endpoint)
        ? (conversation?.agent_id ?? '')
        : (conversation?.model ?? '');
      initialResponse.text = '';

      if (editedContent && latestMessage?.content) {
        initialResponse.content = cloneDeep(latestMessage.content);
        const { index, type, ...part } = editedContent;
        if (initialResponse.content && index >= 0 && index < initialResponse.content.length) {
          const contentPart = initialResponse.content[index];
          if (type === ContentTypes.THINK && contentPart.type === ContentTypes.THINK) {
            contentPart[ContentTypes.THINK] = part[ContentTypes.THINK];
          } else if (type === ContentTypes.TEXT && contentPart.type === ContentTypes.TEXT) {
            contentPart[ContentTypes.TEXT] = part[ContentTypes.TEXT];
          }
        }
      } else if (addedConvo && conversation) {
        // Pre-populate placeholders for smooth UI - these will be overridden/extended
        // as SSE events arrive with actual content, preserving the agent-based agentId
        initialResponse.content = createDualMessageContent(
          conversation,
          addedConvo,
          endpointsConfig,
          startupConfig?.modelSpecs?.list,
        );
      } else {
        initialResponse.content = [];
      }
      setIsSubmitting(true);
      setShowStopButton(true);
    }

    if (isContinued) {
      currentMessages = currentMessages.filter((msg) => msg.messageId !== responseMessageId);
    }

    const submissionMessages = isRegenerate
      ? getRegenerateSubmissionMessages({
          messages: currentMessages,
          targetResponseMessage,
          initialResponseId: initialResponse.messageId,
        })
      : currentMessages;
    const regenerateMessages = isRegenerate ? [...currentMessages] : undefined;

    const governedSelection = selectedMCP?.length ? { mcp: selectedMCP } : undefined;

    logger.log('message_state', initialResponse);
    const submission: TSubmission = {
      conversation: {
        ...conversation,
        ...(chatProjectId ? { chatProjectId } : {}),
        conversationId,
      },
      endpointOption,
      userMessage: {
        ...currentMsg,
        responseMessageId,
        overrideParentMessageId: isRegenerate ? messageId : null,
      },
      messages: submissionMessages,
      regenerateMessages,
      isEdited: isEditOrContinue,
      isContinued,
      isRegenerate,
      initialResponse,
      isTemporary,
      ephemeralAgent: startupConfig?.governancePilotEnabled ? governedSelection : ephemeralAgent,
      editedContent,
      addedConvo,
      manualSkills:
        !startupConfig?.governancePilotEnabled && manualSkills.length > 0
          ? manualSkills
          : undefined,
      dlpReviewId,
    };

    if (isRegenerate) {
      setMessages([...submissionMessages, initialResponse]);
      focusRegeneratedResponse(initialResponse.parentMessageId);
    } else {
      setMessages([...submissionMessages, currentMsg, initialResponse]);
    }

    setSubmission(submission);
    logger.dir('message_stream', submission, { depth: null });
  };

  /**
   * Drops the review, unless it belongs to `keepForConversation`. A review on its way already
   * sent its skills and files. Otherwise its submit drained the `$` queue, so its skills go back
   * to the front of that queue for the edited message. Its uploads with blocked findings are
   * deleted, and its other files go back to the composer with `restore`, or else its uploads are
   * deleted too.
   */
  const dropDlpReview = useRecoilCallback(
    ({ snapshot, set }) =>
      (restore: boolean, keepForConversation?: string) => {
        const review = snapshot.getLoadable(store.dlpReviewByIndex(index)).valueMaybe();
        const conversationKey = dlpConversationKey(review?.conversationId);
        if (!review || conversationKey === keepForConversation) {
          return;
        }
        set(store.dlpReviewByIndex(index), null);
        if (review.status === 'sending') {
          return;
        }

        const skills = review.manualSkills ?? [];
        if (skills.length > 0) {
          set(store.pendingManualSkillsByConvoId(conversationKey), (queued) => [
            ...skills,
            ...queued.filter((skill) => !skills.includes(skill)),
          ]);
        }

        const submitted = snapshot.getLoadable(store.submittedFilesByIndex(index)).valueMaybe();
        set(store.submittedFilesByIndex(index), null);
        const { restored, deleted } = settleDlpReviewFiles(review, submitted, restore);
        if (restored.size > 0) {
          set(store.filesByIndex(index), (current) => new Map([...restored, ...current]));
        }
        if (deleted.length === 0) {
          return;
        }
        if (!restore) {
          deleteFiles({ files: deleted });
          return;
        }
        /** Shown after the mutation's own success toast, which would otherwise replace it. */
        const explainRemoval = () =>
          showToast({ message: localize('com_ui_dlp_files_removed'), status: 'warning' });
        deleteFiles({ files: deleted }, { onSuccess: explainRemoval });
      },
    [index, deleteFiles, showToast, localize],
  );

  const cancelDlpIntervention = useCallback(() => dropDlpReview(true), [dropDlpReview]);

  /** Also runs when a review arrives, so one for another conversation is dropped at once, not at
   *  whatever re-run comes next (a toast changes `showToast`, and with it `dropDlpReview`). */
  const reviewConversationKey = dlpReview && dlpConversationKey(dlpReview.conversationId);
  useEffect(() => {
    dropDlpReview(false, dlpConversationKey(immutableConversation?.conversationId));
  }, [immutableConversation?.conversationId, reviewConversationKey, dropDlpReview]);

  /**
   * Sends the reviewed text (masked where the review masks it) as approved by the user, and
   * returns whether it did. A review without approved text stays open so it can be cancelled.
   * The review is kept, hidden, until the approved turn starts, so a failed send can reopen it.
   */
  const confirmDlpIntervention = (): boolean => {
    if (!pendingDlpReview || pendingDlpReview.result.decision === 'BLOCK') {
      return false;
    }
    const { result } = pendingDlpReview;
    const approvedText = getApprovedDlpText(result);
    if (approvedText == null) {
      showToast({ message: localize('com_ui_dlp_approval_unavailable'), status: 'error' });
      return false;
    }
    setDlpReview({ ...pendingDlpReview, status: 'sending' });
    /** The reviewed submit already drained the `$` queue, so its skills come from the review.
     *  An explicit list also keeps skills queued since then for the next message. */
    const sent = ask(
      { text: approvedText },
      {
        dlpReviewId: result.reviewId,
        overrideManualSkills: pendingDlpReview.manualSkills ?? [],
        overrideFiles: pendingDlpReview.files,
        addedConvo: pendingDlpReview.addedConvo,
      },
    );
    if (sent === false) {
      setDlpReview(pendingDlpReview);
      return false;
    }
    return true;
  };

  const regenerate = (
    message: Partial<Pick<TMessage, 'messageId' | 'parentMessageId' | 'isCreatedByUser'>>,
    options?: { addedConvo?: TConversation | null },
  ) => {
    const messages = getMessages();
    const parentMessageId =
      message.isCreatedByUser === true ? message.messageId : message.parentMessageId;
    const targetResponseMessageId =
      message.isCreatedByUser === true ? undefined : message.messageId;
    const parentMessage = messages?.find((element) => element.messageId == parentMessageId);

    if (parentMessage && parentMessage.isCreatedByUser) {
      ask(
        { ...parentMessage },
        {
          isRegenerate: true,
          addedConvo: options?.addedConvo ?? undefined,
          targetResponseMessageId,
          /** Carry the original user message's manual skill picks forward
           *  so the regenerated response is primed with the same skills.
           *  The compose-time atom was drained on the first submit; without
           *  this the model sees an unprimed turn even though the pills
           *  still show on the user bubble. */
          overrideManualSkills: parentMessage.manualSkills,
          /** Carry the original user message's quoted excerpts forward so the
           *  regenerated response is sent the same referenced context. */
          overrideQuotes: parentMessage.quotes,
        },
      );
    } else {
      console.error(
        'Failed to regenerate the message: parentMessage not found or not created by user.',
      );
    }
  };

  return {
    ask,
    regenerate,
    pendingDlpReview,
    cancelDlpIntervention,
    confirmDlpIntervention,
  };
}
