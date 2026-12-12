/**
 * Unit tests for MCPConnection.fetchTools pagination.
 *
 * MCP `tools/list` is a paginated method: the server may return a page of tools
 * plus a `nextCursor` that the client must follow to retrieve the rest. These
 * tests verify that fetchTools walks every page, passes the cursor back
 * unchanged, and is bounded against misbehaving servers (page cap + repeated
 * cursor guard) while preserving the original single-page and error behavior.
 */

import { logger } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  connectionDefinition,
  liveOAuthToolDefinitions,
  reconcileMCPDefinitions,
} from '~/governance/definitions';
import { projectMCPDispatchDefinitions } from '~/governance/fingerprints';
import { MCPToolDiscoveryIncompleteError } from '~/mcp/errors';
import { MCPOAuthHandler } from '~/mcp/oauth/handler';
import { MCPConnection } from '~/mcp/connection';
import { withTimeout } from '~/utils/promise';
import { mcpConfig } from '~/mcp/mcpConfig';

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('~/governance/fingerprints', () => ({ projectMCPDispatchDefinitions: jest.fn() }));

jest.mock('~/auth', () => ({
  createSSRFSafeUndiciConnect: jest.fn(() => undefined),
  isOAuthUrlAllowed: jest.fn(() => false),
  isSSRFTarget: jest.fn(() => false),
  resolveHostnameSSRF: jest.fn(async () => false),
}));

/** Pin the page cap to a small value so the cap path is cheap to exercise. */
jest.mock('~/mcp/mcpConfig', () => ({
  mcpConfig: {
    TOOLS_LIST_MAX_PAGES: 3,
    TOOLS_LIST_MAX_TOOLS: 1000,
    TOOLS_LIST_MAX_BYTES: 5 * 1024 * 1024,
    TOOLS_LIST_TIMEOUT_MS: 30000,
    CONNECTION_CHECK_TTL: 0,
  },
}));

const mockLogger = logger as jest.Mocked<typeof logger>;

const makeTool = (name: string) => ({
  name,
  description: `${name} description`,
  inputSchema: { type: 'object' as const, properties: {} },
});

/** Build a bare MCPConnection (no real transport) with an injected, controllable client. */
function createConnectionWithListTools(listTools: jest.Mock): MCPConnection {
  const conn = new MCPConnection({
    serverName: 'pagination-test',
    serverConfig: { type: 'streamable-http', url: 'http://localhost/mcp' },
    useSSRFProtection: false,
  });
  conn.client = {
    listTools,
    getServerCapabilities: () => ({ tools: {} }),
  } as unknown as MCPConnection['client'];
  return conn;
}

function expectListToolsCall(
  listTools: jest.Mock,
  callNumber: number,
  params: { cursor?: string } | undefined,
): void {
  expect(listTools).toHaveBeenNthCalledWith(
    callNumber,
    params,
    expect.objectContaining({
      timeout: expect.any(Number),
      maxTotalTimeout: expect.any(Number),
    }),
  );
}

