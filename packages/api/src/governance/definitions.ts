import { createHash, createHmac } from 'node:crypto';
import type { MCPDefinitionComparisonTags } from '@librechat/data-schemas';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  MCPGovernanceConnectionDefinition,
  MCPGovernanceDefinition,
  MCPGovernanceDefinitions,
  MCPGovernanceToolDefinition,
  MCPOptions,
} from 'librechat-data-provider';
import { getForcedTokenEndpointAuthMethod } from '~/mcp/oauth/methods';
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

type DefinitionTags<T> = Partial<Record<keyof T, string>>;

interface ObservedDefinition<T> {
  definition: T;
  tags: (id: string) => DefinitionTags<T>;
  redactPrevious: (definition: T) => T;
}

type Instructions = Pick<MCPGovernanceConnectionDefinition, 'serverInstructions'>;

/** Prepared in-process only. The ID is derived from the original name, never from the display text. */
export interface MCPObservedTool
  extends ObservedDefinition<
    MCPGovernanceToolDefinition & Pick<Tool, 'inputSchema' | 'outputSchema'>
  > {
  idForConnection: (connectionId: string) => string;
}

export interface MCPDefinitionObservation {
  tools: MCPObservedTool[];
  serverInstructions?: string;
  instructions?: ObservedDefinition<Instructions>;
  authorizationScope?: string[];
}

const REDACTED = '[redacted]';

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
  return (text) => text.replace(matches, REDACTED);
}

function orderedSet<T>(values: readonly T[]): T[] {
  const unique = new Map(values.map((value) => [canonical(value)!, value]));
  return [...unique.keys()].sort().map((key) => unique.get(key)!);
}

const schemaMaps = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const unorderedSchemaArrays = new Set(['allOf', 'anyOf', 'oneOf']);
const nestedSchemas = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'else',
  'if',
  'items',
  'not',
  'prefixItems',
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

function isCredentialProperty(name: string): boolean {
  return /(?:password|passphrase|secret|token|credential|authorization|apikey|privatekey|passwordhash|sessioncookie|pin)$/.test(
    name.replace(/[^a-z0-9]/gi, '').toLowerCase(),
  );
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isCredentialSchema(schema?: Record<string, unknown>): boolean {
  return typeof schema?.format === 'string' && isCredentialProperty(schema.format);
}

type SchemaObject = Record<string, unknown>;

interface ScopedSchema {
  schema: SchemaObject;
  root: unknown;
}

function scopedSchema(value: unknown, root: unknown): ScopedSchema[] {
  const schema = asObject(value);
  return schema ? [{ schema, root: typeof schema.$id === 'string' ? schema : root }] : [];
}

function localSchema(root: unknown, ref: string): ScopedSchema[] | undefined {
  if (ref === '#') return scopedSchema(root, root);
  if (!ref.startsWith('#/')) return undefined;
  try {
    let target = root;
    for (const part of decodeURIComponent(ref.slice(2)).split('/')) {
      const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
      if (
        !target ||
        typeof target !== 'object' ||
        !Object.prototype.hasOwnProperty.call(target, key)
      ) {
        return undefined;
      }
      target = (target as SchemaObject)[key];
      if (typeof asObject(target)?.$id === 'string') root = target;
    }
    return typeof target === 'boolean' || asObject(target) ? scopedSchema(target, root) : undefined;
  } catch {
    return undefined;
  }
}

/** An unresolved reference prevents safe classification of literals at this location. */
function schemaVariants(pending: ScopedSchema[]): ScopedSchema[] | undefined {
  const seen = new Map<unknown, Set<SchemaObject>>();
  const variants: ScopedSchema[] = [];
  for (const candidate of pending) {
    const { schema, root } = candidate;
    const atRoot = seen.get(root) ?? new Set<SchemaObject>();
    if (atRoot.has(schema)) continue;
    atRoot.add(schema);
    seen.set(root, atRoot);
    variants.push(candidate);
    if (schema.$dynamicRef != null || schema.$recursiveRef != null) return undefined;
    if (typeof schema.$ref === 'string') {
      const referenced = localSchema(root, schema.$ref);
      if (!referenced) return undefined;
      pending.push(...referenced);
    }
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const branches = schema[key];
      if (Array.isArray(branches)) {
        for (const branch of branches) pending.push(...scopedSchema(branch, root));
      }
    }
    for (const key of ['then', 'else']) pending.push(...scopedSchema(schema[key], root));
  }
  return variants;
}

