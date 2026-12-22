import { RecoilRoot, useRecoilValue } from 'recoil';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  Constants,
  ContentTypes,
  QueryKeys,
  ToolCallTypes,
  dataService,
} from 'librechat-data-provider';

import type { TMessage, TConversation, TSubmission } from 'librechat-data-provider';
import type { MutableSnapshot } from 'recoil';
import type { ReactNode } from 'react';

import useResumeOnLoad from '../useResumeOnLoad';
import store from '~/store';

const mockUseStreamStatus = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getFinalizedMCPResponse: jest.fn(),
      getMessagesByConvoId: jest.fn(),
    },
  };
});

jest.mock('~/data-provider', () => ({
  useStreamStatus: (conversationId: string | undefined, enabled: boolean) =>
    mockUseStreamStatus(conversationId, enabled),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string) => key,
}));

const CONVERSATION_ID = 'conv-current';
const STALE_CONVERSATION_ID = 'conv-stale';
const USER_MESSAGE_ID = 'user-message-1';
const RESPONSE_MESSAGE_ID = 'user-message-1_';

function buildConversation(conversationId = CONVERSATION_ID): TConversation {
  return {
    conversationId,
    endpoint: 'agents',
  } as TConversation;
}

function buildUserMessage(
  conversationId: string | null = CONVERSATION_ID,
  messageId = USER_MESSAGE_ID,
): TMessage {
  return {
    text: 'Hello',
    sender: 'User',
    messageId,
    conversationId,
    isCreatedByUser: true,
    parentMessageId: Constants.NO_PARENT,
  } as TMessage;
}

function buildAssistantMessage(conversationId: string | null = CONVERSATION_ID): TMessage {
  return {
    text: '',
    sender: 'Assistant',
    messageId: RESPONSE_MESSAGE_ID,
    conversationId,
    isCreatedByUser: false,
    parentMessageId: USER_MESSAGE_ID,
  };
}

function buildSubmission(conversationId: string | null | undefined): TSubmission {
  return {
    messages: [],
    isTemporary: false,
    endpointOption: { endpoint: 'agents' },
    conversation: { conversationId },
    userMessage: buildUserMessage(null),
    initialResponse: buildAssistantMessage(conversationId ?? null),
  } as unknown as TSubmission;
}

function renderUseResumeOnLoad({
  messages = [],
  getMessages: getMessagesOverride,
  submission = null,
  conversationId = CONVERSATION_ID,
  messagesLoaded = true,
  boundConversationId,
  onSubmission,
  siblingIndexParentId,
  onSiblingIndex,
}: {
  messages?: TMessage[];
  getMessages?: () => TMessage[] | undefined;
  submission?: TSubmission | null;
  conversationId?: string;
  messagesLoaded?: boolean;
  boundConversationId?: string;
  onSubmission?: (submission: TSubmission | null) => void;
  siblingIndexParentId?: string;
  onSiblingIndex?: (siblingIndex: number) => void;
}) {
  const queryClient = new QueryClient();
  queryClient.setQueryData([QueryKeys.messages, conversationId], messages);
  const getMessages = jest.fn(getMessagesOverride ?? (() => messages));
  const initializeState = (snapshot: MutableSnapshot) => {
    snapshot.set(store.conversationByIndex(0), buildConversation(conversationId));
    snapshot.set(store.submissionByIndex(0), submission);
  };

  const SubmissionProbe = () => {
    const currentSubmission = useRecoilValue(store.submissionByIndex(0));
    onSubmission?.(currentSubmission);
    return null;
  };
  const SiblingIndexProbe = () => {
    const siblingIndex = useRecoilValue(store.messagesSiblingIdxFamily(siblingIndexParentId));
    if (siblingIndexParentId) {
      onSiblingIndex?.(siblingIndex);
    }
    return null;
  };

  const wrapper = ({ children }: { children: ReactNode }) => (
    <RecoilRoot initializeState={initializeState}>
      <QueryClientProvider client={queryClient}>
        <SubmissionProbe />
        <SiblingIndexProbe />
        {children}
      </QueryClientProvider>
    </RecoilRoot>
  );

  return {
    getMessages,
    queryClient,
    ...renderHook(
      () => useResumeOnLoad(conversationId, getMessages, 0, messagesLoaded, boundConversationId),
      {
        wrapper,
      },
    ),
  };
}

