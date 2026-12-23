import React from 'react';
import axios from 'axios';
import { RecoilRoot } from 'recoil';
import { ContentTypes, ToolCallTypes, QueryKeys, request } from 'librechat-data-provider';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import {
  invalidateMCPTools,
  useReinitializeMCPServerMutation,
} from 'librechat-data-provider/react-query';
import type {
  MCPServersResponse,
  TAttachment,
  TMessageContentParts,
  TStartupConfig,
} from 'librechat-data-provider';
import { useRevokeMCPAuthorizationMutation } from '~/data-provider/MCP/mutations';
import ContentParts from '../ContentParts';

let mockStartupConfig:
  | Pick<TStartupConfig, 'governancePilotEnabled' | 'governanceMCPExecutionEnabled'>
  | undefined = { governancePilotEnabled: false };

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string>) => {
    if (key === 'com_ui_used_n_tools') {
      return `Used ${values?.[0]} tools`;
    }
    if (key === 'com_assistants_completed_function') {
      return `Completed ${values?.[0]}`;
    }
    if (key === 'com_ui_tool_name_mcp') {
      return 'MCP tool';
    }
    return key;
  },
  useExpandCollapse: (isExpanded: boolean) => ({
    style: { display: 'grid', gridTemplateRows: isExpanded ? '1fr' : '0fr' },
    ref: { current: null },
  }),
  useProgress: (initial: number) => (initial >= 1 ? 1 : initial),
  scheduleMessageContentLayoutReconcile: jest.fn(() => jest.fn()),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartupConfig }),
}));

jest.mock('~/hooks/AuthContext', () => ({
  AuthContext: jest.requireActual('react').createContext({ user: { id: 'history-user' } }),
}));

jest.mock('~/hooks/MCP', () => ({
  useMCPIconMap: () => new Map(),
}));

jest.mock('../ToolOutput', () => ({
  StackedToolIcons: () => <span data-testid="stacked-icons" />,
  getMCPServerName: () => '',
  ToolIcon: () => <span data-testid="tool-icon" />,
  getToolIconType: () => 'mcp',
  isError: () => false,
}));

jest.mock('../ToolCallInfo', () => ({
  __esModule: true,
  default: () => <div data-testid="tool-call-info" />,
}));

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({ onClick, finishedText }: { onClick?: () => void; finishedText?: string }) => (
    <div data-testid="progress-text" onClick={onClick}>
      {finishedText}
    </div>
  ),
}));

jest.mock('lucide-react', () => ({
  ChevronDown: () => <span>{'chevron'}</span>,
  TriangleAlert: () => <span>{'alert'}</span>,
  Users: () => <span>{'users'}</span>,
}));

jest.mock('@librechat/client', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => <button>{children}</button>,
}));

jest.mock('../Parts', () => ({
  AttachmentGroup: ({ attachments }: { attachments?: TAttachment[] }) => (
    <div data-testid="attachment-group" data-count={attachments?.length ?? 0} />
  ),
  ExecuteCode: () => <div data-testid="execute-code" />,
  ImageGen: () => <div data-testid="image-gen" />,
  AgentUpdate: () => <div data-testid="agent-update" />,
  EmptyText: () => <div data-testid="empty-text" />,
  Reasoning: () => <div data-testid="reasoning" />,
  Summary: () => <div data-testid="summary" />,
  Text: ({ text }: { text?: string }) => <div data-testid="text">{text}</div>,
  EditTextPart: () => <div data-testid="edit-text" />,
}));

jest.mock('../MemoryArtifacts', () => ({
  __esModule: true,
  default: () => <div data-testid="memory-artifacts" />,
}));

jest.mock('../WebSearch', () => ({
  __esModule: true,
  default: () => <div data-testid="web-search" />,
}));

jest.mock('../RetrievalCall', () => ({
  __esModule: true,
  default: () => <div data-testid="retrieval-call" />,
}));

jest.mock('../AgentHandoff', () => ({
  __esModule: true,
  default: () => <div data-testid="agent-handoff" />,
}));

