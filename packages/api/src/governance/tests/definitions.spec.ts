import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { MCPOptions } from 'librechat-data-provider';
import {
  connectionDefinition,
  liveOAuthToolDefinitions,
  observeMCPDefinitions,
  reconcileMCPDefinitions,
  safeMCPDefinitionSnapshot,
} from '../definitions';

it('fingerprints approved discovered token routing and rejects a private query field', () => {
  const config = {
    type: 'streamable-http',
    url: 'https://mcp.example/mcp',
    oauth: {},
  } satisfies MCPOptions;
  const observe = (tenant: string) => {
    const observation = observeMCPDefinitions([], config, undefined, [], {
      tokenEndpoint: `https://issuer.example/token?tenant=${tenant}`,
    });
    expect(observation.unverifiedOAuthDestination).toBeUndefined();
    return reconcileMCPDefinitions(
      'connection',
      connectionDefinition(config, { tokenEndpoint: observation.tokenEndpoint }),
      null,
    ).definitions.connection;
  };
  const first = observe('one');
  expect(first.definition.oauth?.token_url).toBe('https://issuer.example/token?tenant=one');
  expect(observe('two').fingerprint).not.toBe(first.fingerprint);
  const observed = observeMCPDefinitions([], config, undefined, [], {
    tokenEndpoint: 'https://issuer.example/token?tenant=one&client_secret=private-fixture',
  });
  expect(observed.unverifiedOAuthDestination).toBe(true);
  expect(observed.tokenEndpoint).toBeUndefined();
});

it.each(['authorizationServer', 'tokenEndpoint'] as const)(
  'rejects a discovered fragment on %s before producing a snapshot URL',
  (field) => {
    const observation = observeMCPDefinitions(
      [],
      { type: 'sse', url: 'https://mcp.example/mcp' },
      undefined,
      [],
      { [field]: 'https://issuer.example/token#opaque-fixture' },
    );
    expect(observation.unverifiedOAuthDestination).toBe(true);
    expect(observation[field]).toBeUndefined();
  },
);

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
const apiKeyConfig = (key: string) =>
  ({
    ...remote,
    apiKey: { source: 'admin', authorization_type: 'bearer', key },
  }) satisfies MCPOptions;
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
  const config = { ...apiKeyConfig(key), url: 'https://mcp.example/s%2b+x' };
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

it('keeps schema references without persisting or fingerprinting embedded credentials', () => {
  const input = (credential: string) => ({
    ...lookup,
    inputSchema: {
      type: 'object' as const,
      $id: `https://schema-user:${credential}@schemas.example/tool?v=2`,
      properties: {
        external: {
          $ref: `https://schemas.example/types?version=3&X-Amz-Signature=${credential}&subscription-key=${credential}#/$defs/value`,
        },
        relative: { $dynamicRef: `./types?%61ccess_token=${credential}#value` },
        opaque: { $ref: `./types?arbitrary=${credential}&version=${credential}#value` },
        local: { $ref: '#/$defs/value' },
      },
      $defs: { value: { type: 'string' } },
    },
  });
  const inspect = (credential: string, previous?: ReturnType<typeof reconcileMCPDefinitions>) =>
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      observeMCPDefinitions([input(credential)], remote).tools,
      previous?.definitions,
      { previousToolParts: previous?.toolParts },
    );
  const first = inspect('synthetic-ref-secret');
  expect(first.definitions.tools[0].definition.inputSchema).toMatchObject({
    $id: 'https://schemas.example/tool?v=2',
    properties: {
      external: { $ref: 'https://schemas.example/types?version=3#/$defs/value' },
      relative: { $dynamicRef: './types#value' },
      opaque: { $ref: './types#value' },
      local: { $ref: '#/$defs/value' },
    },
  });
  expect(JSON.stringify(first.definitions)).not.toMatch(/schema-user|synthetic-ref-secret/);
  expect(first.definitions.tools[0].hasUnverifiedSchemaReferences).toBe(true);
  expect(inspect('rotated-ref-secret', first)).toEqual(first);
});

it.each([
  ['inputSchema', 'http://json-schema.org/draft-04/schema#'],
  ['inputSchema', 'http://json-schema.org/draft-06/schema#'],
  ['outputSchema', 'https://json-schema.org/draft/2019-09/schema'],
  ['outputSchema', 'https://private.example/dialect?key=synthetic-dialect-secret'],
] as const)('omits unsupported %s declared as %s', (field, $schema) => {
  const observed = observeMCPDefinitions(
    [
      {
        ...lookup,
        [field]: {
          $schema,
          type: 'object',
          definitions: { record: { default: 'synthetic-default-secret' } },
        },
      },
    ],
    remote,
  );
  const { definitions } = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(remote),
    observed.tools,
  );
  expect(definitions.tools[0]).toMatchObject({
    unverifiedSchemaFields: [field],
    unverifiedSchemaReasons: { [field]: ['unsupported-dialect'] },
  });
  expect(definitions.tools[0].definition[field]).toEqual({});
  expect(JSON.stringify(definitions)).not.toMatch(/synthetic-(dialect|default)-secret/);
  expect(safeMCPDefinitionSnapshot(definitions)).toEqual(definitions);
  expect(liveOAuthToolDefinitions('connection', observed.tools, [], {})[0]).toMatchObject({
    unverifiedSchemaReasons: { [field]: ['unsupported-dialect'] },
  });
});