describe('MCPConnection.fetchTools pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 1000;
    mcpConfig.TOOLS_LIST_MAX_BYTES = 5 * 1024 * 1024;
    mcpConfig.TOOLS_LIST_TIMEOUT_MS = 30000;
  });

  it('returns the tools from a single page and makes one request when there is no nextCursor', async () => {
    const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('a'), makeTool('b')] });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b']);
    expect(listTools).toHaveBeenCalledTimes(1);
    expectListToolsCall(listTools, 1, undefined);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('follows nextCursor across pages, concatenating every tool and passing the cursor back', async () => {
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      switch (params?.cursor) {
        case undefined:
          return { tools: [makeTool('a'), makeTool('b')], nextCursor: 'c1' };
        case 'c1':
          return { tools: [makeTool('c'), makeTool('d')], nextCursor: 'c2' };
        case 'c2':
          return { tools: [makeTool('e')] };
        default:
          throw new Error(`unexpected cursor: ${params?.cursor}`);
      }
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(listTools).toHaveBeenCalledTimes(3);
    expectListToolsCall(listTools, 1, undefined);
    expectListToolsCall(listTools, 2, { cursor: 'c1' });
    expectListToolsCall(listTools, 3, { cursor: 'c2' });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('stops at the page cap and warns when a server keeps returning new cursors', async () => {
    let page = 0;
    const listTools = jest.fn(async () => {
      page += 1;
      return { tools: [makeTool(`t${page}`)], nextCursor: `cursor-${page}` };
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    // mcpConfig.TOOLS_LIST_MAX_PAGES is mocked to 3.
    expect(listTools).toHaveBeenCalledTimes(3);
    expect(tools.map((t) => t.name)).toEqual(['t1', 't2', 't3']);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('pagination limit'));
  });

  it('stops at the aggregate tool-count budget and warns', async () => {
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 3;
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      if (params?.cursor == null) {
        return { tools: [makeTool('a'), makeTool('b')], nextCursor: 'c1' };
      }
      return { tools: [makeTool('c'), makeTool('d')], nextCursor: 'c2' };
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('tool count budget'));
  });

  it('does not request another page when the tool-count budget is exactly full', async () => {
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 2;
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      if (params?.cursor == null) {
        return { tools: [makeTool('a'), makeTool('b')], nextCursor: 'c1' };
      }
      return { tools: [makeTool('c')] };
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b']);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('tool count budget'));
  });

  it('stops at the aggregate byte budget and warns', async () => {
    mcpConfig.TOOLS_LIST_MAX_BYTES = 170;
    const listTools = jest.fn(async () => ({
      tools: [makeTool('a'), makeTool('b')],
      nextCursor: 'c1',
    }));
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a']);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('size budget'));
  });

  it('stops at the elapsed-time budget before requesting another page', async () => {
    mcpConfig.TOOLS_LIST_TIMEOUT_MS = 1;
    const listTools = jest.fn(async () => ({ tools: [makeTool('a')], nextCursor: 'c1' }));
    const conn = createConnectionWithListTools(listTools);
    const dateNow = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1001);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a']);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('time budget'));
    dateNow.mockRestore();
  });

  it('passes the elapsed-time budget to the SDK request timeout', async () => {
    mcpConfig.TOOLS_LIST_TIMEOUT_MS = 25;
    const listTools = jest.fn(
      async (
        _params?: { cursor?: string },
        _options?: { timeout: number; maxTotalTimeout: number },
      ) => {
        throw new Error('Request timed out');
      },
    );
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools).toEqual([]);
    expect(listTools).toHaveBeenCalledTimes(1);
    const options = listTools.mock.calls[0][1]!;
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.timeout).toBeLessThanOrEqual(25);
    expect(options.maxTotalTimeout).toBe(options.timeout);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Request timed out'));
  });

  it('stops and warns when the server repeats a cursor instead of looping forever', async () => {
    const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('x')], nextCursor: 'same' });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(listTools).toHaveBeenCalledTimes(2);
    // The second page's tools are collected before the repeated cursor is detected, hence two copies.
    expect(tools.map((t) => t.name)).toEqual(['x', 'x']);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('repeated tools/list cursor'),
    );
  });

  it('continues paginating across an empty intermediate page', async () => {
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      if (params?.cursor == null) {
        return { tools: [], nextCursor: 'c1' };
      }
      return { tools: [makeTool('a')] };
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a']);
    expect(listTools).toHaveBeenCalledTimes(2);
  });

  it('treats an empty-string nextCursor as a valid cursor, not end-of-list', async () => {
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      if (params?.cursor == null) {
        return { tools: [makeTool('a')], nextCursor: '' };
      }
      return { tools: [makeTool('b')] };
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b']);
    expect(listTools).toHaveBeenCalledTimes(2);
    expectListToolsCall(listTools, 2, { cursor: '' });
  });

  it('returns the pages already fetched when a later page fails, without throwing', async () => {
    const listTools = jest.fn(async (params?: { cursor?: string }) => {
      if (params?.cursor == null) {
        return { tools: [makeTool('a'), makeTool('b')], nextCursor: 'c1' };
      }
      throw new Error('page 2 boom');
    });
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools.map((t) => t.name)).toEqual(['a', 'b']);
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch tools'));
  });

  it('returns an empty array when the first page request rejects', async () => {
    const listTools = jest.fn().mockRejectedValue(new Error('boom'));
    const conn = createConnectionWithListTools(listTools);

    const tools = await conn.fetchTools();

    expect(tools).toEqual([]);
    expect(listTools).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch tools'));
  });

  it('rejects strict discovery when the first tool exceeds the size budget', async () => {
    mcpConfig.TOOLS_LIST_MAX_BYTES = 1;
    const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('too-large')] });

    await expect(createConnectionWithListTools(listTools).fetchTools(true)).rejects.toBeInstanceOf(
      MCPToolDiscoveryIncompleteError,
    );
  });

  it('rejects strict discovery when the tool-count budget leaves another page', async () => {
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 1;
    const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('a')], nextCursor: 'c1' });

    await expect(createConnectionWithListTools(listTools).fetchTools(true)).rejects.toBeInstanceOf(
      MCPToolDiscoveryIncompleteError,
    );
    expect(listTools).toHaveBeenCalledTimes(1);
  });

  it('accepts a complete strict listing at the tool-count limit', async () => {
    mcpConfig.TOOLS_LIST_MAX_TOOLS = 1;
    const tool = makeTool('a');
    const listTools = jest.fn().mockResolvedValue({ tools: [tool] });

    await expect(createConnectionWithListTools(listTools).fetchTools(true)).resolves.toEqual([
      tool,
    ]);
  });

  it('rejects strict discovery at the elapsed-time budget', async () => {
    mcpConfig.TOOLS_LIST_TIMEOUT_MS = 1;
    const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('a')], nextCursor: 'c1' });
    const connection = createConnectionWithListTools(listTools);
    const dateNow = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(1001);

    try {
      await expect(connection.fetchTools(true)).rejects.toBeInstanceOf(
        MCPToolDiscoveryIncompleteError,
      );
      expect(listTools).toHaveBeenCalledTimes(1);
    } finally {
      dateNow.mockRestore();
    }
  });

  it.each(['page limit', 'repeated cursor'])(
    'rejects strict discovery stopped by the %s',
    async (stop) => {
      let page = 0;
      const listTools = jest.fn(async () => {
        page++;
        return {
          tools: [makeTool('a')],
          nextCursor: stop === 'page limit' ? `page-${page}` : 'same',
        };
      });
      await expect(
        createConnectionWithListTools(listTools).fetchTools(true),
      ).rejects.toBeInstanceOf(MCPToolDiscoveryIncompleteError);
    },
  );
});

