import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import type { MCPOptions } from 'librechat-data-provider';
import {
  connectionDefinition,
  observeMCPDefinitions,
  projectMCPConnectionDefinition,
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

it('treats configured OAuth capabilities as sets but fingerprints removed capabilities', () => {
  const config = {
    ...remote,
    oauth: {
      client_id: 'pinned-client',
      authorization_url: 'https://auth.example/authorize',
      token_url: 'https://auth.example/token',
      grant_types_supported: ['authorization_code', 'refresh_token'],
      response_types_supported: ['code', 'token'],
      code_challenge_methods_supported: ['S256', 'plain'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      revocation_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    },
  } satisfies MCPOptions;
  const fingerprint = (candidate: MCPOptions) =>
    reconcileMCPDefinitions('connection', connectionDefinition(candidate), null).definitions
      .connection.fingerprint;
  const reverse = (values: string[]) => [...values].reverse();
  expect(
    fingerprint({
      ...config,
      oauth: {
        ...config.oauth,
        grant_types_supported: reverse(config.oauth.grant_types_supported),
        response_types_supported: reverse(config.oauth.response_types_supported),
        code_challenge_methods_supported: reverse(config.oauth.code_challenge_methods_supported),
        token_endpoint_auth_methods_supported: reverse(
          config.oauth.token_endpoint_auth_methods_supported,
        ),
        revocation_endpoint_auth_methods_supported: reverse(
          config.oauth.revocation_endpoint_auth_methods_supported,
        ),
      },
    }),
  ).toBe(fingerprint(config));
  expect(
    fingerprint({
      ...config,
      oauth: { ...config.oauth, grant_types_supported: ['authorization_code'] },
    }),
  ).not.toBe(fingerprint(config));
});

it.each([
  [undefined, 'client_secret_basic'],
  [TokenExchangeMethodEnum.DefaultPost, 'client_secret_post'],
  [TokenExchangeMethodEnum.BasicAuthHeader, 'client_secret_basic'],
])(
  'fingerprints the pinned OAuth authentication method for %s without hashing the secret',
  (method, expected) => {
    const config = {
      ...remote,
      oauth: {
        client_id: 'pinned-client',
        authorization_url: 'https://auth.example/authorize',
        token_url: 'https://auth.example/token',
        token_exchange_method: method,
      },
    } satisfies MCPOptions;
    const publicDefinition = connectionDefinition(config);
    expect(publicDefinition.oauth?.tokenEndpointAuthMethod).toBe('none');
    const previous = reconcileMCPDefinitions('connection', publicDefinition, null).definitions;
    const confidential = (secret: string) =>
      connectionDefinition({ ...config, oauth: { ...config.oauth, client_secret: secret } });
    const next = reconcileMCPDefinitions(
      'connection',
      confidential('synthetic-first'),
      null,
      previous,
    );
    expect(next.definitions.connection.definition.oauth?.tokenEndpointAuthMethod).toBe(expected);
    expect(JSON.stringify(next)).not.toContain('synthetic-first');
    expect(next.changes).toEqual([
      {
        previous_fingerprint: previous.connection.fingerprint,
        current_fingerprint: next.definitions.connection.fingerprint,
        changed_fields: ['oauth'],
      },
    ]);
    expect(
      reconcileMCPDefinitions(
        'connection',
        confidential('synthetic-second'),
        null,
        next.definitions,
      ),
    ).toEqual({ definitions: next.definitions, changes: [] });
  },
);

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

it.each(['allOf', 'anyOf', 'oneOf'] as const)(
  'keeps reordered %s branches stable in both tool schemas and audits changes to their constraints',
  (keyword) => {
    const branches = [{ minLength: 2 }, { maxLength: 8 }];
    const inspect = (
      combination: object[],
      previous?: ReturnType<typeof reconcileMCPDefinitions>['definitions'],
    ) => {
      const schema = {
        type: 'object' as const,
        properties: { value: { type: 'string', [keyword]: combination } },
      };
      return reconcileMCPDefinitions(
        'connection',
        connectionDefinition(remote),
        observeMCPDefinitions([{ ...lookup, inputSchema: schema, outputSchema: schema }], remote)
          .tools,
        previous,
      );
    };
    const first = inspect(branches).definitions;
    expect(inspect([...branches].reverse(), first)).toEqual({ definitions: first, changes: [] });
    expect(inspect([branches[0], { maxLength: 7 }], first).changes).toEqual([
      expect.objectContaining({ changed_fields: ['inputSchema', 'outputSchema'] }),
    ]);
  },
);

it('preserves oneOf multiplicity and order when a JSON Pointer selects a branch by index', () => {
  const first = { required: ['first'] };
  const second = { required: ['second'] };
  const project = (oneOf: object[], ref?: string) =>
    observeMCPDefinitions(
      [
        {
          ...lookup,
          inputSchema: {
            ...lookup.inputSchema,
            oneOf,
            ...(ref && { properties: { result: { $ref: ref } } }),
          },
        },
      ],
      remote,
    ).tools[0].definition.inputSchema;
  expect(project([first, first]).oneOf).toEqual([first, first]);
  expect(project([second, first], '#%2FoneOf%2F0').oneOf).toEqual([second, first]);
  expect(project([first, second], '#/oneOf/0').oneOf).toEqual([first, second]);
});

it('retains the declared order of position-sensitive prefixItems', () => {
  const inputSchema = {
    ...lookup.inputSchema,
    properties: {
      tuple: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] },
    },
  };
  expect(
    observeMCPDefinitions([{ ...lookup, inputSchema }], remote).tools[0].definition.inputSchema,
  ).toEqual(inputSchema);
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

it('redacts credential literals at local schema targets reached from credential properties', () => {
  const inputSchema = {
    type: 'object' as const,
    $defs: {
      alias: { $ref: '#authValue' },
      value: {
        $anchor: 'authValue',
        type: 'string',
        format: 'opaque',
        minLength: 8,
        default: 'private-default',
        examples: ['private-example'],
        enum: ['private-choice'],
        const: 'private-value',
      },
      publicValue: { type: 'string', default: 'public-default' },
    },
    properties: {
      password: { allOf: [{ $ref: '#/$defs/alias' }] },
      label: { $ref: '#/$defs/publicValue' },
    },
  };
  const { definition } = observeMCPDefinitions(
    [{ ...lookup, inputSchema, outputSchema: inputSchema }],
    remote,
  ).tools[0];
  for (const schema of [definition.inputSchema, definition.outputSchema]) {
    expect(JSON.stringify(schema)).not.toContain('private-');
    expect(schema?.$defs).toEqual({
      alias: { $ref: '#authValue' },
      value: {
        $anchor: 'authValue',
        type: 'string',
        format: 'opaque',
        minLength: 8,
        enum: ['[redacted]'],
        const: '[redacted]',
      },
      publicValue: { type: 'string', default: 'public-default' },
    });
  }
});

it('treats omitted and explicit MCP tool defaults alike without ignoring non-defaults', () => {
  const inspect = (
    tool: Tool,
    previous?: ReturnType<typeof reconcileMCPDefinitions>['definitions'],
  ) =>
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      observeMCPDefinitions([tool], remote).tools,
      previous,
    );
  const first = inspect(lookup).definitions;
  const defaults = inspect(
    {
      ...lookup,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      execution: { taskSupport: 'forbidden' },
    },
    first,
  );
  expect(defaults.definitions).toEqual(first);
  expect(defaults.changes).toEqual([]);

  const changed = inspect(
    { ...lookup, annotations: { destructiveHint: false }, execution: { taskSupport: 'required' } },
    first,
  );
  expect(changed.definitions.tools[0].fingerprint).not.toBe(first.tools[0].fingerprint);
  expect(changed.changes).toEqual([
    expect.objectContaining({ changed_fields: ['annotations', 'execution'] }),
  ]);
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

it('does not restore cleared OAuth scopes from cached discovery metadata after an incomplete lookup', () => {
  const config = {
    ...remote,
    requiresOAuth: true,
    oauthMetadata: { scopes_supported: ['read'] },
  };
  const initial = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(config),
    null,
  ).definitions;
  const inspect = (previous: typeof initial, authorizationScope?: string[]) => {
    const projected = projectMCPConnectionDefinition(config, {
      previous: previous.connection.definition,
      previousConfig: config,
      authorizationScope,
    });
    return reconcileMCPDefinitions(
      'connection',
      projected.definition,
      null,
      previous,
      projected.comparison,
    );
  };
  expect(initial.connection.definition.authorizationScope).toEqual(['read']);
  const cleared = inspect(initial, []);
  expect(cleared.definitions.connection.definition.authorizationScope).toBeUndefined();
  expect(inspect(cleared.definitions)).toEqual({ definitions: cleared.definitions, changes: [] });
  expect(inspect(cleared.definitions, ['read']).changes).toEqual([
    expect.objectContaining({ changed_fields: ['authorizationScope'] }),
  ]);
});
