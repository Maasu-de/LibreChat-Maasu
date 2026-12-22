import { isTerminalMCPCall } from 'librechat-data-provider';
import type { MCPCallProjection, MCPCallStatus } from 'librechat-data-provider';

const labels = {
  PENDING: 'com_ui_mcp_tool_preparing',
  APPROVED: 'com_ui_mcp_tool_approved',
  DISPATCHED: 'com_assistants_running_var',
  SUCCEEDED: 'com_ui_mcp_tool_completed',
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
} as const satisfies Record<MCPCallStatus, string>;

export function getMCPCallLabel({ stage, status }: MCPCallProjection) {
  if (stage === 'MCP_RESULT' && status !== 'SUCCEEDED' && isTerminalMCPCall(status)) {
    return 'com_ui_mcp_result_withheld';
  }
  return labels[status];
}