it.each(['inputSchema', 'outputSchema'] as const)(
  'keeps supported %s constraints beside an unsupported embedded resource',
  (field) => {
    const observe = (maxLength: number) =>
      observeMCPDefinitions(
        [
          {
            ...lookup,
            [field]: {
              $schema: 'https://json-schema.org/draft/2020-12/schema',
              type: 'object',
              properties: {
                label: { type: 'string', maxLength },
                legacy: { $ref: '#/$defs/legacy' },
              },
              examples: [{ legacy: 'synthetic-legacy-example' }],
              $defs: {
                current: { type: 'string', minLength: 1, enum: ['public-label'] },
                legacy: {
                  $schema: 'http://json-schema.org/draft-04/schema#',
                  default: 'synthetic-legacy-default',
                  $ref: '#/$defs/credentialAlias',
                },
                credentialAlias: { $ref: '#/$defs/credentialValue' },
                credentialValue: { type: 'string', enum: ['synthetic-credential-value'] },
              },
            },
          },
        ],
        remote,
      ).tools;
    const connection = connectionDefinition(remote);
    const tools = observe(32);
    const first = reconcileMCPDefinitions('connection', connection, tools);
    const [saved] = first.definitions.tools;
    expect(saved.definition[field]).toMatchObject({
      properties: { label: { type: 'string', maxLength: 32 } },
      $defs: {
        current: { type: 'string', minLength: 1, enum: ['public-label'] },
        credentialValue: { enum: ['[redacted]'] },
      },
    });
    expect(saved.definition[field]).not.toHaveProperty('$defs.legacy');
    expect(JSON.stringify(saved)).not.toContain('synthetic-legacy-');
    expect(JSON.stringify(saved)).not.toContain('synthetic-credential-value');
    expect(saved.unverifiedSchemaReasons).toEqual({ [field]: ['unsupported-dialect'] });
    expect(safeMCPDefinitionSnapshot(first.definitions)).toEqual(first.definitions);
    expect(liveOAuthToolDefinitions('connection', tools, [], {})[0]).toMatchObject({
      fingerprint: saved.fingerprint,
      definition: saved.definition,
      unverifiedSchemaReasons: { [field]: ['unsupported-dialect'] },
    });
    const next = reconcileMCPDefinitions('connection', connection, observe(64), first.definitions);
    expect(next.definitions.tools[0].fingerprint).not.toBe(saved.fingerprint);
    expect(next.changes).toEqual([expect.objectContaining({ changed_fields: [field] })]);
  },
);

it('preserves typed public selectors and flags opaque schema selection without storing query values', () => {
  const tool = (query: string) => ({
    ...lookup,
    inputSchema: {
      type: 'object' as const,
      properties: { data: { $ref: `/schema?${query}#data` } },
    },
  });
  const inspect = (query: string, previous?: ReturnType<typeof reconcileMCPDefinitions>) =>
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      observeMCPDefinitions([tool(query)], remote).tools,
      previous?.definitions,
      { previousToolParts: previous?.toolParts },
    );
  const version1 = inspect('version=1');
  const version2 = inspect('version=2', version1);
  expect(version1.definitions.tools[0].hasUnverifiedSchemaReferences).toBeUndefined();
  expect(version2.changes[0].changed_fields).toEqual(['inputSchema']);
  const invoice = inspect('schema=invoice');
  const account = inspect('schema=account', invoice);
  expect(invoice.definitions.tools[0].hasUnverifiedSchemaReferences).toBe(true);
  expect(account.definitions.tools[0].hasUnverifiedSchemaReferences).toBe(true);
  expect(JSON.stringify(account.definitions)).not.toMatch(/invoice|account/);
  expect(account.changes).toEqual([]);
  expect(
    inspect('version=1', account).definitions.tools[0].hasUnverifiedSchemaReferences,
  ).toBeUndefined();
});

it.each(['inputSchema', 'outputSchema'] as const)(
  'fingerprints and audits the verification status of %s without fingerprinting selector values',
  (field) => {
    const observe = (ref: string) =>
      observeMCPDefinitions(
        [{ ...lookup, [field]: { type: 'object', properties: { data: { $ref: ref } } } }],
        remote,
      ).tools;
    const inspect = (ref: string, previous?: ReturnType<typeof reconcileMCPDefinitions>) =>
      reconcileMCPDefinitions(
        'connection',
        connectionDefinition(remote),
        observe(ref),
        previous?.definitions,
        { previousToolParts: previous?.toolParts },
      );
    const verified = inspect('/schema');
    const opaque = inspect('/schema?selector=synthetic-records', verified);
    const first = verified.definitions.tools[0];
    const second = opaque.definitions.tools[0];
    expect(second.definition).toEqual(first.definition);
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(second.changedFields).toEqual([field]);
    expect(second).toMatchObject({
      hasUnverifiedSchemaReferences: true,
      unverifiedSchemaFields: [field],
    });
    expect(opaque.changes).toEqual([
      {
        tool_id: first.id,
        previous_fingerprint: first.fingerprint,
        current_fingerprint: second.fingerprint,
        changed_fields: [field],
      },
    ]);
    expect(JSON.stringify(opaque)).not.toContain('synthetic-records');
    expect(safeMCPDefinitionSnapshot(opaque.definitions, opaque.toolParts)).toEqual(
      opaque.definitions,
    );
    expect(
      liveOAuthToolDefinitions(
        'connection',
        observe('/schema?selector=synthetic-records'),
        verified.definitions.tools,
        {},
      ),
    ).toEqual([{ ...second, changedFields: [] }]);
    expect(inspect('/schema?selector=another-opaque-value', opaque)).toEqual({
      ...opaque,
      changes: [],
    });
    const restored = inspect('/schema', opaque);
    expect(restored.definitions.tools[0].unverifiedSchemaFields).toBeUndefined();
    expect(restored.definitions.tools[0].hasUnverifiedSchemaReferences).toBeUndefined();
    expect(restored.definitions.tools[0].fingerprint).toBe(first.fingerprint);
    expect(restored.changes[0].changed_fields).toEqual([field]);
  },
);

it('keeps the same fingerprint for identical public schemas and comparison status', () => {
  const inspect = (
    secondQuery: string,
    reverse = false,
    previous?: ReturnType<typeof reconcileMCPDefinitions>,
  ) => {
    const branches = [
      { properties: { left: { $ref: '/types/left?selector=synthetic-first' } } },
      { properties: { right: { $ref: '/types/right' + secondQuery } } },
    ];
    return reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      observeMCPDefinitions(
        [
          {
            ...lookup,
            inputSchema: { type: 'object', allOf: reverse ? branches.reverse() : branches },
          },
        ],
        remote,
      ).tools,
      previous?.definitions,
      { previousToolParts: previous?.toolParts },
    );
  };
  const first = inspect('');
  const changed = inspect('?selector=synthetic-second', true, first);
  expect(changed.definitions.tools[0].definition).toEqual(first.definitions.tools[0].definition);
  expect(changed.definitions.tools[0].fingerprint).toBe(first.definitions.tools[0].fingerprint);
  expect(changed.changes).toEqual([]);
  expect(JSON.stringify(changed)).not.toMatch(/synthetic-first|synthetic-second/);
  expect(inspect('?selector=synthetic-rotated', false, changed).definitions).toEqual(
    changed.definitions,
  );
  expect(safeMCPDefinitionSnapshot(changed.definitions, changed.toolParts)).toEqual(
    changed.definitions,
  );
});

