import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MCPConnectionStatusResponse } from 'librechat-data-provider';
import { useMCPConnectionStatus } from '../useMCPConnectionStatus';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: { ...original.dataService, getMCPConnectionStatus: jest.fn() },
  };
});

const pending: MCPConnectionStatusResponse = {
  success: true,
  connectionStatus: { remote: { requiresOAuth: true, connectionState: 'connecting' } },
};
const authorized: MCPConnectionStatusResponse = {
  success: true,
  connectionStatus: {
    remote: {
      requiresOAuth: true,
      connectionState: 'disconnected',
      authorizationComplete: true,
    },
  },
};

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function renderStatus(recoverPendingOAuth: boolean, runtime = false) {
  const client = new QueryClient();
  return {
    client,
    ...renderHook(() => useMCPConnectionStatus({ enabled: true, recoverPendingOAuth, runtime }), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }),
  };
}

it('watches a pending attempt on a fresh mount and stops polling after it completes', async () => {
  const getStatus = jest.mocked(dataService.getMCPConnectionStatus);
  getStatus.mockReset().mockResolvedValueOnce(pending).mockResolvedValueOnce(authorized);
  const { result, client, unmount } = renderStatus(true);

  await act(async () => {
    await jest.advanceTimersByTimeAsync(100);
  });
  expect(result.current.connectionStatus).toEqual(pending.connectionStatus);

  await act(async () => {
    await jest.advanceTimersByTimeAsync(5100);
  });
  expect(result.current.connectionStatus).toEqual(authorized.connectionStatus);

  await act(async () => {
    await jest.advanceTimersByTimeAsync(10000);
  });
  expect(getStatus).toHaveBeenCalledTimes(2);
  unmount();
  client.clear();
});

it('leaves ordinary MCP status reads unchanged', async () => {
  const getStatus = jest.mocked(dataService.getMCPConnectionStatus);
  getStatus.mockReset().mockResolvedValue(pending);
  const { result, client, unmount } = renderStatus(false);

  await act(async () => {
    await jest.advanceTimersByTimeAsync(15000);
  });
  expect(result.current.connectionStatus).toEqual(pending.connectionStatus);
  expect(client.getQueryData([QueryKeys.mcpConnectionStatus])).toEqual(pending);
  expect(getStatus).toHaveBeenCalledTimes(1);
  unmount();
  client.clear();
});

it('tracks a recovered runtime attempt even while its previous grant still works', async () => {
  const connected = { requiresOAuth: true, connectionState: 'connected' } as const;
  const oauthAttempt = { flowId: 'same-flow', id: 'pending-attempt' };
  const getStatus = jest.mocked(dataService.getMCPConnectionStatus);
  getStatus
    .mockReset()
    .mockResolvedValueOnce({
      success: true,
      connectionStatus: { remote: { ...connected, oauthAttempt } },
    })
    .mockResolvedValueOnce({ success: true, connectionStatus: { remote: connected } });
  const { result, client, unmount } = renderStatus(true, true);

  await act(async () => {
    await jest.advanceTimersByTimeAsync(100);
  });
  expect(result.current.connectionStatus?.remote.oauthAttempt).toEqual(oauthAttempt);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(15000);
  });
  expect(result.current.connectionStatus?.remote).toEqual(connected);
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(getStatus).toHaveBeenCalledWith(true);
  unmount();
  client.clear();
});

it('uses the runtime fetch handler for the request that populates the status query', async () => {
  jest.mocked(dataService.getMCPConnectionStatus).mockClear();
  const client = new QueryClient();
  const fetchStatus = jest.fn().mockResolvedValue(pending);
  const { result, unmount } = renderHook(
    () => useMCPConnectionStatus({ enabled: true, runtime: true, fetchStatus }),
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  await act(async () => jest.advanceTimersByTimeAsync(100));
  expect(fetchStatus).toHaveBeenCalledWith(expect.any(AbortSignal));
  expect(dataService.getMCPConnectionStatus).not.toHaveBeenCalled();
  expect(result.current.connectionStatus).toEqual(pending.connectionStatus);
  unmount();
  client.clear();
});
