import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Tools, Constants, ContentTypes, dataService } from 'librechat-data-provider';
import type { TAttachment, TMessageContentParts } from 'librechat-data-provider';
import type { MCPCallStatus } from 'librechat-data-provider';
import { useRuntimeMCPEligibility } from '~/data-provider/MCP/eligibility';
import { scheduleMessageContentLayoutReconcile } from '~/hooks';
import ToolCallGroup from '../ToolCallGroup';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getPendingMCPApproval: jest.fn() },
  };
});

jest.mock('~/hooks/AuthContext', () => ({
  AuthContext: jest.requireActual('react').createContext({ user: { id: 'caller' } }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string>) => {
    if (key === 'com_ui_used_n_tools') {
      return `Used ${values?.[0]} tools`;
    }
    if (key === 'com_ui_mcp_tool_group_incomplete') {
      return `${values?.[0]} tool calls · ${values?.[1]} did not complete`;
    }
    if (key === 'com_ui_mcp_tool_group_pending') return `${values?.[0]} tool calls`;
    if (key === 'com_ui_via_server') {
      return `via ${values?.[0]}`;
    }
    if (key === 'com_ui_tool_name_mcp') return 'MCP tool';
    return key;
  },
  useExpandCollapse: (isExpanded: boolean) => ({
    style: {
      display: 'grid',
      gridTemplateRows: isExpanded ? '1fr' : '0fr',
    },
    ref: { current: null },
  }),
  scheduleMessageContentLayoutReconcile: jest.fn(() => jest.fn()),
}));

jest.mock('~/data-provider/MCP/eligibility', () => ({
  ...jest.requireActual('~/data-provider/MCP/eligibility'),
  useRuntimeMCPEligibility: jest.fn(() => ({})),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { governancePilotEnabled: true, governanceMCPExecutionEnabled: true },
  }),
}));

jest.mock('~/hooks/MCP', () => ({
  useMCPIconMap: () => new Map(),
}));

jest.mock('../ToolOutput', () => ({
  StackedToolIcons: ({ toolNames }: { toolNames: string[] }) => (
    <span data-testid="stacked-icons" data-tool-names={toolNames.join(',')} />
  ),
  getMCPServerName: () => '',
}));

jest.mock('lucide-react', () => ({
  ChevronDown: () => <span>{'chevron'}</span>,
  Users: () => <span>{'users'}</span>,
}));

jest.mock('~/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
  getToolDisplayLabel: (name: string) =>
    ['execute_code', 'bash_tool', 'run_tools_with_code', 'run_tools_with_bash'].includes(name)
      ? 'Code'
      : name,
}));

jest.mock('../Parts', () => ({
  AttachmentGroup: ({ attachments }: { attachments?: TAttachment[] }) => (
    <div data-testid="attachment-group" data-count={attachments?.length ?? 0} />
  ),
}));

const makePart = (
  id: string,
  output = 'done',
  name = 'fetch_image',
  args: string | Record<string, unknown> = '{}',
  status?: MCPCallStatus,
): TMessageContentParts =>
  ({
    type: ContentTypes.TOOL_CALL,
    [ContentTypes.TOOL_CALL]: {
      id,
      name,
      args,
      output,
      governedMCP: status && { operationId: id, status, arguments: '{}' },
    },
  }) as unknown as TMessageContentParts;

const imageAttachment: TAttachment = {
  filename: 'foo.png',
  filepath: '/files/foo.png',
  width: 128,
  height: 128,
  messageId: 'm1',
  toolCallId: 't1',
  conversationId: 'c1',
} as unknown as TAttachment;

const fileAttachment: TAttachment = {
  filename: 'bar.pdf',
  filepath: '/files/bar.pdf',
  messageId: 'm1',
  toolCallId: 't2',
  conversationId: 'c1',
} as unknown as TAttachment;

const renderGroup = (props: React.ComponentProps<typeof ToolCallGroup>) => {
  const queryClient = new QueryClient();
  const Wrapper = ({ children }: React.PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>{children}</RecoilRoot>
    </QueryClientProvider>
  );
  return render(<ToolCallGroup {...props} />, { wrapper: Wrapper });
};

const mockScheduleMessageContentLayoutReconcile =
  scheduleMessageContentLayoutReconcile as jest.Mock;

