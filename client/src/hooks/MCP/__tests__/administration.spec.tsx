import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, renderHook } from '@testing-library/react';
import { PermissionBits, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  MCPReinitializeResponse,
  MCPConnectionStatusResponse,
  MCPServerStatus,
  MCPServersListResponse,
} from 'librechat-data-provider';
import { MCPAdministrationContext } from '~/components/SidePanel/MCPBuilder/administration';
import { getRuntimeMCPEligibility, runtimeEligibilityKey } from '~/data-provider/MCP/eligibility';
import { mcpServerDefinitionsKey } from '~/data-provider/MCP';
import { useMCPServerManager } from '../useMCPServerManager';
import { useMCPServersQuery } from '~/data-provider';
import { useMCPSelect } from '~/hooks';

let mockStartupConfig:
  | {
      governancePilotEnabled: boolean;
      governanceMCPExecutionEnabled?: boolean;
    }
  | undefined;
let mockServers: MCPServersListResponse;
const mockShowToast = jest.fn();
const mockReinitialize = jest.fn();
const mockGetOAuthStatus = jest.fn();
const mockGetConnectionStatus = jest.fn();
const mockGetMCPTools = jest.fn();
const mockRevokeMCPOAuth = jest.fn();
const mockCancelOAuth = jest.fn();
let mockConnectionStatus: Record<string, MCPServerStatus>;
let mockUserId: string;

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: {
      ...original.dataService,
      getMCPServers: async () => mockServers,
      getMCPTools: () => mockGetMCPTools(),
      getMCPOAuthStatus: (...args: unknown[]) => mockGetOAuthStatus(...args),
      getMCPConnectionStatus: (...args: unknown[]) => mockGetConnectionStatus(...args),
      revokeMCPOAuth: (...args: unknown[]) => mockRevokeMCPOAuth(...args),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => true,
  useAuthContext: () => ({ user: { id: mockUserId } }),
  useMCPSelect: jest.fn(() => ({
    mcpValues: [],
    setMCPValues: jest.fn(),
    prepareMCPAutoSelection: () => jest.fn(),
  })),
  useMCPConnectionStatus: () => ({
    connectionStatus: mockConnectionStatus,
    isConnectionStatusSuccess: true,
  }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartupConfig }),
  useMCPServersQuery: jest.fn(() => ({
    data: mockServers,
    isLoading: false,
  })),
}));

jest.mock('@librechat/client', () => ({ useToastContext: () => ({ showToast: mockShowToast }) }));
jest.mock('librechat-data-provider/react-query', () => ({
  runtimeMCPEligibilityKey: jest.requireActual('librechat-data-provider/react-query')
    .runtimeMCPEligibilityKey,
  invalidateMCPTools: jest.requireActual('librechat-data-provider/react-query').invalidateMCPTools,
  useCancelMCPOAuthMutation: () => ({ mutateAsync: mockCancelOAuth }),
  useUpdateUserPluginsMutation: () => ({}),
  useReinitializeMCPServerMutation: () => ({ mutateAsync: mockReinitialize }),
  useGetAllEffectivePermissionsQuery: () => ({ data: {} }),
}));

function wrapper(
  administration: boolean,
  queryClient = new QueryClient(),
  store?: ReturnType<typeof createStore>,
) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <MCPAdministrationContext.Provider value={administration}>
            {children}
          </MCPAdministrationContext.Provider>
        </Provider>
      </QueryClientProvider>
    );
  };
}

beforeEach(() => {
  mockReinitialize.mockReset();
  mockCancelOAuth.mockReset().mockResolvedValue({ success: false });
  mockGetOAuthStatus.mockReset();
  mockUserId = 'signed-in-user';
  mockConnectionStatus = {};
  mockGetMCPTools.mockReset().mockImplementation(async () => ({
    servers: Object.fromEntries(
      Object.keys(mockServers).map((name) => [name, { tools: [], authenticated: false }]),
    ),
  }));
  mockGetConnectionStatus.mockImplementation(async (runtime?: boolean) => ({
    success: true,
    connectionStatus:
      runtime && mockServers.remote && !mockConnectionStatus.remote
        ? { remote: { requiresOAuth: true, connectionState: 'disconnected' } }
        : mockConnectionStatus,
  }));
  mockServers = {
    remote: {
      serverName: 'remote',
      dbId: 'id',
      type: 'sse',
      requiresOAuth: true,
      url: 'https://remote.example/mcp',
    },
  };
});

