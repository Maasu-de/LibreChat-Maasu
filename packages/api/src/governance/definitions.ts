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
  MCPGovernanceTool,
  MCPGovernanceToolDefinition,
  MCPGovernanceToolSchemaField,
  MCPOptions,
} from 'librechat-data-provider';
import { selectAuthorizationScopes } from '~/mcp/oauth/scopes';
import { getForcedTokenEndpointAuthMethod } from '~/mcp/oauth/methods';
import { isOAuthServer } from '~/mcp/utils';
import type { MCPRedactedField } from './redactions';
import { configuredMCPComparisonKey } from './redactions';
import { isGovernanceMCPRoutingUrl } from './routing';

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
  tags: (id: string, key?: string) => DefinitionTags<T>;
  redactPrevious: (definition: T) => T;
  restoredFields?: ReadonlySet<keyof T>;
}

type Instructions = Pick<MCPGovernanceConnectionDefinition, 'serverInstructions'>;

/** Prepared in-process only. The ID is derived from the original name, never from the display text. */
export interface MCPObservedTool
  extends ObservedDefinition<
    MCPGovernanceToolDefinition & Pick<Tool, 'inputSchema' | 'outputSchema'>
  > {
  idForConnection: (connectionId: string) => string;
  unverifiedReferences: SchemaReferenceDigests;
  unverifiedConstraints: MCPGovernanceToolSchemaField[];
  unsupportedDialects?: readonly MCPGovernanceToolSchemaField[];
}

interface OAuthDiscovery {
  authorizationScope?: string[];
  authorizationServer?: string;
  tokenEndpoint?: string;
}