function redactSchemaLiteral(
  value: unknown,
  redact: (text: string) => string,
  schemas: ScopedSchema[],
  redactWriteOnly = false,
): unknown {
  const variants = schemaVariants(schemas);
  if (
    !variants ||
    variants.some(
      ({ schema }) => isCredentialSchema(schema) || (redactWriteOnly && schema.writeOnly === true),
    )
  ) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map((item, index) =>
      redactSchemaLiteral(
        item,
        redact,
        variants.flatMap(({ schema, root }) => {
          const positional = schema.prefixItems ?? schema.items;
          const child = Array.isArray(positional)
            ? (positional[index] ?? (schema.prefixItems ? schema.items : schema.additionalItems))
            : positional;
          return scopedSchema(child, root);
        }),
        redactWriteOnly,
      ),
    );
  }
  const object = asObject(value);
  if (!object) return redactData(value, redact);
  return Object.fromEntries(
    Object.entries(object).map(([key, entry]) => [
      redact(key),
      isCredentialProperty(key)
        ? REDACTED
        : redactSchemaLiteral(
            entry,
            redact,
            variants.flatMap(({ schema, root }) => {
              const property = asObject(asObject(schema.properties)?.[key]);
              // Check pattern schemas conservatively without executing remote regexes.
              const patterns = Object.values(asObject(schema.patternProperties) ?? {});
              const children = [
                property,
                ...patterns,
                ...(!property ? [schema.additionalProperties] : []),
              ];
              return children.flatMap((child) => scopedSchema(child, root));
            }),
            redactWriteOnly,
          ),
    ]),
  );
}

/** Reordering a branch must not change the target of a JSON Pointer. */
function hasIndexedBranchReference(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasIndexedBranchReference);
  const object = asObject(value);
  if (!object) return false;
  return Object.entries(object).some(([key, child]) => {
    if (
      (key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef') &&
      typeof child === 'string'
    ) {
      const fragment = child.indexOf('#');
      if (fragment === -1) return false;
      try {
        return /\/(?:allOf|anyOf|oneOf)\/(?:0|[1-9]\d*)(?:\/|$)/.test(
          decodeURIComponent(child.slice(fragment + 1)),
        );
      } catch {
        return false;
      }
    }
    return hasIndexedBranchReference(child);
  });
}

