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

/** Prepared in-process only. The ID is derived from the original name, never from the display text. */
export interface MCPObservedTool {
  idForConnection: (connectionId: string) => string;
  definition: MCPGovernanceToolDefinition & Pick<Tool, 'inputSchema' | 'outputSchema'>;
}

export interface MCPDefinitionObservation {
  tools: MCPObservedTool[];
  serverInstructions?: string;
}

function redactStrings(secrets: readonly (string | undefined)[]): (text: string) => string {
  const known = Array.from(new Set(secrets.filter((secret): secret is string => Boolean(secret))));
  if (!known.length) return (text) => text;
  const encoded = new Set<string>();
  for (const secret of known) {
    encoded.add(new URLSearchParams({ value: secret }).toString().slice('value='.length));
    try {
      encoded.add(encodeURIComponent(secret));
    } catch {
      // The raw value is still covered if it contains an invalid Unicode surrogate.
    }
  }
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alternatives = [
    ...known.map((secret) => ({ length: secret.length, pattern: escape(secret) })),
    ...[...encoded].map((secret) => ({
      length: secret.length,
      pattern: escape(secret).replace(/%[0-9A-F]{2}/g, (byte) =>
        byte.replace(/[A-F]/g, (digit) => '[' + digit + digit.toLowerCase() + ']'),
      ),
    })),
  ];
  const pattern = alternatives
    .sort((a, b) => b.length - a.length)
    .map((entry) => entry.pattern)
    .join('|');
  const matches = new RegExp(pattern, 'g');
  return (text) => text.replace(matches, '[redacted]');
}

function orderedSet<T>(values: readonly T[]): T[] {
  const unique = new Map(values.map((value) => [canonical(value)!, value]));
  return [...unique.keys()].sort().map((key) => unique.get(key)!);
}

const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const schemaArrays = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const nestedSchemas = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contentSchema',
]);
const schemaTypes = new Set(['null', 'boolean', 'object', 'array', 'number', 'string', 'integer']);
const schemaValues = new Set([
  'format',
  '$schema',
  '$id',
  '$anchor',
  '$dynamicAnchor',
  '$ref',
  '$dynamicRef',
  '$comment',
  '$vocabulary',
  'default',
  'examples',
  'const',
  'description',
  'title',
  'pattern',
  'contentEncoding',
  'contentMediaType',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxContains',
  'minContains',
  'maxProperties',
  'minProperties',
  'readOnly',
  'writeOnly',
  'deprecated',
]);

function redactData(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactData(item, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [redact(key), redactData(entry, redact)]),
    );
  }
  return value;
}