describe('governed MCP cancellation', () => {
  const original = { flowId: 'same-flow', id: 'original-attempt' };
  const replacement = { ...original, id: 'replacement-attempt' };
  const originalUrl = 'https://identity.example/original';
  const replacementUrl = 'https://identity.example/replacement';

  beforeEach(() => {
    jest.useFakeTimers();
    mockStartupConfig = { governancePilotEnabled: true, governanceMCPExecutionEnabled: true };
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it.each(['connecting', 'connected'] as const)(
    'cancels the displayed attempt recovered from a %s status after reload',
    async (connectionState) => {
      mockConnectionStatus = {
        remote: { requiresOAuth: true, connectionState, oauthAttempt: original },
      };
      const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
      await act(async () => jest.advanceTimersByTimeAsync(10));
      const { canCancel } = result.current.getServerStatusIconProps('remote');
      expect(canCancel).toBe(true);
      void result.current.cancelOAuthFlow('remote');
      expect(mockCancelOAuth).toHaveBeenCalledWith({ serverName: 'remote', attempt: original });
    },
  );

  it('does not send a server-name-only runtime cancellation', () => {
    mockConnectionStatus = { remote: { requiresOAuth: true, connectionState: 'connecting' } };
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    expect(result.current.getServerStatusIconProps('remote').canCancel).toBe(false);
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).not.toHaveBeenCalled();
  });

  it('ignores superseded status responses during a tools outage', async () => {
    const delayed = Promise.withResolvers<MCPConnectionStatusResponse>();
    const current = { ...replacement, generation: 1 };
    mockGetConnectionStatus.mockReturnValueOnce(delayed.promise);
    mockGetMCPTools.mockRejectedValue(new Error('Tools unavailable'));
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    await act(async () => jest.advanceTimersByTimeAsync(10));
    expect(mockGetConnectionStatus).toHaveBeenCalledTimes(1);

    mockConnectionStatus = {
      remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: current },
    };
    await act(async () => {
      await result.current.refetchConnectionStatus();
      await jest.advanceTimersByTimeAsync(10);
    });
    await act(async () => {
      delayed.resolve({
        success: true,
        connectionStatus: {
          remote: {
            requiresOAuth: true,
            connectionState: 'connecting',
            oauthAttempt: { ...original, generation: 2 },
          },
        },
      });
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.selectableServers).toEqual([]);
    expect(result.current.hiddenPendingOAuthServers).toEqual(['remote']);
    await act(async () => result.current.cancelOAuthFlow('remote'));
    expect(mockCancelOAuth).toHaveBeenCalledWith({ serverName: 'remote', attempt: current });
  });

  it('keeps inspection state out of both composer controls when the views share a store', async () => {
    const store = createStore();
    const chat = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false, undefined, store),
    });
    const admin = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(true, undefined, store),
    });
    const runtimeAttempt = { ...original, generation: 1 };
    mockReinitialize
      .mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: originalUrl,
        oauthAttempt: runtimeAttempt,
      })
      .mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: replacementUrl,
        oauthAttempt: replacement,
      });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await chat.result.current.initializeServer('remote', false);
      await admin.result.current.initializeServer('remote', false);
    });
    expect(chat.result.current.getOAuthUrl('remote')).toBe(originalUrl);
    expect(admin.result.current.getOAuthUrl('remote')).toBe(replacementUrl);

    mockGetOAuthStatus.mockImplementation(async (_flowId, runtime) =>
      runtime
        ? { completed: false, failed: true, superseded: true, attemptGeneration: 2 }
        : { completed: false, failed: false, attemptId: replacement.id },
    );
    await act(async () => jest.advanceTimersByTimeAsync(5000));
    expect(mockGetOAuthStatus).toHaveBeenCalledWith(original.flowId, true);
    expect(chat.result.current.getOAuthUrl('remote')).toBeNull();
    expect(chat.result.current.getServerStatusIconProps('remote').canCancel).toBe(false);
    expect(chat.result.current.hiddenPendingOAuthServers).toEqual([]);
    expect(admin.result.current.getOAuthUrl('remote')).toBe(replacementUrl);

    mockConnectionStatus = {
      remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: runtimeAttempt },
    };
    await act(async () => chat.result.current.refetchConnectionStatus());
    void chat.result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).not.toHaveBeenCalled();
  });

  it('rejects a delayed inspection observation after a newer runtime sign-in', async () => {
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    const current = { ...replacement, generation: 3 };
    mockReinitialize
      .mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: originalUrl,
        oauthAttempt: { ...original, generation: 1 },
      })
      .mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: replacementUrl,
        oauthAttempt: current,
      });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await result.current.initializeServer('remote', false);
    });
    const poll = Promise.withResolvers();
    mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
    await act(async () => jest.advanceTimersByTimeAsync(5000));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await result.current.initializeServer('remote', false);
      poll.resolve({ completed: false, failed: true, superseded: true, attemptGeneration: 2 });
    });
    expect(result.current.getOAuthUrl('remote')).toBe(replacementUrl);
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).toHaveBeenLastCalledWith({ serverName: 'remote', attempt: current });
    expect(mockShowToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_mcp_oauth_cancelled' }),
    );
    expect(result.current.getOAuthUrl('remote')).toBe(replacementUrl);
  });

  it('keeps a hidden local attempt cancellable only for the user who started it', async () => {
    const { result, rerender } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false),
    });
    mockReinitialize.mockResolvedValueOnce({
      success: true,
      oauthRequired: true,
      oauthUrl: originalUrl,
      oauthAttempt: original,
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await result.current.initializeServer('remote', false);
    });
    mockServers = {};
    await act(async () => {
      await result.current.refetchServers();
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.hiddenPendingOAuthServers).toEqual(['remote']);
    mockUserId = 'other-user';
    rerender();
    expect(result.current.hiddenPendingOAuthServers).toEqual([]);
    expect(result.current.getOAuthUrl('remote')).toBeNull();
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).not.toHaveBeenCalled();
  });

  it.each(['success', 'conflict'])(
    'keeps the server-reported replacement when cancellation of the old attempt returns %s',
    async (outcome) => {
      const queryClient = new QueryClient();
      const { result, unmount } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false, queryClient),
      });
      try {
        mockReinitialize.mockResolvedValueOnce({
          success: true,
          oauthRequired: true,
          oauthUrl: originalUrl,
          oauthAttempt: original,
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10);
          await result.current.initializeServer('remote', false);
        });
        const response = Promise.withResolvers<{ success: boolean }>();
        mockCancelOAuth.mockReturnValueOnce(response.promise);
        const cancellation = result.current.cancelOAuthFlow('remote');
        const [target] = mockCancelOAuth.mock.lastCall!;
        expect(target).toEqual({ serverName: 'remote', attempt: original });

        mockConnectionStatus = {
          remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: replacement },
        };
        await act(async () => {
          await result.current.refetchConnectionStatus();
          await jest.advanceTimersByTimeAsync(10);
        });
        expect(result.current.getOAuthUrl('remote')).toBeNull();

        mockConnectionStatus = {};
        mockServers = {};
        await act(async () => {
          await result.current.refetchServers();
          await jest.advanceTimersByTimeAsync(10);
        });
        await act(async () => {
          if (outcome === 'success') response.resolve({ success: true });
          else response.reject({ response: { status: 409 } });
          await cancellation;
        });
        expect(result.current.hiddenPendingOAuthServers).toEqual(['remote']);
        void result.current.cancelOAuthFlow('remote');
        expect(mockCancelOAuth).toHaveBeenLastCalledWith({
          serverName: 'remote',
          attempt: replacement,
        });
      } finally {
        unmount();
        queryClient.clear();
      }
    },
  );

  it.each(['superseded', 'current', 'failed'])(
    'keeps the observed attempt when an in-flight sign-in returns %s',
    async (outcome) => {
      const { result } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false),
      });
      const { promise, resolve, reject } = Promise.withResolvers<MCPReinitializeResponse>();
      mockReinitialize.mockReturnValueOnce(promise);
      await act(async () => jest.advanceTimersByTimeAsync(10));
      let initializing: ReturnType<typeof result.current.initializeServer> | undefined;
      act(() => {
        initializing = result.current.initializeServer('remote', false);
      });

      mockConnectionStatus = {
        remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: replacement },
      };
      await act(async () => {
        await result.current.refetchConnectionStatus();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(result.current.isCancellable('remote')).toBe(true);

      await act(async () => {
        if (outcome === 'failed') reject(new Error('Synthetic sign-in failure'));
        else {
          resolve({
            success: true,
            message: '',
            serverName: 'remote',
            oauthRequired: true,
            oauthUrl: outcome === 'current' ? replacementUrl : originalUrl,
            oauthAttempt: outcome === 'current' ? replacement : original,
          });
        }
        await initializing;
      });
      expect(result.current.getOAuthUrl('remote')).toBe(
        outcome === 'current' ? replacementUrl : null,
      );
      void result.current.cancelOAuthFlow('remote');
      expect(mockCancelOAuth).toHaveBeenLastCalledWith({
        serverName: 'remote',
        attempt: replacement,
      });
    },
  );

  it.each(['recovered', 'local'])(
    'preserves a replacement sign-in when a %s cancellation response arrives late',
    async (origin) => {
      const queryClient = new QueryClient();
      const { result, unmount } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false, queryClient),
      });
      try {
        if (origin === 'local') {
          mockReinitialize.mockResolvedValueOnce({
            success: true,
            oauthRequired: true,
            oauthUrl: originalUrl,
            oauthAttempt: original,
          });
          await act(async () => {
            await jest.advanceTimersByTimeAsync(10);
            await result.current.initializeServer('remote', false);
          });
        } else {
          mockConnectionStatus = {
            remote: {
              requiresOAuth: true,
              connectionState: 'connecting',
              oauthAttempt: original,
            },
          };
          await act(async () => {
            await result.current.refetchConnectionStatus();
            await jest.advanceTimersByTimeAsync(10);
          });
        }
        const response = Promise.withResolvers<{ success: boolean }>();
        mockCancelOAuth.mockReturnValueOnce(response.promise);
        const cancellation = result.current.cancelOAuthFlow('remote');
        const [target] = mockCancelOAuth.mock.lastCall!;
        expect(target).toEqual({ serverName: 'remote', attempt: original });

        mockConnectionStatus = {};
        mockReinitialize.mockResolvedValueOnce({
          success: true,
          oauthRequired: true,
          oauthUrl: replacementUrl,
          oauthAttempt: replacement,
        });
        mockGetOAuthStatus.mockResolvedValueOnce({
          attemptId: replacement.id,
          completed: false,
          failed: false,
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10);
          await result.current.initializeServer('remote', false);
          response.resolve({ success: true });
          await cancellation;
          await jest.advanceTimersByTimeAsync(5000);
        });

        expect(result.current.getOAuthUrl('remote')).toBe(replacementUrl);
        expect(result.current.isCancellable('remote')).toBe(true);
        expect(mockGetOAuthStatus).toHaveBeenCalledTimes(1);
      } finally {
        unmount();
        queryClient.clear();
      }
    },
  );

  it.each(['recovered', 'local'])(
    'adopts the replacement from per-flow polling after a %s attempt is hidden',
    async (origin) => {
      const queryClient = new QueryClient();
      if (origin === 'recovered') {
        mockConnectionStatus = {
          remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: original },
        };
      }
      const { result, unmount } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false, queryClient),
      });
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10);
          if (origin === 'local') {
            mockReinitialize.mockResolvedValueOnce({
              success: true,
              oauthRequired: true,
              oauthUrl: originalUrl,
              oauthAttempt: original,
            });
            await jest.advanceTimersByTimeAsync(10);
            await result.current.initializeServer('remote', false);
          }
        });
        mockConnectionStatus = {};
        mockServers = {};
        await act(async () => {
          await result.current.refetchConnectionStatus();
          await jest.advanceTimersByTimeAsync(10);
        });
        mockGetOAuthStatus.mockResolvedValue({
          attemptId: replacement.id,
          completed: false,
          failed: false,
        });
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        expect(result.current.getOAuthUrl('remote')).toBeNull();
        expect(result.current.hiddenPendingOAuthServers).toEqual(['remote']);
        void result.current.cancelOAuthFlow('remote');
        expect(mockCancelOAuth).toHaveBeenLastCalledWith({
          serverName: 'remote',
          attempt: replacement,
        });
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        expect(mockGetOAuthStatus).toHaveBeenCalledTimes(2);
      } finally {
        unmount();
        queryClient.clear();
      }
    },
  );

  it('ignores a connection status request begun before local replacement sign-in', async () => {
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    const stale = Promise.withResolvers<MCPConnectionStatusResponse>();
    await act(async () => jest.advanceTimersByTimeAsync(10));
    mockGetConnectionStatus.mockReturnValueOnce(stale.promise);
    const started = Promise.withResolvers<MCPReinitializeResponse>();
    mockReinitialize.mockReturnValueOnce(started.promise);
    const initializing = result.current.initializeServer('remote', false);
    const fetch = result.current.refetchConnectionStatus?.();
    started.resolve({
      success: true,
      message: 'OAuth required',
      serverName: 'remote',
      oauthRequired: true,
      oauthUrl: replacementUrl,
      oauthAttempt: replacement,
    });
    await act(async () => {
      await initializing;
      stale.resolve({
        success: true,
        connectionStatus: {
          remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: original },
        },
      });
      await fetch;
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.getOAuthUrl('remote')).toBe(replacementUrl);
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).toHaveBeenLastCalledWith({
      serverName: 'remote',
      attempt: replacement,
    });
  });

  it.each([
    ['poll', 'oldest first'],
    ['poll', 'newest first'],
    ['connection status', 'oldest first'],
    ['connection status', 'newest first'],
  ])('retains the newest attempt from %s when reads return %s', async (source, ordering) => {
    const first = { ...original, generation: 1 };
    const second = { ...replacement, generation: 2 };
    const newest = { ...original, id: 'newest-attempt', generation: 3 };
    const fromPoll = source === 'poll' ? newest : second;
    const fromList = source === 'poll' ? second : newest;
    const poll = Promise.withResolvers<{
      attemptId: string;
      attemptGeneration: number;
      completed: boolean;
      failed: boolean;
    }>();
    const list = Promise.withResolvers<MCPConnectionStatusResponse>();
    const { result } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false),
    });
    mockReinitialize.mockResolvedValueOnce({
      success: true,
      oauthRequired: true,
      oauthUrl: originalUrl,
      oauthAttempt: first,
    });
    mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await result.current.initializeServer('remote', false);
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(mockGetOAuthStatus).toHaveBeenCalledWith(first.flowId, true);
    mockGetConnectionStatus.mockReturnValueOnce(list.promise);
    const listRequest = result.current.refetchConnectionStatus?.();
    const resolvePoll = () =>
      poll.resolve({
        attemptId: fromPoll.id,
        attemptGeneration: fromPoll.generation,
        completed: false,
        failed: false,
      });
    const resolveList = async () => {
      list.resolve({
        success: true,
        connectionStatus: {
          remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: fromList },
        },
      });
      await listRequest;
      await jest.advanceTimersByTimeAsync(10);
    };
    const oldestFirst = ordering === 'oldest first';
    const listFirst = oldestFirst === (source === 'poll');
    await act(async () => (listFirst ? resolveList() : resolvePoll()));
    await act(async () => (listFirst ? resolvePoll() : resolveList()));

    mockServers = {};
    mockConnectionStatus = {};
    await act(async () => {
      await result.current.refetchConnectionStatus();
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.hiddenPendingOAuthServers).toEqual(['remote']);
    expect(result.current.getOAuthUrl('remote')).toBeNull();
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).toHaveBeenLastCalledWith({ serverName: 'remote', attempt: newest });
  });

  it('does not restore a cancelled attempt from an in-flight connection status read', async () => {
    const attempt = { ...original, generation: 1 };
    mockConnectionStatus = {
      remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: attempt },
    };
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    await act(async () => jest.advanceTimersByTimeAsync(10));
    const delayed = Promise.withResolvers<MCPConnectionStatusResponse>();
    mockGetConnectionStatus.mockReturnValueOnce(delayed.promise);
    const status = result.current.refetchConnectionStatus?.();
    mockCancelOAuth.mockResolvedValueOnce({ success: true });
    await act(async () => {
      await result.current.cancelOAuthFlow('remote');
      delayed.resolve({ success: true, connectionStatus: mockConnectionStatus });
      await status;
      await result.current.refetchConnectionStatus?.();
    });
    expect(result.current.isCancellable('remote')).toBe(false);
  });

  it.each([
    [1, 'completed'],
    [undefined, 'completed'],
    [1, 'failed'],
    [undefined, 'failed'],
    [1, 'superseded'],
    [undefined, 'superseded'],
  ] as const)(
    'retires a %s generation recovered OAuth result (%s) after the same manager restarts polling',
    async (generation, outcome) => {
      const attempt = { ...original, generation };
      const reinitialize = Promise.withResolvers<MCPReinitializeResponse>();
      const poll = Promise.withResolvers<{
        attemptId?: string;
        attemptGeneration?: number;
        completed?: boolean;
        failed?: boolean;
        superseded?: true;
      }>();
      mockReinitialize.mockReturnValueOnce(reinitialize.promise);
      mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
      mockShowToast.mockClear();
      const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
      await act(async () => jest.advanceTimersByTimeAsync(10));

      let initializing: ReturnType<typeof result.current.initializeServer> | undefined;
      await act(async () => {
        initializing = result.current.initializeServer('remote', false);
        mockConnectionStatus = {
          remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: attempt },
        };
        await result.current.refetchConnectionStatus?.();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(result.current.isCancellable('remote')).toBe(true);
      await act(async () => jest.advanceTimersByTimeAsync(5000));
      expect(mockGetOAuthStatus).toHaveBeenCalledTimes(1);

      await act(async () => {
        reinitialize.resolve({
          success: true,
          message: 'OAuth required',
          serverName: 'remote',
          oauthRequired: true,
          oauthUrl: originalUrl,
          oauthAttempt: attempt,
        });
        await initializing;
      });
      expect(result.current.getOAuthUrl('remote')).toBe(originalUrl);

      mockConnectionStatus = { remote: { connectionState: 'connected', requiresOAuth: true } };
      mockGetMCPTools.mockResolvedValue({
        servers: {
          remote: {
            authenticated: true,
            tools: [{ pluginKey: `mcp:id:${'a'.repeat(64)}`, name: 'Lookup' }],
          },
        },
      });
      await act(async () => {
        poll.resolve(
          outcome === 'superseded'
            ? {
                superseded: true,
                attemptGeneration: generation == null ? undefined : generation + 1,
              }
            : {
                attemptId: attempt.id,
                attemptGeneration: generation,
                completed: outcome === 'completed',
                failed: outcome === 'failed',
              },
        );
        await jest.advanceTimersByTimeAsync(5020);
      });
      if (outcome === 'superseded') {
        expect(mockShowToast).not.toHaveBeenCalled();
      } else {
        expect(mockShowToast).toHaveBeenCalledTimes(1);
        expect(mockShowToast).toHaveBeenCalledWith(
          outcome === 'completed'
            ? { message: 'com_ui_mcp_authenticated_success', status: 'success' }
            : { message: 'com_ui_mcp_init_failed', status: 'error' },
        );
      }
      expect(mockGetOAuthStatus).toHaveBeenCalledTimes(1);
      expect(result.current.isCancellable('remote')).toBe(false);
    },
  );

  it.each(['mismatch', 'replacement', 'tenant change'] as const)(
    'refreshes before local confirmation and suppresses selection after a %s',
    async (change) => {
      const attempt = { ...original, generation: 1 };
      const newer = { ...replacement, generation: 2 };
      const connected = { connectionState: 'connected', requiresOAuth: true } as const;
      const reinitialize = Promise.withResolvers<MCPReinitializeResponse>();
      const poll = Promise.withResolvers<{ attemptId: string; completed: boolean }>();
      const queryClient = new QueryClient();
      const owner = { id: mockUserId };
      queryClient.setQueryData([QueryKeys.user], owner);
      const { result } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false, queryClient),
      });
      mockReinitialize.mockReturnValueOnce(reinitialize.promise);
      mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
      mockShowToast.mockClear();
      await act(async () => jest.advanceTimersByTimeAsync(10));

      let initializing: ReturnType<typeof result.current.initializeServer> | undefined;
      await act(async () => {
        initializing = result.current.initializeServer('remote', false);
        mockConnectionStatus = {
          remote: { ...connected, connectionState: 'connecting', oauthAttempt: attempt },
        };
        await result.current.refetchConnectionStatus?.();
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(result.current.isCancellable('remote')).toBe(true);
      await act(async () => jest.advanceTimersByTimeAsync(5000));
      expect(mockGetOAuthStatus).toHaveBeenCalledWith(attempt.flowId, true);

      mockConnectionStatus = { remote: connected };
      mockGetMCPTools.mockResolvedValue({
        servers: {
          remote: {
            authenticated: true,
            tools: [{ pluginKey: `mcp:id:${'a'.repeat(64)}`, name: 'Lookup' }],
          },
        },
      });
      await act(async () => {
        poll.resolve({ attemptId: attempt.id, completed: true });
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(getRuntimeMCPEligibility(queryClient, owner)?.status.connectionStatus.remote).toEqual(
        connected,
      );
      expect(result.current.isCancellable('remote')).toBe(false);
      expect(mockShowToast).not.toHaveBeenCalled();

      if (change === 'replacement') {
        mockConnectionStatus = { remote: { ...connected, oauthAttempt: newer } };
        await act(async () => {
          await result.current.refetchConnectionStatus?.();
          await jest.advanceTimersByTimeAsync(10);
        });
      } else if (change === 'tenant change') {
        queryClient.setQueryData([QueryKeys.user], { ...owner, tenantId: 'different-tenant' });
      }

      await act(async () => {
        reinitialize.resolve({
          success: true,
          message: 'OAuth required',
          serverName: 'remote',
          oauthRequired: true,
          oauthUrl: originalUrl,
          oauthAttempt: change === 'mismatch' ? { ...attempt, flowId: 'unrelated-flow' } : attempt,
        });
        await initializing;
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(mockShowToast).not.toHaveBeenCalled();
      expect(result.current.getOAuthUrl('remote')).toBeNull();
      if (change === 'replacement') {
        await result.current.cancelOAuthFlow('remote');
        expect(mockCancelOAuth).toHaveBeenCalledWith({ serverName: 'remote', attempt: newer });
      }
    },
  );

  it('refreshes after immediate initialization even when recovery changed its init state', async () => {
    const reinitialize = Promise.withResolvers<MCPReinitializeResponse>();
    const queryClient = new QueryClient();
    const owner = { id: mockUserId };
    const { result } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false, queryClient),
    });
    mockReinitialize.mockReturnValueOnce(reinitialize.promise);
    mockShowToast.mockClear();
    await act(async () => jest.advanceTimersByTimeAsync(10));

    let initializing: ReturnType<typeof result.current.initializeServer> | undefined;
    await act(async () => {
      initializing = result.current.initializeServer('remote', false);
      mockConnectionStatus = {
        remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: original },
      };
      await result.current.refetchConnectionStatus?.();
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(result.current.isCancellable('remote')).toBe(true);
    expect(getRuntimeMCPEligibility(queryClient, owner)?.servers.remote).toBeDefined();

    mockServers = {};
    await act(async () => {
      reinitialize.resolve({
        success: true,
        message: 'Initialized',
        serverName: 'remote',
        oauthRequired: false,
      });
      await initializing;
      await jest.advanceTimersByTimeAsync(10);
    });
    expect(getRuntimeMCPEligibility(queryClient, owner)?.servers).toEqual({});
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(result.current.isCancellable('remote')).toBe(true);
  });

  it.each([
    ['completed', 'older'],
    ['completed', 'same'],
    ['completed', 'current'],
    ['failed', 'older'],
    ['failed', 'same'],
    ['failed', 'current'],
  ])(
    'keeps OAuth controls retired after a %s observation and a %s pending read',
    async (outcome, age) => {
      const first = { ...original, generation: 1 };
      const second = { ...replacement, generation: 2 };
      const terminal =
        age === 'current' ? first : { ...original, id: 'terminal-attempt', generation: 3 };
      const queryClient = new QueryClient();
      const { result } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(false, queryClient),
      });
      const poll = Promise.withResolvers<{
        attemptId: string;
        attemptGeneration: number;
        completed: boolean;
        failed: boolean;
      }>();
      const delayed = Promise.withResolvers<MCPConnectionStatusResponse>();
      mockReinitialize.mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: originalUrl,
        oauthAttempt: first,
      });
      mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
        await result.current.initializeServer('remote', false);
        await jest.advanceTimersByTimeAsync(5000);
      });
      mockGetConnectionStatus.mockReturnValueOnce(delayed.promise);
      const status = result.current.refetchConnectionStatus?.();
      await act(async () => {
        poll.resolve({
          attemptId: terminal.id,
          attemptGeneration: terminal.generation,
          completed: outcome === 'completed',
          failed: outcome === 'failed',
        });
      });
      await act(async () => {
        delayed.resolve({
          success: true,
          connectionStatus: {
            remote: {
              requiresOAuth: true,
              connectionState: 'connecting',
              oauthAttempt: age === 'older' ? second : terminal,
            },
          },
        });
        await status;
        mockServers = {};
        await act(async () => {
          await result.current.refetchServers();
          await jest.advanceTimersByTimeAsync(10);
        });
      });
      expect(result.current.hiddenPendingOAuthServers).toEqual([]);
      expect(result.current.getOAuthUrl('remote')).toBeNull();
      expect(result.current.isCancellable('remote')).toBe(false);
      void result.current.cancelOAuthFlow('remote');
      expect(mockCancelOAuth).not.toHaveBeenCalled();
    },
  );

  it.each(['completed', 'failed'])(
    'preserves a newer Continue URL and Cancel target when an older poll reports %s',
    async (outcome) => {
      const first = { ...original, generation: 1 };
      const newer = { ...replacement, generation: 2 };
      const poll = Promise.withResolvers<{
        attemptId: string;
        attemptGeneration: number;
        completed: boolean;
        failed: boolean;
      }>();
      const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
      mockReinitialize.mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: originalUrl,
        oauthAttempt: first,
      });
      mockGetOAuthStatus.mockReturnValueOnce(poll.promise);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
        await result.current.initializeServer('remote', false);
        await jest.advanceTimersByTimeAsync(5000);
      });
      mockReinitialize.mockResolvedValueOnce({
        success: true,
        oauthRequired: true,
        oauthUrl: replacementUrl,
        oauthAttempt: newer,
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10);
        await result.current.initializeServer('remote', false);
        poll.resolve({
          attemptId: first.id,
          attemptGeneration: first.generation,
          completed: outcome === 'completed',
          failed: outcome === 'failed',
        });
      });
      expect(result.current.getOAuthUrl('remote')).toBe(replacementUrl);
      void result.current.cancelOAuthFlow('remote');
      expect(mockCancelOAuth).toHaveBeenLastCalledWith({ serverName: 'remote', attempt: newer });
    },
  );
});

