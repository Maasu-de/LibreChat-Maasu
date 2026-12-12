import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from '~/mcp/oauth';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  cancelGovernanceMCPOAuthGeneration,
  getGovernanceMCPOAuthAttemptId,
  getGovernanceMCPOAuthGeneration,
} from './oauth';
import { getGovernanceMCPOAuthBinding } from './authorization';

export async function resolveGovernanceMCPOAuthAttempt(
  flow: MCPOAuthFlowMetadata,
  fallbackConfig: () => Promise<ParsedServerConfig | undefined>,
) {
  const id = getGovernanceMCPOAuthAttemptId(flow.state);
  if (!id) return;
  if (flow.governedAttempt) return { id, ...flow.governedAttempt, registered: true };
  const config = await fallbackConfig();
  if (!config?.dbId || getGovernanceMCPOAuthBinding(config) !== flow.binding) return;
  const generation = await getGovernanceMCPOAuthGeneration(flow.userId, config.dbId);
  return { id, connectionId: config.dbId, generation, registered: false };
}

export async function failGovernanceMCPOAuthAttempt(
  manager: FlowStateManager<MCPOAuthTokens | null>,
  flowId: string,
  flow: MCPOAuthFlowMetadata,
  fallbackConfig: () => Promise<ParsedServerConfig | undefined>,
) {
  const attempt = await resolveGovernanceMCPOAuthAttempt(flow, fallbackConfig);
  if (
    !attempt ||
    !(await cancelGovernanceMCPOAuthGeneration(
      flow.userId,
      attempt.connectionId,
      attempt.generation,
      attempt.id,
      undefined,
      attempt.registered,
    ))
  ) {
    return;
  }
  await manager.publishOAuthAttempt(flowId, attempt.id, {
    status: 'FAILED',
    error: 'OAuth authorization failed',
    failedAt: Date.now(),
  });
  return attempt.connectionId;
}
