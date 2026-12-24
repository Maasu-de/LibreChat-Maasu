import { randomUUID } from 'node:crypto';
import { MCP_APPROVAL_HEADER } from 'librechat-data-provider';
import type { MCPResultSource, MCPUnsupportedApproval } from 'librechat-data-provider';
import type { MCPApprovalPath, ModelReceiver, ToolReceiver } from './approvals';
import type { MCPExecutionDetails } from './audit';
import type { ServerRequest } from '~/types/http';
import { awaitMCPApproval } from './approvals';
import { createGovernanceMCPExecutionAudit } from './audit';
import { loadGovernedMCPAccess } from './access';
import { isGovernanceConversationDeleted } from './deletion';
import {
  mcpResultPayload,
  protectGovernedMCP,
  requiresMCPApproval,
  sameMCPProtection,
} from './protection';

export interface MCPHistoryResult {
  operationId: string;
  source: MCPResultSource;
  output: string;
}

type Transfer = NonNullable<MCPExecutionDetails['result_transfer']>;
export type ResultDecision =
  | { status: Exclude<Transfer['status'], 'AUTHORIZED'>; unsupported?: MCPUnsupportedApproval }
  | {
      status: 'AUTHORIZED';
      content: string;
      receiver: ModelReceiver;
      policy: NonNullable<MCPExecutionDetails['policy']>;
      groupIds: string[];
      expiresAt?: number;
    };

export type CheckedMCPHistory = Array<{ result: MCPHistoryResult; decision: ResultDecision }>;

export async function auditMCPResultWithholding(
  req: ServerRequest,
  result: MCPHistoryResult,
  reviewed: Extract<ResultDecision, { status: 'AUTHORIZED' }>,
  status: 'EXPIRED' | 'INVALID' | 'UNAVAILABLE' | 'CANCELLED',
): Promise<void> {
  const user = req.user;
  if (!user) throw new Error('MCP result has no authenticated actor');
  const audit = createGovernanceMCPExecutionAudit(user, result.source.connectionId, randomUUID());
  audit.record('mcp.result.decided', {
    call_id: result.operationId,
    tool_id: result.source.toolId,
    policy: reviewed.policy,
    decision: 'DENIED',
    conversation_id: req.governanceGeneration?.streamId ?? req.body.conversationId,
    run_id: req.governanceMCPRunId,
    result_transfer: { model_id: reviewed.receiver.model_id, tier: reviewed.receiver.tier, status },
  });
  await audit.persist();
}

const toReceiver = (source: MCPResultSource): ToolReceiver => ({
  kind: 'MCP_TOOL',
  connection_id: source.connectionId,
  tool_id: source.toolId,
  connection_fingerprint: source.connectionFingerprint,
  tool_fingerprint: source.toolFingerprint,
});

function resultApprovalPath(req: ServerRequest, operationId: string): MCPApprovalPath | undefined {
  const conversationId = req.governanceGeneration?.streamId;
  const messageId = req.governanceMCPResponseId;
  const runId = req.governanceMCPRunId;
  const user = req.user;
  if (!conversationId || !messageId || !runId || !user || req.get(MCP_APPROVAL_HEADER) !== 'v1') {
    return;
  }
  return {
    conversationId,
    runId,
    location: { conversationId, messageId, toolCallId: operationId },
    isCurrent: async () =>
      !(await isGovernanceConversationDeleted(user.id, conversationId)) &&
      !!(await req.isGovernanceGenerationCurrent?.()),
  };
}

