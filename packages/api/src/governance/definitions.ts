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
  const matches = new RegExp(pattern + '|\\[redacted\\]', 'g');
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

function connectionConfig(
  config: MCPOptions,
  redact: (value: string) => string,
): MCPGovernanceConnectionDefinition {
  if (config.type !== 'sse' && config.type !== 'streamable-http' && config.type !== 'http') {
    throw new Error('Expected a remote MCP connection');
  }
  const oauthMode = isOAuthServer(config);
  const oauth = oauthMode ? config.oauth : undefined;
  const apiKey = config.apiKey;
  const authorizationScope = oauth?.scope?.trim().split(/\s+/).filter(Boolean);
  const url = (value?: string) => (value ? redact(new URL(value).href) : undefined);
  const list = (values?: string[]) => values?.map(redact);
  // Project only configuration fields used by governance, never whole config or OAuth objects.
  return {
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
}

/** Keep already-masked parts masked when the underlying configured value has not changed. */
function preserveRedaction<T>(
  raw: T,
  projected: T,
  previous: T,
  redact: (value: string) => string,
): T {
  if (canonical(raw) === canonical(projected)) return previous;
  if (typeof previous === 'string') return redact(previous) as T;
  if (Array.isArray(previous)) return orderedSet(previous.map((value) => redact(value))) as T;
  if (raw && projected && previous && typeof previous === 'object') {
    return Object.fromEntries(
      Object.entries(previous).map(([key, value]) => [
        key,
        preserveRedaction(raw[key as keyof T], projected[key as keyof T], value, redact),
      ]),
    ) as T;
  }
  return projected;
}

interface ConnectionObservation {
  instructions?: string;
  previous?: MCPGovernanceConnectionDefinition;
  previousConfig?: MCPOptions;
}

export function projectMCPConnectionDefinition(
  config: MCPOptions,
  observation?: ConnectionObservation,
): {
  definition: MCPGovernanceConnectionDefinition;
  comparison?: MCPGovernanceConnectionDefinition;
} {
  const redact = redactStrings([config.apiKey?.key, config.oauth?.client_secret]);
  const definition = connectionConfig(config, redact);
  const { previous, previousConfig } = observation ?? {};
  const comparison = previous && { ...previous };
  if (previous && previousConfig && comparison) {
    const raw = connectionConfig(config, (value) => value);
    const prior = connectionConfig(previousConfig, (value) => value);
    const preserve = <K extends keyof MCPGovernanceConnectionDefinition>(key: K) => {
      if (
        key !== 'serverInstructions' &&
        previous[key] !== undefined &&
        canonical(raw[key]) === canonical(prior[key])
      ) {
        const safe = preserveRedaction(raw[key], definition[key], previous[key], redact);
        // Newly masked text is not a configuration change. Retain the fingerprint
        // unless another non-secret part of the definition actually changed.
        comparison[key] = definition[key] = safe;
      }
    };
    (Object.keys(definition) as (keyof MCPGovernanceConnectionDefinition)[]).forEach(preserve);
  }

  let instructions: string | true | undefined = observation?.instructions;
  if (comparison) {
    const { serverInstructions, ...prior } = comparison;
    if (typeof serverInstructions === 'string') {
      comparison.serverInstructions = redact(serverInstructions);
    }
    if (
      observation &&
      !('instructions' in observation) &&
      canonical(prior) === canonical(definition)
    ) {
      instructions = comparison.serverInstructions;
    }
  }
  const configured = config.serverInstructions;
  if (configured !== false) {
    const serverInstructions =
      typeof configured === 'string' ? redact(configured) : (instructions ?? configured);
    if (serverInstructions != null) {
      definition.serverInstructions = serverInstructions;
    }
  }
  return { definition, comparison };
}

export function connectionDefinition(
  config: MCPOptions,
  observation?: ConnectionObservation,
): MCPGovernanceConnectionDefinition {
  return projectMCPConnectionDefinition(config, observation).definition;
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
  comparison = previous?.definition,
): MCPGovernanceDefinition<T> {
  const serialized = canonical(definition)!;
  const fingerprint = createHash('sha256').update(serialized).digest('hex');
  definition = JSON.parse(serialized) as T;
  if (!previous) return { id, definition, fingerprint, available: true, changedFields: [] };
  if (previous.fingerprint === fingerprint || canonical(comparison) === serialized) {
    return { ...previous, definition, available: true };
  }
  const baseline = comparison ?? previous.definition;
  const fields = new Set([...Object.keys(baseline), ...Object.keys(definition)]);
  const changedFields = (Array.from(fields).sort() as (keyof T)[]).filter(
    (field) => canonical(baseline[field]) !== canonical(definition[field]),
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
  comparison?: MCPGovernanceConnectionDefinition,
): { definitions: MCPGovernanceDefinitions; changes: MCPDefinitionChange[] } {
  const changes: MCPDefinitionChange[] = [];
  const connection = current(id, definition, previous?.connection, changes, false, comparison);
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  if (discovered != null) {
    for (const [id, tool] of tools) tools.set(id, { ...tool, available: false });
  }
  for (const { definition, idForConnection } of discovered ?? []) {
    const toolId = idForConnection(id);
    tools.set(toolId, current(toolId, definition, tools.get(toolId), changes, true));
  }
  return { definitions: { connection, tools: [...tools.values()] }, changes };
}