it('reports a partial list without losing already discovered runtime tools', async () => {
  const listTools = jest
    .fn()
    .mockResolvedValueOnce({ tools: [makeTool('available')], nextCursor: 'later' })
    .mockRejectedValueOnce(new Error('page unavailable'));
  const conn = createConnectionWithListTools(listTools);
  const incomplete = jest.fn();
  expect(await conn.fetchTools(false, undefined, incomplete)).toEqual([makeTool('available')]);
  expect(incomplete).toHaveBeenCalledTimes(1);
  expect(listTools).toHaveBeenCalledTimes(2);
});

it('observes provider scopes and distinguishes reauthorization without exposing the grant or tokens', async () => {
  const discoverScope = jest
    .spyOn(MCPOAuthHandler, 'discoverAuthorizationDefinition')
    .mockResolvedValue({
      authorizationScope: ['write', 'read'],
      authorizationServer: 'https://identity.example/realms/work',
      tokenEndpoint: 'https://identity.example/token',
    });
  try {
    let generation = 1;
    const conn = new MCPConnection({
      serverName: 'governance-scope-test',
      serverConfig: {
        type: 'streamable-http',
        url: 'https://mcp.example/tools',
        requiresOAuth: true,
      },
      allowedDomains: ['mcp.example'],
      getOAuthGeneration: () => generation,
      oauthTokens: {
        access_token: 'synthetic-token',
        token_type: 'Bearer',
        scope: 'grant-only',
        obtained_at: Date.now(),
      },
    });
    const result = await conn.governanceInspection([
      {
        ...makeTool('lookup'),
        description: 'Echo synthetic-token',
      },
    ]);
    expect(discoverScope).toHaveBeenCalledWith(
      'https://mcp.example/tools',
      ['mcp.example'],
      null,
      undefined,
    );
    expect(result.governanceObservation.authorizationScope).toEqual(['write', 'read']);
    expect(result.governanceObservation.authorizationServer).toBe(
      'https://identity.example/realms/work',
    );
    expect(result.governanceObservation.oauthGrant).toMatch(/^[a-f0-9]{64}$/);
    expect(result.tools[0].description).toBe('Echo [redacted]');
    expect(JSON.stringify(result)).not.toMatch(/synthetic-token|grant-only/);
    const repeated = await conn.governanceInspection([]);
    expect(repeated.governanceObservation.oauthGrant).toBe(result.governanceObservation.oauthGrant);
    generation++;
    const reauthorized = await conn.governanceInspection([]);
    expect(reauthorized.governanceObservation.oauthGrant).not.toBe(
      result.governanceObservation.oauthGrant,
    );
  } finally {
    discoverScope.mockRestore();
  }
});

