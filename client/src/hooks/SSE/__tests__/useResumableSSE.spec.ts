import { renderHook, act, waitFor } from '@testing-library/react';
import {
  Constants,
  ContentTypes,
  GOVERNANCE_ENDPOINT,
  LocalStorageKeys,
  MCP_APPROVAL_HEADER,
  QueryKeys,
  StepEvents,
  dataService,
  request,
} from 'librechat-data-provider';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { TPendingDlpReview } from '~/common';
import type { AbortStreamCompletion } from '~/data-provider';

type SSEEventListener = (e: Partial<MessageEvent> & { responseCode?: number }) => void;

interface MockSSEInstance {
  addEventListener: jest.Mock;
  stream: jest.Mock;
  close: jest.Mock;
  headers: Record<string, string>;
  _listeners: Record<string, SSEEventListener>;
  _emit: (event: string, data?: Partial<MessageEvent> & { responseCode?: number }) => void;
}

const mockSSEInstances: MockSSEInstance[] = [];

jest.mock('sse.js', () => ({
  SSE: jest.fn((_url: string, options: { headers: Record<string, string> }) => {
    const listeners: Record<string, SSEEventListener> = {};
    const instance: MockSSEInstance = {
      addEventListener: jest.fn((event: string, cb: SSEEventListener) => {
        listeners[event] = cb;
      }),
      stream: jest.fn(),
      close: jest.fn(),
      headers: options.headers,
      _listeners: listeners,
      _emit: (event, data = {}) => listeners[event]?.(data as MessageEvent),
    };
    mockSSEInstances.push(instance);
    return instance;
  }),
}));

const mockSetQueryData = jest.fn();
const mockGetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
const mockRemoveQueries = jest.fn();
const mockFindAll = jest.fn((): Array<{ queryKey: unknown[] }> => []);
const mockQueryClient = {
  setQueryData: mockSetQueryData,
  getQueryData: mockGetQueryData,
  invalidateQueries: mockInvalidateQueries,
  removeQueries: mockRemoveQueries,
  getQueryCache: () => ({
    findAll: mockFindAll,
  }),
};

const mockActiveRunAtom = { key: 'activeRun' };
const mockAbortScrollAtom = { key: 'abortScroll' };
const mockSubmissionAtom = { key: 'submission' };
const mockShowStopButtonAtom = { key: 'showStopButton' };
const mockDlpReviewAtom = { key: 'dlpReview' };
const mockSubmittedFilesAtom = { key: 'submittedFiles' };
const mockSetActiveRun = jest.fn();
const mockSetAbortScroll = jest.fn();
const mockSetSubmission = jest.fn();
const mockSetShowStopButton = jest.fn();
const mockSetDlpReview = jest.fn();
const mockSetSubmittedFiles = jest.fn();
const mockApplyAgentTemplate = jest.fn();
const mockUseSetRecoilStateMock = jest.fn((atom: unknown) => {
  if (atom === mockActiveRunAtom) {
    return mockSetActiveRun;
  }
  if (atom === mockAbortScrollAtom) {
    return mockSetAbortScroll;
  }
  if (atom === mockSubmissionAtom) {
    return mockSetSubmission;
  }
  if (atom === mockShowStopButtonAtom) {
    return mockSetShowStopButton;
  }
  if (atom === mockDlpReviewAtom) {
    return mockSetDlpReview;
  }
  if (atom === mockSubmittedFilesAtom) {
    return mockSetSubmittedFiles;
  }
  return jest.fn();
});
function mockUseSetRecoilState(atom: unknown) {
  return mockUseSetRecoilStateMock(atom);
}

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQueryClient: () => mockQueryClient,
}));

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useSetRecoilState: mockUseSetRecoilState,
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    activeRunFamily: jest.fn(() => mockActiveRunAtom),
    abortScrollFamily: jest.fn(() => mockAbortScrollAtom),
    submissionByIndex: jest.fn(() => mockSubmissionAtom),
    showStopButtonByIndex: jest.fn(() => mockShowStopButtonAtom),
    dlpReviewByIndex: jest.fn(() => mockDlpReviewAtom),
    submittedFilesByIndex: jest.fn(() => mockSubmittedFilesAtom),
  },
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ token: 'test-token', isAuthenticated: true }),
}));

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => String,
}));

jest.mock('~/data-provider', () => ({
  startupConfigKey: () => ['startupConfig'],
  useGetStartupConfig: () => ({
    data: {
      balance: { enabled: false },
      governancePilotEnabled: true,
      governanceMCPExecutionEnabled: true,
    },
  }),
  useGetUserBalance: () => ({ refetch: jest.fn() }),
  queueTitleGeneration: jest.fn(),
  streamStatusQueryKey: (conversationId: string) => ['streamStatus', conversationId],
}));

jest.mock('~/hooks/Agents/useApplyModelSpecAgents', () => ({
  useApplyAgentTemplate: () => mockApplyAgentTemplate,
}));

const mockErrorHandler = jest.fn();
const mockFinalHandler = jest.fn();
const mockCreatedHandler = jest.fn();
const mockAttachmentHandler = jest.fn();
const mockStepHandler = jest.fn();
const mockTitleHandler = jest.fn();
const mockSetIsSubmitting = jest.fn();
const mockClearStepMaps = jest.fn();

jest.mock('~/hooks/SSE/useEventHandlers', () => {
  const actual = jest.requireActual('~/hooks/SSE/useEventHandlers');
  return {
    __esModule: true,
    ...actual,
    default: jest.fn(() => ({
      errorHandler: mockErrorHandler,
      finalHandler: mockFinalHandler,
      createdHandler: mockCreatedHandler,
      attachmentHandler: mockAttachmentHandler,
      stepHandler: mockStepHandler,
      titleHandler: mockTitleHandler,
      contentHandler: jest.fn(),
      resetContentHandler: jest.fn(),
      syncStepMessage: jest.fn(),
      clearStepMaps: mockClearStepMaps,
      messageHandler: jest.fn(),
      setIsSubmitting: mockSetIsSubmitting,
      setShowStopButton: jest.fn(),
    })),
  };
});

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    createPayload: jest.fn((submission: TSubmission) => ({
      payload: {
        model: 'gpt-4o',
        ...submission.endpointOption,
        ephemeralAgent: submission.ephemeralAgent,
      },
      server: '/api/agents/chat',
    })),
    removeNullishValues: jest.fn((v: unknown) => v),
    apiBaseUrl: jest.fn(() => ''),
    dataService: { ...actual.dataService, getFinalizedMCPResponse: jest.fn() },
    request: {
      post: jest.fn().mockResolvedValue({ streamId: 'stream-123' }),
      refreshToken: jest.fn(),
      dispatchTokenUpdatedEvent: jest.fn(),
    },
  };
});

import useResumableSSE from '~/hooks/SSE/useResumableSSE';
import useSSE from '~/hooks/SSE/useSSE';

const CONV_ID = 'conv-abc-123';

type PartialSubmission = {
  conversation: { conversationId?: string; endpoint?: string };
  ephemeralAgent: TSubmission['ephemeralAgent'];
  editedContent: TSubmission['editedContent'];
  userMessage: Record<string, unknown>;
  messages: TMessage[];
  isTemporary: boolean;
  initialResponse: Record<string, unknown>;
  endpointOption: { endpoint: string; agent_id?: string };
};

