import { createHash, createHmac } from 'node:crypto';
import type {
  MCPDefinitionComparisonTags,
  MCPDefinitionFingerprintParts,
} from '@librechat/data-schemas';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  MCPGovernanceConnectionDefinition,
  MCPGovernanceDefinition,
  MCPGovernanceDefinitions,
  MCPGovernanceToolDefinition,
  MCPGovernanceToolSchemaField,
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
  unverifiedSchemaFields: MCPGovernanceToolSchemaField[];
}

export interface MCPDefinitionObservation {
  tools: MCPObservedTool[];
  serverInstructions?: string;
  instructions?: ObservedDefinition<Instructions>;
  authorizationScope?: string[];
  oauthGrant?: string;
}

const REDACTED = '[redacted]';

function redactStrings(secrets: readonly (string | undefined)[]): (text: string) => string {
  const known = Array.from(new Set(secrets.filter((secret): secret is string => Boolean(secret))));
  if (!known.length) return (text) => text;
  const literals = new Set(
    known.flatMap((secret) => [secret, secret.replace(/~/g, '~0').replace(/\//g, '~1')]),
  );
  const encoded = new Set<string>();
  for (const secret of literals) {
    encoded.add(new URLSearchParams({ value: secret }).toString().slice('value='.length));
    try {
      encoded.add(encodeURIComponent(secret));
    } catch {
      // The raw value is still covered if it contains an invalid Unicode surrogate.
    }
  }
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alternatives = [
    ...[...literals].map((secret) => ({ length: secret.length, pattern: escape(secret) })),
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
  const matches = new RegExp('\\[redacted\\]|' + pattern, 'g');
  return (text) => text.replace(matches, REDACTED);
}

function orderedSet<T>(values: readonly T[]): T[] {
  const unique = new Map(values.map((value) => [canonical(value)!, value]));
  return [...unique.keys()].sort().map((key) => unique.get(key)!);
}

const schemaMaps = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
]);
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
const sensitiveSchemaText = new Set(['description', 'title', '$comment']);
const schemaUriKeywords = new Set(['$schema', '$id', '$ref', '$dynamicRef', '$recursiveRef']);
const draft04SchemaUri = /^https?:\/\/json-schema\.org\/draft-04\/schema#?$/i;
// Allow generic regex rules, not patterns that can contain literal credential text.
const genericCredentialPattern =
  /^(?:\(\?[:=!]|[.^$*+?()|]|[-:]\??(?=\[|\\[dDsSwW]|\))|\\[dDsSwW]|\[\^?(?:A-Z|a-z|A-F|a-f|0-9|\\[dDsSwW])+\]|\{\d+(?:,\d*)?\})+$/;
const schemaVersionQueryKeys = new Set(['v', 'version', 'api-version']);
const schemaValues = new Set([
  'format',
  '$anchor',
  '$dynamicAnchor',
  '$comment',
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

function redactedObject(entries: [string, unknown][]): Record<string, unknown> {
  const projected = new Map<string, unknown>();
  for (const [key, value] of entries) {
    projected.set(key, projected.has(key) ? REDACTED : value);
  }
  return Object.fromEntries(projected);
}

function redactData(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactData(item, redact));
  if (value && typeof value === 'object') {
    return redactedObject(
      Object.entries(value).map(([key, entry]) => [redact(key), redactData(entry, redact)]),
    );
  }
  return value;
}

/** External schema references may carry credentials unrelated to the MCP connection. */
function redactSchemaUri(
  uri: string,
  redact: (text: string) => string,
  unverified?: () => void,
): string {
  const withoutUserInfo = uri.replace(/^((?:[a-z][a-z\d+.-]*:)?\/\/)[^/?#]*@/i, '$1');
  const fragmentStart = withoutUserInfo.indexOf('#');
  const resource = fragmentStart < 0 ? withoutUserInfo : withoutUserInfo.slice(0, fragmentStart);
  const fragment = fragmentStart < 0 ? '' : withoutUserInfo.slice(fragmentStart);
  const queryStart = resource.indexOf('?');
  if (queryStart < 0) return redact(withoutUserInfo);
  const parameters = resource
    .slice(queryStart + 1)
    .split('&')
    .filter(Boolean);
  const safeParameters = parameters.filter((parameter) => {
    const [[name, value] = ['', '']] = new URLSearchParams(parameter);
    // A provider can put credentials in arbitrary query parameters.
    if (schemaVersionQueryKeys.has(name)) {
      return /^(?:v?\d[\d.-]{0,31}|latest|stable|draft)$/i.test(value);
    }
    return name === 'format' && /^(?:json|yaml|yml)$/i.test(value);
  });
  if (safeParameters.length !== parameters.length) unverified?.();
  const query = safeParameters.join('&');
  return redact(resource.slice(0, queryStart) + (query ? '?' + query : '') + fragment);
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

interface SchemaReferences {
  isCredential: (schema: SchemaObject) => boolean;
  hidesSamples: (schema: SchemaObject) => boolean;
  isDraft04: (schema: SchemaObject) => boolean;
  resolve: (root: unknown, ref: string, keyword?: string) => ScopedSchema[] | undefined;
  unverified?: () => void;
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

/** Classify credential targets before projecting definitions that may appear before their references. */
function schemaReferences(value: unknown): SchemaReferences {
  const anchors = new Map<unknown, Map<string, ScopedSchema[]>>();
  const dynamicAnchors = new Map<string, ScopedSchema[]>();
  const recursiveAnchors: ScopedSchema[] = [];
  const resources = new Map<string, ScopedSchema[]>();
  const bases = new Map<unknown, string>();
  // A synthetic base resolves relative in-document IDs without loading any URI.
  const documentBase = 'https://json-schema.invalid/';
  const resourceId = (uri: string, base = documentBase) => {
    try {
      const url = new URL(uri, base);
      url.hash = '';
      return url.href;
    } catch {
      return undefined;
    }
  };
  const setBase = (node: ScopedSchema, parentBase?: string) => {
    if (typeof node.schema.$id !== 'string') return;
    const base = resourceId(node.schema.$id, parentBase);
    if (base) bases.set(node.root, base);
  };
  const children = new Map<SchemaObject, ScopedSchema[]>();
  const draft04 = new Set<SchemaObject>();
  const markDraft04 = ({ schema }: ScopedSchema, inherited = false) => {
    const legacy =
      typeof schema.$schema === 'string' ? draft04SchemaUri.test(schema.$schema) : inherited;
    if (legacy) draft04.add(schema);
  };
  const credentialSources: ScopedSchema[] = [];
  const sampleSources: ScopedSchema[] = [];
  const add = (index: Map<string, ScopedSchema[]>, key: string, node: ScopedSchema) => {
    const entries = index.get(key);
    if (entries) entries.push(node);
    else index.set(key, [node]);
  };
  const pending = scopedSchema(value, value);
  for (const node of pending) {
    setBase(node);
    markDraft04(node);
  }
  for (const node of pending) {
    const { schema, root } = node;
    if (children.has(schema)) continue;
    if (isCredentialSchema(schema)) credentialSources.push(node);
    if (schema.writeOnly === true) sampleSources.push(node);
    if (schema.$recursiveAnchor === true) recursiveAnchors.push(node);
    const base = bases.get(root);
    if (typeof schema.$id === 'string' && base) add(resources, base, node);
    for (const name of [schema.$anchor, schema.$dynamicAnchor]) {
      if (typeof name !== 'string') continue;
      const index = anchors.get(root) ?? new Map();
      add(index, name, node);
      anchors.set(root, index);
    }
    if (typeof schema.$dynamicAnchor === 'string') add(dynamicAnchors, schema.$dynamicAnchor, node);
    const direct = Object.entries(schema).flatMap(([key, entry]) => {
      if (schemaMaps.has(key)) {
        return Object.entries(asObject(entry) ?? {}).flatMap(([name, child]) => {
          const nodes = scopedSchema(child, root);
          if (isCredentialProperty(name)) credentialSources.push(...nodes);
          return nodes;
        });
      }
      if (!nestedSchemas.has(key) && !unorderedSchemaArrays.has(key)) return [];
      const entries = Array.isArray(entry) ? entry : [entry];
      return entries.flatMap((child) => scopedSchema(child, root));
    });
    for (const child of direct) {
      setBase(child, base);
      markDraft04(child, draft04.has(schema));
    }
    children.set(schema, direct);
    pending.push(...direct);
  }
  const resolveFragment = (root: unknown, fragment: string) => {
    if (fragment === '#' || fragment.startsWith('#/')) return localSchema(root, fragment);
    try {
      return anchors.get(root)?.get(decodeURIComponent(fragment.slice(1)));
    } catch {
      return undefined;
    }
  };
  const resolve: SchemaReferences['resolve'] = (root, ref, keyword = '$ref') => {
    const fragmentAt = ref.indexOf('#');
    const resource = fragmentAt < 0 ? ref : ref.slice(0, fragmentAt);
    const fragment = fragmentAt < 0 ? '#' : ref.slice(fragmentAt);
    const targetId = resource ? resourceId(resource, bases.get(root)) : undefined;
    const embedded = targetId
      ? resources
          .get(targetId)
          ?.map((node) => resolveFragment(node.root, fragment))
          .filter((entry) => entry != null)
      : undefined;
    let targets: ScopedSchema[] | undefined;
    if (!resource) targets = resolveFragment(root, fragment);
    else if (embedded?.length) targets = embedded.flat();
    if (!targets || keyword === '$ref') return targets;
    // Dynamic resolution can select another in-document anchor. Consider all
    // matching local candidates for redaction, without dereferencing remote URLs.
    if (keyword === '$recursiveRef' && fragment === '#') return [...targets, ...recursiveAnchors];
    if (keyword === '$dynamicRef' && !fragment.startsWith('#/')) {
      try {
        return [...targets, ...(dynamicAnchors.get(decodeURIComponent(fragment.slice(1))) ?? [])];
      } catch {
        return targets;
      }
    }
    return targets;
  };
  const propagate = (sources: ScopedSchema[]) => {
    const sensitive = new Set<SchemaObject>();
    for (const { schema, root } of sources) {
      if (sensitive.has(schema)) continue;
      sensitive.add(schema);
      sources.push(...(children.get(schema) ?? []));
      for (const keyword of ['$ref', '$dynamicRef', '$recursiveRef']) {
        const ref = schema[keyword];
        if (typeof ref === 'string') sources.push(...(resolve(root, ref, keyword) ?? []));
      }
    }
    return sensitive;
  };
  const credentials = propagate(credentialSources);
  const hiddenSamples = propagate(sampleSources);
  return {
    isCredential: (schema) => credentials.has(schema),
    hidesSamples: (schema) => hiddenSamples.has(schema),
    isDraft04: (schema) => draft04.has(schema),
    resolve,
  };
}

/** An unresolved reference prevents safe classification of literals at this location. */
function schemaVariants(
  pending: ScopedSchema[],
  references: SchemaReferences,
  instance?: SchemaObject,
): ScopedSchema[] | undefined {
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
      const referenced = references.resolve(root, schema.$ref);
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
    if (instance) {
      for (const keyword of ['dependentSchemas', 'dependencies']) {
        const dependencies = asObject(schema[keyword]);
        for (const [trigger, child] of Object.entries(dependencies ?? {})) {
          if (Object.prototype.hasOwnProperty.call(instance, trigger)) {
            pending.push(...scopedSchema(child, root));
          }
        }
      }
    }
  }
  return variants;
}

function redactSchemaLiteral(
  value: unknown,
  redact: (text: string) => string,
  schemas: ScopedSchema[],
  references: SchemaReferences,
  redactWriteOnly = false,
): unknown {
  const object = asObject(value);
  const variants = schemaVariants(schemas, references, object);
  if (
    !variants ||
    variants.some(
      ({ schema }) =>
        references.isCredential(schema) || (redactWriteOnly && references.hidesSamples(schema)),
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
        references,
        redactWriteOnly,
      ),
    );
  }
  if (!object) return redactData(value, redact);
  return redactedObject(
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
            references,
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
  references = schemaReferences(value),
): unknown {
  if (Array.isArray(value))
    return value.map((entry) =>
      schemaDefinition(entry, redact, credential, root, withinWriteOnly, sortBranches, references),
    );
  const schema = asObject(value);
  if (!schema) return redactData(value, redact);
  if (typeof schema.$id === 'string') root = schema;
  const variants = schemaVariants([{ schema, root }], references);
  const sensitive =
    credential || !variants || variants.some(({ schema }) => references.isCredential(schema));
  const nestedCredential = credential || references.isCredential(schema);
  const nestedWriteOnly = withinWriteOnly || references.hidesSamples(schema);
  // Write-only annotations can contain private sample data, but writeOnly alone
  // does not make enum or const validation constraints credentials.
  const hideSamples =
    sensitive || nestedWriteOnly || variants.some(({ schema }) => references.hidesSamples(schema));
  return redactedObject(
    Object.entries(schema).flatMap(([key, entry]): [string, unknown][] => {
      const literal = (item: unknown) =>
        sensitive ? REDACTED : redactSchemaLiteral(item, redact, [{ schema, root }], references);
      if (key === 'default' || key === 'example' || key === 'examples') {
        const sample = (item: unknown) =>
          redactSchemaLiteral(item, redact, [{ schema, root }], references, true);
        return hideSamples
          ? []
          : [[key, key === 'examples' && Array.isArray(entry) ? entry.map(sample) : sample(entry)]];
      }
      if (key === 'const') return [[key, literal(entry)]];
      if (sensitive && key === 'pattern') {
        const pattern =
          typeof entry === 'string' && genericCredentialPattern.test(entry)
            ? redact(entry)
            : REDACTED;
        return [[key, pattern]];
      }
      if (sensitive && sensitiveSchemaText.has(key)) return [[key, REDACTED]];
      if (key === 'type') {
        const type = (value: unknown) =>
          typeof value === 'string' && schemaTypes.has(value) ? value : redactData(value, redact);
        return [[key, Array.isArray(entry) ? orderedSet(entry.map(type)) : type(entry)]];
      }
      if (
        typeof entry === 'string' &&
        (schemaUriKeywords.has(key) || (key === 'id' && references.isDraft04(schema)))
      ) {
        return [[key, redactSchemaUri(entry, redact, references.unverified)]];
      }
      if (key === '$vocabulary') {
        const vocabulary = asObject(entry);
        if (vocabulary) {
          return [
            [
              key,
              redactedObject(
                Object.entries(vocabulary).map(([uri, value]) => [
                  redactSchemaUri(uri, redact, references.unverified),
                  redactData(value, redact),
                ]),
              ),
            ],
          ];
        }
      }
      if (schemaValues.has(key)) return [[key, redactData(entry, redact)]];
      if (key === 'required' || key === 'enum') {
        const project = key === 'enum' ? literal : (item: unknown) => redactData(item, redact);
        return [[key, Array.isArray(entry) ? orderedSet(entry.map(project)) : project(entry)]];
      }
      if (
        (schemaMaps.has(key) || key === 'dependentRequired') &&
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry)
      ) {
        return [
          [
            key,
            redactedObject(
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
                      references,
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
          references,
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
      return [[redact(key), sensitive ? REDACTED : redactData(entry, redact)]];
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

/** Compare the routing and authorization configuration, not presentation or stored credentials. */
export function sameMCPDiscoveryConfig(a: MCPOptions, b: MCPOptions): boolean {
  const projection = (config: MCPOptions) => ({
    ...connectionConfig(config, (value) => value),
    serverInstructions: config.serverInstructions,
  });
  return canonical(projection(a)) === canonical(projection(b));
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
  unchangedFields?: Set<keyof MCPGovernanceConnectionDefinition>;
}

export function connectionDefinition(
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  observation?: ConnectionObservation,
): MCPGovernanceConnectionDefinition {
  const redact = redactStrings([config.apiKey?.key, config.oauth?.client_secret]);
  const definition = connectionConfig(config, redact, observation?.authorizationScope);
  const { previous, previousConfig } = observation ?? {};
  const baseline = previous && { ...previous };
  if (previous && previousConfig && baseline) {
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
        observation?.unchangedFields?.add('authorizationScope');
        baseline.authorizationScope = definition.authorizationScope = orderedSet(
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
        observation?.unchangedFields?.add(key);
        baseline[key] = definition[key] = preserveRedaction(
          raw[key],
          definition[key],
          previous[key],
          redact,
        );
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
      observation?.unchangedFields?.add('authorizationScope');
      baseline.authorizationScope = definition.authorizationScope = preserveRedaction(
        raw.authorizationScope,
        definition.authorizationScope,
        previous.authorizationScope,
        redact,
      );
    }
  }

  let instructions: string | true | undefined = observation?.instructions;
  if (baseline) {
    const { serverInstructions, ...prior } = baseline;
    if (
      observation &&
      !('instructions' in observation) &&
      canonical(prior) === canonical(definition)
    ) {
      instructions =
        typeof serverInstructions === 'string' ? redact(serverInstructions) : serverInstructions;
      if (typeof config.serverInstructions !== 'string' && config.serverInstructions !== false) {
        observation.unchangedFields?.add('serverInstructions');
      }
    }
  }
  const configured = config.serverInstructions;
  if (configured !== false) {
    if (typeof configured === 'string' && configured === previousConfig?.serverInstructions) {
      observation?.unchangedFields?.add('serverInstructions');
    }
    const serverInstructions =
      typeof configured === 'string' ? redact(configured) : (instructions ?? configured);
    if (serverInstructions != null) {
      definition.serverInstructions = serverInstructions;
    }
  }
  return definition;
}

function toolDefinition(
  { name, description, inputSchema, outputSchema, annotations, execution }: Tool,
  redact: (value: string) => string,
  markUnverified?: (field: MCPGovernanceToolSchemaField) => void,
): MCPObservedTool['definition'] {
  const optional = (value?: string) => (value == null ? undefined : redact(value));
  const projectSchema = (field: MCPGovernanceToolSchemaField, value: unknown) =>
    schemaDefinition(value, redact, false, value, false, undefined, {
      ...schemaReferences(value),
      unverified: () => markUnverified?.(field),
    });
  // Omit MCP defaults so explicitly declaring them cannot change a fingerprint.
  const hints = {
    ...(annotations?.title != null && { title: optional(annotations.title) }),
    ...(annotations?.readOnlyHint === true && { readOnlyHint: true }),
    ...(annotations?.destructiveHint === false && { destructiveHint: false }),
    ...(annotations?.idempotentHint === true && { idempotentHint: true }),
    ...(annotations?.openWorldHint === false && { openWorldHint: false }),
  };
  const taskSupport = execution?.taskSupport;
  return {
    name: redact(name),
    description: optional(description),
    inputSchema: projectSchema(
      'inputSchema',
      inputSchema,
    ) as MCPObservedTool['definition']['inputSchema'],
    outputSchema: projectSchema(
      'outputSchema',
      outputSchema,
    ) as MCPObservedTool['definition']['outputSchema'],
    ...(Object.keys(hints).length > 0 && { annotations: hints }),
    ...(taskSupport && taskSupport !== 'forbidden' && { execution: { taskSupport } }),
  };
}

function normalizeToolDefinition(
  tool: Tool,
  markUnverified?: (field: MCPGovernanceToolSchemaField) => void,
): MCPObservedTool['definition'] {
  return toolDefinition(tool, (text) => text, markUnverified);
}

function projectToolDefinition(
  tool: Tool,
  redact: (text: string) => string,
  markUnverified?: (field: MCPGovernanceToolSchemaField) => void,
): MCPObservedTool['definition'] {
  // Reclassify references against the masked schema that will be saved and read.
  return normalizeToolDefinition(toolDefinition(tool, redact, markUnverified), markUnverified);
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
): { definition: T; tags: DefinitionTags<T>; unchangedFields: (keyof T)[] } {
  const tags = observed.tags(id);
  const definition = { ...observed.definition };
  const unchangedFields: (keyof T)[] = [];
  if (!previous) return { definition, tags, unchangedFields };
  let redactedPrevious: T | undefined;
  for (const field of Object.keys(tags) as (keyof T)[]) {
    const priorTag = previousTags?.[field] ?? comparisonTag(id, String(field), previous[field]);
    if (priorTag !== tags[field]) continue;
    unchangedFields.push(field);
    if (canonical(definition[field]) === canonical(previous[field])) continue;
    // If the unmasked field is unchanged, keep old masks and apply any new ones.
    redactedPrevious ??= observed.redactPrevious(previous);
    definition[field] = redactedPrevious[field];
  }
  return { definition, tags, unchangedFields };
}

export function observeMCPDefinitions(
  tools: readonly Tool[],
  config: MCPOptions,
  serverInstructions?: string,
  additionalSecrets: readonly (string | undefined)[] = [],
  authorizationScope?: string[],
  grant?: { generation: number; scope?: string },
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
    tools: tools.map((tool) => {
      const unverifiedFields = new Set<MCPGovernanceToolSchemaField>();
      const markUnverified = (field: MCPGovernanceToolSchemaField) => {
        unverifiedFields.add(field);
      };
      const observed = observeDefinition(normalizeToolDefinition(tool, markUnverified), (value) =>
        projectToolDefinition(value, redact, markUnverified),
      );
      return {
        idForConnection: (connectionId) => hash([connectionId, tool.name]),
        ...observed,
        unverifiedSchemaFields: [...unverifiedFields].sort(),
      };
    }),
    serverInstructions: serverInstructions == null ? undefined : redact(serverInstructions),
    instructions,
    authorizationScope: authorizationScope?.map(redact),
    ...(grant && {
      oauthGrant: hash([
        grant.generation,
        orderedSet(grant.scope?.trim().split(/\s+/).filter(Boolean) ?? []),
      ]),
    }),
  };
}

function fingerprintDefinition(value: unknown, parts?: MCPDefinitionFingerprintParts): string {
  if (Array.isArray(value))
    return hash(['array', value.map((entry) => fingerprintDefinition(entry))]);
  const object = asObject(value);
  if (!object) return hash(value);
  return hash([
    'object',
    Object.fromEntries(
      Object.entries(object).map(([key, entry]) => [
        key,
        [hash(key), parts?.[key] ?? fingerprintDefinition(entry)],
      ]),
    ),
  ]);
}

function canonicalDefinition<T>(
  value: T,
  parts?: MCPDefinitionFingerprintParts,
): { definition: T; fingerprint: string } {
  const definition = JSON.parse(canonical(value)!) as T;
  return { definition, fingerprint: fingerprintDefinition(definition, parts) };
}

function withSchemaReferenceStatus(
  definition: MCPGovernanceToolDefinition | undefined,
  fields: readonly MCPGovernanceToolSchemaField[] = [],
  parts?: MCPDefinitionFingerprintParts,
): MCPDefinitionFingerprintParts | undefined {
  if (!fields.length || !definition) return parts;
  const result = { ...parts };
  for (const field of fields) {
    const schema = definition[field];
    if (schema === undefined) continue;
    // Compose with retained redaction digests, but never persist the omitted query values.
    result[field] = hash([
      'unverified-schema-references',
      parts?.[field] ?? canonicalDefinition(schema).fingerprint,
    ]);
  }
  return result;
}

/** Normalize legacy schemas without discarding the current digest of a re-masked field. */
export function safeMCPDefinitionSnapshot(
  snapshot: MCPGovernanceDefinitions,
  toolParts?: Record<string, MCPDefinitionFingerprintParts>,
): MCPGovernanceDefinitions {
  return {
    connection: snapshot.connection,
    tools: snapshot.tools.map((tool) => {
      const fields = new Set(tool.unverifiedSchemaFields);
      const definition = normalizeToolDefinition(
        tool.definition as MCPObservedTool['definition'],
        (field) => {
          fields.add(field);
        },
      );
      return {
        ...tool,
        ...(fields.size && {
          hasUnverifiedSchemaReferences: true,
          unverifiedSchemaFields: [...fields].sort(),
        }),
        ...canonicalDefinition(
          definition,
          withSchemaReferenceStatus(
            definition,
            [...fields],
            canonical(definition) === canonical(tool.definition) ? toolParts?.[tool.id] : undefined,
          ),
        ),
      };
    }),
  };
}

/** Project the grant's own live definitions without substituting the shared inventory. */
export function liveOAuthToolDefinitions(
  connectionId: string,
  observed: readonly MCPObservedTool[],
  saved: MCPGovernanceDefinitions['tools'],
  tags: Partial<NonNullable<MCPDefinitionComparisonTags['tools']>>,
): MCPGovernanceDefinitions['tools'] {
  const byId = new Map(saved.map((tool) => [tool.id, tool]));
  return observed.map((tool) => {
    const id = tool.idForConnection(connectionId);
    const prior = byId.get(id);
    const { definition } = stabilizeObservation(
      id,
      tool,
      prior?.definition as MCPObservedTool['definition'] | undefined,
      tags?.[id],
    );
    const matchesSaved =
      prior &&
      canonical(prior.definition) === canonical(definition) &&
      canonical(prior.unverifiedSchemaFields ?? []) === canonical(tool.unverifiedSchemaFields);
    return {
      id,
      definition,
      fingerprint: matchesSaved
        ? prior.fingerprint
        : canonicalDefinition(
            definition,
            withSchemaReferenceStatus(definition, tool.unverifiedSchemaFields),
          ).fingerprint,
      changedFields: matchesSaved ? prior.changedFields : [],
      available: true,
      ...(tool.unverifiedSchemaFields.length && {
        hasUnverifiedSchemaReferences: true,
        unverifiedSchemaFields: tool.unverifiedSchemaFields,
      }),
    };
  });
}

interface FingerprintComparison {
  parts?: MCPDefinitionFingerprintParts;
  previousParts?: MCPDefinitionFingerprintParts;
}

function fieldFingerprint(value: unknown, field: string, parts?: MCPDefinitionFingerprintParts) {
  return value === undefined
    ? undefined
    : (parts?.[field] ?? canonicalDefinition(value).fingerprint);
}

const toolPartsVersion = 'tool-redaction-v1';
const connectionPartsVersion = 'connection-redaction-v2';

export function currentMCPToolFingerprintParts(
  parts?: MCPDefinitionFingerprintParts,
): MCPDefinitionFingerprintParts | undefined {
  return parts?.version === toolPartsVersion ? parts : undefined;
}

/** Retain only the current field digests that differ from the redacted representation. */
function retainRedactionFingerprintParts<T extends object>(
  projected: T,
  previous: T | undefined,
  previousParts: MCPDefinitionFingerprintParts | undefined,
  unchanged: ReadonlySet<keyof T>,
  version: string,
): MCPDefinitionFingerprintParts | undefined {
  if (!previous) return undefined;
  const parts: MCPDefinitionFingerprintParts = {};
  for (const field of Object.keys(projected) as (keyof T & string)[]) {
    if (projected[field] === undefined || previous[field] === undefined) continue;
    const sameProjection = canonical(projected[field]) === canonical(previous[field]);
    let prior = previousParts?.[field];
    if (!sameProjection) {
      if (!unchanged.has(field)) continue;
      prior ??= fingerprintDefinition(previous[field]);
      if (prior === fingerprintDefinition(projected[field])) continue;
    }
    if (prior) parts[field] = prior;
  }
  return Object.keys(parts).length ? { ...parts, version } : undefined;
}

function current<T extends object>(
  id: string,
  projected: T,
  previous: MCPGovernanceDefinition<T> | undefined,
  changes: MCPDefinitionChange[],
  tool = false,
  available = true,
  comparison?: FingerprintComparison,
): MCPGovernanceDefinition<T> {
  const { definition, fingerprint } = canonicalDefinition(projected, comparison?.parts);
  if (!previous) return { id, definition, fingerprint, available, changedFields: [] };
  const fields = new Set([...Object.keys(previous.definition), ...Object.keys(definition)]);
  const changedFields = ([...fields].sort() as (keyof T)[]).filter((field) =>
    comparison
      ? fieldFingerprint(definition[field], String(field), comparison.parts) !==
        fieldFingerprint(previous.definition[field], String(field), comparison.previousParts)
      : canonical(definition[field]) !== canonical(previous.definition[field]),
  );
  if (changedFields.length === 0 || previous.fingerprint === fingerprint) {
    return { ...previous, definition, fingerprint, available };
  }
  changes.push({
    ...(tool && { tool_id: id }),
    previous_fingerprint: previous.fingerprint,
    current_fingerprint: fingerprint,
    changed_fields: changedFields.map(String),
  });
  return { id, definition, fingerprint, available, changedFields };
}

export function reconcileMCPDefinitions(
  id: string,
  definition: MCPGovernanceConnectionDefinition,
  discovered: readonly MCPObservedTool[] | null,
  previous?: MCPGovernanceDefinitions,
  observation?: {
    previousTags?: MCPDefinitionComparisonTags;
    previousConnectionParts?: MCPDefinitionFingerprintParts;
    previousToolParts?: Record<string, MCPDefinitionFingerprintParts>;
    canUpdateTool?: (toolId: string) => boolean;
    authoritativeInventory?: boolean;
    unchangedConnectionFields?: ReadonlySet<keyof MCPGovernanceConnectionDefinition>;
    instructions?: MCPDefinitionObservation['instructions'];
    config?: MCPOptions;
  },
): {
  definitions: MCPGovernanceDefinitions;
  changes: MCPDefinitionChange[];
  comparisonTags?: MCPDefinitionComparisonTags;
  connectionParts?: MCPDefinitionFingerprintParts;
  toolParts?: Record<string, MCPDefinitionFingerprintParts>;
} {
  const changes: MCPDefinitionChange[] = [];
  const comparisonTags = {
    ...observation?.previousTags,
    tools: { ...observation?.previousTags?.tools },
  };
  const unchangedConnectionFields = new Set(observation?.unchangedConnectionFields);
  if (observation?.instructions) {
    const stable = stabilizeObservation(
      id,
      observation.instructions,
      previous?.connection.definition,
      { serverInstructions: comparisonTags.serverInstructions },
    );
    definition = { ...definition, ...stable.definition };
    if (stable.unchangedFields.includes('serverInstructions')) {
      unchangedConnectionFields.add('serverInstructions');
    }
    if (stable.tags.serverInstructions) {
      comparisonTags.serverInstructions = stable.tags.serverInstructions;
    } else {
      delete comparisonTags.serverInstructions;
    }
  } else if (definition.serverInstructions === undefined || (discovered != null && observation)) {
    delete comparisonTags.serverInstructions;
  }
  if (definition.serverInstructions === previous?.connection.definition.serverInstructions) {
    unchangedConnectionFields.add('serverInstructions');
  }
  const previousConnectionParts =
    observation?.previousConnectionParts?.version === connectionPartsVersion
      ? observation.previousConnectionParts
      : undefined;
  // Public digests are independent of CREDS_KEY. Only retain an existing public
  // digest when the same field was re-masked, never hash the newly hidden value.
  const connectionParts = retainRedactionFingerprintParts(
    definition,
    previous?.connection.definition,
    previousConnectionParts,
    unchangedConnectionFields,
    connectionPartsVersion,
  );
  const connection = current(id, definition, previous?.connection, changes, false, true, {
    parts: connectionParts,
    previousParts: previousConnectionParts,
  });
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  const config = observation?.config;
  const redact = redactStrings([config?.apiKey?.key, config?.oauth?.client_secret]);
  const toolParts: Record<string, MCPDefinitionFingerprintParts> = {};
  const reconcileTool = (
    toolId: string,
    projected: MCPGovernanceToolDefinition,
    prior: MCPGovernanceDefinitions['tools'][number] | undefined,
    unchanged: readonly (keyof MCPGovernanceToolDefinition)[],
    available: boolean,
    fields: MCPGovernanceToolSchemaField[],
    legacyWarning?: true,
  ) => {
    const previousParts = observation?.previousToolParts?.[toolId];
    const parts = retainRedactionFingerprintParts(
      projected,
      prior?.definition,
      previousParts,
      new Set(unchanged),
      toolPartsVersion,
    );
    if (parts) toolParts[toolId] = parts;
    const statusParts = withSchemaReferenceStatus(projected, fields, parts);
    const previousStatusParts = withSchemaReferenceStatus(
      prior?.definition,
      prior?.unverifiedSchemaFields,
      previousParts,
    );
    const {
      hasUnverifiedSchemaReferences: _previousStatus,
      unverifiedSchemaFields: _previousFields,
      ...definition
    } = current(
      toolId,
      projected,
      prior,
      changes,
      true,
      available,
      statusParts || previousStatusParts
        ? { parts: statusParts, previousParts: previousStatusParts }
        : undefined,
    ) as MCPGovernanceDefinitions['tools'][number];
    tools.set(toolId, {
      ...definition,
      ...((fields.length > 0 || legacyWarning) && { hasUnverifiedSchemaReferences: true }),
      ...(fields.length && { unverifiedSchemaFields: fields }),
    });
  };
  const observedIds = new Set<string>();
  for (const observed of discovered ?? []) {
    const toolId = observed.idForConnection(id);
    observedIds.add(toolId);
    if (observation?.canUpdateTool?.(toolId) === false) {
      const parts = observation.previousToolParts?.[toolId];
      if (parts) toolParts[toolId] = parts;
      const prior = tools.get(toolId);
      if (prior && !prior.available) tools.set(toolId, { ...prior, available: true });
      continue;
    }
    const prior = tools.get(toolId);
    const stable = stabilizeObservation(
      toolId,
      observed,
      prior?.definition as MCPObservedTool['definition'] | undefined,
      comparisonTags.tools[toolId],
    );
    reconcileTool(
      toolId,
      stable.definition,
      prior,
      stable.unchangedFields,
      true,
      observed.unverifiedSchemaFields,
    );
    if (Object.keys(stable.tags).length) comparisonTags.tools[toolId] = stable.tags;
  }
  for (const [toolId, tool] of tools) {
    if (observedIds.has(toolId)) continue;
    const fields = new Set(tool.unverifiedSchemaFields);
    const projected = projectToolDefinition(
      tool.definition as MCPObservedTool['definition'],
      redact,
      (field) => {
        fields.add(field);
      },
    );
    const normalized = normalizeToolDefinition(tool.definition as MCPObservedTool['definition']);
    // A newly masked field in an unobserved tool is not evidence of a remote change.
    const unchanged =
      canonical(normalized) === canonical(tool.definition)
        ? (Object.keys(projected) as (keyof MCPGovernanceToolDefinition)[])
        : [];
    reconcileTool(
      toolId,
      projected,
      tool,
      unchanged,
      (discovered == null || observation?.authoritativeInventory === false) && tool.available,
      [...fields].sort(),
      tool.hasUnverifiedSchemaReferences,
    );
  }
  return {
    definitions: { connection, tools: [...tools.values()] },
    changes,
    ...(connectionParts && { connectionParts }),
    ...(Object.keys(toolParts).length && { toolParts }),
    ...(observation && { comparisonTags }),
  };
}