export interface MCPDefinitionObservation extends OAuthDiscovery {
  tools: MCPObservedTool[];
  unverifiedOAuthDestination?: true;
  serverInstructions?: string;
  instructions?: ObservedDefinition<Instructions>;
  oauthGrant?: string;
  oauthGrantGeneration?: number;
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
const draft07SchemaUri = /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/i;
const currentSchemaUri = /^https?:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/i;

/** Ajv uses one dialect for the whole document. */
export function mcpArgumentSchemaDialect(
  schema: Tool['inputSchema'],
): 'draft-07' | '2020-12' | undefined {
  const declared = schema.$schema;
  const draft07 = typeof declared === 'string' && draft07SchemaUri.test(declared);
  const dialectUri = draft07 ? draft07SchemaUri : currentSchemaUri;
  const pending: unknown[] = [schema];
  let hasReferences = false;
  for (const value of pending) {
    const node = asObject(value);
    if (!node) continue;
    if ('$schema' in node && (typeof node.$schema !== 'string' || !dialectUri.test(node.$schema))) {
      return undefined;
    }
    hasReferences ||= typeof node.$ref === 'string' || typeof node.$dynamicRef === 'string';
    for (const [key, child] of Object.entries(node)) {
      if (schemaMaps.has(key)) pending.push(...Object.values(asObject(child) ?? {}));
      else if (nestedSchemas.has(key) || unorderedSchemaArrays.has(key)) {
        pending.push(...(Array.isArray(child) ? child : [child]));
      }
    }
  }
  if (hasReferences && !supportsMCPArgumentReferences(schema, dialectUri, draft07))
    return undefined;
  return draft07 ? 'draft-07' : '2020-12';
}

/** JSON Pointer references can reach objects outside the standard schema keyword tree. */
function supportsMCPArgumentReferences(
  schema: Tool['inputSchema'],
  dialectUri: RegExp,
  draft07: boolean,
): boolean {
  const pending: object[] = [schema];
  for (const value of pending) {
    const node = asObject(value);
    if (typeof node?.$schema === 'string' && !dialectUri.test(node.$schema)) return false;
    if (draft07 && node) {
      // Ajv can index newer anchors or process type and ID siblings before $ref.
      if (typeof node.$anchor === 'string' || typeof node.$dynamicAnchor === 'string') return false;
      if (
        typeof node.$ref === 'string' &&
        (node.$ref === '' || '$id' in node || ('type' in node && node !== schema))
      ) {
        return false;
      }
    }
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  return true;
}

// Credential patterns outside the recognized generic forms are masked and unverified.
const genericCredentialPattern =
  /^(?:\^0(?:[xX]|\[xX\]|\[Xx\]))?(?:\(\?[:=!]|[.^$*+?()|]|[ :-]\??(?=\[|\\[dDsSwW]|\))|\\[dDsSwW]|\[\^?-?(?:A-Z|a-z|A-F|a-f|0-9|\\[dDsSwW])+-?\]|\{\d+(?:,\d*)?\})+$/;
const anchoredTwoArmPattern = /^\^\((?:\?:)?([^|]+)\|([^|]+)\)\$$/;
const separatelyAnchoredArms = /^\^([^|]+)\$\|\^([^|]+)\$$/;
const hexLengthArm = /^(0(?:[xX]|\[xX\]|\[Xx\]))?(\[0-9(?:A-F(?:a-f)?|a-f)\]\{\d+\})$/;
const explicitCredentialRanges = new Map([
  ['0123456789', '0-9'],
  ['ABCDEF', 'A-F'],
  ['abcdef', 'a-f'],
  ['0123456789ABCDEF', '0-9A-F'],
  ['0123456789abcdef', '0-9a-f'],
  ['ABCDEFabcdef', 'A-Fa-f'],
  ['0123456789ABCDEFabcdef', '0-9A-Fa-f'],
]);
const credentialRangeAlphabets = new Map([
  ['0-9', '0123456789'],
  ['A-F', 'ABCDEF'],
  ['a-f', 'abcdef'],
]);
const schemaVersionQueryKeys = new Set(['v', 'version', 'api-version']);
const schemaValues = new Set([
  '$anchor',
  '$dynamicAnchor',
  '$comment',
  'description',
  'title',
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
  const project = (value: string) => {
    const result = redact(value);
    if (withoutUserInfo !== uri || result !== value) unverified?.();
    return result;
  };
  const fragmentStart = withoutUserInfo.indexOf('#');
  const resource = fragmentStart < 0 ? withoutUserInfo : withoutUserInfo.slice(0, fragmentStart);
  const fragment = fragmentStart < 0 ? '' : withoutUserInfo.slice(fragmentStart);
  const queryStart = resource.indexOf('?');
  if (queryStart < 0) return project(withoutUserInfo);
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
  return project(resource.slice(0, queryStart) + (query ? '?' + query : '') + fragment);
}

function decodeSchemaFragment(fragment: string): string | undefined {
  try {
    return decodeURIComponent(fragment.slice(1));
  } catch {
    return undefined;
  }
}

function isCredentialProperty(name: string): boolean {
  return /(?:password|passphrase|secret|token|credential|authorization|apikey|privatekey|passwordhash|sessioncookie|pin)$/.test(
    name.replace(/[^a-z0-9]/gi, '').toLowerCase(),
  );
}

function isGenericCredentialPattern(pattern: string): boolean {
  const normalized = pattern
    .replace(/^\^\((?:\?:)?(?:0(?:[xX]|\[xX\]|\[Xx\])|0x\|0X|0X\|0x)\)(?:\?|\{0,1\})/, '^')
    .replace(
      /\[(\^?-?)((?:0-9|A-F|a-f|[0-9A-Fa-f])+)(-?)\]/g,
      (original, start: string, alphabet: string, end: string) => {
        const expanded = alphabet.replace(
          /0-9|A-F|a-f/g,
          (range) => credentialRangeAlphabets.get(range) ?? range,
        );
        const range = explicitCredentialRanges.get([...new Set(expanded)].sort().join(''));
        return range ? `[${start}${range}${end}]` : original;
      },
    );
  const alternation =
    anchoredTwoArmPattern.exec(normalized) ?? separatelyAnchoredArms.exec(normalized);
  if (!alternation) return genericCredentialPattern.test(normalized);
  const left = hexLengthArm.exec(alternation[1]);
  const right = hexLengthArm.exec(alternation[2]);
  if (!left?.[1] && !right?.[1]) return genericCredentialPattern.test(normalized);
  // Exactly one arm has the prefix. Both arms must have the same hex alphabet
  // and length, in either order. Fingerprint the original pattern.
  return !!left && !!right && Boolean(left[1]) !== Boolean(right[1]) && left[2] === right[2];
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

type ItemRule = {
  start: number;
  end: number;
  node: ScopedSchema;
  containsOwner?: SchemaObject;
  excludesContains?: ReadonlySet<SchemaObject>;
};

interface SchemaReferences {
  isDraft07Reference: (schema: SchemaObject) => boolean;
  usesPointerSegment: (schema: SchemaObject, key: string) => boolean;
  dependencyRules: (schema: SchemaObject, sample?: boolean) => [string, unknown][];
  normalizeReference: (root: unknown, ref: string, keyword: string) => string;
  unevaluatedPropertyRule: (schema: SchemaObject, key: string) => unknown;
  arrayRules: (node: ScopedSchema, index?: number) => ItemRule[];
  masksStoredSchema: (schema: SchemaObject) => boolean;
  isCredential: (schema: SchemaObject) => boolean;
  literalContexts: (schema: SchemaObject) => ScopedSchema[];
  hidesSamples: (schema: SchemaObject) => boolean;
  unsupportedDialect: boolean;
  isUnsupported: (value: unknown) => boolean;
  scope: (value: unknown, root: unknown) => ScopedSchema[];
  resolve: (root: unknown, ref: string, keyword?: string) => ScopedSchema[] | undefined;
  projection?: SchemaProjection;
}

type SchemaReferenceDigests = Partial<Record<MCPGovernanceToolSchemaField, string>>;

interface SchemaProjection {
  opaque: WeakMap<object, Set<string>>;
  redactedConstraints: WeakSet<object>;
  unsupportedDialects: Set<MCPGovernanceToolSchemaField>;
  unordered: WeakSet<object>;
  hasOpaque: boolean;
}

function schemaProjection(): SchemaProjection {
  return {
    opaque: new WeakMap(),
    redactedConstraints: new WeakSet(),
    unsupportedDialects: new Set(),
    unordered: new WeakSet(),
    hasOpaque: false,
  };
}

function markOpaque(projection: SchemaProjection | undefined, object: object, marks: Set<string>) {
  if (!projection || !marks.size) return;
  projection.opaque.set(object, marks);
  projection.hasOpaque = true;
}

function resolveSchemaPointer(
  root: unknown,
  pointer: string,
  scope: SchemaReferences['scope'],
  isUnsupported: SchemaReferences['isUnsupported'],
  recordSegment: (schema: SchemaObject, key: string) => void,
): ScopedSchema[] | undefined {
  if (!pointer) return scope(root, root);
  let target = root;
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (
      !target ||
      typeof target !== 'object' ||
      isUnsupported(target) ||
      !Object.prototype.hasOwnProperty.call(target, key)
    ) {
      return undefined;
    }
    recordSegment(target as SchemaObject, key);
    target = (target as SchemaObject)[key];
  }
  return typeof target === 'boolean' || asObject(target) ? scope(target, root) : undefined;
}

type PropertyKeys = { kind: 'exact' | 'prefix'; text: string };

function patternKeys(pattern: string): PropertyKeys | undefined {
  const literal = /^\^([a-zA-Z0-9_-]+)(\$?)$/.exec(pattern);
  if (literal) return { kind: literal[2] ? 'exact' : 'prefix', text: literal[1] };
}

function coversPropertyKeys(container: PropertyKeys, candidate: PropertyKeys): boolean {
  if (container.kind === 'prefix') return candidate.text.startsWith(container.text);
  return candidate.kind === 'exact' && candidate.text === container.text;
}

/** Unknown patterns can govern this key, but only a definite match rules out the catch-all. */
function propertyCoverage(schema: SchemaObject, key: string) {
  const candidate: PropertyKeys = { kind: 'exact', text: key };
  const properties = asObject(schema.properties) ?? {};
  let covered = Object.prototype.hasOwnProperty.call(properties, key);
  const children: unknown[] = covered ? [properties[key]] : [];
  for (const [pattern, child] of Object.entries(asObject(schema.patternProperties) ?? {})) {
    const keys = patternKeys(pattern);
    if (!keys || coversPropertyKeys(keys, candidate)) {
      children.push(child);
      if (keys) covered = true;
    }
  }
  return { covered, children };
}

/** Classify credential targets before projecting definitions that may appear before their references. */
function schemaReferences(value: unknown): SchemaReferences {
  const anchors = new Map<unknown, Map<string, ScopedSchema[]>>();
  const dynamicAnchors = new Map<string, ScopedSchema[]>();
  const resources = new Map<string, ScopedSchema[]>();
  const legacyIdentifiers = new Map<string, ScopedSchema[]>();
  const roots = new Map<SchemaObject, unknown>();
  const bases = new Map<unknown, string>();
  // A synthetic base resolves relative in-document IDs without loading any URI.
  const documentBase = 'https://json-schema.invalid/';
  const resolveUri = (uri: string, base = documentBase) => {
    try {
      return new URL(uri, base);
    } catch {
      return undefined;
    }
  };
  const children = new Map<SchemaObject, ScopedSchema[]>();
  const sameValue = new Map<SchemaObject, Map<SchemaObject, ScopedSchema>>();
  const classificationRoots: ScopedSchema[] = [];
  const link = (left: ScopedSchema, right: ScopedSchema) => {
    const neighbors = sameValue.get(left.schema) ?? new Map<SchemaObject, ScopedSchema>();
    const added = !neighbors.has(right.schema);
    neighbors.set(right.schema, right);
    sameValue.set(left.schema, neighbors);
    return added;
  };
  const draft07Schemas = new Set<SchemaObject>();
  const isDraft07Reference = (schema: SchemaObject) =>
    draft07Schemas.has(schema) && typeof schema.$ref === 'string';
  const dependencyRules: SchemaReferences['dependencyRules'] = (schema, sample = false) => {
    const draft07 = draft07Schemas.has(schema);
    const entries = Object.entries(
      asObject(draft07 ? schema.dependencies : schema.dependentSchemas) ?? {},
    );
    // A provider's privacy hint still protects examples and defaults, even if
    // written in the other dialect. Only active rules govern validation literals.
    return sample
      ? entries.concat(
          Object.entries(asObject(draft07 ? schema.dependentSchemas : schema.dependencies) ?? {}),
        )
      : entries;
  };
  const unsupportedSchemas = new Map<unknown, unknown>();
  const isUnsupported = (node: unknown) => unsupportedSchemas.has(node);
  const credentialSources: ScopedSchema[] = [];
  const sampleSources: ScopedSchema[] = [];
  const add = <Key>(index: Map<Key, ScopedSchema[]>, key: Key, node: ScopedSchema) => {
    const entries = index.get(key);
    if (entries) entries.push(node);
    else index.set(key, [node]);
  };
  const scope: SchemaReferences['scope'] = (value, root) => {
    const schema = asObject(value);
    return schema ? [{ schema, root: roots.get(schema) ?? root }] : [];
  };
  type PropertyRule = {
    node: ScopedSchema;
    owner: SchemaObject;
  } & (
    | { keyword: 'properties' | 'patternProperties'; name: string; keys?: PropertyKeys }
    | {
        keyword: 'additionalProperties' | 'unevaluatedProperties';
        name?: undefined;
        keys?: undefined;
      }
  );
  const unevaluatedPropertiesOf = (schema: SchemaObject) =>
    draft07Schemas.has(schema) ? undefined : schema.unevaluatedProperties;
  const propertyRules = ({ schema, root }: ScopedSchema): PropertyRule[] => {
    if (isDraft07Reference(schema)) return [];
    const rules: PropertyRule[] = [];
    for (const keyword of ['properties', 'patternProperties'] as const) {
      for (const [name, child] of Object.entries(asObject(schema[keyword]) ?? {})) {
        const keys: PropertyKeys | undefined =
          keyword === 'properties' ? { kind: 'exact', text: name } : patternKeys(name);
        for (const node of scope(child, root))
          rules.push({ node, keyword, name, keys, owner: schema });
      }
    }
    for (const node of scope(schema.additionalProperties, root)) {
      rules.push({ node, keyword: 'additionalProperties', owner: schema });
    }
    for (const node of scope(unevaluatedPropertiesOf(schema), root)) {
      rules.push({ node, keyword: 'unevaluatedProperties', owner: schema });
    }
    return rules;
  };
  const coversPropertyRule = (schema: SchemaObject, candidate?: PropertyKeys, pattern?: string) => {
    if (candidate?.kind === 'exact') return propertyCoverage(schema, candidate.text).covered;
    const patterns = Object.keys(asObject(schema.patternProperties) ?? {});
    return patterns.some((name) => {
      const keys = patternKeys(name);
      return name === pattern || (!!keys && !!candidate && coversPropertyKeys(keys, candidate));
    });
  };
  const excludes = (rule: PropertyRule, other: PropertyRule) => {
    if (other.name === undefined) return false;
    if (rule.keyword === 'additionalProperties') {
      return coversPropertyRule(rule.owner, other.keys, other.name);
    }
    return (
      rule.keyword === 'unevaluatedProperties' &&
      definitelyEvaluated(rule.owner, other.keys, other.name)
    );
  };
  const propertyRulesOverlap = (left: PropertyRule, right: PropertyRule) => {
    if (left.keys && right.keys) {
      // Two exact names or literal prefixes intersect only when one contains the other.
      return coversPropertyKeys(left.keys, right.keys) || coversPropertyKeys(right.keys, left.keys);
    }
    return !excludes(left, right) && !excludes(right, left);
  };
  const indexSchema = (value: unknown, parentRoot: unknown, inheritedDraft07 = false) => {
    const schema = asObject(value);
    if (!schema) return [];
    let draft07 = inheritedDraft07;
    if (Object.prototype.hasOwnProperty.call(schema, '$schema')) {
      const dialect = schema.$schema;
      if (
        typeof dialect !== 'string' ||
        (!draft07SchemaUri.test(dialect) && !currentSchemaUri.test(dialect))
      ) {
        unsupportedSchemas.set(schema, parentRoot);
        return [];
      }
      draft07 = draft07SchemaUri.test(dialect);
    }
    if (draft07) draft07Schemas.add(schema);
    const id = schema.$id;
    const localAlias = draft07 && typeof id === 'string' && id.startsWith('#');
    const root = typeof id === 'string' && !localAlias ? schema : parentRoot;
    roots.set(schema, root);
    const node = { schema, root };
    if (typeof id !== 'string') return [node];
    const identifier = resolveUri(id, bases.get(parentRoot));
    if (!identifier) return [node];
    if (draft07 && identifier.hash) add(legacyIdentifiers, identifier.href, node);
    if (!localAlias) {
      identifier.hash = '';
      bases.set(root, identifier.href);
      add(resources, identifier.href, node);
    }
    return [node];
  };
  const pending = indexSchema(value, value);
  for (const node of pending) {
    const { schema, root } = node;
    if (children.has(schema)) continue;
    if (isCredentialSchema(schema)) {
      // An ignored format can still be a privacy hint for examples and defaults.
      (isDraft07Reference(schema) ? sampleSources : credentialSources).push(node);
    }
    if (schema.writeOnly === true) sampleSources.push(node);
    for (const name of [schema.$anchor, schema.$dynamicAnchor]) {
      if (typeof name !== 'string') continue;
      const index = anchors.get(root) ?? new Map();
      add(index, name, node);
      anchors.set(root, index);
    }
    if (typeof schema.$dynamicAnchor === 'string') add(dynamicAnchors, schema.$dynamicAnchor, node);
    const draft07 = draft07Schemas.has(schema);
    const direct = Object.entries(schema).flatMap(([key, entry]) => {
      if (schemaMaps.has(key)) {
        return Object.entries(asObject(entry) ?? {}).flatMap(([name, child]) => {
          const nodes = indexSchema(child, root, draft07);
          if (isCredentialProperty(name)) credentialSources.push(...nodes);
          return nodes;
        });
      }
      if (!nestedSchemas.has(key) && !unorderedSchemaArrays.has(key)) return [];
      const entries = Array.isArray(entry) ? entry : [entry];
      const nodes = entries.flatMap((child) => indexSchema(child, root, draft07));
      if (key === 'allOf' && Array.isArray(entry) && !isDraft07Reference(schema)) {
        classificationRoots.push(node);
        if (entry.some(isUnsupported)) credentialSources.push(node);
        for (const branch of nodes) {
          link(node, branch);
          link(branch, node);
        }
      }
      return nodes;
    });
    children.set(schema, direct);
    pending.push(...direct);
  }
  const pointerSegments = new WeakMap<SchemaObject, Set<string>>();
  const recordSegment = (schema: SchemaObject, key: string) => {
    if (!isDraft07Reference(schema)) return;
    const segments = pointerSegments.get(schema) ?? new Set<string>();
    segments.add(key);
    pointerSegments.set(schema, segments);
  };
  const resolveFragment = (root: unknown, fragment: string) => {
    const decoded = decodeSchemaFragment(fragment);
    if (decoded === undefined) return;
    if (!decoded || decoded.startsWith('/')) {
      return resolveSchemaPointer(root, decoded, scope, isUnsupported, recordSegment);
    }
    return anchors.get(root)?.get(decoded);
  };
  const resolve: SchemaReferences['resolve'] = (root, ref, keyword = '$ref') => {
    const fragmentAt = ref.indexOf('#');
    const resource = fragmentAt < 0 ? ref : ref.slice(0, fragmentAt);
    const fragment = fragmentAt < 0 ? '#' : ref.slice(fragmentAt);
    const identifier = resolveUri(ref, bases.get(root));
    const legacy = identifier && legacyIdentifiers.get(identifier.href);
    if (legacy) return legacy;
    if (identifier) identifier.hash = '';
    const targetId = resource && identifier?.href;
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
    const anchor = decodeSchemaFragment(fragment);
    if (keyword === '$dynamicRef' && anchor && !anchor.startsWith('/')) {
      return [...targets, ...(dynamicAnchors.get(anchor) ?? [])];
    }
    return targets;
  };
  const normalizeReference: SchemaReferences['normalizeReference'] = (root, ref, keyword) => {
    const fragmentAt = ref.indexOf('#');
    if (fragmentAt < 0) return ref;
    const pointer = decodeSchemaFragment(ref.slice(fragmentAt));
    if (!pointer?.startsWith('/')) return ref;
    let normalized: string;
    try {
      normalized =
        ref.slice(0, fragmentAt + 1) +
        encodeURI(pointer).replace(/#/g, '%23').replaceAll('%5Bredacted%5D', REDACTED);
    } catch {
      return ref;
    }
    if (normalized === ref) return ref;
    const targets = resolve(root, ref, keyword);
    if (!targets && fragmentAt > 0) return ref;
    // Draft-07 identifiers can select a specific target by its exact fragment.
    // Preserve that spelling if canonicalizing would change the selected schema.
    if (legacyIdentifiers.size) {
      const canonicalTargets = resolve(root, normalized, keyword);
      if (
        targets?.length !== canonicalTargets?.length ||
        targets?.some(
          (node, i) =>
            node.schema !== canonicalTargets?.[i].schema ||
            node.root !== canonicalTargets?.[i].root,
        )
      )
        return ref;
    }
    return normalized;
  };
  // Only mandatory, in-place applicators can prove that an outer fallback does
  // not govern a key. A conditional or ambiguous target cannot establish coverage.
  const propertyEvaluators = new Map<SchemaObject, SchemaObject[]>();
  const definitelyEvaluated = (owner: SchemaObject, candidate?: PropertyKeys, pattern?: string) => {
    let evaluators = propertyEvaluators.get(owner);
    if (!evaluators) {
      const seen = new Set<SchemaObject>();
      const pending = scope(owner, roots.get(owner));
      for (const { schema, root } of pending) {
        if (seen.has(schema) || isUnsupported(schema) || draft07Schemas.has(schema)) continue;
        seen.add(schema);
        if (Array.isArray(schema.allOf)) {
          for (const branch of schema.allOf) pending.push(...scope(branch, root));
        }
        if (typeof schema.$ref === 'string') {
          const targets = resolve(root, schema.$ref);
          if (targets?.length === 1) pending.push(targets[0]);
        }
      }
      evaluators = [...seen];
      propertyEvaluators.set(owner, evaluators);
    }
    return evaluators.some(
      (schema) =>
        schema.additionalProperties != null ||
        (schema !== owner && schema.unevaluatedProperties != null) ||
        coversPropertyRule(schema, candidate, pattern),
    );
  };
  // A 2020-12 unevaluatedItems rule only reaches positions left open by this
  // schema and its mandatory in-place branches. Conditional coverage is uncertain.
  const evaluation = new Map<SchemaObject, { prefix: number; contains: Set<SchemaObject> }>();
  const evaluatedItems = (owner: ScopedSchema) => {
    const cached = evaluation.get(owner.schema);
    if (cached !== undefined) return cached;
    const pending = [owner];
    const seen = new Set<SchemaObject>();
    const covered = { prefix: 0, contains: new Set<SchemaObject>() };
    for (const { schema, root } of pending) {
      if (seen.has(schema) || draft07Schemas.has(schema) || isUnsupported(schema)) continue;
      seen.add(schema);
      if (
        schema.items != null ||
        schema.contains === true ||
        (schema !== owner.schema && schema.unevaluatedItems != null)
      ) {
        covered.prefix = Infinity;
        break;
      }
      if (asObject(schema.contains)) covered.contains.add(schema);
      if (Array.isArray(schema.prefixItems))
        covered.prefix = Math.max(covered.prefix, schema.prefixItems.length);
      if (Array.isArray(schema.allOf)) {
        for (const branch of schema.allOf) pending.push(...scope(branch, root));
      }
      if (typeof schema.$ref === 'string') pending.push(...(resolve(root, schema.$ref) ?? []));
    }
    evaluation.set(owner.schema, covered);
    return covered;
  };
  const arrayRules: SchemaReferences['arrayRules'] = (owner, index) => {
    const { schema, root } = owner;
    const draft07 = draft07Schemas.has(schema);
    if (isDraft07Reference(schema)) return [];
    const tuple = draft07 ? schema.items : schema.prefixItems;
    const positions = Array.isArray(tuple) ? tuple : [];
    const tail = draft07 && Array.isArray(tuple) ? schema.additionalItems : schema.items;
    const rules: ItemRule[] = [];
    const addRule = (
      child: unknown,
      start: number,
      end: number,
      coverage?: Pick<ItemRule, 'containsOwner' | 'excludesContains'>,
    ) => {
      if (start === Infinity || (index !== undefined && (index < start || index > end))) return;
      for (const node of scope(child, root)) rules.push({ start, end, node, ...coverage });
    };
    if (index === undefined) positions.forEach((child, i) => addRule(child, i, i));
    else if (index < positions.length) addRule(positions[index], index, index);
    addRule(tail, positions.length, Infinity);
    // Any position may satisfy contains. The projector does not evaluate provider schemas.
    if (schema.contains != null) addRule(schema.contains, 0, Infinity, { containsOwner: schema });
    if (!draft07 && tail == null && asObject(schema.unevaluatedItems)) {
      const covered = evaluatedItems(owner);
      addRule(schema.unevaluatedItems, covered.prefix, Infinity, {
        excludesContains: covered.contains,
      });
    }
    return rules;
  };
  // allOf members and resolved static references constrain the same value.
  // An unresolved reference in a conjunction makes its sibling literals unsafe.
  const conditionals = new Map<SchemaObject, ScopedSchema[][]>();
  const uncertainReferences = new Set<SchemaObject>();
  const referenceUses: { use: ScopedSchema; target: ScopedSchema }[] = [];
  for (const node of pending) {
    const { schema, root } = node;
    const targets = typeof schema.$ref === 'string' ? resolve(root, schema.$ref) : [];
    for (const target of targets ?? []) {
      referenceUses.push({ use: node, target });
    }
    if (!targets) uncertainReferences.add(schema);
    if (targets?.length) classificationRoots.push(node);
    if (isDraft07Reference(schema)) continue;
    const alternatives = Array.isArray(schema.oneOf)
      ? schema.oneOf.flatMap((branch) => scope(branch, root))
      : [];
    const choices = [
      alternatives,
      [...scope(schema.then, root), ...scope(schema.else, root)],
      ...(Array.isArray(schema.anyOf) ? schema.anyOf.map((branch) => scope(branch, root)) : []),
      ...dependencyRules(schema).map(([, branch]) => scope(branch, root)),
    ].filter((group) => group.length);
    if (choices.length) {
      conditionals.set(schema, choices);
      classificationRoots.push(node);
    }
    if (schema.$dynamicRef != null || schema.$recursiveRef != null) {
      uncertainReferences.add(schema);
    }
    if (
      asObject(schema.contains) ||
      schema.patternProperties != null ||
      asObject(schema.additionalProperties) ||
      asObject(unevaluatedPropertiesOf(schema))
    ) {
      classificationRoots.push(node);
    }
  }
  const conjunctionMembers = new Set<SchemaObject>();
  const related = (schema: SchemaObject) => sameValue.get(schema)?.values() ?? [];
  const groups = classificationRoots.map((node) => ({ node, revisit: false }));
  const sameValueContexts = new Map<SchemaObject, ScopedSchema[]>();
  const propertyOverlaps: PropertyRule[][] = [];
  const arrayOverlaps: ItemRule[][] = [];
  const conditionalOverlaps: {
    choices: ScopedSchema[][];
    members: ScopedSchema[];
    properties: PropertyRule[];
    items: ItemRule[];
  }[] = [];
  for (const { node, revisit } of groups) {
    if (!revisit && conjunctionMembers.has(node.schema)) continue;
    const members = [node];
    const seen = new Set<SchemaObject>();
    const childSlots = new Map<string | number, ScopedSchema[]>();
    const uncertainSlots = new Set<string | number>();
    const itemRules: ItemRule[] = [];
    const objectRules: PropertyRule[] = [];
    const collectChild = (slot: string | number, node: ScopedSchema) => {
      if (isUnsupported(node.schema)) uncertainSlots.add(slot);
      else add(childSlots, slot, node);
    };
    for (const { schema, root } of members) {
      if (seen.has(schema)) continue;
      seen.add(schema);
      conjunctionMembers.add(schema);
      if (uncertainReferences.has(schema)) credentialSources.push({ schema, root });
      members.push(...related(schema));
      for (const rule of propertyRules({ schema, root })) {
        objectRules.push(rule);
        if (rule.keyword === 'properties') collectChild(rule.name, rule.node);
      }
      for (const rule of arrayRules({ schema, root })) {
        if (rule.start === rule.end) collectChild(rule.start, rule.node);
        itemRules.push(rule);
      }
    }
    const choices = [...seen].flatMap((schema) => conditionals.get(schema) ?? []);
    const contexts = [...seen].flatMap((schema) => scope(schema, node.root));
    if (choices.length) {
      conditionalOverlaps.push({
        choices,
        members: contexts,
        properties: objectRules,
        items: itemRules,
      });
    }
    if (seen.size > 1) {
      for (const schema of seen) sameValueContexts.set(schema, contexts);
    }
    // Exact property names and explicit tuple positions identify the same child
    // across allOf branches. Each position and property keeps its own classification.
    for (const [slot, siblings] of childSlots) {
      if (uncertainSlots.has(slot)) credentialSources.push(...siblings);
      const [first, ...rest] = siblings;
      let addedLink = false;
      for (const sibling of rest) {
        if (first.schema === sibling.schema) continue;
        link(sibling, first);
        if (link(first, sibling)) addedLink = true;
      }
      if (addedLink) groups.push({ node: first, revisit: true });
    }
    if (objectRules.some((rule) => rule.keyword !== 'properties'))
      propertyOverlaps.push(objectRules);
    if (itemRules.length > 1 && itemRules.some(({ end }) => end === Infinity)) {
      arrayOverlaps.push(itemRules);
    }
  }
  const propagate = (
    sources: ScopedSchema[],
    shareCredentialClassification = false,
    referenceMasks?: ScopedSchema[],
  ) => {
    const sensitive = new Set<SchemaObject>();
    for (const { schema, root } of sources) {
      if (isUnsupported(schema) || sensitive.has(schema)) continue;
      sensitive.add(schema);
      sources.push(...(children.get(schema) ?? []));
      if (shareCredentialClassification && conjunctionMembers.has(schema)) {
        sources.push(...related(schema));
      }
      for (const keyword of ['$ref', '$dynamicRef']) {
        const ref = schema[keyword];
        if (typeof ref !== 'string') continue;
        for (const target of resolve(root, ref, keyword) ?? []) {
          // Mask the retained target, without making sensitivity from one caller
          // an intrinsic validation rule inherited by every caller.
          if (referenceMasks && keyword === '$ref') referenceMasks.push(target);
          else sources.push(target);
        }
      }
    }
    return sensitive;
  };
  // Omitted resources can still make their retained reference targets sensitive.
  // An unknown base or unresolved reference prevents classifying targets precisely.
  for (const [resource, root] of unsupportedSchemas) {
    const subtree = [resource];
    const targets: ScopedSchema[] = [];
    let hasReference = false;
    let uncertain = false;
    for (const part of subtree) {
      if (Array.isArray(part)) {
        subtree.push(...part);
        continue;
      }
      const node = asObject(part);
      if (!node) continue;
      if (typeof node.$id === 'string' || typeof node.id === 'string') uncertain = true;
      for (const [key, child] of Object.entries(node)) {
        if (
          typeof child === 'string' &&
          (key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef')
        ) {
          hasReference = true;
          const resolved = resolve(root, child, key);
          if (resolved && key !== '$recursiveRef') targets.push(...resolved);
          else uncertain = true;
        } else {
          subtree.push(child);
        }
      }
    }
    if (hasReference) credentialSources.push(...(uncertain ? pending : targets));
  }
  const projectionSources: ScopedSchema[] = [];
  const credentials = propagate(credentialSources, true, projectionSources);
  const pairs: [ScopedSchema, ScopedSchema][] = [];
  const visitedPairs = new Map<SchemaObject, Set<SchemaObject>>();
  const queuePair = (left: ScopedSchema, right: ScopedSchema) => {
    if (left.schema === right.schema || visitedPairs.get(right.schema)?.has(left.schema)) return;
    const seen = visitedPairs.get(left.schema) ?? new Set<SchemaObject>();
    if (seen.has(right.schema)) return;
    seen.add(right.schema);
    visitedPairs.set(left.schema, seen);
    pairs.push([left, right]);
  };
  // A reference imports rules at its use. It does not identify callers with
  // the retained target, even when a child only has one direct reference.
  for (const { use, target } of referenceUses) {
    for (const member of sameValueContexts.get(use.schema) ?? [use]) queuePair(member, target);
  }
  const pairItemRules = (leftRules: ItemRule[], rightRules: ItemRule[]) => {
    for (const left of leftRules) {
      for (const right of rightRules) {
        if (left.start > right.end || right.start > left.end) continue;
        if (left.containsOwner && right.excludesContains?.has(left.containsOwner)) continue;
        if (right.containsOwner && left.excludesContains?.has(right.containsOwner)) continue;
        queuePair(left.node, right.node);
      }
    }
  };
  const pairProperties = (left: PropertyRule[], right: PropertyRule[]) => {
    const rightNames = new Map<string, ScopedSchema[]>();
    const rightGeneral: PropertyRule[] = [];
    for (const rule of right) {
      if (rule.keyword === 'properties') add(rightNames, rule.name, rule.node);
      else rightGeneral.push(rule);
    }
    for (const rule of left) {
      if (rule.keyword === 'properties') {
        for (const match of rightNames.get(rule.name) ?? []) queuePair(rule.node, match);
      }
      const candidates = rule.keyword === 'properties' ? rightGeneral : right;
      for (const other of candidates) {
        if (propertyRulesOverlap(rule, other)) queuePair(rule.node, other.node);
      }
    }
  };
  for (const rules of propertyOverlaps) {
    pairProperties(
      rules.filter((rule) => rule.keyword !== 'properties'),
      rules,
    );
  }
  for (const rules of arrayOverlaps) {
    const generalRules = rules.filter(({ end }) => end === Infinity);
    pairItemRules(generalRules, rules);
  }
  const views = new Map<
    SchemaObject,
    {
      variants: ScopedSchema[] | undefined;
      sensitive: boolean;
      properties: PropertyRule[];
      items: ItemRule[];
    }
  >();
  const view = (node: ScopedSchema) => {
    const cached = views.get(node.schema);
    if (cached) return cached;
    const variants = schemaVariants(
      [node],
      { isUnsupported, scope, resolve, dependencyRules, isDraft07Reference },
      {},
    );
    const result = {
      variants,
      sensitive: !variants || variants.some(({ schema }) => credentials.has(schema)),
      properties: variants?.flatMap(propertyRules) ?? [],
      items: variants?.flatMap((variant) => arrayRules(variant)) ?? [],
    };
    views.set(node.schema, result);
    return result;
  };
  const literalPeers = new Map<SchemaObject, ScopedSchema[]>();
  // Conditional children may govern the same value as a mandatory rule. Pair
  // matching paths without treating mutually exclusive branches as a conjunction.
  for (const { choices, members, properties, items } of conditionalOverlaps) {
    const previousChoices: ScopedSchema[] = [];
    for (const group of choices) {
      for (const branch of group) {
        const possible = view(branch);
        if (possible.sensitive) projectionSources.push(...members);
        for (const variant of possible.variants ?? [branch]) {
          for (const member of members) add(literalPeers, variant.schema, member);
        }
        pairProperties(possible.properties, properties);
        pairItemRules(possible.items, items);
        for (const other of previousChoices) queuePair(branch, other);
      }
      previousChoices.push(...group);
    }
  }
  // Follow the same child path on both sides of each actual overlap. These masks
  // never become sources for another pair because a shared rule covers other values too.
  for (const [left, right] of pairs) {
    const leftView = view(left);
    const rightView = view(right);
    // A literal can live on the item schema or on a resolved branch. Inspect it
    // using its direct counterpart even when it declares no matching child schema.
    for (const { schema } of leftView.variants ?? [left]) add(literalPeers, schema, right);
    for (const { schema } of rightView.variants ?? [right]) add(literalPeers, schema, left);
    if (leftView.sensitive) projectionSources.push(right);
    if (rightView.sensitive) projectionSources.push(left);
    if (leftView.sensitive || rightView.sensitive) continue;
    pairProperties(leftView.properties, rightView.properties);
    pairItemRules(leftView.items, rightView.items);
  }
  const maskedDefinitions = propagate(projectionSources, true);
  const hiddenSamples = propagate(sampleSources);
  return {
    isDraft07Reference,
    usesPointerSegment: (schema, key) => pointerSegments.get(schema)?.has(key) ?? false,
    dependencyRules,
    normalizeReference,
    unevaluatedPropertyRule: (owner, key) => {
      const rule = unevaluatedPropertiesOf(owner);
      return rule != null && !definitelyEvaluated(owner, { kind: 'exact', text: key })
        ? rule
        : undefined;
    },
    arrayRules,
    masksStoredSchema: (schema) => maskedDefinitions.has(schema),
    isCredential: (schema) => credentials.has(schema),
    literalContexts: (schema) => [
      ...(sameValueContexts.get(schema) ?? []),
      ...(literalPeers.get(schema) ?? []),
    ],
    hidesSamples: (schema) => hiddenSamples.has(schema),
    unsupportedDialect: unsupportedSchemas.size > 0,
    isUnsupported,
    scope,
    resolve,
  };
}

/** An unresolved reference prevents safe classification of literals at this location. */
function schemaVariants(
  pending: ScopedSchema[],
  references: Pick<
    SchemaReferences,
    'isUnsupported' | 'scope' | 'resolve' | 'dependencyRules' | 'isDraft07Reference'
  >,
  dependencies?: { instance?: SchemaObject; sample?: boolean },
): ScopedSchema[] | undefined {
  const seen = new Map<unknown, Set<SchemaObject>>();
  const variants: ScopedSchema[] = [];
  for (const candidate of pending) {
    const { schema, root } = candidate;
    if (references.isUnsupported(schema)) return undefined;
    const atRoot = seen.get(root) ?? new Set<SchemaObject>();
    if (atRoot.has(schema)) continue;
    atRoot.add(schema);
    seen.set(root, atRoot);
    variants.push(candidate);
    if (typeof schema.$ref === 'string') {
      const referenced = references.resolve(root, schema.$ref);
      if (!referenced) return undefined;
      pending.push(...referenced);
      if (references.isDraft07Reference(schema)) continue;
    }
    if (schema.$dynamicRef != null || schema.$recursiveRef != null) return undefined;
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      const branches = schema[key];
      if (Array.isArray(branches)) {
        for (const branch of branches) pending.push(...references.scope(branch, root));
      }
    }
    for (const key of ['then', 'else']) pending.push(...references.scope(schema[key], root));
    if (dependencies) {
      const { instance, sample } = dependencies;
      for (const [trigger, child] of references.dependencyRules(schema, sample)) {
        if (!instance || Object.prototype.hasOwnProperty.call(instance, trigger)) {
          pending.push(...references.scope(child, root));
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
  const variants = schemaVariants(
    schemas,
    references,
    object && { instance: object, sample: redactWriteOnly },
  );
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
        variants.flatMap((variant) =>
          references.arrayRules(variant, index).map((rule) => rule.node),
        ),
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
              if (references.isDraft07Reference(schema)) return [];
              const { covered, children } = propertyCoverage(schema, key);
              if (!covered) {
                children.push(
                  schema.additionalProperties,
                  references.unevaluatedPropertyRule(schema, key),
                );
              }
              return children.flatMap((child) => references.scope(child, root));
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
  if (references.isUnsupported(schema)) return {};
  root = references.scope(schema, root)[0].root;
  const variants = schemaVariants([{ schema, root }], references);
  const nestedCredential =
    credential || references.masksStoredSchema(schema) || references.isCredential(schema);
  const sensitive =
    nestedCredential ||
    (references.isDraft07Reference(schema) && isCredentialSchema(schema)) ||
    !variants ||
    variants.some(({ schema }) => references.isCredential(schema));
  const nestedWriteOnly = withinWriteOnly || references.hidesSamples(schema);
  // Write-only annotations can contain private sample data, but writeOnly alone
  // does not make enum or const validation constraints credentials.
  const hideSamples =
    references.unsupportedDialect ||
    sensitive ||
    nestedWriteOnly ||
    variants.some(({ schema }) => references.hidesSamples(schema));
  const projection = references.projection;
  const previousMarks = projection?.opaque.get(schema);
  const marks = new Set<string>();
  let hasRedactedConstraint = projection?.redactedConstraints.has(schema) ?? false;
  const recordConstraint = <T>(raw: unknown, safe: T): T => {
    if (canonical(raw) !== canonical(safe)) hasRedactedConstraint = true;
    return safe;
  };
  const referenceOnly = references.isDraft07Reference(schema) && variants !== undefined;
  const projectLiteral = (item: unknown, sample = false) =>
    redactSchemaLiteral(
      item,
      redact,
      [{ schema, root }, ...references.literalContexts(schema)],
      references,
      sample,
    );
  const projected = redactedObject(
    Object.entries(schema).flatMap(([key, entry]): [string, unknown][] => {
      // An ignored sibling still matters if its content locates an active $ref.
      const recordValidation = <T>(raw: unknown, safe: T, masked = false): T => {
        if (referenceOnly && !references.usesPointerSegment(schema, key)) return safe;
        if (masked) hasRedactedConstraint = true;
        return recordConstraint(raw, safe);
      };
      const literal = (item: unknown) => (sensitive ? REDACTED : projectLiteral(item));
      if (key === 'default' || key === 'example' || key === 'examples') {
        const sample = (item: unknown) => projectLiteral(item, true);
        return hideSamples
          ? []
          : [[key, key === 'examples' && Array.isArray(entry) ? entry.map(sample) : sample(entry)]];
      }
      if (key === 'const') {
        return [[key, recordValidation(entry, literal(entry), sensitive)]];
      }
      if (key === 'pattern') {
        const unsafePattern =
          sensitive && (typeof entry !== 'string' || !isGenericCredentialPattern(entry));
        return [
          [
            key,
            recordValidation(
              entry,
              unsafePattern ? REDACTED : redactData(entry, redact),
              unsafePattern,
            ),
          ],
        ];
      }
      if (sensitive && sensitiveSchemaText.has(key)) return [[key, REDACTED]];
      if (key === 'type') {
        const type = (value: unknown) =>
          typeof value === 'string' && schemaTypes.has(value) ? value : redactData(value, redact);
        return [[key, Array.isArray(entry) ? orderedSet(entry.map(type)) : type(entry)]];
      }
      if (typeof entry === 'string' && schemaUriKeywords.has(key)) {
        if (previousMarks?.has(key) || key === '$recursiveRef') marks.add(key);
        const uri =
          key === '$ref' || key === '$dynamicRef'
            ? references.normalizeReference(root, entry, key)
            : entry;
        return [[key, redactSchemaUri(uri, redact, () => marks.add(key))]];
      }
      if (key === '$vocabulary') {
        const vocabulary = asObject(entry);
        if (vocabulary) {
          const previousVocabulary = projection?.opaque.get(vocabulary);
          const vocabularyMarks = new Set<string>();
          const safeVocabulary = redactedObject(
            Object.entries(vocabulary).map(([uri, value]) => {
              let opaque = previousVocabulary?.has(uri) ?? false;
              const safeUri = redactSchemaUri(uri, redact, () => {
                opaque = true;
              });
              if (opaque) vocabularyMarks.add(safeUri);
              return [safeUri, redactData(value, redact)];
            }),
          );
          markOpaque(projection, safeVocabulary, vocabularyMarks);
          return [[key, safeVocabulary]];
        }
      }
      if (key === 'format') return [[key, recordValidation(entry, redactData(entry, redact))]];
      if (schemaValues.has(key)) return [[key, redactData(entry, redact)]];
      if (key === 'required' || key === 'enum') {
        const project = (item: unknown) =>
          recordValidation(
            item,
            key === 'enum' ? literal(item) : redactData(item, redact),
            key === 'enum' && sensitive,
          );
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
              Object.entries(entry)
                .filter(([, child]) => !references.isUnsupported(child))
                .map(([name, child]) => [
                  recordConstraint(name, redact(name)),
                  (key === 'dependencies' || key === 'dependentRequired') && Array.isArray(child)
                    ? orderedSet(
                        child.map((item) => recordConstraint(item, redactData(item, redact))),
                      )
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
          projection?.unordered.add(sorted);
          return [[key, sorted]];
        }
        return [[key, projected]];
      }
      return [[redact(key), sensitive ? REDACTED : redactData(entry, redact)]];
    }),
  );
  markOpaque(projection, projected, marks);
  if (hasRedactedConstraint) projection?.redactedConstraints.add(projected);
  return projected;
}

function connectionConfig(
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  redact: (value: string) => string,
  discovery?: OAuthDiscovery,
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
    const stored = config.oauthMetadata?.scopes_supported;
    const advertised =
      discovery?.authorizationScope ??
      (Array.isArray(stored)
        ? stored.filter((entry): entry is string => typeof entry === 'string')
        : undefined);
    authorizationScope = selectAuthorizationScopes(
      oauth?.scope,
      pinnedOAuthClient ? undefined : advertised,
    );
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
    ...(!apiKey &&
      oauthMode &&
      !pinnedOAuthClient &&
      discovery?.authorizationServer && {
        authorizationServer: redact(discovery.authorizationServer),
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

interface ConnectionObservation extends OAuthDiscovery {
  instructions?: string;
  previous?: MCPGovernanceConnectionDefinition;
  previousConfig?: MCPOptions & { oauthMetadata?: Record<string, unknown> | null };
}

export function connectionDefinition(
  config: MCPOptions & { oauthMetadata?: Record<string, unknown> | null },
  observation?: ConnectionObservation,
): MCPGovernanceConnectionDefinition {
  const redact = redactStrings([config.apiKey?.key, config.oauth?.client_secret]);
  const definition = connectionConfig(config, redact, observation);
  const oauth = config.oauth;
  const discoversTokenEndpoint =
    definition.authentication.mode === 'oauth' &&
    !(oauth?.authorization_url && oauth.token_url && oauth.client_id);
  const configuredTokenUrl = definition.oauth?.token_url;
  const observedTokenUrl = discoversTokenEndpoint ? observation?.tokenEndpoint : undefined;
  let retainedTokenUrl: string | undefined;
  const { previous, previousConfig } = observation ?? {};
  const baseline = previous && { ...previous };
  if (previous && previousConfig && baseline) {
    const raw = connectionConfig(config, (value) => value, observation);
    const prior = connectionConfig(previousConfig, (value) => value);
    // Retain the last observed scope across an unsuccessful lookup or a display edit.
    // If it was cleared, do not restore it from unchanged cached OAuth metadata.
    const routing = ({
      authorizationScope: _scope,
      authorizationServer: _server,
      ...fields
    }: MCPGovernanceConnectionDefinition) => fields;
    const sameRouting = canonical(routing(raw)) === canonical(routing(prior));
    if (discoversTokenEndpoint && sameRouting && observedTokenUrl === undefined) {
      const previousTokenUrl = previous.oauth?.token_url;
      if (previousTokenUrl !== undefined) {
        retainedTokenUrl = redact(previousTokenUrl);
        baseline.oauth = { ...baseline.oauth, token_url: retainedTokenUrl };
      }
    }
    if (
      sameRouting &&
      previous.authorizationServer &&
      definition.authorizationServer === undefined
    ) {
      baseline.authorizationServer = definition.authorizationServer = redact(
        previous.authorizationServer,
      );
    }
    if (
      observation?.authorizationScope === undefined &&
      !config.oauth?.scope?.trim() &&
      !previousConfig.oauth?.scope?.trim() &&
      (raw.authorizationScope === undefined ||
        canonical(raw.authorizationScope) === canonical(prior.authorizationScope)) &&
      previous.authentication.mode === 'oauth' &&
      sameRouting
    ) {
      if (previous.authorizationScope) {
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
        key !== 'authorizationServer' &&
        previous[key] !== undefined &&
        canonical(raw[key]) === canonical(prior[key])
      ) {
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
      baseline.authorizationScope = definition.authorizationScope = preserveRedaction(
        raw.authorizationScope,
        definition.authorizationScope,
        previous.authorizationScope,
        redact,
      );
    }
  }

  const tokenUrl = observedTokenUrl ?? retainedTokenUrl ?? configuredTokenUrl;
  if (discoversTokenEndpoint && (definition.oauth || tokenUrl)) {
    definition.oauth = { ...definition.oauth, token_url: tokenUrl };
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
  return definition;
}

function toolDefinition(
  { name, description, inputSchema, outputSchema, annotations, execution }: Tool,
  redact: (value: string) => string,
  projection?: SchemaProjection,
): MCPObservedTool['definition'] {
  const optional = (value?: string) => (value == null ? undefined : redact(value));
  const projectSchema = (field: MCPGovernanceToolSchemaField, value: unknown) => {
    const references = schemaReferences(value);
    if (references.unsupportedDialect) projection?.unsupportedDialects.add(field);
    return schemaDefinition(value, redact, false, value, false, undefined, {
      ...references,
      projection,
    });
  };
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
  projection?: SchemaProjection,
): MCPObservedTool['definition'] {
  return toolDefinition(tool, (text) => text, projection);
}

function projectToolDefinition(
  tool: Tool,
  redact: (text: string) => string,
  projection?: SchemaProjection,
): MCPObservedTool['definition'] {
  // Reclassify references against the masked schema that will be saved and read.
  return normalizeToolDefinition(toolDefinition(tool, redact, projection), projection);
}

const schemaFields = ['inputSchema', 'outputSchema'] as const;

function unverifiedConstraintFields(
  definition: MCPGovernanceToolDefinition,
  projection: SchemaProjection,
): MCPGovernanceToolSchemaField[] {
  const hasRedactedConstraint = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(hasRedactedConstraint);
    const object = asObject(value);
    return (
      object != null &&
      (projection.redactedConstraints.has(object) ||
        Object.values(object).some(hasRedactedConstraint))
    );
  };
  return schemaFields.filter((field) => hasRedactedConstraint(definition[field]));
}

function unverifiedReferenceDigests(
  definition: MCPGovernanceToolDefinition,
  projection: SchemaProjection,
): SchemaReferenceDigests {
  if (!projection.hasOpaque) return {};
  const digests: SchemaReferenceDigests = {};
  for (const field of schemaFields) {
    const locations: string[] = [];
    const walk = (value: unknown, path: unknown[]) => {
      if (Array.isArray(value)) {
        const unordered = projection.unordered.has(value);
        // Content-address unordered branches so reordering them does not look like a new reference.
        value.forEach((entry, i) =>
          walk(entry, [...path, unordered ? ['branch', hash(entry)] : i]),
        );
        return;
      }
      const object = asObject(value);
      if (!object) return;
      const marks = projection.opaque.get(object);
      for (const [key, child] of Object.entries(object)) {
        const location = [...path, key];
        if (marks?.has(key)) locations.push(hash(location));
        walk(child, location);
      }
    };
    walk(definition[field], []);
    if (locations.length) digests[field] = hash(locations.sort());
  }
  return digests;
}

/** Private equality tags are keyed and bound to the current record. Never expose them as fingerprints. */
function comparisonTag(
  id: string,
  field: string,
  value: unknown,
  key = configuredMCPComparisonKey() ?? process.env.CREDS_KEY,
): string | undefined {
  if (value === undefined || !key || !/^[a-f0-9]{64}$/i.test(key)) return undefined;
  return createHmac('sha256', Buffer.from(key, 'hex'))
    .update(canonical(['mcp-definition-comparison-v1', id, field, value])!)
    .digest('hex');
}

function observeDefinition<T extends object>(
  raw: T,
  project: (value: T) => T,
  opaqueReferences?: Partial<Record<keyof T, string>>,
): ObservedDefinition<T> {
  const definition = project(raw);
  return {
    definition,
    tags: (id, key) => {
      const tags: DefinitionTags<T> = {};
      for (const field of Object.keys(raw) as (keyof T)[]) {
        const opaque = opaqueReferences?.[field];
        const tag = comparisonTag(
          id,
          String(field),
          opaque ? [raw[field], opaque] : raw[field],
          key,
        );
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
): { definition: T; tags: DefinitionTags<T> } {
  const tags = observed.tags(id);
  const definition = { ...observed.definition };
  if (!previous) return { definition, tags };
  let redactedPrevious: T | undefined;
  let legacyTags: DefinitionTags<T> | undefined;
  for (const field of Object.keys(tags) as (keyof T)[]) {
    if (observed.restoredFields?.has(field)) continue;
    const priorTag = previousTags?.[field] ?? comparisonTag(id, String(field), previous[field]);
    if (canonical(definition[field]) === canonical(previous[field])) continue;
    if (priorTag !== tags[field]) {
      if (!previousTags?.[field] || !configuredMCPComparisonKey()) continue;
      legacyTags ??= observed.tags(id, process.env.CREDS_KEY);
      if (priorTag !== legacyTags[field]) continue;
    }
    // If the unmasked field is unchanged, keep old masks and apply any new ones.
    redactedPrevious ??= observed.redactPrevious(previous);
    definition[field] = redactedPrevious[field];
  }
  return { definition, tags };
}

function restoreMaskedFields<T extends object>(
  projection: T,
  tags: DefinitionTags<T> | undefined,
  history: ReadonlyMap<string, MCPRedactedField>,
) {
  const definition = { ...projection };
  const restored = new Set<keyof T>();
  for (const field of Object.keys(tags ?? {}) as (keyof T)[]) {
    const tag = tags?.[field];
    const match = tag && history.get(tag);
    if (!match) continue;
    definition[field] = match.projection as T[typeof field];
    restored.add(field);
  }
  return { definition, restoredFields: restored };
}

function restoreObservedFields<T extends object>(
  observed: ObservedDefinition<T>,
  tags: DefinitionTags<T> | undefined,
  history: ReadonlyMap<string, MCPRedactedField>,
): ObservedDefinition<T> {
  const { definition, restoredFields } = restoreMaskedFields(observed.definition, tags, history);
  if (!restoredFields.size) return observed;
  return { ...observed, definition: observed.redactPrevious(definition), restoredFields };
}

export function observationComparisonTags(
  connectionId: string,
  observation: MCPDefinitionObservation,
): MCPDefinitionComparisonTags {
  return {
    serverInstructions: observation.instructions?.tags(connectionId).serverInstructions,
    tools: Object.fromEntries(
      observation.tools.map((tool) => {
        const id = tool.idForConnection(connectionId);
        return [id, tool.tags(id)];
      }),
    ),
  };
}

export function restoreMCPRedactionHistory(
  connectionId: string,
  observation: MCPDefinitionObservation,
  tags: MCPDefinitionComparisonTags,
  history: ReadonlyMap<string, MCPRedactedField>,
): MCPDefinitionObservation {
  if (!history.size) return observation;
  const instructions =
    observation.instructions &&
    restoreObservedFields(
      observation.instructions,
      { serverInstructions: tags.serverInstructions },
      history,
    );
  return {
    ...observation,
    ...(instructions && {
      instructions,
      serverInstructions:
        typeof instructions.definition.serverInstructions === 'string'
          ? instructions.definition.serverInstructions
          : undefined,
    }),
    tools: observation.tools.map((tool) => {
      const toolTags = tags.tools?.[tool.idForConnection(connectionId)];
      const restored = restoreObservedFields(tool, toolTags, history);
      if (!restored.restoredFields) return tool;
      const references = { ...tool.unverifiedReferences };
      const constraints = new Set(tool.unverifiedConstraints);
      for (const field of schemaFields) {
        const tag = toolTags?.[field];
        const match = tag && history.get(tag);
        if (!match) continue;
        if (
          match.referenceDigest &&
          (!references[field] ||
            canonical(restored.definition[field]) === canonical(match.projection))
        ) {
          references[field] = match.referenceDigest;
        }
        if (match.redactedConstraint) constraints.add(field);
      }
      return {
        ...tool,
        ...restored,
        unverifiedReferences: references,
        unverifiedConstraints: [...constraints],
      };
    }),
  };
}

export function getMCPToolResourceId(connectionId: string, toolName: string): string {
  return hash([connectionId, toolName]);
}

export function fingerprintMCPGrant(generation: number, scope?: string): string {
  return hash([
    generation,
    scope == null ? null : orderedSet(scope.trim().split(/\s+/).filter(Boolean)),
  ]);
}

export function observeMCPDefinitions(
  tools: readonly Tool[],
  config: MCPOptions,
  serverInstructions?: string,
  additionalSecrets: readonly (string | undefined)[] = [],
  {
    authorizationScope,
    authorizationServer,
    tokenEndpoint,
    grant,
  }: OAuthDiscovery & {
    grant?: { generation: number; scope?: string };
  } = {},
): MCPDefinitionObservation {
  const redact = redactStrings([
    config.apiKey?.key,
    config.oauth?.client_secret,
    ...additionalSecrets,
  ]);
  const oauthRouting = { unverified: false };
  const publicOAuthUrl = (value?: string): string | undefined => {
    if (!value) return;
    if (!isGovernanceMCPRoutingUrl(value)) {
      oauthRouting.unverified = true;
      return;
    }
    const url = new URL(value).href;
    const projected = redact(url);
    if (projected !== url) oauthRouting.unverified = true;
    return projected;
  };
  const publicAuthorizationServer = publicOAuthUrl(authorizationServer);
  const publicTokenEndpoint = publicOAuthUrl(tokenEndpoint);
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
      const projection = schemaProjection();
      const normalized = normalizeToolDefinition(tool, projection);
      const observed = observeDefinition(
        normalized,
        (value) => projectToolDefinition(value, redact, projection),
        unverifiedReferenceDigests(normalized, projection),
      );
      return {
        idForConnection: (connectionId) => getMCPToolResourceId(connectionId, tool.name),
        ...observed,
        unverifiedReferences: unverifiedReferenceDigests(observed.definition, projection),
        unverifiedConstraints: unverifiedConstraintFields(observed.definition, projection),
        unsupportedDialects: [...projection.unsupportedDialects],
      };
    }),
    serverInstructions: serverInstructions == null ? undefined : redact(serverInstructions),
    instructions,
    authorizationScope: authorizationScope?.map(redact),
    ...(publicAuthorizationServer && { authorizationServer: publicAuthorizationServer }),
    ...(publicTokenEndpoint && { tokenEndpoint: publicTokenEndpoint }),
    ...(oauthRouting.unverified && { unverifiedOAuthDestination: true }),
    ...(grant && {
      oauthGrantGeneration: grant.generation,
      oauthGrant: fingerprintMCPGrant(grant.generation, grant.scope),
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
  status: ToolSchemaStatus = {},
): MCPDefinitionFingerprintParts | undefined {
  if (!status.unverifiedSchemaFields?.length || !definition) return undefined;
  const result: MCPDefinitionFingerprintParts = {};
  for (const field of status.unverifiedSchemaFields) {
    const schema = definition[field];
    if (schema === undefined) continue;
    result[field] = hash([
      'unverified-schema',
      canonicalDefinition(schema).fingerprint,
      status.unverifiedSchemaReasons?.[field] ?? ['legacy-inventory'],
    ]);
  }
  return result;
}

function referenceDigestKey(field: MCPGovernanceToolSchemaField): string {
  return `unverified-reference-locations:${field}`;
}

function readReferenceDigests(parts?: MCPDefinitionFingerprintParts): SchemaReferenceDigests {
  const digests: SchemaReferenceDigests = {};
  for (const field of schemaFields) {
    const digest = parts?.[referenceDigestKey(field)];
    if (digest) digests[field] = digest;
  }
  return digests;
}

function saveReferenceDigests(
  digests: SchemaReferenceDigests,
): MCPDefinitionFingerprintParts | undefined {
  if (!Object.keys(digests).length) return undefined;
  const result: MCPDefinitionFingerprintParts = { version: toolPartsVersion };
  for (const field of schemaFields) {
    const digest = digests[field];
    if (digest) result[referenceDigestKey(field)] = digest;
  }
  return result;
}

export function collectMCPRedactions(
  definitions: MCPGovernanceDefinitions,
  tags: MCPDefinitionComparisonTags | undefined,
  toolParts?: Record<string, MCPDefinitionFingerprintParts>,
  liveTools?: readonly MCPObservedTool[],
): Map<string, MCPRedactedField> {
  const history = new Map<string, MCPRedactedField>();
  const record = (
    tag: string | undefined,
    projection: MCPRedactedField['projection'] | undefined,
    referenceDigest?: string,
    redactedConstraint?: boolean,
  ) => {
    if (!tag || projection === undefined || !JSON.stringify(projection).includes(REDACTED)) return;
    history.set(tag, {
      projection,
      ...(referenceDigest && { referenceDigest }),
      ...(redactedConstraint && { redactedConstraint: true }),
    });
  };
  record(tags?.serverInstructions, definitions.connection.definition.serverInstructions);
  const observedReferences = new Map(
    liveTools?.map((tool) => [
      tool.idForConnection(definitions.connection.id),
      tool.unverifiedReferences,
    ]),
  );
  for (const tool of definitions.tools) {
    const toolTags = tags?.tools?.[tool.id] ?? {};
    const references =
      observedReferences.get(tool.id) ?? readReferenceDigests(toolParts?.[tool.id]);
    for (const field of Object.keys(toolTags) as (keyof MCPGovernanceToolDefinition)[]) {
      const schemaField = field === 'inputSchema' || field === 'outputSchema';
      record(
        toolTags[field],
        tool.definition[field],
        schemaField ? references[field] : undefined,
        schemaField && tool.unverifiedSchemaReasons?.[field]?.includes('redacted-constraint'),
      );
    }
  }
  return history;
}

type ToolSchemaStatus = Pick<
  MCPGovernanceTool,
  'hasUnverifiedSchemaReferences' | 'unverifiedSchemaFields' | 'unverifiedSchemaReasons'
>;

function schemaVerification(
  references: SchemaReferenceDigests,
  constraints: readonly MCPGovernanceToolSchemaField[],
  unsupportedDialects: readonly MCPGovernanceToolSchemaField[] = [],
  previous: ToolSchemaStatus = {},
): ToolSchemaStatus {
  const reasons: NonNullable<ToolSchemaStatus['unverifiedSchemaReasons']> = {};
  const fields = schemaFields.filter((field) => {
    const previousReasons = previous.unverifiedSchemaReasons?.[field] ?? [];
    if (unsupportedDialects.includes(field) || previousReasons.includes('unsupported-dialect')) {
      reasons[field] = ['unsupported-dialect'];
      return true;
    }
    const fieldReasons: NonNullable<(typeof reasons)[typeof field]> = [];
    if (references[field] || previousReasons.includes('redacted-reference')) {
      fieldReasons.push('redacted-reference');
    }
    if (constraints.includes(field) || previousReasons.includes('redacted-constraint')) {
      fieldReasons.push('redacted-constraint');
    }
    if (!fieldReasons.length && previous.unverifiedSchemaFields?.includes(field)) {
      fieldReasons.push('legacy-inventory');
    }
    if (fieldReasons.length) reasons[field] = fieldReasons;
    return fieldReasons.length > 0;
  });
  return {
    ...(fields.length || previous.hasUnverifiedSchemaReferences
      ? { hasUnverifiedSchemaReferences: true }
      : {}),
    ...(fields.length && { unverifiedSchemaFields: fields, unverifiedSchemaReasons: reasons }),
  };
}

function liveConstraintFields(
  observed: MCPObservedTool,
  definition: MCPGovernanceToolDefinition,
  prior?: MCPGovernanceTool,
): MCPGovernanceToolSchemaField[] {
  return schemaFields.filter(
    (field) =>
      observed.unverifiedConstraints.includes(field) ||
      (prior?.unverifiedSchemaReasons?.[field]?.includes('redacted-constraint') === true &&
        canonical(definition[field]) === canonical(prior.definition[field]) &&
        canonical(definition[field]) !== canonical(observed.definition[field])),
  );
}

/** Normalize saved projections and derive fingerprints from the visible definitions. */
export function safeMCPDefinitionSnapshot(
  snapshot: MCPGovernanceDefinitions,
  toolParts?: Record<string, MCPDefinitionFingerprintParts>,
): MCPGovernanceDefinitions {
  return {
    connection: { ...snapshot.connection, ...canonicalDefinition(snapshot.connection.definition) },
    tools: snapshot.tools.map((tool) => {
      const projection = schemaProjection();
      const definition = normalizeToolDefinition(
        tool.definition as MCPObservedTool['definition'],
        projection,
      );
      const storedParts = toolParts?.[tool.id];
      const references = {
        ...readReferenceDigests(storedParts),
        ...unverifiedReferenceDigests(definition, projection),
      };
      const status = schemaVerification(
        references,
        unverifiedConstraintFields(definition, projection),
        [...projection.unsupportedDialects],
        tool,
      );
      return {
        ...tool,
        ...status,
        ...canonicalDefinition(definition, withSchemaReferenceStatus(definition, status)),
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
    const status = schemaVerification(
      tool.unverifiedReferences,
      liveConstraintFields(tool, definition, prior),
      tool.unsupportedDialects,
    );
    const matchesSaved =
      prior &&
      canonical(prior.definition) === canonical(definition) &&
      canonical(prior.unverifiedSchemaReasons ?? {}) ===
        canonical(status.unverifiedSchemaReasons ?? {});
    return {
      id,
      ...canonicalDefinition(definition, withSchemaReferenceStatus(definition, status)),
      changedFields: matchesSaved ? prior.changedFields : [],
      available: true,
      ...status,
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

export function currentMCPToolFingerprintParts(
  parts?: MCPDefinitionFingerprintParts,
): MCPDefinitionFingerprintParts | undefined {
  return parts?.version === toolPartsVersion
    ? saveReferenceDigests(readReferenceDigests(parts))
    : undefined;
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
    previousToolParts?: Record<string, MCPDefinitionFingerprintParts>;
    savedRedactions?: ReadonlyMap<string, MCPRedactedField>;
    canUpdateTool?: (toolId: string) => boolean;
    refreshAdminAvailability?: boolean;
    instructions?: MCPDefinitionObservation['instructions'];
    config?: MCPOptions;
  },
): {
  definitions: MCPGovernanceDefinitions;
  changes: MCPDefinitionChange[];
  comparisonTags?: MCPDefinitionComparisonTags;
  toolParts?: Record<string, MCPDefinitionFingerprintParts>;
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
    if (stable.tags.serverInstructions) {
      comparisonTags.serverInstructions = stable.tags.serverInstructions;
    } else {
      delete comparisonTags.serverInstructions;
    }
  } else if (definition.serverInstructions === undefined || (discovered != null && observation)) {
    delete comparisonTags.serverInstructions;
  }
  const connection = current(id, definition, previous?.connection, changes);
  const tools = new Map(previous?.tools.map((tool) => [tool.id, tool]));
  const config = observation?.config;
  const redact = redactStrings([config?.apiKey?.key, config?.oauth?.client_secret]);
  const toolParts: Record<string, MCPDefinitionFingerprintParts> = {};
  const reconcileTool = (
    toolId: string,
    projected: MCPGovernanceToolDefinition,
    prior: MCPGovernanceDefinitions['tools'][number] | undefined,
    available: boolean,
    references: SchemaReferenceDigests,
    constraints: readonly MCPGovernanceToolSchemaField[],
    unsupportedDialects?: readonly MCPGovernanceToolSchemaField[],
    previousStatus?: ToolSchemaStatus,
  ) => {
    const parts = saveReferenceDigests(references);
    if (parts) toolParts[toolId] = parts;
    const status = schemaVerification(references, constraints, unsupportedDialects, previousStatus);
    const statusParts = withSchemaReferenceStatus(projected, status);
    const previousStatusParts = withSchemaReferenceStatus(prior?.definition, prior);
    const {
      hasUnverifiedSchemaReferences: _previousStatus,
      unverifiedSchemaFields: _previousFields,
      unverifiedSchemaReasons: _previousReasons,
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
    tools.set(toolId, { ...definition, ...status });
  };
  const observedIds = new Set<string>();
  for (const observed of discovered ?? []) {
    const toolId = observed.idForConnection(id);
    observedIds.add(toolId);
    if (observation?.canUpdateTool?.(toolId) === false) {
      const parts = observation.previousToolParts?.[toolId];
      if (parts) toolParts[toolId] = parts;
      continue;
    }
    const prior = tools.get(toolId);
    const stable = stabilizeObservation(
      toolId,
      observed,
      prior?.definition as MCPObservedTool['definition'] | undefined,
      comparisonTags.tools[toolId],
    );
    const available = observation?.refreshAdminAvailability !== false;
    reconcileTool(
      toolId,
      stable.definition,
      prior,
      available,
      observed.unverifiedReferences,
      liveConstraintFields(observed, stable.definition, prior),
      observed.unsupportedDialects,
    );
    if (Object.keys(stable.tags).length) comparisonTags.tools[toolId] = stable.tags;
  }
  for (const [toolId, tool] of tools) {
    if (observedIds.has(toolId)) continue;
    const projection = schemaProjection();
    const toolTags = comparisonTags.tools[toolId];
    const history = observation?.savedRedactions;
    const base = history?.size
      ? restoreMaskedFields(tool.definition, toolTags, history).definition
      : tool.definition;
    const projected = projectToolDefinition(
      base as MCPObservedTool['definition'],
      redact,
      projection,
    );
    const references = {
      ...readReferenceDigests(observation?.previousToolParts?.[toolId]),
      ...unverifiedReferenceDigests(projected, projection),
    };
    const constraints = new Set(unverifiedConstraintFields(projected, projection));
    for (const field of schemaFields) {
      const tag = toolTags?.[field];
      const match = tag && history?.get(tag);
      if (!match) continue;
      if (match.referenceDigest) references[field] ??= match.referenceDigest;
      if (match.redactedConstraint) constraints.add(field);
    }
    reconcileTool(
      toolId,
      projected,
      tool,
      (discovered == null || observation?.refreshAdminAvailability === false) && tool.available,
      references,
      [...constraints],
      [...projection.unsupportedDialects],
      tool,
    );
  }
  return {
    definitions: { connection, tools: [...tools.values()] },
    changes,
    ...(Object.keys(toolParts).length && { toolParts }),
    ...(observation && { comparisonTags }),
  };
}
