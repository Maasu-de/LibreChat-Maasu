const previousEnvironment = { ...process.env };
process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.CREDS_IV = '0123456789abcdef0123456789abcdef';

const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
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
let onAccessLookup;
let onToolsList;
let onToolCall;
let reviewedName;
let includeLookup;
let modelToolId;
const approvalCheck = jest.fn();
const resourceId = (id, name) =>
  createHash('sha256')
    .update(JSON.stringify([id, name]))
    .digest('hex');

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
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      onToolsList?.();
      return {
        tools: [
          ...(includeLookup
            ? [{ name: reviewedName, description, inputSchema: { type: 'object' } }]
            : []),
          { name: 'search', description: 'Search records', inputSchema: { type: 'object' } },
          { name: 'unreviewed', inputSchema: { type: 'object' } },
        ],
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      calls.push({ name: request.params.name, authorization: req.headers.authorization });
      return onToolCall
        ? onToolCall(res)
        : { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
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
    if (outage && req.url === '/api/v1/internal/mcp-access') {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/v1/internal/mcp-access') {
      const groups = JSON.parse(req.headers['x-librechat-group-ids']);
      const allowed = !groupsRequired || groups.includes(group.id);
      const decision = allowed ? currentPolicy : { ...currentPolicy, connections: {} };
      const snapshot = JSON.stringify(decision);
      onAccessLookup?.();
      res.end(snapshot);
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
      ({ function: tool }) => tool.name === modelToolId,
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
              function: { name: modelToolId, arguments: '{}' },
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
  includeLookup = true;
  reviewedName = 'lookup';
  remote = serveMCP();
  remoteUrl = await listen(remote);
  MCPServersRegistry.createInstance(mongoose, [remoteUrl]);
  manager = await MCPManager.createInstance({}, approvalCheck);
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
  onAccessLookup = undefined;
  onToolsList = undefined;
  onToolCall = undefined;
  includeLookup = true;
  reviewedName = 'lookup';
  modelToolId = lookupId;
  approvalCheck.mockReset();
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
    .post(`/agents/tools/${encodeURIComponent(`mcp:${target}:${resourceId(target, name)}`)}/call`)
    .send(args);
}

it('dispatches one direct call and delivers only metadata', async () => {
  const response = await direct(caller, 'lookup', {
    query: 'synthetic-private-input',
    text: 'normal tool argument',
    conversationId: 'a'.repeat(500),
    runId: randomUUID(),
  });
  expect(response.status).toBe(200);
  expect(calls).toEqual([{ name: 'lookup', authorization: undefined }]);
  await flushGovernanceGroupAudit();
  expect(deliveries.map(({ action }) => action).sort()).toEqual([
    'mcp.execution.attempted',
    'mcp.execution.completed',
    'mcp.policy.decided',
  ]);
  expect(new Set(deliveries.map(({ execution }) => execution.call_id)).size).toBe(1);
  expect(deliveries.every(({ execution }) => !execution.conversation_id && !execution.run_id)).toBe(
    true,
  );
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
  'enforces a trusted %s resolution through direct calls and the chat graph',
  async (status) => {
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    approvalCheck.mockImplementation(async () => ({
      approval_id: randomUUID(),
      status,
      ...(status !== 'INVALID' && { stage: 'MCP_ARGUMENTS' }),
    }));
    const response = await direct(caller, 'lookup', { approval: { status: 'APPROVED' } });
    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      status: 'UNSUPPORTED',
      stage: 'MCP_ARGUMENTS',
      confirmation: { required: true, reasons: ['TOOL_CONFIRMATION'] },
    });
    await runGovernedChat();
    expect(approvalCheck).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    for (const [binding] of approvalCheck.mock.calls) {
      expect(binding).toMatchObject({
        userId: caller.id,
        connectionId,
        toolId: lookupId,
        policy: originalPolicy.policy,
      });
      const events = deliveries.filter(({ execution }) => execution.call_id === binding.callId);
      expect(events).toHaveLength(2);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: 'mcp.policy.decided',
            execution: expect.objectContaining({
              decision: 'CONFIRMATION_REQUIRED',
              approval_status: status,
            }),
          }),
          expect.objectContaining({ action: 'mcp.execution.completed', outcome: 'NOT_EXECUTED' }),
        ]),
      );
    }
  },
);

