import React, { useState } from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { FormProvider, useForm } from 'react-hook-form';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Agent } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import { useCreateAgentMutation, useUpdateAgentMutation } from '~/data-provider/Agents/mutations';
import { getDefaultAgentFormValues } from '~/utils';
import { useLocalize } from '~/hooks';
import AgentConfig from '../AgentConfig';

let mockGovernancePilot = true;

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAgentMCPTools: jest.fn(),
      createAgent: jest.fn(),
      updateAgent: jest.fn(),
    },
  };
});

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { governancePilotEnabled: mockGovernancePilot } }),
  useListSkillsQuery: () => ({}),
  useGetAgentFiles: () => ({}),
}));

jest.mock('~/Providers', () => ({
  useFileMapContext: () => ({}),
  useAgentPanelContext: () => ({ agentsConfig: { capabilities: [] } }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, args?: { 0: string | number }) => {
    const translations: Record<string, string> = {
      com_agents_mcp_blocked: 'Blocked',
      com_agents_mcp_draft_status: '{{0}} · Unsaved selection',
      com_agents_mcp_draft_tool: 'Selected MCP tool {{0}}',
      com_agents_mcp_remove_assignment: 'Remove {{0}}',
      com_agents_mcp_remove_draft_tool: 'Remove unsaved selection {{0}}',
      com_agents_mcp_saved_assignment: 'Saved MCP assignment {{0}}',
    };
    return (translations[key] ?? key).replace('{{0}}', String(args?.[0] ?? ''));
  },
  useVisibleTools: () => ({ toolIds: [], mcpServerNames: [] }),
  useHasAccess: () => false,
  useAgentCategories: () => ({ categories: [{ value: 'general', label: 'General' }] }),
}));

jest.mock('~/components/Tools', () => ({
  ToolSelectDialog: () => null,
  MCPToolSelectDialog: () => null,
}));

jest.mock('~/components/Skills/dialogs', () => ({ SkillSelectDialog: () => null }));
jest.mock('../AgentAvatar', () => () => <div data-testid="avatar-control" />);
jest.mock('../Instructions', () => () => null);

function ConfigForm({
  values,
  onSave,
  canSwitchPanels = false,
}: {
  values: Partial<AgentForm>;
  onSave: (data: AgentForm) => void;
  canSwitchPanels?: boolean;
}) {
  const localize = useLocalize();
  const [showBuilder, setShowBuilder] = useState(true);
  const [mcpToolLabels] = useState(() => new Map<string, string>());
  const methods = useForm<AgentForm>({
    defaultValues: { ...getDefaultAgentFormValues(), name: 'Agent', ...values },
  });
  return (
    <FormProvider {...methods}>
      <form onSubmit={methods.handleSubmit(onSave)}>
        {canSwitchPanels && (
          <button type="button" onClick={() => setShowBuilder(!showBuilder)}>
            {showBuilder ? 'Model panel' : 'Builder panel'}
          </button>
        )}
        {showBuilder && <AgentConfig savedTools={values.tools} mcpToolLabels={mcpToolLabels} />}
        <button type="submit">{localize('com_ui_save')}</button>
      </form>
    </FormProvider>
  );
}

function renderConfig(values: Partial<AgentForm> = {}, onSave = jest.fn()) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfigForm values={values} onSave={onSave} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockGovernancePilot = true;
  jest.mocked(dataService.getAgentMCPTools).mockResolvedValue([]);
});

