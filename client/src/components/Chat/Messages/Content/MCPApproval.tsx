import { useRef } from 'react';
import { Button } from '@librechat/client';
import { isTerminalMCPCall, mergeMCPCallProjection } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { MCPApprovalDecision, MCPCallProjection } from 'librechat-data-provider';
import { useCategoryLabel } from '~/components/Chat/Input/labels';
import { useMessageContext } from '~/Providers';
import { useMCPApproval } from '~/data-provider/MCP/approvals';
import { useAuthContext, useLocalize } from '~/hooks';

export default function MCPApproval({
  children,
  operation,
}: {
  children: (operation: MCPCallProjection) => ReactNode;
  operation: MCPCallProjection;
}) {
  const localize = useLocalize();
  const categoryLabel = useCategoryLabel();
  const { user } = useAuthContext();
  const { messageId, conversationId } = useMessageContext();
  const {
    approval,
    operation: current,
    resolve,
  } = useMCPApproval(user?.id, conversationId ?? '', messageId ?? '', operation.operationId);
  const submitted = useRef<string>();
  const checked = mergeMCPCallProjection(operation, current) ?? operation;
  if (
    !approval ||
    (approval.stage === 'MCP_RESULT'
      ? checked.resultApprovalStatus !== 'PENDING'
      : isTerminalMCPCall(checked.status)) ||
    approval.expires_at * 1000 <= Date.now()
  )
    return <>{children(checked)}</>;

  const decide = (decision: MCPApprovalDecision) => {
    if (submitted.current === approval.approval_id) return;
    submitted.current = approval.approval_id;
    resolve.mutate(
      { approval_id: approval.approval_id, token: approval.token, decision },
      {
        onError: () => {
          if (submitted.current === approval.approval_id) submitted.current = undefined;
        },
      },
    );
  };
  const isResult = approval.stage === 'MCP_RESULT';
  const disabled = submitted.current === approval.approval_id;
  return (
    <section
      aria-label={localize('com_ui_mcp_awaiting_approval')}
      className="my-2 grid gap-2 rounded-lg border border-border-light bg-surface-secondary p-3 text-sm"
    >
      <p className="font-medium" aria-live="polite">
        {localize(resolve.isError ? 'com_ui_mcp_approval_failed' : 'com_ui_mcp_awaiting_approval')}
      </p>
      <p className="break-all">
        {approval.connection.name} / {approval.tool.name}
      </p>
      {approval.model && (
        <p>
          {approval.model.model_id} ({approval.model.tier})
        </p>
      )}
      {approval.confirmation.reasons.includes('DATA_PROTECTION_WARN') && (
        <div className="text-text-warning">
          <p>{localize('com_ui_mcp_approval_warning')}</p>
          {!!approval.warningCategories?.length && (
            <ul className="list-disc ps-5">
              {approval.warningCategories.map((category, index) => (
                <li key={`${category}-${index}`}>{categoryLabel({ category })}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <details>
        <summary className="cursor-pointer">
          {localize(isResult ? 'com_ui_mcp_review_result' : 'com_ui_mcp_review_arguments')}
        </summary>
        <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all">
          {JSON.stringify(JSON.parse(isResult ? approval.payload : checked.arguments), null, 2)}
        </pre>
      </details>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => decide('APPROVE')} disabled={disabled}>
          {localize(isResult ? 'com_ui_mcp_approve_transfer' : 'com_ui_mcp_approve_run')}
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => decide('REJECT')}
          disabled={disabled}
        >
          {localize('com_ui_mcp_reject')}
        </Button>
      </div>
    </section>
  );
}
