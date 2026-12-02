import React, { useState, useEffect } from 'react';
import { Copy, CopyCheck } from 'lucide-react';
import {
  Label,
  Input,
  Button,
  Spinner,
  TrashIcon,
  useToastContext,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  OGDialogContent,
  OGDialogTemplate,
} from '@librechat/client';
import {
  SystemRoles,
  apiBaseUrl,
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import { useAuthContext, useHasAccess, useResourcePermissions, MCPServerDefinition } from '~/hooks';
import { GenericGrantAccessDialog } from '~/components/Sharing';
import { useMCPServerForm } from './hooks/useMCPServerForm';
import { useLocalize, useCopyToClipboard } from '~/hooks';
import MCPServerForm from './MCPServerForm';
import { useMCPAdministration } from '../administration';
import { cn } from '~/utils';

interface MCPServerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children?: React.ReactNode;
  triggerRef?: React.MutableRefObject<HTMLDivElement | HTMLButtonElement | null>;
  server?: MCPServerDefinition | null;
}

export default function MCPServerDialog({
  open,
  onOpenChange,
  children,
  triggerRef,
  server,
}: MCPServerDialogProps) {
  const localize = useLocalize();
  const administration = useMCPAdministration();
  const dialogClassName = administration ? 'mcp-connections-dialog' : undefined;
  const overlayClassName = administration ? 'bg-transparent backdrop-blur-none' : undefined;
  const footerClassName = administration ? 'mcp-connections-dialog-footer' : undefined;
  const { user } = useAuthContext();
  const { showToast } = useToastContext();

  // State for dialogs
  const [isCopying, setIsCopying] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showRedirectUriDialog, setShowRedirectUriDialog] = useState(false);
  const [createdServerId, setCreatedServerId] = useState<string | null>(null);

  // Form hook
  const formHook = useMCPServerForm({
    server,
    onSuccess: (serverName, isOAuth) => {
      if (isOAuth) {
        setCreatedServerId(serverName);
        setShowRedirectUriDialog(true);
      } else {
        onOpenChange(false);
        setTimeout(() => {
          triggerRef?.current?.focus();
        }, 0);
      }
    },
    onClose: () => {
      onOpenChange(false);
      setTimeout(() => {
        triggerRef?.current?.focus();
      }, 0);
    },
  });

  const {
    isEditMode,
    isSubmitting,
    isDeleting,
    onSubmit,
    handleDelete,
    retryUpdateLocally,
    retryDeleteLocally,
    clearDeleteConflict,
    resetForm,
  } = formHook;

  // Reset form when dialog opens
  useEffect(() => {
    if (open) {
      resetForm();
    }
  }, [open, resetForm]);

  // Permissions
  const hasAccessToShareMcpServers = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.SHARE,
  });

  const { hasPermission, isLoading: permissionsLoading } = useResourcePermissions(
    ResourceType.MCPSERVER,
    administration ? '' : server?.dbId || '',
  );

  const canShareThisServer = hasPermission(PermissionBits.SHARE);

  const shouldShowShareButton =
    !administration &&
    server &&
    (user?.role === SystemRoles.ADMIN || canShareThisServer) &&
    hasAccessToShareMcpServers &&
    !permissionsLoading;

  const redirectUri = createdServerId
    ? `${window.location.origin}${administration ? apiBaseUrl() : ''}/api/mcp/${encodeURIComponent(createdServerId)}/oauth/callback`
    : '';

  const copyLink = useCopyToClipboard({ text: redirectUri });

  return (
    <>
      {/* Delete confirmation dialog */}
      <OGDialog
        open={showDeleteConfirm}
        onOpenChange={(isOpen) => {
          setShowDeleteConfirm(isOpen);
          if (!isOpen) clearDeleteConflict();
        }}
      >
        <OGDialogTemplate
          title={localize('com_ui_delete_mcp_server')}
          className={cn('w-11/12 max-w-md', dialogClassName)}
          overlayClassName={overlayClassName}
          footerClassName={footerClassName}
          description={localize('com_ui_mcp_server_delete_confirm', { 0: server?.serverName })}
          main={
            retryDeleteLocally && (
              <LocalDisconnectAction
                operation="delete"
                onConfirm={retryDeleteLocally}
                busy={isDeleting}
              />
            )
          }
          selection={
            <Button
              onClick={handleDelete}
              variant="destructive"
              disabled={isDeleting}
              aria-live="polite"
              aria-label={isDeleting ? localize('com_ui_deleting') : localize('com_ui_delete')}
            >
              {isDeleting ? <Spinner /> : localize('com_ui_delete')}
            </Button>
          }
        />
      </OGDialog>

      {/* Post-creation redirect URI dialog */}
      <OGDialog
        open={showRedirectUriDialog}
        onOpenChange={(isOpen) => {
          setShowRedirectUriDialog(isOpen);
          if (!isOpen) {
            onOpenChange(false);
            setCreatedServerId(null);
          }
        }}
      >
        <OGDialogContent
          showCloseButton={false}
          className={cn('w-11/12 max-w-lg', dialogClassName)}
          overlayClassName={overlayClassName}
        >
          <OGDialogHeader>
            <OGDialogTitle>{localize('com_ui_mcp_server_created')}</OGDialogTitle>
          </OGDialogHeader>
          <div className="space-y-4">
            <p className="text-sm">{localize('com_ui_redirect_uri_instructions')}</p>

            <div className="space-y-2">
              <Label htmlFor="redirect-uri-input" className="text-sm font-medium">
                {localize('com_ui_redirect_uri')}
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  id="redirect-uri-input"
                  type="text"
                  readOnly
                  value={redirectUri}
                  className="flex-1 text-text-secondary"
                />
                <Button
                  size="icon"
                  variant="outline"
                  onClick={() => {
                    if (isCopying) return;
                    showToast({ message: localize('com_ui_copied_to_clipboard') });
                    copyLink(setIsCopying);
                  }}
                  disabled={isCopying}
                  className="p-0"
                  aria-label={localize('com_ui_copy_link')}
                >
                  {isCopying ? <CopyCheck className="size-4" /> : <Copy className="size-4" />}
                </Button>
              </div>
            </div>
            <OGDialogFooter className={footerClassName}>
              <Button
                variant="default"
                onClick={() => {
                  setShowRedirectUriDialog(false);
                  onOpenChange(false);
                  setCreatedServerId(null);
                }}
              >
                {localize('com_ui_done')}
              </Button>
            </OGDialogFooter>
          </div>
        </OGDialogContent>
      </OGDialog>

      {/* Main Dialog */}
      <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
        {children}
        <OGDialogTemplate
          title={
            isEditMode ? localize('com_ui_edit_mcp_server') : localize('com_ui_add_mcp_server')
          }
          description={
            isEditMode
              ? localize('com_ui_edit_mcp_server_dialog_description', {
                  serverName: server?.serverName || '',
                })
              : undefined
          }
          showCloseButton={false}
          className={cn('w-11/12 md:max-w-3xl', dialogClassName)}
          overlayClassName={overlayClassName}
          main={
            <>
              <MCPServerForm formHook={formHook} />
              {retryUpdateLocally && (
                <LocalDisconnectAction
                  operation="update"
                  onConfirm={() => void retryUpdateLocally()}
                  busy={isSubmitting}
                />
              )}
            </>
          }
          footerClassName={cn('sm:justify-between', footerClassName)}
          leftButtons={
            isEditMode ? (
              <div className="flex items-center gap-2">
                <Button
                  variant="destructive"
                  size="sm"
                  aria-label={localize('com_ui_delete_mcp_server_name', {
                    0: server?.config?.title || server?.serverName || '',
                  })}
                  onClick={() => setShowDeleteConfirm(true)}
                  disabled={isSubmitting || isDeleting}
                >
                  <TrashIcon aria-hidden="true" />
                </Button>
                {shouldShowShareButton && server && (
                  <GenericGrantAccessDialog
                    resourceDbId={server.dbId}
                    resourceName={server.config.title || ''}
                    resourceType={ResourceType.MCPSERVER}
                  />
                )}
              </div>
            ) : null
          }
          buttons={
            <Button
              type="button"
              variant={isEditMode ? 'default' : 'submit'}
              onClick={onSubmit}
              disabled={isSubmitting}
              aria-live="polite"
              aria-label={
                isSubmitting
                  ? localize(isEditMode ? 'com_ui_updating' : 'com_ui_creating')
                  : localize(isEditMode ? 'com_ui_update_mcp_server' : 'com_ui_create_mcp_server')
              }
            >
              {isSubmitting ? (
                <Spinner className="size-4" />
              ) : (
                localize(isEditMode ? 'com_ui_update' : 'com_ui_create')
              )}
            </Button>
          }
        />
      </OGDialog>
    </>
  );
}

function LocalDisconnectAction({
  operation,
  onConfirm,
  busy,
}: {
  operation: 'update' | 'delete';
  onConfirm: () => void;
  busy: boolean;
}) {
  const localize = useLocalize();
  return (
    <div className="space-y-2 rounded-lg border border-border-light p-3">
      <p className="text-sm">{localize('com_ui_mcp_disconnect_all_locally_description')}</p>
      <Button type="button" variant="destructive" onClick={onConfirm} disabled={busy}>
        {localize(
          operation === 'update'
            ? 'com_ui_mcp_disconnect_all_locally_update'
            : 'com_ui_mcp_disconnect_all_locally_delete',
        )}
      </Button>
    </div>
  );
}
