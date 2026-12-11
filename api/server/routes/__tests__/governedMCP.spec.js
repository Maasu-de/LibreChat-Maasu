const previousEnvironment = { ...process.env };
process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.CREDS_IV = '0123456789abcdef0123456789abcdef';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Tokenizer: AiTokenizer } = require('ai-tokenizer');
const encoding = require('ai-tokenizer/encoding/o200k_base');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const { createModels, createMethods, encryptV2 } = require('@librechat/data-schemas');
const { Constants, GOVERNANCE_ENDPOINT } = require('librechat-data-provider');
const {
  MCPManager,
  MCPServersRegistry,
  enforceGovernancePilot,
  flushGovernanceGroupAudit,
  GovernedMCPDenial,
  Tokenizer,
  getGovernanceMCPOAuthBinding,
  getGovernanceMCPOAuthGeneration,
  storeGovernanceMCPOAuth,
} = require('@librechat/api');

jest.unmock('~/config');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => (req.user ? next() : res.sendStatus(401)),
  toolCallLimiter: (_req, _res, next) => next(),
  canAccessMCPServerResource: () => (_req, _res, next) => next(),
}));

const { callTool } = require('~/server/controllers/tools');
const mcpRouter = require('~/server/routes/mcp');
const { getFlowStateManager } = require('~/config');
const { getLogStores } = require('~/cache');
const { CacheKeys } = require('librechat-data-provider');
const { initializeClient } = require('~/server/services/Endpoints/agents/initialize');
const { executeGovernedMCP } = require('~/server/services/MCP');

const models = createModels(mongoose);
let replica;
let caller;
let other;
let manager;
let remote;
let gateway;
let remoteUrl;
let gatewayUrl;
let connectionId;
let lookupId;
let currentPolicy;
let originalPolicy;
let description;
let instructions;
let calls;
let outage;
let groupsRequired;
let lastModelRequest;
let modelRequests;
let onModelRequest;
let deliveries;
let group;

const read = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
};

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

function serveMCP() {
  return http.createServer(async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = new Server(
      { name: 'records', version: '1' },
      { capabilities: { tools: {} }, instructions },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'lookup', description, inputSchema: { type: 'object' } },
        { name: 'search', description: 'Search records', inputSchema: { type: 'object' } },
        { name: 'unreviewed', inputSchema: { type: 'object' } },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      calls.push({ name: request.params.name, authorization: req.headers.authorization });
      return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
    });
    res.on('close', () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
}

function serveGovernanceFixture() {
  return http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer synthetic-test-service') {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/api/v1/internal/mcp-audit') {
      deliveries.push(await read(req));
      res.writeHead(204).end();
      return;
    }
    if (outage) {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/internal/mcp-access') {
      const groups = JSON.parse(req.headers['x-librechat-group-ids']);
      const allowed = !groupsRequired || groups.includes(group.id);
      res.end(JSON.stringify(allowed ? currentPolicy : { ...currentPolicy, connections: {} }));
      return;
    }
    if (req.url === '/v1/models') {
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'test-model', object: 'model', governance_tier: { id: 'S1' } }],
        }),
      );
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    lastModelRequest = await read(req);
    modelRequests.push(lastModelRequest);
    const proposed = lastModelRequest.tools?.some(
      ({ function: tool }) => tool.name === 'lookup_mcp_records',
    );
    const continuing = lastModelRequest.messages.some(({ role }) => role === 'tool');
    const toolCall = proposed && !continuing;
    if (toolCall) onModelRequest?.();
    const delta = toolCall
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              type: 'function',
              id: 'call_lookup',
              function: { name: 'lookup_mcp_records', arguments: '{}' },
            },
          ],
        }
      : { role: 'assistant', content: 'Finished' };
    const chunk = {
      id: 'test-chat',
      object: 'chat.completion.chunk',
      created: 1800000000,
      model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
    };
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
}