describe('governed MCP management isolation', () => {
  beforeEach(() => {
    mockStartupConfig = { governancePilotEnabled: true };
  });

  it('waits for startup restrictions before exposing cached servers to chat', () => {
    mockStartupConfig = undefined;
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    expect(useMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
    expect(result.current.availableMCPServers).toEqual([]);
    expect(useMCPSelect).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
  it('keeps cached administrative connections out of governed chat and agents', () => {
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(false) });
    expect(useMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
    expect(result.current.availableMCPServers).toEqual([]);
    expect(result.current.availableMCPServersMap).toBeUndefined();
    expect(result.current.selectableServers).toEqual([]);
    expect(useMCPSelect).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('loads connections for administration without changing chat selection', () => {
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(true) });
    expect(useMCPServersQuery).toHaveBeenCalledWith({ enabled: true });
    expect(result.current.availableMCPServers.map((server) => server.serverName)).toEqual([
      'remote',
    ]);
    expect(useMCPSelect).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('uses the displayed inspection attempt for Cancel after reload', () => {
    mockStartupConfig = { governancePilotEnabled: true };
    mockConnectionStatus = { remote: { requiresOAuth: true, connectionState: 'disconnected' } };
    const { result, rerender } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(true),
    });
    expect(result.current.getServerStatusIconProps('remote').canCancel).toBe(false);
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).not.toHaveBeenCalled();

    const attempt = { id: 'inspection-attempt', flowId: 'shared-flow', generation: 2 };
    mockConnectionStatus = {
      remote: { requiresOAuth: true, connectionState: 'connecting', oauthAttempt: attempt },
    };
    rerender();
    expect(result.current.getServerStatusIconProps('remote').canCancel).toBe(true);
    void result.current.cancelOAuthFlow('remote');
    expect(mockCancelOAuth).toHaveBeenCalledWith({ serverName: 'remote', attempt });
  });

  it('invalidates the saved governance definitions after a successful reinitialization', async () => {
    mockReinitialize.mockResolvedValueOnce({ success: true, oauthRequired: false });
    const client = new QueryClient();
    const invalidate = jest.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(true, client) });

    await act(async () => {
      await result.current.initializeServer('remote');
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: mcpServerDefinitionsKey('remote'),
      exact: true,
    });
  });

  it.each([true, false])(
    'filters unsupported administration cards without changing ordinary MCP views: administration=%s',
    (administration) => {
      mockStartupConfig = { governancePilotEnabled: false };
      mockServers = {
        ...mockServers,
        streamable: {
          serverName: 'streamable',
          dbId: 'streamable-id',
          type: 'streamable-http',
          url: 'https://streamable.example/mcp',
        },
        http: {
          serverName: 'http',
          dbId: 'http-id',
          type: 'http',
          url: 'https://http.example/mcp',
        },
        configuredRemote: {
          serverName: 'configuredRemote',
          type: 'sse',
          url: 'https://configured.example/mcp',
        },
        configuredLocal: {
          serverName: 'configuredLocal',
          type: 'stdio',
          command: 'configured-command',
          args: [],
        },
        persistedLocal: {
          serverName: 'persistedLocal',
          dbId: 'local-id',
          type: 'stdio',
          command: 'local-command',
          args: [],
        },
      };

      const { result } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(administration),
      });

      expect(result.current.availableMCPServers.map((server) => server.serverName)).toEqual(
        administration ? ['remote', 'streamable', 'http'] : Object.keys(mockServers),
      );
      expect(
        result.current.availableMCPServers.map((server) => server.effectivePermissions),
      ).toEqual(
        administration
          ? Array(3).fill(PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE)
          : Array(6).fill(PermissionBits.VIEW),
      );
    },
  );
});

