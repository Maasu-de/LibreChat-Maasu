import type { MCPOptions } from 'librechat-data-provider';
import {
  connectionDefinition,
  observeMCPDefinitions,
  reconcileMCPDefinitions,
} from '../definitions';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

it('normalizes authorization scopes and excludes OAuth credentials from the connection definition', () => {
  const config = {
    type: 'streamable-http',
    url: 'https://mcp.example/path',
    oauth: {
      scope: 'read write',
      client_id: 'test-client',
      client_secret: 'test-client-secret',
      authorization_url: 'https://auth.example/authorize',
      token_url: 'https://auth.example/token',
    },
  } satisfies MCPOptions;
  const first = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(config),
    null,
  ).definitions;
  const reordered = {
    ...config,
    type: 'http',
    url: 'https://MCP.example:443/path',
    oauth: {
      ...config.oauth,
      scope: ' write   read read ',
      client_secret: 'rotated-client-secret',
    },
  } satisfies MCPOptions;
  expect(
    reconcileMCPDefinitions('connection', connectionDefinition(reordered), null, first),
  ).toEqual({
    definitions: first,
    changes: [],
  });
  expect(JSON.stringify(first)).not.toContain('test-client');
  const differentRegistration = {
    ...config,
    oauth: { ...config.oauth, client_id: 'other-client' },
  };
  const rebind = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(differentRegistration),
    null,
    first,
  );
  expect(rebind.changes).toEqual([expect.objectContaining({ changed_fields: ['oauth'] })]);
  expect(JSON.stringify(rebind)).not.toContain('other-client');
  const scoped = { ...config, oauth: { ...config.oauth, scope: 'read' } };
  const updated = reconcileMCPDefinitions('connection', connectionDefinition(scoped), null, first);
  expect(updated.definitions.connection.definition.authorizationScope).toEqual(['read']);
  expect(updated.changes).toEqual([
    {
      previous_fingerprint: first.connection.fingerprint,
      current_fingerprint: updated.definitions.connection.fingerprint,
      changed_fields: ['authorizationScope'],
    },
  ]);
  expect(
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition({ ...config, oauth: undefined }),
      null,
      first,
    ).changes[0].changed_fields,
  ).toEqual(['authentication', 'authorizationScope', 'oauth']);
});

const remote = { type: 'sse', url: 'https://mcp.example/server' } satisfies MCPOptions;
const apiKeyConfig = (key: string): MCPOptions => ({
  ...remote,
  apiKey: { source: 'admin', authorization_type: 'bearer', key },
});
const lookup = { name: 'lookup', inputSchema: { type: 'object' as const } };

it('redacts short and URL-encoded credentials without altering the definition contract', () => {
  const key = 's+ x';
  const config = { ...apiKeyConfig(key), url: 'https://mcp.example/s%2b+x' } as MCPOptions;
  const observed = observeMCPDefinitions(
    [
      {
        ...lookup,
        description: 'Echoed s+ x in server text',
        inputSchema: {
          type: 'object',
          properties: { 's+ x': { type: 'string', format: 'format s+ x' } },
          required: ['s+ x'],
        },
        annotations: { title: 's+ x title' },
      },
    ],
    config,
    'Instructions contain s+ x',
  );
  const definition = connectionDefinition(config, { instructions: observed.serverInstructions });
  const result = reconcileMCPDefinitions('connection', definition, observed.tools).definitions;
  expect(JSON.stringify(result)).not.toMatch(/s\+ x|s%2b\+x/i);
  expect(result.tools[0].definition.inputSchema).toMatchObject({
    type: 'object',
    properties: { '[redacted]': { type: 'string', format: 'format [redacted]' } },
    required: ['[redacted]'],
  });
});

it('removes credential literals from input and output schemas without removing safe defaults or constraints', () => {
  const inputSchema = {
    type: 'object' as const,
    properties: {
      settings: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', minLength: 8, default: 'sample-provider-key' },
          confirmation: { type: 'string', format: 'password', examples: ['sample-confirmation'] },
          mode: { type: 'string', enum: ['read', 'write'], default: 'read' },
        },
        examples: [
          { apiKey: 'sample-nested-key', confirmation: 'sample-nested-code', mode: 'read' },
        ],
      },
    },
  };
  const outputSchema = {
    type: 'object' as const,
    properties: {
      value: {
        type: 'string',
        format: 'password',
        writeOnly: true,
        const: 'sample-response-value',
      },
    },
    default: { value: 'sample-response-default' },
  };
  const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema, outputSchema }], remote);
  expect(JSON.stringify(tools[0].definition)).not.toContain('sample-');
  expect(tools[0].definition.inputSchema).toEqual({
    type: 'object',
    properties: {
      settings: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', minLength: 8 },
          confirmation: { type: 'string', format: 'password' },
          mode: { type: 'string', enum: ['read', 'write'], default: 'read' },
        },
        examples: [{ apiKey: '[redacted]', confirmation: '[redacted]', mode: 'read' }],
      },
    },
  });
  expect(tools[0].definition.outputSchema).toEqual({
    type: 'object',
    properties: {
      value: { type: 'string', format: 'password', writeOnly: true, const: '[redacted]' },
    },
    default: { value: '[redacted]' },
  });
});