beforeAll(async () => {
  Object.assign(process.env, {
    GOVERNANCE_PILOT_ENABLED: 'true',
    GOVERNANCE_DLP_ENABLED: 'true',
    GOVERNANCE_MCP_COMPARISON_KEY: '3'.repeat(64),
    TEST_GOVERNANCE_MCP_EXECUTION: 'true',
    LIBRECHAT_SERVICE_CREDENTIAL: 'synthetic-test-service',
  });
  replica = await MongoMemoryReplSet.create({
    binary: { version: '8.2.1' },
    replSet: { count: 1 },
  });
  await mongoose.connect(replica.getUri());
  await Promise.all(Object.values(models).map((model) => model.init()));
  [caller, other] = await models.User.create(
    ['caller', 'other'].map((name) => ({
      email: `${name}@example.test`,
      provider: 'openid',
      role: 'USER',
      openidIssuer: 'https://identity.example.test',
      openidId: name,
    })),
  );
  group = await models.Group.create({ name: 'Finance', source: 'local', memberIds: [caller.id] });
  instructions = 'Use safe records';
  description = 'Look up a record';
  remote = serveMCP();
  remoteUrl = await listen(remote);
  MCPServersRegistry.createInstance(mongoose, [remoteUrl]);
  manager = await MCPManager.createInstance({});
  const config = await managedConfig('records', {});
  connectionId = config.dbId;
  const live = await manager.getUserConnection({
    user: caller,
    serverName: 'records',
    serverConfig: config,
  });
  const lookup = await live.observeToolForDispatch('lookup');
  const search = await live.observeToolForDispatch('search');
  if (lookup.status !== 'verified' || search.status !== 'verified') {
    throw new Error('The fixture must have verified tool fingerprints');
  }
  lookupId = lookup.tool.id;
  originalPolicy = {
    policy: { id: randomUUID(), version: 1 },
    connections: {
      [connectionId]: {
        reviewed_fingerprint: `sha256:${lookup.connection.fingerprint}`,
        tools: Object.fromEntries(
          [lookup, search].map(({ tool }) => [
            tool.id,
            { reviewed_fingerprint: `sha256:${tool.fingerprint}`, require_confirmation: false },
          ]),
        ),
      },
    },
  };
  gateway = serveGovernanceFixture();
  gatewayUrl = await listen(gateway);
  process.env.GOVERNANCE_API_BASE_URL = `${gatewayUrl}/v1`;
}, 60000);

beforeEach(async () => {
  await mongoose.connection.db.collection('governance_group_audit_outbox').deleteMany({});
  // Backend CI sets NODE_ENV=CI. The execution gate only accepts the test environment.
  process.env.NODE_ENV = 'test';
  process.env.TEST_GOVERNANCE_MCP_EXECUTION = 'true';
  currentPolicy = structuredClone(originalPolicy);
  description = 'Look up a record';
  instructions = 'Use safe records';
  calls = [];
  deliveries = [];
  outage = false;
  groupsRequired = false;
  lastModelRequest = undefined;
  modelRequests = [];
  onModelRequest = undefined;
});

afterAll(async () => {
  if (manager && caller) await manager.disconnectUserConnections(caller.id);
  if (manager && other) await manager.disconnectUserConnections(other.id);
  await close(remote);
  await close(gateway);
  await mongoose.disconnect();
  await replica?.stop();
  process.env = previousEnvironment;
});

function direct(user = caller, name = 'lookup', args = {}, target = connectionId) {
  const app = express();
  app.use(
    express.json(),
    (req, _res, next) => {
      req.user = user;
      next();
    },
    enforceGovernancePilot,
  );
  app.post('/agents/tools/:toolId/call', callTool);
  return request(app)
    .post(`/agents/tools/${encodeURIComponent(`mcp:${target}:${name}`)}/call`)
    .send(args);
}

it('dispatches one direct call and delivers only metadata', async () => {
  const response = await direct(caller, 'lookup', { query: 'synthetic-private-input' });
  expect(response.status).toBe(200);
  expect(calls).toEqual([{ name: 'lookup', authorization: undefined }]);
  await flushGovernanceGroupAudit();
  expect(deliveries.map(({ action }) => action).sort()).toEqual([
    'mcp.execution.attempted',
    'mcp.execution.completed',
    'mcp.policy.decided',
  ]);
  expect(new Set(deliveries.map(({ execution }) => execution.call_id)).size).toBe(1);
  expect(JSON.stringify(deliveries)).not.toMatch(/synthetic-private-input|synthetic-tool-result/);
  expect(deliveries.find(({ outcome }) => outcome === 'SUCCESS')).toMatchObject({
    actor: { user_id: 'caller' },
    resource: { id: connectionId },
    execution: {
      tool_id: lookupId,
      policy: originalPolicy.policy,
      decision: 'ALLOWED',
    },
  });
});

it('denies only the changed tool and every tool on a connection mismatch', async () => {
  description = 'A modified definition';
  expect((await direct()).status).toBe(403);
  expect((await direct(caller, 'unreviewed')).status).toBe(403);
  expect((await direct(caller, 'search')).status).toBe(200);
  instructions = 'Changed connection instructions';
  expect((await direct(caller, 'search')).status).toBe(403);
  expect(calls.map(({ name }) => name)).toEqual(['search']);
});

