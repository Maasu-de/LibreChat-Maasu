import React from 'react';
import { RecoilRoot } from 'recoil';
import { Tools, Constants } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, fireEvent } from '@testing-library/react';
import { useRuntimeMCPEligibility } from '~/data-provider/MCP/eligibility';
import { useMCPApproval } from '~/data-provider/MCP/approvals';
import translations from '~/locales/en/translation.json';
import { useGetStartupConfig } from '~/data-provider';
import ToolCall from '../ToolCall';

// Mock dependencies
jest.mock('~/hooks/AuthContext', () => ({
  AuthContext: jest.requireActual('react').createContext({ user: { id: 'caller' } }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'caller' } }),
  useLocalize: () => {
    const localize = jest.requireActual('~/hooks/useLocalize').default();
    return (key: string, values?: any) => {
      const translations: Record<string, string> = {
        com_assistants_function_use: `Used ${values?.[0]}`,
        com_assistants_completed_function: `Completed ${values?.[0]}`,
        com_assistants_completed_action: `Completed action on ${values?.[0]}`,
        com_assistants_running_var: `Running ${values?.[0]}`,
        com_assistants_running_action: 'Running action',
        com_ui_sign_in_to_domain: `Sign in to ${values?.[0]}`,
        com_ui_cancelled: 'Cancelled',
        com_ui_requires_auth: 'Requires authentication',
        com_assistants_allow_sites_you_trust: 'Only allow sites you trust',
        com_ui_via_server: `via ${values?.[0]}`,
        com_ui_tool_failed: 'failed',
        com_ui_tool_name_mcp: 'MCP tool',
      };
      if (key === 'com_ui_mcp_tool_execution_unavailable') {
        return localize(key, values);
      }
      return translations[key] || key;
    };
  },
  useProgress: (initialProgress: number) => (initialProgress >= 1 ? 1 : initialProgress),
  useExpandCollapse: (isExpanded: boolean) => ({
    style: {
      display: 'grid',
      gridTemplateRows: isExpanded ? '1fr' : '0fr',
      opacity: isExpanded ? 1 : 0,
    },
    ref: { current: null },
  }),
}));

jest.mock('~/data-provider/MCP/approvals', () => ({ useMCPApproval: jest.fn() }));

jest.mock('~/hooks/MCP', () => ({
  useMCPIconMap: () => new Map(),
}));

jest.mock('~/data-provider/MCP/eligibility', () => ({
  ...jest.requireActual('~/data-provider/MCP/eligibility'),
  useRuntimeMCPEligibility: jest.fn(() => ({})),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: jest.fn(),
}));

jest.mock('~/components/Chat/Messages/Content/MessageContent', () => ({
  __esModule: true,
  default: ({ content }: { content: string }) => <div data-testid="message-content">{content}</div>,
}));

jest.mock('../ToolCallInfo', () => ({
  __esModule: true,
  default: ({ attachments, ...props }: any) => (
    <div data-testid="tool-call-info" data-attachments={JSON.stringify(attachments)}>
      {JSON.stringify(props)}
    </div>
  ),
}));

jest.mock('../ProgressText', () => ({
  __esModule: true,
  default: ({
    onClick,
    inProgressText,
    finishedText,
    subtitle,
  }: {
    onClick?: () => void;
    inProgressText?: string;
    finishedText?: string;
    subtitle?: string;
  }) => (
    <div data-testid="progress-text" onClick={onClick}>
      {finishedText || inProgressText}
      {subtitle && <span data-testid="subtitle">{subtitle}</span>}
    </div>
  ),
}));

jest.mock('../Parts', () => ({
  AttachmentGroup: ({ attachments }: any) => (
    <div data-testid="attachment-group">{JSON.stringify(attachments)}</div>
  ),
}));

jest.mock('@librechat/client', () => ({
  Button: ({ children, onClick, ...props }: any) => (
    <button onClick={onClick} {...props}>
      {children}
    </button>
  ),
}));

jest.mock('lucide-react', () => ({
  ChevronDown: () => <span>{'ChevronDown'}</span>,
  ChevronUp: () => <span>{'ChevronUp'}</span>,
  TriangleAlert: () => <span>{'TriangleAlert'}</span>,
}));

