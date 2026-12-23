import {
  ContentTypes,
  ToolCallTypes,
  StepTypes,
  isTerminalMCPCall,
  mergeMCPCallProjection,
} from 'librechat-data-provider';
import { createHash } from 'node:crypto';
import type {
  Agents,
  MCPCallProjection,
  MCPCallStatus,
  MCPResultSource,
} from 'librechat-data-provider';

export const unknownMCPOutcomeMessage =
  'The MCP call was interrupted and may have run. Check its outcome before retrying. Retrying may repeat the operation.';
export const pausedMCPDispatchMessage: string =
  'MCP tool calls are paused for this chat run. Retrying may repeat an earlier operation.';

export const MCP_CALL_ID_MAX = 128;

export function isMCPCallIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= MCP_CALL_ID_MAX && !/[\uD800-\uDFFF]/u.test(value);
}

export interface MCPCallRecord extends MCPCallProjection {
  toolName: string;
  order?: number;
  claimed?: boolean;
  proposedArgumentsDigest?: string;
  argumentsChecked?: true;
}

export const mcpArgumentsDigest = (args: string): string =>
  createHash('sha256').update(args).digest('hex');

export function projectMCPCall(record: MCPCallRecord): MCPCallProjection {
  return {
    operationId: record.operationId,
    status: record.status,
    arguments: record.arguments,
    ...(record.stage && { stage: record.stage }),
    ...(record.resultApprovalStatus && { resultApprovalStatus: record.resultApprovalStatus }),
    ...(record.resultSource && { resultSource: record.resultSource }),
  };
}

export function advanceMCPCall(
  record: MCPCallRecord,
  status: MCPCallStatus,
  resultSource?: MCPResultSource,
): MCPCallRecord | undefined {
  if (isTerminalMCPCall(record.status) || record.status === status) return;
  if (status === 'APPROVED' && record.status !== 'PENDING') return;
  if (status === 'DISPATCHED' && record.status !== 'APPROVED') return;
  if (status === 'OUTCOME_UNKNOWN' && record.status === 'PENDING') return;
  if (record.status === 'DISPATCHED') {
    if (status !== 'SUCCEEDED' && status !== 'FAILED' && status !== 'OUTCOME_UNKNOWN') return;
  } else if (status === 'PENDING' || status === 'SUCCEEDED' || status === 'FAILED') {
    return;
  }
  return { ...record, status, ...(resultSource && { resultSource }) };
}

export function stoppedMCPStatus(status: MCPCallStatus): MCPCallStatus {
  if (isTerminalMCPCall(status)) return status;
  return status === 'DISPATCHED' ? 'OUTCOME_UNKNOWN' : 'CANCELLED';
}

export function projectMCPContent(
  content: Agents.MessageContentComplex[],
  records: Record<string, MCPCallRecord> | undefined,
  includeUnemitted = false,
  savedContent: Agents.MessageContentComplex[] = [],
): Agents.MessageContentComplex[] {
  if (!records) return content;
  const savedCalls = new Map<string, Agents.ToolCall>();
  for (const part of savedContent) {
    const call = part?.type === 'tool_call' ? part.tool_call : undefined;
    if (call?.governedMCP) savedCalls.set(call.governedMCP.operationId, call);
  }
  const seen = new Set<string>();
  const projected = content.map((part) => {
    const call = part?.type === 'tool_call' ? part.tool_call : undefined;
    const id = call?.governedMCP?.operationId;
    const record = id ? records[id] : undefined;
    if (!record || !call) return part;
    seen.add(record.operationId);
    const saved = savedCalls.get(record.operationId);
    return {
      ...part,
      tool_call: {
        ...call,
        args: record.arguments,
        governedMCP: mergeMCPCallProjection(
          saved?.governedMCP ?? call.governedMCP,
          projectMCPCall(record),
        ),
        ...(saved?.output != null && { output: saved.output }),
      },
    };
  });
  if (includeUnemitted) {
    for (const record of Object.values(records).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
      if (seen.has(record.operationId)) continue;
      const saved = savedCalls.get(record.operationId);
      projected.push({
        type: ContentTypes.TOOL_CALL,
        tool_call: {
          type: ToolCallTypes.TOOL_CALL,
          id: record.operationId,
          name: record.toolName,
          args: record.arguments,
          governedMCP: mergeMCPCallProjection(saved?.governedMCP, projectMCPCall(record)),
          output: saved?.output,
        },
      });
    }
  }
  return projected;
}

/** Run steps register positions on resume. They carry the same checked view as the content. */
export function projectMCPSteps(
  steps: Agents.RunStep[],
  records: Record<string, MCPCallRecord> | undefined,
): Agents.RunStep[] {
  if (!records) return steps;
  return steps.map((step) => {
    if (step.stepDetails.type !== StepTypes.TOOL_CALLS || !step.stepDetails.tool_calls?.length)
      return step;
    const toolCalls = step.stepDetails.tool_calls.map((call) => {
      if (!('governedMCP' in call) || !call.governedMCP) return call;
      const record = records[call.governedMCP.operationId];
      if (!record) return call;
      return { ...call, args: record.arguments, governedMCP: projectMCPCall(record) };
    });
    return { ...step, stepDetails: { ...step.stepDetails, tool_calls: toolCalls } };
  });
}