describe('ToolCallGroup image hoisting', () => {
  const parts = [
    { part: makePart('t1'), idx: 0 },
    { part: makePart('t2'), idx: 1 },
  ];

  const baseProps = {
    parts,
    isSubmitting: false,
    isLast: false,
    lastContentIdx: 1,
    renderPart: (_p: TMessageContentParts, idx: number) => (
      <div data-testid={`inner-${idx}`} key={idx}>
        {'inner'}
      </div>
    ),
  } satisfies React.ComponentProps<typeof ToolCallGroup>;

  beforeEach(() => {
    mockScheduleMessageContentLayoutReconcile.mockClear();
  });

  it('summarizes pending and rejected calls without counting them as executions', () => {
    const name = 'a'.repeat(64);
    const pending = { part: makePart('pending', '', name, '{}', 'PENDING'), idx: 0 };
    const completed = { part: makePart('done', 'records', name, '{}', 'SUCCEEDED'), idx: 1 };
    const { rerender } = renderGroup({
      ...baseProps,
      parts: [pending, completed],
      isSubmitting: true,
    });
    expect(screen.getByRole('button', { name: '2 tool calls' })).toBeInTheDocument();
    const rejected = {
      part: makePart('pending', '{"status":"REJECTED"}', name, '{}', 'REJECTED'),
      idx: 0,
    };
    rerender(<ToolCallGroup {...baseProps} parts={[rejected, completed]} />);
    const summary = screen.getByRole('button', { name: '2 tool calls · 1 did not complete' });
    fireEvent.click(summary);
    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
  });

  it('counts a polled outcome before its sibling receives tool output', async () => {
    const lookup = jest
      .mocked(dataService.getPendingMCPApproval)
      .mockImplementation(async (location) =>
        location.toolCallId === 'expired'
          ? {
              approval: null,
              operation: { status: 'EXPIRED', operationId: 'expired', arguments: '{}' },
            }
          : { approval: null },
      );
    try {
      const name = 'a'.repeat(64);
      renderGroup({
        ...baseProps,
        messageId: 'assistant',
        conversationId: 'conversation',
        parts: [
          { part: makePart('expired', '', name, '{}', 'PENDING'), idx: 0 },
          { part: makePart('pending', '', name, '{}', 'PENDING'), idx: 1 },
        ],
        isSubmitting: true,
      });
      expect(
        await screen.findByRole('button', { name: '2 tool calls · 1 did not complete' }),
      ).toHaveAttribute('aria-expanded', 'true');
      expect(lookup).toHaveBeenCalledWith({
        conversationId: 'conversation',
        messageId: 'assistant',
        toolCallId: 'pending',
      });
    } finally {
      lookup.mockReset();
    }
  });

  it.each(['tool_call', 'function'])(
    'counts status-shaped legacy %s output as an execution',
    (type) => {
      const name = 'a'.repeat(64);
      const output = '{"status":"DENIED"}';
      const legacy =
        type === 'tool_call'
          ? makePart('legacy', output, name)
          : ({
              type: ContentTypes.TOOL_CALL,
              tool_call: {
                id: 'legacy',
                type: 'function',
                function: { name, arguments: '{}', output },
              },
            } as TMessageContentParts);
      renderGroup({ ...baseProps, parts: [{ part: legacy, idx: 0 }, parts[1]] });
      expect(screen.getByRole('button', { name: 'Used 2 tools' })).toBeInTheDocument();
    },
  );

  it('shows names or fallback labels for governed MCP tools in a collapsed group', () => {
    const listed = 'a'.repeat(64);
    const unlisted = 'b'.repeat(64);
    (useRuntimeMCPEligibility as jest.Mock).mockReturnValue({
      current: {
        servers: { inventory: { dbId: 'inventory' } },
        status: { connectionStatus: { inventory: { connectionState: 'connected' } } },
        tools: {
          servers: {
            inventory: {
              authenticated: true,
              tools: [{ name: 'lookup_stock', pluginKey: `mcp:inventory:${listed}` }],
            },
          },
        },
      },
    });
    renderGroup({
      ...baseProps,
      parts: [
        { part: makePart('t1', 'done', listed), idx: 0 },
        { part: makePart('t2', 'done', unlisted), idx: 1 },
      ],
    });

    const header = screen.getByRole('button', { name: 'Used 2 tools' });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent('lookup stock, MCP tool');
    expect(header).not.toHaveTextContent(listed);
    expect(header).not.toHaveTextContent(unlisted);
  });

  it('renders an AttachmentGroup outside the collapsible container with all attachments', () => {
    renderGroup({
      ...baseProps,
      groupAttachments: [imageAttachment, fileAttachment],
    });

    const group = screen.getByTestId('attachment-group');
    expect(group).toBeInTheDocument();
    expect(group.getAttribute('data-count')).toBe('2');
  });

  it('hoists non-image attachments so they survive collapse', () => {
    renderGroup({
      ...baseProps,
      groupAttachments: [fileAttachment],
    });

    const group = screen.getByTestId('attachment-group');
    expect(group).toBeInTheDocument();
    expect(group.getAttribute('data-count')).toBe('1');
  });

  it('does not render an AttachmentGroup when there are no group attachments', () => {
    renderGroup(baseProps);
    expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
  });

  it('does not reconcile layout for an initially collapsed completed group', () => {
    renderGroup(baseProps);
    expect(mockScheduleMessageContentLayoutReconcile).not.toHaveBeenCalled();
  });

  it('does not render tool bodies for an initially collapsed large completed group', () => {
    const largeParts = Array.from({ length: 59 }, (_, idx) => ({
      part: makePart(`t${idx}`),
      idx,
    }));
    const renderPart = jest.fn((_p: TMessageContentParts, idx: number) => (
      <div data-testid={`inner-${idx}`} key={idx}>
        {'inner'}
      </div>
    ));

    renderGroup({
      ...baseProps,
      parts: largeParts,
      lastContentIdx: largeParts.length - 1,
      renderPart,
    });

    expect(screen.getByRole('button', { name: 'Used 59 tools' })).toBeInTheDocument();
    expect(renderPart).not.toHaveBeenCalled();
    expect(screen.queryByTestId('inner-0')).not.toBeInTheDocument();
  });

  it('mounts tool bodies when a collapsed group is expanded', () => {
    renderGroup(baseProps);

    fireEvent.click(screen.getByRole('button', { name: 'Used 2 tools' }));

    expect(screen.getByTestId('inner-0')).toBeInTheDocument();
    expect(screen.getByTestId('inner-1')).toBeInTheDocument();
  });

  it('unmounts tool bodies after a collapsed group finishes transitioning', () => {
    renderGroup(baseProps);

    const button = screen.getByRole('button', { name: 'Used 2 tools' });
    const collapsible = button.nextElementSibling as HTMLElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.getByTestId('inner-0')).toBeInTheDocument();

    fireEvent.transitionEnd(collapsible);

    expect(screen.queryByTestId('inner-0')).not.toBeInTheDocument();
  });

  it('reconciles layout after the group collapses from an expanded state', async () => {
    renderGroup(baseProps);

    fireEvent.click(screen.getByRole('button', { name: 'Used 2 tools' }));
    expect(mockScheduleMessageContentLayoutReconcile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Used 2 tools' }));

    await waitFor(() => {
      expect(mockScheduleMessageContentLayoutReconcile).toHaveBeenCalledTimes(1);
    });
  });

  it('renders the image AttachmentGroup as a sibling of the collapsible panel, not a child', () => {
    const { container } = renderGroup({
      ...baseProps,
      groupAttachments: [imageAttachment],
    });

    const outer = container.firstChild as HTMLElement;
    const attachmentGroup = screen.getByTestId('attachment-group');
    expect(attachmentGroup.parentElement).toBe(outer);

    const collapsible = outer.querySelector('[style]');
    expect(collapsible?.contains(attachmentGroup)).toBe(false);
  });

  it('summarizes mixed bash PTC and bash_tool calls as one Code tool family', () => {
    renderGroup({
      ...baseProps,
      parts: [
        {
          part: makePart('t1', 'ptc done', Constants.PROGRAMMATIC_TOOL_CALLING, {
            code: 'echo via ptc',
          }),
          idx: 0,
        },
        {
          part: makePart('t2', 'bash done', Tools.bash_tool, {
            command: 'echo via bash',
          }),
          idx: 1,
        },
      ],
    });

    expect(screen.getByText('— Code')).toBeInTheDocument();
    expect(screen.queryByText(/Code, bash_tool/)).not.toBeInTheDocument();
    expect(screen.getByTestId('stacked-icons')).toHaveAttribute(
      'data-tool-names',
      'bash_tool,bash_tool',
    );
  });
});
