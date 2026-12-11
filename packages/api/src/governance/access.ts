import { z } from 'zod';
import mongoose from 'mongoose';
import { createMethods, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import type { MCPToolDispatchObservation } from '~/mcp/connection';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { getGovernanceMCPOAuthBinding } from './authorization';
import { isGovernanceMCPOAuthAuthorized } from './oauth';
import type { ParsedServerConfig } from '~/mcp/types';
import { isOAuthServer } from '~/mcp/utils';
import { createGetUserGroupIds } from './groups';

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
export interface GovernedMCPAccess {
  policy: { id: string; version: number } | null;
  connections: Record<
    string,
    {
      reviewed_fingerprint: string;
      tools: Record<string, { reviewed_fingerprint: string; require_confirmation: boolean }>;
    }
  >;
}

const accessResponse: z.ZodType<GovernedMCPAccess> = z
  .object({
    policy: z
      .object({ id: z.string().uuid(), version: z.number().int().positive() })
      .strict()
      .nullable(),
    connections: z.record(connectionId, connectionAccess),
  })
  .strict()
  .refine(({ policy, connections }) => policy != null || Object.keys(connections).length === 0);

export async function loadGovernedMCPAccess(
  user: IUser,
  signal?: AbortSignal,
): Promise<GovernedMCPAccess> {
  const base = process.env.GOVERNANCE_API_BASE_URL;
  const credential = process.env.LIBRECHAT_SERVICE_CREDENTIAL;
  const tenantId = getTenantId();
  const userId = user.id ?? user._id?.toString();
  if (
    !base ||
    !credential ||
    !userId ||
    user.provider !== 'openid' ||
    !user.openidIssuer ||
    !user.openidId ||
    tenantId === SYSTEM_TENANT_ID ||
    (tenantId != null && tenantId !== process.env.PILOT_TENANT_ID) ||
    (user.tenantId ?? undefined) !== tenantId
  ) {
    throw new Error('MCP policy context is unavailable');
  }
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
  const methods = createMethods(mongoose);
  const authenticated = await methods.findUser({ _id: userId });
  if (
    !authenticated ||
    authenticated.provider !== user.provider ||
    authenticated.openidId !== user.openidId ||
    authenticated.openidIssuer !== user.openidIssuer ||
    (authenticated.tenantId ?? undefined) !== tenantId
  ) {
    throw new Error('MCP actor is unavailable');
  }
  const groups = await createGetUserGroupIds(methods)(userId);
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
  return accessResponse.parse(await response.json());
}

export async function loadGovernedMCPConfigs(
  access: GovernedMCPAccess,
): Promise<Record<string, ParsedServerConfig>> {
  const ids = Object.keys(access.connections);
  if (ids.length === 0) return {};
  return MCPServersRegistry.getInstance().getGovernedRuntimeConfigs(ids);
}

export function matchesGovernedTool(
  access: GovernedMCPAccess,
  connectionId: string,
  toolId: string,
  evidence: MCPToolDispatchObservation,
): boolean {
  if (
    evidence.status !== 'verified' ||
    evidence.connection.id !== connectionId ||
    evidence.tool.id !== toolId ||
    !evidence.connection.available ||
    !evidence.tool.available
  ) {
    return false;
  }
  const connection = access.connections[connectionId];
  const tool = connection?.tools[toolId];
  return (
    !!access.policy &&
    connection?.reviewed_fingerprint === `sha256:${evidence.connection.fingerprint}` &&
    tool?.reviewed_fingerprint === `sha256:${evidence.tool.fingerprint}`
  );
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

export async function getEligibleGovernedMCPConfig(
  user: IUser,
  serverName: string,
): Promise<ParsedServerConfig | undefined> {
  const access = await loadGovernedMCPAccess(user);
  const configs = await loadGovernedMCPConfigs(access);
  return Object.prototype.hasOwnProperty.call(configs, serverName)
    ? configs[serverName]
    : undefined;
}