/** Sort only arrays with set semantics at actual schema keyword positions. */
function schemaDefinition(value: unknown, redact: (text: string) => string): unknown {
  if (Array.isArray(value)) return value.map((entry) => schemaDefinition(entry, redact));
  if (!value || typeof value !== 'object') return redactData(value, redact);
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (key === 'type') {
        const type = (value: unknown) =>
          typeof value === 'string' && schemaTypes.has(value) ? value : redactData(value, redact);
        return [key, Array.isArray(entry) ? orderedSet(entry.map(type)) : type(entry)];
      }
      if (schemaValues.has(key)) return [key, redactData(entry, redact)];
      if (key === 'required' || key === 'enum') {
        const redacted = redactData(entry, redact);
        return [key, Array.isArray(redacted) ? orderedSet(redacted) : redacted];
      }
      if (
        (schemaMaps.has(key) ||
          key === 'dependencies' ||
          key === 'dependentRequired' ||
          key === 'dependentSchemas') &&
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry)
      ) {
        return [
          key,
          Object.fromEntries(
            Object.entries(entry).map(([name, child]) => [
              redact(name),
              (key === 'dependencies' || key === 'dependentRequired') && Array.isArray(child)
                ? orderedSet(child.map((item) => redactData(item, redact)))
                : schemaDefinition(child, redact),
            ]),
          ),
        ];
      }
      if (schemaArrays.has(key) || nestedSchemas.has(key))
        return [key, schemaDefinition(entry, redact)];
      return [redact(key), redactData(entry, redact)];
    }),
  );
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
  const redact = redactStrings([apiKey?.key, config.oauth?.client_secret]);
  const url = (value?: string) => (value ? redact(new URL(value).href) : undefined);
  const list = (values?: string[]) => values?.map(redact);
  // Project only configuration fields used by governance, never whole config or OAuth objects.
  const definition: MCPGovernanceConnectionDefinition = {
    endpoint: url(config.url)!,
    transport: config.type === 'sse' ? 'sse' : 'streamable-http',
    authentication: apiKey
      ? {
          mode: 'api-key',
          scheme: apiKey.authorization_type,
          ...(apiKey.authorization_type === 'custom' && {
            header: redact((apiKey.custom_header || 'X-Api-Key').toLowerCase()),
          }),
        }
      : { mode: oauthMode ? 'oauth' : 'none' },
    ...(authorizationScope?.length && {
      authorizationScope: orderedSet(authorizationScope.map(redact)),
    }),
    ...(oauth && {
      oauth: {
        ...(oauth.client_id && { clientIdFingerprint: hash(oauth.client_id) }),
        authorization_url: url(oauth.authorization_url),
        token_url: url(oauth.token_url),
        redirect_uri: url(oauth.redirect_uri),
        revocation_endpoint: url(oauth.revocation_endpoint),
        token_exchange_method: oauth.token_exchange_method,
        grant_types_supported: list(oauth.grant_types_supported),
        token_endpoint_auth_methods_supported: list(oauth.token_endpoint_auth_methods_supported),
        response_types_supported: list(oauth.response_types_supported),
        code_challenge_methods_supported: list(oauth.code_challenge_methods_supported),
        skip_code_challenge_check: oauth.skip_code_challenge_check,
        revocation_endpoint_auth_methods_supported: list(
          oauth.revocation_endpoint_auth_methods_supported,
        ),
      },
    }),
  };
  let instructions: string | true | undefined = observation?.instructions;
  if (observation?.previous) {
    const { serverInstructions, ...previousConfig } = observation.previous;
    if (canonical(previousConfig) === canonical(definition)) instructions = serverInstructions;
  }
  const configured = config.serverInstructions;
  if (configured !== false) {
    const serverInstructions =
      typeof configured === 'string' ? redact(configured) : (instructions ?? configured);
    if (serverInstructions != null) {
      definition.serverInstructions = serverInstructions;
    }
  }
  return definition;
}

export function observeMCPDefinitions(
  tools: readonly Tool[],
  config: MCPOptions,
  serverInstructions?: string,
  additionalSecrets: readonly (string | undefined)[] = [],
): MCPDefinitionObservation {
  const redact = redactStrings([
    config.apiKey?.key,
    config.oauth?.client_secret,
    ...additionalSecrets,
  ]);
  const optional = (value?: string) => (value == null ? undefined : redact(value));
  return {
    tools: tools.map(
      ({ name, description, inputSchema, outputSchema, annotations, execution }) => ({
        idForConnection: (connectionId) => hash([connectionId, name]),
        definition: {
          name: redact(name),
          description: optional(description),
          inputSchema: schemaDefinition(
            inputSchema,
            redact,
          ) as MCPObservedTool['definition']['inputSchema'],
          outputSchema: schemaDefinition(
            outputSchema,
            redact,
          ) as MCPObservedTool['definition']['outputSchema'],
          ...(annotations && {
            annotations: {
              title: optional(annotations.title),
              readOnlyHint: annotations.readOnlyHint,
              destructiveHint: annotations.destructiveHint,
              idempotentHint: annotations.idempotentHint,
              openWorldHint: annotations.openWorldHint,
            },
          }),
          ...(execution?.taskSupport && { execution: { taskSupport: execution.taskSupport } }),
        },
      }),
    ),
    serverInstructions: optional(serverInstructions),
  };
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
  discovered: readonly MCPObservedTool[] | null,
  previous?: MCPGovernanceDefinitions,
): { definitions: MCPGovernanceDefinitions; changes: MCPDefinitionChange[] } {
  const changes: MCPDefinitionChange[] = [];
  const connection = current(id, definition, previous?.connection, changes);
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  if (discovered != null || changes.length) {
    for (const [id, tool] of tools) tools.set(id, { ...tool, available: false });
  }
  for (const { definition, idForConnection } of discovered ?? []) {
    const toolId = idForConnection(id);
    tools.set(toolId, current(toolId, definition, tools.get(toolId), changes, true));
  }
  return { definitions: { connection, tools: [...tools.values()] }, changes };
}