jest.mock('../CodeAnalyze', () => ({
  __esModule: true,
  default: () => <div data-testid="code-analyze" />,
}));

jest.mock('../Image', () => ({
  __esModule: true,
  default: () => <div data-testid="image" />,
}));

jest.mock('../Container', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('~/utils', () => {
  const actual = jest.requireActual('~/utils');
  return {
    ...actual,
    cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
    logger: { error: jest.fn() },
  };
});

const MCP_DELIMITER = '_mcp_';

const makeMcpToolCall = (id: string, hasOutput = true): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name: `getTinyImage${MCP_DELIMITER}Everything`,
      args: '{}',
      output: hasOutput ? 'image_returned' : '',
    },
  }) as unknown as TMessageContentParts;

const makeMcpToolCallWithoutId = (name: string, hasOutput = true): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      name: `${name}${MCP_DELIMITER}Everything`,
      args: '{}',
      output: hasOutput ? 'image_returned' : '',
    },
  }) as unknown as TMessageContentParts;

const makeTextPart = (text: string): TMessageContentParts =>
  ({ type: ContentTypes.TEXT, text }) as unknown as TMessageContentParts;

const imageAttachment = (toolCallId: string, name = 'tiny.png'): TAttachment =>
  ({
    filename: name,
    filepath: `/files/${name}`,
    width: 16,
    height: 16,
    messageId: 'm1',
    toolCallId,
    conversationId: 'c1',
  }) as unknown as TAttachment;

const renderHistory = (ui: React.ReactElement, queryClient = new QueryClient()) =>
  render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>{children}</RecoilRoot>
      </QueryClientProvider>
    ),
  });

const renderContentParts = (props: React.ComponentProps<typeof ContentParts>) =>
  renderHistory(<ContentParts {...props} />);

const baseProps = {
  messageId: 'msg1',
  isCreatedByUser: false,
  isLast: true,
  isSubmitting: false,
  isLatestMessage: true,
};