/** Sort only unordered arrays at actual schema keyword positions. */
function schemaDefinition(
  value: unknown,
  redact: (text: string) => string,
  credential = false,
  root: unknown = value,
  withinWriteOnly = false,
  sortBranches = !hasIndexedBranchReference(value),
): unknown {
  if (Array.isArray(value))
    return value.map((entry) =>
      schemaDefinition(entry, redact, credential, root, withinWriteOnly, sortBranches),
    );
  const schema = asObject(value);
  if (!schema) return redactData(value, redact);
  if (typeof schema.$id === 'string') root = schema;
  const variants = schemaVariants([{ schema, root }]);
  const sensitive =
    credential || !variants || variants.some(({ schema: variant }) => isCredentialSchema(variant));
  const nestedCredential = credential || isCredentialSchema(schema);
  const nestedWriteOnly = withinWriteOnly || schema.writeOnly === true;
  // Write-only annotations can contain private sample data, but writeOnly alone
  // does not make enum or const validation constraints credentials.
  const hideSamples =
    sensitive || nestedWriteOnly || variants.some(({ schema }) => schema.writeOnly === true);
  return Object.fromEntries(
    Object.entries(schema).flatMap(([key, entry]): [string, unknown][] => {
      const literal = (item: unknown) =>
        sensitive ? REDACTED : redactSchemaLiteral(item, redact, [{ schema, root }]);
      if (key === 'default' || key === 'example' || key === 'examples') {
        const sample = (item: unknown) =>
          redactSchemaLiteral(item, redact, [{ schema, root }], true);
        return hideSamples
          ? []
          : [[key, key === 'examples' && Array.isArray(entry) ? entry.map(sample) : sample(entry)]];
      }
      if (key === 'const') return [[key, literal(entry)]];
      if (key === 'type') {
        const type = (value: unknown) =>
          typeof value === 'string' && schemaTypes.has(value) ? value : redactData(value, redact);
        return [[key, Array.isArray(entry) ? orderedSet(entry.map(type)) : type(entry)]];
      }
      if (schemaValues.has(key)) return [[key, redactData(entry, redact)]];
      if (key === 'required' || key === 'enum') {
        const project = key === 'enum' ? literal : (item: unknown) => redactData(item, redact);
        return [[key, Array.isArray(entry) ? orderedSet(entry.map(project)) : project(entry)]];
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
          [
            key,
            Object.fromEntries(
              Object.entries(entry).map(([name, child]) => [
                redact(name),
                (key === 'dependencies' || key === 'dependentRequired') && Array.isArray(child)
                  ? orderedSet(child.map((item) => redactData(item, redact)))
                  : schemaDefinition(
                      child,
                      redact,
                      nestedCredential || isCredentialProperty(name),
                      root,
                      nestedWriteOnly,
                      sortBranches,
                    ),
              ]),
            ),
          ],
        ];
      }
      if (unorderedSchemaArrays.has(key) || nestedSchemas.has(key)) {
        const projected = schemaDefinition(
          entry,
          redact,
          nestedCredential,
          root,
          nestedWriteOnly,
          sortBranches,
        );
        if (sortBranches && unorderedSchemaArrays.has(key) && Array.isArray(projected)) {
          // Preserve multiplicity: two identical oneOf branches are not the same as one.
          const sorted = projected
            .map((value) => ({ value, order: canonical(value)! }))
            .sort((a, b) => {
              if (a.order === b.order) return 0;
              return a.order < b.order ? -1 : 1;
            })
            .map(({ value }) => value);
          return [[key, sorted]];
        }
        return [[key, projected]];
      }
      return [[redact(key), redactData(entry, redact)]];
    }),
  );
}

function connectionConfig(
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  redact: (value: string) => string,
  observedScope?: string[],
): MCPGovernanceConnectionDefinition {
  if (config.type !== 'sse' && config.type !== 'streamable-http' && config.type !== 'http') {
    throw new Error('Expected a remote MCP connection');
  }
  const oauthMode = isOAuthServer(config);
  const oauth = oauthMode ? config.oauth : undefined;
  const apiKey = config.apiKey;
  const pinnedOAuthClient = oauth?.authorization_url && oauth.token_url && oauth.client_id;
  let authorizationScope: string[] | undefined;
  if (!apiKey && oauthMode) {
    const configuredScope = oauth?.scope?.trim();
    const advertised = config.oauthMetadata?.scopes_supported;
    if (configuredScope) {
      authorizationScope = configuredScope.split(/\s+/);
    } else if (!pinnedOAuthClient) {
      authorizationScope = observedScope;
      if (authorizationScope === undefined && Array.isArray(advertised)) {
        authorizationScope = advertised.filter(
          (entry): entry is string => typeof entry === 'string',
        );
      }
    }
  }
  const url = (value?: string) => (value ? redact(new URL(value).href) : undefined);
  const list = (values?: string[]) => values && orderedSet(values.map(redact));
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
        ...(!apiKey &&
          pinnedOAuthClient && {
            tokenEndpointAuthMethod: oauth.client_secret
              ? (getForcedTokenEndpointAuthMethod(oauth.token_exchange_method) ??
                'client_secret_basic')
              : ('none' as const),
          }),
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
  previousConfig?: MCPOptions & { oauthMetadata?: Record<string, unknown> | null };
  authorizationScope?: string[];
}