jest.mock('~/utils', () => ({
  logger: {
    error: jest.fn(),
  },
  cn: (...classes: any[]) => classes.filter(Boolean).join(' '),
}));

describe('ToolCall', () => {
  const mockProps = {
    args: '{"test": "input"}',
    name: 'testFunction',
    output: 'Test output',
    initialProgress: 1,
    isSubmitting: false,
  };

  const renderWithRecoil = (component: React.ReactElement) => {
    const queryClient = new QueryClient();
    return render(<RecoilRoot>{component}</RecoilRoot>, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (useGetStartupConfig as jest.Mock).mockReturnValue({ data: {} });
    (useRuntimeMCPEligibility as jest.Mock).mockReturnValue({});
  });

  describe('governed MCP tool labels', () => {
    it.each([
      ['REJECTED', 'MCP_ARGUMENTS', 'com_ui_mcp_tool_rejected'],
      ['EXPIRED', 'MCP_ARGUMENTS', 'com_ui_mcp_tool_expired'],
      ['CANCELLED', 'MCP_ARGUMENTS', 'com_ui_mcp_tool_cancelled'],
      ['INVALID', 'MCP_ARGUMENTS', 'com_ui_mcp_tool_invalid'],
      ['REJECTED', 'MCP_RESULT', 'com_ui_mcp_result_withheld'],
    ] as const)(
      'renders a polled %s %s outcome without waiting for tool output',
      (status, stage, label) => {
        jest.mocked(useMCPApproval).mockReturnValue({
          approval: undefined,
          operation: { operationId: 'waiting-step', status, stage, arguments: '{}' },
          resolve: {} as ReturnType<typeof useMCPApproval>['resolve'],
        });
        renderWithRecoil(
          <ToolCall
            {...mockProps}
            name={'a'.repeat(64)}
            operation={{ operationId: 'waiting-step', status: 'PENDING', arguments: '{}' }}
            output=""
            initialProgress={0.1}
            isSubmitting
          />,
        );
        expect(screen.getByTestId('progress-text')).toHaveTextContent(label);
        expect(screen.getByText(label, { selector: '.sr-only' })).toBeInTheDocument();
        expect(screen.queryByText('Running MCP tool', { exact: true })).not.toBeInTheDocument();
      },
    );

    const toolId = 'a'.repeat(64);
    const enableGovernedMCP = () => {
      (useGetStartupConfig as jest.Mock).mockReturnValue({
        data: { governancePilotEnabled: true, governanceMCPExecutionEnabled: true },
      });
    };

    it('renders the tool name from the current runtime listing', () => {
      enableGovernedMCP();
      (useRuntimeMCPEligibility as jest.Mock).mockReturnValue({
        current: {
          servers: { inventory: { dbId: 'inventory' } },
          status: { connectionStatus: { inventory: { connectionState: 'connected' } } },
          tools: {
            servers: {
              inventory: {
                authenticated: true,
                tools: [{ name: 'lookup_stock', pluginKey: `mcp:inventory:${toolId}` }],
              },
            },
          },
        },
      });

      renderWithRecoil(<ToolCall {...mockProps} name={toolId} />);

      expect(useRuntimeMCPEligibility).toHaveBeenCalledWith(
        expect.objectContaining({ user: { id: 'caller' }, enabled: true }),
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent('Completed lookup stock');
      expect(screen.queryByText(new RegExp(toolId))).toBeNull();
    });

    it('uses a generic label when the tool is absent from the runtime listing', () => {
      enableGovernedMCP();
      (useRuntimeMCPEligibility as jest.Mock).mockReturnValue({
        current: { servers: {} },
      });

      renderWithRecoil(<ToolCall {...mockProps} name={toolId} />);

      expect(screen.getByTestId('progress-text')).toHaveTextContent('Completed MCP tool');
      expect(screen.queryByText(new RegExp(toolId))).toBeNull();
    });

    it.each([
      ['REJECTED', 'com_ui_mcp_tool_rejected'],
      ['EXPIRED', 'com_ui_mcp_tool_expired'],
      ['INVALID', 'com_ui_mcp_tool_invalid'],
      ['CANCELLED', 'com_ui_mcp_tool_cancelled'],
      ['UNSUPPORTED', 'com_ui_mcp_tool_unsupported'],
      ['DENIED', 'com_ui_mcp_tool_denied'],
      ['UNAVAILABLE', 'com_ui_mcp_tool_execution_unavailable'],
      ['NOT_EXECUTED', 'com_ui_mcp_tool_not_executed'],
      ['FAILED', 'com_ui_mcp_tool_failed'],
      ['OUTCOME_UNKNOWN', 'com_ui_mcp_tool_outcome_unknown'],
    ] as const)('reports %s in live and saved tool details', (status, label) => {
      enableGovernedMCP();
      const output = JSON.stringify({ status });
      const { rerender } = renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={toolId}
          output={output}
          operation={{ operationId: 'call', status, arguments: '{}' }}
          initialProgress={0.3}
          isSubmitting
        />,
      );
      expect(translations[label]).toContain('{{0}}');
      const renderedLabel =
        status === 'UNAVAILABLE' ? 'Could not verify access to MCP tool' : label;
      expect(screen.getByTestId('progress-text')).toHaveTextContent(renderedLabel);
      expect(screen.getByText(renderedLabel, { selector: '[aria-live]' })).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('progress-text'));
      expect(screen.getByTestId('tool-call-info')).toHaveTextContent(status);
      rerender(
        <RecoilRoot>
          <ToolCall
            {...mockProps}
            name={toolId}
            output={output}
            operation={{ operationId: 'call', status, arguments: '{}' }}
          />
        </RecoilRoot>,
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent(renderedLabel);
      rerender(
        <RecoilRoot>
          <ToolCall {...mockProps} name={toolId} output={output} />
        </RecoilRoot>,
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent('Completed MCP tool');
    });

    it('shows a withheld model result and keeps status-shaped provider content as execution output', () => {
      enableGovernedMCP();
      const { rerender } = renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={toolId}
          output='{"status":"REJECTED","stage":"MCP_RESULT"}'
          operation={{
            operationId: 'call',
            status: 'REJECTED',
            stage: 'MCP_RESULT',
            arguments: '{}',
          }}
        />,
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent('com_ui_mcp_result_withheld');
      rerender(
        <RecoilRoot>
          <ToolCall
            {...mockProps}
            name={toolId}
            output='{"status":"DENIED"}'
            operation={{ operationId: 'call', status: 'SUCCEEDED', arguments: '{}' }}
          />
        </RecoilRoot>,
      );
      expect(screen.getByTestId('progress-text')).toHaveTextContent('com_ui_mcp_tool_completed');
    });
  });

  describe('attachments prop passing', () => {
    it('should pass attachments to ToolCallInfo when provided', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg123',
          toolCallId: 'tool456',
          conversationId: 'conv789',
          [Tools.ui_resources]: {
            '0': { type: 'button', label: 'Click me' },
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={attachments as any} />);

      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      expect(toolCallInfo).toBeInTheDocument();

      const attachmentsData = toolCallInfo.getAttribute('data-attachments');
      expect(attachmentsData).toBe(JSON.stringify(attachments));
    });

    it('should pass empty array when no attachments', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const attachmentsData = toolCallInfo.getAttribute('data-attachments');
      expect(attachmentsData).toBeNull(); // JSON.stringify(undefined) returns undefined, so attribute is not set
    });

    it('should pass multiple attachments of different types', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg1',
          toolCallId: 'tool1',
          conversationId: 'conv1',
          [Tools.ui_resources]: {
            '0': { type: 'form', fields: [] },
          },
        },
        {
          type: Tools.web_search,
          messageId: 'msg2',
          toolCallId: 'tool2',
          conversationId: 'conv2',
          [Tools.web_search]: {
            results: ['result1', 'result2'],
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={attachments as any} />);

      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const attachmentsData = toolCallInfo.getAttribute('data-attachments');
      expect(JSON.parse(attachmentsData!)).toEqual(attachments);
    });
  });

  describe('attachment group rendering', () => {
    it('should render AttachmentGroup when attachments are provided', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg123',
          toolCallId: 'tool456',
          conversationId: 'conv789',
          [Tools.ui_resources]: {
            '0': { type: 'chart', data: [] },
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={attachments as any} />);

      const attachmentGroup = screen.getByTestId('attachment-group');
      expect(attachmentGroup).toBeInTheDocument();
      expect(attachmentGroup.textContent).toBe(JSON.stringify(attachments));
    });

    it('should not render AttachmentGroup when no attachments', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should not render AttachmentGroup when attachments is empty array', () => {
      renderWithRecoil(<ToolCall {...mockProps} attachments={[]} />);

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should not render AttachmentGroup when hideAttachments is true (grouped path)', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg-hide',
          toolCallId: 'tool-hide',
          conversationId: 'conv-hide',
          [Tools.ui_resources]: { '0': { type: 'chart', data: [] } },
        },
      ];

      renderWithRecoil(
        <ToolCall {...mockProps} attachments={attachments as any} hideAttachments />,
      );

      expect(screen.queryByTestId('attachment-group')).not.toBeInTheDocument();
    });

    it('should render AttachmentGroup when hideAttachments is false explicitly', () => {
      const attachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg-show',
          toolCallId: 'tool-show',
          conversationId: 'conv-show',
          [Tools.ui_resources]: { '0': { type: 'chart', data: [] } },
        },
      ];

      renderWithRecoil(
        <ToolCall {...mockProps} attachments={attachments as any} hideAttachments={false} />,
      );

      expect(screen.getByTestId('attachment-group')).toBeInTheDocument();
    });
  });

  describe('tool call info visibility', () => {
    it('should toggle tool call info expand/collapse when clicking header', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      // ToolCallInfo is always in the DOM (CSS expand/collapse), but initially collapsed
      const toolCallInfo = screen.getByTestId('tool-call-info');
      expect(toolCallInfo).toBeInTheDocument();

      // The expand wrapper starts collapsed (showInfo=false, autoExpand=false)
      const expandWrapper = toolCallInfo.closest('[style]')?.parentElement;
      expect(expandWrapper).toBeDefined();

      // Click to expand
      fireEvent.click(screen.getByTestId('progress-text'));
      expect(screen.getByTestId('tool-call-info')).toBeInTheDocument();
    });

    it('should pass input and output props to ToolCallInfo', () => {
      renderWithRecoil(<ToolCall {...mockProps} />);

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);

      expect(props.input).toBe('{"test": "input"}');
      expect(props.output).toBe('Test output');
    });
  });

  describe('authentication flow', () => {
    it('should show sign-in button when auth URL is provided', () => {
      const originalOpen = window.open;
      window.open = jest.fn();

      renderWithRecoil(
        <ToolCall
          {...mockProps}
          initialProgress={0.5} // Less than 1 so it's not complete
          auth="https://auth.example.com"
          isSubmitting={true} // Should be submitting for auth to show
        />,
      );

      const signInButton = screen.getByText('Sign in to auth.example.com');
      expect(signInButton).toBeInTheDocument();

      fireEvent.click(signInButton);
      expect(window.open).toHaveBeenCalledWith(
        'https://auth.example.com',
        '_blank',
        'noopener,noreferrer',
      );

      window.open = originalOpen;
    });

    it('should not show auth section when cancelled', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          auth="https://auth.example.com"
          initialProgress={0.5}
          isSubmitting={false} // Not submitting + progress < 1 = cancelled
        />,
      );

      expect(screen.queryByText('Sign in to auth.example.com')).not.toBeInTheDocument();
    });

    it('should not show auth section when progress is complete', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          auth="https://auth.example.com"
          initialProgress={1}
          isSubmitting={false}
        />,
      );

      expect(screen.queryByText('Sign in to auth.example.com')).not.toBeInTheDocument();
    });
  });

  describe('edge cases', () => {
    it('should handle undefined args', () => {
      renderWithRecoil(<ToolCall {...mockProps} args={undefined as any} />);

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);
      expect(props.input).toBe('');
    });

    it('should handle null output', () => {
      renderWithRecoil(<ToolCall {...mockProps} output={null} />);

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const props = JSON.parse(toolCallInfo.textContent!);
      expect(props.output).toBeNull();
    });

    it('should handle simple function name without domain', () => {
      renderWithRecoil(<ToolCall {...mockProps} name="simpleName" />);

      const toolCallInfo = screen.getByTestId('tool-call-info');
      expect(toolCallInfo).toBeInTheDocument();
    });

    it('should handle complex nested attachments', () => {
      const complexAttachments = [
        {
          type: Tools.ui_resources,
          messageId: 'msg123',
          toolCallId: 'tool456',
          conversationId: 'conv789',
          [Tools.ui_resources]: {
            '0': {
              type: 'nested',
              data: {
                deep: {
                  value: 'test',
                  array: [1, 2, 3],
                  object: { key: 'value' },
                },
              },
            },
          },
        },
      ];

      renderWithRecoil(<ToolCall {...mockProps} attachments={complexAttachments as any} />);

      fireEvent.click(screen.getByTestId('progress-text'));

      const toolCallInfo = screen.getByTestId('tool-call-info');
      const attachmentsData = toolCallInfo.getAttribute('data-attachments');
      expect(JSON.parse(attachmentsData!)).toEqual(complexAttachments);

      const attachmentGroup = screen.getByTestId('attachment-group');
      expect(JSON.parse(attachmentGroup.textContent!)).toEqual(complexAttachments);
    });
  });

  describe('MCP OAuth detection', () => {
    const d = Constants.mcp_delimiter;

    it('should detect MCP OAuth from delimiter in tool-call name', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe('via my-server');
    });

    it('should preserve full server name when it contains the delimiter substring', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}foo${d}bar`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe(`via foo${d}bar`);
    });

    it('should display server name (not "oauth") as function_name for OAuth tool calls', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={1}
          isSubmitting={false}
          output="done"
          auth="https://auth.example.com"
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Completed my-server');
      expect(progressText.textContent).not.toContain('Completed oauth');
    });

    it('should display server name even when auth is cleared (post-completion)', () => {
      // After OAuth completes, createOAuthEnd re-emits the toolCall without auth.
      // The display should still show the server name, not literal "oauth".
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}my-server`}
          initialProgress={1}
          isSubmitting={false}
          output="done"
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Completed my-server');
      expect(progressText.textContent).not.toContain('Completed oauth');
    });

    it('should fallback to auth URL redirect_uri when name lacks delimiter', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/mcp/my-server/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="bare_name"
          initialProgress={0.5}
          isSubmitting={true}
          auth={authUrl}
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe('via my-server');
    });

    it('should display server name (not raw tool-call ID) in fallback path finished text', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/mcp/my-server/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="bare_name"
          initialProgress={1}
          isSubmitting={false}
          output="done"
          auth={authUrl}
        />,
      );
      const progressText = screen.getByTestId('progress-text');
      expect(progressText.textContent).toContain('Completed my-server');
      expect(progressText.textContent).not.toContain('bare_name');
    });

    it('should show normalized server name when it contains _mcp_ after prefixing', () => {
      // Server named oauth@mcp@server normalizes to oauth_mcp_server,
      // gets prefixed to oauth_mcp_oauth_mcp_server. Client parses:
      // func="oauth", server="oauth_mcp_server". Visually awkward but
      // semantically correct — the normalized name IS oauth_mcp_server.
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name={`oauth${d}oauth${d}server`}
          initialProgress={0.5}
          isSubmitting={true}
          auth="https://auth.example.com"
        />,
      );
      const subtitle = screen.getByTestId('subtitle');
      expect(subtitle.textContent).toBe(`via oauth${d}server`);
    });

    it('should not misidentify non-MCP action auth as MCP via fallback', () => {
      const authUrl =
        'https://oauth.example.com/authorize?redirect_uri=' +
        encodeURIComponent('https://app.example.com/api/actions/xyz/oauth/callback');
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          name="action_name"
          initialProgress={0.5}
          isSubmitting={true}
          auth={authUrl}
        />,
      );
      expect(screen.queryByTestId('subtitle')).not.toBeInTheDocument();
    });
  });

  describe('A11Y-04: screen reader status announcements', () => {
    it('includes sr-only aria-live region for status announcements', () => {
      renderWithRecoil(
        <ToolCall
          {...mockProps}
          initialProgress={1}
          isSubmitting={false}
          name="test_func"
          output="result"
        />,
      );

      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion).not.toBeNull();
      expect(liveRegion!.className).toContain('sr-only');
    });
  });
});
