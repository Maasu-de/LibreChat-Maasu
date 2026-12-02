import 'test/matchMedia.mock';
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@librechat/client';
import { getMCPAdministrationHost, SystemRoles } from 'librechat-data-provider';
import MCPConnections from '../MCPConnections';

let mockRole: string = SystemRoles.GOVERNANCE_ADMIN;
let mockAuthenticated = true;
let mockGoverned = true;
let mockStartupConfigLoaded = true;
let mockStartupUnavailable = false;
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  getMCPAdministrationHost: jest.fn(() => null),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ isAuthenticated: mockAuthenticated, user: { role: mockRole } }),
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  useGatewaySessionWatch: jest.fn(),
  useGetStartupConfig: () => ({
    data: mockStartupConfigLoaded ? { governancePilotEnabled: mockGoverned } : undefined,
    isError: mockStartupUnavailable,
  }),
}));

jest.mock('~/components/SidePanel/MCPBuilder/MCPBuilderPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="mcp-management" />,
}));

function mockEmbeddedHost() {
  jest.mocked(getMCPAdministrationHost).mockReturnValue({
    location: {
      origin: window.location.origin,
      pathname: '/admin/mcp-connections',
      assign: jest.fn(),
    },
    document: { dispatchEvent: jest.fn() },
    top: null,
  });
}

describe('standalone MCP administration', () => {
  beforeEach(() => {
    mockAuthenticated = true;
    mockGoverned = true;
    mockStartupConfigLoaded = true;
    mockStartupUnavailable = false;
    localStorage.clear();
    jest.mocked(getMCPAdministrationHost).mockReturnValue(null);
    mockRole = SystemRoles.GOVERNANCE_ADMIN;
  });

  afterEach(() => {
    document.cookie = 'aimo-theme=; Path=/; Max-Age=0';
    jest.restoreAllMocks();
  });

  it('shows management in a standalone view for the OIDC governance role', () => {
    render(<MCPConnections />);
    expect(screen.getByRole('main')).toContainElement(screen.getByTestId('mcp-management'));
    expect(screen.getByRole('heading')).toHaveTextContent('com_ui_mcp_connections');
  });

  it('fits the Gateway shell without duplicating its heading', () => {
    mockEmbeddedHost();
    render(<MCPConnections embedded />);
    expect(screen.getByTestId('mcp-management')).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByRole('main')).not.toHaveClass('min-h-screen');
  });

  it('signals readiness only once the embedded administrator view can render', () => {
    mockEmbeddedHost();
    const postMessage = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
    mockAuthenticated = false;
    mockStartupConfigLoaded = false;
    const { rerender } = render(<MCPConnections embedded />);
    expect(postMessage).not.toHaveBeenCalled();
    mockAuthenticated = true;
    rerender(<MCPConnections embedded />);
    expect(postMessage).not.toHaveBeenCalled();
    mockStartupConfigLoaded = true;
    rerender(<MCPConnections embedded />);
    expect(screen.getByTestId('mcp-management')).toBeInTheDocument();
    expect(postMessage).toHaveBeenCalledWith(
      { type: 'governance:mcp-connections:status', status: 'ready' },
      window.location.origin,
    );
  });

  it.each([
    [SystemRoles.USER, false, 'denied'],
    [SystemRoles.GOVERNANCE_ADMIN, true, 'unavailable'],
  ] as const)(
    'reports the embedded status for %s with startup failure %s',
    (role, error, status) => {
      mockEmbeddedHost();
      mockRole = role;
      mockStartupConfigLoaded = false;
      mockStartupUnavailable = error;
      const postMessage = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
      render(<MCPConnections embedded />);
      expect(screen.queryByTestId('mcp-management')).not.toBeInTheDocument();
      expect(postMessage).toHaveBeenCalledWith(
        { type: 'governance:mcp-connections:status', status },
        window.location.origin,
      );
    },
  );

  it('does not send a status for standalone or unrecognized embeds', () => {
    const postMessage = jest.spyOn(window, 'postMessage').mockImplementation(() => {});
    mockEmbeddedHost();
    const { rerender } = render(<MCPConnections />);
    expect(postMessage).not.toHaveBeenCalled();
    jest.mocked(getMCPAdministrationHost).mockReturnValue(null);
    rerender(<MCPConnections embedded />);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('forwards the Gateway sidebar shortcut in an embed', () => {
    const dispatchEvent = jest.fn();
    jest.mocked(getMCPAdministrationHost).mockReturnValue({
      location: {
        origin: window.location.origin,
        pathname: '/chat/governance/mcp',
        assign: jest.fn(),
      },
      document: { dispatchEvent },
      top: null,
    });
    const { unmount } = render(<MCPConnections embedded />);
    fireEvent.keyDown(document, { key: 'b', ctrlKey: true });
    expect(dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'b', ctrlKey: true }),
    );
    unmount();
    dispatchEvent.mockClear();
    fireEvent.keyDown(document, { key: 'b', ctrlKey: true });
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('keeps the embedded manager on the shared cookie theme despite obsolete storage', async () => {
    jest.mocked(getMCPAdministrationHost).mockReturnValue({
      location: {
        origin: window.location.origin,
        pathname: '/chat/governance/mcp',
        assign: jest.fn(),
      },
      document: { dispatchEvent: jest.fn() },
      top: null,
    });
    document.cookie = 'aimo-theme=dark; Path=/';
    localStorage.setItem('theme', 'light');
    await act(async () => {
      render(
        <ThemeProvider>
          <MCPConnections embedded />
        </ThemeProvider>,
      );
    });
    const manager = screen.getByTestId('mcp-management');
    expect(document.documentElement).toHaveClass('dark');

    await act(async () => {
      document.cookie = 'aimo-theme=light; Path=/';
      window.dispatchEvent(new Event('focus'));
    });
    expect(document.documentElement).toHaveClass('light');

    await act(async () => {
      document.cookie = 'aimo-theme=dark; Path=/';
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(document.documentElement).toHaveClass('dark');

    await act(async () => {
      localStorage.setItem('theme', 'dark');
      document.cookie = 'aimo-theme=; Path=/; Max-Age=0';
      window.dispatchEvent(new Event('pageshow'));
    });
    expect(document.documentElement).toHaveClass('light');
    expect(screen.getByTestId('mcp-management')).toBe(manager);
  });

  it.each([SystemRoles.USER, SystemRoles.ADMIN])('denies the %s role', (role) => {
    mockRole = role;
    render(<MCPConnections />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_admin_required');
    expect(screen.queryByTestId('mcp-management')).not.toBeInTheDocument();
  });

  it('waits for the authenticated LibreChat session', () => {
    mockAuthenticated = false;
    jest.useFakeTimers();
    try {
      const { rerender } = render(<MCPConnections embedded />);
      act(() => jest.advanceTimersByTime(1100));
      expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
      expect(screen.queryByTestId('mcp-management')).not.toBeInTheDocument();

      mockAuthenticated = true;
      rerender(<MCPConnections embedded />);
      expect(screen.getByTestId('mcp-management')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not open the management view for a retained role outside governed mode', () => {
    mockGoverned = false;
    render(<MCPConnections />);
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_connections_unavailable');
    expect(screen.queryByTestId('mcp-management')).not.toBeInTheDocument();
  });
});