it.each([{ format: 'password' }, { writeOnly: true }])(
  'redacts unclassified sample property values governed by unevaluatedProperties (%j)',
  (annotation) => {
    const inputSchema = {
      type: 'object' as const,
      properties: { known: { type: 'string' } },
      unevaluatedProperties: { type: 'string', ...annotation },
      examples: [{ known: 'public', other: 'private-example' }],
      default: { known: 'public', other: 'private-default' },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(tools[0].definition.inputSchema).toMatchObject({
      examples: [{ known: 'public', other: '[redacted]' }],
      default: { known: 'public', other: '[redacted]' },
    });
  },
);

it.each([{ format: 'password' }, { writeOnly: true }])(
  'redacts sample array items governed by unevaluatedItems (%j)',
  (annotation) => {
    const inputSchema = {
      type: 'object' as const,
      properties: {
        values: {
          type: 'array',
          prefixItems: [{ type: 'string' }],
          unevaluatedItems: { type: 'string', ...annotation },
        },
      },
      examples: [{ values: ['public', 'private-example'] }],
      default: { values: ['public', 'private-default'] },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(tools[0].definition.inputSchema).toMatchObject({
      examples: [{ values: ['public', '[redacted]'] }],
      default: { values: ['public', '[redacted]'] },
    });
  },
);

it('redacts array sample fields classified by the contains schema', () => {
  const inputSchema = {
    type: 'object' as const,
    properties: {
      values: {
        type: 'array',
        items: { type: 'object' },
        contains: {
          type: 'object',
          properties: { value: { format: 'password' } },
        },
        examples: [[{ label: 'public', value: 'synthetic-private-sample' }]],
      },
    },
  };
  const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
  expect(tools[0].definition.inputSchema).toMatchObject({
    properties: {
      values: { examples: [[{ label: 'public', value: '[redacted]' }]] },
    },
  });
});

describe.each([
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema', 'prefixItems', 'items'],
  ['Draft-07', 'http://json-schema.org/draft-07/schema#', 'items', 'additionalItems'],
])('%s array item classification', (_, dialect, tuple, tail) => {
  const privateRule = { format: 'password' };
  const value = { const: 'fixture-value' };
  it.each([
    ['contains and a tuple position', [{ contains: privateRule }, { [tuple]: [true, value] }]],
    [
      'contains and the tuple tail',
      [{ contains: privateRule }, { [tuple]: [true], [tail]: value }],
    ],
    ['credential tuple and a contains literal', [{ [tuple]: [privateRule] }, { contains: value }]],
    ['contains and homogeneous items', [{ items: privateRule }, { contains: value }]],
    ['adjacent rules', [{ [tuple]: [value], contains: privateRule }]],
    ['an unresolved contains target', [{ contains: { $ref: '#/missing' } }, { [tuple]: [value] }]],
  ] as const)('redacts overlapping constraints (%s)', (_, branches) => {
    const inputSchema = {
      type: 'object' as const,
      $schema: dialect,
      properties: {
        values: { allOf: branches },
        label: { const: 'public-label' },
      },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    const { definitions, toolParts } = reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      tools,
    );
    const [tool] = definitions.tools;
    expect(tool.unverifiedSchemaReasons?.inputSchema).toContain('redacted-constraint');
    expect(tool.definition.inputSchema).toMatchObject({
      properties: { label: { const: 'public-label' } },
    });
    expect(JSON.stringify(tool.definition.inputSchema)).not.toContain(value.const);
    expect(safeMCPDefinitionSnapshot(definitions, toolParts)).toEqual(definitions);
  });
});

it.each([
  ['anyOf', { anyOf: [{ properties: { value: { format: 'password' } } }, {}] }],
  ['oneOf', { oneOf: [{ properties: { value: { format: 'password' } } }, {}] }],
  [
    'conditional',
    { if: { required: ['flag'] }, then: { properties: { value: { format: 'password' } } } },
  ],
] as const)('classifies potentially applicable %s child rules', (_, branch) => {
  for (const dialect of [
    'http://json-schema.org/draft-07/schema#',
    'https://json-schema.org/draft/2020-12/schema',
  ]) {
    const inputSchema = {
      type: 'object' as const,
      $schema: dialect,
      allOf: [
        branch,
        { properties: { value: { const: 'fixture-value' }, label: { const: 'public' } } },
      ],
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    const { definitions } = reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      tools,
    );
    expect(definitions.tools[0].unverifiedSchemaReasons?.inputSchema).toEqual([
      'redacted-constraint',
    ]);
    expect(definitions.tools[0].definition.inputSchema).toMatchObject({
      allOf: expect.arrayContaining([
        { properties: { value: { const: '[redacted]' }, label: { const: 'public' } } },
      ]),
    });
  }
});

it.each([
  ['http://json-schema.org/draft-07/schema#', false],
  ['https://json-schema.org/draft/2020-12/schema', true],
] as const)('uses the effective dialect of the property rule (%s)', ($schema, masks) => {
  const observe = (value: string) =>
    observeMCPDefinitions(
      [
        {
          ...lookup,
          inputSchema: {
            type: 'object',
            properties: {
              record: {
                $schema,
                allOf: [
                  { unevaluatedProperties: { format: 'password' } },
                  { properties: { label: { const: value } } },
                ],
                examples: [{ label: value }],
              },
            },
          },
        },
      ],
      remote,
    ).tools;
  const connection = connectionDefinition(remote);
  const first = reconcileMCPDefinitions('connection', connection, observe('first'));
  const second = reconcileMCPDefinitions(
    'connection',
    connection,
    observe('second'),
    first.definitions,
    { previousToolParts: first.toolParts },
  );
  const [tool] = second.definitions.tools;
  const expected = masks ? '[redacted]' : 'second';
  expect(tool.definition.inputSchema).toMatchObject({
    properties: {
      record: {
        allOf: expect.arrayContaining([{ properties: { label: { const: expected } } }]),
        examples: [{ label: expected }],
      },
    },
  });
  expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
    masks ? ['redacted-constraint'] : undefined,
  );
  expect(tool.fingerprint === first.definitions.tools[0].fingerprint).toBe(masks);
  expect(second.changes).toEqual(
    masks ? [] : [expect.objectContaining({ changed_fields: ['inputSchema'] })],
  );
});

it.each(['mandatory', 'sibling', 'conditional'] as const)(
  'applies unevaluatedProperties only to keys without guaranteed coverage (%s)',
  (form) => {
    const fallback = { unevaluatedProperties: { format: 'password' } };
    const ref = { $ref: '#/$defs/rule' };
    const observe = (value: string) => {
      const inputSchema = {
        type: 'object' as const,
        $defs: { rule: { properties: { label: { const: value } } } },
        ...(form === 'sibling'
          ? { allOf: [fallback, ref] }
          : { ...fallback, ...(form === 'mandatory' ? { allOf: [ref] } : { anyOf: [ref, {}] }) }),
        examples: [{ label: value, other: 'fixture-other' }],
      };
      return observeMCPDefinitions([{ ...lookup, inputSchema }], remote).tools;
    };
    const connection = connectionDefinition(remote);
    const first = reconcileMCPDefinitions('connection', connection, observe('first'));
    const second = reconcileMCPDefinitions(
      'connection',
      connection,
      observe('second'),
      first.definitions,
      {
        previousToolParts: first.toolParts,
      },
    );
    const [tool] = second.definitions.tools;
    const expected = form === 'mandatory' ? 'second' : '[redacted]';
    expect(tool.definition.inputSchema).toMatchObject({
      $defs: { rule: { properties: { label: { const: expected } } } },
      examples: [{ label: expected, other: '[redacted]' }],
    });
    if (form === 'mandatory') {
      expect(tool.unverifiedSchemaReasons).toBeUndefined();
      expect(tool.fingerprint).not.toBe(first.definitions.tools[0].fingerprint);
      expect(second.changes).toEqual([
        expect.objectContaining({ changed_fields: ['inputSchema'] }),
      ]);
    } else {
      expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(['redacted-constraint']);
    }
  },
);

it.each([
  ['tuple in an allOf branch', { prefixItems: [{ const: 'public' }] }, true],
  ['contains in an allOf branch', { contains: { const: 'public' } }, true],
  ['contains in a sibling of the fallback', { contains: { const: 'public' } }, false],
] as const)(
  'applies 2020-12 unevaluatedItems in its own evaluation scope (%s)',
  (_, rule, evaluated) => {
    const fallback = { unevaluatedItems: { format: 'password' } };
    const branch = { $ref: '#/$defs/items' };
    const inputSchema = {
      type: 'object' as const,
      $defs: { items: rule },
      properties: {
        values: evaluated ? { allOf: [branch], ...fallback } : { allOf: [branch, fallback] },
      },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    const { definitions } = reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      tools,
    );
    const [tool] = definitions.tools;
    expect(JSON.stringify(tool.definition.inputSchema)).toContain(
      evaluated ? '"const":"public"' : '"const":"[redacted]"',
    );
    expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
      evaluated ? undefined : ['redacted-constraint'],
    );
  },
);

