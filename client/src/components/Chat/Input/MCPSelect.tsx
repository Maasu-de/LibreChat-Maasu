import React, { memo, useEffect, useMemo } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { TooltipAnchor } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import MCPServerMenuItem from '~/components/MCP/MCPServerMenuItem';
import MCPConfigDialog from '~/components/MCP/MCPConfigDialog';
import StackedMCPIcons from '~/components/MCP/StackedMCPIcons';
import { useHasAccess, useLocalize } from '~/hooks';
import { useBadgeRowContext } from '~/Providers';
import { cn } from '~/utils';

function MCPSelectContent() {
  const localize = useLocalize();
  const context = useBadgeRowContext();
  const { conversationId, storageContextKey, mcpServerManager: manager } = context ?? {};

  const menuStore = Ariakit.useMenuStore({ focusLoop: true });
  const isOpen = menuStore.useState('open');
  const hasOptions =
    !!manager?.menuServers.length ||
    !!manager?.hasUnavailableSelection ||
    !!manager?.hiddenPendingOAuthServers.length;
  const isChecking = manager?.governedRuntime && manager.isFetchingConnectionStatus;
  useEffect(() => {
    if (!hasOptions && !isChecking) menuStore.setOpen(false);
  }, [hasOptions, isChecking, menuStore]);

  const selectedServers = useMemo(() => {
    if (!manager?.mcpValues || manager.mcpValues.length === 0) {
      return [];
    }
    const selectedSet = new Set(manager.mcpValues);
    return manager.selectableServers?.filter((s) => selectedSet.has(s.serverName));
  }, [manager?.selectableServers, manager?.mcpValues]);

  const displayText = useMemo(() => {
    const count = manager?.governedRuntime ? selectedServers?.length : manager?.mcpValues?.length;
    const selectedCount = count ?? 0;
    if (selectedCount === 0) {
      return null;
    }
    if (selectedCount === 1) {
      if (manager?.governedRuntime) {
        return selectedServers?.[0]?.config?.title ?? selectedServers?.[0]?.serverName;
      }
      const server = manager?.selectableServers?.find(
        (s) => s.serverName === manager?.mcpValues?.[0],
      );
      return server?.config?.title || manager?.mcpValues?.[0];
    }
    return localize('com_ui_x_selected', { 0: selectedCount });
  }, [
    manager?.selectableServers,
    manager?.mcpValues,
    manager?.governedRuntime,
    selectedServers,
    localize,
  ]);

  if (!manager) {
    return null;
  }

  const {
    isPinned,
    mcpValues,
    isInitializing,
    placeholderText,
    connectionStatus,
    selectableServers,
    menuServers,
    getConfigDialogProps,
    hiddenPendingOAuthServers,
    cancelOAuthFlow,
    toggleServerSelection,
    getServerStatusIconProps,
  } = manager;

  if (!manager.governedRuntime && !isPinned && mcpValues?.length === 0) {
    return null;
  }

  const configDialogProps = getConfigDialogProps();
  const showMenu = hasOptions || (isOpen && isChecking);

  return (
    <>
      <Ariakit.MenuProvider store={menuStore}>
        <TooltipAnchor
          description={placeholderText}
          disabled={isOpen}
          render={
            <Ariakit.MenuButton
              aria-label={displayText || placeholderText}
              className={cn(
                'group relative inline-flex items-center justify-center gap-1.5',
                'border border-border-medium text-sm font-medium transition-all',
                'h-9 min-w-9 rounded-full bg-transparent px-2.5 shadow-sm',
                'hover:bg-surface-hover hover:shadow-md active:shadow-inner',
                'md:w-fit md:justify-start md:px-3',
                isOpen && 'bg-surface-hover',
                !showMenu && 'hidden',
              )}
            />
          }
        >
          <StackedMCPIcons selectedServers={selectedServers} maxIcons={3} iconSize="sm" />
          <span className="hidden truncate text-text-primary md:block">
            {displayText || placeholderText}
          </span>
          <ChevronDown
            className={cn(
              'hidden h-3 w-3 text-text-secondary transition-transform md:block',
              isOpen && 'rotate-180',
            )}
          />
        </TooltipAnchor>

        <Ariakit.Menu
          portal={true}
          gutter={8}
          modal={true}
          unmountOnHide={true}
          aria-label={localize('com_ui_mcp_servers')}
          className={cn(
            'z-50 flex min-w-[260px] max-w-[320px] flex-col rounded-xl',
            'border border-border-light bg-presentation p-1.5 shadow-lg',
            'origin-top opacity-0 transition-[opacity,transform] duration-200 ease-out',
            'data-[enter]:scale-100 data-[enter]:opacity-100',
            'scale-95 data-[leave]:scale-95 data-[leave]:opacity-0',
          )}
        >
          <div className="flex max-h-[320px] flex-col gap-1 overflow-y-auto">
            {!hasOptions && isChecking && (
              <Ariakit.MenuItem disabled>{localize('com_ui_loading')}</Ariakit.MenuItem>
            )}
            {menuServers.map((server) => (
              <MCPServerMenuItem
                key={server.serverName}
                server={server}
                isSelected={mcpValues?.includes(server.serverName) ?? false}
                configurationOnly={manager.governedRuntime && !selectableServers.includes(server)}
                connectionStatus={connectionStatus}
                isInitializing={isInitializing}
                statusIconProps={getServerStatusIconProps(server.serverName)}
                onToggle={toggleServerSelection}
              />
            ))}
            {hiddenPendingOAuthServers.map((serverName) => (
              <Ariakit.MenuItem
                key={serverName}
                className="rounded-lg px-2 py-1.5 text-sm text-text-primary data-[active-item]:bg-surface-hover"
                onClick={() => cancelOAuthFlow(serverName)}
              >
                {localize('com_ui_mcp_cancel_authorization')} · {serverName}
              </Ariakit.MenuItem>
            ))}
            {manager.governedRuntime && manager.hasUnavailableSelection && (
              <Ariakit.MenuItem
                className="rounded-lg px-2 py-1.5 text-sm text-text-primary data-[active-item]:bg-surface-hover"
                onClick={() => manager.setMCPValues([])}
              >
                {localize('com_ui_mcp_clear_selection')}
              </Ariakit.MenuItem>
            )}
          </div>
        </Ariakit.Menu>
      </Ariakit.MenuProvider>
      {configDialogProps && (
        <MCPConfigDialog
          {...configDialogProps}
          conversationId={conversationId}
          storageContextKey={storageContextKey}
        />
      )}
    </>
  );
}

function MCPSelect() {
  const context = useBadgeRowContext();
  const manager = context?.mcpServerManager;
  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });

  if (!manager?.governedRuntime && (!canUseMcp || !manager?.menuServers.length)) {
    return null;
  }

  return <MCPSelectContent />;
}

export default memo(MCPSelect);
