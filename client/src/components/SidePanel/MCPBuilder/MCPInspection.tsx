import { ChevronDown } from 'lucide-react';
import { Button, Spinner } from '@librechat/client';
import type { MCPGovernanceDefinition, MCPGovernanceToolDefinition } from 'librechat-data-provider';
import { useInspectMCPServerMutation, useMCPServerDefinitionsQuery } from '~/data-provider/MCP';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export default function MCPInspection({ serverName }: { serverName: string }) {
  const localize = useLocalize();
  const inspection = useInspectMCPServerMutation();
  const expanded = inspection.isSuccess || inspection.isError;
  const connectionFailureMessage = inspection.data?.oauthRequired
    ? 'com_ui_mcp_inspection_authorize_first'
    : 'com_ui_mcp_server_connection_failed';
  const failureMessage = inspection.data?.incomplete
    ? 'com_ui_mcp_inspection_incomplete'
    : connectionFailureMessage;

  const observed = inspection.data?.governance;
  const { data: current } = useMCPServerDefinitionsQuery(serverName, observed != null);
  const governance = observed && (current ?? observed);
  const saved = inspection.data?.success === false && governance != null;
  const connection = governance?.connection;
  const connectionChanged = Boolean(connection?.changedFields.length);
  const tools: MCPGovernanceDefinition<MCPGovernanceToolDefinition>[] =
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
        onClick={() => (expanded ? inspection.reset() : inspection.mutate(serverName))}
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
      {(inspection.isError || inspection.data?.success === false) && (
        <p role="alert">{localize(failureMessage)}</p>
      )}
      {(inspection.data?.success || saved) && (
        <div role="status" className="space-y-3">
          {inspection.data?.success && <p>{localize('com_ui_mcp_inspection_success')}</p>}
          {saved && <p>{localize('com_ui_mcp_inspection_saved')}</p>}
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
          {inspection.data?.success && !tools.some((tool) => tool.available) && (
            <p>{localize('com_ui_mcp_no_tools')}</p>
          )}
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