describe('ContentParts integration: MCP image hoist and grouping', () => {
  it('groups 2+ MCP tool calls and hoists their attachments outside the collapsible', () => {
    const content = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];
    const attachments = [imageAttachment('t1', 'a.png'), imageAttachment('t2', 'b.png')];

    renderContentParts({
      ...baseProps,
      content,
      attachments,
    });

    const groups = screen.getAllByTestId('attachment-group');
    // One AttachmentGroup hoisted at the group level — inner ToolCalls skip rendering theirs.
    expect(groups).toHaveLength(1);
    expect(groups[0].getAttribute('data-count')).toBe('2');
  });

  it('does not group a single tool call — image renders inline (no hoist)', () => {
    const content = [makeMcpToolCall('t1')];
    const attachments = [imageAttachment('t1', 'a.png')];

    renderContentParts({
      ...baseProps,
      content,
      attachments,
    });

    // Single tool call: AttachmentGroup is rendered by ToolCall, not hoisted.
    const groups = screen.queryAllByTestId('attachment-group');
    expect(groups).toHaveLength(1);
    expect(groups[0].getAttribute('data-count')).toBe('1');
    // No tool group label.
    expect(screen.queryByText(/Used .* tools/)).not.toBeInTheDocument();
  });

  it('hoists attachments from all parts in the group, even mixed image and non-image', () => {
    const fileAtt: TAttachment = {
      filename: 'doc.pdf',
      filepath: '/files/doc.pdf',
      messageId: 'm1',
      toolCallId: 't2',
      conversationId: 'c1',
    } as unknown as TAttachment;

    const content = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];
    const attachments = [imageAttachment('t1', 'a.png'), fileAtt];

    renderContentParts({
      ...baseProps,
      content,
      attachments,
    });

    const groups = screen.getAllByTestId('attachment-group');
    expect(groups).toHaveLength(1);
    // Both image and file are in the hoisted group.
    expect(groups[0].getAttribute('data-count')).toBe('2');
  });

  it('renders no AttachmentGroup when grouped tool calls have no attachments', () => {
    const content = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];

    renderContentParts({
      ...baseProps,
      content,
      attachments: [],
    });

    expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
  });

  it('keeps a manually expanded completed tool group open when its content index shifts', () => {
    const content = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];
    const nextContent = [makeTextPart('streamed preface'), ...content];

    const { rerender } = renderContentParts({ ...baseProps, content });

    const toggle = screen.getByRole('button', { name: 'Used 2 tools' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    rerender(<ContentParts {...baseProps} content={nextContent} />);

    expect(screen.getByRole('button', { name: 'Used 2 tools' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('keeps a running tool group open when an individual tool is expanded before completion', () => {
    const runningContent = [makeMcpToolCall('t1', false), makeMcpToolCall('t2', false)];
    const completedContent = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];

    const { rerender } = renderContentParts({
      ...baseProps,
      isSubmitting: true,
      content: runningContent,
    });

    const toggle = screen.getByRole('button', { name: 'Used 2 tools' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(screen.getAllByTestId('progress-text')[0]);

    rerender(<ContentParts {...baseProps} content={completedContent} />);

    expect(screen.getByRole('button', { name: 'Used 2 tools' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('does not reuse fallback-index expansion state across message ids', () => {
    const content = [makeMcpToolCallWithoutId('first'), makeMcpToolCallWithoutId('second')];

    const { rerender } = renderContentParts({ ...baseProps, content });

    const toggle = screen.getByRole('button', { name: 'Used 2 tools' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    rerender(<ContentParts {...baseProps} messageId="msg2" content={content} />);

    expect(screen.getByRole('button', { name: 'Used 2 tools' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('keeps id-backed expansion state across transient message id changes', () => {
    const content = [makeMcpToolCall('t1'), makeMcpToolCall('t2')];

    const { rerender } = renderContentParts({
      ...baseProps,
      messageId: 'placeholder-msg',
      content,
    });

    const toggle = screen.getByRole('button', { name: 'Used 2 tools' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    rerender(<ContentParts {...baseProps} messageId="server-msg" content={content} />);

    expect(screen.getByRole('button', { name: 'Used 2 tools' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});

describe('ContentParts integration: governed MCP history labels', () => {
  const toolId = 'a'.repeat(64);
  const runtimeToolsKey = [QueryKeys.mcpTools, 'runtime', 'history-user', undefined];
  const dbId = 'b'.repeat(64);
  const servers = { inventory: { dbId, title: 'Inventory' } };
  const status = {
    success: true,
    connectionStatus: { inventory: { connectionState: 'connected', requiresOAuth: false } },
  };
  const eligible: MCPServersResponse = {
    servers: {
      inventory: {
        name: 'inventory',
        icon: '',
        authenticated: true,
        authConfig: [],
        tools: [{ name: 'lookup_stock', pluginKey: `mcp:${dbId}:${toolId}`, description: '' }],
      },
    },
  };
  const withdrawn: MCPServersResponse = { servers: {} };
  const snapshot = (tools: MCPServersResponse) => ({ servers, status, tools, attemptsAtStart: {} });
  const getTools = jest.fn<Promise<MCPServersResponse>, [AbortSignal?]>();
  const mockGet = () =>
    jest.spyOn(request, 'get').mockImplementation((url, config) => {
      if (url === '/api/mcp/servers?view=runtime') return Promise.resolve(servers);
      if (url === '/api/mcp/connection/status?view=runtime') return Promise.resolve(status);
      if (url === '/api/mcp/tools?view=runtime') return getTools(config?.signal as AbortSignal);
      throw new Error(`Unexpected request: ${url}`);
    });

  const toolCall = (id: string): TMessageContentParts => ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      type: ToolCallTypes.TOOL_CALL,
      name: toolId,
      args: '{}',
      output: 'done',
      progress: 1,
    },
  });

  const history = (
    <>
      <ContentParts {...baseProps} content={[toolCall('single')]} />
      <ContentParts {...baseProps} messageId="msg2" content={[toolCall('one'), toolCall('two')]} />
    </>
  );

  const expectLabels = (name: string) => {
    expect(screen.getByTestId('progress-text')).toHaveTextContent(`Completed ${name}`);
    expect(screen.getByRole('button', { name: 'Used 2 tools' })).toHaveTextContent(name);
  };

  beforeEach(() => {
    mockStartupConfig = { governancePilotEnabled: true, governanceMCPExecutionEnabled: true };
    getTools.mockReset().mockResolvedValue(withdrawn);
    mockGet();
  });

  afterEach(() => {
    cleanup();
    mockStartupConfig = { governancePilotEnabled: false };
    focusManager.setFocused(undefined);
    onlineManager.setOnline(undefined);
  });

  it.each(['cached', 'invalidated', 'failed'])(
    'revalidates %s listings when history reopens',
    async (state) => {
      const queryClient = new QueryClient({ logger: { ...console, error: jest.fn() } });
      const get = getTools.mockResolvedValueOnce(eligible);
      const firstVisit = renderHistory(history, queryClient);
      await waitFor(() => expectLabels('lookup stock'));
      firstVisit.unmount();

      if (state === 'invalidated') {
        await invalidateMCPTools(queryClient);
      }
      if (state === 'failed') {
        get.mockRejectedValueOnce(new Error('Policy unavailable'));
      } else {
        get.mockResolvedValueOnce(withdrawn);
      }
      expect(get).toHaveBeenCalledTimes(1);

      renderHistory(history, queryClient);
      expectLabels('MCP tool');
      await waitFor(() => {
        expect(get).toHaveBeenCalledTimes(2);
        expect(queryClient.getQueryState(runtimeToolsKey)?.fetchStatus).toBe('idle');
      });
      expect(get).toHaveBeenLastCalledWith(expect.any(AbortSignal));
      expect(queryClient.getQueryState(runtimeToolsKey)?.status).toBe(
        state === 'failed' ? 'error' : 'success',
      );
      expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(
        snapshot(state === 'failed' ? eligible : withdrawn),
      );
      expectLabels('MCP tool');
    },
  );

  it('abandons an unfinished runtime listing even when a legacy tool remains visible', async () => {
    const queryClient = new QueryClient();
    let completeFirstRead: (data: MCPServersResponse) => void = () => {};
    const firstRead = new Promise<MCPServersResponse>((resolve) => {
      completeFirstRead = resolve;
    });
    const get = getTools.mockReturnValueOnce(firstRead);
    const legacy = (
      <ContentParts {...baseProps} messageId="legacy" content={[makeMcpToolCall('legacy')]} />
    );
    const { rerender } = renderHistory(
      <>
        {legacy}
        {history}
      </>,
      queryClient,
    );
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    rerender(<>{legacy}</>);
    expect(get.mock.calls[0][0]?.aborted).toBe(true);

    rerender(history);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(withdrawn)),
    );
    await act(async () => completeFirstRead(eligible));
    expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(withdrawn));
    expectLabels('MCP tool');
  });

  it('hides names when a refresh fails and restores them after a successful refresh', async () => {
    const queryClient = new QueryClient({ logger: { ...console, error: jest.fn() } });
    const get = getTools.mockResolvedValueOnce(eligible);
    renderHistory(history, queryClient);
    await waitFor(() => expectLabels('lookup stock'));
    get.mockRejectedValueOnce(new Error('Policy unavailable'));

    await act(async () => invalidateMCPTools(queryClient));
    expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(eligible));
    await waitFor(() => expectLabels('MCP tool'));

    get.mockResolvedValueOnce(eligible);
    await act(async () => invalidateMCPTools(queryClient));
    await waitFor(() => expectLabels('lookup stock'));
  });

  it.each(['server metadata', 'connection status'])(
    'requires current %s as well as a positive tool listing',
    async (missing) => {
      const queryClient = new QueryClient();
      getTools.mockResolvedValue(eligible);
      const get = jest.mocked(request.get);
      const baseline = get.getMockImplementation()!;
      renderHistory(history, queryClient);
      await waitFor(() => expectLabels('lookup stock'));

      get.mockImplementation((url, options) => {
        if (missing === 'server metadata' && url === '/api/mcp/servers?view=runtime') {
          return Promise.resolve({});
        }
        if (missing === 'connection status' && url === '/api/mcp/connection/status?view=runtime') {
          return Promise.resolve({
            success: true,
            connectionStatus: {
              inventory: { connectionState: 'disconnected', requiresOAuth: true },
            },
          });
        }
        return baseline(url, options);
      });
      await act(async () => invalidateMCPTools(queryClient));
      expect(queryClient.getQueryState(runtimeToolsKey)?.status).toBe('success');
      await waitFor(() => expectLabels('MCP tool'));

      get.mockImplementation(baseline);
      await act(async () => invalidateMCPTools(queryClient));
      await waitFor(() => expectLabels('lookup stock'));
    },
  );

  it('hides cached names while the refresh is paused offline', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(runtimeToolsKey, snapshot(eligible));
    const get = getTools.mockResolvedValueOnce(eligible);
    onlineManager.setOnline(false);
    renderHistory(history, queryClient);

    expect(queryClient.getQueryState(runtimeToolsKey)?.fetchStatus).toBe('paused');
    expect(get).not.toHaveBeenCalled();
    expectLabels('MCP tool');

    act(() => onlineManager.setOnline(true));
    await waitFor(() => expectLabels('lookup stock'));
  });

  it('revalidates cached history when effects remount in StrictMode', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(runtimeToolsKey, snapshot(eligible));
    const get = getTools;
    renderHistory(<React.StrictMode>{history}</React.StrictMode>, queryClient);

    expectLabels('MCP tool');
    await waitFor(() =>
      expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(withdrawn)),
    );
    expect(get).toHaveBeenCalledTimes(1);
    expectLabels('MCP tool');
  });

  it.each([undefined, {}, { governancePilotEnabled: true }])(
    'uses generic labels when the runtime lookup is gated off (%j)',
    (startupConfig) => {
      mockStartupConfig = startupConfig;
      const queryClient = new QueryClient();
      queryClient.setQueryData(runtimeToolsKey, snapshot(eligible));
      const get = getTools;
      renderHistory(history, queryClient);

      expectLabels('MCP tool');
      expect(get).not.toHaveBeenCalled();
    },
  );

  it('ignores legacy tool keys in a runtime response', async () => {
    const queryClient = new QueryClient();
    const legacyTools: MCPServersResponse = {
      servers: {
        inventory: {
          ...eligible.servers.inventory,
          tools: [
            { name: 'legacy_tool', pluginKey: `legacy_mcp_inventory:${toolId}`, description: '' },
          ],
        },
      },
    };
    getTools.mockResolvedValueOnce(legacyTools);
    renderHistory(history, queryClient);
    await waitFor(() => expect(queryClient.getQueryState(runtimeToolsKey)?.status).toBe('success'));
    expectLabels('MCP tool');
  });

  it.each([
    ['window focus', (active: boolean) => focusManager.setFocused(active)],
    ['network reconnect', (active: boolean) => onlineManager.setOnline(active)],
  ])('revalidates visible history on %s', async (_trigger, setActive) => {
    const queryClient = new QueryClient();
    const get = getTools.mockResolvedValueOnce(eligible);
    renderHistory(history, queryClient);
    await waitFor(() => expectLabels('lookup stock'));
    get.mockResolvedValueOnce(withdrawn);

    act(() => setActive(false));
    act(() => setActive(true));
    await waitFor(() => expectLabels('MCP tool'));
    expect(get).toHaveBeenCalledTimes(2);
  });

  describe.each([false, true])('with cached runtime data = %s', (hasCachedData) => {
    it.each([
      'runtime OAuth revocation',
      'administrator OAuth revocation',
      'server reinitialization',
      'focus',
      'reconnect',
      'another group',
    ])('discards an unfinished listing after %s', async (trigger) => {
      const queryClient = new QueryClient();
      if (hasCachedData) queryClient.setQueryData(runtimeToolsKey, snapshot(eligible));

      let completeOldRead!: (data: MCPServersResponse) => void;
      let completeNewRead!: (data: MCPServersResponse) => void;
      const get = getTools
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              completeOldRead = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              completeNewRead = resolve;
            }),
        );
      const post = jest.spyOn(axios, 'post').mockResolvedValue({ data: { success: true } });
      const { result } = renderHook(
        () => ({
          revokeRuntime: useRevokeMCPAuthorizationMutation(true),
          revokeFromAdmin: useRevokeMCPAuthorizationMutation(),
          reinitialize: useReinitializeMCPServerMutation(true),
        }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
          ),
        },
      );

      const view = (extraGroup = false) => (
        <>
          {history}
          {extraGroup && (
            <ContentParts
              {...baseProps}
              messageId="extra"
              content={[toolCall('three'), toolCall('four')]}
            />
          )}
        </>
      );
      const { rerender } = renderHistory(view(), queryClient);
      await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

      if (trigger === 'runtime OAuth revocation' || trigger === 'administrator OAuth revocation') {
        const isRuntime = trigger === 'runtime OAuth revocation';
        const revoke = isRuntime ? result.current.revokeRuntime : result.current.revokeFromAdmin;
        act(() => revoke.mutate({ serverName: 'inventory' }));
        await waitFor(() =>
          expect(post).toHaveBeenCalledWith(
            isRuntime
              ? '/api/mcp/inventory/oauth/revoke?view=runtime'
              : '/api/mcp/inventory/oauth/revoke',
            undefined,
            expect.any(Object),
          ),
        );
      } else if (trigger === 'server reinitialization') {
        act(() => result.current.reinitialize.mutate('inventory'));
        await waitFor(() => expect(result.current.reinitialize.isSuccess).toBe(true));
      } else if (trigger === 'another group') {
        rerender(view(true));
      } else {
        const setActive =
          trigger === 'focus'
            ? (active: boolean) => focusManager.setFocused(active)
            : (active: boolean) => onlineManager.setOnline(active);
        act(() => setActive(false));
        act(() => setActive(true));
      }

      await act(async () => completeOldRead(eligible));
      expect(screen.queryByText(/lookup stock/)).not.toBeInTheDocument();
      expect(get.mock.calls[0][0]?.aborted).toBe(true);
      expect(get).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('progress-text')).toHaveTextContent('Completed MCP tool');
      for (const summary of screen.getAllByRole('button', { name: 'Used 2 tools' })) {
        expect(summary).toHaveTextContent('MCP tool');
      }

      await act(async () => completeNewRead(withdrawn));
      expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(withdrawn));
      expect(screen.queryByText(/lookup stock/)).not.toBeInTheDocument();
    });
  });

  it('keeps names hidden after two overlapping refreshes and a failed latest lookup', async () => {
    const queryClient = new QueryClient({ logger: { ...console, error: jest.fn() } });
    const get = getTools.mockResolvedValueOnce(eligible);
    renderHistory(history, queryClient);
    await waitFor(() => expectLabels('lookup stock'));

    const outdated: Array<(data: MCPServersResponse) => void> = [];
    get
      .mockImplementationOnce(() => new Promise((resolve) => outdated.push(resolve)))
      .mockImplementationOnce(() => new Promise((resolve) => outdated.push(resolve)))
      .mockRejectedValueOnce(new Error('Policy unavailable'));
    act(() => {
      void invalidateMCPTools(queryClient);
    });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    act(() => {
      void invalidateMCPTools(queryClient);
    });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(3));
    await act(async () => invalidateMCPTools(queryClient));
    await waitFor(() => expectLabels('MCP tool'));

    await act(async () => outdated.forEach((resolve) => resolve(eligible)));
    expect(get.mock.calls[1][0]?.aborted).toBe(true);
    expect(get.mock.calls[2][0]?.aborted).toBe(true);
    expect(queryClient.getQueryState(runtimeToolsKey)?.status).toBe('error');
    expect(queryClient.getQueryData(runtimeToolsKey)).toEqual(snapshot(eligible));
    expectLabels('MCP tool');
  });
});