export async function protectMCPResultForModel({
  req,
  result,
  model,
  signal,
  canPrompt,
}: {
  req: ServerRequest;
  result: MCPHistoryResult;
  model: string;
  signal?: AbortSignal;
  canPrompt: boolean;
}): Promise<ResultDecision> {
  const user = req.user;
  if (!user) throw new Error('MCP result has no authenticated actor');
  const { operationId, source, output } = result;
  const source_tool = toReceiver(source);
  const path = canPrompt ? resultApprovalPath(req, operationId) : undefined;
  const transfer: Transfer = { model_id: model, status: 'UNAVAILABLE' };
  const execution: MCPExecutionDetails = {
    call_id: operationId,
    tool_id: source.toolId,
    policy: null,
    decision: 'DENIED',
    conversation_id: req.governanceGeneration?.streamId ?? req.body.conversationId,
    run_id: req.governanceMCPRunId,
    result_transfer: transfer,
  };
  const withhold = (
    status: Exclude<Transfer['status'], 'AUTHORIZED'>,
    unsupported?: MCPUnsupportedApproval,
  ) => {
    transfer.status = status;
    return { status, unsupported };
  };
  // The result can be considered by concurrent receivers. Each event has its own outbox batch.
  const audit = createGovernanceMCPExecutionAudit(user, source.connectionId, randomUUID());
  try {
    const payload = mcpResultPayload(output, source.format);
    if (!payload) {
      return withhold('UNSUPPORTED');
    }
    const check = async () => {
      const access = await loadGovernedMCPAccess(user, signal, {
        connectionId: source.connectionId,
        toolId: source.toolId,
      });
      execution.policy = access.policy;
      if (!access.policy) return;
      const checked = await protectGovernedMCP(
        user,
        access.groupIds,
        {
          stage: 'MCP_RESULT',
          call_id: operationId,
          source_tool,
          model,
          result: payload,
        },
        signal,
      );
      if (
        !checked ||
        checked.evaluation.policy.id !== access.policy.id ||
        checked.evaluation.policy.version !== access.policy.version ||
        checked.evaluation.target.stage !== 'MCP_RESULT'
      )
        return;
      return { checked, receiver: checked.evaluation.target.receiver, groupIds: access.groupIds };
    };
    const initial = await check();
    if (!initial) {
      return withhold('DENIED');
    }
    const { checked, receiver } = initial;
    let groupIds = initial.groupIds;
    transfer.tier = receiver.tier;
    const parts = checked.governed.content;
    const part = Array.isArray(parts) && parts.length === 1 ? parts[0] : undefined;
    const content =
      source.format === 'text' && typeof part?.text === 'string'
        ? part.text
        : JSON.stringify(checked.governed);
    let expiresAt: number | undefined;
    if (requiresMCPApproval(checked.evaluation)) {
      const tool = req.governanceMCPTools?.get(source.toolId);
      const result = await awaitMCPApproval({
        user,
        path,
        callId: operationId,
        evaluation: checked.evaluation,
        payload: JSON.stringify(content),
        identity: {
          connection: { id: source.connectionId, name: tool?.serverName ?? source.connectionId },
          tool: { id: source.toolId, name: tool?.definition.name ?? source.toolId },
        },
        signal,
        groupIds: initial.groupIds,
      });
      if (result.resolution.status !== 'APPROVED') {
        return withhold(
          result.resolution.status,
          result.resolution.status === 'UNSUPPORTED' ? result.resolution : undefined,
        );
      }
      expiresAt = result.expiresAt;
      const current = await check();
      if (
        !current ||
        !sameMCPProtection(checked, current.checked) ||
        !(await path?.isCurrent?.())
      ) {
        return withhold('INVALID');
      }
      if (expiresAt == null || expiresAt <= Date.now()) {
        return withhold('EXPIRED');
      }
      groupIds = current.groupIds;
    }
    signal?.throwIfAborted();
    transfer.status = 'AUTHORIZED';
    execution.decision = 'ALLOWED';
    return {
      status: 'AUTHORIZED' as const,
      content,
      receiver,
      expiresAt,
      policy: checked.evaluation.policy,
      groupIds,
    };
  } catch {
    return withhold(signal?.aborted ? 'CANCELLED' : 'UNAVAILABLE');
  } finally {
    audit.record('mcp.result.decided', execution);
    await audit.persist();
  }
}

export async function checkMCPHistory(
  req: ServerRequest,
  model: string,
  signal?: AbortSignal,
): Promise<CheckedMCPHistory> {
  return Promise.all(
    (req.governanceMCPHistory ?? []).map(async (result) => ({
      result,
      decision: await protectMCPResultForModel({ req, result, model, signal, canPrompt: false }),
    })),
  );
}
