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

function renderStatus(recoverPendingOAuth: boolean) {
  const client = new QueryClient();
  return {
    client,
    ...renderHook(() => useMCPConnectionStatus({ enabled: true, recoverPendingOAuth }), {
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
