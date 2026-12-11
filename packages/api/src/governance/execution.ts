import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { IUser } from '@librechat/data-schemas';
import type { MCPConnection } from '~/mcp/connection';
import type { MCPExecutionDetails } from './audit';
import type { FormattedToolResponse, MCPToolCallResponse, Provider } from '~/mcp/types';
import type { UserMCPConnectionOptions } from '~/mcp/types';
import { formatToolContent } from '~/mcp/parsers';
import { getMCPToolResourceId } from './definitions';
import { queueGovernanceMCPExecutionAudit } from './audit';
import {
  hasGovernedMCPCredentials,
  loadGovernedMCPAccess,
  loadGovernedMCPConfigs,
  matchesGovernedTool,
} from './access';

interface UnsupportedToolApproval {
  status: 'UNSUPPORTED';
  stage: 'MCP_ARGUMENTS';
  confirmation: { required: true; reasons: ['TOOL_CONFIRMATION'] };
}

export class GovernedMCPDenial extends Error {
  readonly approval: UnsupportedToolApproval | undefined;

  constructor(approval?: UnsupportedToolApproval) {
    super(approval ? 'This MCP tool requires confirmation.' : 'This MCP tool is unavailable.');
    this.approval = approval;
  }
}

interface GovernedMCPCall extends Pick<UserMCPConnectionOptions, 'flowManager' | 'tokenMethods'> {
  user: IUser;
  connectionId: string;
  toolName: string;
  toolArguments?: Record<string, unknown>;
  provider: Provider;
  options?: RequestOptions;
  conversationId?: string;
  runId?: string;
}

export async function callGovernedMCPTool(
  call: GovernedMCPCall,
  connect: (options: UserMCPConnectionOptions) => Promise<MCPConnection>,
): Promise<FormattedToolResponse> {
  const { user, connectionId, toolName, options } = call;
  const signal = options?.signal;
  const toolId = getMCPToolResourceId(connectionId, toolName);
  const execution: MCPExecutionDetails = {
    call_id: randomUUID(),
    tool_id: toolId,
    policy: null,
    decision: 'DENIED',
    ...(call.conversationId && { conversation_id: call.conversationId }),
    ...(call.runId && { run_id: call.runId }),
  };

  let connection: MCPConnection | undefined;
  let attempted = false;
  let decisionRecorded = false;
  const recordDecision = async () => {
    await queueGovernanceMCPExecutionAudit(user, connectionId, 'mcp.policy.decided', execution);
    decisionRecorded = true;
  };
  try {
    signal?.throwIfAborted();
    const initial = await loadGovernedMCPAccess(user, signal);
    execution.policy = initial.policy;
    if (!initial.connections[connectionId]?.tools[toolId]) throw new GovernedMCPDenial();
    const configs = await loadGovernedMCPConfigs(initial);
    const entry = Object.entries(configs).find(([, config]) => config.dbId === connectionId);
    if (!entry) throw new GovernedMCPDenial();

    const [serverName, serverConfig] = entry;
    if (!(await hasGovernedMCPCredentials(user.id, serverConfig))) throw new GovernedMCPDenial();
    connection = await connect({
      user,
      serverName,
      serverConfig,
      signal,
      ephemeralConnection: true,
      allowInteractiveOAuth: false,
      flowManager: call.flowManager,
      tokenMethods: call.tokenMethods,
    });
    const evidence = await connection.observeToolForDispatch(toolName, signal);
    const current = await loadGovernedMCPAccess(user, signal);
    execution.policy = current.policy;
    if (
      evidence.status !== 'verified' ||
      !matchesGovernedTool(current, connectionId, toolId, evidence)
    ) {
      throw new GovernedMCPDenial();
    }
    if (current.connections[connectionId].tools[toolId].require_confirmation) {
      execution.decision = 'CONFIRMATION_REQUIRED';
      throw new GovernedMCPDenial({
        status: 'UNSUPPORTED',
        stage: 'MCP_ARGUMENTS',
        confirmation: { required: true, reasons: ['TOOL_CONFIRMATION'] },
      });
    }

    execution.decision = 'ALLOWED';
    await recordDecision();
    await queueGovernanceMCPExecutionAudit(
      user,
      connectionId,
      'mcp.execution.attempted',
      execution,
    );
    const latest = await loadGovernedMCPAccess(user, signal);
    const latestConfig = (await loadGovernedMCPConfigs(latest))[serverName];
    if (
      !isDeepStrictEqual(latest.policy, current.policy) ||
      !matchesGovernedTool(latest, connectionId, toolId, evidence) ||
      !isDeepStrictEqual(latestConfig, serverConfig)
    ) {
      throw new GovernedMCPDenial();
    }
    await evidence.assertSameCredentials(connection);
    signal?.throwIfAborted();
    attempted = true;
    const result = await connection.client.request(
      { method: 'tools/call', params: { name: toolName, arguments: call.toolArguments } },
      CallToolResultSchema,
      { timeout: connection.timeout, resetTimeoutOnProgress: true, ...options },
    );
    await queueGovernanceMCPExecutionAudit(
      user,
      connectionId,
      'mcp.execution.completed',
      execution,
      result.isError ? 'FAILURE' : 'SUCCESS',
    ).catch(() => logger.error('[MCP] Could not record governed tool completion'));
    return formatToolContent(result as MCPToolCallResponse, call.provider);
  } catch (error) {
    try {
      if (!decisionRecorded) await recordDecision();
      const attemptedOutcome = signal?.aborted ? 'CANCELLED' : 'FAILURE';
      await queueGovernanceMCPExecutionAudit(
        user,
        connectionId,
        'mcp.execution.completed',
        execution,
        attempted ? attemptedOutcome : 'NOT_EXECUTED',
      );
    } catch {
      logger.error('[MCP] Could not record governed tool outcome');
    }
    throw error instanceof GovernedMCPDenial ? error : new GovernedMCPDenial();
  } finally {
    await connection
      ?.dispose()
      .catch(() => logger.warn('[MCP] Could not dispose governed connection'));
  }
}