it.each(['#sample', './value#sample'])(
  'redacts a credential target behind a Draft-07 identifier (%s)',
  (id) => {
    const inputSchema = {
      type: 'object' as const,
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: 'https://schemas.example/tool',
      properties: { password: { $ref: id } },
      definitions: {
        value: {
          $id: id,
          type: 'string',
          default: 'private-default',
          examples: ['private-example'],
        },
        publicValue: { type: 'string', default: 'public-default' },
      },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(JSON.stringify(tools[0].definition.inputSchema)).not.toMatch(
      /private-default|private-example/,
    );
    expect(tools[0].definition.inputSchema).toMatchObject({
      properties: { password: { $ref: id } },
      definitions: {
        value: { $id: id, type: 'string' },
        publicValue: { default: 'public-default' },
      },
    });
  },
);

describe.each([
  ['Draft-07', 'http://json-schema.org/draft-07/schema#', 'dependencies', 'dependentSchemas'],
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema', 'dependentSchemas', 'dependencies'],
] as const)('%s dependency rules', (_, $schema, active, inactive) => {
  it.each(['active', 'inactive'] as const)(
    'compares a literal governed by an %s keyword',
    (mode) => {
      const keyword = mode === 'active' ? active : inactive;
      const connection = connectionDefinition(remote);
      const observe = (label: string) =>
        observeMCPDefinitions(
          [
            {
              ...lookup,
              inputSchema: {
                type: 'object',
                properties: {
                  record: {
                    $schema,
                    [keyword]: { enabled: { properties: { label: { format: 'password' } } } },
                    const: { enabled: true, label },
                  },
                },
              },
            },
          ],
          remote,
        ).tools;
      const first = reconcileMCPDefinitions('connection', connection, observe('standard'));
      const second = reconcileMCPDefinitions(
        'connection',
        connection,
        observe('premium'),
        first.definitions,
        {
          previousToolParts: first.toolParts,
        },
      );
      const [tool] = second.definitions.tools;
      const masked = mode === 'active';
      expect(tool.definition.inputSchema).toMatchObject({
        properties: {
          record: {
            const: { enabled: true, label: masked ? '[redacted]' : 'premium' },
          },
        },
      });
      expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
        masked ? ['redacted-constraint'] : undefined,
      );
      expect(second.changes).toEqual(
        masked ? [] : [expect.objectContaining({ changed_fields: ['inputSchema'] })],
      );
      expect(tool.fingerprint === first.definitions.tools[0].fingerprint).toBe(masked);
    },
  );
});