it.each(['create', 'update'])('refreshes eligibility after a rejected %s', async (action) => {
  const pluginKey = `mcp:${'a'.repeat(24)}:${'c'.repeat(64)}`;
  jest
    .mocked(dataService.getAgentMCPTools)
    .mockResolvedValueOnce([
      { serverName: 'records', name: 'lookup', pluginKey, requireConfirmation: true },
    ]);
  const save = action === 'create' ? dataService.createAgent : dataService.updateAgent;
  jest.mocked(save).mockRejectedValueOnce({ response: { status: 403 } });
  function Builder() {
    const create = useCreateAgentMutation();
    const update = useUpdateAgentMutation();
    return (
      <ConfigForm
        values={{}}
        onSave={({ model, model_parameters, tools }) => {
          if (action === 'create')
            create.mutate({ provider: 'gateway', model, model_parameters, tools });
          else update.mutate({ agent_id: 'agent_records', data: { tools } });
        }}
      />
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Builder />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('checkbox', { name: /lookup/ }));
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  expect(await screen.findByText('Blocked · Unsaved selection')).toBeInTheDocument();
  expect(screen.getByText('records / lookup')).toBeInTheDocument();
  expect(screen.queryByText('com_agents_mcp_confirmation')).not.toBeInTheDocument();
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  fireEvent.click(
    screen.getByRole('button', { name: 'Remove unsaved selection records / lookup' }),
  );
  expect(screen.queryByText('Blocked · Unsaved selection')).not.toBeInTheDocument();
});

it('adds reviewed tools with read-only confirmation and preserves blocked assignments', async () => {
  const onSave = jest.fn();
  const blocked = `mcp:${'a'.repeat(24)}:${'b'.repeat(64)}`;
  const pluginKey = `mcp:${'a'.repeat(24)}:${'c'.repeat(64)}`;
  jest
    .mocked(dataService.getAgentMCPTools)
    .mockResolvedValue([
      { serverName: 'records', name: 'lookup', pluginKey, requireConfirmation: true },
    ]);
  renderConfig({ tools: [blocked] }, onSave);
  expect(await screen.findByText('com_agents_mcp_confirmation')).toBeInTheDocument();
  expect(screen.getByText('Blocked')).toBeInTheDocument();
  expect(screen.getByText('Saved MCP assignment 1')).toBeInTheDocument();
  expect(screen.queryByText(blocked.slice(-12), { exact: false })).not.toBeInTheDocument();
  expect(screen.queryByTitle(blocked)).not.toBeInTheDocument();
  expect(screen.getAllByRole('checkbox')).toHaveLength(1);
  fireEvent.click(screen.getByRole('checkbox', { name: /lookup/ }));
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].tools).toEqual([blocked, pluginKey]);
});

it('shows an unknown status when the policy cannot be checked', async () => {
  const onSave = jest.fn();
  const saved = `mcp:${'a'.repeat(24)}:${'b'.repeat(64)}`;
  jest.mocked(dataService.getAgentMCPTools).mockRejectedValueOnce(new Error('Unavailable'));
  renderConfig({ tools: [saved] }, onSave);
  expect(await screen.findByText('com_agents_mcp_status_unavailable')).toBeInTheDocument();
  expect(screen.queryByText('Blocked')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].tools).toEqual([saved]);
});

it('keeps each blocked status with its tool name and removes only the chosen assignment', async () => {
  const queryClient = new QueryClient();
  const onSave = jest.fn();
  const tools = ['lookup', 'search', 'export'].map((name, index) => ({
    name,
    serverName: 'records',
    pluginKey: `mcp:${'a'.repeat(24)}:${String(index).repeat(64)}`,
    requireConfirmation: name === 'lookup',
  }));
  const [lookup, search, exportTool] = tools;
  jest.mocked(dataService.getAgentMCPTools).mockResolvedValueOnce(tools);
  render(
    <QueryClientProvider client={queryClient}>
      <ConfigForm values={{ tools: tools.map(({ pluginKey }) => pluginKey) }} onSave={onSave} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('checkbox', { name: /search/ })).toBeChecked();

  jest.mocked(dataService.getAgentMCPTools).mockResolvedValueOnce([lookup]);
  await act(async () => {
    await queryClient.invalidateQueries([QueryKeys.mcpTools, 'agent']);
  });
  const [searchRow, exportRow] = await screen.findAllByRole('listitem');
  expect(searchRow).toHaveTextContent('records / search');
  expect(exportRow).toHaveTextContent('records / export');
  expect(within(searchRow).getByText('Blocked')).toBeInTheDocument();
  expect(within(exportRow).getByText('Blocked')).toBeInTheDocument();
  expect(screen.getByText('com_agents_mcp_confirmation')).toBeInTheDocument();

  fireEvent.click(within(searchRow).getByRole('button', { name: 'Remove records / search' }));
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].tools).toEqual([lookup.pluginKey, exportTool.pluginKey]);
  expect(onSave.mock.calls[0][0].tools).not.toContain(search.pluginKey);
});

