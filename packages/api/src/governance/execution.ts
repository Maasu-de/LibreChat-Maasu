import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { IUser } from '@librechat/data-schemas';
import type {
  MCPApprovalResolution,
  MCPCallStatus,
  MCPUnsupportedApproval,
  MCPResultSource,
} from 'librechat-data-provider';
import type { MCPApprovalPath, ToolReceiver } from './approvals';
import type { FormattedToolResponse, MCPToolCallResponse, Provider } from '~/mcp/types';
import type { MCPDispatchDenial } from './access';
import type { UserMCPConnectionOptions } from '~/mcp/types';
import type { MCPConnection } from '~/mcp/connection';
import type { MCPExecutionDetails } from './audit';
import type { GovernedTool } from './tools';
import {
  evaluateGovernedTool,
  hasGovernedMCPCredentials,
  loadGovernedMCPAccess,
  sameGovernedMCPRuntimeConfig,
} from './access';
import { createGovernanceMCPExecutionAudit } from './audit';
import { awaitMCPApproval } from './approvals';
import {
  hasUninspectableNumber,
  inspectableMCPResult,
  protectGovernedMCP,
  requiresMCPApproval,
  sameMCPProtection,
  validMCPArguments,
} from './protection';
import { getMCPToolResourceId } from './definitions';
import { GovernanceMCPOAuthStaleError } from './oauth';
import { unknownMCPOutcomeMessage } from './operation';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { MCPDispatchEvidenceError } from '~/mcp/errors';
import { formatToolContent } from '~/mcp/parsers';

export class GovernedMCPDenial extends Error {
  constructor(
    readonly detail: MCPDispatchDenial | undefined = undefined,
    readonly approval: MCPUnsupportedApproval | MCPApprovalResolution | undefined = undefined,
  ) {
    super(approval ? 'This MCP tool requires confirmation.' : 'This MCP tool is unavailable.');
  }

  get decisionUnavailable(): boolean {
    return this.detail?.reason === 'DECISION_UNAVAILABLE';
  }
}

export class GovernedMCPExecutionFailure extends Error {
  constructor(readonly status: 'FAILED' | 'OUTCOME_UNKNOWN') {
    super(status === 'FAILED' ? 'The MCP call failed.' : unknownMCPOutcomeMessage);
  }
}

type GovernedMCPFailureOutput =
  | MCPUnsupportedApproval
  | MCPApprovalResolution
  | { status: 'FAILED' | 'OUTCOME_UNKNOWN'; message: string }
  | { status: 'CANCELLED' | 'UNAVAILABLE' | 'DENIED' };

export function getGovernedMCPFailureOutput(
  error: GovernedMCPDenial | GovernedMCPExecutionFailure,
): GovernedMCPFailureOutput {
  if (error instanceof GovernedMCPExecutionFailure) {
    return { status: error.status, message: error.message };
  }
  if (error.approval) return error.approval;
  if (error.detail?.reason === 'CANCELLED') return { status: 'CANCELLED' };
  return { status: error.decisionUnavailable ? 'UNAVAILABLE' : 'DENIED' };
}

interface GovernedMCPCall extends Pick<UserMCPConnectionOptions, 'flowManager' | 'tokenMethods'> {
  user: IUser;
  connectionId: string;
  toolId: string;
  expected?: Pick<GovernedTool, 'connectionFingerprint' | 'toolFingerprint' | 'definition'>;
  toolArguments?: Record<string, unknown>;
  provider: Provider;
  options?: RequestOptions;
  conversationId?: string;
  runId?: string;
  approvalPath?: MCPApprovalPath;
  isRunDispatchAvailable?: () => Promise<boolean>;
  onUnknownOutcome?: () => void;
  operationId?: string;
  onCallStatus?: (
    status: MCPCallStatus,
    expiresAt?: number,
    resultSource?: MCPResultSource,
  ) => Promise<boolean>;
  onGovernedArguments?: (payload: string) => Promise<boolean>;
}

