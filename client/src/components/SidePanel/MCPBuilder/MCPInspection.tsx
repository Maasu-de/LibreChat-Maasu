import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import type { MCPGovernanceDefinition, MCPGovernanceToolDefinition } from 'librechat-data-provider';
import {
  mcpServerDefinitionsKey,
  refreshMCPServerDefinitions,
  useInspectMCPServerMutation,
  useMCPServerDefinitionsQuery,
} from '~/data-provider/MCP';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export default function MCPInspection({ serverName }: { serverName: string }) {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const [savedOpen, setSavedOpen] = useState(false);
  const [readsBeforeInspection, setReadsBeforeInspection] = useState(0);
  const inspection = useInspectMCPServerMutation();
  const expanded = inspection.isSuccess || inspection.isError;
  const connectionFailureMessage = inspection.data?.oauthRequired
    ? 'com_ui_mcp_inspection_authorize_first'
    : 'com_ui_mcp_server_connection_failed';
  const failureMessage = inspection.data?.incomplete
    ? 'com_ui_mcp_inspection_incomplete'
    : connectionFailureMessage;

  const observed = inspection.data?.governance;
  const {
    data: current,
    isFetching,
    isError: savedError,
  } = useMCPServerDefinitionsQuery(serverName, savedOpen || observed != null);
  const waitingForDefinitions = observed != null && current == null && isFetching;
  const successfulReads =
    queryClient.getQueryState(mcpServerDefinitionsKey(serverName))?.dataUpdateCount ?? 0;
  // Only a successful read made after Inspect was clicked can replace that inspection's result.
  const governance = savedOpen
    ? current
    : observed && (successfulReads <= readsBeforeInspection ? observed : (current ?? observed));
  const showSaved = governance != null && (savedOpen || inspection.data?.success === false);
  const inspect = () => {
    // Discard reads already in flight so their completion cannot count as a newer snapshot.
    void queryClient.cancelQueries({ queryKey: mcpServerDefinitionsKey(serverName), exact: true });
    setReadsBeforeInspection(successfulReads);
    setSavedOpen(false);
    inspection.mutate(serverName);
  };
  const connection = governance?.connection;
  const connectionChanged = Boolean(connection?.changedFields.length);
  let tools: MCPGovernanceDefinition<MCPGovernanceToolDefinition>[] =
    governance?.tools ??
    (inspection.data?.tools ?? []).map((definition) => ({
      id: definition.name,
      definition,
      fingerprint: '',
      available: true,
      changedFields: [],
    }));
  if (
    !savedOpen &&
    inspection.data?.success &&
    observed?.connection.definition.authentication.mode === 'oauth'
  ) {
    const toolIds = inspection.data.observedToolIds && new Set(inspection.data.observedToolIds);
    const toolNames = new Set(inspection.data.tools.map(({ name }) => name));
    tools = tools.filter(
      ({ id, available, definition }) =>
        available && (toolIds ? toolIds.has(id) : toolNames.has(definition.name)),
    );
  }

  return (
    <div className="mcp-inspection space-y-3 border-x border-b border-border-light p-3">
      <Button
        variant="outline"
        onClick={() => (expanded ? inspection.reset() : inspect())}
        aria-expanded={expanded}
        disabled={inspection.isLoading}
      >
        {inspection.isLoading && <Spinner className="mr-2 size-4" />}
        {localize(expanded ? 'com_ui_mcp_inspection_hide' : 'com_ui_mcp_inspect')}
        <ChevronDown
          className={cn('size-4 shrink-0 transition-transform', expanded && 'rotate-180')}
          aria-hidden="true"
        />
      </Button>
      <Button
        className="ml-2"
        variant="outline"
        onClick={() => {
          inspection.reset();
          setSavedOpen(!savedOpen);
          if (!savedOpen) void refreshMCPServerDefinitions(queryClient, serverName);
        }}
        aria-expanded={savedOpen}
        disabled={inspection.isLoading}
      >
        {savedOpen && isFetching && <Spinner className="mr-2 size-4" />}
        {localize(
          savedOpen ? 'com_ui_mcp_hide_saved_definitions' : 'com_ui_mcp_view_saved_definitions',
        )}
      </Button>
      {savedOpen && savedError && (
        <p role="alert">{localize('com_ui_mcp_saved_definitions_unavailable')}</p>
      )}
      {(inspection.isError || inspection.data?.success === false) && (
        <p role="alert">{localize(failureMessage)}</p>
      )}
      {waitingForDefinitions && (
        <div role="status" aria-label={localize('com_ui_loading')}>
          <Spinner className="size-4" />
        </div>
      )}
      {!waitingForDefinitions && (inspection.data?.success || showSaved) && (
        <div role="status" className="space-y-3">
          {inspection.data?.success && <p>{localize('com_ui_mcp_inspection_success')}</p>}
          {showSaved && <p>{localize('com_ui_mcp_inspection_saved')}</p>}
          {connection && connectionChanged && (
            <details className="rounded border border-border-light p-3">
              <summary className="cursor-pointer font-medium">
                {localize('com_ui_mcp_connection_definition_changed')}
              </summary>
              <pre className="overflow-auto whitespace-pre-wrap text-xs">
                {JSON.stringify(connection.definition, null, 2)}
              </pre>
            </details>
          )}
          {(inspection.data?.success || (savedOpen && governance)) &&
            !tools.some((tool) => tool.available) && <p>{localize('com_ui_mcp_no_tools')}</p>}
          {tools.map(({ id, definition, available, changedFields }) => (
            <details key={id} className="rounded border border-border-light p-3">
              <summary className="cursor-pointer font-medium">
                {definition.name}
                {!available && (
                  <span className="ml-2 text-sm">{localize('com_ui_mcp_tool_unavailable')}</span>
                )}
                {changedFields.length > 0 && (
                  <span className="ml-2 text-sm">
                    {localize('com_ui_mcp_tool_definition_changed')}
                  </span>
                )}
              </summary>
              {definition.description && <p className="my-2 text-sm">{definition.description}</p>}
              <pre className="overflow-auto whitespace-pre-wrap text-xs">
                {JSON.stringify(
                  definition.outputSchema || definition.annotations || definition.execution
                    ? {
                        inputSchema: definition.inputSchema,
                        outputSchema: definition.outputSchema,
                        annotations: definition.annotations,
                        execution: definition.execution,
                      }
                    : definition.inputSchema,
                  null,
                  2,
                )}
              </pre>
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