it('retains a blocked saved tool when removing a rejected selection after switching panels', async () => {
  const saved = `mcp:${'a'.repeat(24)}:${'b'.repeat(64)}`;
  const pending = `mcp:${'a'.repeat(24)}:${'c'.repeat(64)}`;
  jest.mocked(dataService.getAgentMCPTools).mockResolvedValueOnce([
    { serverName: 'records', name: 'lookup', pluginKey: saved, requireConfirmation: true },
    { serverName: 'records', name: 'search', pluginKey: pending, requireConfirmation: false },
  ]);
  const save = jest.mocked(dataService.updateAgent);
  save
    .mockRejectedValueOnce({ response: { status: 403 } })
    .mockResolvedValueOnce({ id: 'agent_records', tools: [saved] } as Agent);

  function Builder() {
    const update = useUpdateAgentMutation();
    return (
      <ConfigForm
        canSwitchPanels
        values={{ tools: [saved] }}
        onSave={({ tools }) => update.mutate({ agent_id: 'agent_records', data: { tools } })}
      />
    );
  }

  render(
    <QueryClientProvider client={new QueryClient()}>
      <Builder />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('checkbox', { name: /search/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Model panel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Builder panel' }));

  expect(await screen.findByText('Blocked · Unsaved selection')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Remove records / lookup' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(dataService.getAgentMCPTools).toHaveBeenCalledTimes(3));
  expect(save).toHaveBeenLastCalledWith({
    agent_id: 'agent_records',
    data: { tools: [saved, pending] },
  });
  fireEvent.click(
    await screen.findByRole('button', { name: 'Remove unsaved selection records / search' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith({ agent_id: 'agent_records', data: { tools: [saved] } }),
  );
});

it('keeps unnamed saved assignments distinguishable when reopening the Builder', async () => {
  const saved = ['b', 'c'].map((id) => `mcp:${'a'.repeat(24)}:${id.repeat(64)}`);
  const onSave = jest.fn();
  renderConfig({ tools: saved }, onSave);

  fireEvent.click(await screen.findByRole('button', { name: 'Remove Saved MCP assignment 1' }));
  expect(screen.getByRole('button', { name: 'Remove Saved MCP assignment 2' })).toBeInTheDocument();
  expect(screen.queryByText('Blocked · Unsaved selection')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].tools).toEqual([saved[1]]);
});

it('hides private builder metadata and avatar uploads while preserving existing form values', async () => {
  const onSave = jest.fn();
  const values = {
    id: 'agent_private',
    category: 'finance',
    support_contact: { name: 'Support Team', email: 'support@example.com' },
  };
  renderConfig(values, onSave);

  expect(screen.queryByTestId('avatar-control')).not.toBeInTheDocument();
  expect(screen.queryByText('com_ui_category')).not.toBeInTheDocument();
  expect(screen.queryByText(values.id)).not.toBeInTheDocument();
  expect(screen.queryByText('com_ui_support_contact')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('com_ui_support_contact_name')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('com_ui_support_contact_email')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0]).toMatchObject(values);
});

it('submits General as the default category for new private agents', async () => {
  const onSave = jest.fn();
  renderConfig({}, onSave);

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  expect(onSave.mock.calls[0][0].category).toBe('general');
});

it('retains metadata and avatar controls outside governed deployments', () => {
  mockGovernancePilot = false;
  renderConfig({ id: 'agent_standard' });

  expect(screen.getByTestId('avatar-control')).toBeInTheDocument();
  expect(screen.getByText('com_ui_category')).toBeInTheDocument();
  expect(screen.getByText('agent_standard')).toBeInTheDocument();
  expect(screen.getByLabelText('com_ui_support_contact_name')).toBeInTheDocument();
  expect(screen.getByLabelText('com_ui_support_contact_email')).toBeInTheDocument();
});
