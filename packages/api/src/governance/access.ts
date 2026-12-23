import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import mongoose from 'mongoose';
import { createMethods } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { MCPToolDispatchObservation } from '~/mcp/connection';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens, ReviewedOAuthDestination } from '~/mcp/oauth';
import type { FlowStateManager } from '~/flow/manager';
import type { ParsedServerConfig } from '~/mcp/types';
import { getGovernanceMCPOAuthBinding, getGovernedMCPTenant } from './authorization';
import { connectionDefinition, reconcileMCPDefinitions } from './definitions';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { isGovernanceMCPOAuthAuthorized } from './oauth';
import { getReviewedMCPConnection } from './snapshots';
import { selectAuthorizationScopes } from '~/mcp/oauth/scopes';
import { MCPOAuthHandler } from '~/mcp/oauth/handler';
import { PENDING_STALE_MS } from '~/flow/manager';
import { createGetUserGroupIds } from './groups';
import { isOAuthServer } from '~/mcp/utils';

const connectionId = z.string().regex(/^[a-f0-9]{24}$/);
const toolId = z.string().regex(/^[a-f0-9]{64}$/);
const fingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const toolAccess = z
  .object({
    reviewed_fingerprint: fingerprint,
    require_confirmation: z.boolean(),
  })
  .strict();
const connectionAccess = z
  .object({
    reviewed_fingerprint: fingerprint,
    tools: z.record(toolId, toolAccess).refine((tools) => Object.keys(tools).length > 0),
  })
  .strict();
interface PolicyDispatchDenial {
  reason: 'NOT_IN_POLICY' | 'GROUP_ACCESS_DENIED';
  resource: { type: 'MCP_CONNECTION' | 'MCP_TOOL'; id: string };
}

const dispatchDenial: z.ZodType<PolicyDispatchDenial> = z
  .object({
    reason: z.enum(['NOT_IN_POLICY', 'GROUP_ACCESS_DENIED']),
    resource: z.discriminatedUnion('type', [
      z.object({ type: z.literal('MCP_CONNECTION'), id: connectionId }).strict(),
      z.object({ type: z.literal('MCP_TOOL'), id: toolId }).strict(),
    ]),
  })
  .strict();
export interface GovernedMCPAccess {
  policy: { id: string; version: number } | null;
  connections: Record<
    string,
    {
      reviewed_fingerprint: string;
      tools: Record<string, { reviewed_fingerprint: string; require_confirmation: boolean }>;
    }
  >;
  dispatch_denial?: PolicyDispatchDenial;
}

const accessResponse: z.ZodType<GovernedMCPAccess> = z
  .object({
    policy: z
      .object({ id: z.string().uuid(), version: z.number().int().positive() })
      .strict()
      .nullable(),
    connections: z.record(connectionId, connectionAccess),
    dispatch_denial: dispatchDenial.optional(),
  })
  .strict()
  .refine(
    ({ policy, connections, dispatch_denial }) =>
      policy != null || (!dispatch_denial && Object.keys(connections).length === 0),
  );

export async function loadGovernedMCPAccess(
  user: IUser,
  signal?: AbortSignal,
  target?: { connectionId: string; toolId: string },
): Promise<GovernedMCPAccess & { groupIds: string[] }> {
  const base = process.env.GOVERNANCE_API_BASE_URL;
  const credential = process.env.LIBRECHAT_SERVICE_CREDENTIAL;
  const userId = user.id ?? user._id?.toString();
  const tenantId = getGovernedMCPTenant(user);
  if (!base || !credential || !userId) throw new Error('MCP policy context is unavailable');
  const url = new URL(base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/\/v1\/?$/.test(url.pathname)
  ) {
    throw new Error('MCP policy service is unavailable');
  }
  url.pathname = url.pathname.replace(/\/v1\/?$/, '/api/v1/internal/mcp-access');
  if (target) {
    url.searchParams.set('connection_id', target.connectionId);
    url.searchParams.set('tool_id', target.toolId);
  }
  const methods = createMethods(mongoose);
  const authenticated = await methods.findUser({ _id: userId });
  if (
    !authenticated ||
    authenticated.provider !== user.provider ||
    authenticated.openidId !== user.openidId ||
    authenticated.openidIssuer !== user.openidIssuer ||
    (authenticated.tenantId ?? null) !== tenantId
  ) {
    throw new Error('MCP actor is unavailable');
  }
  const groups = (await createGetUserGroupIds(methods)(userId)).sort();
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url, {
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: {
      Authorization: `Bearer ${credential}`,
      'X-LibreChat-User-ID': userId,
      'X-LibreChat-Group-IDs': JSON.stringify(groups),
    },
  });
  if (!response.ok) throw new Error('MCP policy service is unavailable');
  const access = accessResponse.parse(await response.json());
  const denied = access.dispatch_denial?.resource;
  if (
    denied &&
    (!target ||
      denied.id !== (denied.type === 'MCP_CONNECTION' ? target.connectionId : target.toolId))
  ) {
    throw new Error('MCP policy decision does not match the request');
  }
  return { ...access, groupIds: groups };
}

