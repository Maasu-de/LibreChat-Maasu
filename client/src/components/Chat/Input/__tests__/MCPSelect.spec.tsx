import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import MCPSelect from '../MCPSelect';

const mockToggleServerSelection = jest.fn();
const mockSetMCPValues = jest.fn();

const defaultMcpServerManager = {
  localize: (key: string) => key,
  isPinned: true,
  governedRuntime: false,
  hasUnavailableSelection: false,
  hiddenPendingOAuthServers: [] as string[],
  cancelOAuthFlow: jest.fn(),
  mcpValues: [] as string[],
  placeholderText: 'MCP Servers',
  selectableServers: [
    { serverName: 'server-a', config: { title: 'Server A' } },
    { serverName: 'server-b', config: { title: 'Server B' } },
  ],
  connectionStatus: {},
  isInitializing: () => false,
  getConfigDialogProps: () => null,
  toggleServerSelection: mockToggleServerSelection,
  setMCPValues: mockSetMCPValues,
  getServerStatusIconProps: () => null,
};

let mockCanUseMcp = true;
let mockMcpServerManager = { ...defaultMcpServerManager };

jest.mock('~/Providers', () => ({
  useBadgeRowContext: () => ({
    conversationId: 'test-conv',
    storageContextKey: undefined,
    mcpServerManager: {
      ...mockMcpServerManager,
      menuServers: mockMcpServerManager.selectableServers,
    },
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: { 0: number }) =>
    key === 'com_ui_x_selected' ? `${values?.[0]} selected` : key,
  useHasAccess: () => mockCanUseMcp,
}));

jest.mock('@librechat/client', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const R = require('react');
  return {
    TooltipAnchor: ({
      children,
      render,
    }: {
      children: React.ReactNode;
      render: React.ReactElement;
    }) => R.cloneElement(render, {}, ...(Array.isArray(children) ? children : [children])),
    MCPIcon: ({ className }: { className?: string }) => R.createElement('span', { className }),
    Spinner: ({ className }: { className?: string }) => R.createElement('span', { className }),
  };
});

jest.mock('~/components/MCP/MCPConfigDialog', () => ({
  __esModule: true,
  default: () => null,
}));

describe('MCPSelect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCanUseMcp = true;
    mockMcpServerManager = { ...defaultMcpServerManager };
  });

  it('renders the menu button', () => {
    render(<MCPSelect />);
    expect(screen.getByRole('button', { name: /MCP Servers/i })).toBeInTheDocument();
  });

  it.each([
    [['hidden-server'], 'MCP Servers'],
    [['server-a', 'hidden-server'], 'Server A'],
    [['server-a', 'server-b', 'hidden-server'], '2 selected'],
  ])('labels the badge from menu selections in %j', (mcpValues, label) => {
    mockMcpServerManager = { ...defaultMcpServerManager, mcpValues };
    render(<MCPSelect />);

    expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
  });

  it('lets a governed user select eligible servers without administration permissions', async () => {
    mockCanUseMcp = false;
    mockMcpServerManager = {
      ...defaultMcpServerManager,
      governedRuntime: true,
      isPinned: false,
      selectableServers: [defaultMcpServerManager.selectableServers[0]],
    };
    const user = userEvent.setup();
    render(<MCPSelect />);
    await user.click(screen.getByRole('button', { name: 'MCP Servers' }));
    expect(screen.queryByRole('menuitemcheckbox', { name: /Server B/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitemcheckbox', { name: /Server A/ }));
    expect(mockToggleServerSelection).toHaveBeenCalledWith('server-a');
  });

  it('opens menu on button click and shows server items', async () => {
    const user = userEvent.setup();
    render(<MCPSelect />);

    await user.click(screen.getByRole('button', { name: /MCP Servers/i }));

    const menu = screen.getByRole('menu', { name: /com_ui_mcp_servers/i });
    expect(menu).toBeVisible();
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Server A/i })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitemcheckbox', { name: /Server B/i })).toBeInTheDocument();
  });

  it('clears a retained selection when the governed runtime listing becomes unavailable', async () => {
    mockCanUseMcp = false;
    mockMcpServerManager = {
      ...defaultMcpServerManager,
      governedRuntime: true,
      mcpValues: ['server-a'],
      selectableServers: [defaultMcpServerManager.selectableServers[0]],
    };
    const user = userEvent.setup();
    const { rerender } = render(<MCPSelect />);
    expect(screen.getByRole('button', { name: 'Server A' })).toBeInTheDocument();

    mockMcpServerManager = {
      ...mockMcpServerManager,
      selectableServers: [],
      hasUnavailableSelection: true,
    };
    rerender(<MCPSelect key="unavailable" />);
    await user.click(screen.getByRole('button', { name: 'MCP Servers' }));
    expect(screen.queryByText('Server A')).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'com_ui_mcp_clear_selection' }));
    expect(mockSetMCPValues).toHaveBeenCalledWith([]);
  });

  it('offers to clear the submitted selection even when the selector has no values', async () => {
    mockCanUseMcp = false;
    mockMcpServerManager = {
      ...defaultMcpServerManager,
      governedRuntime: true,
      hasUnavailableSelection: true,
      selectableServers: [],
    };
    const user = userEvent.setup();
    render(<MCPSelect />);
    await user.click(screen.getByRole('button', { name: 'MCP Servers' }));
    expect(screen.queryByRole('menuitemcheckbox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: 'com_ui_mcp_clear_selection' }));
    expect(mockSetMCPValues).toHaveBeenCalledWith([]);
  });

  it('closes menu on Escape', async () => {
    const user = userEvent.setup();
    render(<MCPSelect />);

    await user.click(screen.getByRole('button', { name: /MCP Servers/i }));
    expect(screen.getByRole('menu', { name: /com_ui_mcp_servers/i })).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: /MCP Servers/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('keeps menu open after toggling a server item', async () => {
    const user = userEvent.setup();
    render(<MCPSelect />);

    await user.click(screen.getByRole('button', { name: /MCP Servers/i }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: /Server A/i }));

    expect(mockToggleServerSelection).toHaveBeenCalledWith('server-a');
    expect(screen.getByRole('menu', { name: /com_ui_mcp_servers/i })).toBeVisible();
  });

  it('arrow-key navigation wraps from last item to first', async () => {
    const user = userEvent.setup();
    render(<MCPSelect />);

    await user.click(screen.getByRole('button', { name: /MCP Servers/i }));
    const items = screen.getAllByRole('menuitemcheckbox');
    expect(items).toHaveLength(2);

    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    await user.keyboard('{ArrowDown}');
    expect(items[0]).toHaveFocus();
  });

  it('renders nothing when user lacks MCP access', () => {
    mockCanUseMcp = false;
    const { container } = render(<MCPSelect />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders nothing when selectableServers is empty', () => {
    mockMcpServerManager = { ...defaultMcpServerManager, selectableServers: [] };
    const { container } = render(<MCPSelect />);
    expect(container.firstChild).toBeNull();
  });

  it.each([[], ['hidden-server']].map((mcpValues) => ({ mcpValues })))(
    'hides the unpinned badge when no selected server is offered by the menu ($mcpValues)',
    ({ mcpValues }) => {
      mockMcpServerManager = { ...defaultMcpServerManager, isPinned: false, mcpValues };
      const { container } = render(<MCPSelect />);
      expect(container.firstChild).toBeNull();
    },
  );
});