it('reports that OAuth was disconnected locally when the provider has no revocation endpoint', async () => {
  mockStartupConfig = { governancePilotEnabled: true };
  mockRevokeMCPOAuth.mockResolvedValueOnce({
    success: false,
    local_disconnection: { outcome: 'success' },
    provider_revocation: { outcome: 'failure', reason: 'not_attempted' },
  });
  const queryClient = new QueryClient();
  const { result, unmount } = renderHook(() => useMCPServerManager(), {
    wrapper: wrapper(true, queryClient),
  });

  await act(async () => {
    result.current.revokeOAuthForServer('remote');
  });

  expect(mockRevokeMCPOAuth).toHaveBeenCalledWith('remote');
  expect(mockShowToast).toHaveBeenCalledWith({
    message: 'com_ui_mcp_disconnected_no_revocation_endpoint',
    status: 'error',
  });
  unmount();
  queryClient.clear();
});

describe('OAuth authorization completion', () => {
  const oauthAttempt = { flowId: 'flow-id', id: 'current-attempt' };

  beforeEach(() => {
    jest.useFakeTimers();
    mockStartupConfig = { governancePilotEnabled: false };
    mockReinitialize.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://identity.example/authorize',
      oauthAttempt,
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it.each(['connected', 'disconnected'] as const)(
    'waits for the current attempt even when the old grant reports %s',
    async (connectionState) => {
      const queryClient = new QueryClient();
      queryClient.setQueryData([QueryKeys.mcpConnectionStatus], {
        connectionStatus: {
          remote: {
            connectionState,
            requiresOAuth: true,
            authorizationComplete: true,
          },
        },
      });
      jest.spyOn(queryClient, 'refetchQueries').mockResolvedValue(undefined);
      mockGetOAuthStatus
        .mockResolvedValueOnce({ attemptId: oauthAttempt.id, completed: false, failed: false })
        .mockResolvedValueOnce({ attemptId: oauthAttempt.id, completed: true, failed: false });
      const { result, unmount } = renderHook(() => useMCPServerManager(), {
        wrapper: wrapper(true, queryClient),
      });

      await act(async () => {
        await result.current.initializeServer('remote', false);
      });
      expect(result.current.isInitializing('remote')).toBe(true);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000);
      });

      expect(mockGetOAuthStatus).toHaveBeenCalledWith(oauthAttempt.flowId, false);
      expect(result.current.isInitializing('remote')).toBe(true);
      expect(mockShowToast).not.toHaveBeenCalled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(6000);
      });
      expect(result.current.isInitializing('remote')).toBe(false);
      expect(mockShowToast).toHaveBeenCalledWith({
        message: 'com_ui_mcp_authenticated_success',
        status: 'success',
      });
      unmount();
      queryClient.clear();
    },
  );

  it('refreshes a stale connection status after the current attempt completes', async () => {
    const queryClient = new QueryClient();
    const statusKey = [QueryKeys.mcpConnectionStatus];
    const staleStatus = {
      remote: {
        connectionState: 'disconnected',
        requiresOAuth: true,
        authorizationComplete: false,
      },
    };
    const authorizedStatus = {
      remote: { ...staleStatus.remote, authorizationComplete: true },
    };
    const fetchStatus = jest
      .fn()
      .mockResolvedValueOnce({ connectionStatus: staleStatus })
      .mockResolvedValueOnce({ connectionStatus: authorizedStatus });
    queryClient.setQueryDefaults(statusKey, { queryFn: fetchStatus });
    queryClient.setQueryData(statusKey, { connectionStatus: staleStatus });
    mockGetOAuthStatus.mockResolvedValueOnce({
      attemptId: oauthAttempt.id,
      completed: true,
      failed: false,
    });
    const { result, unmount } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(true, queryClient),
    });

    try {
      await act(async () => {
        await result.current.initializeServer('remote', false);
        await jest.advanceTimersByTimeAsync(6000);
      });

      expect(fetchStatus).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(statusKey)).toEqual({ connectionStatus: authorizedStatus });
      expect(result.current.isInitializing('remote')).toBe(false);
    } finally {
      unmount();
      queryClient.clear();
    }
  });

  it.each([
    { attemptId: 'another-attempt', completed: true, failed: false },
    { attemptId: oauthAttempt.id, completed: false, failed: true },
  ])('does not accept a failed or replaced attempt (%j)', async (status) => {
    mockGetOAuthStatus.mockResolvedValueOnce(status);
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(true) });
    await act(async () => {
      await result.current.initializeServer('remote', false);
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.isInitializing('remote')).toBe(false);
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_mcp_init_failed',
      status: 'error',
    });
  });

  it('retires an inspection sign-in superseded by the composer without a failure toast', async () => {
    mockGetOAuthStatus.mockResolvedValueOnce({
      completed: false,
      failed: true,
      superseded: true,
      attemptGeneration: 2,
    });
    const { result } = renderHook(() => useMCPServerManager(), { wrapper: wrapper(true) });
    await act(async () => {
      await result.current.initializeServer('remote', false);
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.getOAuthUrl('remote')).toBeNull();
    expect(result.current.getServerStatusIconProps('remote').canCancel).toBe(false);
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('keeps ordinary chat polling on the connection-status API', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData([QueryKeys.mcpConnectionStatus], {
      connectionStatus: { remote: { connectionState: 'connected', requiresOAuth: true } },
    });
    jest.spyOn(queryClient, 'refetchQueries').mockResolvedValue(undefined);
    const { result } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false, queryClient),
    });
    await act(async () => {
      await result.current.initializeServer('remote', false);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(6000);
    });
    expect(result.current.isInitializing('remote')).toBe(false);
    expect(mockGetOAuthStatus).not.toHaveBeenCalled();
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_mcp_authenticated_success',
      status: 'success',
    });
    queryClient.clear();
  });

  it('stops a finished governed attempt whose grant still cannot be used', async () => {
    mockStartupConfig = { governancePilotEnabled: true, governanceMCPExecutionEnabled: true };
    const queryClient = new QueryClient();
    mockGetOAuthStatus.mockResolvedValueOnce({
      attemptId: oauthAttempt.id,
      completed: true,
      failed: false,
    });
    const { result } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false, queryClient),
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
      await result.current.initializeServer('remote', false);
      await jest.advanceTimersByTimeAsync(5000);
    });
    expect(mockGetOAuthStatus).toHaveBeenCalledWith(oauthAttempt.flowId, true);
    expect(result.current.isInitializing('remote')).toBe(false);
    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_ui_mcp_init_failed',
      status: 'error',
    });
  });

  it.each([
    ['polling', 'another user'],
    ['polling', 'another tenant'],
    ['polling', 'a recreated cache entry'],
    ['initialization', 'another user'],
    ['initialization', 'another tenant'],
    ['initialization', 'a recreated cache entry'],
  ])('retires governed %s completion for %s', async (completion, replacement) => {
    mockStartupConfig = { governancePilotEnabled: true, governanceMCPExecutionEnabled: true };
    const queryClient = new QueryClient();
    const user = { id: mockUserId, tenantId: undefined };
    queryClient.setQueryData([QueryKeys.user], user);
    const queryKey = runtimeEligibilityKey(user);
    const { result, unmount } = renderHook(() => useMCPServerManager(), {
      wrapper: wrapper(false, queryClient),
    });
    const connected = { requiresOAuth: true, connectionState: 'connected' } as const;
    const tools = {
      servers: {
        remote: {
          name: 'remote',
          authenticated: true,
          tools: [{ name: 'lookup', description: '', pluginKey: `mcp:id:${'a'.repeat(64)}` }],
        },
      },
    };
    const listing = Promise.withResolvers<typeof tools>();
    try {
      await act(async () => jest.advanceTimersByTimeAsync(10));
      if (completion === 'polling') {
        mockGetOAuthStatus.mockResolvedValueOnce({ attemptId: oauthAttempt.id, completed: true });
        await act(async () => {
          await result.current.initializeServer('remote', false);
        });
      } else {
        mockReinitialize.mockResolvedValueOnce({ success: true, oauthRequired: false });
      }
      mockConnectionStatus = { remote: connected };
      mockGetMCPTools.mockReturnValue(listing.promise);
      await act(async () => {
        if (completion === 'initialization') void result.current.initializeServer('remote', false);
        await jest.advanceTimersByTimeAsync(5000);
      });
      expect(queryClient.getQueryState(queryKey)?.fetchStatus).toBe('fetching');

      await act(async () => {
        if (replacement === 'a recreated cache entry') {
          queryClient.removeQueries({ queryKey, exact: true });
          queryClient.setQueryData(queryKey, {
            servers: mockServers,
            status: { success: true, connectionStatus: mockConnectionStatus },
            tools,
          });
        } else {
          queryClient.setQueryData([QueryKeys.user], {
            id: replacement === 'another user' ? 'other-user' : user.id,
            tenantId: replacement === 'another tenant' ? 'other-tenant' : undefined,
          });
        }
        listing.resolve(tools);
        await jest.advanceTimersByTimeAsync(10);
      });
      expect(mockShowToast).not.toHaveBeenCalled();
    } finally {
      listing.resolve(tools);
      unmount();
      queryClient.clear();
    }
  });
});
