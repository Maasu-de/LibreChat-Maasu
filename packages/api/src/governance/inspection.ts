import { logger } from '@librechat/data-schemas';
import type { MCPOAuthAttempt } from 'librechat-data-provider';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { ParsedServerConfig, ToolDiscoveryResult } from '~/mcp/types';
import type { MCPManager } from '~/mcp/MCPManager';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { RequestHandler } from 'express';
import type { ServerRequest } from '~/types/http';
import type { FlowStateManager } from '~/flow/manager';
import type { queueGovernanceMCPAudit } from './audit';
import { isGovernanceRemoteMCP, isGovernanceStoredRemoteMCP } from './mcp';
import { getGovernanceMCPOAuthAttemptId } from './callback';
import { beginMCPDefinitionInspection, recordMCPDefinitionInspection } from './fingerprints';
import { observeMCPDefinitions } from './definitions';
import { isGovernancePilotEnabled } from './mode';
import { createSafeUser } from '~/utils/env';
import { bindGovernanceMCPOAuthBrowser } from './browser';
import { MCPOAuthHandler } from '~/mcp/oauth';

type InitializationResult = Omit<ToolDiscoveryResult, 'tools'> & {
  tools?: ToolDiscoveryResult['tools'];
  success: boolean;
};

interface GovernanceMCPReinitializationDependencies {
  getRegistry: () => Pick<MCPServersRegistry, 'getServerConfig'>;
  getManager: () => Pick<MCPManager, 'disconnectUserConnection'>;
  reinitialize: (params: {
    user: ReturnType<typeof createSafeUser>;
    serverName: string;
    serverConfig: ParsedServerConfig;
    configServers?: undefined;
    userMCPAuthMap?: undefined;
    observeGovernance: true;
  }) => Promise<InitializationResult | undefined>;
  getFlowId: (userId: string, serverName: string) => Promise<string>;
  getFlowManager: () => FlowStateManager<MCPOAuthTokens | null>;
  queueAudit: typeof queueGovernanceMCPAudit;
  beginInspection?: typeof beginMCPDefinitionInspection;
}

export function createGovernanceMCPReinitialization(
  deps: GovernanceMCPReinitializationDependencies,
): RequestHandler<{ serverName: string }> {
  return async (req, res) => {
    const request = req as ServerRequest;
    const { serverName } = req.params;
    const user = createSafeUser(request.user);
    if (!user.id) {
      res.status(401).json({ error: 'User not authenticated' });
      return;
    }
    try {
      const config = await deps.getRegistry().getServerConfig(serverName, user.id);
      if (!config?.dbId || !isGovernanceStoredRemoteMCP(config)) {
        res.status(404).json({ error: `MCP server '${serverName}' not found in configuration` });
        return;
      }
      const connectionId = config.dbId;
      if (!isGovernanceRemoteMCP(config)) {
        await deps.queueAudit(request, 'mcp.inspected', connectionId, 'failure');
        res.status(400).json({ success: false, error: 'MCP routing is not allowed' });
        return;
      }
      let sequence: number | undefined;
      let result: InitializationResult | undefined;
      let oauthAttempt: MCPOAuthAttempt | undefined;
      const recordFailure = async () => {
        if (sequence != null) {
          const recorded = await recordMCPDefinitionInspection(request, config, sequence).catch(
            () => undefined,
          );
          if (recorded) return;
        }
        await deps.queueAudit(request, 'mcp.inspected', connectionId, 'failure');
      };
      try {
        if (isGovernancePilotEnabled()) {
          sequence = await (deps.beginInspection ?? beginMCPDefinitionInspection)(config);
        }
        await deps.getManager().disconnectUserConnection(user.id, serverName);
        result = await deps.reinitialize({
          user,
          serverName,
          serverConfig: config,
          configServers: undefined,
          userMCPAuthMap: undefined,
          observeGovernance: true,
        });
        if (sequence != null && result?.success && !result.oauthRequired && result.tools != null) {
          await recordMCPDefinitionInspection(
            request,
            config,
            sequence,
            result.governanceObservation ??
              observeMCPDefinitions(result.tools, config, result.serverInstructions),
          );
        }
        if (result?.success && result.oauthRequired && result.oauthUrl) {
          const authorizationUrl = new URL(result.oauthUrl);
          if (!['http:', 'https:'].includes(authorizationUrl.protocol)) {
            throw new Error('Invalid MCP authorization URL');
          }
          const id = getGovernanceMCPOAuthAttemptId(authorizationUrl.searchParams.get('state'));
          if (!id) throw new Error('MCP OAuth attempt is missing state');
          const flowId = await deps.getFlowId(user.id, serverName);
          const pending = await MCPOAuthHandler.getPendingGovernedAuthorization(
            flowId,
            deps.getFlowManager(),
            false,
            result.oauthUrl,
          );
          if (!pending) {
            throw new Error('MCP OAuth authorization is unavailable');
          }
          bindGovernanceMCPOAuthBrowser(req, res, flowId);
          oauthAttempt = { flowId, id };
        }
      } catch (error) {
        await recordFailure();
        throw error;
      }
      if (!result) {
        await recordFailure();
        res.status(500).json({ error: 'Failed to reinitialize MCP server for user' });
        return;
      }
      const { success, oauthRequired, oauthUrl } = result;
      const inspected = success && !oauthRequired;
      if (!oauthAttempt && !(sequence != null && inspected && result.tools != null)) {
        if (!inspected) await recordFailure();
        else await deps.queueAudit(request, 'mcp.inspected', connectionId, 'success');
      }
      const inspectionMessage = inspected ? 'Connection inspected' : 'Connection inspection failed';
      res.json({
        success: inspected || oauthAttempt != null,
        message: oauthAttempt ? 'OAuth authorization required' : inspectionMessage,
        oauthUrl: oauthAttempt ? oauthUrl : null,
        serverName,
        oauthRequired,
        ...(oauthAttempt && { oauthAttempt }),
      });
    } catch {
      logger.error('[MCP Reinitialize] Unexpected error', 'MCP operation failed');
      res.status(500).json({ error: 'Internal server error' });
    }
  };
}
