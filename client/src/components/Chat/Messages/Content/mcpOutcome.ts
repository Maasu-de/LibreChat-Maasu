import type { MCPApprovalOutcomeView } from 'librechat-data-provider';
import { isGovernedMCPToolId } from './useGovernedMCPToolLabels';

const outcomeLabels = {
  REJECTED: 'com_ui_mcp_tool_rejected',
  EXPIRED: 'com_ui_mcp_tool_expired',
  INVALID: 'com_ui_mcp_tool_invalid',
  CANCELLED: 'com_ui_mcp_tool_cancelled',
  UNSUPPORTED: 'com_ui_mcp_tool_unsupported',
  DENIED: 'com_ui_mcp_tool_denied',
  UNAVAILABLE: 'com_ui_mcp_tool_execution_unavailable',
  NOT_EXECUTED: 'com_ui_mcp_tool_not_executed',
  FAILED: 'com_ui_mcp_tool_failed',
  OUTCOME_UNKNOWN: 'com_ui_mcp_tool_outcome_unknown',
} as const;

type MCPOutcomeLabel =
  | (typeof outcomeLabels)[keyof typeof outcomeLabels]
  | 'com_ui_mcp_result_withheld';

function isOutcome(status: string): status is keyof typeof outcomeLabels {
  return Object.hasOwn(outcomeLabels, status);
}

export const getMCPApprovalOutcomeLabel = ({
  status,
  stage,
}: MCPApprovalOutcomeView): MCPOutcomeLabel =>
  stage === 'MCP_RESULT' ? 'com_ui_mcp_result_withheld' : outcomeLabels[status];

export function getMCPOutcomeLabel(
  name: string,
  output?: string | null,
  governedMCPOutcome?: boolean,
): MCPOutcomeLabel | undefined {
  if (governedMCPOutcome !== true || !isGovernedMCPToolId(name) || !output?.startsWith('{'))
    return undefined;
  try {
    const value: unknown = JSON.parse(output);
    if (value == null || typeof value !== 'object' || !('status' in value)) return undefined;
    if (typeof value.status !== 'string' || !isOutcome(value.status)) return undefined;
    if (
      Object.keys(value).some(
        (key) => !['status', 'stage', 'approval_id', 'confirmation', 'message'].includes(key),
      )
    ) {
      return undefined;
    }
    if ('stage' in value && value.stage === 'MCP_RESULT') {
      return 'com_ui_mcp_result_withheld';
    }
    return outcomeLabels[value.status];
  } catch {
    return undefined;
  }
}
