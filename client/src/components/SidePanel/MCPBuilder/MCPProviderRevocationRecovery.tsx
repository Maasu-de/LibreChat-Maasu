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
  const discard = useRevokeMCPAuthorizationMutation();

  const handleDiscard = async () => {
    try {
      const result = await discard.mutateAsync({
        serverName,
        discardPendingProviderRevocation: true,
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
    <OGDialog open={open} onOpenChange={setOpen}>
      <OGDialogTrigger asChild>
        <Button type="button" size="sm" variant="outline">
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
            disabled={discard.isLoading}
            onClick={handleDiscard}
          >
            {localize('com_ui_mcp_confirm_discard_provider_retry')}
          </Button>
        }
      />
    </OGDialog>
  );
}