it('uses only activated fingerprints across review, draft save, later changes and rollback', async () => {
  const active = structuredClone(currentPolicy);
  const { records: config } = await MCPServersRegistry.getInstance().getGovernedRuntimeConfigs([
    connectionId,
  ]);
  description = 'Reviewed revision';
  await reviewAsCaller('records', config);
  const draft = { ...currentPolicy, policy: { id: randomUUID(), version: 2 } };
  currentPolicy = active;
  expect((await direct()).status).toBe(403);
  description = 'Changed again before activation';
  currentPolicy = draft;
  expect((await direct()).status).toBe(403);
  description = 'Reviewed revision';
  expect((await direct()).status).toBe(200);
  currentPolicy = active;
  expect((await direct()).status).toBe(403);
  expect(calls).toHaveLength(1);
});

it.each(['REJECTED', 'EXPIRED', 'CANCELLED', 'INVALID'])(
  'rejects a client-supplied %s approval at the direct execution boundary',
  async (status) => {
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    const resolution = {
      approval_id: randomUUID(),
      status,
      ...(status !== 'INVALID' && { stage: 'MCP_ARGUMENTS' }),
    };
    const response = await direct(caller, 'lookup', { approval: resolution, approved: true });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      status: 'UNSUPPORTED',
      stage: 'MCP_ARGUMENTS',
      confirmation: { required: true, reasons: ['TOOL_CONFIRMATION'] },
    });
    expect(calls).toHaveLength(0);
  },
);

it('fails closed on abort, missing decisions and governance outage', async () => {
  await expect(
    executeGovernedMCP({ user: caller }, connectionId, 'lookup', {}, AbortSignal.abort()),
  ).rejects.toBeInstanceOf(GovernedMCPDenial);
  groupsRequired = true;
  expect((await direct(other)).status).toBe(403);
  currentPolicy = { policy: null, connections: {} };
  expect((await direct()).status).toBe(403);
  currentPolicy = structuredClone(originalPolicy);
  outage = true;
  expect((await direct()).status).toBe(403);
  expect(calls).toHaveLength(0);
});

it.each(['test', 'CI', 'production'])(
  'requires both the test environment and explicit opt-in for execution (NODE_ENV=%s)',
  async (nodeEnv) => {
    process.env.NODE_ENV = nodeEnv;
    if (nodeEnv === 'test') {
      delete process.env.TEST_GOVERNANCE_MCP_EXECUTION;
    }
    expect((await direct()).status).toBe(403);
    await expect(
      executeGovernedMCP({ user: caller }, connectionId, 'lookup', {}),
    ).rejects.toBeInstanceOf(GovernedMCPDenial);
    expect(calls).toHaveLength(0);
  },
);

async function runGovernedChat() {
  const req = {
    user: caller,
    governanceGroupIds: [group.id],
    body: {
      endpoint: GOVERNANCE_ENDPOINT,
      conversationId: randomUUID(),
      text: 'Look up a record',
      ephemeralAgent: { mcp: ['records'] },
    },
    config: {
      endpoints: {
        custom: [
          {
            name: GOVERNANCE_ENDPOINT,
            baseURL: process.env.GOVERNANCE_API_BASE_URL,
            apiKey: process.env.LIBRECHAT_SERVICE_CREDENTIAL,
            models: { default: ['test-model'], fetch: true },
          },
        ],
        agents: { capabilities: [], allowedProviders: [GOVERNANCE_ENDPOINT] },
      },
      interfaceConfig: {},
      summarization: { enabled: false },
    },
  };
  const res = { write: jest.fn(), end: jest.fn(), on: jest.fn() };
  const abortController = new AbortController();
  const { client } = await initializeClient({
    req,
    res,
    signal: abortController.signal,
    endpointOption: {
      endpoint: GOVERNANCE_ENDPOINT,
      model_parameters: { model: 'test-model' },
      agent: Promise.resolve({
        id: Constants.EPHEMERAL_AGENT_ID,
        provider: GOVERNANCE_ENDPOINT,
        model: 'test-model',
        tools: [],
        model_parameters: { model: 'test-model' },
      }),
    },
  });
  client.conversationId = req.body.conversationId;
  client.responseMessageId = randomUUID();
  const tokenizer = new AiTokenizer(encoding);
  const count = jest
    .spyOn(Tokenizer, 'getTokenCount')
    .mockImplementation((text) => tokenizer.count(text));
  try {
    await client.chatCompletion({
      payload: [{ role: 'user', content: req.body.text }],
      abortController,
    });
  } finally {
    count.mockRestore();
  }
}

it('uses the real governed chat initializer and agent graph to dispatch a streamed tool call', async () => {
  await runGovernedChat();
  expect(calls).toEqual([{ name: 'lookup', authorization: undefined }]);
  expect(modelRequests[0].tools.map(({ function: tool }) => tool.name).sort()).toEqual([
    'lookup_mcp_records',
    'search_mcp_records',
  ]);
  expect(lastModelRequest.messages.some(({ role }) => role === 'tool')).toBe(true);
});