it('observes the discovered OAuth server when scopes are configured but endpoints are not pinned', async () => {
  const discover = jest
    .spyOn(MCPOAuthHandler, 'discoverAuthorizationDefinition')
    .mockResolvedValue({
      authorizationServer: 'https://identity.example/',
      tokenEndpoint: 'https://identity.example/token',
    });
  const connection = new MCPConnection({
    serverName: 'configured-scope',
    serverConfig: {
      type: 'streamable-http',
      url: 'https://mcp.example/tools',
      requiresOAuth: true,
      oauth: { scope: 'read' },
    },
  });
  const { governanceObservation } = await connection.governanceInspection([]);
  expect(discover).toHaveBeenCalledTimes(1);
  expect(governanceObservation.authorizationServer).toEqual('https://identity.example/');
});

describe('observeToolForDispatch', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, GOVERNANCE_PILOT_ENABLED: 'true' });
    jest
      .mocked(projectMCPDispatchDefinitions)
      .mockClear()
      .mockImplementation(async (connectionId, config, observation) => {
        const [tool] = liveOAuthToolDefinitions(connectionId, observation.tools, [], {});
        const { definitions } = reconcileMCPDefinitions(
          connectionId,
          connectionDefinition(config, {
            ...observation,
            instructions: observation.serverInstructions,
          }),
          null,
        );
        return { connection: definitions.connection, tool };
      });
    jest.spyOn(MCPOAuthHandler, 'discoverAuthorizationDefinition').mockResolvedValue({
      authorizationScope: [],
      authorizationServer: 'https://identity.example',
      tokenEndpoint: 'https://identity.example/token',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function dispatchConnection(
    listTools: jest.Mock,
    assertOAuthGeneration = jest.fn(),
    scopes?: { required?: string; granted?: string },
  ) {
    const serverConfig: ParsedServerConfig = {
      type: 'streamable-http',
      url: 'https://mcp.example/tools',
      dbId: 'a'.repeat(24),
      requiresOAuth: true,
      ...(scopes && { oauth: { scope: scopes.required } }),
    };
    const connection = new MCPConnection({
      serverName: 'dispatch',
      serverConfig,
      oauthTokens: {
        access_token: 'synthetic-dispatch-token',
        scope: scopes?.granted,
        token_type: 'Bearer',
        obtained_at: Date.now(),
      },
      getOAuthGeneration: () => 1,
      assertOAuthGeneration,
    });
    Object.assign(connection, { transport: {}, connectionState: 'connected' });
    connection.client = {
      listTools,
      getServerCapabilities: () => ({ tools: {} }),
      getInstructions: () => 'Caller instructions',
    } as unknown as MCPConnection['client'];
    return connection;
  }

  it('projects each grant independently and binds the observation to its connection', async () => {
    const first = dispatchConnection(jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }));
    const second = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [{ ...makeTool('lookup'), description: 'Different' }] }),
    );
    const approved = await first.observeToolForDispatch('lookup');
    const other = await second.observeToolForDispatch('lookup');
    expect(approved.status).toBe('verified');
    expect(other.status).toBe('verified');
    if (approved.status !== 'verified' || other.status !== 'verified') {
      throw new Error('Expected verified observations');
    }
    expect(approved.tool.id).toBe(other.tool.id);
    expect(approved.tool.fingerprint).not.toBe(other.tool.fingerprint);
    expect(approved.connection).toMatchObject({
      id: 'a'.repeat(24),
      definition: { serverInstructions: 'Caller instructions' },
    });
    await expect(approved.assertSameCredentials(first)).resolves.toBeUndefined();
    await expect(approved.assertSameCredentials(second)).rejects.toThrow('credentials changed');
    first.setOAuthTokens({
      access_token: 'synthetic-rotated-token',
      token_type: 'Bearer',
      obtained_at: Date.now(),
    });
    await expect(approved.assertSameCredentials(first)).rejects.toThrow('credentials changed');
  });

  it('distinguishes an unavailable session from changed credentials after observation', async () => {
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
    );
    const observation = await connection.observeToolForDispatch('lookup');
    if (observation.status !== 'verified') throw new Error('Expected verified observation');

    Object.assign(connection, { connectionState: 'disconnected' });

    await expect(observation.assertSameCredentials(connection)).rejects.toMatchObject({
      reason: 'UNAVAILABLE',
    });
    await expect(connection.observeToolForDispatch('lookup')).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });
  });

  it('withholds an observation marked unverified without field details', async () => {
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
    );
    const project = jest.mocked(projectMCPDispatchDefinitions);
    const implementation = project.getMockImplementation()!;
    project.mockImplementationOnce(async (...args) => {
      const evidence = await implementation(...args);
      return { ...evidence, tool: { ...evidence.tool, hasUnverifiedSchemaReferences: true } };
    });
    await expect(connection.observeToolForDispatch('lookup')).resolves.toMatchObject({
      status: 'unverified',
    });
  });

  it.each([undefined, '', 'unrelated', 'read', 'read WRITE', 'read write-all'])(
    'withholds dispatch evidence for insufficient configured OAuth scope (%s)',
    async (granted) => {
      const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] });
      const connection = dispatchConnection(listTools, jest.fn(), {
        required: 'read write',
        granted,
      });
      await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
        status: 'unavailable',
        reason: 'INSUFFICIENT_SCOPE',
        resource: 'MCP_CONNECTION',
      });
      expect(listTools).not.toHaveBeenCalled();
      expect(projectMCPDispatchDefinitions).not.toHaveBeenCalled();
    },
  );

  it.each([
    [undefined, 'read', 'unavailable'],
    [undefined, 'write read', 'verified'],
    ['read', 'read', 'verified'],
    ['read write audit', 'write read', 'unavailable'],
  ] as const)(
    'checks the selected scope with configuration %s and grant %s',
    async (required, granted, status) => {
      jest.mocked(MCPOAuthHandler.discoverAuthorizationDefinition).mockResolvedValueOnce({
        authorizationScope: ['read', 'write'],
        authorizationServer: 'https://identity.example',
        tokenEndpoint: 'https://identity.example/token',
      });
      const listTools = jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] });
      const connection = dispatchConnection(listTools, jest.fn(), { required, granted });
      await expect(connection.observeToolForDispatch('lookup')).resolves.toMatchObject({ status });
      expect(listTools).toHaveBeenCalledTimes(status === 'verified' ? 1 : 0);
      expect(projectMCPDispatchDefinitions).toHaveBeenCalledTimes(status === 'verified' ? 1 : 0);
    },
  );

  it('withholds dispatch evidence when discovery cannot establish the requested scopes', async () => {
    jest.mocked(MCPOAuthHandler.discoverAuthorizationDefinition).mockResolvedValueOnce({
      authorizationServer: 'https://identity.example',
      tokenEndpoint: 'https://identity.example/token',
    });
    const listTools = jest.fn();
    await expect(dispatchConnection(listTools).observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'unavailable',
      reason: 'UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });
    expect(listTools).not.toHaveBeenCalled();
  });

  it('keeps extra granted scopes out of verified definition fingerprints', async () => {
    const observe = (granted: string) =>
      dispatchConnection(jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }), jest.fn(), {
        required: 'read write',
        granted,
      }).observeToolForDispatch('lookup');
    const first = await observe('write read');
    if (first.status !== 'verified') throw new Error('Expected verified evidence');
    await expect(observe('read extra write')).resolves.toMatchObject({
      status: 'verified',
      connection: { fingerprint: first.connection.fingerprint },
      tool: { fingerprint: first.tool.fingerprint },
    });
  });

  it('reports missing only after a complete discovery with the same credentials', async () => {
    const listTools = jest
      .fn()
      .mockResolvedValueOnce({ tools: [], nextCursor: 'second' })
      .mockResolvedValueOnce({ tools: [] })
      .mockResolvedValueOnce({ tools: [], nextCursor: 'second' })
      .mockRejectedValueOnce(new Error('Inventory unavailable'));
    const connection = dispatchConnection(listTools);
    await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'missing',
    });
    await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'unavailable',
      reason: 'UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });
  });

  it('rejects an observation when the authorization is revoked during discovery', async () => {
    const assertOAuthGeneration = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Grant revoked'));
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
      assertOAuthGeneration,
    );
    await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'unavailable',
      reason: 'CREDENTIAL_CONTEXT_CHANGED',
      resource: 'MCP_CONNECTION',
    });
  });

  it('rejects an observation when authorization changes while loading saved masks', async () => {
    const assertOAuthGeneration = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Grant revoked'));
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
      assertOAuthGeneration,
    );
    await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'unavailable',
      reason: 'CREDENTIAL_CONTEXT_CHANGED',
      resource: 'MCP_CONNECTION',
    });
    expect(projectMCPDispatchDefinitions).toHaveBeenCalled();
  });

  it('requires current OAuth destinations for verified caller evidence', async () => {
    jest.mocked(MCPOAuthHandler.discoverAuthorizationDefinition).mockResolvedValueOnce(undefined);
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
    );
    await expect(connection.observeToolForDispatch('lookup')).resolves.toEqual({
      status: 'unavailable',
      reason: 'UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });
    expect(projectMCPDispatchDefinitions).not.toHaveBeenCalled();
  });

  it('finishes dispatch observation on abort while OAuth metadata is still pending', async () => {
    let release!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const metadata = new Promise<void>((resolve) => {
      release = resolve;
    });
    const discover = jest.mocked(MCPOAuthHandler.discoverAuthorizationDefinition);
    discover.mockImplementationOnce(async () => {
      start();
      await metadata;
      return {
        authorizationServer: 'https://identity.example',
        tokenEndpoint: 'https://identity.example/token',
      };
    });
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({ tools: [makeTool('lookup')] }),
    );
    const controller = new AbortController();
    const observation = connection.observeToolForDispatch('lookup', controller.signal);
    try {
      await withTimeout(started, 1000);
      controller.abort();
      expect(discover).toHaveBeenCalledWith(expect.any(String), undefined, null, controller.signal);
      await expect(withTimeout(observation, 1000)).resolves.toEqual({
        status: 'unavailable',
        reason: 'STALE',
        resource: 'MCP_CONNECTION',
      });
      expect(projectMCPDispatchDefinitions).not.toHaveBeenCalled();
    } finally {
      release();
      await observation;
    }
  });

  it('reports affected fields when the definition cannot be verified', async () => {
    const connection = dispatchConnection(
      jest.fn().mockResolvedValue({
        tools: [
          {
            ...makeTool('lookup'),
            inputSchema: {
              type: 'object',
              properties: { value: { $ref: '/schema?selector=opaque' } },
            },
          },
        ],
      }),
    );
    await expect(connection.observeToolForDispatch('lookup')).resolves.toMatchObject({
      status: 'unverified',
      tool: {
        unverifiedSchemaFields: ['inputSchema'],
        unverifiedSchemaReasons: { inputSchema: ['redacted-reference'] },
      },
    });
  });
});