export async function loadGovernedMCPConfigs(
  access: GovernedMCPAccess,
): Promise<Record<string, ParsedServerConfig>> {
  const ids = Object.keys(access.connections);
  if (ids.length === 0) return {};
  return MCPServersRegistry.getInstance().getGovernedRuntimeConfigs(ids);
}

export function sameGovernedMCPRuntimeConfig(
  left: ParsedServerConfig,
  right?: ParsedServerConfig,
): boolean {
  if (!right) return false;
  const runtimeConfig = ({
    title: _title,
    description: _description,
    iconPath: _iconPath,
    chatMenu: _chatMenu,
    updatedAt: _updatedAt,
    author: _author,
    ...runtime
  }: ParsedServerConfig) => runtime;
  return isDeepStrictEqual(runtimeConfig(left), runtimeConfig(right));
}

export function matchesGovernedTool(
  access: GovernedMCPAccess,
  connectionId: string,
  toolId: string,
  evidence: MCPToolDispatchObservation,
): boolean {
  return evaluateGovernedTool(access, connectionId, toolId, evidence) === undefined;
}

export type MCPDispatchDenial = {
  reason:
    | 'NOT_IN_POLICY'
    | 'GROUP_ACCESS_DENIED'
    | 'MISSING'
    | 'UNVERIFIED'
    | 'UNAVAILABLE'
    | 'STALE'
    | 'FINGERPRINT_MISMATCH'
    | 'CREDENTIALS_UNAVAILABLE'
    | 'DECISION_UNAVAILABLE'
    | 'DATA_PROTECTION_BLOCKED'
    | 'INVALID_ARGUMENTS'
    | 'INSUFFICIENT_SCOPE'
    | 'CREDENTIAL_CONTEXT_CHANGED'
    | 'CANCELLED';
  resource: 'MCP_CONNECTION' | 'MCP_TOOL';
  id: string;
};

export function evaluateGovernedTool(
  access: GovernedMCPAccess,
  connectionId: string,
  toolId: string,
  evidence?: MCPToolDispatchObservation,
): MCPDispatchDenial | undefined {
  const connectionDenied = (reason: MCPDispatchDenial['reason']): MCPDispatchDenial => ({
    reason,
    resource: 'MCP_CONNECTION',
    id: connectionId,
  });
  const toolDenied = (reason: MCPDispatchDenial['reason']): MCPDispatchDenial => ({
    reason,
    resource: 'MCP_TOOL',
    id: toolId,
  });
  if (access.dispatch_denial) {
    const { reason, resource } = access.dispatch_denial;
    return { reason, resource: resource.type, id: resource.id };
  }
  const connection = access.connections[connectionId];
  if (!access.policy || !connection) return connectionDenied('NOT_IN_POLICY');
  const tool = connection.tools[toolId];
  if (!tool) return toolDenied('NOT_IN_POLICY');
  if (!evidence) return;
  if (evidence.status === 'unavailable') {
    return evidence.resource === 'MCP_CONNECTION'
      ? connectionDenied(evidence.reason)
      : toolDenied(evidence.reason);
  }
  if (evidence.status === 'missing') return toolDenied('MISSING');
  if (evidence.status === 'unverified') return toolDenied('UNVERIFIED');
  if (evidence.connection.id !== connectionId || !evidence.connection.available)
    return connectionDenied('UNAVAILABLE');
  if (connection.reviewed_fingerprint !== `sha256:${evidence.connection.fingerprint}`)
    return connectionDenied('FINGERPRINT_MISMATCH');
  if (evidence.tool.id !== toolId || !evidence.tool.available) return toolDenied('UNAVAILABLE');
  if (tool.reviewed_fingerprint !== `sha256:${evidence.tool.fingerprint}`)
    return toolDenied('FINGERPRINT_MISMATCH');
}

export async function hasGovernedMCPCredentials(
  userId: string,
  config: ParsedServerConfig,
): Promise<boolean> {
  if (config.apiKey) {
    return config.apiKey.source === 'admin' && Boolean(config.apiKey.key) && !isOAuthServer(config);
  }
  if (!isOAuthServer(config)) return true;
  const binding = getGovernanceMCPOAuthBinding(config);
  return !!config.dbId && !!binding && isGovernanceMCPOAuthAuthorized(userId, config.dbId, binding);
}

interface ReviewedOAuthRouting extends ReviewedOAuthDestination {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
}

export async function getEligibleGovernedMCPOAuth(
  user: IUser,
  serverName: string,
  flow?: MCPOAuthFlowMetadata,
  flowManager?: FlowStateManager<MCPOAuthTokens | null>,
): Promise<{ config: ParsedServerConfig; routing: ReviewedOAuthRouting } | undefined> {
  const access = await loadGovernedMCPAccess(user);
  const configs = await loadGovernedMCPConfigs(access);
  if (!Object.prototype.hasOwnProperty.call(configs, serverName)) return;
  const config = configs[serverName];
  const routing = await getReviewedOAuthRouting(user, access, serverName, config, {
    flow,
    flowManager,
  }).catch(() => undefined);
  if (routing) return { config, routing };
}