it.each(['dependentSchemas', 'dependencies'])(
  'redacts sample credentials only when the %s trigger is present',
  (keyword) => {
    const inputSchema = {
      type: 'object' as const,
      properties: { enabled: { type: 'boolean' }, value: { type: 'string' } },
      [keyword]: {
        enabled: { properties: { value: { type: 'string', format: 'password' } } },
      },
      examples: [
        { enabled: false, value: 'synthetic-password-sample' },
        { value: 'public-sample' },
      ],
      default: { enabled: true, value: 'synthetic-password-default' },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(tools[0].definition.inputSchema).toMatchObject({
      examples: [{ enabled: false, value: '[redacted]' }, { value: 'public-sample' }],
      default: { enabled: true, value: '[redacted]' },
    });
  },
);

it.each([
  [{ $dynamicRef: '#/$defs/value' }, {}],
  [{ $dynamicRef: '#local-value' }, { $dynamicAnchor: 'local-value' }],
  [{ $ref: 'https://schemas.example/local' }, { $id: 'https://schemas.example/local' }],
  [{ $ref: './local' }, { $id: 'https://schemas.example/local' }],
  [{ $ref: 'https://schemas.example/local' }, { $id: './local' }],
])('hides samples at credential reference targets (%j)', (ref, identifier) => {
  const schema = {
    $id: 'https://schemas.example/tool',
    type: 'object' as const,
    properties: { password: ref },
    $defs: {
      value: {
        ...identifier,
        type: 'string',
        default: 'synthetic-password',
        examples: ['sample-password'],
      },
    },
  };
  const { tools } = observeMCPDefinitions(
    [{ ...lookup, inputSchema: schema, outputSchema: schema }],
    remote,
  );
  expect(JSON.stringify(tools[0].definition)).not.toMatch(/synthetic-password|sample-password/);
  expect(tools[0].definition.inputSchema).toMatchObject({
    properties: { password: ref },
    $defs: { value: { ...identifier, type: 'string' } },
  });
});

it.each(['#/$defs/value', '#%2F%24defs%2Fvalue'])(
  'hides write-only samples at local reference %s without dropping its constraints',
  ($ref) => {
    const inputSchema = {
      type: 'object' as const,
      properties: { value: { writeOnly: true, $ref } },
      $defs: {
        value: {
          type: 'string',
          enum: ['one', 'two'],
          default: 'private-sample',
          examples: ['private-example'],
        },
      },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(JSON.stringify(tools[0].definition)).not.toMatch(/private-sample|private-example/);
    expect(tools[0].definition.inputSchema).toMatchObject({
      $defs: { value: { enum: ['one', 'two'] } },
    });
  },
);

it.each([
  [undefined, '$defs'],
  ['https://json-schema.org/draft/2020-12/schema', '$defs'],
  ['http://json-schema.org/draft-07/schema#', 'definitions'],
] as const)('compares equivalent pointer fragments under %s', ($schema, definitionsKey) => {
  const id = 'https://schemas.example/inventory';
  const embeddedId = 'child';
  const project = ($ref: string, keyword: string) => {
    const inputSchema = {
      ...($schema && { $schema }),
      $id: id,
      type: 'object' as const,
      properties: { field: { writeOnly: true, [keyword]: $ref } },
      [definitionsKey]: {
        target: { type: 'string', maxLength: 16, default: 'private-fixture' },
        nested: {
          $id: embeddedId,
          [definitionsKey]: { target: { type: 'string', maxLength: 32 } },
        },
      },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    return liveOAuthToolDefinitions('connection', tools, [], {})[0];
  };
  for (const keyword of definitionsKey === 'definitions' ? ['$ref'] : ['$ref', '$dynamicRef']) {
    for (const resource of ['', id, embeddedId]) {
      const plain = resource + '#/' + definitionsKey + '/target';
      const encoded = resource + '#%2F' + encodeURIComponent(definitionsKey) + '%2Ftarget';
      const expected = project(plain, keyword);
      expect(project(encoded, keyword)).toEqual(expected);
      expect(expected.unverifiedSchemaFields).toBeUndefined();
      if (resource !== embeddedId)
        expect(JSON.stringify(expected)).not.toContain('private-fixture');
      expect(expected.definition.inputSchema).toMatchObject({
        properties: { field: { [keyword]: plain } },
      });
    }
    const external =
      'https://other.example/inventory#%2F' + encodeURIComponent(definitionsKey) + '%2Ftarget';
    expect(project(external, keyword).definition.inputSchema).toMatchObject({
      properties: { field: { [keyword]: external } },
    });
  }
});

it('preserves a Draft-07 fragment identifier that selects a different target after decoding', () => {
  const id = 'https://schemas.example/aliases';
  const encoded = id + '#%2Fdefinitions%2Fpublic';
  const inputSchema = {
    type: 'object' as const,
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: id,
    properties: { field: { $ref: encoded, writeOnly: true } },
    definitions: {
      alias: { $id: encoded, type: 'string', default: 'private-fixture' },
      public: { type: 'string', default: 'public-default' },
    },
  };
  const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
  expect(tools[0].definition.inputSchema).toMatchObject({
    properties: { field: { $ref: encoded } },
    definitions: { public: { default: 'public-default' } },
  });
  expect(JSON.stringify(tools[0].definition)).not.toContain('private-fixture');
});

it('removes credential literals from input and output schemas without removing safe defaults or constraints', () => {
  const inputSchema = {
    type: 'object' as const,
    properties: {
      settings: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', minLength: 8, default: 'sample-provider-key' },
          confirmation: {
            type: 'string',
            format: 'password',
            examples: ['sample-confirmation'],
            pattern: '^sample-confirmation$',
          },
          mode: {
            type: 'string',
            enum: ['read', 'write'],
            default: 'read',
            pattern: '^(read|write)$',
          },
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
        pattern: '^sample-response-value$',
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
          confirmation: { type: 'string', format: 'password', pattern: '[redacted]' },
          mode: {
            type: 'string',
            enum: ['read', 'write'],
            default: 'read',
            pattern: '^(read|write)$',
          },
        },
        examples: [{ apiKey: '[redacted]', confirmation: '[redacted]', mode: 'read' }],
      },
    },
  });
  expect(tools[0].definition.outputSchema).toEqual({
    type: 'object',
    properties: {
      value: {
        type: 'string',
        format: 'password',
        writeOnly: true,
        const: '[redacted]',
        pattern: '[redacted]',
      },
    },
    default: { value: '[redacted]' },
  });
});

