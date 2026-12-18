import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { dataService } from 'librechat-data-provider';
import type { MCPGovernanceDefinitions, MCPInspectionResponse } from 'librechat-data-provider';
import { mcpServerDefinitionsKey, refreshMCPServerDefinitions } from '~/data-provider/MCP';
import MCPInspection from '../MCPInspection';

jest.mock('~/hooks', () => ({
  useLocalize: () => {
    const localize = jest.requireActual('~/hooks/useLocalize').default();
    return (key: string) => (key === 'com_ui_mcp_tool_unavailable' ? localize(key) : key);
  },
}));
jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: {
      ...original.dataService,
      inspectMCPServer: jest.fn(),
      getMCPServerDefinitions: jest.fn().mockRejectedValue(new Error('No saved definitions')),
    },
  };
});

function renderInspection(
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={client}>
      <MCPInspection serverName="remote" />
    </QueryClientProvider>,
  );
}

describe('MCP connection inspection', () => {
  it('discovers tools only on request and shows their descriptions and schemas', async () => {
    jest.mocked(dataService.inspectMCPServer).mockResolvedValue({
      success: true,
      tools: [{ name: 'lookup', description: 'Search records', inputSchema: { type: 'object' } }],
    });
    renderInspection();
    expect(dataService.inspectMCPServer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    expect(await screen.findByText('lookup')).toBeInTheDocument();
    expect(screen.getByText('Search records')).toBeInTheDocument();
    expect(screen.getByText(/"type": "object"/)).toBeInTheDocument();
    expect(dataService.inspectMCPServer).toHaveBeenCalledWith('remote');
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_mcp_inspection_success');
  });

  it('reports inspection failure without exposing the server error', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(dataService.inspectMCPServer).mockRejectedValue(new Error('private server error'));
    renderInspection();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_mcp_server_connection_failed',
    );
    expect(screen.queryByText('private server error')).not.toBeInTheDocument();
  });

  it('tells the administrator to authorize an OAuth connection before inspecting again', async () => {
    jest.mocked(dataService.inspectMCPServer).mockResolvedValue({
      success: false,
      oauthRequired: true,
      tools: [],
    });
    renderInspection();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'com_ui_mcp_inspection_authorize_first',
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('explains a superseded OAuth inspection without reporting current availability', async () => {
    jest.mocked(dataService.inspectMCPServer).mockResolvedValueOnce({
      success: false,
      superseded: true,
      tools: [],
    });
    renderInspection();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_mcp_inspection_superseded');
    expect(screen.queryByText('com_ui_mcp_inspection_success')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_mcp_no_tools')).not.toBeInTheDocument();
  });

  it('distinguishes an incomplete inspection from a successful inspection with no tools', async () => {
    jest.mocked(dataService.inspectMCPServer).mockResolvedValue({
      success: false,
      incomplete: true,
      tools: [],
    });
    renderInspection();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_mcp_inspection_incomplete');
    expect(screen.queryByText('com_ui_mcp_no_tools')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

it.each([
  ['redacted-constraint', 'com_ui_mcp_schema_redacted_constraint'],
  ['unsupported-dialect', 'com_ui_mcp_schema_unsupported_dialect'],
] as const)('identifies changed and unavailable definitions with %s', async (reason, message) => {
  jest.mocked(dataService.inspectMCPServer).mockResolvedValue({
    success: true,
    tools: [],
    governance: {
      connection: {
        id: 'connection',
        available: true,
        changedFields: ['endpoint'],
        fingerprint: 'current',
        definition: {
          endpoint: 'https://mcp.example/new',
          transport: 'streamable-http',
          authentication: { mode: 'none' },
        },
      },
      tools: [
        {
          id: 'current',
          available: true,
          changedFields: ['outputSchema'],
          fingerprint: 'current',
          hasUnverifiedSchemaReferences: true,
          unverifiedSchemaFields: ['outputSchema'],
          unverifiedSchemaReasons: { outputSchema: [reason] },
          definition: {
            name: 'lookup',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object', required: ['result'] },
          },
        },
        {
          id: 'old',
          available: false,
          changedFields: [],
          fingerprint: 'unchanged',
          definition: { name: 'removed', inputSchema: { type: 'object' } },
        },
      ],
    },
  });
  renderInspection();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
  expect(await screen.findByText('com_ui_mcp_connection_definition_changed')).toBeInTheDocument();
  expect(screen.getByText('com_ui_mcp_tool_definition_changed').parentElement).toHaveTextContent(
    'lookup',
  );
  expect(screen.getByText('Unavailable in the latest inspection').parentElement).toHaveTextContent(
    'removed',
  );
  expect(screen.getByText(/"outputSchema"/)).toHaveTextContent('result');
  expect(screen.getByText('com_ui_mcp_output_schema').parentElement).toHaveTextContent(message);
  expect(screen.queryByText('com_ui_mcp_input_schema')).not.toBeInTheDocument();
});

it('shows only live OAuth tools until the administrator opens saved definitions', async () => {
  const shared = {
    name: 'lookup',
    description: 'Shared snapshot description',
    inputSchema: { type: 'object' as const },
  };
  const own = { ...shared, description: 'Live grant description' };
  const snapshot: MCPGovernanceDefinitions = {
    connection: {
      id: 'oauth-connection',
      fingerprint: 'connection-fingerprint',
      available: true,
      changedFields: [],
      definition: {
        endpoint: 'https://mcp.example/',
        transport: 'streamable-http',
        authentication: { mode: 'oauth' },
      },
    },
    tools: [
      {
        id: 'live-tool',
        fingerprint: 'live-fingerprint',
        available: true,
        changedFields: ['inputSchema'],
        definition: shared,
      },
      {
        id: 'other-tool',
        fingerprint: 'other-fingerprint',
        available: true,
        changedFields: [],
        definition: { ...shared, name: 'other grant export', description: undefined },
      },
    ],
  };
  jest.mocked(dataService.getMCPServerDefinitions).mockImplementation(async () => snapshot);
  jest.mocked(dataService.inspectMCPServer).mockResolvedValueOnce({
    success: true,
    tools: [own],
    toolInventoryScope: 'oauth-grant',
    governance: {
      ...snapshot,
      tools: [{ ...snapshot.tools[0], definition: own, hasUnverifiedSchemaReferences: true }],
    },
  });
  try {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    renderInspection(client);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    expect(await screen.findByText('com_ui_mcp_tool_definition_changed')).toBeInTheDocument();
    await waitFor(() =>
      expect(client.getQueryData(mcpServerDefinitionsKey('remote'))).toEqual(snapshot),
    );
    expect(screen.getByText('com_ui_mcp_inspection_success')).toBeInTheDocument();
    const connection = screen.getByText('com_ui_mcp_connection_definition');
    fireEvent.click(connection);
    expect(connection.parentElement).toHaveTextContent('https://mcp.example/');
    expect(screen.getByText('Live grant description')).toBeInTheDocument();
    expect(screen.getByText('com_ui_mcp_schema_reference_unverified')).toBeInTheDocument();
    expect(screen.queryByText('Shared snapshot description')).not.toBeInTheDocument();
    expect(screen.queryByText('other grant export')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_view_saved_definitions' }));
    expect(await screen.findByText('other grant export')).toBeInTheDocument();
    expect(screen.getByText('Shared snapshot description')).toBeInTheDocument();
    expect(screen.queryByText('Live grant description')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_mcp_inspection_success')).not.toBeInTheDocument();
  } finally {
    jest
      .mocked(dataService.getMCPServerDefinitions)
      .mockRejectedValue(new Error('No saved definitions'));
  }
});

it('keeps the failure visible while showing the saved unavailable tools', async () => {
  jest.mocked(dataService.inspectMCPServer).mockRejectedValueOnce(new Error('Remote unreachable'));
  jest.mocked(dataService.getMCPServerDefinitions).mockResolvedValueOnce({
    connection: {
      id: 'connection',
      available: true,
      changedFields: ['endpoint'],
      fingerprint: 'current',
      definition: {
        endpoint: 'https://mcp.example/remote',
        transport: 'sse',
        authentication: { mode: 'none' },
      },
    },
    tools: [
      {
        id: 'previous',
        available: false,
        changedFields: [],
        fingerprint: 'unchanged',
        definition: { name: 'removed', inputSchema: { type: 'object' } },
      },
    ],
  });
  renderInspection();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_mcp_server_connection_failed');
  expect(await screen.findByText('com_ui_mcp_inspection_saved')).toBeInTheDocument();
  expect(screen.getByText('Unavailable in the latest inspection').parentElement).toHaveTextContent(
    'removed',
  );
  expect(screen.queryByText('com_ui_mcp_inspection_success')).not.toBeInTheDocument();
  expect(dataService.getMCPServerDefinitions).toHaveBeenCalledWith('remote');
});

it('shows refreshed availability in the open panel without inspecting again', async () => {
  const snapshot: MCPGovernanceDefinitions = {
    connection: {
      id: 'connection',
      available: true,
      changedFields: [],
      fingerprint: 'current',
      definition: {
        endpoint: 'https://mcp.example/remote',
        transport: 'sse',
        authentication: { mode: 'none' },
      },
    },
    tools: [
      {
        id: 'lookup',
        available: true,
        changedFields: [],
        fingerprint: 'current',
        definition: { name: 'lookup', inputSchema: { type: 'object' } },
      },
    ],
  };
  jest.mocked(dataService.inspectMCPServer).mockResolvedValueOnce({
    success: true,
    tools: [],
    governance: snapshot,
  });
  jest
    .mocked(dataService.getMCPServerDefinitions)
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({
      ...snapshot,
      tools: [{ ...snapshot.tools[0], available: false }],
    });
  const client = new QueryClient();
  renderInspection(client);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
  expect(await screen.findByText('lookup')).toBeInTheDocument();
  expect(screen.queryByText('Unavailable in the latest inspection')).not.toBeInTheDocument();
  const inspectCalls = jest.mocked(dataService.inspectMCPServer).mock.calls.length;

  await act(async () => {
    await refreshMCPServerDefinitions(client, 'remote');
  });
  expect(await screen.findByText('Unavailable in the latest inspection')).toBeInTheDocument();
  expect(dataService.inspectMCPServer).toHaveBeenCalledTimes(inspectCalls);
});

it.each(['cached', 'in-flight'] as const)(
  'keeps the committed inspection after a %s read and a failed refresh',
  async (previousRead) => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const cached: MCPGovernanceDefinitions = {
      connection: {
        id: 'connection',
        available: true,
        changedFields: [],
        fingerprint: 'current',
        definition: {
          endpoint: 'https://mcp.example/remote',
          transport: 'sse',
          authentication: { mode: 'none' },
        },
      },
      tools: [
        {
          id: 'lookup',
          available: true,
          changedFields: [],
          fingerprint: 'current',
          definition: { name: 'lookup', inputSchema: { type: 'object' } },
        },
      ],
    };
    const client = new QueryClient();
    const key = mcpServerDefinitionsKey('remote');
    const committed = { ...cached, tools: [{ ...cached.tools[0], available: false }] };
    const response = { success: true, tools: [], governance: committed };
    const read = jest.mocked(dataService.getMCPServerDefinitions);
    const inspect = jest.mocked(dataService.inspectMCPServer);
    const priorReads = read.mock.calls.length;
    const priorInspections = inspect.mock.calls.length;
    let finishPreviousRead!: (snapshot: MCPGovernanceDefinitions) => void;
    let finishInspection!: (result: MCPInspectionResponse) => void;
    if (previousRead === 'cached') {
      client.setQueryData(key, cached);
      inspect.mockResolvedValueOnce(response);
    } else {
      read.mockReturnValueOnce(
        new Promise((resolve) => {
          finishPreviousRead = resolve;
        }),
      );
      inspect.mockReturnValueOnce(
        new Promise((resolve) => {
          finishInspection = resolve;
        }),
      );
    }
    read.mockRejectedValueOnce(new Error('Definitions read unavailable'));

    renderInspection(client);
    if (previousRead === 'in-flight') {
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_view_saved_definitions' }));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(priorReads + 1));
    }
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    if (previousRead === 'in-flight') {
      await waitFor(() => expect(inspect).toHaveBeenCalledTimes(priorInspections + 1));
      await act(async () => finishPreviousRead(cached));
      await act(async () => finishInspection(response));
    }
    await waitFor(() => expect(client.getQueryState(key)?.status).toBe('error'));
    expect(screen.getByText('com_ui_mcp_inspection_success')).toBeInTheDocument();
    expect(screen.getByText('Unavailable in the latest inspection')).toBeInTheDocument();

    read.mockResolvedValueOnce(cached);
    await act(async () => {
      await refreshMCPServerDefinitions(client, 'remote');
    });
    await waitFor(() =>
      expect(screen.queryByText('Unavailable in the latest inspection')).not.toBeInTheDocument(),
    );

    read.mockRejectedValueOnce(new Error('Definitions read unavailable again'));
    await act(async () => {
      await refreshMCPServerDefinitions(client, 'remote');
    });
    expect(screen.queryByText('Unavailable in the latest inspection')).not.toBeInTheDocument();
  },
);

it('opens and hides saved changed and unavailable definitions without a live inspection', async () => {
  jest.mocked(dataService.getMCPServerDefinitions).mockResolvedValueOnce({
    connection: {
      id: 'connection',
      available: true,
      changedFields: ['authorizationScope'],
      fingerprint: 'current',
      definition: {
        endpoint: 'https://mcp.example/remote',
        transport: 'sse',
        authentication: { mode: 'oauth' },
        authorizationScope: ['read'],
      },
    },
    tools: [
      {
        id: 'removed',
        available: false,
        changedFields: [],
        fingerprint: 'current',
        definition: { name: 'removed', inputSchema: { type: 'object' } },
      },
    ],
  });
  const requests = jest.mocked(dataService.inspectMCPServer).mock.calls.length;
  renderInspection();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_view_saved_definitions' }));
  expect(await screen.findByText('com_ui_mcp_connection_definition_changed')).toBeInTheDocument();
  expect(screen.getByText('Unavailable in the latest inspection')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_mcp_inspection_success')).not.toBeInTheDocument();
  expect(dataService.inspectMCPServer).toHaveBeenCalledTimes(requests);
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_hide_saved_definitions' }));
  expect(screen.queryByText('Unavailable in the latest inspection')).not.toBeInTheDocument();
});

it.each(['inspection response', 'first definitions read'] as const)(
  'does not replace refreshed definitions when an older %s arrives late',
  async (delayed) => {
    const previous: MCPGovernanceDefinitions = {
      connection: {
        id: 'connection',
        available: true,
        changedFields: [],
        fingerprint: 'connection',
        definition: {
          endpoint: 'https://mcp.example/remote',
          transport: 'sse',
          authentication: { mode: 'none' },
        },
      },
      tools: [
        {
          id: 'lookup',
          available: true,
          changedFields: [],
          fingerprint: 'before',
          definition: { name: 'lookup', inputSchema: { type: 'object' } },
        },
      ],
    };
    const refreshed = {
      ...previous,
      tools: [{ ...previous.tools[0], available: false }],
    };
    const inspection = { success: true, tools: [], governance: previous };
    const getDefinitions = jest.mocked(dataService.getMCPServerDefinitions);
    const inspect = jest.mocked(dataService.inspectMCPServer);
    const calls = getDefinitions.mock.calls.length;
    const client = new QueryClient();
    const key = mcpServerDefinitionsKey('remote');
    let finishDelayedResponse: () => void;
    if (delayed === 'inspection response') {
      client.setQueryData(key, previous);
      inspect.mockReturnValueOnce(
        new Promise<MCPInspectionResponse>((resolve) => {
          finishDelayedResponse = () => resolve(inspection);
        }),
      );
    } else {
      inspect.mockResolvedValueOnce(inspection);
      getDefinitions.mockReturnValueOnce(
        new Promise<MCPGovernanceDefinitions>((resolve) => {
          finishDelayedResponse = () => resolve(previous);
        }),
      );
    }
    getDefinitions.mockResolvedValueOnce(refreshed);
    renderInspection(client);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_inspect' }));
    if (delayed === 'first definitions read') {
      // A first read with no cached data must also be superseded on reconnect.
      await waitFor(() => expect(getDefinitions).toHaveBeenCalledTimes(calls + 1));
    }
    await act(async () => {
      await refreshMCPServerDefinitions(client, 'remote');
      finishDelayedResponse();
    });
    expect(await screen.findByText('Unavailable in the latest inspection')).toBeInTheDocument();
    expect(client.getQueryData(key)).toEqual(refreshed);
  },
);
