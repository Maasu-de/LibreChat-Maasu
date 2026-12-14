import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type { IUser } from '@librechat/data-schemas';
import type { FormattedToolResponse, MCPToolCallResponse, Provider } from '~/mcp/types';
import type { MCPDispatchDenial, GovernedMCPAccess } from './access';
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
import { getGovernedMCPTenant } from './authorization';
import { getMCPToolResourceId } from './definitions';
import { GovernanceMCPOAuthStaleError } from './oauth';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { MCPDispatchEvidenceError } from '~/mcp/errors';
import { formatToolContent } from '~/mcp/parsers';

interface UnsupportedToolApproval {
  status: 'UNSUPPORTED';
  stage: 'MCP_ARGUMENTS';
  confirmation: { required: true; reasons: ['TOOL_CONFIRMATION'] };
}

interface ApprovalCall {
  tenantId: string | null;
  userId: string;
  callId: string;
  conversationId?: string;
  runId?: string;
  policy: NonNullable<GovernedMCPAccess['policy']>;
  connectionId: string;
  connectionFingerprint: string;
  toolId: string;
  toolFingerprint: string;
  arguments?: Record<string, unknown>;
}

export type MCPApprovalCheck = (
  call: ApprovalCall,
) => Promise<
  | { approval_id: string; status: 'INVALID'; stage?: never }
  | { approval_id: string; status: 'REJECTED' | 'EXPIRED' | 'CANCELLED'; stage: 'MCP_ARGUMENTS' }
  | undefined
>;

export class GovernedMCPDenial extends Error {
  constructor(
    readonly detail: MCPDispatchDenial | undefined = undefined,
    readonly approval: UnsupportedToolApproval | undefined = undefined,
  ) {
    super(approval ? 'This MCP tool requires confirmation.' : 'This MCP tool is unavailable.');
  }

  get decisionUnavailable(): boolean {
    return this.detail?.reason === 'DECISION_UNAVAILABLE';
  }
}

export class GovernedMCPExecutionFailure extends Error {
  constructor(
    readonly status: 'FAILED' | 'OUTCOME_UNKNOWN',
    readonly retryMayRepeatOperation: boolean = status === 'OUTCOME_UNKNOWN',
  ) {
    const message =
      status === 'FAILED'
        ? 'The MCP call failed.'
        : 'The MCP call was sent, but its outcome could not be confirmed.';
    super(retryMayRepeatOperation ? `${message} Retrying may repeat the operation.` : message);
  }
}

interface GovernedMCPCall extends Pick<UserMCPConnectionOptions, 'flowManager' | 'tokenMethods'> {
  user: IUser;
  connectionId: string;
  toolId: string;
  expected?: Pick<GovernedTool, 'connectionFingerprint' | 'toolFingerprint'>;
  toolArguments?: Record<string, unknown>;
  provider: Provider;
  options?: RequestOptions;
  conversationId?: string;
  runId?: string;
}

export async function callGovernedMCPTool(
  call: GovernedMCPCall,
  connect: (options: UserMCPConnectionOptions) => Promise<MCPConnection>,
  checkApproval?: MCPApprovalCheck,
): Promise<FormattedToolResponse> {
  const { user, connectionId, toolId, options } = call;
  const signal = options?.signal;
  const execution: MCPExecutionDetails = {
    call_id: randomUUID(),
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
  let audit: ReturnType<typeof createGovernanceMCPExecutionAudit>;
  let tenantId: string | null;
  try {
    tenantId = getGovernedMCPTenant(user);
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
    signal?.throwIfAborted();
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
    const observe = async (activeConnection: MCPConnection, knownAccess?: GovernedMCPAccess) => {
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
    const enforceConfirmation = async (access: GovernedMCPAccess, { evidence }: ObservedTool) => {
      if (!access.policy || !access.connections[connectionId].tools[toolId].require_confirmation) {
        return;
      }
      const resolution = await checkApproval?.({
        tenantId,
        userId: user.id,
        callId: execution.call_id,
        conversationId: call.conversationId,
        runId: call.runId,
        policy: access.policy,
        connectionId,
        connectionFingerprint: evidence.connection.fingerprint,
        toolId,
        toolFingerprint: evidence.tool.fingerprint,
        arguments: call.toolArguments,
      });
      signal?.throwIfAborted();
      execution.decision = 'CONFIRMATION_REQUIRED';
      if (resolution) execution.approval_status = resolution.status;
      throw new GovernedMCPDenial(undefined, {
        status: 'UNSUPPORTED',
        stage: 'MCP_ARGUMENTS',
        confirmation: { required: true, reasons: ['TOOL_CONFIRMATION'] },
      });
    };

    connection = await open();
    const candidate = await observe(connection, initial);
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
    await verifyContext(connection, reviewed);
    await enforceConfirmation(latest, reviewed);

    execution.decision = 'ALLOWED';
    audit.record('mcp.policy.decided', execution);
    audit.record('mcp.execution.attempted', execution);
    await audit.persistAttempt();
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
    await enforceConfirmation(dispatch.access, dispatch);
    if (
      dispatch.access.policy?.id !== latest.policy?.id ||
      dispatch.access.policy?.version !== latest.policy?.version
    ) {
      throw connectionDenial('STALE');
    }
    signal?.throwIfAborted();
    dispatched = true;
    const delivery = await connection.requestGovernedTool(
      dispatch.name,
      call.toolArguments,
      options,
    );
    if ('status' in delivery) {
      throw new GovernedMCPExecutionFailure(delivery.status);
    }
    const { result } = delivery;
    // A tool can report an execution error after it has already made changes.
    if (result.isError) throw new GovernedMCPExecutionFailure('FAILED', true);
    const formatted = formatToolContent(result as MCPToolCallResponse, call.provider);
    outcome = 'SUCCESS';
    return formatted;
  } catch (error) {
    if (dispatched) {
      const failure =
        error instanceof GovernedMCPExecutionFailure
          ? error
          : new GovernedMCPExecutionFailure('OUTCOME_UNKNOWN');
      outcome = failure.status === 'FAILED' ? 'FAILURE' : 'UNKNOWN';
      throw failure;
    }
    let failure =
      error instanceof GovernedMCPDenial ? error : connectionDenial('DECISION_UNAVAILABLE');
    if (signal?.aborted) failure = connectionDenial('CANCELLED');
    if (failure.detail) {
      const { reason, resource } = failure.detail;
      execution.decision = 'DENIED';
      execution.denial = { reason, resource };
      delete execution.approval_status;
    }
    audit.record('mcp.policy.decided', execution);
    throw failure;
  } finally {
    audit.record('mcp.execution.completed', execution, outcome);
    await audit.flush();
    await connection
      ?.dispose()
      .catch(() => logger.warn('[MCP] Could not dispose governed connection'));
  }
}
