import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';
import { useMCPServersQuery as mockUseMCPServersQuery } from '~/data-provider/MCP/queries';
import { MCPAdministrationContext } from '../administration';
import MCPBuilderPanel from '../MCPBuilderPanel';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return { ...original, dataService: { ...original.dataService, getMCPServers: jest.fn() } };
});
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => false,
  useMCPServerManager: () => {
    const query = mockUseMCPServersQuery();
    return {
      availableMCPServers: [],
      isLoading: query.isLoading,
      isError: query.isError,
      isFetchingServers: query.isFetching,
      refetchServers: query.refetch,
      getConfigDialogProps: () => null,
    };
  },
}));
jest.mock('../MCPAdminSettings', () => ({ __esModule: true, default: () => null }));
jest.mock('../MCPServerDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));

function renderPanel(administration: boolean) {
  const client = new QueryClient({ logger: { ...console, error: jest.fn() } });
  return render(
    <QueryClientProvider client={client}>
      <MCPAdministrationContext.Provider value={administration}>
        <MCPBuilderPanel />
      </MCPAdministrationContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(() => jest.mocked(dataService.getMCPServers).mockReset());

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