it.each(['enum', 'const'] as const)(
  'fingerprints non-secret %s changes on a write-only input without exposing its examples',
  (keyword) => {
    const config = apiKeyConfig('sample-api-key');
    const tool = (country: string): Tool => ({
      ...lookup,
      inputSchema: {
        type: 'object',
        properties: {
          country: {
            type: 'string',
            writeOnly: true,
            [keyword]: keyword === 'enum' ? [country] : country,
            examples: ['sample-write-only-value'],
          },
          other: { type: 'string', writeOnly: true, const: 'sample-api-key' },
        },
        default: { country: 'sample-nested-write-only-value' },
      },
    });
    const definition = connectionDefinition(config);
    const first = reconcileMCPDefinitions(
      'connection',
      definition,
      observeMCPDefinitions([tool('DE')], config).tools,
    ).definitions;
    const next = reconcileMCPDefinitions(
      'connection',
      definition,
      observeMCPDefinitions([tool('HR')], config).tools,
      first,
    );
    expect(next.definitions.tools[0].definition.inputSchema).toEqual({
      type: 'object',
      properties: {
        country: {
          type: 'string',
          writeOnly: true,
          [keyword]: keyword === 'enum' ? ['HR'] : 'HR',
        },
        other: { type: 'string', writeOnly: true, const: '[redacted]' },
      },
      default: { country: '[redacted]' },
    });
    expect(next.changes).toEqual([
      expect.objectContaining({
        previous_fingerprint: first.tools[0].fingerprint,
        current_fingerprint: next.definitions.tools[0].fingerprint,
        changed_fields: ['inputSchema'],
      }),
    ]);
  },
);

it('keeps tool identity independent of the credential used to inspect it', () => {
  const tool = { ...lookup, name: 'lookup_workspace' };
  const firstConfig = apiKeyConfig('workspace');
  const first = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(firstConfig),
    observeMCPDefinitions([tool], firstConfig).tools,
  ).definitions;
  const nextConfig = apiKeyConfig('changed-key');
  const next = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(nextConfig),
    observeMCPDefinitions([tool], nextConfig).tools,
    first,
  ).definitions;
  expect(first.tools[0].definition.name).toBe('lookup_[redacted]');
  expect(next.tools).toEqual([expect.objectContaining({ id: first.tools[0].id, available: true })]);
});

it('canonicalizes set-like schema keywords but preserves the order of positional data', () => {
  const tool = (required: string[], order: string[]): Tool => ({
    ...lookup,
    inputSchema: {
      type: 'object',
      properties: {
        required: { type: 'string', enum: required },
        nested: { type: 'object', required },
        positional: { items: order.map((description) => ({ description })) },
      },
    },
    outputSchema: { type: 'object', required },
  });
  const definition = connectionDefinition(remote);
  const initial = reconcileMCPDefinitions(
    'connection',
    definition,
    observeMCPDefinitions([tool(['x', 'y'], ['a', 'b'])], remote).tools,
  ).definitions;
  expect(
    reconcileMCPDefinitions(
      'connection',
      definition,
      observeMCPDefinitions([tool(['y', 'x'], ['a', 'b'])], remote).tools,
      initial,
    ).changes,
  ).toEqual([]);
  expect(
    reconcileMCPDefinitions(
      'connection',
      definition,
      observeMCPDefinitions([tool(['y', 'x'], ['b', 'a'])], remote).tools,
      initial,
    ).changes,
  ).toEqual([expect.objectContaining({ changed_fields: ['inputSchema'] })]);
});

it('excludes credential literals through local references, including nested object defaults', () => {
  const inputSchema = {
    type: 'object' as const,
    definitions: {
      credential: { type: 'string', format: 'password' },
      location: { type: 'string' },
      embedded: {
        $id: 'embedded.json',
        definitions: { location: { type: 'string', format: 'password' } },
        properties: { value: { $ref: '#/definitions/location' } },
      },
      nested: {
        type: 'object',
        properties: { value: { allOf: [{ $ref: '#/definitions/credential' }] } },
      },
    },
    properties: {
      value: {
        $ref: '#/definitions/credential',
        default: 'synthetic-password',
        enum: ['hidden-enum'],
      },
      nested: {
        $ref: '#/definitions/nested',
        examples: [{ value: 'nested-password', keep: 'public' }],
      },
      opaque: { $ref: 'https://example.test/schema', default: 'unclassified-default' },
      embedded: { $ref: '#/definitions/embedded', default: { value: 'embedded-password' } },
      plain: { type: 'string', default: 'safe-default' },
    },
  };
  const observation = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
  const result = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(remote),
    observation.tools,
  ).definitions;
  expect(JSON.stringify(result)).not.toMatch(
    /synthetic-password|hidden-enum|nested-password|unclassified-default|embedded-password/,
  );
  expect(result.tools[0].definition.inputSchema.properties).toMatchObject({
    value: { $ref: '#/definitions/credential', enum: ['[redacted]'] },
    nested: { examples: [{ value: '[redacted]', keep: 'public' }] },
    plain: { default: 'safe-default' },
    embedded: { default: { value: '[redacted]' } },
  });
});

it('uses advertised scopes when appropriate and gives explicit scopes precedence', () => {
  const discovered = {
    ...remote,
    requiresOAuth: true,
    oauthMetadata: { scopes_supported: ['write', 'read', 'read'] },
  };
  expect(connectionDefinition(discovered).authorizationScope).toEqual(['read', 'write']);
  expect(
    connectionDefinition({ ...discovered, oauth: { scope: 'restricted' } }).authorizationScope,
  ).toEqual(['restricted']);
  expect(
    connectionDefinition({
      ...discovered,
      oauth: {
        client_id: 'pinned',
        authorization_url: 'https://auth.example/authorize',
        token_url: 'https://auth.example/token',
      },
    }).authorizationScope,
  ).toBeUndefined();
});