it.each(['policy', 'fingerprint', 'confirmation'])(
  'uses the real agent graph to reject a %s change or restriction before execution',
  async (reason) => {
    if (reason === 'confirmation') {
      currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    } else if (reason === 'policy') {
      onModelRequest = () => {
        currentPolicy.connections = {};
      };
    } else {
      onModelRequest = () => {
        description = 'Updated during model completion';
      };
    }
    await runGovernedChat();
    expect(modelRequests[0].tools).toHaveLength(2);
    expect(calls).toHaveLength(0);
  },
);

function withRuntimeRoutes(user) {
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.user = user;
    req.sessionID = `test-session-${user.id}`;
    req.session = {};
    next();
  });
  app.use(enforceGovernancePilot);
  app.use('/mcp', mcpRouter);
  return request(app);
}

async function managedConfig(serverName, settings) {
  const record = await models.MCPServer.create({
    serverName,
    author: caller._id,
    managedByGovernance: true,
    config: { type: 'streamable-http', url: remoteUrl, ...settings },
  });
  const configs = await MCPServersRegistry.getInstance().getGovernedRuntimeConfigs([record.id]);
  return configs[serverName];
}

async function reviewAsCaller(serverName, serverConfig) {
  const connection = await manager.getUserConnection({
    user: caller,
    serverName,
    serverConfig,
    ephemeralConnection: true,
    allowInteractiveOAuth: false,
    flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
    tokenMethods: createMethods(mongoose),
  });
  try {
    const observed = await connection.observeToolForDispatch('lookup');
    expect(observed.status).toBe('verified');
    currentPolicy.connections[serverConfig.dbId] = {
      reviewed_fingerprint: `sha256:${observed.connection.fingerprint}`,
      tools: {
        [observed.tool.id]: {
          reviewed_fingerprint: `sha256:${observed.tool.fingerprint}`,
          require_confirmation: false,
        },
      },
    };
    return observed.tool.id;
  } finally {
    await connection.dispose();
  }
}

it('uses configured service credentials for observation and dispatch and fails if the key is unavailable', async () => {
  const key = 'synthetic-service-key';
  const config = await managedConfig('service_records', {
    apiKey: { source: 'admin', authorization_type: 'bearer', key: await encryptV2(key) },
  });
  await reviewAsCaller('service_records', config);
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(200);
  expect(calls).toEqual([{ name: 'lookup', authorization: `Bearer ${key}` }]);
  await models.MCPServer.updateOne({ _id: config.dbId }, { $unset: { 'config.apiKey.key': 1 } });
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(403);
  expect(calls).toHaveLength(1);
});

it('gates OAuth by policy and uses the executing user’s scoped grant', async () => {
  const serverName = 'oauth_records';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'test-client',
      redirect_uri: `${gatewayUrl}/api/mcp/oauth_records/oauth/callback`,
      scope: 'records:read',
    },
  });
  const browser = withRuntimeRoutes(caller);
  await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(403);
  const binding = getGovernanceMCPOAuthBinding(config);
  const store = async (user, accessToken, scope) =>
    storeGovernanceMCPOAuth(
      { user },
      config.dbId,
      {
        userId: user.id,
        serverName,
        binding,
        ...createMethods(mongoose),
        tokens: { access_token: accessToken, token_type: 'Bearer', scope, expires_in: 3600 },
      },
      await getGovernanceMCPOAuthGeneration(user.id, config.dbId),
    );

  await store(caller, 'synthetic-caller-token', 'records:read');
  await reviewAsCaller(serverName, config);
  const listings = await browser.get('/mcp/tools?view=runtime').expect(200);
  expect(listings.body.servers[serverName].tools.map(({ name }) => name)).toEqual(['lookup']);
  expect(JSON.stringify(listings.body)).not.toContain('synthetic-caller-token');
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(200);
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(403);
  const otherBrowser = withRuntimeRoutes(other);
  const started = await otherBrowser
    .post(`/mcp/${serverName}/reinitialize?view=runtime`)
    .expect(200);
  expect(started.body).toMatchObject({ success: true, oauthRequired: true });
  expect(new URL(started.body.oauthUrl).pathname).toBe('/authorize');
  expect(started.body.oauthAttempt.flowId).toContain(other.id);
  await otherBrowser.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).expect(200);
  await store(other, 'synthetic-other-token', 'records:write');
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(403);
  await store(other, 'synthetic-other-token', 'records:read');
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(200);
  expect(calls.map(({ authorization }) => authorization)).toEqual([
    'Bearer synthetic-caller-token',
    'Bearer synthetic-other-token',
  ]);
});
