import { useState, useRef } from 'react';
import { Button, MCPIcon } from '@librechat/client';
import { PermissionBits, hasPermissions } from 'librechat-data-provider';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerDefinition } from '~/hooks';
import MCPServerDialog from './MCPServerDialog';
import { getStatusDotColor } from './MCPStatusBadge';
import MCPCardActions from './MCPCardActions';
import { useMCPServerManager, useLocalize } from '~/hooks';
import { cn } from '~/utils';
import MCPInspection from './MCPInspection';
import MCPProviderRevocationRecovery from './MCPProviderRevocationRecovery';
import { useMCPAdministration } from './administration';

interface MCPServerCardProps {
  server: MCPServerDefinition;
  getServerStatusIconProps: (serverName: string) => MCPServerStatusIconProps;
  canCreateEditMCPs: boolean;
}

/**
 * Compact card component for displaying an MCP server with status and actions.
 *
 * Visual design:
 * - Status shown via colored dot on icon (no separate badge - avoids redundancy)
 * - Action buttons clearly indicate available operations
 * - Consistent with MCPServerMenuItem in chat dropdown
 */
export default function MCPServerCard({
  server,
  getServerStatusIconProps,
  canCreateEditMCPs,
}: MCPServerCardProps) {
  const localize = useLocalize();
  const administration = useMCPAdministration();
  const triggerRef = useRef<HTMLDivElement>(null);
  const { initializeServer, revokeOAuthForServer, getOAuthUrl, cancelOAuthFlow } =
    useMCPServerManager();
  const [dialogOpen, setDialogOpen] = useState(false);

  const statusIconProps = getServerStatusIconProps(server.serverName);
  const {
    serverStatus,
    onConfigClick,
    isInitializing,
    canCancel,
    onCancel,
    hasCustomUserVars = false,
  } = statusIconProps;
  const oauthUrl = administration && isInitializing ? getOAuthUrl(server.serverName) : null;
  const recoveredOAuth =
    administration &&
    !oauthUrl &&
    canCancel &&
    serverStatus?.connectionState === 'connecting' &&
    serverStatus.requiresOAuth;

  const canEditThisServer = hasPermissions(server.effectivePermissions, PermissionBits.EDIT);
  const displayName = server.config?.title || server.serverName;
  const description = server.config?.description;
  const authorized =
    administration &&
    serverStatus?.authorizationComplete === true &&
    serverStatus.connectionState === 'disconnected';
  const actionStatus = authorized
    ? { ...serverStatus, connectionState: 'connected' as const }
    : serverStatus;
  const statusDotColor = getStatusDotColor(actionStatus, isInitializing);
  const canEdit = canCreateEditMCPs && canEditThisServer;
  const inspectionRevision =
    administration &&
    (server.config.updatedAt ??
      JSON.stringify([
        server.config.type,
        'url' in server.config ? server.config.url : undefined,
        server.config.apiKey,
        server.config.oauth,
      ]));

  const handleInitialize = () => {
    /** If server has custom user vars and is not already connected, show config dialog first
     *  This ensures users can enter credentials before initialization attempts
     */
    if (hasCustomUserVars && serverStatus?.connectionState !== 'connected') {
      onConfigClick({ stopPropagation: () => {}, preventDefault: () => {} } as React.MouseEvent);
      return;
    }
    initializeServer(server.serverName);
  };

  const handleRevoke = () => {
    revokeOAuthForServer(server.serverName);
  };

  const handleCancel = (event: React.MouseEvent) => {
    if (!administration) return onCancel(event);
    event.stopPropagation();
    event.preventDefault();
    cancelOAuthFlow(server.serverName);
  };

  const handleEditClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setDialogOpen(true);
  };

  // Determine status text for accessibility
  const getStatusText = () => {
    if (isInitializing) return localize('com_nav_mcp_status_initializing');
    if (authorized) return localize('com_ui_mcp_authorized');
    if (!serverStatus) return localize('com_nav_mcp_status_unknown');
    const { connectionState, requiresOAuth } = serverStatus;
    if (connectionState === 'connected') return localize('com_nav_mcp_status_connected');
    if (connectionState === 'connecting') return localize('com_nav_mcp_status_connecting');
    if (connectionState === 'error') return localize('com_nav_mcp_status_error');
    if (connectionState === 'disconnected') {
      return requiresOAuth
        ? localize('com_nav_mcp_status_needs_auth')
        : localize('com_nav_mcp_status_disconnected');
    }
    return localize('com_nav_mcp_status_unknown');
  };

  return (
    <>
      <div
        className={cn(
          'mcp-server-card group flex items-center gap-3 rounded-lg px-3 py-2.5',
          'border border-border-light bg-transparent',
        )}
        aria-label={`${displayName} - ${getStatusText()}`}
      >
        {/* Server Icon with Status Dot */}
        <div className="relative flex-shrink-0">
          {!administration && server.config?.iconPath ? (
            <img
              src={server.config.iconPath}
              className="size-8 rounded-lg object-cover"
              alt=""
              aria-hidden="true"
            />
          ) : (
            <div className="flex size-8 items-center justify-center rounded-lg bg-surface-tertiary">
              <MCPIcon className="size-5 text-text-secondary" aria-hidden="true" />
            </div>
          )}
          {/* Status dot - color indicates connection state */}
          <div
            className={cn(
              'absolute -bottom-0.5 -right-0.5 size-3 rounded-full',
              'border-2 border-surface-primary',
              statusDotColor,
              (isInitializing || serverStatus?.connectionState === 'connecting') && 'animate-pulse',
            )}
            aria-hidden="true"
          />
        </div>

        {/* Server Info */}
        <div className="mcp-server-info min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-text-primary">{displayName}</div>
          {description && <p className="truncate text-xs text-text-secondary">{description}</p>}
          {authorized && !isInitializing && (
            <p className="text-xs text-text-secondary">{localize('com_ui_mcp_authorized')}</p>
          )}
          {oauthUrl && (
            <a
              href={oauthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-text-primary underline focus-visible:outline"
            >
              {localize('com_ui_mcp_continue_oauth')}
            </a>
          )}
          {recoveredOAuth && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
              <span>{localize('com_ui_mcp_oauth_pending')}</span>
              <Button size="sm" variant="outline" onClick={handleCancel}>
                {localize('com_ui_mcp_cancel_authorization')}
              </Button>
            </div>
          )}
          {administration && serverStatus?.providerRevocationPending && (
            <MCPProviderRevocationRecovery serverName={server.serverName} />
          )}
        </div>

        {/* Actions */}
        <div className="flex-shrink-0">
          <MCPCardActions
            serverName={server.serverName}
            serverStatus={actionStatus}
            isInitializing={isInitializing}
            canCancel={canCancel && !recoveredOAuth}
            hasCustomUserVars={!administration && hasCustomUserVars}
            canEdit={canEdit}
            editButtonRef={triggerRef}
            onEditClick={handleEditClick}
            onConfigClick={onConfigClick}
            onInitialize={handleInitialize}
            onCancel={handleCancel}
            onRevoke={handleRevoke}
          />
        </div>
      </div>

      {administration && (
        <MCPInspection
          key={`${server.dbId ?? server.serverName}:${inspectionRevision}:${serverStatus?.authorizationComplete === true}`}
          serverName={server.serverName}
        />
      )}

      {/* Edit Dialog - separate from card */}
      {canEdit && (
        <MCPServerDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          triggerRef={triggerRef}
          server={server}
        />
      )}
    </>
  );
}