export async function auditSkippedMCPCall(
  user: IUser,
  connectionId: string,
  execution: Pick<MCPExecutionDetails, 'tool_id' | 'call_id' | 'conversation_id' | 'run_id'>,
): Promise<void> {
  const audit = createGovernanceMCPExecutionAudit(user, connectionId, execution.call_id);
  audit.record(
    'mcp.execution.completed',
    { ...execution, policy: null, decision: 'DENIED' },
    'NOT_EXECUTED',
  );
  await audit.flush();
}

export async function callGovernedMCPTool(
  call: GovernedMCPCall,
  connect: (options: UserMCPConnectionOptions) => Promise<MCPConnection>,
): Promise<FormattedToolResponse> {
  const { user, connectionId, toolId, options } = call;
  const signal = options?.signal;
  const execution: MCPExecutionDetails = {
    call_id: call.operationId ?? randomUUID(),
    tool_id: toolId,
    policy: null,
    decision: 'DENIED',
    ...(call.conversationId && { conversation_id: call.conversationId }),
    ...(call.runId && { run_id: call.runId }),
  };
  const connectionDenial = (reason: MCPDispatchDenial['reason']) =>
    new GovernedMCPDenial({ reason, resource: 'MCP_CONNECTION', id: connectionId });
  const toolDenial = (reason: MCPDispatchDenial['reason']) =>
    new GovernedMCPDenial({ reason, resource: 'MCP_TOOL', id: toolId });
  const assertRunDispatch = async () => {
    signal?.throwIfAborted();
    if (call.isRunDispatchAvailable && !(await call.isRunDispatchAvailable())) {
      throw connectionDenial('CANCELLED');
    }
  };
  let audit: ReturnType<typeof createGovernanceMCPExecutionAudit>;
  try {
    audit = createGovernanceMCPExecutionAudit(user, connectionId, execution.call_id);
  } catch {
    throw connectionDenial('DECISION_UNAVAILABLE');
  }

  let connection: MCPConnection | undefined;
  let dispatched = false;
  let outcome: 'SUCCESS' | 'FAILURE' | 'UNKNOWN' | 'NOT_EXECUTED' = 'NOT_EXECUTED';
  const readPolicy = async () => {
    execution.policy = null;
    const current = await loadGovernedMCPAccess(user, signal, { connectionId, toolId }).catch(
      () => {
        throw connectionDenial('DECISION_UNAVAILABLE');
      },
    );
    execution.policy = current.policy;
    const denial = evaluateGovernedTool(current, connectionId, toolId);
    if (denial) throw new GovernedMCPDenial(denial);
    return current;
  };
  try {
    await assertRunDispatch();
    const initial = await readPolicy();
    const readConfig = async () => {
      const result = (
        await MCPServersRegistry.getInstance().lookupGovernedRuntimeConfigs([connectionId])
      ).get(connectionId);
      if (!result) throw connectionDenial('MISSING');
      if ('reason' in result) throw connectionDenial(result.reason);
      return result;
    };
    const { serverName, config: serverConfig } = await readConfig();
    const open = async () => {
      if (!(await hasGovernedMCPCredentials(user.id, serverConfig))) {
        throw connectionDenial('CREDENTIALS_UNAVAILABLE');
      }
      return connect({
        user,
        serverName,
        serverConfig,
        signal,
        ephemeralConnection: true,
        allowInteractiveOAuth: false,
        flowManager: call.flowManager,
        tokenMethods: call.tokenMethods,
      }).catch((error) => {
        if (error instanceof GovernanceMCPOAuthStaleError) {
          throw connectionDenial('CREDENTIAL_CONTEXT_CHANGED');
        }
        if (error instanceof ReauthenticationRequiredError) {
          throw connectionDenial('CREDENTIALS_UNAVAILABLE');
        }
        throw connectionDenial('UNAVAILABLE');
      });
    };
    const assertCurrentConfig = async () => {
      const { serverName: currentName, config } = await readConfig();
      if (
        config.apiKey?.key !== serverConfig.apiKey?.key ||
        config.oauth?.client_secret !== serverConfig.oauth?.client_secret
      ) {
        throw connectionDenial('CREDENTIAL_CONTEXT_CHANGED');
      }
      if (currentName !== serverName || !sameGovernedMCPRuntimeConfig(serverConfig, config)) {
        throw connectionDenial('FINGERPRINT_MISMATCH');
      }
    };
    const observe = async (
      activeConnection: MCPConnection,
      knownAccess?: Awaited<ReturnType<typeof readPolicy>>,
    ) => {
      const observations = await activeConnection
        .observeToolsForDispatch(
          (name) => getMCPToolResourceId(connectionId, name) === toolId,
          signal,
        )
        .catch(() => {
          throw connectionDenial('UNAVAILABLE');
        });
      signal?.throwIfAborted();
      const observed =
        observations instanceof Map ? observations.entries().next().value : undefined;
      const evidence =
        observations instanceof Map
          ? (observed?.[1] ?? { status: 'missing' as const })
          : observations;
      const access = knownAccess ?? (await readPolicy());
      const denial = evaluateGovernedTool(access, connectionId, toolId, evidence);
      if (denial) throw new GovernedMCPDenial(denial);
      if (!observed || evidence.status !== 'verified') throw toolDenial('UNAVAILABLE');
      if (
        call.expected?.connectionFingerprint != null &&
        call.expected.connectionFingerprint !== evidence.connection.fingerprint
      ) {
        throw connectionDenial('FINGERPRINT_MISMATCH');
      }
      if (
        call.expected?.toolFingerprint != null &&
        call.expected.toolFingerprint !== evidence.tool.fingerprint
      ) {
        throw toolDenial('FINGERPRINT_MISMATCH');
      }
      return { name: observed[0], evidence, access };
    };

    type ObservedTool = Awaited<ReturnType<typeof observe>>;
    const verifyContext = async (active: MCPConnection, { evidence }: ObservedTool) => {
      await assertCurrentConfig();
      await evidence.assertSameCredentials(active).catch((error) => {
        throw connectionDenial(
          error instanceof MCPDispatchEvidenceError ? error.reason : 'UNAVAILABLE',
        );
      });
      signal?.throwIfAborted();
    };
    const args = call.toolArguments ?? {};
    if (hasUninspectableNumber(args)) throw toolDenial('DECISION_UNAVAILABLE');
    const originalArguments: Record<string, unknown> = JSON.parse(JSON.stringify(args));
    const protection = async (access: Awaited<ReturnType<typeof readPolicy>>) => {
      const reviewed = access.connections[connectionId];
      const receiver: ToolReceiver = {
        kind: 'MCP_TOOL',
        connection_id: connectionId,
        connection_fingerprint: reviewed.reviewed_fingerprint,
        tool_id: toolId,
        tool_fingerprint: reviewed.tools[toolId].reviewed_fingerprint,
      };
      if (
        call.expected &&
        `sha256:${call.expected.connectionFingerprint}` !== receiver.connection_fingerprint
      ) {
        throw connectionDenial('FINGERPRINT_MISMATCH');
      }
      if (
        call.expected &&
        `sha256:${call.expected.toolFingerprint}` !== receiver.tool_fingerprint
      ) {
        throw toolDenial('FINGERPRINT_MISMATCH');
      }
      const checked = await protectGovernedMCP(
        user,
        access.groupIds,
        {
          stage: 'MCP_ARGUMENTS',
          call_id: execution.call_id,
          receiver,
          arguments: originalArguments,
        },
        signal,
      );
      if (!checked) {
        await readPolicy();
        throw toolDenial('DATA_PROTECTION_BLOCKED');
      }
      const { policy, confirmation } = checked.evaluation;
      const toolConfirmation =
        confirmation.required && confirmation.reasons.includes('TOOL_CONFIRMATION');
      if (
        policy.id !== access.policy?.id ||
        policy.version !== access.policy.version ||
        toolConfirmation !== reviewed.tools[toolId].require_confirmation
      ) {
        throw connectionDenial('STALE');
      }
      return checked;
    };
    const checked = await protection(initial);
    const payload = JSON.stringify(checked.governed);
    if (call.onGovernedArguments && !(await call.onGovernedArguments(payload))) {
      throw connectionDenial('CANCELLED');
    }
    let approval: { id: string; expiresAt: number } | null = null;
    if (requiresMCPApproval(checked.evaluation)) {
      await assertRunDispatch();
      execution.decision = 'CONFIRMATION_REQUIRED';
      const { resolution, expiresAt } = await awaitMCPApproval({
        user,
        path: call.approvalPath,
        callId: execution.call_id,
        evaluation: checked.evaluation,
        payload,
        identity: {
          connection: { id: connectionId, name: serverName },
          tool: { id: toolId, name: call.expected?.definition.name ?? toolId },
        },
        signal,
        groupIds: initial.groupIds,
      });
      if (resolution.status !== 'APPROVED') {
        if (resolution.status !== 'UNSUPPORTED') execution.approval_status = resolution.status;
        throw new GovernedMCPDenial(undefined, resolution);
      }
      if (expiresAt == null) throw connectionDenial('DECISION_UNAVAILABLE');
      approval = { id: resolution.approval_id, expiresAt };
    }

    const assertApprovalCurrent = () => {
      if (approval && approval.expiresAt <= Date.now()) {
        execution.decision = 'CONFIRMATION_REQUIRED';
        execution.approval_status = 'EXPIRED';
        throw new GovernedMCPDenial(undefined, {
          status: 'EXPIRED',
          approval_id: approval.id,
          stage: 'MCP_ARGUMENTS',
        });
      }
    };
    const recheck = async (access: Awaited<ReturnType<typeof readPolicy>>) => {
      const current = await protection(access);
      if (!approval && current.evaluation.confirmation.required) {
        execution.decision = 'CONFIRMATION_REQUIRED';
        throw new GovernedMCPDenial(undefined, {
          status: 'UNSUPPORTED',
          stage: 'MCP_ARGUMENTS',
          confirmation: current.evaluation.confirmation,
        });
      }
      if (!sameMCPProtection(checked, current)) throw toolDenial('STALE');
      assertApprovalCurrent();
    };

    await assertRunDispatch();
    const afterApproval = approval ? await readPolicy() : initial;
    if (approval) await recheck(afterApproval);
    await assertCurrentConfig();
    connection = await open();
    const candidate = await observe(connection, afterApproval);
    await connection.dispose();
    connection = undefined;
    const current = await readPolicy();
    await assertCurrentConfig();
    // MCP server instructions arrive during initialization. Use a fresh session for dispatch.
    connection = await open();
    const reviewed = await observe(connection, current);
    if (candidate.evidence.connection.fingerprint !== reviewed.evidence.connection.fingerprint) {
      throw connectionDenial('FINGERPRINT_MISMATCH');
    }
    if (candidate.evidence.tool.fingerprint !== reviewed.evidence.tool.fingerprint) {
      throw toolDenial('FINGERPRINT_MISMATCH');
    }
    const latest = await readPolicy();
    const denial = evaluateGovernedTool(latest, connectionId, toolId, reviewed.evidence);
    if (denial) throw new GovernedMCPDenial(denial);
    if (!validMCPArguments(reviewed.evidence.inputSchema, checked.governed)) {
      throw toolDenial('INVALID_ARGUMENTS');
    }
    await verifyContext(connection, reviewed);
    await assertRunDispatch();
    signal?.throwIfAborted();
    assertApprovalCurrent();

    execution.decision = 'ALLOWED';
    audit.record('mcp.policy.decided', execution);
    audit.record('mcp.execution.attempted', execution);
    await audit.persist();
    signal?.throwIfAborted();
    await connection.dispose();
    connection = undefined;
    await readPolicy();
    await assertCurrentConfig();
    // Server instructions are initialization evidence. Reinitialize after the
    // audit write and dispatch on the same session that supplies the evidence.
    connection = await open();
    const dispatch = await observe(connection);
    await reviewed.evidence.assertCurrentGrant?.().catch(() => {
      throw connectionDenial('CREDENTIAL_CONTEXT_CHANGED');
    });
    await verifyContext(connection, dispatch);
    await assertRunDispatch();
    signal?.throwIfAborted();
    await recheck(dispatch.access);
    if (!validMCPArguments(dispatch.evidence.inputSchema, checked.governed)) {
      throw toolDenial('INVALID_ARGUMENTS');
    }
    await verifyContext(connection, dispatch);
    await assertRunDispatch();
    assertApprovalCurrent();
    if (call.onCallStatus) {
      if (!approval && !(await call.onCallStatus('APPROVED'))) {
        throw connectionDenial('CANCELLED');
      }
      if (!(await call.onCallStatus('DISPATCHED', approval?.expiresAt))) {
        assertApprovalCurrent();
        throw connectionDenial('CANCELLED');
      }
    }
    signal?.throwIfAborted();
    dispatched = true;
    const delivery = await connection.requestGovernedTool(dispatch.name, checked.governed, options);
    if ('status' in delivery) {
      throw new GovernedMCPExecutionFailure(delivery.status);
    }
    const { result } = delivery;
    // A tool can report an execution error after it has already made changes.
    if (result.isError) throw new GovernedMCPExecutionFailure('OUTCOME_UNKNOWN');
    const inspectable = call.onCallStatus && inspectableMCPResult(result);
    let singleText: string | undefined;
    if (inspectable && !inspectable.structuredContent) {
      const [first] = inspectable.content;
      if (!first) singleText = '(No response)';
      else if (inspectable.content.length === 1 && first.type === 'text') {
        singleText = first.text || '(No response)';
      }
    }
    const formatted: FormattedToolResponse = inspectable
      ? [singleText ?? JSON.stringify(inspectable), undefined]
      : formatToolContent(result as MCPToolCallResponse, call.provider);
    let format: MCPResultSource['format'] = 'unsupported';
    if (singleText != null) format = 'text';
    else if (inspectable && !hasUninspectableNumber(inspectable.structuredContent)) format = 'json';
    outcome = 'SUCCESS';
    await call.onCallStatus?.('SUCCEEDED', undefined, {
      connectionId,
      toolId,
      connectionFingerprint: `sha256:${dispatch.evidence.connection.fingerprint}`,
      toolFingerprint: `sha256:${dispatch.evidence.tool.fingerprint}`,
      format,
    });
    return formatted;
  } catch (error) {
    if (dispatched) {
      const failure =
        error instanceof GovernedMCPExecutionFailure
          ? error
          : new GovernedMCPExecutionFailure('OUTCOME_UNKNOWN');
      outcome = failure.status === 'FAILED' ? 'FAILURE' : 'UNKNOWN';
      if (outcome === 'UNKNOWN') call.onUnknownOutcome?.();
      await call.onCallStatus?.(failure.status);
      throw failure;
    }
    let failure =
      error instanceof GovernedMCPDenial ? error : connectionDenial('DECISION_UNAVAILABLE');
    if (signal?.aborted && !failure.approval) {
      failure = connectionDenial('CANCELLED');
    }
    if (failure.detail) {
      const { reason, resource } = failure.detail;
      execution.decision = 'DENIED';
      execution.denial = { reason, resource };
      delete execution.approval_status;
    }
    audit.record('mcp.policy.decided', execution);
    const result = getGovernedMCPFailureOutput(failure);
    if (result.status !== 'APPROVED') {
      await call.onCallStatus?.(result.status);
    }
    throw failure;
  } finally {
    audit.record('mcp.execution.completed', execution, outcome);
    await audit.flush();
    await connection
      ?.dispose()
      .catch(() => logger.warn('[MCP] Could not dispose governed connection'));
  }
}