const buildSubmission = (overrides: Partial<PartialSubmission> = {}): TSubmission => {
  const conversationId = overrides.conversation?.conversationId ?? CONV_ID;
  return {
    conversation: { conversationId },
    userMessage: {
      messageId: 'msg-1',
      conversationId,
      text: 'Hello',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    },
    messages: [],
    isTemporary: false,
    initialResponse: {
      messageId: 'resp-1',
      conversationId,
      text: '',
      isCreatedByUser: false,
      sender: 'Assistant',
    },
    endpointOption: { endpoint: 'agents' },
    ...overrides,
  } as unknown as TSubmission;
};

const buildChatHelpers = () => ({
  setMessages: jest.fn(),
  getMessages: jest.fn<TMessage[], []>(() => []),
  setConversation: jest.fn(),
  setIsSubmitting: mockSetIsSubmitting,
  newConversation: jest.fn(),
});

const getLastSSE = (): MockSSEInstance => {
  const sse = mockSSEInstances[mockSSEInstances.length - 1];
  expect(sse).toBeDefined();
  return sse;
};

const serverNotReadyError = (retryAfter = '0') => ({
  response: {
    status: 503,
    data: { code: 'SERVER_NOT_READY' },
    headers: { 'retry-after': retryAfter },
  },
});

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

const advanceRetryTimer = async (ms: number) => {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
  });
  await flushMicrotasks();
};