it('fails closed on abort, missing decisions and governance outage', async () => {
  await expect(
    executeGovernedMCP({ user: caller }, connectionId, lookupId, {}, AbortSignal.abort()),
  ).rejects.toBeInstanceOf(GovernedMCPDenial);
  groupsRequired = true;
  expect((await direct(other)).status).toBe(403);
  currentPolicy = { policy: null, connections: {} };
  expect((await direct()).status).toBe(403);
  currentPolicy = structuredClone(originalPolicy);
  outage = true;
  expect((await direct()).status).toBe(503);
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
      executeGovernedMCP({ user: caller }, connectionId, lookupId, {}),
    ).rejects.toBeInstanceOf(GovernedMCPDenial);
    expect(calls).toHaveLength(0);
  },
);

async function runGovernedChat(serverName = 'records') {
  const req = {
    user: caller,
    governanceGroupIds: [group.id],
    body: {
      endpoint: GOVERNANCE_ENDPOINT,
      conversationId: randomUUID(),
      text: 'Look up a record',
      ephemeralAgent: { mcp: [serverName] },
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
  return req;
}

it('uses the real governed chat initializer and agent graph to dispatch a streamed tool call', async () => {
  const chat = await runGovernedChat();
  expect(calls).toEqual([{ name: 'lookup', authorization: undefined }]);
  expect(modelRequests[0].tools.map(({ function: tool }) => tool.name).sort()).toEqual(
    [lookupId, resourceId(connectionId, 'search')].sort(),
  );
  expect(modelRequests[0].mcp_access).toMatchObject({
    policy: originalPolicy.policy,
    tools: { [lookupId]: { connection_id: connectionId } },
  });
  expect(lastModelRequest.messages.some(({ role }) => role === 'tool')).toBe(true);
  await flushGovernanceGroupAudit();
  expect(deliveries).toHaveLength(3);
  for (const { execution } of deliveries) {
    expect(execution).toMatchObject({
      conversation_id: chat.body.conversationId,
      run_id: chat.governanceMCPRunId,
    });
  }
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

async function reviewAsCaller(serverName, serverConfig, toolName = 'lookup') {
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
    const observed = await connection.observeToolForDispatch(toolName);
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
  const policy = currentPolicy;
  currentPolicy = { policy: policy.policy, connections: {} };
  outage = true;
  await otherBrowser.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).expect(200);
  const attempt = await otherBrowser
    .get(`/mcp/oauth/status/${encodeURIComponent(started.body.oauthAttempt.flowId)}`)
    .expect(200);
  expect(attempt.body).toMatchObject({ failed: true, attemptId: started.body.oauthAttempt.id });
  outage = false;
  currentPolicy = policy;
  await store(other, 'synthetic-other-token', 'records:write');
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(403);
  await withRuntimeRoutes(other)
    .get('/mcp/tools?view=runtime')
    .expect(200)
    .expect(({ body }) => {
      expect(body.servers[serverName]).toMatchObject({ authenticated: false, tools: [] });
    });
  await store(other, 'synthetic-other-token', 'records:read');
  await models.Token.updateMany(
    { userId: other.id, type: 'mcp_oauth' },
    { $set: { expiresAt: new Date(0) } },
  );
  await otherBrowser
    .get('/mcp/servers?view=runtime')
    .expect(200)
    .expect(({ body }) => {
      expect(body[serverName]).toBeDefined();
    });
  await otherBrowser
    .get('/mcp/connection/status?view=runtime')
    .expect(200)
    .expect(({ body }) => {
      expect(body.connectionStatus[serverName]).toMatchObject({
        connectionState: 'disconnected',
        requiresOAuth: true,
      });
    });
  await otherBrowser
    .post(`/mcp/${serverName}/reinitialize?view=runtime`)
    .expect(200)
    .expect(({ body }) => {
      expect(body.oauthAttempt).toBeDefined();
    });
  await otherBrowser.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).expect(200);
  await store(other, 'synthetic-other-token', 'records:read');
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(200);
  outage = true;
  await otherBrowser
    .post(`/mcp/${serverName}/oauth/revoke?view=runtime`)
    .expect(200)
    .expect(({ body }) => {
      expect(body.local_disconnection).toMatchObject({ outcome: 'success' });
    });
  outage = false;
  expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(403);
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(200);
  expect(calls.map(({ authorization }) => authorization)).toEqual([
    'Bearer synthetic-caller-token',
    'Bearer synthetic-other-token',
    'Bearer synthetic-caller-token',
  ]);
  await models.MCPServer.updateOne(
    { _id: config.dbId },
    { $set: { 'config.oauth.authorization_url': `${remoteUrl}/unreviewed-destination` } },
  );
  for (const scopedBrowser of [browser, otherBrowser]) {
    await scopedBrowser
      .get('/mcp/servers?view=runtime')
      .expect(200)
      .expect(({ body }) => {
        expect(body[serverName]).toBeUndefined();
      });
    await scopedBrowser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(403);
  }
}, 50000);

it.each(['credential', 'slash'])(
  'uses opaque identities for %s provider names in listings, chat and direct calls',
  async (variant) => {
    const secret = 'syntheticsecret';
    const serverName = `opaque_${variant}`;
    reviewedName = variant === 'credential' ? `lookup-${secret}` : 'records/lookup';
    const config = await managedConfig(serverName, {
      apiKey: { source: 'admin', authorization_type: 'bearer', key: await encryptV2(secret) },
    });
    modelToolId = await reviewAsCaller(serverName, config, reviewedName);
    const listing = await withRuntimeRoutes(caller).get('/mcp/tools?view=runtime').expect(200);
    expect(listing.body.servers[serverName].tools[0].pluginKey).toBe(
      `mcp:${config.dbId}:${modelToolId}`,
    );
    expect(JSON.stringify(listing.body)).not.toContain(secret);
    expect((await direct(caller, reviewedName, {}, config.dbId)).status).toBe(200);
    await runGovernedChat(serverName);
    expect(modelRequests[0].tools[0].function.name).toBe(modelToolId);
    expect(JSON.stringify(modelRequests)).not.toContain(reviewedName);
    expect(calls.map(({ name }) => name)).toEqual([reviewedName, reviewedName]);
  },
);

it.each([
  [
    'instructions',
    () => {
      instructions = 'New instructions';
    },
    'FINGERPRINT_MISMATCH',
    'MCP_CONNECTION',
  ],
  [
    'definition',
    () => {
      description = 'New description';
    },
    'FINGERPRINT_MISMATCH',
    'MCP_TOOL',
  ],
  [
    'withdrawal',
    () => {
      includeLookup = false;
    },
    'MISSING',
    'MCP_TOOL',
  ],
  [
    'policy',
    () => {
      currentPolicy.connections = {};
    },
    'NOT_IN_POLICY',
    'MCP_CONNECTION',
  ],
  [
    'outage',
    () => {
      outage = true;
    },
    'DECISION_UNAVAILABLE',
    'MCP_CONNECTION',
  ],
])(
  'records the final denial for late %s through direct and chat dispatch',
  async (variant, change, reason, resource) => {
    const arm = () => {
      let lookups = 0;
      onAccessLookup = () => {
        const trigger = variant === 'policy' || variant === 'outage' ? 1 : 2;
        if (++lookups === trigger) change();
      };
    };
    arm();
    expect((await direct()).status).toBe(variant === 'outage' ? 503 : 403);
    currentPolicy = structuredClone(originalPolicy);
    outage = false;
    includeLookup = true;
    instructions = 'Use safe records';
    description = 'Look up a record';
    onAccessLookup = undefined;
    onModelRequest = arm;
    await runGovernedChat();
    expect(calls).toHaveLength(0);
    outage = false;
    await flushGovernanceGroupAudit();
    expect(deliveries.map(({ action }) => action).sort()).toEqual([
      'mcp.execution.completed',
      'mcp.execution.completed',
      'mcp.policy.decided',
      'mcp.policy.decided',
    ]);
    expect(
      deliveries.every(
        ({ execution }) =>
          execution.decision === 'DENIED' &&
          execution.denial?.reason === reason &&
          execution.denial?.resource === resource,
      ),
    ).toBe(true);
  },
);

it('keeps a tenant mismatch out of the configured audit stream', async () => {
  const foreign = { ...caller.toObject(), id: caller.id, tenantId: randomUUID() };
  expect((await direct(foreign)).status).toBe(503);
  await flushGovernanceGroupAudit();
  expect(deliveries).toEqual([]);
  expect(calls).toEqual([]);
});

it.each(['direct', 'chat'])(
  'reports a lost response after %s dispatch exactly once',
  async (path) => {
    onToolCall = (res) => {
      res.destroy();
    };
    if (path === 'direct') {
      const response = await direct();
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({ status: 'OUTCOME_UNKNOWN' });
    } else {
      await runGovernedChat();
      expect(lastModelRequest.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'tool',
            content: expect.stringContaining('OUTCOME_UNKNOWN'),
          }),
        ]),
      );
    }
    expect(calls).toHaveLength(1);
    await flushGovernanceGroupAudit();
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
      expect.objectContaining({ outcome: 'UNKNOWN' }),
    ]);
  },
);

