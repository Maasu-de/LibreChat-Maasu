import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { useMCPServersQuery as mockUseMCPServersQuery } from '~/data-provider/MCP/queries';
import { useMCPConnectionStatus as mockUseMCPConnectionStatus } from '~/hooks/MCP/useMCPConnectionStatus';
import { MCPAdministrationContext } from '../administration';
import MCPBuilderPanel from '../MCPBuilderPanel';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: {
      ...original.dataService,
      getMCPServers: jest.fn(),
      getMCPConnectionStatus: jest.fn(),
    },
  };
});
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => false,
  useMCPServerManager: ({ recoverPendingOAuth }: { recoverPendingOAuth: boolean }) => {
    const query = mockUseMCPServersQuery();
    const status = mockUseMCPConnectionStatus({ enabled: query.isSuccess, recoverPendingOAuth });
    return {
      availableMCPServers: [],
      isLoading: query.isLoading,
      isError: query.isError,
      isFetchingServers: query.isFetching,
      refetchServers: query.refetch,
      getConfigDialogProps: () => null,
      ...status,
    };
  },
}));
jest.mock('../MCPAdminSettings', () => ({ __esModule: true, default: () => null }));
jest.mock('../MCPServerDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));

function renderPanel(administration: boolean) {
  const client = new QueryClient({
    logger: { ...console, error: jest.fn() },
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MCPAdministrationContext.Provider value={administration}>
        <MCPBuilderPanel />
      </MCPAdministrationContext.Provider>
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  jest.mocked(dataService.getMCPServers).mockReset();
  jest
    .mocked(dataService.getMCPConnectionStatus)
    .mockReset()
    .mockResolvedValue({ success: true, connectionStatus: {} });
});

it('retries a failed administration list from the panel', async () => {
  const list = jest
    .mocked(dataService.getMCPServers)
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({});
  renderPanel(true);

  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_mcp_connections_load_failed');
  expect(list).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

  expect(await screen.findByText('com_ui_no_mcp_servers')).toBeInTheDocument();
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
});

it('does not show the administration error or retry in the ordinary MCP panel', async () => {
  jest.mocked(dataService.getMCPServers).mockRejectedValueOnce(new Error('Unavailable'));
  renderPanel(false);

  expect(await screen.findByText('com_ui_no_mcp_servers')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
});

it('retries only the status request and leaves the administration list visible', async () => {
  const list = jest.mocked(dataService.getMCPServers).mockResolvedValue({});
  const status = jest
    .mocked(dataService.getMCPConnectionStatus)
    .mockRejectedValueOnce(new Error('Status unavailable'));
  const client = renderPanel(true);

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'com_ui_mcp_connection_status_load_failed',
  );
  expect(screen.getByText('com_ui_no_mcp_servers')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

  await waitFor(() =>
    expect(client.getQueryState([QueryKeys.mcpConnectionStatus])?.status).toBe('success'),
  );
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByText('com_ui_no_mcp_servers')).toBeInTheDocument();
  expect(status).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenCalledTimes(1);
});

it('does not show the status error or retry in the ordinary MCP panel', async () => {
  jest.mocked(dataService.getMCPServers).mockResolvedValue({});
  const status = jest
    .mocked(dataService.getMCPConnectionStatus)
    .mockRejectedValueOnce(new Error('Status unavailable'));
  renderPanel(false);

  await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
  expect(screen.getByText('com_ui_no_mcp_servers')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
});