describe('useSSE authentication retry', () => {
  it.each([
    { endpoint: GOVERNANCE_ENDPOINT, mcp: ['records'], capability: 'v1' },
    { endpoint: GOVERNANCE_ENDPOINT, mcp: [], capability: undefined },
    { endpoint: 'agents', agent_id: 'agent_saved', mcp: [], capability: 'v1' },
    { endpoint: 'assistants', mcp: ['records'], capability: undefined },
  ])(
    'preserves the approval capability for $endpoint with MCP selection $mcp',
    async ({ endpoint, mcp, capability, agent_id }) => {
      jest.mocked(request.refreshToken).mockResolvedValueOnce({
        token: 'refreshed-token',
        user: {
          id: 'user-1',
          username: 'tester',
          name: 'Tester',
          email: 'tester@example.test',
          avatar: '',
          role: 'USER',
          provider: 'openid',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
      const submission = buildSubmission({
        endpointOption: { endpoint, agent_id },
        ephemeralAgent: { mcp },
      });
      const chatHelpers = buildChatHelpers();
      renderHook(() => useSSE(submission, chatHelpers));
      const sse = getLastSSE();
      expect(sse.headers[MCP_APPROVAL_HEADER]).toBe(capability);

      await act(async () => sse._emit('error', { responseCode: 401 }));

      expect(sse.headers[MCP_APPROVAL_HEADER]).toBe(capability);
      expect(sse.headers.Authorization).toBe('Bearer refreshed-token');
      expect(sse.stream).toHaveBeenCalledTimes(2);
    },
  );
});

describe('useResumableSSE - 404 error path', () => {
  beforeEach(() => {
    mockSSEInstances.length = 0;
    localStorage.clear();
    mockErrorHandler.mockClear();
    mockFinalHandler.mockClear();
    mockCreatedHandler.mockClear();
    mockStepHandler.mockClear();
    mockTitleHandler.mockClear();
    mockClearStepMaps.mockClear();
    mockSetIsSubmitting.mockClear();
    mockSetQueryData.mockClear();
    mockGetQueryData.mockClear();
    mockInvalidateQueries.mockClear();
    mockRemoveQueries.mockClear();
    mockFindAll.mockClear();
    mockUseSetRecoilStateMock.mockClear();
    mockSetActiveRun.mockClear();
    mockSetAbortScroll.mockClear();
    mockSetSubmission.mockClear();
    mockSetShowStopButton.mockClear();
    mockApplyAgentTemplate.mockClear();
    (request.post as jest.Mock).mockReset();
    (request.post as jest.Mock).mockResolvedValue({ streamId: 'stream-123' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const seedDraft = (conversationId: string) => {
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}${conversationId}`, 'draft text');
    localStorage.setItem(`${LocalStorageKeys.FILES_DRAFT}${conversationId}`, '[]');
  };

  it.each(
    ['Stop without a final response', 'stream 404', 'stream error'].flatMap((termination) =>
      [false, true].map((resumed) => ({ termination, resumed })),
    ),
  )(
    'reconciles only the originating finalized reply after $termination (resumed: $resumed)',
    async ({ termination, resumed }) => {
      jest.useFakeTimers();
      const replyId = 'reserved-reply';
      const response = {
        ...buildSubmission().initialResponse,
        messageId: replyId,
        parentMessageId: 'prompt',
        conversationId: CONV_ID,
        text: 'Checked result',
        isCreatedByUser: false,
      } as TMessage;
      const history = jest
        .mocked(dataService.getFinalizedMCPResponse)
        .mockResolvedValueOnce([
          { ...response, messageId: 'different-generation' },
          { ...response, conversationId: 'different-conversation' },
        ])
        .mockResolvedValueOnce([response]);
      if (!resumed) {
        jest
          .mocked(request.post)
          .mockResolvedValueOnce({ streamId: CONV_ID, responseMessageId: replyId });
      }
      const chatHelpers = {
        ...buildChatHelpers(),
        abortCompletion: { current: null as AbortStreamCompletion | null },
      };
      const submission = {
        ...buildSubmission(),
        ...(resumed && { resumeStreamId: CONV_ID, governedResponseId: replyId }),
      };
      try {
        renderHook(() => useResumableSSE(submission, chatHelpers));
        await flushMicrotasks();
        expect(chatHelpers.abortCompletion.current).toMatchObject({
          streamId: CONV_ID,
          responseMessageId: replyId,
        });
        const event =
          termination === 'stream 404'
            ? { responseCode: 404 }
            : { data: JSON.stringify({ error: 'Generation replaced' }) };
        await act(async () => {
          if (termination === 'Stop without a final response') {
            void chatHelpers.abortCompletion.current?.apply?.();
          } else {
            getLastSSE()._emit('error', event);
          }
        });
        await flushMicrotasks();
        expect(mockFinalHandler).not.toHaveBeenCalled();
        expect(mockErrorHandler).not.toHaveBeenCalled();
        await advanceRetryTimer(150);
        expect(history).toHaveBeenCalledTimes(2);
        expect(history).toHaveBeenLastCalledWith(CONV_ID, replyId, expect.any(AbortSignal));
        expect(mockFinalHandler).toHaveBeenCalledTimes(1);
        expect(mockFinalHandler).toHaveBeenCalledWith(
          expect.objectContaining({ responseMessage: { ...response, finalizedMCP: true } }),
          expect.any(Object),
        );
      } finally {
        history.mockReset();
      }
    },
  );

  it.each([
    JSON.stringify({ code: 'budget_exceeded', scope: 'group' }),
    JSON.stringify({ code: 'budget_exceeded', scope: 'tenant' }),
    'Failed to start generation',
  ])('preserves a server-confirmed pre-proposal error %s', async (error) => {
    jest
      .mocked(request.post)
      .mockResolvedValueOnce({ streamId: CONV_ID, responseMessageId: 'reserved-reply' });
    renderHook(() => useResumableSSE(buildSubmission(), buildChatHelpers()));
    await flushMicrotasks();
    await act(async () => {
      getLastSSE()._emit('error', { data: JSON.stringify({ error, beforeMCPOperations: true }) });
    });
    expect(dataService.getFinalizedMCPResponse).not.toHaveBeenCalled();
    expect(mockFinalHandler).not.toHaveBeenCalled();
    expect(mockErrorHandler).toHaveBeenCalledWith(
      expect.objectContaining({ data: { text: error } }),
    );
  });

  it.each(['SUCCEEDED', 'REJECTED', 'CANCELLED'] as const)(
    'replaces the partial with one %s reply when a resumed stream delivers its final event',
    async (status) => {
      const original = buildSubmission();
      const prompt = original.userMessage as TMessage;
      const partial = {
        ...original.initialResponse,
        parentMessageId: prompt.messageId,
        unfinished: true,
      } as TMessage;
      const response = {
        ...partial,
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'operation',
              governedMCP: {
                operationId: 'operation',
                arguments: '{}',
                status,
              },
            },
          },
        ],
      } as TMessage;
      const chatHelpers = buildChatHelpers();
      chatHelpers.getMessages.mockReturnValue([prompt, partial, prompt, partial]);
      const submission = {
        ...original,
        initialResponse: partial,
        messages: [prompt, partial],
        resumeStreamId: CONV_ID,
        governedResponseId: partial.messageId,
      };
      renderHook(() => useResumableSSE(submission, chatHelpers));
      await flushMicrotasks();

      await act(async () => {
        getLastSSE()._emit('message', {
          data: JSON.stringify({
            final: true,
            conversation: { conversationId: CONV_ID },
            requestMessage: prompt,
            responseMessage: response,
          }),
        });
      });
      expect(mockFinalHandler).toHaveBeenCalledTimes(1);
      expect(mockFinalHandler).toHaveBeenCalledWith(
        expect.objectContaining({ runMessages: [prompt, response] }),
        expect.any(Object),
      );
      expect(dataService.getFinalizedMCPResponse).not.toHaveBeenCalled();
    },
  );

  it('keeps reconciled governed history when a resumed ordinary generation finishes', async () => {
    const original = buildSubmission();
    const userMessage = { ...original.userMessage, conversationId: CONV_ID, isCreatedByUser: true };
    const initialResponse = {
      ...original.initialResponse,
      messageId: 'replacement-reply',
      conversationId: CONV_ID,
      parentMessageId: userMessage.messageId,
      isCreatedByUser: false,
    } as TMessage;
    const checked = {
      ...initialResponse,
      messageId: 'previous-reply',
      finalizedMCP: true as const,
    };
    const chatHelpers = buildChatHelpers();
    const submission = {
      ...original,
      userMessage,
      initialResponse,
      messages: [userMessage, initialResponse],
      resumeStreamId: CONV_ID,
    };
    renderHook(() => useResumableSSE(submission, chatHelpers));
    await flushMicrotasks();
    chatHelpers.getMessages.mockReturnValue([userMessage, initialResponse, checked]);
    const responseMessage = { ...initialResponse, text: 'Replacement complete' };

    await act(async () => {
      getLastSSE()._emit('message', {
        data: JSON.stringify({
          final: true,
          conversation: { conversationId: CONV_ID },
          requestMessage: userMessage,
          responseMessage,
        }),
      });
    });

    expect(mockFinalHandler).toHaveBeenCalledWith(
      expect.objectContaining({ runMessages: [userMessage, responseMessage, checked] }),
      expect.any(Object),
    );
  });

  it('retains checked poll outcomes and warns when the finalized reply is unavailable', async () => {
    jest.useFakeTimers();
    const replyId = 'reserved-reply';
    const message = {
      ...buildSubmission().initialResponse,
      messageId: replyId,
      parentMessageId: 'msg-1',
      conversationId: CONV_ID,
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            governedMCP: { operationId: 'operation', status: 'PENDING', arguments: '{}' },
          },
        },
      ],
    } as TMessage;
    mockGetQueryData.mockImplementation((key: string[]) =>
      key[0] === QueryKeys.mcpApproval
        ? { operation: { operationId: 'operation', status: 'SUCCEEDED', arguments: '{}' } }
        : undefined,
    );
    const history = jest.mocked(dataService.getFinalizedMCPResponse).mockResolvedValue([]);
    jest
      .mocked(request.post)
      .mockResolvedValueOnce({ streamId: CONV_ID, responseMessageId: replyId });
    const submission = buildSubmission();
    try {
      renderHook(() =>
        useResumableSSE(submission, {
          ...buildChatHelpers(),
          getMessages: () => [message],
        }),
      );
      await flushMicrotasks();
      await act(async () => {
        getLastSSE()._emit('error', { data: JSON.stringify({ error: 'Generation replaced' }) });
      });
      await flushMicrotasks();
      for (const delay of [150, 350, 700, 1400, 2800]) await advanceRetryTimer(delay);
      expect(mockErrorHandler).not.toHaveBeenCalled();
      expect(mockFinalHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          responseMessage: expect.objectContaining({
            messageId: replyId,
            content: [
              {
                type: ContentTypes.TOOL_CALL,
                tool_call: {
                  governedMCP: { operationId: 'operation', status: 'SUCCEEDED', arguments: '{}' },
                },
              },
              { type: ContentTypes.TEXT, text: 'com_ui_mcp_tool_retry_warning' },
            ],
          }),
        }),
        expect.any(Object),
      );
    } finally {
      history.mockReset();
      mockGetQueryData.mockReset();
    }
  });

  it('uses the original governed composer when assigning its optimistic conversation', async () => {
    mockGetQueryData.mockImplementationOnce(() => ({ governanceMCPExecutionEnabled: true }));
    const submission = buildSubmission({
      conversation: { conversationId: String(Constants.NEW_CONVO), endpoint: GOVERNANCE_ENDPOINT },
      ephemeralAgent: { mcp: ['records'] },
    });
    renderHook(() => useResumableSSE(submission, buildChatHelpers()));
    await waitFor(() =>
      expect(mockApplyAgentTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: Constants.NEW_CONVO,
          targetId: 'stream-123',
          preserveMCPSelection: true,
        }),
      ),
    );
  });

  const render404Scenario = async (conversationId = CONV_ID) => {
    const submission = buildSubmission({ conversation: { conversationId } });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();

    await act(async () => {
      sse._emit('error', { responseCode: 404 });
    });

    return { sse, unmount, chatHelpers };
  };

  it('clears the text and files draft from localStorage on 404', async () => {
    seedDraft(CONV_ID);
    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}${CONV_ID}`)).not.toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.FILES_DRAFT}${CONV_ID}`)).not.toBeNull();

    const { unmount } = await render404Scenario(CONV_ID);

    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}${CONV_ID}`)).toBeNull();
    expect(localStorage.getItem(`${LocalStorageKeys.FILES_DRAFT}${CONV_ID}`)).toBeNull();
    unmount();
  });

  it('invalidates message cache and clears stream status on 404 instead of showing error', async () => {
    const { unmount } = await render404Scenario(CONV_ID);

    expect(mockErrorHandler).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['messages', CONV_ID],
    });
    expect(mockRemoveQueries).toHaveBeenCalledWith({
      queryKey: ['streamStatus', CONV_ID],
    });
    expect(mockClearStepMaps).toHaveBeenCalled();
    expect(mockSetIsSubmitting).toHaveBeenCalledWith(false);
    unmount();
  });

  it('clears both TEXT and FILES drafts for new-convo when conversationId is absent', async () => {
    localStorage.setItem(`${LocalStorageKeys.TEXT_DRAFT}${Constants.NEW_CONVO}`, 'unsent message');
    localStorage.setItem(`${LocalStorageKeys.FILES_DRAFT}${Constants.NEW_CONVO}`, '[]');

    const submission = buildSubmission({ conversation: {} });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('error', { responseCode: 404 });
    });

    expect(localStorage.getItem(`${LocalStorageKeys.TEXT_DRAFT}${Constants.NEW_CONVO}`)).toBeNull();
    expect(
      localStorage.getItem(`${LocalStorageKeys.FILES_DRAFT}${Constants.NEW_CONVO}`),
    ).toBeNull();
    unmount();
  });

  it('invalidates the stream conversation id on 404 for a new conversation', async () => {
    mockFindAll.mockReturnValue([{ queryKey: [QueryKeys.allConversations] }]);
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('error', { responseCode: 404 });
    });

    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: [QueryKeys.messages, 'stream-123'],
    });
    expect(mockRemoveQueries).toHaveBeenCalledWith({
      queryKey: ['streamStatus', 'stream-123'],
    });

    const allConversationWrites = mockSetQueryData.mock.calls.filter(
      ([queryKey]) => Array.isArray(queryKey) && queryKey[0] === QueryKeys.allConversations,
    );
    expect(allConversationWrites).toHaveLength(2);

    const removeUpdater = allConversationWrites[1][1] as (data: {
      pages: { conversations: { conversationId: string }[]; nextCursor: null }[];
      pageParams: never[];
    }) => { pages: { conversations: { conversationId: string }[] }[] };
    const result = removeUpdater({
      pages: [
        {
          conversations: [{ conversationId: 'stream-123' }, { conversationId: 'other' }],
          nextCursor: null,
        },
      ],
      pageParams: [],
    });
    expect(result.pages[0].conversations).toEqual([{ conversationId: 'other' }]);
    unmount();
  });

  it('closes the SSE connection on 404', async () => {
    const { sse, unmount } = await render404Scenario();

    expect(sse.close).toHaveBeenCalled();
    unmount();
  });

  it('seeds sidebar and message caches for a new conversation once the stream id is known', async () => {
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    expect(mockSetQueryData).toHaveBeenCalledWith(
      [QueryKeys.conversation, 'stream-123'],
      expect.any(Function),
    );
    expect(mockSetQueryData).toHaveBeenCalledWith(
      [QueryKeys.messages, 'stream-123'],
      expect.arrayContaining([
        expect.objectContaining({ messageId: 'msg-1', conversationId: 'stream-123' }),
        expect.objectContaining({ messageId: 'msg-1_', conversationId: 'stream-123' }),
      ]),
    );
    expect(mockSetQueryData).toHaveBeenCalledWith(
      [QueryKeys.messages, Constants.NEW_CONVO],
      expect.arrayContaining([
        expect.objectContaining({ messageId: 'msg-1', conversationId: 'stream-123' }),
      ]),
    );
    expect(mockFindAll).toHaveBeenCalledWith([QueryKeys.allConversations], { exact: false });

    unmount();
  });

  it('replaces the new-chat URL when the stream id is known despite a stale parent id', async () => {
    window.history.pushState({}, '', '/c/new');
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: 'stale-parent-message',
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    expect(window.location.pathname).toBe('/c/stream-123');
    expect(mockSetQueryData).toHaveBeenCalledWith(
      [QueryKeys.messages, 'stream-123'],
      expect.arrayContaining([
        expect.objectContaining({ messageId: 'msg-1', conversationId: 'stream-123' }),
      ]),
    );

    unmount();
    window.history.pushState({}, '', '/');
  });

  it('hydrates the submission conversation id before created handlers run', async () => {
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          created: true,
          message: {
            messageId: 'msg-1',
            conversationId: 'stream-123',
          },
        }),
      });
    });

    expect(mockCreatedHandler).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        conversation: expect.objectContaining({ conversationId: 'stream-123' }),
        userMessage: expect.objectContaining({ conversationId: 'stream-123' }),
      }),
    );
    unmount();
  });

  it('queues run step events until created hydrates the submission', async () => {
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const runStepEvent = {
      event: StepEvents.ON_RUN_STEP,
      data: {
        id: 'step-oauth',
        runId: 'msg-1_',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'Google-Workspace', args: '' }],
        },
      },
    };

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', { data: JSON.stringify(runStepEvent) });
    });

    expect(mockStepHandler).not.toHaveBeenCalled();

    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          created: true,
          message: {
            messageId: 'msg-1',
            conversationId: 'stream-123',
          },
        }),
      });
    });

    expect(mockStepHandler).toHaveBeenCalledWith(
      runStepEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'msg-1',
          conversationId: 'stream-123',
        }),
      }),
    );
    unmount();
  });

  it('renders OAuth run step events before created while retaining replay after hydration', async () => {
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const runStepEvent = {
      event: StepEvents.ON_RUN_STEP,
      data: {
        id: 'step-oauth',
        runId: Constants.USE_PRELIM_RESPONSE_MESSAGE_ID,
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
        },
      },
    };
    const runStepDeltaEvent = {
      event: StepEvents.ON_RUN_STEP_DELTA,
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: 1780791946,
        },
      },
    };

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', { data: JSON.stringify(runStepEvent) });
      sse._emit('message', { data: JSON.stringify(runStepDeltaEvent) });
    });

    expect(mockStepHandler).toHaveBeenCalledTimes(2);
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      1,
      runStepEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'msg-1',
          conversationId: 'stream-123',
        }),
      }),
    );
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      2,
      runStepDeltaEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'msg-1',
          conversationId: 'stream-123',
        }),
      }),
    );

    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          created: true,
          message: {
            messageId: 'msg-1',
            conversationId: 'stream-123',
          },
        }),
      });
    });

    expect(mockStepHandler).toHaveBeenCalledTimes(4);
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      3,
      runStepEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'msg-1',
          conversationId: 'stream-123',
        }),
      }),
    );
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      4,
      runStepDeltaEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'msg-1',
          conversationId: 'stream-123',
        }),
      }),
    );
    unmount();
  });

  it('replays pre-created OAuth completion against the hydrated response id', async () => {
    const previousUser = {
      messageId: 'previous-user',
      conversationId: CONV_ID,
      text: 'hi',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: Constants.NO_PARENT,
    } as TMessage;
    const previousResponse = {
      messageId: 'previous-response',
      conversationId: CONV_ID,
      text: 'hello',
      isCreatedByUser: false,
      sender: 'Assistant',
      parentMessageId: previousUser.messageId,
    } as TMessage;
    const submission = buildSubmission({
      conversation: { conversationId: CONV_ID },
      userMessage: {
        messageId: 'optimistic-user',
        conversationId: CONV_ID,
        text: 'thanks!',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: previousResponse.messageId,
      },
      messages: [previousUser, previousResponse],
      initialResponse: {
        messageId: 'optimistic-user_',
        conversationId: CONV_ID,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
        parentMessageId: 'optimistic-user',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const runStepEvent = {
      event: StepEvents.ON_RUN_STEP,
      data: {
        id: 'step-oauth',
        runId: Constants.USE_PRELIM_RESPONSE_MESSAGE_ID,
        index: 0,
        type: 'tool_calls',
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
        },
      },
    };
    const runStepDeltaEvent = {
      event: StepEvents.ON_RUN_STEP_DELTA,
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: 1780791946,
        },
      },
    };
    const completedEvent = {
      event: StepEvents.ON_RUN_STEP_COMPLETED,
      data: {
        result: {
          id: 'step-oauth',
          index: 0,
          tool_call: {
            id: 'call-oauth',
            name: 'oauth_mcp_Google-Workspace',
            args: '',
            output: 'OAuth authentication completed',
            type: 'tool_call',
          },
        },
      },
    };
    const createdEvent = {
      created: true,
      message: {
        messageId: 'server-user',
        parentMessageId: previousResponse.messageId,
        conversationId: CONV_ID,
        sender: 'User',
        text: 'thanks!',
        isCreatedByUser: true,
      },
      streamId: CONV_ID,
    };

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', { data: JSON.stringify(runStepEvent) });
      sse._emit('message', { data: JSON.stringify(runStepDeltaEvent) });
      sse._emit('message', { data: JSON.stringify(completedEvent) });
    });

    expect(mockStepHandler).toHaveBeenCalledTimes(3);
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      3,
      completedEvent,
      expect.objectContaining({
        initialResponse: expect.objectContaining({
          messageId: 'optimistic-user_',
          parentMessageId: 'optimistic-user',
        }),
      }),
    );

    await act(async () => {
      sse._emit('message', { data: JSON.stringify(createdEvent) });
    });

    expect(mockCreatedHandler).toHaveBeenCalledWith(
      createdEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({
          messageId: 'server-user',
          parentMessageId: previousResponse.messageId,
        }),
        initialResponse: expect.objectContaining({
          messageId: 'server-user_',
          parentMessageId: 'server-user',
        }),
      }),
    );
    expect(mockStepHandler).toHaveBeenCalledTimes(6);
    for (let callIndex = 4; callIndex <= 6; callIndex++) {
      expect(mockStepHandler).toHaveBeenNthCalledWith(
        callIndex,
        expect.any(Object),
        expect.objectContaining({
          userMessage: expect.objectContaining({
            messageId: 'server-user',
            parentMessageId: previousResponse.messageId,
          }),
          initialResponse: expect.objectContaining({
            messageId: 'server-user_',
            parentMessageId: 'server-user',
          }),
        }),
      );
    }

    unmount();
  });

  it('routes title stream events to the title handler', async () => {
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const titleEvent = {
      event: 'title',
      data: {
        conversationId: CONV_ID,
        title: 'Streamed Title',
      },
    };
    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', { data: JSON.stringify(titleEvent) });
    });

    expect(mockTitleHandler).toHaveBeenCalledWith(titleEvent);
    expect(mockStepHandler).not.toHaveBeenCalled();
    unmount();
  });

  it('continues retrying chat start while the server reports startup readiness pending', async () => {
    jest.useFakeTimers();
    for (let i = 0; i < 9; i++) {
      (request.post as jest.Mock).mockRejectedValueOnce(serverNotReadyError('1'));
    }
    (request.post as jest.Mock).mockResolvedValueOnce({ streamId: 'stream-ready' });

    const submission = buildSubmission({
      endpointOption: { endpoint: GOVERNANCE_ENDPOINT },
      ephemeralAgent: { mcp: ['records'] },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await flushMicrotasks();

    for (let i = 0; i < 9; i++) {
      await advanceRetryTimer(1000);
    }

    expect(request.post).toHaveBeenCalledTimes(10);
    expect(request.post).toHaveBeenLastCalledWith(expect.any(String), expect.any(Object), {
      headers: { [MCP_APPROVAL_HEADER]: 'v1' },
    });
    expect(mockSSEInstances).toHaveLength(1);
    expect(mockSSEInstances[0].stream).toHaveBeenCalledTimes(1);
    expect(mockErrorHandler).not.toHaveBeenCalled();
    unmount();
    jest.useRealTimers();
  });

  it.each([
    { endpointOption: { endpoint: GOVERNANCE_ENDPOINT }, tools: true },
    { endpointOption: { endpoint: GOVERNANCE_ENDPOINT }, tools: false },
    { endpointOption: { endpoint: 'agents', agent_id: 'agent_saved' }, tools: true },
  ])(
    'handles a lost start response for $endpointOption.endpoint (tools = $tools)',
    async ({ endpointOption, tools }) => {
      jest.useFakeTimers();
      (request.post as jest.Mock)
        .mockRejectedValueOnce(Object.assign(new Error('Connection lost'), { code: 'ERR_NETWORK' }))
        .mockResolvedValueOnce({ streamId: 'next-stream' });
      const submission = buildSubmission({
        endpointOption,
        ...(tools &&
          endpointOption.endpoint === GOVERNANCE_ENDPOINT && {
            ephemeralAgent: { mcp: ['records'] },
          }),
      });
      const { unmount } = renderHook(() => useResumableSSE(submission, buildChatHelpers()));

      await flushMicrotasks();
      await advanceRetryTimer(1000);

      expect(request.post).toHaveBeenCalledTimes(tools ? 1 : 2);
      expect(mockSSEInstances).toHaveLength(tools ? 0 : 1);
      if (tools) {
        expect(request.post).toHaveBeenCalledWith(expect.any(String), expect.any(Object), {
          headers: { [MCP_APPROVAL_HEADER]: 'v1' },
        });
        expect(mockErrorHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ text: 'com_ui_mcp_start_unconfirmed' }),
          }),
        );
      } else {
        expect(mockErrorHandler).not.toHaveBeenCalled();
      }
      unmount();
    },
  );

  it('cancels startup readiness retries on cleanup before opening a stream', async () => {
    jest.useFakeTimers();
    (request.post as jest.Mock)
      .mockRejectedValueOnce(serverNotReadyError('1'))
      .mockResolvedValueOnce({ streamId: 'stale-stream' });

    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await flushMicrotasks();
    unmount();
    await advanceRetryTimer(1000);

    expect(request.post).toHaveBeenCalledTimes(1);
    expect(mockSSEInstances).toHaveLength(0);
    expect(mockErrorHandler).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('clears submission and stop state when starting generation fails', async () => {
    (request.post as jest.Mock).mockRejectedValueOnce({
      response: {
        status: 500,
        data: { message: 'failed to start' },
      },
    });
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await waitFor(() => {
      expect(mockSetSubmission).toHaveBeenCalledWith(null);
    });

    expect(mockSSEInstances).toHaveLength(0);
    expect(mockErrorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          text: JSON.stringify({ message: 'failed to start' }),
          metadata: { streamStartFailed: true },
        },
        submission,
      }),
    );
    expect(mockSetIsSubmitting).toHaveBeenCalledWith(true);
    expect(mockSetIsSubmitting).toHaveBeenCalledWith(false);
    expect(mockSetShowStopButton).toHaveBeenCalledWith(true);
    expect(mockSetShowStopButton).toHaveBeenCalledWith(false);
    unmount();
  });

  it('replays title events from resume state sync', async () => {
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const titleEvent = {
      event: 'title',
      data: {
        conversationId: CONV_ID,
        title: 'Resumed Title',
      },
    };
    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [],
            titleEvent,
          },
        }),
      });
    });

    expect(mockTitleHandler).toHaveBeenCalledWith(titleEvent);
    unmount();
  });

  it('replays OAuth run step delta events from resume state sync', async () => {
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const runStep = {
      id: 'step-oauth',
      runId: 'resp-1',
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-oauth', name: 'Google-Workspace', args: '' }],
      },
    };
    const replayEvent = {
      event: StepEvents.ON_RUN_STEP_DELTA,
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: 1780791946,
        },
      },
    };

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [runStep],
            replayEvents: [replayEvent],
          },
        }),
      });
    });

    expect(mockStepHandler).toHaveBeenNthCalledWith(
      1,
      { event: StepEvents.ON_RUN_STEP, data: runStep },
      expect.objectContaining({ userMessage: expect.objectContaining({ messageId: 'msg-1' }) }),
    );
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      2,
      replayEvent,
      expect.objectContaining({ userMessage: expect.objectContaining({ messageId: 'msg-1' }) }),
    );

    unmount();
  });

  it('delivers attachments and tool steps captured after the resume snapshot', async () => {
    const submission = buildSubmission();
    const { unmount } = renderHook(() => useResumableSSE(submission, buildChatHelpers()));
    await act(async () => {
      await Promise.resolve();
    });

    const attachment = { file_id: 'output-1', tool_call_id: 'call-1' };
    const step = {
      event: StepEvents.ON_RUN_STEP,
      data: {
        id: 'step-1',
        runId: 'response-1',
        index: 0,
        stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'call-1', name: 'lookup' }] },
      },
    };
    await act(async () => {
      getLastSSE()._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: { runSteps: [], responseMessageId: 'response-1' },
          pendingEvents: [step, { event: 'attachment', data: attachment }],
        }),
      });
    });

    expect(mockStepHandler).toHaveBeenCalledTimes(1);
    expect(mockStepHandler).toHaveBeenCalledWith(step, expect.anything());
    expect(mockAttachmentHandler).toHaveBeenCalledWith({
      data: attachment,
      submission: expect.anything(),
    });
    unmount();
  });

  it('anchors preliminary OAuth replay events to the response message from resume state sync', async () => {
    const submission = buildSubmission({
      userMessage: {
        messageId: 'original-user',
        conversationId: CONV_ID,
        text: 'Original prompt',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'original-response',
        conversationId: CONV_ID,
        text: 'Original response',
        isCreatedByUser: false,
        sender: 'Assistant',
        parentMessageId: 'original-user',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const runStep = {
      id: 'step-oauth',
      runId: Constants.USE_PRELIM_RESPONSE_MESSAGE_ID,
      index: 0,
      stepDetails: {
        type: 'tool_calls',
        tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
      },
    };
    const replayEvent = {
      event: StepEvents.ON_RUN_STEP_DELTA,
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: 1780791946,
        },
      },
    };

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [runStep],
            replayEvents: [replayEvent],
            responseMessageId: 'follow-up-response',
            conversationId: CONV_ID,
            iconURL: 'https://example.com/spec-icon.png',
            model: 'gpt-4.1',
            userMessage: {
              messageId: 'follow-up-user',
              parentMessageId: 'original-response',
              conversationId: CONV_ID,
              text: 'Follow-up prompt',
            },
          },
        }),
      });
    });

    expect(mockStepHandler).toHaveBeenNthCalledWith(
      1,
      { event: StepEvents.ON_RUN_STEP, data: runStep },
      expect.objectContaining({
        userMessage: expect.objectContaining({ messageId: 'follow-up-user' }),
        initialResponse: expect.objectContaining({
          messageId: 'follow-up-response',
          parentMessageId: 'follow-up-user',
        }),
      }),
    );
    expect(mockStepHandler).toHaveBeenNthCalledWith(
      2,
      replayEvent,
      expect.objectContaining({
        userMessage: expect.objectContaining({ messageId: 'follow-up-user' }),
        initialResponse: expect.objectContaining({
          messageId: 'follow-up-response',
          parentMessageId: 'follow-up-user',
        }),
      }),
    );

    unmount();
  });

  it('merges resumed user and response messages into loaded conversation history', async () => {
    const originalUser = {
      messageId: 'original-user',
      conversationId: CONV_ID,
      text: 'Original prompt',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    };
    const originalResponse = {
      messageId: 'original-response',
      conversationId: CONV_ID,
      text: 'Original response',
      isCreatedByUser: false,
      sender: 'Assistant',
      parentMessageId: 'original-user',
    };
    const submission = {
      ...buildSubmission({
        conversation: { conversationId: CONV_ID },
        userMessage: originalUser,
        initialResponse: {
          ...originalResponse,
          content: [{ type: 'text', text: 'Edited prefix' }],
        },
        editedContent: { index: 0, type: ContentTypes.TEXT, text: 'Edited prefix' },
      }),
      resumeStreamId: CONV_ID,
    } as TSubmission & { resumeStreamId: string };
    const chatHelpers = buildChatHelpers();
    chatHelpers.getMessages.mockReturnValue([originalUser, originalResponse]);

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [],
            replayEvents: [],
            aggregatedContent: [
              {
                type: 'tool_call',
                tool_call: {
                  id: 'call-oauth',
                  name: 'oauth_mcp_Google-Workspace',
                  args: '',
                },
              },
            ],
            contentPartIndexes: [2],
            createdEventEmitted: true,
            responseMessageId: 'follow-up-response',
            conversationId: CONV_ID,
            iconURL: 'https://example.com/spec-icon.png',
            model: 'gpt-4.1',
            userMessage: {
              messageId: 'follow-up-user',
              parentMessageId: 'original-response',
              conversationId: CONV_ID,
              text: 'Follow-up prompt',
            },
          },
          pendingEvents: [{ event: StepEvents.ON_RUN_STEP_COMPLETED, data: { result: {} } }],
        }),
      });
    });

    const lastMessages = chatHelpers.setMessages.mock.calls.at(-1)?.[0];
    expect(lastMessages.map((message: { messageId: string }) => message.messageId)).toEqual([
      'original-user',
      'original-response',
      'follow-up-user',
      'follow-up-response',
    ]);
    expect(lastMessages[2]).toEqual(
      expect.objectContaining({
        messageId: 'follow-up-user',
        parentMessageId: 'original-response',
        text: 'Follow-up prompt',
      }),
    );
    expect(lastMessages[3]).toEqual(
      expect.objectContaining({
        messageId: 'follow-up-response',
        parentMessageId: 'follow-up-user',
        content: expect.any(Array),
        iconURL: 'https://example.com/spec-icon.png',
        model: 'gpt-4.1',
      }),
    );
    expect(lastMessages[3].content).toHaveLength(3);
    expect(lastMessages[3].content[0]).toBeUndefined();
    expect(lastMessages[3].content[2].tool_call.id).toBe('call-oauth');
    expect(mockStepHandler).toHaveBeenCalledWith(
      expect.objectContaining({ event: StepEvents.ON_RUN_STEP_COMPLETED }),
      expect.objectContaining({ editedContent: undefined }),
    );

    unmount();
  });

  it('uses the resumed submission for final events after sync', async () => {
    const originalUser = {
      messageId: 'original-user',
      conversationId: CONV_ID,
      text: 'Original prompt',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: String(Constants.NO_PARENT),
    };
    const originalResponse = {
      messageId: 'original-response',
      conversationId: CONV_ID,
      text: 'Original response',
      isCreatedByUser: false,
      sender: 'Assistant',
      parentMessageId: 'original-user',
    };
    const submission = {
      ...buildSubmission({
        conversation: { conversationId: CONV_ID },
        userMessage: originalUser,
        initialResponse: originalResponse,
      }),
      resumeStreamId: CONV_ID,
    } as TSubmission & { resumeStreamId: string };
    const chatHelpers = buildChatHelpers();
    chatHelpers.getMessages.mockReturnValue([originalUser, originalResponse]);

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [],
            replayEvents: [],
            responseMessageId: 'follow-up-response',
            conversationId: CONV_ID,
            userMessage: {
              messageId: 'follow-up-user',
              parentMessageId: 'original-response',
              conversationId: CONV_ID,
              text: 'Follow-up prompt',
            },
          },
        }),
      });
    });

    const finalPayload = {
      final: true,
      conversation: { conversationId: CONV_ID },
      requestMessage: {
        messageId: 'follow-up-user',
        parentMessageId: 'original-response',
        conversationId: CONV_ID,
        text: 'Follow-up prompt',
        isCreatedByUser: true,
      },
      responseMessage: {
        messageId: 'follow-up-response',
        parentMessageId: 'follow-up-user',
        conversationId: CONV_ID,
        text: 'Done',
        isCreatedByUser: false,
      },
    };

    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify(finalPayload),
      });
    });

    expect(mockFinalHandler).toHaveBeenCalledWith(
      finalPayload,
      expect.objectContaining({
        userMessage: expect.objectContaining({ messageId: 'follow-up-user' }),
        initialResponse: expect.objectContaining({
          messageId: 'follow-up-response',
          parentMessageId: 'follow-up-user',
        }),
      }),
    );

    unmount();
  });

  it('uses the resumed submission for final events after reconnecting from sync', async () => {
    jest.useFakeTimers();
    const originalUser = {
      messageId: 'original-user',
      conversationId: CONV_ID,
      text: 'Original prompt',
      isCreatedByUser: true,
      sender: 'User',
      parentMessageId: String(Constants.NO_PARENT),
    };
    const originalResponse = {
      messageId: 'original-response',
      conversationId: CONV_ID,
      text: 'Original response',
      isCreatedByUser: false,
      sender: 'Assistant',
      parentMessageId: 'original-user',
    };
    const submission = {
      ...buildSubmission({
        conversation: { conversationId: CONV_ID },
        userMessage: originalUser,
        initialResponse: originalResponse,
      }),
      resumeStreamId: CONV_ID,
    } as TSubmission & { resumeStreamId: string };
    const chatHelpers = buildChatHelpers();
    chatHelpers.getMessages.mockReturnValue([originalUser, originalResponse]);

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const initialSSE = getLastSSE();
    await act(async () => {
      initialSSE._emit('message', {
        data: JSON.stringify({
          sync: true,
          resumeState: {
            runSteps: [],
            replayEvents: [],
            responseMessageId: 'follow-up-response',
            conversationId: CONV_ID,
            userMessage: {
              messageId: 'follow-up-user',
              parentMessageId: 'original-response',
              conversationId: CONV_ID,
              text: 'Follow-up prompt',
            },
          },
        }),
      });
    });

    await act(async () => {
      initialSSE._emit('error');
    });
    await advanceRetryTimer(1000);

    expect(mockSSEInstances).toHaveLength(2);
    const reconnectedSSE = getLastSSE();
    const finalPayload = {
      final: true,
      conversation: { conversationId: CONV_ID },
      requestMessage: {
        messageId: 'follow-up-user',
        parentMessageId: 'original-response',
        conversationId: CONV_ID,
        text: 'Follow-up prompt',
        isCreatedByUser: true,
      },
      responseMessage: {
        messageId: 'follow-up-response',
        parentMessageId: 'follow-up-user',
        conversationId: CONV_ID,
        text: 'Done',
        isCreatedByUser: false,
      },
    };

    await act(async () => {
      reconnectedSSE._emit('message', {
        data: JSON.stringify(finalPayload),
      });
    });

    expect(mockFinalHandler).toHaveBeenLastCalledWith(
      finalPayload,
      expect.objectContaining({
        userMessage: expect.objectContaining({ messageId: 'follow-up-user' }),
        initialResponse: expect.objectContaining({
          messageId: 'follow-up-response',
          parentMessageId: 'follow-up-user',
        }),
      }),
    );

    unmount();
  });

  it.each([undefined, 500, 503])(
    'does not call errorHandler for responseCode %s (reconnect path)',
    async (responseCode) => {
      const submission = buildSubmission();
      const chatHelpers = buildChatHelpers();

      const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

      await act(async () => {
        await Promise.resolve();
      });

      const sse = getLastSSE();

      await act(async () => {
        sse._emit('error', { responseCode });
      });

      expect(mockErrorHandler).not.toHaveBeenCalled();
      unmount();
    },
  );

  it('treats responseCode === 0 with raw SSE buffer data as transport failure (reconnect path)', async () => {
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();

    await act(async () => {
      sse._emit('error', {
        responseCode: 0,
        data: 'event: message\ndata: {"created":true,"message":{}}\n\n',
      });
    });

    expect(mockErrorHandler).not.toHaveBeenCalled();
    unmount();
  });

  it('parses and surfaces server-sent error events (no responseCode, JSON data)', async () => {
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();

    const errorPayload = JSON.stringify({
      error: JSON.stringify({ type: 'token_limit' }),
    });

    await act(async () => {
      sse._emit('error', { data: errorPayload });
    });

    expect(mockErrorHandler).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('removes the optimistic sidebar row when a new conversation errors before created', async () => {
    mockFindAll.mockReturnValue([{ queryKey: [QueryKeys.allConversations] }]);
    const submission = buildSubmission({
      conversation: {},
      userMessage: {
        messageId: 'msg-1',
        conversationId: null,
        text: 'Hello',
        isCreatedByUser: true,
        sender: 'User',
        parentMessageId: Constants.NO_PARENT,
      },
      initialResponse: {
        messageId: 'msg-1_',
        conversationId: null,
        text: '',
        isCreatedByUser: false,
        sender: 'Assistant',
      },
    });
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    await act(async () => {
      sse._emit('error', { data: JSON.stringify({ error: 'failed before created' }) });
    });

    const allConversationWrites = mockSetQueryData.mock.calls.filter(
      ([queryKey]) => Array.isArray(queryKey) && queryKey[0] === QueryKeys.allConversations,
    );
    expect(allConversationWrites).toHaveLength(2);

    const removeUpdater = allConversationWrites[1][1] as (data: {
      pages: { conversations: { conversationId: string }[]; nextCursor: null }[];
      pageParams: never[];
    }) => { pages: { conversations: { conversationId: string }[] }[] };
    const result = removeUpdater({
      pages: [
        {
          conversations: [{ conversationId: 'stream-123' }, { conversationId: 'other' }],
          nextCursor: null,
        },
      ],
      pageParams: [],
    });
    expect(result.pages[0].conversations).toEqual([{ conversationId: 'other' }]);
    expect(mockErrorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        submission: expect.objectContaining({
          conversation: expect.objectContaining({ conversationId: 'stream-123' }),
        }),
      }),
    );
    unmount();
  });

  it('ignores responseCode === 0 after FINAL instead of reconnecting a completed stream', async () => {
    jest.useFakeTimers();
    const submission = buildSubmission();
    const chatHelpers = buildChatHelpers();

    const { unmount } = renderHook(() => useResumableSSE(submission, chatHelpers));

    await act(async () => {
      await Promise.resolve();
    });

    const sse = getLastSSE();
    const sseCount = mockSSEInstances.length;

    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          final: true,
          conversation: { conversationId: CONV_ID },
          requestMessage: {
            messageId: 'msg-1',
            conversationId: CONV_ID,
            text: 'Hello',
            isCreatedByUser: true,
          },
          responseMessage: {
            messageId: 'resp-1',
            parentMessageId: 'msg-1',
            conversationId: CONV_ID,
            text: 'Done',
            isCreatedByUser: false,
          },
        }),
      });
    });

    expect(sse.close).toHaveBeenCalled();
    mockSetIsSubmitting.mockClear();
    mockSetShowStopButton.mockClear();

    await act(async () => {
      sse._emit('error', { responseCode: 0 });
    });
    await advanceRetryTimer(1000);

    expect(mockSSEInstances).toHaveLength(sseCount);
    expect(mockSetIsSubmitting).not.toHaveBeenCalledWith(true);
    expect(mockSetShowStopButton).not.toHaveBeenCalledWith(true);
    expect(mockErrorHandler).not.toHaveBeenCalled();
    unmount();
  });
});