it.each([
  ['^(?=.*[A-Z])(?=.*\\d)[A-Za-z0-9]{8,}$', '^(?=.*[A-Z])(?=.*\\d)[A-Za-z0-9]{8,}$'],
  ['^[0-9]{6}$', '^[0-9]{6}$'],
  ['^[0-9a-fA-F]{64}$', '^[0-9a-fA-F]{64}$'],
  ['^[A-Fa-f0-9-]{32}$', '^[A-Fa-f0-9-]{32}$'],
  ['^[-0-9a-f]{8}$', '^[-0-9a-f]{8}$'],
  ['^[A-Fa-f0-9-secret]{32}$', '[redacted]'],
  ['^[0-9a-f]{8}-[0-9a-f]{4}$', '^[0-9a-f]{8}-[0-9a-f]{4}$'],
  ['^(?:[0-9a-f]{2}-?){6}$', '^(?:[0-9a-f]{2}-?){6}$'],
  ['^[0-9a-f]{8}-embedded-secret$', '[redacted]'],
  ['^[0-9a-f]{8}-?embedded-secret$', '[redacted]'],
  ['^123456$', '[redacted]'],
  ['^(?:0x){0,1}literal-secret[0-9a-f]{32}$', '[redacted]'],
  ['^(?:0x[0-9a-f]{16}|[0-9a-f]{32})$', '[redacted]'],
  ['^(?:0x[0-9a-f]{32}|[0-9A-F]{32})$', '[redacted]'],
  ['^(?:0x[0-9a-f]{32}|literal-secret)$', '[redacted]'],
  ['^(?:[0-9a-f]{16}|0x[0-9a-f]{32})$', '[redacted]'],
  ['^(?:[0-9A-F]{32}|0x[0-9a-f]{32})$', '[redacted]'],
  ['^(?:literal-secret|0x[0-9a-f]{32})$', '[redacted]'],
  ['^(?:0x[0-9a-f]{32}|0X[0-9a-f]{32})$', '[redacted]'],
  ['^(?:0[Xx][0-9a-fA-F]{32}|[A-Fa-f0-9]{32})$', '^(?:0[Xx][0-9a-fA-F]{32}|[A-Fa-f0-9]{32})$'],
  ['^[0-9a-f]{32}$|^fixture-only-pattern$', '[redacted]'],
  ['^0x[0-9a-f]{64}$|^[0-9a-f]{32}$', '[redacted]'],
  ['^[0-9A-F]{32}$|^0x[0-9a-f]{32}$', '[redacted]'],
  ['^[1][2][3][4][5][6]$', '[redacted]'],
])(
  'keeps generic credential validation rules and masks literal patterns (%s)',
  (pattern, expected) => {
    const inputSchema = {
      type: 'object' as const,
      properties: { password: { type: 'string', format: 'password', pattern } },
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    expect(tools[0].definition.inputSchema).toMatchObject({
      properties: { password: { pattern: expected } },
    });
  },
);

it.each([
  ['^[0-9a-f]{32}$', '^[0-9a-f]{64}$'],
  ['^[0123456789abcdefABCDEF]{32}$', '^[0123456789abcdefABCDEF]{64}$'],
  ['^[0123456789a-f]{32}$', '^[0123456789a-f]{64}$'],
  ['^[fEdCbA9876543210aBcDeF]{32}$', '^[fEdCbA9876543210aBcDeF]{64}$'],
  ['^0[xX][0-9a-fA-F]{32}$', '^0[xX][0-9a-fA-F]{64}$'],
  ...['0x', '0X', '0[xX]', '0[Xx]', '0x|0X', '0X|0x'].flatMap((prefix) =>
    ['', '?:'].flatMap((group) =>
      ['?', '{0,1}'].map((optional) => [
        '^(' + group + prefix + ')' + optional + '[A-Fa-f0-9]{32}$',
        '^(' + group + prefix + ')' + optional + '[A-Fa-f0-9]{64}$',
      ]),
    ),
  ),
  ['^[A-Fa-f0-9-]{32}$', '^[A-Fa-f0-9-]{36}$'],
  ['^[0-9a-f]{8}-[0-9a-f]{4}$', '^[0-9a-f]{8}-[0-9a-f]{8}$'],
  ['^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$', '^(?:[0-9a-f]{2}:){7}[0-9a-f]{2}$'],
  ['^(?:[0-9a-f]{2} ){15}[0-9a-f]{2}$', '^(?:[0-9a-f]{2} ){31}[0-9a-f]{2}$'],
  ['^(?:[0-9a-f]{2}-?){6}$', '^(?:[0-9a-f]{2}-?){8}$'],
])('audits changes to hexadecimal input constraints (%s to %s)', (before, after) => {
  const tools = (pattern: string) =>
    observeMCPDefinitions(
      [
        {
          ...lookup,
          inputSchema: {
            type: 'object',
            properties: { token: { type: 'string', pattern } },
          },
        },
      ],
      remote,
    ).tools;
  const connection = connectionDefinition(remote);
  const first = reconcileMCPDefinitions('connection', connection, tools(before));
  const next = reconcileMCPDefinitions('connection', connection, tools(after), first.definitions);
  expect(next.changes).toEqual([
    {
      tool_id: first.definitions.tools[0].id,
      previous_fingerprint: first.definitions.tools[0].fingerprint,
      current_fingerprint: next.definitions.tools[0].fingerprint,
      changed_fields: ['inputSchema'],
    },
  ]);
});

it.each([
  ['direct', false],
  ['locally referenced', true],
] as const)('compares a whole-object literal against %s sibling rules', (_, referenced) => {
  const sample = { const: { label: 'public', value: 'fixture-value' } };
  const rules = { patternProperties: { '^v': { format: 'password' } } };
  const inputSchema = {
    type: 'object' as const,
    properties: { record: { allOf: [rules, referenced ? { $ref: '#/$defs/sample' } : sample] } },
    ...(referenced ? { $defs: { sample } } : {}),
  };
  const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
  const { definitions } = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(remote),
    tools,
  );
  const [observed] = definitions.tools;
  const projected = JSON.stringify(observed.definition.inputSchema);
  expect(projected).toContain('"label":"public"');
  expect(projected).not.toContain('fixture-value');
  expect(observed.unverifiedSchemaReasons?.inputSchema).toEqual(['redacted-constraint']);
});

