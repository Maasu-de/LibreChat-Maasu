import { randomUUID } from 'node:crypto';
import { MCP_APPROVAL_HEADER } from 'librechat-data-provider';
import type { MCPApprovalView } from 'librechat-data-provider';
import type { Request, RequestHandler, Response } from 'express';
import type { MCPApprovalPath } from './approvals';
import type { FormattedToolResponse } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import { isGovernanceMCPExecutionEnabled, isGovernancePilotEnabled } from './mode';
import { GovernedMCPDenial, GovernedMCPExecutionFailure } from './execution';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { getGovernedMCPTenant } from './authorization';
import { projectMCPCall } from './operation';
import {
  getPendingMCPApproval,
  mcpApprovalLocationSchema,
  mcpResolutionRequestSchema,
  resolveMCPApproval,
} from './approvals';

interface DirectMCPApproval {
  correlation: { conversationId: string; runId: string };
  approvalPath: MCPApprovalPath;
}

type Execute = (
  req: Request,
  connectionId: string,
  toolId: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  options?: DirectMCPApproval,
) => Promise<FormattedToolResponse>;

function respondToError(res: Response, error: unknown): void {
  if (error instanceof GovernedMCPDenial) {
    if (error.approval) {
      res.status(409).json(error.approval);
    } else if (error.decisionUnavailable) {
      res.status(503).json({ status: 'UNAVAILABLE' });
    } else {
      res.status(403).json({ status: 'DENIED' });
    }
  } else if (error instanceof GovernedMCPExecutionFailure) {
    res.status(502).json({ status: error.status, message: error.message });
  } else {
    res.status(503).json({ status: 'UNAVAILABLE' });
  }
}

export function createDirectMCPHandler(
  execute: Execute,
): (req: Request, res: Response, connectionId: string, toolName: string) => Promise<void> {
  return async (req, res, connectionId, toolName) => {
    const args = req.body;
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      res.status(400).json({ message: 'Tool arguments must be an object' });
      return;
    }
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once('close', onClose);
    res.set('Cache-Control', 'no-store');
    try {
      if (req.get(MCP_APPROVAL_HEADER) !== 'v1') {
        const [result] = await execute(req, connectionId, toolName, args, abort.signal);
        res.json({ result });
        return;
      }
      const { promise, resolve } = Promise.withResolvers<MCPApprovalView>();
      const correlation = { conversationId: randomUUID(), runId: randomUUID() };
      const approvalPath: MCPApprovalPath = { ...correlation, onPending: resolve };
      const execution = execute(req, connectionId, toolName, args, abort.signal, {
        correlation,
        approvalPath,
      });
      approvalPath.directResult = execution;
      const first = await Promise.race([
        promise.then((approval) => ({ approval })),
        execution.then(([result]) => ({ result })),
      ]);
      if ('approval' in first) {
        res.status(409).json(first.approval);
      } else {
        res.json(first);
      }
    } catch (error) {
      respondToError(res, error);
    } finally {
      res.removeListener('close', onClose);
    }
  };
}

export const readMCPApproval: RequestHandler = async (request, res) => {
  if (!isGovernancePilotEnabled() || !isGovernanceMCPExecutionEnabled()) {
    res.sendStatus(404);
    return;
  }
  res.set('Cache-Control', 'no-store');
  const { user } = request as ServerRequest;
  if (!user) {
    res.sendStatus(401);
    return;
  }
  const parsed = mcpApprovalLocationSchema.safeParse(request.query);
  if (!parsed.success) {
    res.sendStatus(400);
    return;
  }
  try {
    const tenant = getGovernedMCPTenant(user) ?? undefined;
    const { conversationId, messageId, toolCallId } = parsed.data;
    const read = () =>
      GenerationJobManager.readMCPCall(conversationId, messageId, toolCallId, {
        userId: user.id,
        tenantId: tenant,
      });
    let record = await read();
    if (!record) {
      res.json({ approval: null });
      return;
    }
    const approval =
      record.status === 'PENDING' || record.resultApprovalStatus === 'PENDING'
        ? await getPendingMCPApproval(user, parsed.data, record.arguments)
        : null;
    record = await read();
    const isPending =
      approval?.stage === 'MCP_RESULT'
        ? record?.resultApprovalStatus === 'PENDING'
        : record?.status === 'PENDING';
    res.json({
      approval: isPending ? approval : null,
      ...(record && { operation: projectMCPCall(record) }),
    });
  } catch {
    res.json({ approval: null });
  }
};

export const decideMCPApproval: RequestHandler = async (request, res) => {
  if (!isGovernancePilotEnabled() || !isGovernanceMCPExecutionEnabled()) {
    res.sendStatus(404);
    return;
  }
  res.set('Cache-Control', 'no-store');
  const { user } = request as ServerRequest;
  if (!user) {
    res.sendStatus(401);
    return;
  }
  const parsed = mcpResolutionRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    res.sendStatus(400);
    return;
  }
  const { resolution, result } = await resolveMCPApproval(user, parsed.data).catch(() => ({
    resolution: { status: 'INVALID', approval_id: parsed.data.approval_id },
    result: undefined,
  }));
  if (resolution.status === 'INVALID') {
    res.status(409).json(resolution);
    return;
  }
  if (!result) {
    res.json(resolution);
    return;
  }
  try {
    const [content] = await result;
    res.json({ ...resolution, result: content });
  } catch (error) {
    respondToError(res, error);
  }
};