describe('useResumeOnLoad', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.mocked(dataService.getFinalizedMCPResponse).mockReset();
    jest.mocked(dataService.getMessagesByConvoId).mockReset().mockResolvedValue([]);
    mockUseStreamStatus.mockReset();
    mockUseStreamStatus.mockReturnValue({
      data: undefined,
      isSuccess: false,
      isFetching: false,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['PENDING', undefined, 'REJECTED'],
    ['APPROVED', undefined, 'CANCELLED'],
    ['DISPATCHED', undefined, 'OUTCOME_UNKNOWN'],
    ['SUCCEEDED', 'PENDING', 'SUCCEEDED'],
  ] as const)(
    'replaces an inactive saved %s projection with the exact finalized reply',
    async (status, resultApprovalStatus, outcome) => {
      const userMessage = buildUserMessage();
      const operation = { operationId: 'operation', arguments: '{}', status, resultApprovalStatus };
      const toolCall = { name: 'tool', id: 'operation', args: '{}' };
      const partial = {
        ...buildSubmission(CONVERSATION_ID).initialResponse,
        content: [{ type: 'tool_call', tool_call: { ...toolCall, governedMCP: operation } }],
        unfinished: true,
      } as TMessage;
      const terminal = {
        ...partial,
        content: [
          {
            type: 'tool_call',
            tool_call: {
              ...toolCall,
              governedMCP: {
                ...operation,
                status: outcome,
                resultApprovalStatus: resultApprovalStatus && 'CANCELLED',
              },
            },
          },
        ],
      } as TMessage;
      const history = jest
        .mocked(dataService.getFinalizedMCPResponse)
        .mockResolvedValue([
          { ...terminal, parentMessageId: 'other-prompt' },
          { ...terminal, messageId: 'other-reply' },
          { ...terminal, conversationId: STALE_CONVERSATION_ID },
          terminal,
        ]);
      mockUseStreamStatus.mockReturnValue({
        isSuccess: true,
        isFetching: false,
        data: { active: false },
      });

      const key = [QueryKeys.messages, CONVERSATION_ID];
      const { queryClient } = renderUseResumeOnLoad({ messages: [userMessage, partial] });

      await waitFor(() =>
        expect(queryClient.getQueryData(key)).toEqual([
          userMessage,
          { ...terminal, finalizedMCP: true },
        ]),
      );
      expect(history).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledWith(
        CONVERSATION_ID,
        RESPONSE_MESSAGE_ID,
        expect.any(AbortSignal),
      );
    },
  );

  const endedStatus = {
    active: false,
    status: 'aborted',
    resumeState: {
      governedMCP: true,
      conversationId: CONVERSATION_ID,
      responseMessageId: RESPONSE_MESSAGE_ID,
      userMessage: { messageId: USER_MESSAGE_ID },
    },
  };

  it.each([
    ['settled', endedStatus],
    ['text only', endedStatus],
    ['missing', endedStatus],
    ['settled', { active: false }],
    ['text only', { active: false }],
    ['missing', { active: false }],
    ['missing', { active: true, streamId: CONVERSATION_ID }],
    [
      'missing',
      {
        active: true,
        streamId: CONVERSATION_ID,
        resumeState: { ...endedStatus.resumeState, responseMessageId: 'replacement' },
      },
    ],
  ] as const)('refreshes a %s saved reply using its originating identity', async (shape, data) => {
    const prompt = {
      ...buildUserMessage(),
      ...(!('status' in data) && { governedMCPResponseIds: [RESPONSE_MESSAGE_ID] }),
    };
    const reply = buildAssistantMessage();
    const settledContent = [
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          type: ToolCallTypes.TOOL_CALL,
          id: 'earlier',
          name: 'tool',
          output: 'checked result',
          governedMCP: { operationId: 'earlier', arguments: '{}', status: 'SUCCEEDED' },
        },
      },
    ] satisfies TMessage['content'];
    const partialContent: TMessage['content'] =
      shape === 'settled' ? settledContent : [{ type: ContentTypes.TEXT, text: 'Working' }];
    const partial =
      shape === 'missing' ? [] : [{ ...reply, unfinished: true, content: partialContent }];
    const sibling = { ...reply, messageId: 'sibling', text: 'Other reply' };
    const finalized: TMessage = {
      ...reply,
      unfinished: true,
      content: [
        ...settledContent,
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            type: ToolCallTypes.TOOL_CALL,
            id: 'later',
            name: 'tool',
            governedMCP: {
              operationId: 'later',
              arguments: '{}',
              status: 'OUTCOME_UNKNOWN' as const,
            },
          },
        },
      ],
    };
    const history = jest
      .mocked(dataService.getFinalizedMCPResponse)
      .mockResolvedValue([{ ...finalized, parentMessageId: 'unrelated' }, sibling, finalized]);
    mockUseStreamStatus.mockReturnValue({ data, isSuccess: true, isFetching: false });
    const { queryClient } = renderUseResumeOnLoad({ messages: [prompt, sibling, ...partial] });

    await waitFor(() =>
      expect(queryClient.getQueryData([QueryKeys.messages, CONVERSATION_ID])).toEqual([
        prompt,
        sibling,
        { ...finalized, finalizedMCP: true },
      ]),
    );
    expect(history).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledWith(
      CONVERSATION_ID,
      RESPONSE_MESSAGE_ID,
      expect.any(AbortSignal),
    );
  });

  it('does not reconcile the unfinished reply of the still-active generation', () => {
    const prompt = { ...buildUserMessage(), governedMCPResponseIds: [RESPONSE_MESSAGE_ID] };
    mockUseStreamStatus.mockReturnValue({
      data: { ...endedStatus, active: true, streamId: CONVERSATION_ID },
      isSuccess: true,
      isFetching: false,
    });
    renderUseResumeOnLoad({ messages: [prompt] });
    expect(dataService.getFinalizedMCPResponse).not.toHaveBeenCalled();
  });

  it('keeps known content and warns when the exact terminal reply remains unavailable', async () => {
    jest.useFakeTimers();
    try {
      const prompt = buildUserMessage();
      const partial = {
        ...buildAssistantMessage(),
        text: 'Already saved text',
        unfinished: true,
      };
      const history = jest.mocked(dataService.getFinalizedMCPResponse).mockResolvedValue([]);
      jest.mocked(dataService.getMessagesByConvoId).mockResolvedValue([prompt, partial]);
      mockUseStreamStatus.mockReturnValue({
        data: endedStatus,
        isSuccess: true,
        isFetching: false,
      });
      const { queryClient } = renderUseResumeOnLoad({ messages: [prompt, partial] });
      for (const delay of [0, 150, 350, 700, 1400, 2800]) {
        await act(() => jest.advanceTimersByTimeAsync(delay));
      }
      expect(history).toHaveBeenCalledTimes(6);
      expect(queryClient.getQueryData([QueryKeys.messages, CONVERSATION_ID])).toEqual([
        prompt,
        {
          ...partial,
          content: [
            { type: 'text', text: partial.text },
            { type: 'text', text: 'com_ui_mcp_tool_retry_warning' },
          ],
        },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['already absent', 'stale marker', 'stale partial'])(
    'keeps a retired reply out of a retained job reload with %s',
    async (shape) => {
      const prompt = buildUserMessage();
      const siblingId = 'other-reply';
      const savedPrompt = { ...prompt, governedMCPResponseIds: [siblingId] };
      const stalePrompt = {
        ...prompt,
        governedMCPResponseIds: [siblingId, RESPONSE_MESSAGE_ID],
      };
      const sibling: TMessage = {
        ...buildAssistantMessage(),
        messageId: siblingId,
        finalizedMCP: true,
      };
      const partial = { ...buildAssistantMessage(), text: 'Older partial', unfinished: true };
      const loaded: TMessage[] = [shape === 'already absent' ? savedPrompt : stalePrompt, sibling];
      if (shape === 'stale partial') loaded.push(partial);
      jest.mocked(dataService.getFinalizedMCPResponse).mockResolvedValue([]);
      const history = jest
        .mocked(dataService.getMessagesByConvoId)
        .mockResolvedValue([
          savedPrompt,
          sibling,
          { ...partial, conversationId: STALE_CONVERSATION_ID },
          { ...stalePrompt, conversationId: STALE_CONVERSATION_ID },
        ]);
      mockUseStreamStatus.mockReturnValue({
        data: endedStatus,
        isSuccess: true,
        isFetching: false,
      });

      jest.useFakeTimers();
      try {
        const { queryClient } = renderUseResumeOnLoad({ messages: loaded });
        for (const delay of [0, 150, 350, 700, 1400, 2800]) {
          await act(() => jest.advanceTimersByTimeAsync(delay));
        }
        expect(history).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryData([QueryKeys.messages, CONVERSATION_ID])).toEqual(
          loaded.slice(0, 2),
        );
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(['marker', 'finalized reply', 'finished legacy reply', 'failed refresh'])(
    'handles missing terminal history with a %s',
    async (shape) => {
      const prompt = buildUserMessage();
      const marked = { ...prompt, governedMCPResponseIds: [RESPONSE_MESSAGE_ID] };
      const terminal: TMessage = {
        ...buildAssistantMessage(),
        text: 'Checked reply',
        finalizedMCP: shape === 'finished legacy reply' ? undefined : true,
        unfinished: shape === 'finalized reply',
      };
      jest.mocked(dataService.getFinalizedMCPResponse).mockResolvedValue([]);
      const history = jest.mocked(dataService.getMessagesByConvoId);
      if (shape === 'failed refresh') history.mockRejectedValue(new Error('History unavailable'));
      else history.mockResolvedValue(shape === 'marker' ? [marked] : [prompt, terminal]);
      mockUseStreamStatus.mockReturnValue({
        data: endedStatus,
        isSuccess: true,
        isFetching: false,
      });

      jest.useFakeTimers();
      try {
        const { queryClient } = renderUseResumeOnLoad({ messages: [prompt] });
        for (const delay of [0, 150, 350, 700, 1400, 2800]) {
          await act(() => jest.advanceTimersByTimeAsync(delay));
        }
        const messages = queryClient.getQueryData<TMessage[]>([
          QueryKeys.messages,
          CONVERSATION_ID,
        ]);
        if (shape === 'marker') {
          expect(messages?.[1]).toMatchObject({
            messageId: RESPONSE_MESSAGE_ID,
            content: [{ type: 'text', text: 'com_ui_mcp_tool_retry_warning' }],
          });
        } else {
          expect(messages).toEqual(shape === 'failed refresh' ? [prompt] : [prompt, terminal]);
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('keeps an already-finalized interrupted reply even though it is unfinished', () => {
    const prompt = { ...buildUserMessage(), governedMCPResponseIds: [RESPONSE_MESSAGE_ID] };
    const reply = {
      ...buildAssistantMessage(),
      unfinished: true,
      finalizedMCP: true as const,
    };
    mockUseStreamStatus.mockReturnValue({ data: endedStatus, isSuccess: true, isFetching: false });
    renderUseResumeOnLoad({ messages: [prompt, reply] });
    expect(dataService.getFinalizedMCPResponse).not.toHaveBeenCalled();
  });

  it('does not synthesize a warning for a retained error before any checked operation', async () => {
    const prompt = { ...buildUserMessage(), governedMCPResponseIds: [RESPONSE_MESSAGE_ID] };
    const history = jest.mocked(dataService.getFinalizedMCPResponse).mockResolvedValue([]);
    mockUseStreamStatus.mockReturnValue({
      data: { ...endedStatus, status: 'error' },
      isSuccess: true,
      isFetching: false,
    });
    const { queryClient } = renderUseResumeOnLoad({ messages: [prompt] });
    await act(async () => undefined);
    expect(history).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData([QueryKeys.messages, CONVERSATION_ID])).toEqual([prompt]);
  });

  it.each(['prompt', 'marker'])(
    'ignores a delayed reply after removing its %s',
    async (removed) => {
      const prompt = { ...buildUserMessage(), governedMCPResponseIds: [RESPONSE_MESSAGE_ID] };
      const remaining = removed === 'prompt' ? [] : [buildUserMessage()];
      let releaseHistory: (messages: TMessage[]) => void = () => undefined;
      const history = jest.mocked(dataService.getFinalizedMCPResponse).mockReturnValue(
        new Promise((resolve) => {
          releaseHistory = resolve;
        }),
      );
      mockUseStreamStatus.mockReturnValue({
        data: endedStatus,
        isSuccess: true,
        isFetching: false,
      });
      const key = [QueryKeys.messages, CONVERSATION_ID];
      const { queryClient } = renderUseResumeOnLoad({ messages: [prompt] });
      expect(history).toHaveBeenCalledTimes(1);
      await act(async () => {
        queryClient.setQueryData(key, remaining);
        releaseHistory([buildAssistantMessage()]);
      });
      expect(queryClient.getQueryData(key)).toEqual(remaining);
    },
  );

  it('does not check for resume when a null-conversation submission matches a loaded user message', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(null),
      messages: [buildUserMessage(CONVERSATION_ID)],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, false);
  });

  it.each([
    [CONVERSATION_ID, false],
    [STALE_CONVERSATION_ID, true],
  ])(
    'uses the bound reply when deciding whether to resume into %s',
    (boundConversationId, enabled) => {
      renderUseResumeOnLoad({
        submission: buildSubmission(null),
        messages: [buildUserMessage(CONVERSATION_ID, 'server-assigned-prompt')],
        boundConversationId,
      });

      expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, enabled);
    },
  );

  it('checks for resume when the active submission belongs to a different conversation', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(STALE_CONVERSATION_ID),
      messages: [buildUserMessage(CONVERSATION_ID)],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
  });

  it('checks for resume when a null-conversation submission cannot be matched to loaded messages', () => {
    renderUseResumeOnLoad({
      submission: buildSubmission(null),
      messages: [buildUserMessage(CONVERSATION_ID, 'different-user-message')],
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
  });

  it('stops checking for resume after loaded messages prove a null-conversation submission belongs to the route', () => {
    const submission = buildSubmission(null);
    let messages: TMessage[] = [];
    const { rerender } = renderUseResumeOnLoad({
      submission,
      getMessages: () => messages,
    });

    expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, true);

    messages = [buildUserMessage(CONVERSATION_ID)];
    rerender();

    expect(mockUseStreamStatus).toHaveBeenLastCalledWith(CONVERSATION_ID, false);
  });

  it('does not replace a null-conversation submission when stream status matches its resume state', async () => {
    const submission = buildSubmission(null);
    const observedSubmissions: Array<TSubmission | null> = [];
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: 'stream-1',
        resumeState: {
          aggregatedContent: [],
          responseMessageId: RESPONSE_MESSAGE_ID,
          userMessage: { messageId: USER_MESSAGE_ID },
        },
      },
    });

    renderUseResumeOnLoad({
      submission,
      messages: [],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockUseStreamStatus).toHaveBeenCalledWith(CONVERSATION_ID, true);
    expect(observedSubmissions[observedSubmissions.length - 1]).toBe(submission);
  });

  it('restores model spec icon metadata on the resumed assistant placeholder', async () => {
    const observedSubmissions: Array<TSubmission | null> = [];
    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [{ type: 'text', text: 'Streaming...' }],
          responseMessageId: RESPONSE_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          sender: 'Spec Agent',
          iconURL: 'https://example.com/spec-icon.png',
          model: 'gpt-4.1',
          userMessage: {
            messageId: USER_MESSAGE_ID,
            parentMessageId: Constants.NO_PARENT,
            conversationId: CONVERSATION_ID,
            text: 'Hello',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [
        buildUserMessage(CONVERSATION_ID),
        {
          messageId: RESPONSE_MESSAGE_ID,
          parentMessageId: USER_MESSAGE_ID,
          conversationId: CONVERSATION_ID,
          text: '',
          isCreatedByUser: false,
          iconURL: '',
          model: '',
        } as TMessage,
      ],
      onSubmission: (currentSubmission) => observedSubmissions.push(currentSubmission),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSubmissions[observedSubmissions.length - 1]?.initialResponse).toEqual(
      expect.objectContaining({
        messageId: RESPONSE_MESSAGE_ID,
        sender: 'Spec Agent',
        iconURL: 'https://example.com/spec-icon.png',
        model: 'gpt-4.1',
      }),
    );
  });

  it('restores the branch that owns a pending OAuth resume user message', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const branchOneResponse = {
      messageId: 'branch-one-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one response',
      isCreatedByUser: false,
    } as TMessage;
    const branchOneFollowUp = buildUserMessage(CONVERSATION_ID, 'branch-one-follow-up');
    branchOneFollowUp.parentMessageId = branchOneResponse.messageId;
    const branchOneTail = {
      messageId: 'branch-one-tail',
      parentMessageId: branchOneFollowUp.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch one tail',
      isCreatedByUser: false,
    } as TMessage;
    const branchTwoResponse = {
      messageId: 'branch-two-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Branch two response',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: 'pending-user_',
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: 'pending-user',
            parentMessageId: branchOneTail.messageId,
            conversationId: CONVERSATION_ID,
            text: 'Use OAuth tool on branch one',
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, branchOneResponse, branchOneFollowUp, branchOneTail, branchTwoResponse],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(1);
  });

  it('restores the assistant sibling selected by a pending regenerate response', async () => {
    const rootUser = buildUserMessage(CONVERSATION_ID, 'root-user');
    const olderResponse = {
      messageId: 'older-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Older response',
      isCreatedByUser: false,
    } as TMessage;
    const newerResponse = {
      messageId: 'newer-response',
      parentMessageId: rootUser.messageId,
      conversationId: CONVERSATION_ID,
      text: 'Newer response',
      isCreatedByUser: false,
    } as TMessage;
    const observedSiblingIndexes: number[] = [];

    mockUseStreamStatus.mockReturnValue({
      isSuccess: true,
      isFetching: false,
      data: {
        active: true,
        status: 'running',
        streamId: CONVERSATION_ID,
        resumeState: {
          runSteps: [],
          aggregatedContent: [],
          replayEvents: [],
          responseMessageId: `${olderResponse.messageId}_`,
          conversationId: CONVERSATION_ID,
          userMessage: {
            messageId: rootUser.messageId,
            parentMessageId: rootUser.parentMessageId,
            conversationId: CONVERSATION_ID,
            text: rootUser.text,
          },
        },
      },
    });

    renderUseResumeOnLoad({
      messages: [rootUser, olderResponse, newerResponse],
      siblingIndexParentId: rootUser.messageId,
      onSiblingIndex: (siblingIndex) => observedSiblingIndexes.push(siblingIndex),
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(observedSiblingIndexes[observedSiblingIndexes.length - 1]).toBe(1);
  });
});