describe.each([
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema'],
  ['Draft-07', 'http://json-schema.org/draft-07/schema#'],
])('%s public property coverage', (_, dialect) => {
  const sensitive = { format: 'password' };
  const fallback = { additionalProperties: sensitive };
  it.each([
    ['exact', [{ patternProperties: { '^public$': true }, ...fallback }], true],
    ['prefix', [{ patternProperties: { '^pub': {} }, ...fallback }], true],
    ['no match', [{ patternProperties: { '^other$': true }, ...fallback }], false],
    ['uncertain', [{ patternProperties: { '^p.*': true }, ...fallback }], false],
    ['separate catch-all branch', [{ patternProperties: { '^public$': true } }, fallback], false],
    [
      'also subject to a sensitive pattern',
      [{ patternProperties: { '^public$': true, '^p.*': sensitive }, ...fallback }],
      false,
    ],
  ] as const)('projects named and whole-object constraints (%s)', (_, rules, visible) => {
    const value = 'fixture-public-value';
    const inputSchema = {
      type: 'object' as const,
      $schema: dialect,
      allOf: [...rules, { properties: { public: { const: value } }, const: { public: value } }],
    };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote);
    const { definitions, toolParts } = reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      tools,
    );
    const [tool] = definitions.tools;
    const projected = visible ? value : '[redacted]';
    expect(tool.definition.inputSchema).toMatchObject({
      allOf: expect.arrayContaining([
        {
          properties: { public: { const: projected } },
          const: { public: projected },
        },
      ]),
    });
    expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
      visible ? undefined : ['redacted-constraint'],
    );
    expect(safeMCPDefinitionSnapshot(definitions, toolParts)).toEqual(definitions);
  });

  it.each([
    ['^public', '^publicDetail', true],
    ['^publicDetail', '^public', false],
    ['^label$', '^public', false],
    ['^p.*', '^public', false],
  ] as const)(
    'applies a catch-all outside %s to the uncovered portion of %s',
    (cover, subject, covered) => {
      const { tools } = observeMCPDefinitions(
        [
          {
            ...lookup,
            inputSchema: {
              type: 'object',
              $schema: dialect,
              allOf: [
                { patternProperties: { [cover]: true }, ...fallback },
                { patternProperties: { [subject]: { const: 'fixture-value' } } },
              ],
            },
          },
        ],
        remote,
      );
      const { definitions } = reconcileMCPDefinitions(
        'connection',
        connectionDefinition(remote),
        tools,
      );
      expect(definitions.tools[0].definition.inputSchema).toMatchObject({
        allOf: expect.arrayContaining([
          { patternProperties: { [subject]: { const: covered ? 'fixture-value' : '[redacted]' } } },
        ]),
      });
    },
  );

  it.each([
    ['^alpha$', '^beta$', false],
    ['^alpha$', '^alpha$', true],
    ['^alpha', '^beta', false],
    ['^alpha', '^alphabet', true],
    ['^alpha$', '^alphabet', false],
    ['^alpha', '^alphabet$', true],
    ['^alpha', '^alpha$', true],
    ['^alpha$', 'b.*', true],
  ] as const)('compares both orders of %s and %s', (first, second, mayOverlap) => {
    for (const [publicPattern, privatePattern] of [
      [first, second],
      [second, first],
    ]) {
      const observe = (value: string) =>
        observeMCPDefinitions(
          [
            {
              ...lookup,
              inputSchema: {
                type: 'object',
                $schema: dialect,
                allOf: [
                  { patternProperties: { [publicPattern]: { const: value } } },
                  { patternProperties: { [privatePattern]: sensitive } },
                ],
              },
            },
          ],
          remote,
        ).tools;
      const connection = connectionDefinition(remote);
      const before = reconcileMCPDefinitions('connection', connection, observe('first'));
      const after = reconcileMCPDefinitions(
        'connection',
        connection,
        observe('second'),
        before.definitions,
      );
      const [tool] = after.definitions.tools;
      expect(tool.definition.inputSchema).toMatchObject({
        allOf: expect.arrayContaining([
          {
            patternProperties: { [publicPattern]: { const: mayOverlap ? '[redacted]' : 'second' } },
          },
        ]),
      });
      expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
        mayOverlap ? ['redacted-constraint'] : undefined,
      );
      expect(tool.fingerprint === before.definitions.tools[0].fingerprint).toBe(mayOverlap);
      expect(after.changes.map((change) => change.changed_fields)).toEqual(
        mayOverlap ? [] : [['inputSchema']],
      );
    }
  });
});

it('marks a schema unverified when redaction conceals a validation constraint', () => {
  const firstObservation = (pattern: string) =>
    observeMCPDefinitions(
      [
        {
          ...lookup,
          inputSchema: {
            type: 'object',
            properties: { token: { type: 'string', pattern } },
          },
        },
      ],
      remote,
    ).tools;
  const connection = connectionDefinition(remote);
  const first = reconcileMCPDefinitions('connection', connection, firstObservation('^123456$'));
  const second = reconcileMCPDefinitions(
    'connection',
    connection,
    firstObservation('^654321$'),
    first.definitions,
  );
  expect(first.definitions.tools[0]).toMatchObject({
    unverifiedSchemaFields: ['inputSchema'],
    unverifiedSchemaReasons: { inputSchema: ['redacted-constraint'] },
    definition: { inputSchema: { properties: { token: { pattern: '[redacted]' } } } },
  });
  expect(second.definitions).toEqual(first.definitions);
  expect(safeMCPDefinitionSnapshot(first.definitions, first.toolParts)).toEqual(first.definitions);
});

it.each(['dependentRequired', 'dependencies', 'format'] as const)(
  'marks the schema unverified when credential redaction alters %s',
  (keyword) => {
    const secret = 'credential-fixture-value';
    const value = keyword === 'format' ? secret : { field: [secret] };
    const inputSchema = { type: 'object' as const, [keyword]: value };
    const { tools } = observeMCPDefinitions([{ ...lookup, inputSchema }], remote, undefined, [
      secret,
    ]);
    const { definitions } = reconcileMCPDefinitions(
      'connection',
      connectionDefinition(remote),
      tools,
    );
    expect(definitions.tools[0]).toMatchObject({
      definition: {
        inputSchema: { [keyword]: keyword === 'format' ? '[redacted]' : { field: ['[redacted]'] } },
      },
      unverifiedSchemaReasons: { inputSchema: ['redacted-constraint'] },
    });
    expect(JSON.stringify(definitions)).not.toContain(secret);
  },
);

it('keeps the saved fingerprint and schema reference digests when an older observation is skipped', () => {
  jest.replaceProperty(process, 'env', { ...process.env, CREDS_KEY: 'a'.repeat(64) });
  const initial = apiKeyConfig('synthetic-old-key');
  const rotated = apiKeyConfig('workspace');
  const tool = {
    ...lookup,
    description: 'Read workspace records',
    inputSchema: {
      ...lookup.inputSchema,
      properties: { value: { $ref: './schema?selector=opaque' } },
    },
  };
  const before = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(initial),
    observeMCPDefinitions([tool], initial).tools,
    undefined,
    { config: initial },
  );
  const after = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(rotated),
    observeMCPDefinitions([tool], rotated).tools,
    before.definitions,
    {
      config: rotated,
      previousTags: before.comparisonTags,
    },
  );
  expect(Object.keys(after.toolParts ?? {})).toHaveLength(1);
  const late = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(rotated),
    observeMCPDefinitions([{ ...tool, description: 'Stale description' }], rotated).tools,
    after.definitions,
    {
      config: rotated,
      previousToolParts: after.toolParts,
      previousTags: after.comparisonTags,
      canUpdateTool: () => false,
    },
  );
  expect(late.changes).toEqual([]);
  expect(late.toolParts).toEqual(after.toolParts);
  expect(safeMCPDefinitionSnapshot(late.definitions, late.toolParts).tools).toEqual(
    after.definitions.tools,
  );
});

