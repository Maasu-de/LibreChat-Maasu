import React, { useEffect } from 'react';
import { X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useFormContext } from 'react-hook-form';
import { Button, Checkbox } from '@librechat/client';
import { PermissionTypes, Permissions, QueryKeys, dataService } from 'librechat-data-provider';
import type { AgentForm } from '~/common';
import UninitializedMCPTool from './UninitializedMCPTool';
import UnconfiguredMCPTool from './UnconfiguredMCPTool';
import { useHasAccess, useLocalize } from '~/hooks';
import { useAgentPanelContext } from '~/Providers';
import MCPTool from './MCPTool';

export function GovernedMCPTools({
  tools = [],
  savedTools = [],
  toolLabels,
}: {
  tools?: string[];
  savedTools?: readonly string[];
  toolLabels?: Map<string, string>;
}) {
  const localize = useLocalize();
  const { setValue } = useFormContext<AgentForm>();
  const { data, isFetching, isSuccess, isError } = useQuery(
    [QueryKeys.mcpTools, 'agent'],
    dataService.getAgentMCPTools,
    { cacheTime: 0, staleTime: 0, retry: false, refetchOnWindowFocus: true },
  );
  useEffect(() => {
    if (isSuccess && toolLabels) {
      for (const { pluginKey, serverName, name } of data) {
        toolLabels.set(pluginKey, `${serverName} / ${name}`);
      }
    }
  }, [data, isSuccess, toolLabels]);
  const available = isSuccess && !isFetching ? data : [];
  const keys = new Set(available.map((tool) => tool.pluginKey));
  const unavailable = tools.filter((key) => key.startsWith('mcp:') && !keys.has(key));
  const savedPositions = new Map(
    savedTools.filter((key) => key.startsWith('mcp:')).map((key, index) => [key, index + 1]),
  );
  const remove = (key: string) =>
    setValue(
      'tools',
      tools.filter((id) => id !== key),
      { shouldDirty: true },
    );

  if (!isFetching && !isError && !available.length && !unavailable.length) return null;
  return (
    <fieldset className="mb-4 space-y-2 text-sm">
      <legend className="font-medium">{localize('com_ui_mcp_servers')}</legend>
      {isFetching && <span>{localize('com_ui_loading')}</span>}
      {isError && <span>{localize('com_agents_mcp_unavailable')}</span>}
      {available.map(({ pluginKey, serverName, name, requireConfirmation }) => (
        <label key={pluginKey} className="flex items-center gap-2">
          <Checkbox
            aria-labelledby={pluginKey}
            checked={tools.includes(pluginKey)}
            onCheckedChange={(checked) => {
              if (checked) {
                setValue('tools', [...tools, pluginKey], { shouldDirty: true });
              } else {
                remove(pluginKey);
              }
            }}
          />
          <span id={pluginKey} className="min-w-0 break-words">
            {serverName} / {name}
            {requireConfirmation && (
              <span className="block text-xs text-text-secondary">
                {localize('com_agents_mcp_confirmation')}
              </span>
            )}
          </span>
        </label>
      ))}
      {!isFetching && unavailable.length > 0 && (
        <ul className="space-y-2">
          {unavailable.map((key, index) => {
            const savedPosition = savedPositions.get(key);
            const isSaved = savedPosition !== undefined;
            const label =
              toolLabels?.get(key) ??
              localize(isSaved ? 'com_agents_mcp_saved_assignment' : 'com_agents_mcp_draft_tool', {
                0: savedPosition ?? index + 1,
              });
            const status = localize(
              isError ? 'com_agents_mcp_status_unavailable' : 'com_agents_mcp_blocked',
            );
            const removeLabel = localize(
              isSaved ? 'com_agents_mcp_remove_assignment' : 'com_agents_mcp_remove_draft_tool',
              { 0: label },
            );
            return (
              <li key={key} className="flex items-center justify-between gap-2 pl-6">
                <span className="min-w-0 break-words text-text-secondary">
                  {label}
                  <span className="block text-xs">
                    {isSaved ? status : localize('com_agents_mcp_draft_status', { 0: status })}
                  </span>
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 text-text-secondary"
                  aria-label={removeLabel}
                  title={removeLabel}
                  onClick={() => remove(key)}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </fieldset>
  );
}

export default function MCPTools({
  agentId,
  mcpServerNames,
  setShowMCPToolDialog,
}: {
  agentId: string;
  mcpServerNames?: string[];
  setShowMCPToolDialog: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  const localize = useLocalize();
  const { mcpServersMap } = useAgentPanelContext();
  const hasMcpAccess = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  if (!hasMcpAccess) {
    return null;
  }
  return (
    <div className="mb-4">
      <label className="text-token-text-primary mb-2 block text-sm font-medium">
        {localize('com_ui_mcp_servers')}
      </label>
      <div>
        <div className="mb-1">
          {/* Render servers with selected tools */}
          {mcpServerNames?.map((mcpServerName) => {
            const serverInfo = mcpServersMap.get(mcpServerName);
            if (!serverInfo?.isConfigured) {
              return (
                <UnconfiguredMCPTool
                  key={`${mcpServerName}-${agentId}`}
                  serverName={mcpServerName}
                />
              );
            }
            if (!serverInfo) {
              return null;
            }

            if (serverInfo?.tools?.length && serverInfo.tools.length > 0) {
              return (
                <MCPTool key={`${serverInfo.serverName}-${agentId}`} serverInfo={serverInfo} />
              );
            }

            return (
              <UninitializedMCPTool
                key={`${serverInfo.serverName}-${agentId}`}
                serverInfo={serverInfo}
              />
            );
          })}
        </div>
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setShowMCPToolDialog(true)}
            className="btn btn-neutral border-token-border-light relative h-9 w-full rounded-lg font-medium"
            aria-haspopup="dialog"
          >
            <div className="flex w-full items-center justify-center gap-2">
              {localize('com_assistants_add_mcp_server_tools')}
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}
