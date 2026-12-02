import { createHash } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  MCPGovernanceConnectionDefinition,
  MCPGovernanceDefinition,
  MCPGovernanceDefinitions,
  MCPGovernanceToolDefinition,
  MCPOptions,
} from 'librechat-data-provider';
import { isOAuthServer } from '~/mcp/utils';

export interface MCPDefinitionChange {
  tool_id?: string;
  previous_fingerprint: string;
  current_fingerprint: string;
  changed_fields: string[];
}

function canonical(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, (entry as Record<string, unknown>)[key]]),
        )
      : entry,
  );
}

function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value)!).digest('hex');
}

export function redactMCPDefinition<T>(value: T, secrets: readonly (string | undefined)[]): T {
  const known = secrets.filter((secret): secret is string => Boolean(secret));
  if (!known.length) return value;
  const redact = (text: string) =>
    known.reduce(
      (current, secret) =>
        current === secret || secret.length >= 8
          ? current.replaceAll(secret, '[redacted]')
          : current,
      text,
    );
  const visit = (entry: unknown): unknown => {
    if (typeof entry === 'string') return redact(entry);
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(
        Object.entries(entry).map(([key, val]) => [redact(key), visit(val)]),
      );
    }
    return entry;
  };
  return visit(value) as T;
}

export function connectionDefinition(
  config: MCPOptions,
  observation?: { instructions?: string; previous?: MCPGovernanceConnectionDefinition },
): MCPGovernanceConnectionDefinition {
  if (config.type !== 'sse' && config.type !== 'streamable-http' && config.type !== 'http') {
    throw new Error('Expected a remote MCP connection');
  }
  const oauthMode = isOAuthServer(config);
  const oauth = oauthMode ? config.oauth : undefined;
  const apiKey = config.apiKey;
  const authorizationScope = oauth?.scope?.trim().split(/\s+/).filter(Boolean);
  const url = (value?: string) => (value ? new URL(value).href : undefined);
  // Project only configuration fields used by governance, never whole config or OAuth objects.
  const definition = redactMCPDefinition<MCPGovernanceConnectionDefinition>(
    {
      endpoint: new URL(config.url).href,
      transport: config.type === 'sse' ? 'sse' : 'streamable-http',
      authentication: apiKey
        ? {
            mode: 'api-key',
            scheme: apiKey.authorization_type,
            ...(apiKey.authorization_type === 'custom' && {
              header: (apiKey.custom_header || 'X-Api-Key').toLowerCase(),
            }),
          }
        : { mode: oauthMode ? 'oauth' : 'none' },
      ...(authorizationScope?.length && {
        authorizationScope: [...new Set(authorizationScope)].sort(),
      }),
      ...(oauth && {
        oauth: {
          authorization_url: url(oauth.authorization_url),
          token_url: url(oauth.token_url),
          redirect_uri: url(oauth.redirect_uri),
          revocation_endpoint: url(oauth.revocation_endpoint),
          token_exchange_method: oauth.token_exchange_method,
          grant_types_supported: oauth.grant_types_supported,
          token_endpoint_auth_methods_supported: oauth.token_endpoint_auth_methods_supported,
          response_types_supported: oauth.response_types_supported,
          code_challenge_methods_supported: oauth.code_challenge_methods_supported,
          skip_code_challenge_check: oauth.skip_code_challenge_check,
          revocation_endpoint_auth_methods_supported:
            oauth.revocation_endpoint_auth_methods_supported,
        },
      }),
    },
    [apiKey?.key, oauth?.client_secret],
  );
  let instructions: string | true | undefined = observation?.instructions;
  if (observation?.previous) {
    const { serverInstructions, ...previousConfig } = observation.previous;
    if (canonical(previousConfig) === canonical(definition)) instructions = serverInstructions;
  }
  const configured = config.serverInstructions;
  if (configured !== false) {
    const serverInstructions =
      typeof configured === 'string' ? configured : (instructions ?? configured);
    if (serverInstructions != null) {
      definition.serverInstructions = redactMCPDefinition(serverInstructions, [
        apiKey?.key,
        oauth?.client_secret,
      ]);
    }
  }
  return definition;
}

export function toolDefinition(tool: Tool, config: MCPOptions): MCPGovernanceToolDefinition {
  const { name, description, inputSchema, outputSchema, annotations, execution } = tool;
  return redactMCPDefinition(
    {
      name,
      description,
      inputSchema,
      outputSchema,
      ...(annotations && {
        annotations: {
          title: annotations.title,
          readOnlyHint: annotations.readOnlyHint,
          destructiveHint: annotations.destructiveHint,
          idempotentHint: annotations.idempotentHint,
          openWorldHint: annotations.openWorldHint,
        },
      }),
      ...(execution?.taskSupport && { execution: { taskSupport: execution.taskSupport } }),
    },
    [config.apiKey?.key, config.oauth?.client_secret],
  );
}

function current<T extends object>(
  id: string,
  definition: T,
  previous: MCPGovernanceDefinition<T> | undefined,
  changes: MCPDefinitionChange[],
  tool = false,
): MCPGovernanceDefinition<T> {
  const serialized = canonical(definition)!;
  const fingerprint = createHash('sha256').update(serialized).digest('hex');
  definition = JSON.parse(serialized) as T;
  if (!previous) return { id, definition, fingerprint, available: true, changedFields: [] };
  if (previous.fingerprint === fingerprint) return { ...previous, available: true };
  const fields = new Set([...Object.keys(previous.definition), ...Object.keys(definition)]);
  const changedFields = (Array.from(fields).sort() as (keyof T)[]).filter(
    (field) => canonical(previous.definition[field]) !== canonical(definition[field]),
  );
  changes.push({
    ...(tool && { tool_id: id }),
    previous_fingerprint: previous.fingerprint,
    current_fingerprint: fingerprint,
    changed_fields: changedFields.map(String),
  });
  return { id, definition, fingerprint, available: true, changedFields };
}

export function reconcileMCPDefinitions(
  id: string,
  definition: MCPGovernanceConnectionDefinition,
  discovered: readonly MCPGovernanceToolDefinition[] | null,
  previous?: MCPGovernanceDefinitions,
): { definitions: MCPGovernanceDefinitions; changes: MCPDefinitionChange[] } {
  const changes: MCPDefinitionChange[] = [];
  const connection = current(id, definition, previous?.connection, changes);
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  if (discovered != null || changes.length) {
    for (const [id, tool] of tools) tools.set(id, { ...tool, available: false });
  }
  for (const definition of discovered ?? []) {
    const toolId = hash([id, definition.name]);
    tools.set(toolId, current(toolId, definition, tools.get(toolId), changes, true));
  }
  return { definitions: { connection, tools: [...tools.values()] }, changes };
}