it('does not depend on the application encryption key to fingerprint a connection', () => {
  jest.replaceProperty(process, 'env', { ...process.env, CREDS_KEY: 'a'.repeat(64) });
  const connection = connectionDefinition(remote);
  const first = reconcileMCPDefinitions('connection', connection, null, undefined, {
    config: remote,
  });
  process.env.CREDS_KEY = 'b'.repeat(64);
  expect(
    reconcileMCPDefinitions('connection', connection, null, undefined, {
      config: remote,
    }),
  ).toEqual(first);
  expect(
    reconcileMCPDefinitions('connection', connection, null, first.definitions, {
      config: remote,
    }),
  ).toEqual(first);
});

it('replaces an older key-dependent digest without auditing an unchanged definition', () => {
  const connection = connectionDefinition(remote);
  const before = reconcileMCPDefinitions('connection', connection, null);
  const legacy = {
    ...before.definitions,
    connection: { ...before.definitions.connection, fingerprint: 'a'.repeat(64) },
  };
  const after = reconcileMCPDefinitions('connection', connection, null, legacy);
  expect(after.definitions).toEqual(before.definitions);
  expect(after.changes).toEqual([]);
});

it('fingerprints the same current routing on fresh creation and after credential rotation', () => {
  jest.replaceProperty(process, 'env', { ...process.env, CREDS_KEY: 'a'.repeat(64) });
  const initial = {
    ...apiKeyConfig('initial-test-key'),
    url: 'https://mcp.example/workspace',
  } satisfies MCPOptions;
  const rotated = {
    ...apiKeyConfig('workspace'),
    url: initial.url,
  } satisfies MCPOptions;
  const tool = { ...lookup, description: 'Find workspace records' };
  const first = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(initial),
    observeMCPDefinitions([tool], initial).tools,
    undefined,
    { config: initial },
  );
  const projected = connectionDefinition(rotated, {
    previous: first.definitions.connection.definition,
    previousConfig: initial,
  });
  const afterRotation = reconcileMCPDefinitions(
    'connection',
    projected,
    observeMCPDefinitions([tool], rotated).tools,
    first.definitions,
    {
      config: rotated,
      previousTags: first.comparisonTags,
    },
  );
  const fresh = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(rotated),
    observeMCPDefinitions([tool], rotated).tools,
    undefined,
    { config: rotated },
  );
  expect(afterRotation.definitions.connection.definition).toEqual(
    fresh.definitions.connection.definition,
  );
  expect(afterRotation.definitions.connection.definition.endpoint).toBe(
    'https://mcp.example/[redacted]',
  );
  expect(afterRotation.definitions.connection.fingerprint).not.toBe(
    first.definitions.connection.fingerprint,
  );
  expect(afterRotation.definitions.connection.fingerprint).toBe(
    fresh.definitions.connection.fingerprint,
  );
  expect(safeMCPDefinitionSnapshot(afterRotation.definitions, afterRotation.toolParts)).toEqual(
    afterRotation.definitions,
  );
  expect(afterRotation.definitions.tools[0].definition).toEqual(
    fresh.definitions.tools[0].definition,
  );
  expect(afterRotation.definitions.tools[0].fingerprint).toBe(
    fresh.definitions.tools[0].fingerprint,
  );
  expect(afterRotation.changes).toEqual([
    {
      changed_fields: ['endpoint'],
      previous_fingerprint: first.definitions.connection.fingerprint,
      current_fingerprint: fresh.definitions.connection.fingerprint,
    },
    {
      tool_id: fresh.definitions.tools[0].id,
      changed_fields: ['description'],
      previous_fingerprint: first.definitions.tools[0].fingerprint,
      current_fingerprint: fresh.definitions.tools[0].fingerprint,
    },
  ]);
});

it('canonicalizes schema keys that collapse to the same redacted name', () => {
  const config = apiKeyConfig('synthetic/key');
  const inspect = (properties: Tool['inputSchema']['properties']) =>
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition(config),
      observeMCPDefinitions([{ ...lookup, inputSchema: { type: 'object', properties } }], config)
        .tools,
    ).definitions.tools[0];
  const first = inspect({
    'synthetic/key': { type: 'string' },
    'synthetic%2Fkey': { type: 'number' },
  });
  const reordered = inspect({
    'synthetic%2Fkey': { type: 'number' },
    'synthetic/key': { type: 'string' },
  });
  expect(first.definition.inputSchema).toEqual({
    type: 'object',
    properties: { '[redacted]': '[redacted]' },
  });
  expect(reordered).toEqual(first);
});

it('returns the same safe definition when a saved tool is read after inspection', () => {
  const config = apiKeyConfig('synthetic/item');
  const tool = {
    ...lookup,
    inputSchema: {
      type: 'object' as const,
      $defs: { 'synthetic/item': { type: 'string' } },
      properties: {
        query: { $ref: '#/$defs/synthetic~1item', pattern: '^[a-z]+$' },
      },
    },
  };
  const { definitions, toolParts } = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(config),
    observeMCPDefinitions([tool], config).tools,
  );
  expect(definitions.tools[0].definition.inputSchema).toMatchObject({
    properties: { query: { $ref: '#/$defs/[redacted]', pattern: '^[a-z]+$' } },
  });
  expect(definitions.tools[0].unverifiedSchemaReasons?.inputSchema).toContain('redacted-reference');
  expect(safeMCPDefinitionSnapshot(definitions, toolParts)).toEqual(definitions);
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
    const projected = connectionDefinition(config, {
      previous: previous.connection.definition,
      previousConfig: config,
      authorizationScope,
    });
    return reconcileMCPDefinitions('connection', projected, null, previous);
  };
  expect(initial.connection.definition.authorizationScope).toEqual(['read']);
  const cleared = inspect(initial, []);
  expect(cleared.definitions.connection.definition.authorizationScope).toBeUndefined();
  expect(inspect(cleared.definitions)).toEqual({ definitions: cleared.definitions, changes: [] });
  expect(inspect(cleared.definitions, ['read']).changes).toEqual([
    expect.objectContaining({ changed_fields: ['authorizationScope'] }),
  ]);
});
