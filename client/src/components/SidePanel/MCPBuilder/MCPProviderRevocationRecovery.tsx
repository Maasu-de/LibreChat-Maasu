import { useState } from 'react';
import {
  Button,
  OGDialog,
  OGDialogTemplate,
  OGDialogTrigger,
  useToastContext,
} from '@librechat/client';
import { useRevokeMCPAuthorizationMutation } from '~/data-provider/MCP';
import { useLocalize } from '~/hooks';

export default function MCPProviderRevocationRecovery({ serverName }: { serverName: string }) {
  const [open, setOpen] = useState(false);
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const revocation = useRevokeMCPAuthorizationMutation();

  const handleRetry = async () => {
    try {
      const result = await revocation.mutateAsync({
        serverName,
        pendingProviderRevocation: 'retry',
      });
      showToast({
        message: localize(
          result.success
            ? 'com_ui_mcp_provider_retry_succeeded'
            : 'com_ui_mcp_provider_retry_failed',
        ),
        status: result.success ? 'success' : 'error',
      });
    } catch {
      showToast({ message: localize('com_ui_mcp_provider_retry_failed'), status: 'error' });
    }
  };

  const handleDiscard = async () => {
    try {
      const result = await revocation.mutateAsync({
        serverName,
        pendingProviderRevocation: 'discard',
      });
      if (!result.provider_retry_discarded) {
        showToast({ message: localize('com_ui_error'), status: 'error' });
        return;
      }
      setOpen(false);
      showToast({
        message: localize('com_ui_mcp_provider_retry_discarded'),
        status: 'warning',
      });
    } catch {
      showToast({ message: localize('com_ui_error'), status: 'error' });
    }
  };

  return (
    <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={revocation.isLoading}
        onClick={handleRetry}
      >
        {localize('com_ui_mcp_retry_provider_revocation')}
      </Button>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTrigger asChild>
          <Button type="button" size="sm" variant="outline" disabled={revocation.isLoading}>
            {localize('com_ui_mcp_discard_provider_retry')}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          title={localize('com_ui_mcp_discard_provider_retry')}
          className="mcp-connections-dialog w-11/12 max-w-md"
          overlayClassName="bg-transparent backdrop-blur-none"
          footerClassName="mcp-connections-dialog-footer"
          description={localize('com_ui_mcp_discard_provider_retry_confirm')}
          selection={
            <Button
              type="button"
              variant="destructive"
              disabled={revocation.isLoading}
              onClick={handleDiscard}
            >
              {localize('com_ui_mcp_confirm_discard_provider_retry')}
            </Button>
          }
        />
      </OGDialog>
    </div>
  );
}