/** Verify OAuth routing before collecting a grant with which to inspect tools and instructions. */
export async function getReviewedOAuthRouting(
  user: IUser,
  access: GovernedMCPAccess,
  serverName: string,
  config: ParsedServerConfig,
  {
    flow,
    flowManager,
    signal,
  }: {
    flow?: MCPOAuthFlowMetadata;
    flowManager?: FlowStateManager<MCPOAuthTokens | null>;
    signal?: AbortSignal;
  } = {},
): Promise<ReviewedOAuthRouting | undefined> {
  if (!config.dbId || !config.url || config.apiKey || !isOAuthServer(config)) return;
  const fingerprint = access.connections[config.dbId]?.reviewed_fingerprint;
  if (!fingerprint) return;
  const reviewed = await getReviewedMCPConnection(config.dbId, fingerprint);
  if (reviewed?.authentication.mode !== 'oauth') return;

  const { allowedDomains, allowedAddresses } =
    await MCPServersRegistry.getInstance().resolveAllowlists(
      { userId: user.id ?? user._id?.toString(), role: user.role },
      true,
    );
  const allowed = (url: string) =>
    MCPOAuthHandler.isGovernedOAuthRouteAllowed(url, allowedDomains, allowedAddresses);
  if (!(await allowed(config.url))) return;

  let discovery;
  if (!(config.oauth?.authorization_url && config.oauth.token_url && config.oauth.client_id)) {
    const timeout = AbortSignal.timeout(5000);
    discovery = await MCPOAuthHandler.discoverAuthorizationDefinition(
      config.url,
      allowedDomains,
      allowedAddresses,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    if (
      !discovery?.authorizationServer ||
      !discovery.authorizationEndpoint ||
      !discovery.tokenEndpoint ||
      !selectAuthorizationScopes(config.oauth?.scope, discovery.authorizationScope)
    )
      return;
  }
  const token = discovery?.tokenEndpoint ?? config.oauth?.token_url;
  const authorization = discovery?.authorizationEndpoint ?? config.oauth?.authorization_url;
  if (!token || !authorization) return;
  const tokenEndpoint = new URL(token).href;
  const authorizationEndpoint = new URL(authorization).href;
  const destination = {
    tokenEndpoint,
    authorizationEndpoint,
    authorizationServer: discovery?.authorizationServer,
  };
  if (
    !(await MCPOAuthHandler.isReviewedOAuthDestinationAllowed(
      destination,
      allowedDomains,
      allowedAddresses,
    ))
  ) {
    return;
  }
  if (
    flow &&
    (new URL(flow.serverUrl).href !== new URL(config.url).href ||
      !MCPOAuthHandler.matchesReviewedDestination(
        destination,
        flow.metadata,
        flow.authorizationServer,
      ))
  ) {
    return;
  }
  signal?.throwIfAborted();
  const projected = connectionDefinition(config, {
    instructions:
      typeof reviewed.serverInstructions === 'string' ? reviewed.serverInstructions : undefined,
    ...discovery,
  });
  const { definitions } = reconcileMCPDefinitions(config.dbId, projected, null);
  if (`sha256:${definitions.connection.fingerprint}` !== fingerprint) return;

  if (
    !flow &&
    !config.oauth?.client_id &&
    discovery?.authorizationServer &&
    !(discovery.registrationEndpoint && (await allowed(discovery.registrationEndpoint)))
  ) {
    const binding = getGovernanceMCPOAuthBinding(config);
    const userId = user.id ?? user._id?.toString();
    if (!binding || !userId) return;
    const flowId = MCPOAuthHandler.generateFlowId(
      userId,
      serverName,
      getGovernedMCPTenant(user) ?? undefined,
      binding,
    );
    const pending = await flowManager?.getFlowState(flowId, 'mcp_oauth');
    const metadata = pending?.metadata as MCPOAuthFlowMetadata | undefined;
    const canResume =
      pending?.status === 'PENDING' &&
      Date.now() - pending.createdAt < PENDING_STALE_MS &&
      metadata?.binding === binding &&
      metadata.governedRuntime &&
      metadata.authorizationUrl &&
      MCPOAuthHandler.matchesReviewedDestination(
        destination,
        metadata.metadata,
        metadata.authorizationServer,
      ) &&
      flowManager &&
      (await MCPOAuthHandler.hasStateMapping(metadata.state, flowId, flowManager));
    if (
      !canResume &&
      !(await MCPOAuthHandler.getReusableOAuthClient(
        userId,
        serverName,
        discovery.issuer ?? discovery.authorizationServer,
        createMethods(mongoose).findToken,
        binding,
      ))
    ) {
      return;
    }
  }
  signal?.throwIfAborted();
  return { allowedDomains, allowedAddresses, ...destination };
}
