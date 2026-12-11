import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import type { MCPGovernanceTool } from 'librechat-data-provider';
import {
  mcpServerDefinitionsKey,
  refreshMCPServerDefinitions,
  useInspectMCPServerMutation,
  useMCPServerDefinitionsQuery,
} from '~/data-provider/MCP';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const schemaLabels = {
  inputSchema: 'com_ui_mcp_input_schema',
  outputSchema: 'com_ui_mcp_output_schema',
} as const;

const schemaReasonLabels = {
  'redacted-reference': 'com_ui_mcp_schema_redacted_reference',
  'redacted-constraint': 'com_ui_mcp_schema_redacted_constraint',
  'unsupported-dialect': 'com_ui_mcp_schema_unsupported_dialect',
  'legacy-inventory': 'com_ui_mcp_schema_legacy_inventory',
} as const;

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
  const showsLiveGrant = !savedOpen && inspection.data?.toolInventoryScope === 'oauth-grant';
  const {
    data: current,
    isFetching,
    isError: savedError,
  } = useMCPServerDefinitionsQuery(serverName, savedOpen || observed != null);
  const waitingForDefinitions =
    !showsLiveGrant && observed != null && current == null && isFetching;
  const successfulReads =
    queryClient.getQueryState(mcpServerDefinitionsKey(serverName))?.dataUpdateCount ?? 0;
  // An OAuth grant's live result never changes when a shared snapshot refreshes.
  let governance = observed;
  if (savedOpen) governance = current;
  else if (!showsLiveGrant && observed && successfulReads > readsBeforeInspection) {
    governance = current ?? observed;
  }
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
  const tools: MCPGovernanceTool[] =
    governance?.tools ??
    (inspection.data?.tools ?? []).map((definition) => ({
      id: definition.name,
      definition,
      fingerprint: '',
      available: true,
      changedFields: [],
    }));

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
        <p role="alert">
          {localize(
            inspection.data?.superseded ? 'com_ui_mcp_inspection_superseded' : failureMessage,
          )}
        </p>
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
          {connection && (
            <details className="rounded border border-border-light p-3">
              <summary className="cursor-pointer font-medium">
                {localize(
                  connectionChanged
                    ? 'com_ui_mcp_connection_definition_changed'
                    : 'com_ui_mcp_connection_definition',
                )}
              </summary>
              <pre className="overflow-auto whitespace-pre-wrap text-xs">
                {JSON.stringify(connection.definition, null, 2)}
              </pre>
            </details>
          )}
          {(inspection.data?.success || (savedOpen && governance)) &&
            !tools.some((tool) => tool.available) && <p>{localize('com_ui_mcp_no_tools')}</p>}
          {tools.map(
            ({
              id,
              definition,
              available,
              changedFields,
              hasUnverifiedSchemaReferences,
              unverifiedSchemaFields,
              unverifiedSchemaReasons,
            }) => (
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
                {hasUnverifiedSchemaReferences && !unverifiedSchemaFields?.length && (
                  <p className="my-2 text-sm">
                    {localize('com_ui_mcp_schema_reference_unverified')}
                  </p>
                )}
                {definition.description && <p className="my-2 text-sm">{definition.description}</p>}
                {unverifiedSchemaFields?.map((field) => (
                  <p key={field} className="my-2 text-sm">
                    <strong>{localize(schemaLabels[field])}</strong>
                    {' · '}
                    {unverifiedSchemaReasons?.[field]?.length
                      ? unverifiedSchemaReasons[field]
                          .map((reason) => localize(schemaReasonLabels[reason]))
                          .join(' ')
                      : localize('com_ui_mcp_schema_reference_unverified')}
                  </p>
                ))}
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
            ),
          )}
        </div>
      )}
    </div>
  );
}