it.each([false, true])(
  'recovers a terminal enqueue failure without repeating dispatch (failed call: %s)',
  async (failed) => {
    const bulkWrite = mongoose.mongo.Collection.prototype.bulkWrite;
    let rejected = false;
    const spy = jest
      .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
      .mockImplementation(function (operations, options) {
        if (
          !rejected &&
          this.collectionName === 'governance_group_audit_outbox' &&
          operations.some(
            ({ updateOne }) =>
              updateOne?.update?.$setOnInsert?.payload?.action === 'mcp.execution.completed',
          )
        ) {
          rejected = true;
          return Promise.reject(new Error('Synthetic transient write error'));
        }
        return bulkWrite.call(this, operations, options);
      });
    if (failed)
      onToolCall = (res) => {
        res.destroy();
      };
    try {
      expect((await direct()).status).toBe(failed ? 502 : 200);
      expect(rejected).toBe(true);
    } finally {
      spy.mockRestore();
    }
    await flushGovernanceGroupAudit();
    expect(calls).toHaveLength(1);
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
      expect.objectContaining({ outcome: failed ? 'UNKNOWN' : 'SUCCESS' }),
    ]);
  },
);

it.each(['direct', 'chat'])(
  'records one failure when a %s result cannot be formatted',
  async (path) => {
    process.env.MCP_IMAGE_DATA_MAX_BYTES = '1';
    onToolCall = () => ({ content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] });
    try {
      if (path === 'direct') {
        const response = await direct();
        expect(response.status).toBe(502);
        expect(response.body).toMatchObject({ status: 'FAILED' });
      } else {
        await runGovernedChat();
        expect(lastModelRequest.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'tool',
              content: expect.stringContaining('"status":"FAILED"'),
            }),
          ]),
        );
      }
      expect(calls).toHaveLength(1);
      await flushGovernanceGroupAudit();
      expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
        expect.objectContaining({ outcome: 'FAILURE' }),
      ]);
    } finally {
      delete process.env.MCP_IMAGE_DATA_MAX_BYTES;
    }
  },
);