export function projectMCPConnectionDefinition(
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  observation?: ConnectionObservation,
): {
  definition: MCPGovernanceConnectionDefinition;
  comparison?: MCPGovernanceConnectionDefinition;
} {
  const redact = redactStrings([config.apiKey?.key, config.oauth?.client_secret]);
  const definition = connectionConfig(config, redact, observation?.authorizationScope);
  const { previous, previousConfig } = observation ?? {};
  const comparison = previous && { ...previous };
  if (previous && previousConfig && comparison) {
    const raw = connectionConfig(config, (value) => value, observation?.authorizationScope);
    const prior = connectionConfig(previousConfig, (value) => value);
    // Retain the last observed scope across an unsuccessful lookup or a display edit.
    // If it was cleared, do not restore it from unchanged cached OAuth metadata.
    const routing = ({
      authorizationScope: _scope,
      ...fields
    }: MCPGovernanceConnectionDefinition) => fields;
    if (
      observation?.authorizationScope === undefined &&
      !config.oauth?.scope?.trim() &&
      !previousConfig.oauth?.scope?.trim() &&
      (raw.authorizationScope === undefined ||
        canonical(raw.authorizationScope) === canonical(prior.authorizationScope)) &&
      previous.authentication.mode === 'oauth' &&
      canonical(routing(raw)) === canonical(routing(prior))
    ) {
      if (previous.authorizationScope) {
        comparison.authorizationScope = definition.authorizationScope = orderedSet(
          previous.authorizationScope.map(redact),
        );
      } else {
        delete definition.authorizationScope;
      }
    }
    const preserve = <K extends keyof MCPGovernanceConnectionDefinition>(key: K) => {
      if (
        key !== 'serverInstructions' &&
        key !== 'authorizationScope' &&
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
    if (
      config.oauth?.scope?.trim() &&
      canonical(raw.authorizationScope) === canonical(prior.authorizationScope) &&
      previous.authorizationScope &&
      raw.authorizationScope &&
      definition.authorizationScope
    ) {
      comparison.authorizationScope = definition.authorizationScope = preserveRedaction(
        raw.authorizationScope,
        definition.authorizationScope,
        previous.authorizationScope,
        redact,
      );
    }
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
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  observation?: ConnectionObservation,
): MCPGovernanceConnectionDefinition {
  return projectMCPConnectionDefinition(config, observation).definition;
}

function toolDefinition(
  { name, description, inputSchema, outputSchema, annotations, execution }: Tool,
  redact: (value: string) => string,
): MCPObservedTool['definition'] {
  const optional = (value?: string) => (value == null ? undefined : redact(value));
  return {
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
  };
}

/** Private equality tags are keyed and bound to the current record. Never expose them as fingerprints. */
function comparisonTag(id: string, field: string, value: unknown): string | undefined {
  const key = process.env.CREDS_KEY;
  if (value === undefined || !key || !/^[a-f0-9]{64}$/i.test(key)) return undefined;
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(canonical(['mcp-definition-comparison-v1', id, field, value])!)
    .digest('hex');
}

function observeDefinition<T extends object>(
  raw: T,
  project: (value: T) => T,
): ObservedDefinition<T> {
  const definition = project(raw);
  return {
    definition,
    tags: (id) => {
      const tags: DefinitionTags<T> = {};
      for (const field of Object.keys(raw) as (keyof T)[]) {
        const tag = comparisonTag(id, String(field), raw[field]);
        if (tag) tags[field] = tag;
      }
      return tags;
    },
    redactPrevious: project,
  };
}

function stabilizeObservation<T extends object>(
  id: string,
  observed: ObservedDefinition<T>,
  previous?: T,
  previousTags?: DefinitionTags<T>,
): { definition: T; comparison?: T; tags: DefinitionTags<T> } {
  const tags = observed.tags(id);
  const definition = { ...observed.definition };
  if (!previous) return { definition, tags };
  const comparison = { ...previous };
  let redactedPrevious: T | undefined;
  for (const field of Object.keys(tags) as (keyof T)[]) {
    if (canonical(definition[field]) === canonical(previous[field])) continue;
    const priorTag = previousTags?.[field] ?? comparisonTag(id, String(field), previous[field]);
    if (priorTag !== tags[field]) continue;
    // If the unmasked field is unchanged, keep old masks and apply any new ones.
    redactedPrevious ??= observed.redactPrevious(previous);
    comparison[field] = definition[field] = redactedPrevious[field];
  }
  return { definition, comparison, tags };
}

export function observeMCPDefinitions(
  tools: readonly Tool[],
  config: MCPOptions,
  serverInstructions?: string,
  additionalSecrets: readonly (string | undefined)[] = [],
  authorizationScope?: string[],
): MCPDefinitionObservation {
  const redact = redactStrings([
    config.apiKey?.key,
    config.oauth?.client_secret,
    ...additionalSecrets,
  ]);
  const instructions =
    serverInstructions == null
      ? undefined
      : observeDefinition<Instructions>({ serverInstructions }, (value) => ({
          serverInstructions:
            typeof value.serverInstructions === 'string'
              ? redact(value.serverInstructions)
              : value.serverInstructions,
        }));
  return {
    tools: tools.map((tool) => ({
      idForConnection: (connectionId) => hash([connectionId, tool.name]),
      ...observeDefinition(
        toolDefinition(tool, (value) => value),
        (value) => toolDefinition(value, redact),
      ),
    })),
    serverInstructions: serverInstructions == null ? undefined : redact(serverInstructions),
    instructions,
    authorizationScope: authorizationScope?.map(redact),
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
  observation?: {
    previousTags?: MCPDefinitionComparisonTags;
    instructions?: MCPDefinitionObservation['instructions'];
    config?: MCPOptions;
  },
): {
  definitions: MCPGovernanceDefinitions;
  changes: MCPDefinitionChange[];
  comparisonTags?: MCPDefinitionComparisonTags;
} {
  const changes: MCPDefinitionChange[] = [];
  const comparisonTags = {
    ...observation?.previousTags,
    tools: { ...observation?.previousTags?.tools },
  };
  if (observation?.instructions) {
    const stable = stabilizeObservation(
      id,
      observation.instructions,
      previous?.connection.definition,
      { serverInstructions: comparisonTags.serverInstructions },
    );
    definition = { ...definition, ...stable.definition };
    if (comparison && stable.comparison) {
      comparison = { ...comparison, serverInstructions: stable.comparison.serverInstructions };
    }
    if (stable.tags.serverInstructions) {
      comparisonTags.serverInstructions = stable.tags.serverInstructions;
    } else {
      delete comparisonTags.serverInstructions;
    }
  } else if (definition.serverInstructions === undefined || (discovered != null && observation)) {
    delete comparisonTags.serverInstructions;
  }
  const connection = current(id, definition, previous?.connection, changes, false, comparison);
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  if (discovered != null) {
    for (const [id, tool] of tools) tools.set(id, { ...tool, available: false });
  }
  const observedIds = new Set<string>();
  for (const observed of discovered ?? []) {
    const toolId = observed.idForConnection(id);
    observedIds.add(toolId);
    const prior = tools.get(toolId);
    const stable = stabilizeObservation(
      toolId,
      observed,
      prior?.definition as MCPObservedTool['definition'] | undefined,
      comparisonTags.tools[toolId],
    );
    tools.set(toolId, current(toolId, stable.definition, prior, changes, true, stable.comparison));
    if (Object.keys(stable.tags).length) comparisonTags.tools[toolId] = stable.tags;
  }
  const config = observation?.config;
  if (config?.apiKey?.key || config?.oauth?.client_secret) {
    const redact = redactStrings([config.apiKey?.key, config.oauth?.client_secret]);
    for (const [toolId, tool] of tools) {
      if (!observedIds.has(toolId)) {
        const projected = toolDefinition(tool.definition as MCPObservedTool['definition'], redact);
        const serialized = canonical(projected)!;
        if (canonical(tool.definition) !== serialized) {
          tools.set(toolId, {
            ...tool,
            definition: JSON.parse(serialized) as MCPObservedTool['definition'],
          });
        }
      }
    }
  }
  return {
    definitions: { connection, tools: [...tools.values()] },
    changes,
    ...(observation && { comparisonTags }),
  };
}