describe('useResumableSSE - approved DLP review on its way', () => {
  const sendingReview: TPendingDlpReview = {
    text: 'Please email max@example.com today',
    conversationId: CONV_ID,
    status: 'sending',
    result: { reviewId: 'review-1', decision: 'WARN', findings: [] },
  };
  const openReview: TPendingDlpReview = { ...sendingReview, status: undefined };

  /** Applies the hook's last DLP review update to `review`. */
  const settle = (review: TPendingDlpReview | null) => {
    const update = mockSetDlpReview.mock.calls.at(-1)?.[0];
    return typeof update === 'function' ? update(review) : update;
  };

  const openStream = async (submission = buildSubmission(), onGovernedMCPRejected?: jest.Mock) => {
    const { unmount } = renderHook(() =>
      useResumableSSE(submission, buildChatHelpers(), false, 0, onGovernedMCPRejected),
    );
    await act(async () => {
      await Promise.resolve();
    });
    return { sse: getLastSSE(), unmount };
  };

  const emitFinal = (sse: MockSSEInstance, fields: Record<string, unknown> = {}) =>
    act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          final: true,
          aborted: true,
          earlyAbort: true,
          conversation: null,
          requestMessage: null,
          responseMessage: null,
          ...fields,
        }),
      });
    });

  beforeEach(() => {
    mockSSEInstances.length = 0;
    mockSetDlpReview.mockClear();
    mockSetSubmittedFiles.mockClear();
    mockErrorHandler.mockClear();
    mockFinalHandler.mockClear();
    (request.post as jest.Mock).mockReset();
    (request.post as jest.Mock).mockResolvedValue({ streamId: 'stream-123' });
  });

  it.each([false, true])(
    'settles review only after authoritative resume metadata or created (recorded: %s)',
    async (createdEventEmitted) => {
      const submission = {
        ...buildSubmission({ conversation: { conversationId: CONV_ID } }),
        resumeStreamId: CONV_ID,
      };
      const { sse, unmount } = await openStream(submission);
      await act(async () => {
        sse._emit('message', {
          data: JSON.stringify({
            sync: true,
            resumeState: {
              runSteps: [],
              aggregatedContent: [],
              createdEventEmitted,
              userMessage: { messageId: createdEventEmitted ? 'authoritative' : 'preliminary' },
              conversationId: CONV_ID,
            },
          }),
        });
      });
      if (createdEventEmitted) {
        expect(settle(sendingReview)).toBeNull();
      } else {
        expect(mockSetDlpReview).not.toHaveBeenCalled();
        await act(async () => {
          sse._emit('message', {
            data: JSON.stringify({
              created: true,
              message: { messageId: 'authoritative', conversationId: CONV_ID },
            }),
          });
        });
        expect(settle(sendingReview)).toBeNull();
        expect(mockCreatedHandler).toHaveBeenLastCalledWith(
          expect.objectContaining({ created: true }),
          expect.objectContaining({
            userMessage: expect.objectContaining({ messageId: 'authoritative' }),
            initialResponse: expect.objectContaining({ parentMessageId: 'authoritative' }),
          }),
        );
      }
      unmount();
    },
  );

  it('reopens the review when the server kept it to be sent again', async () => {
    const { sse, unmount } = await openStream();

    await emitFinal(sse, { dlpRetryReviewId: 'review-1' });

    const otherReview = {
      ...sendingReview,
      result: { ...sendingReview.result, reviewId: 'other' },
    };
    expect(settle(sendingReview)).toEqual({ ...sendingReview, status: 'failed' });
    expect(settle(otherReview)).toEqual({ ...otherReview, status: 'rejected' });
    expect(settle(openReview)).toBe(openReview);
    expect(mockSetSubmittedFiles).not.toHaveBeenCalled();
    unmount();
  });

  it('rejects the review when its turn ends unsent, as after a stop', async () => {
    const { sse, unmount } = await openStream();

    await emitFinal(sse);

    expect(settle(sendingReview)).toEqual({ ...sendingReview, status: 'rejected' });
    expect(settle(openReview)).toBe(openReview);
    expect(mockSetSubmittedFiles).not.toHaveBeenCalled();
    unmount();
  });

  it('restores the draft when saved results cannot be reauthorized after the stream starts', async () => {
    const submission = buildSubmission();
    const rejected = jest.fn();
    const { sse, unmount } = await openStream(submission, rejected);

    await emitFinal(sse, { governanceMCPHistoryUnavailable: true });

    expect(mockFinalHandler).toHaveBeenCalled();
    expect(rejected).toHaveBeenCalledWith('history', submission.userMessage.text);
    unmount();
  });

  it('drops the review when its turn ends after it was sent', async () => {
    const { sse, unmount } = await openStream();

    await emitFinal(sse, { aborted: false, earlyAbort: false });

    expect(settle(sendingReview)).toBeNull();
    expect(mockSetSubmittedFiles).toHaveBeenCalledWith(null);
    unmount();
  });

  it('keeps the submitted files when the turn ends with a new review', async () => {
    const { sse, unmount } = await openStream();

    await emitFinal(sse, {
      dlpReview: { reviewId: 'review-2', decision: 'WARN', findings: [] },
      requestMessage: { text: 'Please email max@example.com today' },
    });

    expect(mockSetSubmittedFiles).not.toHaveBeenCalled();
    unmount();
  });

  const userMessage = (conversationId: string | null, parentMessageId: string) => ({
    messageId: 'msg-1',
    conversationId,
    text: 'Hello',
    isCreatedByUser: true,
    sender: 'User',
    parentMessageId,
  });

  it.each([
    [
      'a saved conversation with that conversation',
      { userMessage: userMessage(CONV_ID, 'msg-0') },
      CONV_ID,
    ],
    [
      "a saved conversation's edited first message with that conversation",
      {
        userMessage: userMessage(CONV_ID, Constants.NO_PARENT),
        messages: [{ messageId: 'msg-0' } as TMessage],
      },
      CONV_ID,
    ],
    [
      "a new chat's first message with the new chat, not with its stream's optimistic ID",
      { conversation: {}, userMessage: userMessage(null, Constants.NO_PARENT) },
      null,
    ],
  ])('keeps the new review of %s', async (_, overrides, conversationId) => {
    const { sse, unmount } = await openStream(buildSubmission(overrides));

    await emitFinal(sse, { dlpReview: { reviewId: 'review-2', decision: 'WARN', findings: [] } });

    expect(mockSetDlpReview).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId, text: 'Hello' }),
    );
    unmount();
  });

  it('drops the review once the approved turn starts', async () => {
    const { sse, unmount } = await openStream();

    await act(async () => {
      sse._emit('message', {
        data: JSON.stringify({
          created: true,
          message: { messageId: 'msg-1', conversationId: CONV_ID },
        }),
      });
    });

    expect(settle(sendingReview)).toBeNull();
    unmount();
  });

  it('rejects the review when its turn fails', async () => {
    const { sse, unmount } = await openStream();

    await act(async () => {
      sse._emit('error', { data: JSON.stringify({ error: 'Generation failed' }) });
    });

    expect(mockErrorHandler).toHaveBeenCalledTimes(1);
    expect(settle(sendingReview)).toEqual({ ...sendingReview, status: 'rejected' });
    unmount();
  });
});