it('reports cancellation after provider receipt as an unknown outcome', async () => {
  const controller = new AbortController();
  onToolCall = () => {
    controller.abort();
    return { content: [{ type: 'text', text: 'response after cancellation' }] };
  };
  await expect(
    executeGovernedMCP({ user: caller }, connectionId, lookupId, {}, controller.signal),
  ).rejects.toMatchObject({ status: 'OUTCOME_UNKNOWN' });
  expect(calls).toHaveLength(1);
  await flushGovernanceGroupAudit();
  expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
    expect.objectContaining({ outcome: 'UNKNOWN' }),
  ]);
});

it.each(['direct', 'chat'])(
  'checks policy again after the final provider observation in %s',
  async (path) => {
    const arm = () => {
      let lookups = 0;
      onAccessLookup = () => {
        if (++lookups !== 2) return;
        onToolsList = () => {
          currentPolicy.connections = {};
          onToolsList = undefined;
        };
      };
    };
    if (path === 'direct') {
      arm();
      expect((await direct()).status).toBe(403);
    } else {
      onModelRequest = arm;
      await runGovernedChat();
    }
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    expect(deliveries.find(({ action }) => action === 'mcp.policy.decided')).toMatchObject({
      execution: {
        decision: 'DENIED',
        denial: { reason: 'NOT_IN_POLICY', resource: 'MCP_CONNECTION' },
      },
    });
  },
);
