const previousEnvironment = { ...process.env };
process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.CREDS_IV = '0123456789abcdef0123456789abcdef';

const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const cookieParser = require('cookie-parser');
const passport = require('passport');
const Redis = require('ioredis');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const { Tokenizer: AiTokenizer } = require('ai-tokenizer');
const encoding = require('ai-tokenizer/encoding/o200k_base');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js');
const {
  StreamableHTTPServerTransport,
} = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const {
  McpError,
  ErrorCode,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  UrlElicitationRequiredError,
} = require('@modelcontextprotocol/sdk/types.js');
const { createModels, createMethods, encryptV2 } = require('@librechat/data-schemas');
const {
  Constants,
  GOVERNANCE_ENDPOINT,
  AccessRoleIds,
  PrincipalType,
  ResourceType,
} = require('librechat-data-provider');
const {
  OAuthReconnectionManager,
  MCPConnection,
  MCPOAuthHandler,
  MCPManager,
  MCPServersRegistry,
  PENDING_STALE_MS,
  bindGovernanceMCPOAuthBrowser,
  enforceGovernancePilot,
  createGovernanceHistoryGuard,
  createRequestDlpFetch,
  flushGovernanceGroupAudit,
  GovernedMCPDenial,
  listAgentMCPTools,
  canAssignAgentMCPTools,
  Tokenizer,
  getGovernanceMCPOAuthBinding,
  getGovernanceMCPOAuthGeneration,
  GenerationJobManager,
  GenerationJobManagerClass,
  RedisJobStore,
  cacheConfig,
  auditSkippedMCPCall,
  createStreamServices,
  createMCPPartialWriter,
  recoverSavedMCPHistory,
  storeGovernanceMCPOAuth,
} = require('@librechat/api');

jest.unmock('~/config');

jest.mock('~/server/middleware', () => ({
  requireJwtAuth: (req, res, next) => {
    if (req.originalUrl.startsWith('/api/agents/')) {
      return jest.requireActual('~/server/middleware/requireJwtAuth')(req, res, next);
    }
    return req.user ? next() : res.sendStatus(401);
  },
  uaParser: jest.requireActual('~/server/middleware/uaParser'),
  checkBan: jest.requireActual('~/server/middleware/checkBan'),
  toolCallLimiter: (req, res, next) =>
    req.originalUrl.startsWith('/api/agents/')
      ? jest.requireActual('~/server/middleware/limiters/toolCallLimiter')(req, res, next)
      : next(),
  canAccessAgentResource: jest.requireActual(
    '~/server/middleware/accessResources/canAccessAgentResource',
  ).canAccessAgentResource,
  canAccessMCPServerResource: () => (_req, _res, next) => next(),
  createImportLimiters: () => ({
    importIpLimiter: (_req, _res, next) => next(),
    importUserLimiter: (_req, _res, next) => next(),
  }),
  createForkLimiters: () => ({
    forkIpLimiter: (_req, _res, next) => next(),
    forkUserLimiter: (_req, _res, next) => next(),
  }),
  configMiddleware: (_req, _res, next) => next(),
  validateConvoAccess: (_req, _res, next) => next(),
  validateMessageReq: jest.requireActual('~/server/middleware/validateMessageReq'),
}));
jest.mock(
  '~/server/middleware/requireJwtAuth',
  () => (req, res, next) => (req.user ? next() : res.sendStatus(401)),
);

const {
  createAgent,
  updateAgent,
  revertAgentVersion,
  getAgentMCPTools,
} = require('~/server/controllers/agents/v1');

const mockDisposedTurns = new Map();
jest.mock('~/server/cleanup', () => {
  const cleanup = jest.requireActual('~/server/cleanup');
  return {
    ...cleanup,
    disposeClient(client) {
      const id = client?.conversationId;
      cleanup.disposeClient(client);
      if (id) mockDisposedTurns.set(id, (mockDisposedTurns.get(id) ?? 0) + 1);
    },
  };
});

async function waitForTurnDisposal(conversationId, count = 1) {
  for (let i = 0; i < 250; i++) {
    if (mockDisposedTurns.get(conversationId) === count) {
      mockDisposedTurns.delete(conversationId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Generation client did not finish');
}

jest.mock('~/server/routes/agents/chat', () => require('express').Router());
jest.mock('~/server/routes/agents/openai', () => require('express').Router());
jest.mock('~/server/routes/agents/responses', () => require('express').Router());

const agentRouter = require('~/server/routes/agents');
const toolRouter = require('~/server/routes/agents/tools');
const jwtStrategy = require('../../../strategies/jwtStrategy');
const mcpRouter = require('~/server/routes/mcp');
const convoRouter = require('~/server/routes/convos');
const messagesRouter = require('~/server/routes/messages');
const toolCallLimiter = require('~/server/middleware/limiters/toolCallLimiter');
const AgentController = require('~/server/controllers/agents/request');
const { getFlowStateManager } = require('~/config');
const { getLogStores } = require('~/cache');
const { CacheKeys } = require('librechat-data-provider');
const { initializeClient } = require('~/server/services/Endpoints/agents/initialize');
const {
  executeGovernedMCP,
  createGovernedMCPTool,
  governedMCPRuntime,
} = require('~/server/services/MCP');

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
let protectionPlan;
let fixtureTierChanged;
let protectionOutage;
let groupsRequired;
let groupDenial;
let lastModelRequest;
let modelRequests;
let promptReview;
let budgetRefusal;
let modelGroupHeaders;
let maxModelToolCalls;
let onModelRequest;
let onModelStream;
let beforeModelChunk;
let deliveries;
let group;
let onAccessLookup;
let onToolsList;
let onToolPreflight;
let onToolCall;
let reviewedName;
let includeLookup;
let modelToolId;
let firstToolCallId;
let advertisedTokenPath;
let advertisedRegistrationEndpoint;
let registrations;
let exchangedCodes;
let onTokenExchange;
let rejectedBearer;
let onBearerRefused;
let refusedRequest;
let providerUnavailable;
let pendingApprovals;
let approvalDecisions;
let approvalSeconds;
let toolArguments;
let toolCallsPerTurn;
let modelToolPlan;
let streamToolFragments;
let lookupInputSchema = { type: 'object' };
let dispatchedArguments;
let countTokens;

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
  const sseSessions = new Map();
  return http.createServer(async (req, res) => {
    if (advertisedTokenPath && req.url === '/.well-known/oauth-protected-resource') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ resource: remoteUrl, authorization_servers: [remoteUrl] }));
      return;
    }
    if (advertisedTokenPath && req.url === '/.well-known/oauth-authorization-server') {
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          issuer: new URL(remoteUrl).href,
          authorization_endpoint: `${remoteUrl}/authorize`,
          token_endpoint: remoteUrl + advertisedTokenPath,
          registration_endpoint: advertisedRegistrationEndpoint,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['records:read'],
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/register') {
      registrations++;
      const client = await read(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ...client, client_id: 'dynamically-registered-client' }));
      return;
    }
    if (req.url === '/token' || req.url === '/new-token') {
      exchangedCodes++;
      if (onTokenExchange) {
        await onTokenExchange(res);
        return;
      }
      res.writeHead(400).end();
      return;
    }
    if (providerUnavailable) {
      res.writeHead(503).end();
      return;
    }
    if (rejectedBearer && req.headers.authorization === `Bearer ${rejectedBearer}`) {
      await onBearerRefused?.();
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    const message = refusedRequest && req.method === 'POST' ? await read(req) : undefined;
    if (message?.method === refusedRequest?.method && refusedRequest) {
      res.writeHead(refusedRequest.status, refusedRequest.headers);
      const body = refusedRequest.body?.(message);
      if (refusedRequest.keepOpen) res.write(body);
      else res.end(body);
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/sse/messages') {
      const session = sseSessions.get(url.searchParams.get('sessionId'));
      if (!session) return res.writeHead(404).end();
      await session.handlePostMessage(req, res, message);
      return;
    }
    const sse = req.method === 'GET' && url.pathname === '/sse';
    const transport = sse
      ? new SSEServerTransport('/sse/messages', res)
      : new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = new Server(
      { name: 'records', version: '1' },
      { capabilities: { tools: {} }, instructions },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await onToolsList?.();
      return {
        tools: [
          ...(includeLookup
            ? [{ name: reviewedName, description, inputSchema: lookupInputSchema }]
            : []),
          { name: 'search', description: 'Search records', inputSchema: { type: 'object' } },
          { name: 'unreviewed', inputSchema: { type: 'object' } },
        ],
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      onToolPreflight?.();
      dispatchedArguments.push(request.params.arguments ?? {});
      calls.push({ name: request.params.name, authorization: req.headers.authorization });
      return onToolCall
        ? onToolCall(res)
        : { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
    });
    res.on('close', () => {
      if (sse) sseSessions.delete(transport.sessionId);
      void server.close();
    });
    if (sse) sseSessions.set(transport.sessionId, transport);
    await server.connect(transport);
    if (!sse) await transport.handleRequest(req, res, message);
  });
}

function serveGovernanceFixture() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.headers.authorization !== 'Bearer synthetic-test-service') {
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/api/v1/internal/mcp-audit') {
      deliveries.push(await read(req));
      res.writeHead(204).end();
      return;
    }
    if (outage && url.pathname === '/api/v1/internal/mcp-access') {
      res.writeHead(503).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/api/v1/internal/mcp-access') {
      const groups = JSON.parse(req.headers['x-librechat-group-ids']);
      const allowed = !groupsRequired || groups.includes(group.id);
      let decision = allowed ? currentPolicy : { ...currentPolicy, connections: {} };
      if (groupDenial) {
        const connections = structuredClone(decision.connections);
        if (groupDenial.resource.type === 'MCP_CONNECTION') delete connections[connectionId];
        else {
          const tools = connections[connectionId].tools;
          if (groupDenial.keepSibling) {
            tools[resourceId(connectionId, 'search')] = tools[lookupId];
          }
          delete tools[lookupId];
          if (!Object.keys(tools).length) delete connections[connectionId];
        }
        decision = { ...decision, connections };
        if (
          url.searchParams.get('connection_id') === connectionId &&
          url.searchParams.get('tool_id') === lookupId
        ) {
          decision.dispatch_denial = {
            reason: 'GROUP_ACCESS_DENIED',
            resource: groupDenial.resource,
          };
        }
      }
      const snapshot = JSON.stringify(decision);
      if ((await onAccessLookup?.(url)) === 503) {
        res.writeHead(503).end();
        return;
      }
      res.end(snapshot);
      return;
    }
    if (url.pathname === '/api/v1/internal/mcp-protection') {
      const request = await read(req);
      if (protectionOutage === true || protectionOutage === request.stage) {
        res.writeHead(503).end();
        return;
      }
      const args = request.stage === 'MCP_ARGUMENTS';
      const source = args ? request.receiver : request.source_tool;
      const target = args
        ? { stage: request.stage, receiver: source }
        : {
            stage: request.stage,
            source_tool: source,
            receiver: {
              kind: 'MODEL',
              model_id: request.model,
              tier: request.model === 's2-model' && !fixtureTierChanged ? 'S2' : 'S1',
            },
          };
      const connection = currentPolicy.connections[source.connection_id];
      const tool = connection?.tools[source.tool_id];
      const groups = JSON.parse(req.headers['x-librechat-group-ids']);
      const plan = protectionPlan?.(request, groups) ?? {};
      if (
        !tool ||
        tool.reviewed_fingerprint !== source.tool_fingerprint ||
        connection.reviewed_fingerprint !== source.connection_fingerprint ||
        plan.action === 'BLOCK'
      ) {
        res.end(JSON.stringify({ evaluation: { action: 'BLOCK' }, governed: null }));
        return;
      }
      const reasons = [];
      if (args && tool.require_confirmation) reasons.push('TOOL_CONFIRMATION');
      if (plan.action === 'WARN' || plan.warn) reasons.push('DATA_PROTECTION_WARN');
      const findings = [
        ...(plan.action === 'MASK'
          ? [{ category: 'EMAIL_ADDRESS', effect: { action: 'MASK', replacement: '[EMAIL]' } }]
          : []),
        ...(reasons.includes('DATA_PROTECTION_WARN')
          ? (plan.warningCategories ?? ['EMAIL_ADDRESS']).map((category) => ({
              category,
              effect: { action: 'WARN' },
            }))
          : []),
      ].map(({ category, effect }, index) => ({
        finding: {
          finding_id: '00000000-0000-0000-0000-00000000000' + (index + 1),
          location: args ? '/arguments/nested/email' : '/result/content/0/text',
          start: 0,
          end: 8,
          source: 'fixture',
          confidence: 1,
          category,
        },
        effect,
        provenance: { category, source: 'CATEGORY_DEFAULT' },
      }));
      res.end(
        JSON.stringify({
          evaluation: {
            policy: currentPolicy.policy,
            target,
            access: { status: 'GRANTED' },
            action: plan.action ?? 'ALLOW',
            findings,
            confirmation: reasons.length ? { required: true, reasons } : { required: false },
          },
          governed: plan.governed ?? (args ? request.arguments : request.result),
        }),
      );
      return;
    }
    if (url.pathname === '/api/v1/internal/mcp-approvals') {
      const { binding, evaluation } = await read(req);
      const pending = {
        approval_id: randomUUID(),
        token: randomUUID(),
        status: 'PENDING',
        stage: evaluation.target.stage,
        confirmation: evaluation.confirmation,
        expires_at:
          Math.floor(Date.now() / 1000) +
          (typeof approvalSeconds === 'function' ? approvalSeconds() : approvalSeconds),
      };
      pendingApprovals.set(pending.approval_id, { pending, binding });
      res.end(JSON.stringify(pending));
      return;
    }
    if (url.pathname === '/api/v1/internal/mcp-approvals/resolve') {
      const {
        binding,
        resolution: { approval_id, token, decision },
      } = await read(req);
      const row = pendingApprovals.get(approval_id);
      if (
        !row ||
        row.pending.token !== token ||
        JSON.stringify(row.binding) !== JSON.stringify(binding)
      ) {
        res.end(JSON.stringify({ approval_id, status: 'INVALID' }));
        return;
      }
      approvalDecisions.push({ approval_id, decision });
      pendingApprovals.delete(approval_id);
      if (decision === 'APPROVE' && binding.policy.version !== currentPolicy.policy.version) {
        res.end(JSON.stringify({ approval_id, status: 'INVALID' }));
        return;
      }
      const status =
        row.pending.expires_at * 1000 <= Date.now()
          ? 'EXPIRED'
          : { APPROVE: 'APPROVED', REJECT: 'REJECTED', CANCEL: 'CANCELLED' }[decision];
      res.end(JSON.stringify({ approval_id, status, stage: row.pending.stage }));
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
    const review = promptReview?.(lastModelRequest);
    if (review) {
      res.end(JSON.stringify({ dlp: review }));
      return;
    }
    modelRequests.push(lastModelRequest);
    modelGroupHeaders.push(JSON.parse(req.headers['x-librechat-group-ids']));
    if (budgetRefusal) {
      res.writeHead(403).end(
        JSON.stringify({
          error: {
            code: 'budget_exceeded',
            scope: budgetRefusal,
            message: 'Monthly limit reached.',
          },
        }),
      );
      return;
    }
    const proposed = lastModelRequest.tools?.some(
      ({ function: tool }) => tool.name === modelToolId,
    );
    const completedToolCalls = lastModelRequest.messages.filter(({ role }) => role === 'tool');
    const plan = modelToolPlan?.(completedToolCalls.length);
    const toolCall =
      proposed && (plan ? plan.length > 0 : completedToolCalls.length < maxModelToolCalls);
    if (toolCall) {
      onModelRequest?.();
    }
    const delta = toolCall
      ? {
          role: 'assistant',
          tool_calls: Array.from({ length: plan?.length ?? toolCallsPerTurn }, (_, index) => ({
            index,
            type: 'function',
            id:
              plan?.[index]?.id ??
              (index || completedToolCalls.length
                ? `call_lookup_${completedToolCalls.length + index}`
                : firstToolCallId),
            function: {
              name: plan?.[index]?.name ?? modelToolId,
              arguments: JSON.stringify(
                plan?.[index]?.args ?? (toolCallsPerTurn > 1 ? { index } : toolArguments),
              ),
            },
          })),
        }
      : { role: 'assistant', content: 'Finished' };
    const chunk = {
      id: `test-chat-${modelRequests.length}`,
      object: 'chat.completion.chunk',
      created: 1800000000,
      model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
    };
    res.setHeader('Content-Type', 'text/event-stream');
    if (toolCall && beforeModelChunk) await beforeModelChunk(res, chunk);
    const fragments = toolCall && streamToolFragments?.(delta.tool_calls);
    for (const calls of fragments || []) {
      res.write(
        `data: ${JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }],
        })}\n\n`,
      );
    }
    if (fragments) delete chunk.choices[0].delta.tool_calls;
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    await onModelStream?.(res);
    res.end('data: [DONE]\n\n');
  });
}

beforeAll(async () => {
  const tokenizer = new AiTokenizer(encoding);
  countTokens = jest
    .spyOn(Tokenizer, 'getTokenCount')
    .mockImplementation((text) => tokenizer.count(text));
  Object.assign(process.env, {
    GOVERNANCE_PILOT_ENABLED: 'true',
    GOVERNANCE_DLP_ENABLED: 'true',
    GOVERNANCE_MCP_COMPARISON_KEY: '3'.repeat(64),
    TEST_GOVERNANCE_MCP_EXECUTION: 'true',
    PILOT_TENANT_ID: randomUUID(),
    LIBRECHAT_SERVICE_CREDENTIAL: 'synthetic-test-service',
    JWT_SECRET: 'synthetic-test-jwt-secret',
    BAN_VIOLATIONS: 'false',
  });
  passport.use('jwt', jwtStrategy());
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
  manager = await MCPManager.createInstance({});
  await OAuthReconnectionManager.createInstance(
    getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
    createMethods(mongoose),
  );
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
  await Promise.all([toolCallLimiter.resetKey(caller.id), toolCallLimiter.resetKey(other.id)]);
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
  protectionPlan = undefined;
  protectionOutage = false;
  groupsRequired = false;
  groupDenial = undefined;
  lastModelRequest = undefined;
  modelRequests = [];
  promptReview = undefined;
  budgetRefusal = undefined;
  modelGroupHeaders = [];
  maxModelToolCalls = 1;
  onModelRequest = undefined;
  onModelStream = undefined;
  beforeModelChunk = undefined;
  onAccessLookup = undefined;
  onToolsList = undefined;
  onToolCall = undefined;
  onToolPreflight = undefined;
  includeLookup = true;
  reviewedName = 'lookup';
  modelToolId = lookupId;
  firstToolCallId = 'call_lookup';
  advertisedTokenPath = undefined;
  advertisedRegistrationEndpoint = undefined;
  registrations = 0;
  exchangedCodes = 0;
  onTokenExchange = undefined;
  rejectedBearer = undefined;
  onBearerRefused = undefined;
  refusedRequest = undefined;
  providerUnavailable = false;
  pendingApprovals = new Map();
  approvalDecisions = [];
  approvalSeconds = 30;
  toolArguments = {};
  toolCallsPerTurn = 1;
  fixtureTierChanged = false;
  modelToolPlan = undefined;
  streamToolFragments = undefined;
  lookupInputSchema = { type: 'object' };
  dispatchedArguments = [];
});

afterAll(async () => {
  countTokens?.mockRestore();
  passport.unuse('jwt');
  if (manager && caller) await manager.disconnectUserConnections(caller.id);
  if (manager && other) await manager.disconnectUserConnections(other.id);
  await close(remote);
  await close(gateway);
  await mongoose.disconnect();
  await replica?.stop();
  process.env = previousEnvironment;
});

function toolClient(user = caller) {
  const app = express();
  app.use(
    express.json(),
    (req, _res, next) => {
      req.user = user;
      next();
    },
    enforceGovernancePilot,
  );
  app.use('/agents/tools', toolRouter);
  app.use('/convos', convoRouter);
  app.use('/messages', messagesRouter);
  app.post('/start', (req, res, next) => {
    req.config = chatConfig();
    req.body.endpointOption = req.body.agent_id
      ? {
          endpoint: 'agents',
          agent_id: req.body.agent_id,
          agent: createMethods(mongoose).getAgent({ id: req.body.agent_id }),
        }
      : chatEndpoint();
    return AgentController(req, res, next, initializeClient);
  });
  return request(app);
}

function direct(user = caller, name = 'lookup', args = {}, target = connectionId) {
  return toolClient(user)
    .post(`/agents/tools/${encodeURIComponent(`mcp:${target}:${resourceId(target, name)}`)}/call`)
    .send(args);
}

function directApplication() {
  const app = express();
  app.use(express.json(), passport.initialize());
  app.use('/api', enforceGovernancePilot);
  app.use('/api/agents', agentRouter);
  return app;
}

function directApplicationClient() {
  return request(directApplication());
}

function authenticateDirect(req, user) {
  return req
    .set('User-Agent', 'node')
    .set('Authorization', `Bearer ${jwt.sign({ id: user.id }, process.env.JWT_SECRET)}`);
}

it.each(['BLOCK', 'WARN', 'MASK', 'UNAVAILABLE'])(
  'enforces %s at the direct MCP argument boundary',
  async (action) => {
    const args = { nested: { email: 'private@example.com', other: [false, 42] } };
    const governed = { nested: { ...args.nested, email: '[EMAIL]' } };
    protectionOutage = action === 'UNAVAILABLE' ? 'MCP_ARGUMENTS' : false;
    protectionPlan = () => ({ action, governed });
    const response = await direct(caller, 'lookup', args).expect(
      { BLOCK: 403, WARN: 409, MASK: 200, UNAVAILABLE: 503 }[action],
    );
    if (action === 'WARN') {
      expect(response.body).toEqual({
        status: 'UNSUPPORTED',
        stage: 'MCP_ARGUMENTS',
        confirmation: { required: true, reasons: ['DATA_PROTECTION_WARN'] },
      });
    }
    expect(dispatchedArguments).toEqual(action === 'MASK' ? [governed] : []);
    await flushGovernanceGroupAudit();
    expect(JSON.stringify(deliveries)).not.toContain(args.nested.email);
  },
);

it.each([undefined, 'http://json-schema.org/draft-07/schema#'])(
  'denies a mask that invalidates a reviewed input schema (%s)',
  async (dialect) => {
    lookupInputSchema = {
      ...(dialect && { $schema: dialect }),
      type: 'object',
      properties: { email: { type: 'string', format: 'email' } },
      required: ['email'],
    };
    const name = `mask_schema_${randomUUID().slice(0, 8)}`;
    const config = await managedConfig(name, {});
    await reviewAsCaller(name, config);
    protectionPlan = () => ({ action: 'MASK', governed: { email: '[EMAIL]' } });
    await direct(caller, 'lookup', { email: 'private@example.com' }, config.dbId).expect(403);
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    expect(
      deliveries.some(({ execution }) => execution?.denial?.reason === 'INVALID_ARGUMENTS'),
    ).toBe(true);
  },
);

it.each([
  ['Draft-07', 'http://json-schema.org/draft-07/schema#', 'definitions', false],
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema', '$defs', true],
  ['the default dialect', undefined, '$defs', true],
])(
  'validates reference siblings under %s in direct calls and chat',
  async (_label, dialect, definitions, dispatch) => {
    lookupInputSchema = {
      ...(dialect && { $schema: dialect }),
      type: 'object',
      [definitions]: { placeholder: { const: '[EMAIL]' } },
      properties: {
        email: { not: { $ref: `#/${definitions}/placeholder`, minLength: 10 } },
      },
      required: ['email'],
    };
    const name = `mask_references_${randomUUID().slice(0, 8)}`;
    const config = await managedConfig(name, {});
    modelToolId = await reviewAsCaller(name, config);
    toolArguments = { email: 'private@example.com' };
    const governed = { email: '[EMAIL]' };

    await direct(caller, 'lookup', toolArguments, config.dbId).expect(200);
    expect(dispatchedArguments).toEqual([toolArguments]);
    protectionPlan = ({ stage }) =>
      stage === 'MCP_ARGUMENTS' ? { action: 'MASK', governed } : undefined;
    await direct(caller, 'lookup', toolArguments, config.dbId).expect(dispatch ? 200 : 403);
    const chat = await runGovernedChat(name);

    expect(dispatchedArguments).toEqual(
      dispatch ? [toolArguments, governed, governed] : [toolArguments],
    );
    expect(chat.testContent.find((part) => part?.tool_call)?.tool_call.governedMCP.status).toBe(
      dispatch ? 'SUCCEEDED' : 'DENIED',
    );
    await flushGovernanceGroupAudit();
    const invalid = deliveries.filter(
      ({ execution }) => execution?.denial?.reason === 'INVALID_ARGUMENTS',
    );
    expect(new Set(invalid.map(({ execution }) => execution.call_id)).size).toBe(dispatch ? 0 : 2);
    expect(JSON.stringify(deliveries)).not.toMatch(/private@example\.com|\[EMAIL\]/);
  },
);

it('uses typed approval outcomes for a non-browser client through the application routes', async () => {
  currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
  const client = directApplicationClient();
  const call = `/api/agents/tools/${encodeURIComponent(`mcp:${connectionId}:${lookupId}`)}/call`;
  const resolve = '/api' + approvalPath + '/resolve';
  const pendingPath = '/api' + approvalPath + '/pending';

  await client.post(call).set('User-Agent', 'node').send({}).expect(401);
  await client.post(resolve).set('User-Agent', 'node').send({}).expect(401);
  await client.get(pendingPath).set('User-Agent', 'node').expect(401);

  const unsupported = await authenticateDirect(client.post(call), other)
    .send({ approved: true })
    .expect(409);
  expect(unsupported.body).toMatchObject({ status: 'UNSUPPORTED', stage: 'MCP_ARGUMENTS' });

  const args = { query: 'original direct arguments' };
  const pending = await authenticateDirect(client.post(call), caller)
    .set('X-LibreChat-MCP-Approval', 'v1')
    .send(args)
    .expect(409);
  expect(pending.body.status).toBe('PENDING');
  expect(JSON.parse(pending.body.payload)).toEqual(args);
  expect(calls).toHaveLength(0);
  await authenticateDirect(client.post(call), caller).send(args).expect(429);

  const decision = {
    approval_id: pending.body.approval_id,
    token: pending.body.token,
    decision: 'APPROVE',
  };
  const mismatch = await authenticateDirect(client.post(resolve), other).send(decision).expect(409);
  expect(mismatch.body.status).toBe('INVALID');
  const approved = await authenticateDirect(client.post(resolve), caller)
    .send(decision)
    .expect(200);
  expect(approved.body.result).toContain('synthetic-tool-result');
  expect(dispatchedArguments).toEqual([args]);
  await authenticateDirect(client.post(resolve), caller).send(decision).expect(409);

  const { conversationId, parentMessageId } = await seedConversation();
  const location = await startApplicationTurn(conversationId, parentMessageId);
  const card = await waitForApproval(location);
  const cardResponse = await authenticateDirect(client.get(pendingPath), caller)
    .query({ ...location, toolCallId: await operationId(location) })
    .expect(200);
  expect(cardResponse.body.approval.approval_id).toBe(card.approval_id);
  await decide(card, 'REJECT').expect(200);
  await waitForTurnDisposal(conversationId);
});

it('invalidates a direct argument approval when the governed payload changes', async () => {
  let masked = '[EMAIL]';
  protectionPlan = () => ({
    action: 'MASK',
    warn: true,
    warningCategories: ['EMAIL_ADDRESS', 'PHONE_NUMBER'],
    governed: { email: masked },
  });
  const client = directApplicationClient();
  const call = `/api/agents/tools/${encodeURIComponent(`mcp:${connectionId}:${lookupId}`)}/call`;
  const pending = await authenticateDirect(client.post(call), caller)
    .set('X-LibreChat-MCP-Approval', 'v1')
    .send({ email: 'private@example.com' })
    .expect(409);
  expect(JSON.parse(pending.body.payload)).toEqual({ email: masked });
  expect(pending.body.warningCategories).toEqual(['EMAIL_ADDRESS', 'PHONE_NUMBER']);
  expect(JSON.stringify(pending.body)).not.toMatch(/private@example\.com|\/arguments\/nested/);
  masked = '[CHANGED]';
  await authenticateDirect(client.post('/api' + approvalPath + '/resolve'), caller)
    .send({ approval_id: pending.body.approval_id, token: pending.body.token, decision: 'APPROVE' })
    .expect(403);
  expect(dispatchedArguments).toEqual([]);
});

it('dispatches one direct call and delivers only metadata', async () => {
  let durableAttempt;
  onToolCall = async () => {
    durableAttempt = await mongoose.connection.db
      .collection('governance_group_audit_outbox')
      .findOne({
        'payload.action': 'mcp.execution.attempted',
      });
    return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
  };
  const response = await direct(caller, 'lookup', {
    query: 'synthetic-private-input',
    text: 'normal tool argument',
    conversationId: 'a'.repeat(500),
    runId: randomUUID(),
  });
  expect(response.status).toBe(200);
  expect(calls).toEqual([{ name: 'lookup', authorization: undefined }]);
  expect(durableAttempt?.payload.execution).toMatchObject({
    decision: 'ALLOWED',
    tool_id: lookupId,
  });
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

it('returns the typed unsupported outcome and ignores a forged approval', async () => {
  currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
  const response = await direct(caller, 'lookup', { approval: { status: 'APPROVED' } });
  expect(response.status).toBe(409);
  expect(response.body).toEqual({
    status: 'UNSUPPORTED',
    stage: 'MCP_ARGUMENTS',
    confirmation: { required: true, reasons: ['TOOL_CONFIRMATION'] },
  });
  expect(calls).toHaveLength(0);
});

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

function chatConfig() {
  return {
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
  };
}

function chatEndpoint(agentTools) {
  return {
    endpoint: agentTools ? 'agents' : GOVERNANCE_ENDPOINT,
    model_parameters: { model: 'test-model' },
    agent: Promise.resolve({
      id: agentTools ? 'agent_shared' : Constants.EPHEMERAL_AGENT_ID,
      provider: GOVERNANCE_ENDPOINT,
      model: 'test-model',
      tools: agentTools ?? [],
      model_parameters: { model: 'test-model' },
    }),
  };
}

async function runGovernedChat(
  serverName = 'records',
  abortController = new AbortController(),
  user = caller,
  onStart,
  agentTools,
) {
  const req = {
    user,
    get: (name) => (name === 'X-LibreChat-MCP-Approval' && onStart ? 'v1' : undefined),
    governanceGroupIds: [group.id],
    body: {
      endpoint: agentTools ? 'agents' : GOVERNANCE_ENDPOINT,
      conversationId: randomUUID(),
      text: 'Look up a record',
      ...(agentTools ? { agent_id: 'agent_shared' } : { ephemeralAgent: { mcp: [serverName] } }),
    },
    config: chatConfig(),
  };
  const res = { write: jest.fn(), end: jest.fn(), on: jest.fn() };
  const { client } = await initializeClient({
    req,
    res,
    signal: abortController.signal,
    endpointOption: chatEndpoint(agentTools),
  });
  client.conversationId = req.body.conversationId;
  client.responseMessageId = randomUUID();
  const streamId = client.conversationId;
  const job = await GenerationJobManager.createJob(streamId, user.id, streamId);
  req.governanceGeneration = job;
  req.governanceMCPResponseId = client.responseMessageId;
  req.isGovernanceGenerationCurrent = job.isCurrent;
  const userMessageId = randomUUID();
  await GenerationJobManager.updateMetadata(streamId, {
    responseMessageId: client.responseMessageId,
    userMessage: { messageId: userMessageId },
  });
  await client.saveMessageToDatabase(
    {
      messageId: userMessageId,
      conversationId: streamId,
      text: req.body.text,
      isCreatedByUser: true,
    },
    client.getSaveOptions(),
    user.id,
  );
  onStart?.({ conversationId: streamId, messageId: client.responseMessageId });
  try {
    await client.chatCompletion({
      payload: [{ role: 'user', content: req.body.text }],
      abortController,
    });
    req.testContent = await GenerationJobManager.finalizeMCPResponse(
      streamId,
      job.generationId,
      client.contentParts,
    );
    return req;
  } finally {
    await GenerationJobManager.completeJob(streamId, undefined, job.generationId);
  }
}

it.each(['ALLOW', 'MASK', 'BLOCK', 'WARN', 'UNAVAILABLE', 'UNSUPPORTED', 'UNSAFE_NUMBER'])(
  'enforces %s on the structured result before the model fetch',
  async (action) => {
    const raw = 'private@example.com';
    onToolCall = () => {
      if (action === 'UNSUPPORTED')
        return { content: [{ type: 'audio', data: 'c2VjcmV0', mimeType: 'audio/wav' }] };
      if (action === 'UNSAFE_NUMBER')
        return { content: [], structuredContent: { nested: [Number.MAX_SAFE_INTEGER + 1] } };
      return { content: [], structuredContent: { nested: { email: raw } } };
    };
    protectionOutage = action === 'UNAVAILABLE' ? 'MCP_RESULT' : false;
    const receiver = jest.fn();
    protectionPlan = (request) => {
      if (request.stage === 'MCP_ARGUMENTS') return;
      receiver(request.model);
      return {
        action,
        ...(action === 'MASK' && {
          governed: { content: [], structuredContent: { nested: { email: '[EMAIL]' } } },
        }),
      };
    };
    await runGovernedChat();
    const result = lastModelRequest.messages.find(({ role }) => role === 'tool');
    expect(calls).toHaveLength(1);
    const expected = {
      ALLOW: raw,
      MASK: '[EMAIL]',
      BLOCK: 'DENIED',
      WARN: 'UNSUPPORTED',
      UNSAFE_NUMBER: 'UNSUPPORTED',
    };
    expect(result.content).toContain(expected[action] ?? action);
    if (action !== 'ALLOW') expect(result.content).not.toContain(raw);
    expect(result.content).not.toContain('c2VjcmV0');
    if (['UNAVAILABLE', 'UNSUPPORTED', 'UNSAFE_NUMBER'].includes(action)) {
      expect(receiver).not.toHaveBeenCalled();
    } else {
      expect(receiver).toHaveBeenCalledWith('test-model');
    }
    await flushGovernanceGroupAudit();
    expect(JSON.stringify(deliveries)).not.toMatch(/private@example\.com|c2VjcmV0/);
  },
);

it.each(['9007199254740992', '1e400', '-1e400'])(
  'withholds uninspectable nested numeric arguments (%s) in direct calls and streamed chat',
  async (number) => {
    const raw = `{"nested":[${number}]}`;
    const checked = jest.fn();
    protectionPlan = checked;
    await toolClient(caller)
      .post(`/agents/tools/${encodeURIComponent(`mcp:${connectionId}:${lookupId}`)}/call`)
      .type('json')
      .send(raw)
      .expect(503);
    streamToolFragments = ([call]) => [
      [{ ...call, function: { ...call.function, arguments: raw.slice(0, 12) } }],
      [{ index: call.index, function: { arguments: raw.slice(12) } }],
    ];
    await runGovernedChat();
    expect(checked).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(lastModelRequest.messages.find(({ role }) => role === 'tool').content).toBe(
      JSON.stringify({ status: 'UNAVAILABLE' }),
    );
  },
);

it.each([
  ...[false, true].flatMap((comparison) =>
    ['ALLOW', 'MASK', 'BLOCK', 'WARN', 'UNSAFE_NUMBER'].map((action) => ({ comparison, action })),
  ),
  ...['outage', 'membership', 'policy', 'source', 'tier', 'wrong model', 'invalid request'].map(
    (failure) => ({
      comparison: true,
      action: 'ALLOW',
      failure,
    }),
  ),
])(
  'checks saved results against the current receiver ($action, comparison: $comparison, failure: $failure)',
  async ({ comparison, action, failure }) => {
    const operationId = randomUUID();
    const unsafe = action === 'UNSAFE_NUMBER';
    const raw = unsafe
      ? '{"content":[],"structuredContent":{"id":9007199254740992}}'
      : 'history-sensitive@example.com';
    const conversationId = randomUUID();
    const parentMessageId = randomUUID();
    const refs = currentPolicy.connections[connectionId];
    const getMessages = async ({ user }) => {
      expect(user).toBe(caller.id);
      return [
        {
          messageId: parentMessageId,
          parentMessageId: Constants.NO_PARENT,
          content: [
            {
              type: 'tool_call',
              tool_call: {
                output: raw,
                governedMCP: {
                  operationId,
                  status: 'SUCCEEDED',
                  resultSource: {
                    connectionId,
                    toolId: lookupId,
                    format: unsafe ? 'json' : 'text',
                    connectionFingerprint: refs.reviewed_fingerprint,
                    toolFingerprint: refs.tools[lookupId].reviewed_fingerprint,
                  },
                },
              },
            },
          ],
        },
      ];
    };
    const checked = [];
    protectionPlan = ({ model }) => {
      expect(modelRequests).toHaveLength(0);
      checked.push(model);
      if (comparison && model !== 's2-model') return;
      return {
        action,
        ...(action === 'MASK' && { governed: { content: [{ type: 'text', text: '[EMAIL]' }] } }),
      };
    };
    const app = express();
    app.use(express.json(), (req, res, next) => {
      req.user = caller;
      next();
    });
    const finalAccess = jest.fn();
    app.post('/compare', createGovernanceHistoryGuard(getMessages), async (req, res, next) => {
      try {
        onAccessLookup = (url) => {
          if (!url.search) {
            finalAccess();
            if (failure === 'outage') return 503;
          }
        };
        if (failure === 'membership') {
          await models.Group.updateOne({ _id: group.id }, { $pull: { memberIds: caller.id } });
        }
        if (failure === 'policy') currentPolicy.policy.version += 1;
        if (failure === 'source') delete currentPolicy.connections[connectionId].tools[lookupId];
        if (failure === 'tier') fixtureTierChanged = true;
        const modelIds = comparison ? ['test-model', 's2-model'] : ['test-model'];
        const replies = await Promise.all(
          modelIds.map((receiver, index) => {
            const send = createRequestDlpFetch(req, fetch, true, index ? 'added' : 'primary');
            const model = index && failure === 'wrong model' ? modelIds[0] : receiver;
            const messages =
              index && failure === 'invalid request'
                ? []
                : [{ role: 'user', content: 'Follow up' }];
            return send(`${gatewayUrl}/v1/chat/completions`, {
              method: 'POST',
              headers: { Authorization: 'Bearer synthetic-test-service' },
              body: JSON.stringify({ model, messages }),
            });
          }),
        );
        await Promise.all(replies.map((reply) => reply.body?.cancel()));
        if (failure || (!comparison && ['WARN', 'BLOCK', 'UNSAFE_NUMBER'].includes(action))) {
          expect(req.governanceMCPHistoryUnavailable).toBe(true);
          expect(req.governanceDlpSent).toBe(false);
          if (failure) expect(replies.map(({ status }) => status)).toEqual([400, 400]);
        }
        res.sendStatus(replies.every((reply) => reply.ok) ? 200 : 503);
      } catch (error) {
        next(error);
      } finally {
        if (failure === 'membership') {
          await models.Group.updateOne({ _id: group.id }, { $addToSet: { memberIds: caller.id } });
        }
      }
    });
    const allowed = !failure && (action === 'ALLOW' || action === 'MASK');
    const receivers = comparison ? ['s2-model', 'test-model'] : ['test-model'];
    const rejectedStatus = comparison && !failure ? 403 : 503;
    await request(app)
      .post('/compare')
      .send({
        text: 'Follow up',
        model: 'test-model',
        ...(comparison && { addedConvo: { model: 's2-model' } }),
        conversationId,
        parentMessageId,
      })
      .expect(allowed ? 200 : rejectedStatus);
    const refreshed =
      comparison &&
      (allowed || ['outage', 'membership', 'policy', 'source', 'tier'].includes(failure));
    expect(checked.sort()).toEqual(
      unsafe ? [] : (refreshed ? [...receivers, ...receivers] : receivers).sort(),
    );
    expect(modelRequests).toHaveLength(allowed ? receivers.length : 0);
    if (comparison && (allowed || failure)) {
      expect(finalAccess).toHaveBeenCalledTimes(
        failure === 'wrong model' || failure === 'invalid request' ? 0 : 1,
      );
    }
    if (failure && refreshed) {
      await flushGovernanceGroupAudit();
      const failedStatus = { outage: 'UNAVAILABLE', source: 'DENIED' }[failure] ?? 'INVALID';
      expect(
        deliveries
          .filter(({ execution }) => execution?.result_transfer?.status === failedStatus)
          .map(({ execution }) => execution.result_transfer.model_id)
          .sort(),
      ).toEqual(receivers);
    }
    if (allowed) {
      for (const body of modelRequests) {
        expect(body.tools).toBeUndefined();
        expect(body.messages.find(({ role }) => role === 'tool').content).toBe(
          action === 'MASK' && (!comparison || body.model === 's2-model') ? '[EMAIL]' : raw,
        );
      }
    }
    expect(calls).toHaveLength(0);
  },
);

it('offers only reviewed agent tools and rechecks additions even with dispatch disabled', async () => {
  delete process.env.TEST_GOVERNANCE_MCP_EXECUTION;
  groupsRequired = true;
  const runtime = () => governedMCPRuntime({ user: caller });
  const key = `mcp:${connectionId}:${lookupId}`;
  const tools = currentPolicy.connections[connectionId].tools;
  tools[lookupId].require_confirmation = true;
  delete tools[resourceId(connectionId, 'search')];
  expect(await listAgentMCPTools(runtime())).toEqual([
    { serverName: 'records', name: 'lookup', pluginKey: key, requireConfirmation: true },
  ]);
  expect(await listAgentMCPTools(governedMCPRuntime({ user: other }))).toEqual([]);
  expect(await canAssignAgentMCPTools(runtime, [key])).toBe(true);
  expect(
    await canAssignAgentMCPTools(runtime, [
      `mcp:${connectionId}:${resourceId(connectionId, 'search')}`,
    ]),
  ).toBe(false);
  description = 'Changed';
  expect(await canAssignAgentMCPTools(runtime, [key])).toBe(false);
  outage = true;
  expect(await canAssignAgentMCPTools(runtime, [key], [key])).toBe(true);
  expect(calls).toHaveLength(0);
});

async function agentBuilder() {
  const app = express();
  app.use(
    express.json(),
    (req, _res, next) => {
      req.user = caller;
      next();
    },
    enforceGovernancePilot,
  );
  await createMethods(mongoose).seedDefaultRoles();
  app.get('/agents/tools/mcp', getAgentMCPTools);
  app.post('/agents', createAgent);
  app.patch('/agents/:id', updateAgent);
  app.post('/agents/:id/revert', revertAgentVersion);
  return request(app);
}

it.each(['edit', 'restore'])(
  'rejects a stale %s after a blocked tool is removed',
  async (action) => {
    const api = await agentBuilder();
    const blocked = `mcp:${connectionId}:${lookupId}`;
    const tools = [blocked, `mcp:${connectionId}:${resourceId(connectionId, 'search')}`];
    const { body } = await api
      .post('/agents')
      .send({
        name: 'Records',
        provider: GOVERNANCE_ENDPOINT,
        model: 'test-model',
        tools,
      })
      .expect(201);
    const path = `/agents/${body.id}`;
    await api
      .patch(path)
      .send({ tools: [blocked] })
      .expect(200);
    includeLookup = false;
    let removal;
    onAccessLookup = async () => {
      onAccessLookup = undefined;
      removal = await api.patch(path).send({ tools: [] });
    };
    const pending =
      action === 'edit'
        ? api.patch(path).send({ tools })
        : api.post(`${path}/revert`).send({ version_index: 0 });
    await pending.expect(409);
    expect(removal.status).toBe(200);
    expect((await models.Agent.findOne({ id: body.id }).lean()).tools).toEqual([]);
  },
);

it.each(['description', 'removal'])(
  'reapplies a blocked-agent %s after restore',
  async (change) => {
    const api = await agentBuilder();
    const tools = [`mcp:${connectionId}:${lookupId}`];
    const { body } = await api
      .post('/agents')
      .send({
        name: 'Records',
        description: 'Original',
        provider: GOVERNANCE_ENDPOINT,
        model: 'test-model',
        tools,
      })
      .expect(201);
    const path = `/agents/${body.id}`;
    const update = change === 'description' ? { description: 'Edited', tools } : { tools: [] };
    await api.patch(path).send(update).expect(200);
    await api.post(`${path}/revert`).send({ version_index: 0 }).expect(200);
    includeLookup = false;
    await api.patch(path).send(update).expect(200);
    expect(await models.Agent.findOne({ id: body.id }).lean()).toMatchObject(update);
  },
);

it('validates create, edit and restore against live agent tools without losing blocked keys', async () => {
  const api = await agentBuilder();
  const key = `mcp:${connectionId}:${lookupId}`;
  const body = {
    name: 'Records',
    provider: GOVERNANCE_ENDPOINT,
    model: 'test-model',
    tools: [key],
  };
  await api.get('/agents/tools/mcp').expect(200).expect('Cache-Control', 'no-store');
  const created = await api.post('/agents').send(body).expect(201);
  expect(created.body.tools).toEqual([key]);
  const path = `/agents/${created.body.id}`;
  includeLookup = false;
  await api.post('/agents').send(body).expect(403);
  const edited = await api
    .patch(path)
    .send({ name: 'Updated', tools: [key] })
    .expect(200);
  expect(edited.body.tools).toEqual([key]);
  await api.patch(path).send({ tools: [] }).expect(200);
  await api
    .patch(path)
    .send({ tools: [key] })
    .expect(403);
  await api.post(`${path}/revert`).send({ version_index: 0 }).expect(403);
  expect(calls).toHaveLength(0);
});

it('limits saved agents to explicit tools available to the executing user', async () => {
  groupsRequired = true;
  const keys = [`mcp:${connectionId}:${lookupId}`];
  await runGovernedChat(undefined, undefined, caller, undefined, keys);
  expect(modelRequests[0].tools.map(({ function: tool }) => tool.name)).toEqual([lookupId]);
  expect(calls).toHaveLength(1);
  await runGovernedChat(undefined, undefined, other, undefined, keys);
  expect(lastModelRequest.tools).toBeUndefined();
  expect(calls).toHaveLength(1);
});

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
  expect(deliveries.map(({ action }) => action)).toEqual([
    'mcp.policy.decided',
    'mcp.execution.attempted',
    'mcp.execution.completed',
    'mcp.result.decided',
  ]);
  for (const { execution } of deliveries) {
    expect(execution).toMatchObject({
      conversation_id: chat.body.conversationId,
      run_id: chat.governanceMCPRunId,
    });
  }
});

it.each([
  ['repeated IDs in separate calls', 'same', 'same', 'NOT_EXECUTED'],
  ['the maximum ID length', 'next'.repeat(32), 'next'.repeat(32), 'SUCCEEDED'],
  ['an over-limit ID', 'x'.repeat(129), 'x'.repeat(129), 'UNSUPPORTED'],
  ['conflicting ID metadata', 'next', 'conflicting', 'NOT_EXECUTED'],
])('normalizes streamed arguments with %s', async (_variant, id, repeated, outcome) => {
  modelToolPlan = (completed) =>
    completed
      ? []
      : [
          { id: 'same', args: { index: 0 } },
          { id, args: { index: 1 } },
        ];
  streamToolFragments = ([first, second]) => [
    [first, { ...second, function: { ...second.function, arguments: '{"index":' } }],
    [{ index: second.index, id: repeated, function: { arguments: '1}' } }],
  ];
  const chat = await runGovernedChat();
  const operations = chat.testContent
    .filter(({ type }) => type === 'tool_call')
    .map(({ tool_call }) => tool_call.governedMCP);
  expect(operations.map(({ status }) => status)).toEqual(['SUCCEEDED', outcome]);
  expect(new Set(operations.map(({ operationId }) => operationId)).size).toBe(2);
  expect(operations.map(({ arguments: args }) => JSON.parse(args))).toEqual([
    { index: 0 },
    outcome === 'SUCCEEDED' ? { index: 1 } : {},
  ]);
  expect([...dispatchedArguments].sort((a, b) => a.index - b.index)).toEqual(
    outcome === 'SUCCEEDED' ? [{ index: 0 }, { index: 1 }] : [{ index: 0 }],
  );
});

async function expectSkippedAudit(operationId) {
  await flushGovernanceGroupAudit();
  expect(deliveries.filter(({ execution }) => execution.call_id === operationId)).toEqual([
    expect.objectContaining({ action: 'mcp.execution.completed', outcome: 'NOT_EXECUTED' }),
  ]);
}

it('audits a governed proposal rejected by the tool input schema without an attempt', async () => {
  lookupInputSchema = {
    type: 'object',
    properties: { account: { type: 'number' } },
    required: ['account'],
  };
  toolArguments = { account: 'synthetic-invalid-argument' };
  const config = await managedConfig('validated', {});
  modelToolId = await reviewAsCaller('validated', config);
  const chat = await runGovernedChat('validated');
  const { governedMCP } = chat.testContent.find((part) => part?.tool_call).tool_call;
  expect(governedMCP.status).toBe('NOT_EXECUTED');
  expect(calls).toHaveLength(0);
  await expectSkippedAudit(governedMCP.operationId);
  expect(JSON.stringify(deliveries)).not.toContain(toolArguments.account);
});

it('leaves an unmapped proposal unexecuted without attributing it to a connection', async () => {
  modelToolPlan = (completed) =>
    completed === 0 ? [{ id: 'unmapped-call', name: 'unknown_tool', args: {} }] : [];
  const chat = await runGovernedChat();
  expect(chat.testContent.find((part) => part?.tool_call)?.tool_call?.governedMCP?.status).toBe(
    'NOT_EXECUTED',
  );
  expect(calls).toHaveLength(0);
  await flushGovernanceGroupAudit();
  expect(deliveries).toHaveLength(0);
});

it('recovers only the marked response owned by the original user and conversation', async () => {
  const db = createMethods(mongoose);
  const { conversationId, parentMessageId } = await seedConversation();
  const unrelated = randomUUID();
  const missing = randomUUID();
  const finished = randomUUID();
  const legacy = randomUUID();
  const expired = randomUUID();
  const generation = (responseMessageId) => ({ responseMessageId, generationId: randomUUID() });
  const unrelatedParent = randomUUID();
  await models.Message.insertMany([
    {
      user: caller.id,
      conversationId,
      messageId: unrelated,
      parentMessageId: unrelatedParent,
      unfinished: true,
    },
    { user: caller.id, conversationId, messageId: finished, parentMessageId, text: 'Finished' },
    { user: caller.id, conversationId, messageId: legacy, parentMessageId, unfinished: true },
    { user: other.id, conversationId, messageId: missing, parentMessageId, text: 'Another user' },
    {
      user: caller.id,
      conversationId,
      messageId: randomUUID(),
      isCreatedByUser: true,
      isTemporary: true,
      expiredAt: new Date(Date.now() - 1000),
      governedMCPResponses: [generation(expired)],
    },
    {
      user: caller.id,
      conversationId: randomUUID(),
      messageId: randomUUID(),
      isCreatedByUser: true,
      governedMCPResponses: [generation(unrelated)],
    },
  ]);
  for (const id of [unrelated, finished, missing]) {
    await db.markGovernedMCPResponse(caller.id, conversationId, parentMessageId, generation(id));
  }

  await recoverSavedMCPHistory(db);
  await recoverSavedMCPHistory(db);

  const saved = await models.Message.find({
    user: caller.id,
    conversationId,
    isCreatedByUser: false,
  }).lean();
  expect(saved).toHaveLength(4);
  expect(saved.find(({ messageId }) => messageId === unrelated).parentMessageId).toBe(
    unrelatedParent,
  );
  expect(saved.find(({ messageId }) => messageId === finished).text).toBe('Finished');
  expect(saved.find(({ messageId }) => messageId === legacy).content ?? []).toHaveLength(0);
  expect(saved.find(({ messageId }) => messageId === missing)).toMatchObject({
    parentMessageId,
    content: [{ type: 'text', text: expect.stringContaining('Check its outcome before retrying') }],
  });
  expect(await models.Message.countDocuments({ messageId: expired })).toBe(0);
  expect((await models.Message.findOne({ user: other.id, messageId: missing })).text).toBe(
    'Another user',
  );
});

it('merges newer response content with a saved result and respects retirement of its marker', async () => {
  const db = createMethods(mongoose, { coordinateConversationDeletion: () => true });
  const persist = createMCPPartialWriter(db);
  const { conversationId, parentMessageId } = await seedConversation();
  const responseMessageId = randomUUID();
  const generationId = randomUUID();
  const userId = caller.id;
  const operationId = randomUUID();
  const record = { operationId, status: 'SUCCEEDED', arguments: '{}', toolName: lookupId };
  const toolPart = {
    type: 'tool_call',
    tool_call: {
      type: 'tool_call',
      id: operationId,
      name: lookupId,
      args: '{}',
      governedMCP: { operationId, arguments: '{}', status: 'SUCCEEDED' },
    },
  };
  const job = {
    userId,
    conversationId,
    responseMessageId,
    generationId,
    userMessage: { messageId: parentMessageId },
    governedCalls: { [operationId]: record },
  };
  await db.markGovernedMCPResponse(userId, conversationId, parentMessageId, {
    responseMessageId,
    generationId,
  });
  await models.Message.create({
    user: userId,
    conversationId,
    messageId: responseMessageId,
    parentMessageId,
    isCreatedByUser: false,
    unfinished: true,
    content: [
      { ...toolPart, tool_call: { ...toolPart.tool_call, output: 'checked result' } },
      { type: 'text', text: 'Older streamed' },
    ],
  });
  const liveText = { type: 'text', text: 'Older streamed and newer text' };
  expect(await persist(job, [toolPart, liveText])).toEqual([
    { ...toolPart, tool_call: { ...toolPart.tool_call, output: 'checked result' } },
    liveText,
  ]);
  const saved = await models.Message.findOne({ messageId: responseMessageId }).lean();
  expect(saved.text).toBe(liveText.text);
  await db.deleteMessage(userId, conversationId, responseMessageId);
  await persist(job, [], true);
  await recoverSavedMCPHistory(db);
  expect(await models.Message.findOne({ messageId: responseMessageId })).toBeNull();
});

const approvalPath = '/agents/tools/mcp-approvals';
async function operationId(location, modelId = 'call_lookup') {
  if (/^[a-f0-9-]{36}$/.test(modelId)) return modelId;
  const index = Number(modelId.match(/^call_lookup_(\d+)$/)?.[1] ?? 0);
  const job = await GenerationJobManager.getJobStore().getJob(location.conversationId);
  return (
    Object.values(job?.governedCalls ?? {}).sort((a, b) => a.order - b.order)[index]?.operationId ??
    'not-yet-proposed'
  );
}
const locate = async (location, modelId, user = caller) =>
  toolClient(user)
    .get(approvalPath + '/pending')
    .query({ ...location, toolCallId: await operationId(location, modelId) });
const decide = (card, decision, user = caller) =>
  toolClient(user)
    .post(approvalPath + '/resolve')
    .send({
      approval_id: card.approval_id,
      token: card.token,
      decision,
    });

async function startApplicationTurn(conversationId, parentMessageId, suppliedId = randomUUID()) {
  const messageId = randomUUID();
  const response = await toolClient()
    .post('/start')
    .set('X-LibreChat-MCP-Approval', 'v1')
    .send({
      conversationId,
      messageId,
      responseMessageId: suppliedId,
      parentMessageId,
      endpoint: GOVERNANCE_ENDPOINT,
      text: 'Look up a record',
      ephemeralAgent: { mcp: ['records'] },
    })
    .expect(200);
  const streamId = response.body.conversationId;
  for (let attempt = 0; attempt < 100; attempt++) {
    const job = await GenerationJobManager.getJobStore().getJob(streamId);
    if (job?.responseMessageId && job.responseMessageId !== suppliedId) {
      return { conversationId: streamId, messageId: job.responseMessageId };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The chat did not publish its response identity');
}

async function createRecordsAgent() {
  const builder = await agentBuilder();
  const { body: agent } = await builder
    .post('/agents')
    .send({
      name: 'Records Agent',
      provider: GOVERNANCE_ENDPOINT,
      model: 'test-model',
      tools: [`mcp:${connectionId}:${lookupId}`],
    })
    .expect(201);
  return agent;
}

it('keeps current and historical MCP assignments out of the VIEW route', async () => {
  const { grantPermission } = require('~/server/services/PermissionService');
  const agent = await createRecordsAgent();
  await grantPermission({
    principalType: PrincipalType.USER,
    principalId: other.id,
    resourceType: ResourceType.AGENT,
    resourceId: agent._id,
    accessRoleId: AccessRoleIds.AGENT_VIEWER,
    grantedBy: caller.id,
  });
  const client = directApplicationClient();
  const path = `/api/agents/${agent.id}`;
  const read = (user, suffix = '') =>
    authenticateDirect(client.get(path + suffix), user).set(
      'User-Agent',
      'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
    );
  await read(other, '/expanded').expect(403);
  const expanded = await read(caller, '/expanded').expect(200);
  expect(expanded.body.tools).toEqual([`mcp:${connectionId}:${lookupId}`]);
  const basic = await read(other).expect(200);
  expect(basic.body).not.toHaveProperty('tools');
  expect(basic.body).not.toHaveProperty('versions');
  const builder = await agentBuilder();
  await builder
    .patch('/agents/' + agent.id)
    .send({ tools: [] })
    .expect(200);
  const updated = await read(other).expect(200);
  expect(updated.body).not.toHaveProperty('versions');
});

it.each(['APPROVE', 'REJECT', 'STOP'])(
  'binds a Builder-created agent to its acknowledged response for %s',
  async (decision) => {
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    const agent = await createRecordsAgent();
    const suppliedId = randomUUID();
    const { body } = await toolClient()
      .post('/start')
      .set('X-LibreChat-MCP-Approval', 'v1')
      .send({
        endpoint: 'agents',
        agent_id: agent.id,
        conversationId: 'new',
        text: 'Look up a record',
        messageId: randomUUID(),
        responseMessageId: suppliedId,
      })
      .expect(200);
    const { conversationId, responseMessageId } = body;
    try {
      expect(responseMessageId).toEqual(expect.any(String));
      expect(responseMessageId).not.toBe(suppliedId);
      const card = await waitForApproval({ conversationId, messageId: responseMessageId });
      expect(calls).toHaveLength(0);
      if (decision === 'STOP') {
        await authenticateDirect(directApplicationClient().post('/api/agents/chat/abort'), caller)
          .set('User-Agent', 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36')
          .send({ streamId: conversationId, responseMessageId })
          .expect(200);
        expect((await decide(card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
      } else {
        await decide(card, decision).expect(200);
      }
      await waitForTurnDisposal(conversationId);
      expect(calls).toHaveLength(decision === 'APPROVE' ? 1 : 0);
    } finally {
      await GenerationJobManager.abortJob(conversationId, { userId: caller.id });
    }
  },
);

async function seedConversation() {
  const conversationId = randomUUID();
  const parentMessageId = randomUUID();
  const scope = { user: caller.id, conversationId };
  await models.Conversation.create({ ...scope, endpoint: GOVERNANCE_ENDPOINT, title: 'Records' });
  await models.Message.create({
    ...scope,
    messageId: parentMessageId,
    text: 'Earlier request',
    isCreatedByUser: true,
  });
  return { conversationId, parentMessageId };
}

it('invalidates an older turn when another tab starts a turn in the same conversation', async () => {
  currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
  const { conversationId, parentMessageId } = await seedConversation();
  const first = await startApplicationTurn(conversationId, parentMessageId);
  const firstCard = await waitForApproval(first);
  const second = await startApplicationTurn(conversationId, parentMessageId);
  const secondCard = await waitForApproval(second);
  expect((await locate(first)).body.approval).toBeNull();
  expect((await decide(firstCard, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
  const authenticated = (request) =>
    authenticateDirect(request, caller).set(
      'User-Agent',
      'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36',
    );
  await authenticated(directApplicationClient().post('/api/agents/chat/abort'))
    .send({ streamId: conversationId, responseMessageId: first.messageId })
    .expect(404);
  for (const body of [
    { conversationId: 'new' },
    { streamId: conversationId },
    { streamId: conversationId, conversationId: 'new', responseMessageId: second.messageId },
    { streamId: conversationId, abortKey: 'new:other-reply', responseMessageId: second.messageId },
  ]) {
    await authenticated(directApplicationClient().post('/api/agents/chat/abort'))
      .send(body)
      .expect(404);
  }
  await authenticated(directApplicationClient().get(`/api/agents/chat/stream/${conversationId}`))
    .query({ resume: 'true', responseMessageId: first.messageId })
    .expect(404);
  expect((await locate(second)).body.approval.approval_id).toBe(secondCard.approval_id);
  expect((await GenerationJobManager.abortJob(conversationId)).success).toBe(true);
  expect((await decide(secondCard, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
  expect(await GenerationJobManager.getActiveJobIdsForUser(caller.id)).not.toContain(
    conversationId,
  );
  expect(calls).toHaveLength(0);
  await waitForTurnDisposal(conversationId, 2);
});

it.each([false, true])(
  'cancels pending execution on committed deletion (delete all: %s)',
  async (all) => {
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    const { conversationId, parentMessageId } = await seedConversation();
    const location = await startApplicationTurn(conversationId, parentMessageId);
    const card = await waitForApproval(location);
    const deletion = all
      ? toolClient().delete('/convos/all')
      : toolClient().delete('/convos').send({ arg: { conversationId } });
    await deletion.expect(201);
    expect((await locate(location)).body.approval).toBeNull();
    expect((await decide(card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
    await decide(card, 'APPROVE').expect(409);
    await waitForTurnDisposal(conversationId);
    expect(calls).toHaveLength(0);
    expect(await GenerationJobManager.getActiveJobIdsForUser(caller.id)).not.toContain(
      conversationId,
    );
    expect(await models.Message.countDocuments({ user: caller.id, conversationId })).toBe(0);
  },
);

it.each([false, true])(
  'stops streaming without saving after committed deletion (delete all: %s)',
  async (all) => {
    const response = Promise.withResolvers();
    const release = Promise.withResolvers();
    onModelStream = async (res) => {
      response.resolve(res);
      await release.promise;
    };
    maxModelToolCalls = 0;
    const { conversationId, parentMessageId } = await seedConversation();
    try {
      await startApplicationTurn(conversationId, parentMessageId);
      const modelResponse = await response.promise;
      const closed = new Promise((resolve) => modelResponse.once('close', resolve));
      const job = await GenerationJobManager.getJob(conversationId);
      const stopped = Promise.withResolvers();
      const subscription = await GenerationJobManager.subscribe(
        conversationId,
        () => {},
        stopped.resolve,
      );
      try {
        const deletion = all
          ? toolClient().delete('/convos/all')
          : toolClient().delete('/convos').send({ arg: { conversationId } });
        await deletion.expect(201);
        expect(await stopped.promise).toMatchObject({ final: true, aborted: true });
        expect(job.abortController.signal.aborted).toBe(true);
        await closed;
        await waitForTurnDisposal(conversationId);
        expect(await models.Message.countDocuments({ user: caller.id, conversationId })).toBe(0);
        expect(await models.Conversation.countDocuments({ user: caller.id, conversationId })).toBe(
          0,
        );
      } finally {
        subscription?.unsubscribe();
      }
    } finally {
      release.resolve();
    }
  },
);

const withTestRedis = process.env.GOVERNED_TEST_REDIS_URI ? describe : describe.skip;
withTestRedis('governed approvals across Redis SSE attachments', () => {
  let redis;
  let browserReplica;
  let browserTransport;
  let browser;
  let url;
  let spies;
  let completions;
  let beforeCompletion;

  function spy(object, method) {
    const mock = jest.spyOn(object, method);
    spies.add(mock);
    return mock;
  }

  beforeEach(async () => {
    spies = new Set();
    completions = [];
    beforeCompletion = undefined;
    redis = new Redis(process.env.GOVERNED_TEST_REDIS_URI);
    const configure = (replica) => {
      const services = createStreamServices({ useRedis: true, redisClient: redis });
      replica.configure({ ...services, cleanupOnComplete: false });
      replica.initialize();
      return services.eventTransport;
    };
    configure(GenerationJobManager);
    browserReplica = new GenerationJobManagerClass();
    browserTransport = configure(browserReplica);
    browser = http.createServer(directApplication());
    url = await listen(browser);
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    const complete = GenerationJobManager.completeJob.bind(GenerationJobManager);
    spy(GenerationJobManager, 'completeJob').mockImplementation((...args) => {
      const completion = beforeCompletion
        ? beforeCompletion().then(() => complete(...args))
        : complete(...args);
      completions.push(completion);
      return completion;
    });
  });

  afterEach(async () => {
    try {
      await Promise.all(completions);
    } finally {
      for (const mock of spies) mock.mockRestore();
      await close(browser);
      await browserReplica.destroy();
      await GenerationJobManager.destroy();
      GenerationJobManager.configure(createStreamServices({ useRedis: false }));
      redis.disconnect();
    }
  });

  function useBrowserReplica() {
    spy(GenerationJobManager, 'subscribeWithResume').mockImplementation(
      browserReplica.subscribeWithResume.bind(browserReplica),
    );
    spy(GenerationJobManager, 'subscribe').mockImplementation(
      browserReplica.subscribe.bind(browserReplica),
    );
  }

  async function openStream(conversationId, resume) {
    const response = await fetch(
      `${url}/api/agents/chat/stream/${conversationId}${resume ? '?resume=true' : ''}`,
      {
        headers: {
          Authorization: `Bearer ${jwt.sign({ id: caller.id }, process.env.JWT_SECRET)}`,
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(10000),
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    return response;
  }

  async function collectFrames(response, onFrame) {
    const frames = [];
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const packets = buffer.split('\n\n');
      buffer = packets.pop();
      for (const packet of packets) {
        const data = packet.split('\n').find((line) => line.startsWith('data: '));
        if (!data) continue;
        const frame = JSON.parse(data.slice(6));
        frames.push(frame);
        await onFrame?.(frame);
      }
    }
    return frames;
  }

  it.each([
    {
      scenario: 'resume before subscription on the generating replica',
      resume: true,
      remote: false,
    },
    { scenario: 'resume before subscription on another replica', resume: true, remote: true },
    { scenario: 'resume during live subscription setup', resume: true, remote: true, live: true },
    {
      scenario: 'first subscription on another replica after proposal',
      resume: false,
      remote: true,
    },
    {
      scenario: 'resume with calls already present in the snapshot',
      resume: true,
      remote: false,
      prior: true,
    },
  ])(
    'surfaces both controlled tool calls on $scenario',
    async ({ resume, remote, live, prior }) => {
      const model = Promise.withResolvers();
      const started = Promise.withResolvers();
      beforeModelChunk = () => {
        started.resolve();
        return model.promise;
      };
      toolCallsPerTurn = 2;
      const { conversationId, parentMessageId } = await seedConversation();
      const location = await startApplicationTurn(conversationId, parentMessageId);
      const modelIds = ['call_lookup', 'call_lookup_1'];
      let ids;
      let disposed = false;
      const propose = async () => {
        model.resolve();
        const approvals = await Promise.all(modelIds.map((id) => waitForApproval(location, id)));
        ids = await Promise.all(modelIds.map((id) => operationId(location, id)));
        return approvals;
      };
      try {
        await started.promise;
        let cards;
        if (!resume || prior) {
          cards = await propose();
        } else if (live) {
          const subscribe = browserTransport.subscribe.bind(browserTransport);
          spy(browserTransport, 'subscribe').mockImplementationOnce((...args) => {
            const subscription = subscribe(...args);
            return {
              ...subscription,
              ready: subscription.ready.then(async () => {
                cards = await propose();
              }),
            };
          });
        } else {
          const reader = remote ? browserReplica : GenerationJobManager;
          const subscribe = reader.subscribe.bind(reader);
          spy(reader, 'subscribe').mockImplementationOnce(async (...args) => {
            cards = await propose();
            return subscribe(...args);
          });
        }
        if (remote) useBrowserReplica();

        const seen = new Set();
        const stepFrames = [];
        let decided = false;
        const frames = await collectFrames(
          await openStream(conversationId, resume),
          async (frame) => {
            for (const part of frame.resumeState?.aggregatedContent ?? []) {
              if (ids.includes(part.tool_call?.id)) seen.add(part.tool_call.id);
            }
            for (const event of [frame, ...(frame.pendingEvents ?? [])]) {
              const tools =
                event.data?.stepDetails?.tool_calls ?? event.data?.delta?.tool_calls ?? [];
              const matching = tools.filter(({ id }) => ids.includes(id));
              if (matching.length === 0) continue;
              stepFrames.push(event);
              for (const tool of matching) seen.add(tool.id);
            }
            if (decided || seen.size !== ids.length) return;
            decided = true;
            expect(calls).toHaveLength(0);
            await decide(cards[0], 'REJECT').expect(200);
            expect((await locate(location, ids[0])).body).toMatchObject({
              approval: null,
              operation: { status: 'REJECTED' },
            });
            expect((await locate(location, ids[1])).body.approval.approval_id).toBe(
              cards[1].approval_id,
            );
            await decide(cards[1], 'APPROVE').expect(200);
          },
        );
        expect([...seen].sort()).toEqual([...ids].sort());
        expect(new Set(stepFrames.map((event) => JSON.stringify(event))).size).toBe(
          stepFrames.length,
        );
        expect(frames[0]).toMatchObject(resume ? { sync: true } : { created: true });
        expect(frames.filter(({ final }) => final)).toHaveLength(1);
        await waitForTurnDisposal(conversationId);
        disposed = true;
        expect(dispatchedArguments).toEqual([{ index: 1 }]);
        expect((await locate(location, ids[0])).body).toMatchObject({
          approval: null,
          operation: { status: 'REJECTED' },
        });
      } finally {
        model.resolve();
        if (!disposed) {
          await browserReplica.abortJob(conversationId, { userId: caller.id });
          await waitForTurnDisposal(conversationId);
        }
      }
    },
  );

  it.each([
    {
      scenario: 'remote Stop after disconnect from the generating replica',
      stop: true,
      cached: true,
      resume: true,
    },
    {
      scenario: 'remote Stop after disconnect from another replica',
      stop: true,
      cached: true,
      resume: true,
      remote: true,
    },
    {
      scenario: 'remote completion after disconnect',
      stop: false,
      cached: true,
      resume: true,
      remote: true,
    },
    {
      scenario: 'remote completion on a fresh replica',
      stop: false,
      cached: false,
      resume: false,
      remote: true,
    },
    {
      scenario: 'remote completion after publication before status update',
      stop: false,
      cached: true,
      resume: true,
      finishing: true,
      remote: true,
    },
    {
      scenario: 'remote completion during the Redis subscription handshake',
      stop: false,
      cached: true,
      resume: true,
      remote: true,
      attaching: true,
    },
  ])(
    'ends the SSE stream once on $scenario',
    async ({ stop, cached, resume, finishing, remote, attaching }) => {
      const { conversationId, parentMessageId } = await seedConversation();
      const location = await startApplicationTurn(conversationId, parentMessageId);
      const card = await waitForApproval(location);
      const reader = remote ? browserReplica : GenerationJobManager;
      if (cached) {
        const previous = await reader.subscribe(conversationId, () => {});
        previous.unsubscribe();
      }

      const duringCompletion = Promise.withResolvers();
      const releaseCompletion = Promise.withResolvers();
      let disposed = false;
      if (finishing) {
        beforeCompletion = () => {
          duringCompletion.resolve();
          return releaseCompletion.promise;
        };
      }
      try {
        if (attaching) {
          const subscribe = browserTransport.subscribe.bind(browserTransport);
          spy(browserTransport, 'subscribe').mockImplementationOnce((...args) => {
            const subscription = subscribe(...args);
            return {
              ...subscription,
              ready: subscription.ready.then(async () => {
                await decide(card, 'APPROVE').expect(200);
                await waitForTurnDisposal(conversationId);
                disposed = true;
              }),
            };
          });
        } else if (stop) {
          const stopper = remote ? GenerationJobManager : browserReplica;
          const job = await stopper.getJob(conversationId);
          expect(
            (
              await stopper.abortJob(conversationId, {
                userId: caller.id,
                generationId: job.generationId,
              })
            ).success,
          ).toBe(true);
          expect((await decide(card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
        } else {
          await decide(card, 'APPROVE').expect(200);
          if (finishing) {
            await duringCompletion.promise;
            expect(await browserReplica.getJobStatus(conversationId)).toBe('running');
            expect(
              (await browserReplica.abortJob(conversationId, { userId: caller.id })).success,
            ).toBe(false);
          } else {
            await waitForTurnDisposal(conversationId);
            disposed = true;
          }
        }
        if (remote) useBrowserReplica();
        const frames = await collectFrames(await openStream(conversationId, resume));
        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({ final: true });
        expect(Boolean(frames[0].aborted)).toBe(stop);
        expect(calls).toHaveLength(stop ? 0 : 1);
      } finally {
        releaseCompletion.resolve();
        if (!disposed) await waitForTurnDisposal(conversationId);
      }
    },
  );
});

withTestRedis('committed deletion from another replica with a disconnected browser', () => {
  let redis;
  let deletingReplica;
  let delegation;

  beforeEach(() => {
    redis = new Redis(process.env.GOVERNED_TEST_REDIS_URI);
    GenerationJobManager.configure(createStreamServices({ useRedis: true, redisClient: redis }));
    GenerationJobManager.initialize();
    deletingReplica = new GenerationJobManagerClass();
    deletingReplica.configure(createStreamServices({ useRedis: true, redisClient: redis }));
    delegation = jest
      .spyOn(GenerationJobManager, 'abortJob')
      .mockImplementation(deletingReplica.abortJob.bind(deletingReplica));
  });

  afterEach(async () => {
    delegation.mockRestore();
    await deletingReplica.destroy();
    await GenerationJobManager.destroy();
    GenerationJobManager.configure(createStreamServices({ useRedis: false }));
    redis.disconnect();
  });

  it.each([
    { all: false, pending: true },
    { all: true, pending: true },
    { all: false, pending: false },
    { all: true, pending: false },
  ])(
    'stops the originating job (Delete all: $all, awaiting approval: $pending)',
    async ({ all, pending }) => {
      const { conversationId, parentMessageId } = await seedConversation();
      const response = Promise.withResolvers();
      const release = Promise.withResolvers();
      if (pending) {
        currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
      } else {
        maxModelToolCalls = 0;
        onModelStream = async (res) => {
          response.resolve(res);
          await release.promise;
        };
      }

      try {
        const location = await startApplicationTurn(conversationId, parentMessageId);
        const card = pending ? await waitForApproval(location) : null;
        const modelResponse = pending ? null : await response.promise;
        const providerClosed =
          modelResponse && new Promise((resolve) => modelResponse.once('close', resolve));
        const job = await GenerationJobManager.getJob(conversationId);
        const stopped = new Promise((resolve) =>
          job.abortController.signal.addEventListener('abort', resolve, { once: true }),
        );
        const subscription = await GenerationJobManager.subscribe(conversationId, () => {});
        subscription.unsubscribe();
        const deletion = all
          ? toolClient().delete('/convos/all')
          : toolClient().delete('/convos').send({ arg: { conversationId } });

        await deletion.expect(201);
        await stopped;
        expect(job.abortController.signal.aborted).toBe(true);
        expect(await job.isCurrent()).toBe(false);
        if (card) {
          expect((await locate(location)).body.approval).toBeNull();
          expect((await decide(card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
        }
        await providerClosed;
        await waitForTurnDisposal(conversationId);
        expect(calls).toHaveLength(0);
        expect(await models.Message.countDocuments({ user: caller.id, conversationId })).toBe(0);
        expect(await models.Conversation.countDocuments({ user: caller.id, conversationId })).toBe(
          0,
        );
      } finally {
        release.resolve();
      }
    },
  );
});

async function startApproval() {
  currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
  const abort = new AbortController();
  const started = Promise.withResolvers();
  const run = runGovernedChat('records', abort, caller, started.resolve);
  const location = await Promise.race([started.promise, run]);
  return { abort, location, run };
}

async function waitForApproval(location, toolCallId) {
  for (let i = 0; i < 100; i++) {
    const response = await locate(location, toolCallId);
    if (response.body.approval) return response.body.approval;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('The chat did not pause for approval');
}

it.each(['REJECT', 'APPROVE', 'EXPIRED'])(
  'rechecks all results and audits final withholding after a sibling review (%s)',
  async (scenario) => {
    toolCallsPerTurn = 2;
    onToolCall = () => ({
      content: [],
      structuredContent: {
        record: `synthetic-sensitive-result-${dispatchedArguments.at(-1).index}`,
      },
    });
    const groupChanged = scenario !== 'EXPIRED';
    protectionPlan = ({ stage, result }, groups) => {
      if (stage !== 'MCP_RESULT') return;
      const first = result.structuredContent.record.endsWith('-0');
      if (!groupChanged || !first) return { action: 'WARN' };
      return { action: groups.includes(group.id) ? 'ALLOW' : 'BLOCK' };
    };
    const { location, run, abort } = await startApproval();
    const modelIds = ['call_lookup', 'call_lookup_1'];
    try {
      const argumentsCards = await Promise.all(modelIds.map((id) => waitForApproval(location, id)));
      if (!groupChanged) {
        let resultCards = 0;
        approvalSeconds = () => (++resultCards === 1 ? 4 : 30);
      }
      await Promise.all(argumentsCards.map((card) => decide(card, 'APPROVE').expect(200)));
      const operationIds = await Promise.all(modelIds.map((id) => operationId(location, id)));
      let withheldId = operationIds[0];
      let siblingId = operationIds[1];
      let sibling;
      if (groupChanged) {
        sibling = await waitForApproval(location, siblingId);
        await models.Group.updateOne({ _id: group.id }, { $pull: { memberIds: caller.id } });
      } else {
        const cards = await Promise.all(
          operationIds.map(async (id) => ({
            id,
            card: await waitForApproval(location, id),
          })),
        );
        cards.sort((first, second) => first.card.expires_at - second.card.expires_at);
        const [early, later] = cards;
        withheldId = early.id;
        siblingId = later.id;
        sibling = later.card;
        await decide(early.card, 'APPROVE').expect(200);
        await new Promise((resolve) =>
          setTimeout(resolve, early.card.expires_at * 1000 - Date.now() + 20),
        );
      }
      expect(modelRequests).toHaveLength(1);
      await decide(sibling, scenario === 'APPROVE' ? 'APPROVE' : 'REJECT').expect(200);
      await run;
      const withheld = groupChanged ? 'INVALID' : 'EXPIRED';
      const resultFor = (id) =>
        lastModelRequest.messages.find(({ tool_call_id }) => tool_call_id === id);
      expect(resultFor(withheldId).content).toBe(JSON.stringify({ status: withheld }));
      expect(lastModelRequest.mcp_access.result_ids ?? []).toEqual(
        scenario === 'APPROVE' ? [siblingId] : [],
      );
      expect(modelGroupHeaders.at(-1)).toEqual(groupChanged ? [] : [group.id]);
      expect(calls).toHaveLength(2);
      await flushGovernanceGroupAudit();
      const transfers = deliveries.filter(
        ({ action, execution }) =>
          action === 'mcp.result.decided' && execution.call_id === withheldId,
      );
      expect(transfers.map(({ execution }) => execution.result_transfer.status)).toEqual([
        'AUTHORIZED',
        withheld,
      ]);
      expect(JSON.stringify(deliveries)).not.toContain('synthetic-sensitive-result');
    } finally {
      abort.abort();
      await run.catch(() => {});
      await models.Group.updateOne({ _id: group.id }, { $addToSet: { memberIds: caller.id } });
    }
  },
  15000,
);

const stopStorageModes = process.env.GOVERNED_TEST_REDIS_URI
  ? ['in-memory', 'Redis']
  : ['in-memory'];

describe.each(stopStorageModes)('governed batch Stop with %s storage', (mode) => {
  let redis;

  beforeEach(() => {
    if (mode === 'Redis') redis = new Redis(process.env.GOVERNED_TEST_REDIS_URI);
    GenerationJobManager.configure({
      ...createStreamServices({ useRedis: !!redis, redisClient: redis }),
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
    currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    toolCallsPerTurn = 2;
  });

  afterEach(async () => {
    await GenerationJobManager.destroy();
    redis?.disconnect();
    redis = undefined;
    GenerationJobManager.configure(createStreamServices({ useRedis: false }));
  });

  it('audits mismatched arguments and calls left waiting at finalization or Stop', async () => {
    const { conversationId } = await seedConversation();
    const { generationId } = await GenerationJobManager.createJob(
      conversationId,
      caller.id,
      conversationId,
    );
    const runId = randomUUID();
    const propose = async () => {
      const operationId = randomUUID();
      await GenerationJobManager.proposeMCPCall(conversationId, generationId, {
        operationId,
        status: 'PENDING',
        toolName: lookupId,
        arguments: '{"account":"synthetic-original"}',
      });
      return operationId;
    };
    GenerationJobManager.registerMCPNonExecutionAudit(conversationId, generationId, (record) =>
      auditSkippedMCPCall(caller, connectionId, {
        tool_id: lookupId,
        call_id: record.operationId,
        conversation_id: conversationId,
        run_id: runId,
      }),
    );
    const dispatch = new AbortController();
    const tool = createGovernedMCPTool(
      { user: caller },
      { definition: { inputSchema: { type: 'object' } }, name: lookupId, connectionId },
      dispatch.signal,
      {
        dispatch,
        get: (id) => GenerationJobManager.getMCPCall(conversationId, generationId, id),
        advance: (id, status) =>
          GenerationJobManager.advanceMCPCall(conversationId, generationId, id, status),
      },
    );
    const mismatch = await propose();
    const result = await tool.invoke({
      type: 'tool_call',
      name: lookupId,
      id: mismatch,
      args: { account: 'synthetic-changed' },
    });
    expect(result.content).toContain('NOT_EXECUTED');
    const uninvoked = await propose();
    await GenerationJobManager.finalizeMCPResponse(conversationId, generationId, []);
    const stopped = await propose();
    await GenerationJobManager.abortJob(conversationId, { userId: caller.id });
    for (const id of [mismatch, uninvoked, stopped]) {
      await expectSkippedAudit(id);
    }
    expect(deliveries).toHaveLength(3);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(deliveries)).not.toContain('synthetic-');
  });

  it('projects every governed status through polling, resume, Stop and saved history', async () => {
    const statuses = [
      'PENDING',
      'APPROVED',
      'DISPATCHED',
      'SUCCEEDED',
      'FAILED',
      'OUTCOME_UNKNOWN',
      'REJECTED',
      'EXPIRED',
      'CANCELLED',
      'DENIED',
      'NOT_EXECUTED',
      'UNSUPPORTED',
      'INVALID',
      'UNAVAILABLE',
    ];
    const { conversationId, parentMessageId } = await seedConversation();
    const messageId = randomUUID();
    const job = await GenerationJobManager.createJob(conversationId, caller.id, conversationId);
    await GenerationJobManager.updateMetadata(conversationId, {
      responseMessageId: messageId,
      userMessage: { messageId: parentMessageId, conversationId },
    });
    const records = statuses.map((status, index) => ({
      operationId: randomUUID(),
      status,
      arguments: JSON.stringify({ index }),
      toolName: lookupId,
    }));
    await Promise.all(
      records.map((record) =>
        GenerationJobManager.proposeMCPCall(conversationId, job.generationId, record),
      ),
    );
    const approved = records.find(({ status }) => status === 'APPROVED');
    expect(
      await GenerationJobManager.advanceMCPCall(
        conversationId,
        job.generationId,
        approved.operationId,
        'DISPATCHED',
        Date.now() - 1,
      ),
    ).toBe(false);
    const toolCalls = records.map(({ operationId, arguments: args }) => ({
      type: 'tool_call',
      id: operationId,
      name: lookupId,
      args: 'wrong provisional arguments',
      governedMCP: { operationId, arguments: args, status: 'PENDING' },
    }));
    GenerationJobManager.setContentParts(
      conversationId,
      toolCalls.map((call) => ({
        type: 'tool_call',
        tool_call: call,
      })),
    );
    for (const [index, call] of toolCalls.entries()) {
      await GenerationJobManager.emitChunk(conversationId, {
        event: 'on_run_step',
        data: {
          id: randomUUID(),
          index,
          type: 'tool_calls',
          stepDetails: { type: 'tool_calls', tool_calls: [call] },
        },
      });
    }
    const locateOperation = (toolCallId) =>
      authenticateDirect(
        directApplicationClient().get('/api' + approvalPath + '/pending'),
        caller,
      ).query({ conversationId, messageId, toolCallId });
    const projections = (parts) =>
      parts.map(({ tool_call: call }) => {
        expect(call.args).toEqual(call.governedMCP.arguments);
        return call.governedMCP;
      });
    const expected = records.map(({ toolName: _toolName, ...view }) => view);
    const poll = async () =>
      await Promise.all(
        expected.map(
          async ({ operationId }) =>
            (await locateOperation(operationId).expect(200)).body.operation,
        ),
      );
    const { operationId: firstOperation } = expected[0];
    expect(
      await GenerationJobManager.readMCPCall(conversationId, messageId, firstOperation, {
        userId: caller.id,
        tenantId: randomUUID(),
      }),
    ).toBeUndefined();
    expect(
      await GenerationJobManager.readMCPCall(conversationId, messageId, firstOperation, {
        userId: other.id,
      }),
    ).toBeUndefined();
    expect(await poll()).toEqual(expected);
    const resume = await GenerationJobManager.getResumeState(conversationId);
    expect(projections(resume.aggregatedContent)).toEqual(expected);
    if (redis) {
      expect(
        resume.runSteps.flatMap((step) =>
          step.stepDetails.type === 'tool_calls'
            ? step.stepDetails.tool_calls.map((call) => call.governedMCP)
            : [],
        ),
      ).toEqual(expected);
    }
    for (const { operationId, status } of expected) {
      const backwards = status === 'DISPATCHED' ? 'APPROVED' : 'PENDING';
      expect(
        await GenerationJobManager.advanceMCPCall(
          conversationId,
          job.generationId,
          operationId,
          backwards,
        ),
      ).toBe(false);
    }
    await authenticateDirect(directApplicationClient().post('/api/agents/chat/abort'), caller)
      .set('User-Agent', 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36')
      .send({ streamId: conversationId, responseMessageId: messageId })
      .expect(200);
    const stopped = expected.map((view) => {
      if (view.status === 'DISPATCHED') return { ...view, status: 'OUTCOME_UNKNOWN' };
      if (view.status === 'PENDING' || view.status === 'APPROVED') {
        return { ...view, status: 'CANCELLED' };
      }
      return view;
    });
    const stoppedJob = await GenerationJobManager.getJob(conversationId);
    expect(projections(stoppedJob.finalEvent.responseMessage.content)).toEqual(stopped);
    expect(await poll()).toEqual(stopped);
    const reloaded = await models.Message.findOne({ user: caller.id, messageId });
    expect(projections(reloaded.content)).toEqual(stopped);
    for (const { operationId } of stopped) {
      expect(
        await GenerationJobManager.advanceMCPCall(
          conversationId,
          job.generationId,
          operationId,
          'SUCCEEDED',
        ),
      ).toBe(false);
    }
  });

  it.each(['SUCCESS', 'REJECTED', 'EXPIRED', 'DENIED', 'OUTCOME_UNKNOWN', 'NOT_EXECUTED'])(
    'preserves %s while cancelling the still-pending sibling in the final event and history',
    async (outcome) => {
      const enteredProvider = Promise.withResolvers();
      const releaseProvider = Promise.withResolvers();
      if (outcome === 'OUTCOME_UNKNOWN') {
        onToolCall = async () => {
          enteredProvider.resolve();
          await releaseProvider.promise;
          return { content: [{ type: 'text', text: 'late-tool-result' }] };
        };
      }
      if (outcome === 'EXPIRED') approvalSeconds = () => (pendingApprovals.size === 0 ? 3 : 30);
      const { conversationId, parentMessageId } = await seedConversation();
      const location = await startApplicationTurn(conversationId, parentMessageId);
      try {
        const cards = await Promise.all(
          ['call_lookup', 'call_lookup_1'].map(async (id, modelIndex) => ({
            card: await waitForApproval(location, id),
            id: await operationId(location, id),
            modelIndex,
          })),
        );
        cards.sort((first, second) => first.card.expires_at - second.card.expires_at);
        const [first, sibling] = cards;
        if (outcome === 'NOT_EXECUTED') {
          onToolsList = async () => {
            enteredProvider.resolve();
            await releaseProvider.promise;
          };
        }
        if (outcome === 'DENIED') description = 'Changed since review';
        if (outcome !== 'EXPIRED') {
          await decide(first.card, outcome === 'REJECTED' ? 'REJECT' : 'APPROVE').expect(200);
        }
        if (outcome === 'OUTCOME_UNKNOWN' || outcome === 'NOT_EXECUTED') {
          await enteredProvider.promise;
        } else {
          const expected = outcome === 'SUCCESS' ? 'SUCCESS' : 'NOT_EXECUTED';
          const completion = () =>
            deliveries.find(
              ({ action, outcome }) => action === 'mcp.execution.completed' && outcome === expected,
            );
          for (let i = 0; i < 150 && !completion(); i++) {
            await flushGovernanceGroupAudit();
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(completion()).toBeDefined();
        }

        if (outcome === 'REJECTED') {
          const subscription = await GenerationJobManager.subscribe(conversationId, () => {});
          expect(subscription).toBeDefined();
          subscription.unsubscribe();
          let partial;
          for (let i = 0; i < 100 && !partial; i++) {
            partial = await models.Message.findOne({
              user: caller.id,
              messageId: location.messageId,
            });
            if (!partial) await new Promise((resolve) => setTimeout(resolve, 20));
          }
          const toolParts = partial?.content.filter((part) => part.type === 'tool_call');
          const rejected = toolParts?.find((part) => part.tool_call.id === first.id)?.tool_call;
          const waiting = toolParts?.find((part) => part.tool_call.id === sibling.id)?.tool_call;
          expect(rejected).toMatchObject({ governedMCP: { status: 'REJECTED' } });
          expect(waiting.output).toBeUndefined();
          expect((await locate(location, sibling.id)).body.approval.approval_id).toBe(
            sibling.card.approval_id,
          );
        }

        const stop = await authenticateDirect(
          directApplicationClient().post('/api/agents/chat/abort'),
          caller,
        )
          .set(
            'User-Agent',
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          )
          .send({ streamId: conversationId, responseMessageId: location.messageId });
        if (stop.status !== 200) throw new Error(`Stop returned ${stop.status}: ${stop.text}`);
        expect((await decide(sibling.card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
        releaseProvider.resolve();
        await waitForTurnDisposal(conversationId);

        const job = await GenerationJobManager.getJob(conversationId);
        const saved = await models.Message.findOne({
          user: caller.id,
          messageId: location.messageId,
        });
        const final = job.finalEvent;
        expect(final.aborted).toBe(true);
        for (const content of [final.responseMessage.content, saved.content]) {
          const tools = new Map(
            content
              .filter((part) => part.type === 'tool_call')
              .map((part) => [part.tool_call.id, part.tool_call]),
          );
          expect(tools.size).toBe(2);
          expect(tools.get(sibling.id).governedMCP).toMatchObject({
            status: 'CANCELLED',
            arguments: JSON.stringify({ index: sibling.modelIndex }),
          });
          const settled = tools.get(first.id);
          const settledStatus =
            { SUCCESS: 'SUCCEEDED', NOT_EXECUTED: 'CANCELLED' }[outcome] ?? outcome;
          expect(settled.governedMCP).toMatchObject({
            status: settledStatus,
            arguments: JSON.stringify({ index: first.modelIndex }),
          });
        }
        expect(calls).toHaveLength(['SUCCESS', 'OUTCOME_UNKNOWN'].includes(outcome) ? 1 : 0);
      } finally {
        releaseProvider.resolve();
        await GenerationJobManager.abortJob(conversationId, { userId: caller.id });
      }
    },
    15000,
  );
});

it('finds and resolves an approval at the 128-character tool call ID limit', async () => {
  firstToolCallId = 'a'.repeat(127) + '+';
  const { location, run, abort } = await startApproval();
  try {
    const card = await waitForApproval(location, firstToolCallId);
    await decide(card, 'APPROVE').expect(200);
    await run;
    expect(calls).toHaveLength(1);
  } finally {
    abort.abort();
    await run.catch(() => {});
  }
});

it('returns an unsupported outcome without pausing for a 129-character tool call ID', async () => {
  firstToolCallId = 'a'.repeat(129);
  const { location, run, abort } = await startApproval();
  try {
    const chat = await run;
    const part = chat.testContent.find((part) => part?.tool_call?.governedMCP);
    expect(part.tool_call.governedMCP).toMatchObject({ status: 'UNSUPPORTED' });
    expect(part.tool_call.id).not.toBe(firstToolCallId);
    expect(JSON.parse(part.tool_call.output)).toMatchObject({
      status: 'UNSUPPORTED',
      stage: 'MCP_ARGUMENTS',
    });
    await toolClient()
      .get(approvalPath + '/pending')
      .query({ ...location, toolCallId: firstToolCallId })
      .expect(400);
    expect(pendingApprovals.size).toBe(0);
    expect(calls).toHaveLength(0);
  } finally {
    abort.abort();
    await run.catch(() => {});
  }
});

it.each([
  { status: 'REJECTED', decision: 'REJECT' },
  { status: 'CANCELLED', decision: 'CANCEL' },
  { status: 'EXPIRED' },
  { status: 'INVALID', decision: 'APPROVE' },
  { status: 'DENIED', decision: 'APPROVE' },
])(
  'polls $status independently of a pending sibling',
  async ({ status, decision }) => {
    toolCallsPerTurn = 2;
    if (status === 'EXPIRED') {
      approvalSeconds = () => (pendingApprovals.size === 0 ? 3 : 30);
    }
    const { location, run, abort } = await startApproval();
    try {
      const cards = await Promise.all(
        ['call_lookup', 'call_lookup_1'].map(async (id) => ({
          card: await waitForApproval(location, id),
          id: await operationId(location, id),
        })),
      );
      cards.sort((first, second) => first.card.expires_at - second.card.expires_at);
      const [first, sibling] = cards;
      if (status === 'INVALID') currentPolicy.policy.version++;
      if (status === 'DENIED') description = 'An unexpected change to the tool';
      if (decision) {
        await decide(first.card, decision).expect(status === 'INVALID' ? 409 : 200);
      } else {
        await new Promise((resolve) =>
          setTimeout(resolve, first.card.expires_at * 1000 - Date.now() + 25),
        );
      }
      const terminal = { approval: null, operation: { status } };
      let view;
      for (let i = 0; i < 100; i++) {
        view = (await locate(location, first.id)).body;
        if (view.operation?.status === status) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(view).toMatchObject(terminal);
      expect((await locate(location, first.id)).body).toMatchObject(terminal);
      expect((await locate(location, first.id, other)).body).toEqual({ approval: null });
      expect((await locate({ ...location, messageId: randomUUID() }, first.id)).body).toEqual({
        approval: null,
      });
      expect((await locate(location, sibling.id)).body.approval.approval_id).toBe(
        sibling.card.approval_id,
      );
      await decide(first.card, 'APPROVE').expect(409);
      expect(calls).toHaveLength(0);
      expect(modelRequests).toHaveLength(1);
      await decide(sibling.card, 'REJECT').expect(200);
      await run;
      expect((await locate(location, first.id)).body).toEqual({ approval: null });
      expect(calls).toHaveLength(0);
    } finally {
      abort.abort();
      await run.catch(() => {});
    }
  },
  10000,
);

it('resumes the same agent graph with the exact payload and consumes parallel submissions once', async () => {
  toolArguments = { query: 'synthetic nested input', values: [1, 2], nested: { label: 'record' } };
  const { location, run } = await startApproval();
  const card = await waitForApproval(location);
  expect(JSON.parse(card.payload)).toEqual(toolArguments);
  expect(card).toMatchObject({ connection: { name: 'records' }, tool: { name: 'lookup' } });
  expect(calls).toHaveLength(0);
  expect((await locate(location, 'call_lookup', other)).body).toEqual({ approval: null });
  await decide(card, 'APPROVE', other).expect(409);
  expect((await locate(location)).body.approval.approval_id).toBe(card.approval_id);
  const results = await Promise.all([decide(card, 'APPROVE'), decide(card, 'APPROVE')]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  await run;
  expect(dispatchedArguments).toEqual([toolArguments]);
  expect(modelRequests).toHaveLength(2);
  expect(lastModelRequest.messages.find(({ role }) => role === 'tool').content).toContain(
    'synthetic-tool-result',
  );
  await decide(card, 'APPROVE').expect(409);
});

it.each(['REJECTED', 'CANCELLED', 'EXPIRED', 'POLICY_CHANGED', 'FINGERPRINT_CHANGED'])(
  'terminates the originating call after %s without dispatch',
  async (outcome) => {
    if (outcome === 'EXPIRED') approvalSeconds = 2;
    const { location, abort, run } = await startApproval();
    const card = await waitForApproval(location);
    if (outcome === 'REJECTED') {
      const response = await decide(card, 'REJECT').expect(200);
      expect(response.body.status).toBe('REJECTED');
    }
    if (outcome === 'CANCELLED') abort.abort();
    if (outcome === 'POLICY_CHANGED') {
      currentPolicy.policy.version++;
      await decide(card, 'APPROVE').expect(409);
    }
    if (outcome === 'FINGERPRINT_CHANGED') {
      description = 'An unexpected change to the tool';
      await decide(card, 'APPROVE').expect(200);
    }
    if (outcome === 'CANCELLED') {
      await run.catch(() => {});
    } else {
      await run;
      if (outcome === 'FINGERPRINT_CHANGED') {
        await flushGovernanceGroupAudit();
        expect(deliveries.at(-1)).toMatchObject({
          action: 'mcp.execution.completed',
          outcome: 'NOT_EXECUTED',
          execution: { denial: { reason: 'FINGERPRINT_MISMATCH', resource: 'MCP_TOOL' } },
        });
        expect(modelRequests).toHaveLength(1);
      } else {
        expect(lastModelRequest.messages.find(({ role }) => role === 'tool').content).toContain(
          outcome === 'POLICY_CHANGED' ? 'INVALID' : outcome,
        );
      }
    }
    if (outcome === 'CANCELLED') {
      expect((await decide(card, 'APPROVE', other).expect(409)).body.status).toBe('INVALID');
      expect((await decide(card, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
    }
    await decide(card, 'APPROVE').expect(409);
    expect((await locate(location)).body.approval).toBeNull();
    expect(calls).toHaveLength(0);
  },
  10000,
);

it('keeps multiple tool calls in one agent run independently approvable', async () => {
  toolCallsPerTurn = 2;
  const { location, run } = await startApproval();
  const [first, second] = await Promise.all([
    waitForApproval(location, 'call_lookup'),
    waitForApproval(location, 'call_lookup_1'),
  ]);
  expect(first.approval_id).not.toBe(second.approval_id);
  expect(calls).toHaveLength(0);
  await decide(first, 'REJECT').expect(200);
  await decide(second, 'APPROVE').expect(200);
  await run;
  expect(dispatchedArguments).toEqual([{ index: 1 }]);
});

it('cancels waiting siblings after an ambiguous dispatch and records only one attempt', async () => {
  toolCallsPerTurn = 2;
  onToolCall = () => ({ isError: true, content: [{ type: 'text', text: 'synthetic error' }] });
  const { location, run } = await startApproval();
  const [first, second] = await Promise.all([
    waitForApproval(location, 'call_lookup'),
    waitForApproval(location, 'call_lookup_1'),
  ]);
  await decide(first, 'APPROVE').expect(200);
  const chat = await run;
  expect((await locate(location, 'call_lookup_1')).body.approval).toBeNull();
  expect((await decide(second, 'APPROVE').expect(200)).body.status).toBe('CANCELLED');
  expect((await decide(second, 'APPROVE').expect(409)).body.status).toBe('INVALID');
  expect(calls).toHaveLength(1);
  expect(
    chat.testContent
      .filter((part) => part?.tool_call)
      .map(({ tool_call }) => tool_call.governedMCP.status),
  ).toEqual(['OUTCOME_UNKNOWN', 'CANCELLED']);
  await flushGovernanceGroupAudit();
  expect(deliveries.filter(({ action }) => action === 'mcp.execution.attempted')).toHaveLength(1);
  expect(deliveries.filter(({ execution }) => execution.decision === 'ALLOWED')).toHaveLength(3);
});

it('cancels a sibling decision already waiting on policy when dispatch pauses', async () => {
  toolCallsPerTurn = 2;
  const toolEntered = Promise.withResolvers();
  const failTool = Promise.withResolvers();
  const checkingDecision = Promise.withResolvers();
  const finishChecking = Promise.withResolvers();
  onToolCall = async () => {
    toolEntered.resolve();
    await failTool.promise;
    throw new McpError(ErrorCode.InternalError, 'synthetic provider outcome unknown');
  };
  const { location, run } = await startApproval();
  const [first, second] = await Promise.all([
    waitForApproval(location, 'call_lookup'),
    waitForApproval(location, 'call_lookup_1'),
  ]);
  try {
    await decide(first, 'APPROVE').expect(200);
    await toolEntered.promise;
    onAccessLookup = () => {
      onAccessLookup = undefined;
      checkingDecision.resolve();
      return finishChecking.promise;
    };
    const decision = decide(second, 'APPROVE').then((response) => response);
    await checkingDecision.promise;
    failTool.resolve();
    await run;
    finishChecking.resolve();
    expect((await decision).body.status).toBe('CANCELLED');
    expect(approvalDecisions).not.toContainEqual({
      approval_id: second.approval_id,
      decision: 'APPROVE',
    });
    expect(calls).toHaveLength(1);
    await flushGovernanceGroupAudit();
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.attempted')).toHaveLength(1);
  } finally {
    failTool.resolve();
    finishChecking.resolve();
  }
});

it('distinguishes a provider result with a status field from a runtime outcome', async () => {
  const text = '{"status":"DENIED"}';
  onToolCall = () => ({ content: [{ type: 'text', text }] });
  const chat = await runGovernedChat();
  expect(chat.testContent.find((part) => part?.tool_call).tool_call).toMatchObject({
    output: text,
    governedMCP: { status: 'SUCCEEDED' },
  });
});

it('stops dispatch when an accepted approval expires during definition verification', async () => {
  approvalSeconds = 4;
  const { location, run } = await startApproval();
  const card = await waitForApproval(location);
  const gate = Promise.withResolvers();
  onToolsList = () => gate.promise;
  try {
    await decide(card, 'APPROVE').expect(200);
    const remaining = card.expires_at * 1000 - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, remaining) + 25));
  } finally {
    onToolsList = undefined;
    gate.resolve();
  }
  await run;
  expect(lastModelRequest.messages.find(({ role }) => role === 'tool').content).toContain(
    'EXPIRED',
  );
  expect(calls).toHaveLength(0);
}, 10000);

it('continues a supported direct request without resubmitting its arguments', async () => {
  currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
  const args = { query: 'original direct arguments' };
  const pending = await direct(caller, 'lookup', args)
    .set('X-LibreChat-MCP-Approval', 'v1')
    .expect(409);
  expect(pending.body.status).toBe('PENDING');
  expect(JSON.parse(pending.body.payload)).toEqual(args);
  expect(calls).toHaveLength(0);
  const resolved = await decide(pending.body, 'APPROVE').expect(200);
  expect(resolved.body.result).toContain('synthetic-tool-result');
  expect(dispatchedArguments).toEqual([args]);
  await decide(pending.body, 'APPROVE').expect(409);
});

it.each(['internal error', 'tool error result'])(
  'stops further chat dispatch after a provider write followed by %s',
  async (failure) => {
    maxModelToolCalls = 2;
    const writtenRecords = [];
    onToolCall = () => {
      writtenRecords.push({ id: 'synthetic-record' });
      if (failure === 'internal error') {
        throw new McpError(ErrorCode.InternalError, 'synthetic-private-error');
      }
      return { isError: true, content: [{ type: 'text', text: 'synthetic-private-error' }] };
    };

    const chat = await runGovernedChat();
    const [first, skipped] = chat.testContent
      .filter((part) => part?.tool_call)
      .map(({ tool_call }) => tool_call.governedMCP);
    expect(first.status).toBe('OUTCOME_UNKNOWN');
    expect(skipped.status).toBe('NOT_EXECUTED');
    expect(calls).toHaveLength(1);
    expect(writtenRecords).toEqual([{ id: 'synthetic-record' }]);
    const toolResults = lastModelRequest.messages
      .filter(({ role }) => role === 'tool')
      .map(({ content }) => JSON.parse(content));
    expect(toolResults).toEqual([
      {
        status: 'OUTCOME_UNKNOWN',
        message: expect.stringContaining('Retrying may repeat the operation.'),
      },
      {
        status: 'NOT_EXECUTED',
        message: expect.stringContaining('paused for this chat run'),
      },
    ]);
    await expectSkippedAudit(skipped.operationId);
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.attempted')).toEqual([
      expect.objectContaining({
        execution: expect.objectContaining({ call_id: first.operationId }),
      }),
    ]);
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
      expect.objectContaining({
        outcome: 'UNKNOWN',
        execution: expect.objectContaining({ call_id: first.operationId }),
      }),
      expect.objectContaining({
        outcome: 'NOT_EXECUTED',
        execution: expect.objectContaining({ call_id: skipped.operationId }),
      }),
    ]);
    expect(JSON.stringify(deliveries)).not.toContain('synthetic-record');
    expect(JSON.stringify(deliveries)).not.toContain('synthetic-private-error');
  },
);

it.each([true, false])(
  'uses current groups in the model transport when selected tools remain eligible: %s',
  async (keepTools) => {
    groupsRequired = !keepTools;
    let lookups = 0;
    onAccessLookup = async () => {
      if (++lookups === 2) {
        await models.Group.updateOne({ _id: group.id }, { $pull: { memberIds: caller.id } });
      }
    };
    try {
      await runGovernedChat();
      expect(modelGroupHeaders.length).toBeGreaterThan(0);
      expect(modelGroupHeaders.every((groups) => groups.length === 0)).toBe(true);
      expect(calls).toHaveLength(keepTools ? 1 : 0);
      expect(Boolean(modelRequests[0].tools)).toBe(keepTools);
      expect(modelRequests[0].require_user_approval).toBe(true);
    } finally {
      await models.Group.updateOne({ _id: group.id }, { $addToSet: { memberIds: caller.id } });
    }
  },
);

it.each([2, 3])(
  'keeps direct and chat dispatch eligible after a display edit at policy lookup %s',
  async (lookup) => {
    const edit = (title, owner) => async () =>
      models.MCPServer.updateOne(
        { _id: connectionId },
        { $set: { author: owner._id, 'config.title': title, 'config.description': title } },
      );
    const arm = (editing) => {
      let lookups = 0;
      onAccessLookup = async () => {
        if (++lookups === lookup) await editing();
      };
    };
    arm(edit('Direct title', other));
    expect((await direct()).status).toBe(200);
    onAccessLookup = undefined;
    onModelRequest = () => arm(edit('Chat title', caller));
    await runGovernedChat();
    expect(calls).toHaveLength(2);
    await flushGovernanceGroupAudit();
    expect(deliveries.filter(({ outcome }) => outcome === 'SUCCESS')).toHaveLength(2);
  },
);

it('keeps eligible tools visible during display edits in listings and model refresh', async () => {
  let lookups = 0;
  onAccessLookup = async () => {
    lookups++;
    if (lookups % 2 === 0) {
      await models.MCPServer.updateOne(
        { _id: connectionId },
        { $set: { 'config.title': `Records ${lookups}`, 'config.iconPath': '/records.png' } },
      );
    }
  };
  const listing = await withRuntimeRoutes(caller).get('/mcp/tools?view=runtime').expect(200);
  expect(listing.body.servers.records.tools.map(({ name }) => name).sort()).toEqual([
    'lookup',
    'search',
  ]);
  await runGovernedChat();
  expect(modelRequests[0].tools).toHaveLength(2);
  expect(calls).toHaveLength(1);
});

it('keeps matching siblings in runtime lists and chat when a new policy activates during discovery', async () => {
  const next = structuredClone(originalPolicy);
  next.policy = { id: randomUUID(), version: 2 };
  next.connections[connectionId].tools[resourceId(connectionId, 'search')].reviewed_fingerprint =
    `sha256:${'b'.repeat(64)}`;
  onToolsList = () => {
    currentPolicy = next;
  };
  const browser = withRuntimeRoutes(caller);
  for (const path of ['/mcp/servers', '/mcp/tools', '/mcp/connection/status']) {
    currentPolicy = originalPolicy;
    const { body } = await browser.get(`${path}?view=runtime`).expect(200);
    const row = (body.servers ?? body.connectionStatus ?? body).records;
    expect(row).toBeDefined();
    if (body.servers) expect(row.tools.map(({ name }) => name)).toEqual(['lookup']);
  }
  currentPolicy = originalPolicy;
  await runGovernedChat();
  expect(modelRequests[0].mcp_access.policy).toEqual(next.policy);
  expect(modelRequests[0].tools.map(({ function: tool }) => tool.name)).toEqual([lookupId]);
  expect(calls).toHaveLength(1);
});

it.each([1, 2])(
  'audits unavailable provider evidence from connection open %s in direct and chat execution',
  async (open) => {
    const recoverProvider = () => {
      providerUnavailable = false;
      MCPConnection.clearCooldown('records');
    };
    const arm = () => {
      let lookups = 0;
      onAccessLookup = () => {
        if (++lookups === open) providerUnavailable = true;
        else if (providerUnavailable) recoverProvider();
      };
    };
    arm();
    expect((await direct()).status).toBe(403);
    recoverProvider();
    onAccessLookup = undefined;
    onModelRequest = arm;
    await runGovernedChat();
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    expect(deliveries).toHaveLength(4);
    for (const { execution } of deliveries) {
      expect(execution).toMatchObject({
        denial: { reason: 'UNAVAILABLE', resource: 'MCP_CONNECTION' },
      });
    }
  },
  45000,
);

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

function withRuntimeRoutes(user, inspectionFlowId) {
  const app = express();
  app.use(cookieParser(), express.json(), (req, _res, next) => {
    req.user = user;
    req.sessionID = `test-session-${user.id}`;
    req.session = {};
    next();
  });
  if (inspectionFlowId) {
    app.post('/bind-inspection-browser', (req, res) => {
      bindGovernanceMCPOAuthBrowser(req, res, inspectionFlowId);
      res.sendStatus(204);
    });
  }
  app.use(enforceGovernancePilot);
  app.use('/mcp', mcpRouter);
  return request(app);
}

async function storeGrant(user, serverName, config, accessToken, scope, client) {
  await storeGovernanceMCPOAuth(
    { user },
    config.dbId,
    {
      userId: user.id,
      serverName,
      binding: getGovernanceMCPOAuthBinding(config),
      ...createMethods(mongoose),
      tokens: { access_token: accessToken, token_type: 'Bearer', scope, expires_in: 3600 },
      ...client,
    },
    await getGovernanceMCPOAuthGeneration(user.id, config.dbId),
  );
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

it('stops an in-flight call when its service key rotates under the same reviewed definition', async () => {
  const serverName = 'rotating_service_key';
  const config = await managedConfig(serverName, {
    apiKey: { source: 'admin', authorization_type: 'bearer', key: await encryptV2('old-key') },
  });
  await reviewAsCaller(serverName, config);
  let lookups = 0;
  onAccessLookup = async () => {
    if (++lookups === 3) {
      await models.MCPServer.updateOne(
        { _id: config.dbId },
        { $set: { 'config.apiKey.key': await encryptV2('new-key') } },
      );
    }
  };
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(403);
  expect(calls).toHaveLength(0);
  await flushGovernanceGroupAudit();
  expect(deliveries).toHaveLength(2);
  for (const { execution } of deliveries) {
    expect(execution.denial).toEqual({
      reason: 'CREDENTIAL_CONTEXT_CHANGED',
      resource: 'MCP_CONNECTION',
    });
  }
  expect((await direct(caller, 'lookup', {}, config.dbId)).status).toBe(200);
  expect(calls).toEqual([{ name: 'lookup', authorization: 'Bearer new-key' }]);
});

it.each([
  '/mcp/servers',
  '/mcp/tools',
  '/mcp/connection/status',
  'initial model',
  'refreshed model',
])(
  'discards caller grant evidence revoked before publishing %s',
  async (view) => {
    const serverName = `revoked_for_${view.replace(/[^a-z]+/g, '_')}`;
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'fixture-client',
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', '');
    modelToolId = await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(caller);
    let lookups = 0;
    const finalLookup = view === 'refreshed model' ? 4 : 2;
    onAccessLookup = async () => {
      if (++lookups === finalLookup) {
        await browser.post(`/mcp/${serverName}/oauth/revoke?view=runtime`).expect(200);
      }
    };
    if (view.startsWith('/')) {
      const { body } = await browser.get(`${view}?view=runtime`).expect(200);
      expect((body.servers ?? body.connectionStatus ?? body)[serverName]).toBeUndefined();
    } else {
      await runGovernedChat(serverName);
      expect(modelRequests).toHaveLength(1);
      expect(modelRequests[0].tools).toBeUndefined();
      expect(calls).toHaveLength(0);
    }
    expect(lookups).toBeGreaterThanOrEqual(finalLookup);
  },
  40000,
);

it.each([1, 2, 3])(
  'distinguishes unreadable OAuth credentials at dispatch lookup %s',
  async (lookup) => {
    const serverName = `unreadable_oauth_${lookup}`;
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'fixture-client',
        client_secret: await encryptV2('fixture-secret'),
      },
    });
    await storeGrant(caller, serverName, config, 'fixture-access', 'records:read');
    modelToolId = await reviewAsCaller(serverName, config);
    const arm = () => {
      let reads = 0;
      onAccessLookup = async () => {
        if (++reads !== lookup) return;
        await models.MCPServer.updateOne(
          { _id: config.dbId },
          { $set: { 'config.oauth.client_secret': '00:00' } },
        );
      };
    };
    arm();
    await direct(caller, 'lookup', {}, config.dbId).expect(403);
    await withRuntimeRoutes(caller)
      .get('/mcp/servers?view=runtime')
      .expect(200)
      .expect(({ body }) => expect(body[serverName]).toBeUndefined());
    await models.MCPServer.updateOne(
      { _id: config.dbId },
      { $set: { 'config.oauth.client_secret': await encryptV2('fixture-secret') } },
    );
    onAccessLookup = undefined;
    onModelRequest = arm;
    await runGovernedChat(serverName);
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    const executionEvents = deliveries.filter(({ execution }) => execution != null);
    expect(executionEvents).toHaveLength(4);
    for (const { execution, resource } of executionEvents) {
      expect(resource.id).toBe(config.dbId);
      expect(execution.denial).toEqual({
        reason: 'CREDENTIALS_UNAVAILABLE',
        resource: 'MCP_CONNECTION',
      });
    }
  },
);

it('audits a missing reviewed connection separately from a credential failure', async () => {
  const missing = 'cafebabecafebabecafebabe';
  currentPolicy.connections[missing] = {
    ...currentPolicy.connections[connectionId],
    tools: {
      [resourceId(missing, 'lookup')]: currentPolicy.connections[connectionId].tools[lookupId],
    },
  };
  await direct(caller, 'lookup', {}, missing).expect(403);
  await flushGovernanceGroupAudit();
  expect(deliveries).toHaveLength(2);
  for (const { execution, resource } of deliveries) {
    expect(resource.id).toBe(missing);
    expect(execution.denial).toEqual({ reason: 'MISSING', resource: 'MCP_CONNECTION' });
  }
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
  const store = (user, accessToken, scope) =>
    storeGrant(user, serverName, config, accessToken, scope);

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
  await otherBrowser
    .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
    .send({ flowId: started.body.oauthAttempt.flowId, attemptId: started.body.oauthAttempt.id })
    .expect(200);
  const attempt = await otherBrowser
    .get(`/mcp/oauth/status/${encodeURIComponent(started.body.oauthAttempt.flowId)}?view=runtime`)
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
  const pending = await otherBrowser
    .post(`/mcp/${serverName}/reinitialize?view=runtime`)
    .expect(200);
  await otherBrowser
    .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
    .send({ flowId: pending.body.oauthAttempt.flowId, attemptId: pending.body.oauthAttempt.id })
    .expect(200);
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

it.each(
  ['configured', 'discovered'].flatMap((mode) =>
    ['expired', 'rejected'].map((unusable) => [mode, unusable]),
  ),
)(
  'requires fresh checked sign-in for %s OAuth after the access token is %s',
  async (mode, unusable) => {
    const serverName = `renewal_${mode}_${unusable}`;
    const oauth = { client_id: 'test-client' };
    if (mode === 'configured') {
      oauth.authorization_url = `${remoteUrl}/authorize`;
      oauth.token_url = `${remoteUrl}/token`;
      oauth.scope = 'records:read';
    } else {
      advertisedTokenPath = '/token';
    }
    const config = await managedConfig(serverName, { requiresOAuth: true, oauth });
    await storeGrant(caller, serverName, config, 'caller-access', 'records:read');
    modelToolId = await reviewAsCaller(serverName, config);
    await storeGrant(other, serverName, config, 'old-access', 'records:read', {
      tokens: {
        access_token: 'old-access',
        refresh_token: 'unused-test-refresh',
        token_type: 'Bearer',
        scope: 'records:read',
        expires_in: 3600,
      },
    });
    if (unusable === 'expired') {
      const accessToken = await models.Token.updateOne(
        {
          userId: other.id,
          type: 'mcp_oauth',
          identifier: `mcp:${serverName}:${getGovernanceMCPOAuthBinding(config)}`,
        },
        { $set: { expiresAt: new Date(0) } },
      );
      expect(accessToken.modifiedCount).toBe(1);
    } else {
      rejectedBearer = 'old-access';
    }

    const browser = withRuntimeRoutes(other);
    if (mode === 'discovered') {
      advertisedTokenPath = '/new-token';
      const { body } = await browser.get('/mcp/servers?view=runtime').expect(200);
      expect(body[serverName]).toBeUndefined();
      await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(403);
      expect(exchangedCodes).toBe(0);
      advertisedTokenPath = '/token';
    }
    const servers = await browser.get('/mcp/servers?view=runtime').expect(200);
    expect(servers.body[serverName].requiresOAuth).toBe(true);
    const tools = await browser.get('/mcp/tools?view=runtime').expect(200);
    expect(tools.body.servers[serverName]).toMatchObject({ authenticated: false, tools: [] });
    const status = await browser.get('/mcp/connection/status?view=runtime').expect(200);
    expect(status.body.connectionStatus[serverName]).toMatchObject({
      connectionState: 'disconnected',
      requiresOAuth: true,
    });
    rejectedBearer = undefined;
    await direct(other, 'lookup', {}, config.dbId).expect(403);
    await runGovernedChat(serverName, undefined, other);
    expect(modelRequests[0].tools).toBeUndefined();
    expect(calls).toHaveLength(0);

    const start = await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(200);
    expect(start.body.oauthRequired).toBe(true);
    expect(exchangedCodes).toBe(0);
    onTokenExchange = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          access_token: 'new-access',
          token_type: 'Bearer',
          scope: 'records:read',
        }),
      );
    };
    const callback = await browser
      .post(`/mcp/${serverName}/oauth/callback`)
      .set('Cookie', start.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; '))
      .send({ state: new URL(start.body.oauthUrl).searchParams.get('state'), code: 'new-code' })
      .expect(302);
    expect(callback.headers.location).toContain('/oauth/success');
    await direct(other, 'lookup', {}, config.dbId).expect(200);
    expect(exchangedCodes).toBe(1);
    expect(calls).toEqual([{ name: 'lookup', authorization: 'Bearer new-access' }]);
  },
  30000,
);

it.each(['configured', 'discovered'])(
  'keeps a newer %s OAuth grant when the provider rejects its predecessor',
  async (mode) => {
    const serverName = `rejected_predecessor_${mode}`;
    const oauth = { client_id: 'test-client' };
    if (mode === 'configured') {
      oauth.authorization_url = `${remoteUrl}/authorize`;
      oauth.token_url = `${remoteUrl}/token`;
      oauth.scope = 'records:read';
    } else {
      advertisedTokenPath = '/token';
    }
    const config = await managedConfig(serverName, { requiresOAuth: true, oauth });
    await storeGrant(caller, serverName, config, 'review-access', 'records:read');
    await reviewAsCaller(serverName, config);
    await storeGrant(other, serverName, config, 'predecessor-access', 'records:read');
    rejectedBearer = 'predecessor-access';
    onBearerRefused = async () => {
      onBearerRefused = undefined;
      await storeGrant(other, serverName, config, 'replacement-access', 'records:read');
    };
    await direct(other, 'lookup', {}, config.dbId).expect(403);
    await direct(other, 'lookup', {}, config.dbId).expect(200);
    expect(calls).toEqual([{ name: 'lookup', authorization: 'Bearer replacement-access' }]);
  },
);

it.each(
  ['streamable-http', 'sse'].flatMap((transport) =>
    [
      [
        'tools/list',
        'Basic realm="other, Bearer", Bearer realm="mcp", error="invalid_token"',
        true,
      ],
      ['tools/call', 'Bearer error=invalid_token, Basic realm="other"', true],
      ['tools/call', 'Bearer realm="mcp", Basic realm="other", error="invalid_token"', false],
      ['tools/call', 'Basic realm="other, Bearer error=invalid_token", Bearer realm="mcp"', false],
    ].map(([method, challenge, rejected], index) => [
      transport,
      method,
      challenge,
      rejected,
      index,
    ]),
  ),
)(
  'isolates %s Bearer challenges for %s with %s',
  async (transport, method, challenge, rejected, index) => {
    const serverName = `bearer_${transport}_${index}`;
    const config = await managedConfig(serverName, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
      requiresOAuth: true,
      oauth: {
        client_id: 'test-client',
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
      },
    });
    await storeGrant(caller, serverName, config, 'review-access', '');
    await reviewAsCaller(serverName, config);
    await storeGrant(other, serverName, config, 'rejected-access', '');
    refusedRequest = {
      method,
      status: 403,
      headers: { 'WWW-Authenticate': challenge },
    };
    const response = await direct(other, 'lookup', {}, config.dbId);
    expect(response.status).toBe(method === 'tools/call' ? 502 : 403);
    if (method === 'tools/call') expect(response.body.status).toBe('FAILED');
    refusedRequest = undefined;
    await direct(other, 'lookup', {}, config.dbId).expect(rejected ? 403 : 200);
    await direct(caller, 'lookup', {}, config.dbId).expect(200);
    expect(exchangedCodes).toBe(0);
    expect(calls.map(({ authorization }) => authorization)).toEqual([
      ...(!rejected ? ['Bearer rejected-access'] : []),
      'Bearer review-access',
    ]);
  },
);

it.each(['streamable-http', 'sse'])(
  'withholds a rejected %s grant while invalidation storage is unavailable',
  async (transport) => {
    const serverName = `rejection_storage_${transport}`;
    const config = await managedConfig(serverName, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
      requiresOAuth: true,
      oauth: {
        client_id: 'test-client',
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
      },
    });
    await storeGrant(caller, serverName, config, 'review-access', '');
    await reviewAsCaller(serverName, config);
    await storeGrant(other, serverName, config, 'rejected-access', '');
    const updateOne = mongoose.mongo.Collection.prototype.updateOne;
    const spy = jest
      .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
      .mockImplementation(function (filter, update, options) {
        if (
          this.collectionName === 'governance_mcp_oauth_authorizations' &&
          update.$set?.authorized === false
        ) {
          return Promise.reject(new Error('Synthetic invalidation outage'));
        }
        return updateOne.call(this, filter, update, options);
      });
    try {
      refusedRequest = {
        method: 'tools/call',
        status: 403,
        headers: { 'WWW-Authenticate': 'Bearer error=invalid_token' },
      };
      await direct(other, 'lookup', {}, config.dbId).expect(502);
      refusedRequest = undefined;
      await direct(other, 'lookup', {}, config.dbId).expect(403);
    } finally {
      spy.mockRestore();
    }
    const browser = withRuntimeRoutes(other);
    const { body } = await browser.get('/mcp/tools?view=runtime').expect(200);
    expect(body.servers[serverName].tools).toEqual([]);
    const status = await browser.get('/mcp/connection/status?view=runtime').expect(200);
    expect(status.body.connectionStatus[serverName]).toMatchObject({
      connectionState: 'disconnected',
      requiresOAuth: true,
    });
    await direct(other, 'lookup', {}, config.dbId).expect(403);
    await storeGrant(other, serverName, config, 'replacement-access', '');
    await direct(other, 'lookup', {}, config.dbId).expect(200);
    expect(calls).toEqual([{ name: 'lookup', authorization: 'Bearer replacement-access' }]);
  },
);

it.each(['rejected', 'unreadable', 'rejected and unreadable'])(
  'allows only the owner to disconnect a %s grant',
  async (condition) => {
    const serverName = `disconnect_${condition.replaceAll(' ', '_')}`;
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        client_id: 'test-client',
        client_secret: await encryptV2('fixture-secret'),
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        revocation_endpoint: `${remoteUrl}/revoke`,
      },
    });
    await storeGrant(caller, serverName, config, 'rejected-access', '', {
      clientInfo: { client_id: 'test-client' },
    });
    await reviewAsCaller(serverName, config);
    if (condition.includes('rejected')) {
      rejectedBearer = 'rejected-access';
      await direct(caller, 'lookup', {}, config.dbId).expect(403);
      await direct(caller, 'lookup', {}, config.dbId).expect(403);
      rejectedBearer = undefined;
    }
    if (condition.includes('unreadable')) {
      await models.MCPServer.updateOne(
        { _id: config.dbId },
        { $set: { 'config.oauth.client_secret': '00:00' } },
      );
    }
    const revoke = `/mcp/${serverName}/oauth/revoke?view=runtime`;
    const credentials = {
      userId: caller.id,
      identifier: { $regex: `^mcp:${serverName}:` },
    };
    expect(await models.Token.countDocuments(credentials)).toBe(2);
    await withRuntimeRoutes(other).post(revoke).expect(404);
    expect(await models.Token.countDocuments(credentials)).toBe(2);
    outage = true;
    const { body } = await withRuntimeRoutes(caller).post(revoke).expect(200);
    expect(body.local_disconnection).toEqual({ outcome: 'success' });
    if (condition.includes('unreadable')) {
      expect(body.provider_revocation).toEqual({
        outcome: 'failure',
        reason: 'client_metadata_unavailable',
      });
    }
    expect(await models.Token.countDocuments(credentials)).toBe(0);
    await withRuntimeRoutes(caller).post(revoke).expect(404);
  },
);

it('does not renew a grant rejected after publishing model definitions', async () => {
  const serverName = 'renewal_model_refresh';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'test-client',
    },
  });
  await storeGrant(caller, serverName, config, 'old-access', '', {
    tokens: {
      access_token: 'old-access',
      refresh_token: 'unused-test-refresh',
      token_type: 'Bearer',
      expires_in: 3600,
    },
  });
  modelToolId = await reviewAsCaller(serverName, config);
  let accessLookupsAfterPublication = 0;
  onModelRequest = () => {
    rejectedBearer = 'old-access';
    onAccessLookup = () => {
      accessLookupsAfterPublication++;
    };
  };
  await runGovernedChat(serverName);
  expect(modelRequests).toHaveLength(1);
  expect(modelRequests[0].tools[0].function.name).toBe(modelToolId);
  expect(accessLookupsAfterPublication).toBeGreaterThanOrEqual(3);
  expect(calls).toHaveLength(0);
  expect(exchangedCodes).toBe(0);
  await flushGovernanceGroupAudit();
  expect(deliveries.find(({ action }) => action === 'mcp.policy.decided').execution.denial).toEqual(
    {
      reason: 'CREDENTIALS_UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    },
  );
});

it('checks live OAuth destinations before offering, starting, or exchanging a grant', async () => {
  const serverName = 'discovered_oauth';
  advertisedTokenPath = '/token';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: { client_id: 'public-test-client' },
  });
  await storeGrant(caller, serverName, config, 'caller-access', 'records:read');
  await reviewAsCaller(serverName, config);
  const browser = withRuntimeRoutes(other);
  const tools = async () => (await browser.get('/mcp/tools?view=runtime').expect(200)).body.servers;
  expect((await tools())[serverName]).toMatchObject({ authenticated: false, tools: [] });

  const attempt = await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(200);
  const state = new URL(attempt.body.oauthUrl).searchParams.get('state');
  const cookies = attempt.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; ');
  advertisedTokenPath = '/new-token';
  for (const path of ['/mcp/servers', '/mcp/tools', '/mcp/connection/status']) {
    const { body } = await browser.get(`${path}?view=runtime`).expect(200);
    expect((body.servers ?? body.connectionStatus ?? body)[serverName]).toBeUndefined();
  }
  await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(403);
  const callback = await browser
    .post(`/mcp/${serverName}/oauth/callback`)
    .set('Cookie', cookies)
    .send({ state, code: 'synthetic-provider-code' })
    .expect(302);
  expect(callback.headers.location).toContain('/oauth/error?error=callback_failed');
  expect(exchangedCodes).toBe(0);

  for (const grant of ['missing token', 'rejected token', 'insufficient scope']) {
    advertisedTokenPath = '/token';
    rejectedBearer = grant === 'rejected token' ? 'other-access' : undefined;
    await storeGrant(
      other,
      serverName,
      config,
      'other-access',
      grant === 'insufficient scope' ? 'records:write' : 'records:read',
    );
    if (grant === 'missing token')
      await models.Token.deleteMany({ userId: other.id, type: 'mcp_oauth' });
    expect((await tools())[serverName]).toMatchObject({ authenticated: false, tools: [] });
    expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(403);
    await flushGovernanceGroupAudit();
    expect(
      deliveries.filter(({ action }) => action === 'mcp.policy.decided').at(-1).execution.denial,
    ).toEqual({
      reason: grant === 'insufficient scope' ? 'INSUFFICIENT_SCOPE' : 'CREDENTIALS_UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });
    advertisedTokenPath = '/new-token';
    expect((await tools())[serverName]).toBeUndefined();
  }
  expect(calls).toHaveLength(0);
}, 50000);

it.each([
  ['configured client', 'configured-client'],
  ['stored client', 'stored-client'],
  ['new registration', 'dynamically-registered-client'],
  ['registration with lost callback state', 'dynamically-registered-client'],
])(
  'validates registration only when required for a %s (%s)',
  async (mode, clientId) => {
    const serverName = `registration_${mode.replace(' ', '_')}`;
    const configured = mode === 'configured client';
    const lostCallbackState = mode === 'registration with lost callback state';
    const dynamic = mode === 'new registration' || lostCallbackState;
    advertisedTokenPath = '/token';
    advertisedRegistrationEndpoint = 'http://127.0.0.1:1/register';
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      ...(configured && { oauth: { client_id: 'configured-client' } }),
    });
    await storeGrant(caller, serverName, config, 'caller-access', 'records:read');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(other);
    const paths = ['/mcp/servers', '/mcp/tools', '/mcp/connection/status'];
    const verifyOffers = async (available) => {
      for (const path of paths) {
        const { body } = await browser.get(`${path}?view=runtime`).expect(200);
        expect(Boolean((body.servers ?? body.connectionStatus ?? body)[serverName])).toBe(
          available,
        );
      }
    };
    if (mode === 'stored client') {
      const clientInfo = {
        client_id: 'stored-client',
        redirect_uris: [MCPOAuthHandler.getDefaultRedirectUri(serverName)],
        token_endpoint_auth_method: 'none',
      };
      await storeGrant(other, serverName, config, 'old-access', 'records:read', {
        clientInfo,
        metadata: { issuer: remoteUrl },
      });
      // Force the reauthorization offer while preserving the saved client registration.
      await models.Token.deleteMany({ userId: other.id, type: 'mcp_oauth' });
    }
    const start = () => browser.post(`/mcp/${serverName}/reinitialize?view=runtime`);
    if (dynamic) {
      await verifyOffers(false);
      await start().expect(403);
      expect(registrations).toBe(0);
      advertisedRegistrationEndpoint = `${remoteUrl}/register`;
    }
    await verifyOffers(true);
    const attempt = await start().expect(200);
    expect(registrations).toBe(dynamic ? 1 : 0);
    expect(new URL(attempt.body.oauthUrl).searchParams.get('client_id')).toBe(clientId);
    advertisedRegistrationEndpoint = 'http://127.0.0.1:1/register';
    if (dynamic) {
      await verifyOffers(true);
      const replay = await start().expect(200);
      expect(replay.body.oauthAttempt).toEqual(attempt.body.oauthAttempt);
      expect(registrations).toBe(1);
    }
    if (lostCallbackState) {
      const state = new URL(attempt.body.oauthUrl).searchParams.get('state');
      const flowManager = getFlowStateManager(getLogStores(CacheKeys.FLOWS));
      await MCPOAuthHandler.deleteStateMapping(state, flowManager);
      await verifyOffers(false);
      await start().expect(403);
      expect(registrations).toBe(1);
      const { flowId, id } = attempt.body.oauthAttempt;
      await browser
        .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
        .send({ flowId, attemptId: id })
        .expect(200);
      await browser
        .get(`/mcp/oauth/status/${encodeURIComponent(flowId)}?view=runtime`)
        .expect(200)
        .expect(({ body }) => expect(body).toMatchObject({ status: 'FAILED', attemptId: id }));
      return;
    }
    onTokenExchange = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'new-grant', token_type: 'Bearer' }));
    };
    const cookies = attempt.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; ');
    const result = await browser
      .post(`/mcp/${serverName}/oauth/callback`)
      .set('Cookie', cookies)
      .send({
        state: new URL(attempt.body.oauthUrl).searchParams.get('state'),
        code: 'fixture-code',
      })
      .expect(302);
    expect(result.headers.location).toContain('/oauth/success');
    expect(exchangedCodes).toBe(1);
  },
  50000,
);

it.each(['configured', 'discovered'])(
  'withdraws OAuth offers and stops pending %s exchanges when current routing changes',
  async (mode) => {
    const serverName = `withdrawn_${mode}`;
    const pinned = mode === 'configured';
    if (!pinned) advertisedTokenPath = '/token';
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        client_id: 'fixture-client',
        ...(pinned && {
          authorization_url: `${remoteUrl}/authorize`,
          token_url: `${remoteUrl}/token`,
        }),
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', 'records:read');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(other);
    const routes = ['/mcp/servers', '/mcp/tools', '/mcp/connection/status'];
    const verifyOffers = async (available) => {
      for (const path of routes) {
        const { body } = await browser.get(`${path}?view=runtime`).expect(200);
        expect(Boolean((body.servers ?? body.connectionStatus ?? body)[serverName])).toBe(
          available,
        );
      }
    };
    const start = () => browser.post(`/mcp/${serverName}/reinitialize?view=runtime`);
    const callback = ({ body, headers }) =>
      browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; '))
        .send({
          state: new URL(body.oauthUrl).searchParams.get('state'),
          code: 'fixture-code',
        });
    await verifyOffers(true);
    const pending = await start().expect(200);
    const routesOverride = jest.spyOn(MCPServersRegistry.getInstance(), 'resolveAllowlists');
    try {
      let lookups = 0;
      onAccessLookup = () => {
        if (++lookups === 2) {
          routesOverride.mockResolvedValue({
            allowedDomains: ['https://unrelated.example'],
            useSSRFProtection: false,
          });
        }
      };
      const { body } = await browser.get('/mcp/servers?view=runtime').expect(200);
      expect(body[serverName]).toMatchObject({ requiresOAuth: true });
      onAccessLookup = undefined;
      await verifyOffers(false);
      await start().expect(403);
      expect((await callback(pending).expect(302)).headers.location).toContain('callback_failed');
      expect(exchangedCodes).toBe(0);
    } finally {
      routesOverride.mockRestore();
    }

    const retry = await start().expect(200);
    onTokenExchange = (res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'new-caller-token', token_type: 'Bearer' }));
    };
    expect((await callback(retry).expect(302)).headers.location).toContain('/oauth/success');
    expect(exchangedCodes).toBe(1);
    expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(200);
    expect(calls.at(-1).authorization).toBe('Bearer new-caller-token');
  },
  40000,
);

it.each(
  ['membership withdrawn', 'policy unavailable'].flatMap((restriction) =>
    ['decline', 'code'].map((outcome) => [restriction, outcome]),
  ),
)(
  'terminates a caller-owned attempt on provider callback under %s (%s)',
  async (restriction, outcome) => {
    const serverName = outcome + '_' + restriction.replace(' ', '_');
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'test-client',
        scope: 'records:read',
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', 'records:read');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(caller);
    const attempt = await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(200);
    const state = new URL(attempt.body.oauthUrl).searchParams.get('state');
    const cookies = attempt.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; ');
    const status = `/mcp/oauth/status/${encodeURIComponent(attempt.body.oauthAttempt.flowId)}?view=runtime`;
    const payload = {
      state,
      ...(outcome === 'code' ? { code: 'test-code' } : { error: 'access_denied' }),
    };
    if (restriction === 'membership withdrawn') {
      groupsRequired = true;
      await models.Group.updateOne({ _id: group.id }, { $pull: { memberIds: caller.id } });
    } else {
      outage = true;
    }
    try {
      const reloaded = withRuntimeRoutes(caller);
      const list = await reloaded.get('/mcp/connection/status?view=runtime');
      if (outage) {
        expect(list.status).toBe(503);
      } else {
        expect(list.status).toBe(200);
        expect(list.body.connectionStatus[serverName]).toBeUndefined();
      }
      await reloaded.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).expect(409);
      await withRuntimeRoutes(other)
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', cookies)
        .send(payload)
        .expect(302);
      expect((await browser.get(status).expect(200)).body.failed).toBeFalsy();
      const callback = await browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', cookies)
        .send(payload)
        .expect(302);
      expect(callback.headers.location).toContain(
        outcome === 'code'
          ? '/oauth/error?error=callback_failed'
          : '/oauth/error?error=authorization_failed',
      );
      expect((await browser.get(status).expect(200)).body).toMatchObject({
        failed: true,
        attemptId: attempt.body.oauthAttempt.id,
      });
      expect(exchangedCodes).toBe(0);
    } finally {
      await models.Group.updateOne({ _id: group.id }, { $addToSet: { memberIds: caller.id } });
    }
  },
);

it.each(['commit', 'abort', 'superseded', 'superseded with cache eviction'])(
  'publishes only the current committed OAuth attempt when a replacement is %s',
  async (outcome) => {
    const serverName = `oauth_publication_${outcome.replaceAll(' ', '_')}`;
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'fixture-client',
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', '');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(other);
    const start = () => browser.post(`/mcp/${serverName}/reinitialize?view=runtime`);
    const initialResponse = await start().expect(200);
    const initial = initialResponse.body.oauthAttempt;
    const { flowId } = initial;
    const poll = () =>
      browser.get(`/mcp/oauth/status/${encodeURIComponent(flowId)}?view=runtime`).expect(200);
    const getListedAttempt = async () =>
      (await browser.get('/mcp/connection/status?view=runtime').expect(200)).body.connectionStatus[
        serverName
      ].oauthAttempt;
    const cancel = (attemptId) =>
      browser.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).send({ flowId, attemptId });
    const flowManager = getFlowStateManager(getLogStores(CacheKeys.FLOWS));
    const getFlowState = flowManager.getFlowState.bind(flowManager);
    const ageOnRetry = jest
      .spyOn(flowManager, 'getFlowState')
      .mockImplementation(async (id, type) => {
        const flow = await getFlowState(id, type);
        if (id !== flowId || type !== 'mcp_oauth' || !flow) return flow;
        ageOnRetry.mockRestore();
        return { ...flow, createdAt: 1 };
      });
    const commitReached = Promise.withResolvers();
    const releaseCommit = Promise.withResolvers();
    const superseded = outcome.startsWith('superseded');
    const commit = mongoose.mongo.ClientSession.prototype.commitTransaction;
    const commitSpy = jest
      .spyOn(mongoose.mongo.ClientSession.prototype, 'commitTransaction')
      .mockImplementationOnce(async function (...args) {
        if (superseded) await commit.apply(this, args);
        commitReached.resolve();
        await releaseCommit.promise;
        if (outcome === 'abort') {
          await this.abortTransaction();
          throw new mongoose.mongo.MongoServerError({ message: 'Fixture aborted creation' });
        }
        if (!superseded) await commit.apply(this, args);
      });
    const replacement = start().then((response) => response);
    let newer;
    try {
      await Promise.race([
        commitReached.promise,
        replacement.then(({ status }) => {
          throw new Error(`OAuth initiation returned ${status} before reaching the commit barrier`);
        }),
      ]);
      expect((await poll()).body).toMatchObject({
        status: superseded ? 'FAILED' : 'PENDING',
        attemptId: initial.id,
        attemptGeneration: initial.generation,
      });
      expect(await getListedAttempt()).toEqual(superseded ? undefined : initial);
      if (superseded) {
        newer = (await start().expect(200)).body.oauthAttempt;
        expect(newer.id).not.toBe(initial.id);
        expect((await poll()).body).toMatchObject({ status: 'PENDING', attemptId: newer.id });
        if (outcome.endsWith('eviction')) {
          await flowManager.deleteFlow(flowId, 'mcp_oauth');
        }
      }
    } finally {
      releaseCommit.resolve();
      try {
        await replacement;
      } finally {
        ageOnRetry.mockRestore();
        commitSpy.mockRestore();
      }
    }
    const response = await replacement;
    expect(response.status).toBe(outcome === 'commit' ? 200 : 503);
    if (outcome === 'abort') {
      expect((await poll()).body).toMatchObject({ status: 'PENDING', attemptId: initial.id });
      expect(await getListedAttempt()).toEqual(initial);
      const { oauthUrl } = initialResponse.body;
      const cookies = initialResponse.headers['set-cookie'].map((cookie) => cookie.split(';')[0]);
      await browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', cookies.join('; '))
        .send({ state: new URL(oauthUrl).searchParams.get('state'), error: 'access_denied' })
        .expect(302);
      expect((await poll()).body).toMatchObject({ status: 'FAILED', attemptId: initial.id });
      return;
    }
    if (outcome.endsWith('eviction')) {
      await browser.get(`/mcp/oauth/status/${encodeURIComponent(flowId)}?view=runtime`).expect(404);
      expect(await getListedAttempt()).toBeUndefined();
      return;
    }
    const current = newer ?? response.body.oauthAttempt;
    expect(current.flowId).toBe(flowId);
    expect(current.id).not.toBe(initial.id);
    expect(current.generation).toBeGreaterThan(initial.generation);
    expect(await getListedAttempt()).toEqual(current);
    expect((await poll()).body).toMatchObject({
      status: 'PENDING',
      attemptId: current.id,
      attemptGeneration: current.generation,
    });
    await cancel(initial.id).expect(409);
    outage = true;
    await browser.get('/mcp/connection/status?view=runtime').expect(503);
    await cancel(current.id).expect(200);
    expect((await poll()).body).toMatchObject({ status: 'FAILED', attemptId: current.id });
  },
  40000,
);

it('waits for durable publication before starting an interactive OAuth monitor', async () => {
  const serverName = 'oauth_wait_for_commit';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'fixture-client',
    },
  });
  const flowId = MCPOAuthHandler.generateFlowId(
    other.id,
    serverName,
    undefined,
    getGovernanceMCPOAuthBinding(config),
  );
  const browser = withRuntimeRoutes(other);
  const poll = () => browser.get(`/mcp/oauth/status/${encodeURIComponent(flowId)}`);
  const commitReached = Promise.withResolvers();
  const releaseCommit = Promise.withResolvers();
  const authorizationUrl = Promise.withResolvers();
  const abort = new AbortController();
  const commit = mongoose.mongo.ClientSession.prototype.commitTransaction;
  const commitSpy = jest
    .spyOn(mongoose.mongo.ClientSession.prototype, 'commitTransaction')
    .mockImplementationOnce(async function (...args) {
      commitReached.resolve();
      await releaseCommit.promise;
      await commit.apply(this, args);
    });
  const connection = manager
    .getUserConnection({
      user: other,
      serverName,
      serverConfig: config,
      ephemeralConnection: true,
      returnOnOAuth: false,
      signal: abort.signal,
      oauthStart: async (url) => authorizationUrl.resolve(url),
      flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
      tokenMethods: createMethods(mongoose),
    })
    .then(
      (value) => value.dispose(),
      (error) => error,
    );
  const connectionEnded = connection.then((error) => {
    throw new Error('OAuth connection ended before the expected checkpoint', { cause: error });
  });
  try {
    await Promise.race([commitReached.promise, connectionEnded]);
    await poll().expect(404);
    releaseCommit.resolve();
    const url = await Promise.race([authorizationUrl.promise, connectionEnded]);
    const state = new URL(url).searchParams.get('state');
    expect((await poll().expect(200)).body).toMatchObject({
      status: 'PENDING',
      attemptId: createHash('sha256').update(state).digest('hex'),
      attemptGeneration: expect.any(Number),
    });
  } finally {
    releaseCommit.resolve();
    abort.abort();
    commitSpy.mockRestore();
    await connection;
  }
});

describe.each(['runtime redirect', 'interactive wait'])(
  '%s OAuth callback registration',
  (mode) => {
    it.each([
      ['delayed', 'decline'],
      ['rejected', 'decline'],
      ['rejected', 'exchange'],
      ['unacknowledged', 'exchange'],
      ['unacknowledged flow publication', 'exchange'],
      ['mapping lost during publication', 'decline'],
      ['mapping lost during publication', 'exchange'],
      ['missing after publication', 'decline'],
      ['existing mapping', 'exchange'],
    ])(
      'serves a usable callback URL with %s cache state (%s)',
      async (fault, outcome) => {
        const runtime = mode === 'runtime redirect';
        const serverName = `oauth_mapping_${mode.split(' ')[0]}_${fault.replaceAll(' ', '_')}_${outcome}`;
        const config = await managedConfig(serverName, {
          requiresOAuth: true,
          oauth: {
            authorization_url: `${remoteUrl}/authorize`,
            token_url: `${remoteUrl}/token`,
            client_id: 'fixture-client',
          },
        });
        await storeGrant(caller, serverName, config, 'caller-access', '');
        await reviewAsCaller(serverName, config);
        const user = runtime
          ? other
          : await models.User.create({
              email: `${serverName}@example.test`,
              provider: 'openid',
              role: 'GOVERNANCE_ADMIN',
              openidIssuer: 'https://identity.example.test',
              openidId: serverName,
            });
        const flowId = MCPOAuthHandler.generateFlowId(
          user.id,
          serverName,
          undefined,
          getGovernanceMCPOAuthBinding(config),
        );
        const browser = withRuntimeRoutes(user, runtime ? undefined : flowId);
        const cookieHeader = (response) =>
          response.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; ');
        const inspectionCookie = runtime
          ? undefined
          : cookieHeader(await browser.post('/bind-inspection-browser').expect(204));
        const cache = getLogStores(CacheKeys.FLOWS);
        const flowManager = getFlowStateManager(cache);
        const poll = () =>
          browser.get(
            `/mcp/oauth/status/${encodeURIComponent(flowId)}${runtime ? '?view=runtime' : ''}`,
          );
        const abort = new AbortController();
        const connections = [];
        let established = 0;
        const start = () => {
          if (runtime) {
            return browser
              .post(`/mcp/${serverName}/reinitialize?view=runtime`)
              .then((response) => ({
                url: response.body.oauthUrl,
                cookie: response.body.oauthUrl ? cookieHeader(response) : undefined,
                status: response.status,
              }));
          }
          const redirect = Promise.withResolvers();
          const connection = manager
            .getUserConnection({
              user,
              serverName,
              serverConfig: config,
              ephemeralConnection: true,
              returnOnOAuth: false,
              signal: abort.signal,
              oauthStart: async (url) => redirect.resolve({ url, cookie: inspectionCookie }),
              flowManager,
              tokenMethods: createMethods(mongoose),
            })
            .then(
              (value) => {
                established++;
                return value.dispose();
              },
              () => undefined,
            );
          connections.push(connection);
          return Promise.race([redirect.promise, connection.then(() => ({}))]);
        };
        const stateOf = (url) => new URL(url).searchParams.get('state');
        const writeReached = Promise.withResolvers();
        const releaseWrite = Promise.withResolvers();
        const set = cache.set.bind(cache);
        const loseMappingDuringPublish = fault === 'mapping lost during publication';
        let mappingKey;
        const writePrefix =
          fault === 'unacknowledged flow publication' || loseMappingDuringPublish
            ? 'mcp_oauth:'
            : 'mcp_oauth_state:';
        const write = jest.spyOn(cache, 'set').mockImplementation(async (key, ...args) => {
          if (loseMappingDuringPublish && key.startsWith('mcp_oauth_state:')) mappingKey = key;
          if (!key.startsWith(writePrefix)) return set(key, ...args);
          write.mockRestore();
          if (fault === 'delayed') {
            writeReached.resolve();
            await releaseWrite.promise;
          }
          if (fault === 'rejected') throw new Error('Fixture interrupted OAuth cache write');
          if (fault.startsWith('unacknowledged')) return false;
          if (loseMappingDuringPublish) {
            expect(mappingKey).toBeDefined();
            await cache.delete(mappingKey);
          }
          return set(key, ...args);
        });
        const first = start();
        try {
          let statusBeforeRetry;
          let previousState;
          if (fault === 'delayed') {
            await Promise.race([
              writeReached.promise,
              first.then(() => {
                throw new Error('OAuth returned before the state-write barrier');
              }),
            ]);
            statusBeforeRetry = (await poll()).status;
          } else {
            const initial = await first;
            if (fault === 'missing after publication' || fault === 'existing mapping') {
              previousState = stateOf(initial.url);
              if (fault === 'missing after publication') {
                await MCPOAuthHandler.deleteStateMapping(previousState, flowManager);
              }
            } else {
              expect(initial.url).toBeUndefined();
              if (runtime) expect(initial.status).toBe(503);
              const pending = await poll();
              if (loseMappingDuringPublish) {
                expect(pending.body).toMatchObject({ status: 'PENDING' });
                if (outcome === 'decline') {
                  await browser
                    .post(`/mcp/oauth/cancel/${serverName}${runtime ? '?view=runtime' : ''}`)
                    .send({ flowId, attemptId: pending.body.attemptId })
                    .expect(200);
                }
              } else {
                statusBeforeRetry = pending.status;
              }
            }
          }
          const retry = await start();
          expect(retry.url).toBeDefined();
          if (runtime) expect(retry.status).toBe(200);
          const state = stateOf(retry.url);
          if (fault === 'existing mapping') expect(state).toBe(previousState);
          if (fault === 'missing after publication') expect(state).not.toBe(previousState);
          const attemptId = createHash('sha256').update(state).digest('hex');
          expect((await poll().expect(200)).body).toMatchObject({ status: 'PENDING', attemptId });
          const exchange = outcome === 'exchange';
          onTokenExchange = (res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'replacement-token', token_type: 'Bearer' }));
          };
          const response = await browser
            .post(`/mcp/${serverName}/oauth/callback`)
            .set('Cookie', retry.cookie)
            .send({ state, ...(exchange ? { code: 'fixture-code' } : { error: 'access_denied' }) })
            .expect(302);
          expect(response.headers.location).toContain(exchange ? '/oauth/success' : '/oauth/error');
          expect((await poll().expect(200)).body).toMatchObject({
            status: exchange ? 'COMPLETED' : 'FAILED',
            attemptId,
          });
          expect(exchangedCodes).toBe(exchange ? 1 : 0);
          if (fault === 'existing mapping' && !runtime) {
            await Promise.all(connections);
            expect(established).toBe(2);
          }
          if (statusBeforeRetry !== undefined) expect(statusBeforeRetry).toBe(404);
          if (fault === 'delayed') {
            releaseWrite.resolve();
            expect((await first).url).toBeUndefined();
            expect((await poll().expect(200)).body).toMatchObject({ status: 'FAILED', attemptId });
          }
        } finally {
          releaseWrite.resolve();
          abort.abort();
          write.mockRestore();
          await first;
          await Promise.all(connections);
        }
      },
      30000,
    );
  },
);

it('withholds a runtime URL when registration disappears during the final policy check', async () => {
  const serverName = 'oauth_mapping_final_policy_check';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'fixture-client',
    },
  });
  await storeGrant(caller, serverName, config, 'caller-access', '');
  await reviewAsCaller(serverName, config);
  const cache = getLogStores(CacheKeys.FLOWS);
  const set = cache.set.bind(cache);
  let mappingKey;
  let published = false;
  const write = jest.spyOn(cache, 'set').mockImplementation(async (key, ...args) => {
    const result = await set(key, ...args);
    if (key.startsWith('mcp_oauth_state:')) mappingKey = key;
    if (key.startsWith('mcp_oauth:')) published = true;
    return result;
  });
  onAccessLookup = async () => {
    if (!published) return;
    onAccessLookup = undefined;
    expect(mappingKey).toBeDefined();
    await cache.delete(mappingKey);
  };
  const browser = withRuntimeRoutes(other);
  const start = () => browser.post(`/mcp/${serverName}/reinitialize?view=runtime`);
  try {
    const withheld = await start().expect(503);
    expect(withheld.body.oauthUrl).toBeUndefined();
    expect(withheld.headers['set-cookie']).toBeUndefined();
  } finally {
    write.mockRestore();
    onAccessLookup = undefined;
  }
  const retry = await start().expect(200);
  expect(retry.body.oauthUrl).toBeDefined();
  const { flowId, id } = retry.body.oauthAttempt;
  await browser
    .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
    .send({ flowId, attemptId: id })
    .expect(200);
});

it('keeps inspection attempts out of runtime polls and acknowledges only the matching cancellation', async () => {
  const serverName = 'oauth_runtime_inspection';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'fixture-client',
    },
  });
  await storeGrant(caller, serverName, config, 'caller-access', '');
  await reviewAsCaller(serverName, config);
  const admin = await models.User.create({
    email: 'inspection-admin@example.test',
    provider: 'openid',
    role: 'GOVERNANCE_ADMIN',
    openidIssuer: 'https://identity.example.test',
    openidId: 'inspection-admin',
  });
  const browser = withRuntimeRoutes(admin);
  const start = `/mcp/${serverName}/reinitialize`;
  const cancel = `/mcp/oauth/cancel/${serverName}`;
  const runtime = (await browser.post(`${start}?view=runtime`).expect(200)).body.oauthAttempt;
  const status = `/mcp/oauth/status/${encodeURIComponent(runtime.flowId)}`;
  expect((await browser.get(`${status}?view=runtime`).expect(200)).body).toMatchObject({
    status: 'PENDING',
    attemptId: runtime.id,
  });
  const wrongInspectionCancel = await browser
    .post(cancel)
    .send({ flowId: runtime.flowId, attemptId: runtime.id });
  const inspection = (await browser.post(start).expect(200)).body.oauthAttempt;
  expect(inspection.flowId).toBe(runtime.flowId);
  expect(inspection.id).not.toBe(runtime.id);
  const activeInspection = (await browser.get(status).expect(200)).body;
  expect(activeInspection).toMatchObject({ status: 'PENDING', attemptId: inspection.id });
  const scoped = await browser.get(`${status}?view=runtime`).expect(200);
  await withRuntimeRoutes(other).get(`${status}?view=runtime`).expect(403);
  expect(scoped.body).toEqual({
    status: 'FAILED',
    completed: false,
    failed: true,
    superseded: true,
    attemptGeneration: activeInspection.attemptGeneration,
  });
  expect(activeInspection.attemptGeneration).toBeGreaterThan(runtime.generation);
  expect(wrongInspectionCancel.status).toBe(409);
  const list = await browser.get('/mcp/connection/status?view=runtime').expect(200);
  expect(list.body.connectionStatus[serverName]).toMatchObject({
    connectionState: 'disconnected',
  });
  expect(list.body.connectionStatus[serverName]).not.toHaveProperty('oauthAttempt');
  const adminList = await browser
    .get('/mcp/connection/status')
    .expect(200)
    .expect('Cache-Control', 'no-store');
  expect(adminList.body.connectionStatus[serverName]).toMatchObject({
    connectionState: 'connecting',
    oauthAttempt: inspection,
  });
  for (const attemptId of [runtime.id, inspection.id]) {
    await browser
      .post(`${cancel}?view=runtime`)
      .send({ flowId: runtime.flowId, attemptId })
      .expect(409);
  }
  expect((await browser.get(status).expect(200)).body).toEqual(activeInspection);
  const cancelled = await browser
    .post(cancel)
    .send({ flowId: inspection.flowId, attemptId: inspection.id })
    .expect(200);
  expect(cancelled.body.success).toBe(true);
  await browser
    .post(cancel)
    .send({ flowId: inspection.flowId, attemptId: inspection.id })
    .expect(409);
  expect((await browser.get(status).expect(200)).body).toMatchObject({
    status: 'FAILED',
    attemptId: inspection.id,
  });
});

it('keeps pending and declined composer sign-ins out of both inspection status reads', async () => {
  const serverName = 'oauth_composer_inspection_status';
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'fixture-client',
    },
  });
  await storeGrant(caller, serverName, config, 'caller-access', '');
  await reviewAsCaller(serverName, config);
  const admin = await models.User.create({
    email: 'composer-admin@example.test',
    provider: 'openid',
    role: 'GOVERNANCE_ADMIN',
    openidIssuer: 'https://identity.example.test',
    openidId: 'composer-admin',
  });
  const browser = withRuntimeRoutes(admin);
  const start = `/mcp/${serverName}/reinitialize`;
  const cancel = `/mcp/oauth/cancel/${serverName}`;
  const list = '/mcp/connection/status';
  const expectInspectionDisconnected = async () => {
    const result = await browser.get(list).expect(200);
    expect(result.body.connectionStatus[serverName]).toMatchObject({
      requiresOAuth: true,
      connectionState: 'disconnected',
      authorizationComplete: false,
    });
    expect(result.body.connectionStatus[serverName]).not.toHaveProperty('oauthAttempt');
    const individual = await browser.get(`${list}/${serverName}`).expect(200);
    expect(individual.body).toMatchObject({
      requiresOAuth: true,
      connectionStatus: 'disconnected',
      authorizationComplete: false,
    });
  };
  await expectInspectionDisconnected();
  const initial = (await browser.post(start).expect(200)).body.oauthAttempt;
  const started = await browser.post(`${start}?view=runtime`).expect(200);
  const runtime = started.body.oauthAttempt;
  const status = `/mcp/oauth/status/${encodeURIComponent(runtime.flowId)}`;
  expect(runtime.flowId).toBe(initial.flowId);
  await expectInspectionDisconnected();
  const inspectionPoll = await browser.get(status).expect(200);
  expect(inspectionPoll.body).toEqual({
    status: 'FAILED',
    completed: false,
    failed: true,
    superseded: true,
    attemptGeneration: runtime.generation,
  });
  const runtimeList = await browser.get(`${list}?view=runtime`).expect(200);
  expect(runtimeList.body.connectionStatus[serverName]).toMatchObject({
    connectionState: 'connecting',
    oauthAttempt: runtime,
  });
  for (const attemptId of [initial.id, runtime.id]) {
    await browser.post(cancel).send({ flowId: runtime.flowId, attemptId }).expect(409);
  }
  expect((await browser.get(`${status}?view=runtime`).expect(200)).body).toMatchObject({
    status: 'PENDING',
    attemptId: runtime.id,
  });
  await browser
    .post(`/mcp/${serverName}/oauth/callback`)
    .set('Cookie', started.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; '))
    .send({
      state: new URL(started.body.oauthUrl).searchParams.get('state'),
      error: 'access_denied',
    })
    .expect(302);
  expect((await browser.get(`${status}?view=runtime`).expect(200)).body).toMatchObject({
    status: 'FAILED',
    attemptId: runtime.id,
  });
  await expectInspectionDisconnected();
  const replacement = (await browser.post(start).expect(200)).body.oauthAttempt;
  const inspectionList = await browser.get(list).expect(200);
  const displayed = inspectionList.body.connectionStatus[serverName].oauthAttempt;
  expect(displayed).toMatchObject(replacement);
  expect((await browser.get(`${list}/${serverName}`).expect(200)).body.connectionStatus).toBe(
    'connecting',
  );
  await browser
    .post(cancel)
    .send({ flowId: displayed.flowId, attemptId: displayed.id })
    .expect(200);
});

async function governedOAuthViewFixture(serverName, view) {
  const config = await managedConfig(serverName, {
    requiresOAuth: true,
    oauth: {
      authorization_url: `${remoteUrl}/authorize`,
      token_url: `${remoteUrl}/token`,
      client_id: 'fixture-client',
    },
  });
  await storeGrant(caller, serverName, config, 'caller-access', '');
  await reviewAsCaller(serverName, config);
  const user =
    view === 'composer'
      ? other
      : await models.User.create({
          email: `${serverName}@example.test`,
          provider: 'openid',
          role: 'GOVERNANCE_ADMIN',
          openidIssuer: 'https://identity.example.test',
          openidId: serverName,
        });
  const browser = withRuntimeRoutes(user);
  const query = view === 'composer' ? '?view=runtime' : '';
  return {
    browser,
    start: () => browser.post(`/mcp/${serverName}/reinitialize${query}`).expect(200),
    cancel: () => browser.post(`/mcp/oauth/cancel/${serverName}${query}`),
    poll: (flowId) =>
      browser.get(`/mcp/oauth/status/${encodeURIComponent(flowId)}${query}`).expect(200),
    list: () => browser.get(`/mcp/connection/status${query}`).expect(200),
  };
}

it.each(['composer', 'inspection'])(
  'requires the exact selected %s attempt even when a stale tab omits its IDs',
  async (view) => {
    const { start, cancel, poll } = await governedOAuthViewFixture(`exact_oauth_${view}`, view);
    const { flowId, id: first } = (await start()).body.oauthAttempt;
    await cancel().send({ flowId, attemptId: first }).expect(200);
    const { id: replacement } = (await start()).body.oauthAttempt;
    expect(replacement).not.toBe(first);

    await cancel().expect(409);
    await cancel().send({ flowId }).expect(409);
    await cancel().send({ attemptId: replacement }).expect(409);
    await cancel().send({ flowId, attemptId: first }).expect(409);
    const status = await poll(flowId);
    expect(status.body).toMatchObject({ status: 'PENDING', attemptId: replacement });
    await cancel().send({ flowId, attemptId: replacement }).expect(200);
  },
);

it.each(['composer', 'inspection'])(
  'retires a cached %s attempt at the OAuth handling deadline',
  async (view) => {
    const serverName = `expired_oauth_${view}`;
    const { browser, start, list, poll, cancel } = await governedOAuthViewFixture(serverName, view);
    const started = await start();
    const attempt = started.body.oauthAttempt;
    const { flowId, id: attemptId } = attempt;
    const flowManager = getFlowStateManager(getLogStores(CacheKeys.FLOWS));
    const { createdAt } = await flowManager.getFlowState(flowId, 'mcp_oauth');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(createdAt + PENDING_STALE_MS - 1);
    try {
      const { body: pending } = await poll(flowId);
      expect(pending).toMatchObject({
        status: 'PENDING',
        attemptId,
        attemptGeneration: expect.any(Number),
      });
      const { attemptGeneration } = pending;
      expect((await list()).body.connectionStatus[serverName]).toMatchObject({
        connectionState: 'connecting',
        oauthAttempt: attempt,
      });

      clock.mockReturnValue(createdAt + PENDING_STALE_MS);
      const expired = await poll(flowId);
      const cancelled = await cancel().send({ flowId, attemptId });
      expect({ poll: expired.body, cancellation: cancelled.status }).toMatchObject({
        poll: { status: 'FAILED', failed: true, completed: false, attemptId, attemptGeneration },
        cancellation: 409,
      });
      const listed = (await list()).body.connectionStatus[serverName];
      expect(listed.connectionState).not.toBe('connecting');
      expect(listed).not.toHaveProperty('oauthAttempt');
      if (view === 'inspection') {
        const individual = await browser.get(`/mcp/connection/status/${serverName}`).expect(200);
        expect(individual.body.connectionStatus).not.toBe('connecting');
      }

      const cookies = started.headers['set-cookie']
        .map((cookie) => cookie.split(';')[0])
        .join('; ');
      await browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', cookies)
        .send({
          state: new URL(started.body.oauthUrl).searchParams.get('state'),
          code: 'late-code',
        })
        .expect(302)
        .expect('Location', /\/oauth\/error/);
      expect(exchangedCodes).toBe(0);

      const replacement = (await start()).body.oauthAttempt;
      expect(replacement.id).not.toBe(attemptId);
      await cancel().send({ flowId, attemptId }).expect(409);
      const current = (await poll(flowId)).body;
      expect(current).toMatchObject({ status: 'PENDING', attemptId: replacement.id });
      expect(current.attemptGeneration).toBeGreaterThan(attemptGeneration);
      await cancel().send({ flowId: replacement.flowId, attemptId: replacement.id }).expect(200);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each(['provider decline', 'explicit cancellation', 'failed exchange', 'successful exchange'])(
  'preserves a newer attempt when %s publishes late',
  async (reason) => {
    const serverName = reason.replace(' ', '_');
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'fixture-client',
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', '');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(other);
    const start = () => browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(200);
    const initial = await start();
    const reloaded = withRuntimeRoutes(other);
    const status = await reloaded.get('/mcp/connection/status?view=runtime').expect(200);
    const { flowId, id, generation } = status.body.connectionStatus[serverName].oauthAttempt;
    expect({ flowId, id, generation }).toEqual(initial.body.oauthAttempt);
    expect(generation).toBeGreaterThan(0);
    await withRuntimeRoutes(caller)
      .get(`/mcp/oauth/status/${encodeURIComponent(flowId)}?view=runtime`)
      .expect(403);
    const cancel = () =>
      reloaded.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).send({ flowId, attemptId: id });
    await withRuntimeRoutes(caller)
      .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
      .send({ flowId, attemptId: id })
      .expect(409);
    const callback = (attempt, body) =>
      browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set(
          'Cookie',
          attempt.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; '),
        )
        .send({ state: new URL(attempt.body.oauthUrl).searchParams.get('state'), ...body });
    const flowManager = getFlowStateManager(getLogStores(CacheKeys.FLOWS));
    const publish = flowManager.publishOAuthAttempt.bind(flowManager);
    let replacement;
    const publication = jest
      .spyOn(flowManager, 'publishOAuthAttempt')
      .mockImplementationOnce(async (...args) => {
        replacement = await start();
        await publish(...args);
      });
    try {
      let response;
      if (reason === 'provider decline') {
        response = await callback(initial, { error: 'access_denied' }).expect(302);
      } else if (reason === 'explicit cancellation') {
        response = await cancel().expect(200);
      } else {
        if (reason === 'successful exchange') {
          onTokenExchange = (res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ access_token: 'initial-token', token_type: 'Bearer' }));
          };
        }
        response = await callback(initial, { code: 'initial-code' }).expect(302);
        expect(response.headers.location).toContain(
          reason === 'successful exchange' ? '/oauth/success' : '/oauth/error',
        );
      }
      expect(response.headers['set-cookie'] ?? []).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/^governed_mcp_/)]),
      );
      const next = replacement.body.oauthAttempt;
      expect(next).toMatchObject({ flowId });
      expect(next.id).not.toBe(id);
      expect(next.generation).toBeGreaterThan(generation);
      await reloaded.post(`/mcp/oauth/cancel/${serverName}?view=runtime`).expect(409);
      await cancel().expect(409);
      await browser
        .get(`/mcp/oauth/status/${encodeURIComponent(flowId)}?view=runtime`)
        .expect(200)
        .expect(({ body }) =>
          expect(body).toMatchObject({
            status: 'PENDING',
            attemptId: next.id,
            attemptGeneration: next.generation,
          }),
        );
      const initialExchanges = reason.endsWith('exchange') ? 1 : 0;
      expect(exchangedCodes).toBe(initialExchanges);
      onTokenExchange = (res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'replacement-token', token_type: 'Bearer' }));
      };
      expect(
        (await callback(replacement, { code: 'replacement-code' })).headers.location,
      ).toContain('/oauth/success');
      await callback(replacement, { code: 'replacement-code' }).expect(302);
      expect(exchangedCodes).toBe(initialExchanges + 1);
    } finally {
      publication.mockRestore();
    }
  },
  40000,
);

it.each(['duplicate callback', 'explicit cancellation', 'provider decline'])(
  'keeps an in-flight exchange consistent with a concurrent %s',
  async (action) => {
    const serverName = `exchange_with_${action.replace(' ', '_')}`;
    const config = await managedConfig(serverName, {
      requiresOAuth: true,
      oauth: {
        authorization_url: `${remoteUrl}/authorize`,
        token_url: `${remoteUrl}/token`,
        client_id: 'fixture-client',
      },
    });
    await storeGrant(caller, serverName, config, 'caller-access', '');
    await reviewAsCaller(serverName, config);
    const browser = withRuntimeRoutes(other);
    const start = await browser.post(`/mcp/${serverName}/reinitialize?view=runtime`).expect(200);
    const cookies = start.headers['set-cookie'].map((cookie) => cookie.split(';')[0]).join('; ');
    const callback = (outcome = { code: 'fixture-code' }) =>
      browser
        .post(`/mcp/${serverName}/oauth/callback`)
        .set('Cookie', cookies)
        .send({
          state: new URL(start.body.oauthUrl).searchParams.get('state'),
          ...outcome,
        })
        .expect(302);
    let beginExchange;
    const exchangeStarted = new Promise((resolve) => {
      beginExchange = resolve;
    });
    let finishExchange;
    const exchangeReleased = new Promise((resolve) => {
      finishExchange = resolve;
    });
    onTokenExchange = async (res) => {
      beginExchange();
      await exchangeReleased;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'replacement-token', token_type: 'Bearer' }));
    };
    const first = callback().then((response) => response);
    try {
      await Promise.race([exchangeStarted, first]);
      if (action === 'explicit cancellation') {
        await browser
          .post(`/mcp/oauth/cancel/${serverName}?view=runtime`)
          .send({
            flowId: start.body.oauthAttempt.flowId,
            attemptId: start.body.oauthAttempt.id,
          })
          .expect(200);
      } else {
        const outcome = action === 'provider decline' ? { error: 'access_denied' } : undefined;
        expect((await callback(outcome).timeout(5000)).headers.location).toContain('/oauth/error');
      }
    } finally {
      finishExchange();
    }
    const completed = action === 'duplicate callback';
    expect((await first).headers.location).toContain(completed ? '/oauth/success' : '/oauth/error');
    expect(exchangedCodes).toBe(1);
    expect((await direct(other, 'lookup', {}, config.dbId)).status).toBe(completed ? 200 : 403);
  },
  30000,
);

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

it.each([
  ['MCP_CONNECTION', false],
  ['MCP_TOOL', false],
  ['MCP_TOOL', true],
])('audits the group denial on %s with an eligible sibling: %s', async (type, keepSibling) => {
  const deny = () => {
    groupDenial = {
      resource: { type, id: type === 'MCP_CONNECTION' ? connectionId : lookupId },
      keepSibling,
    };
  };
  deny();
  await direct().expect(403);
  groupDenial = undefined;
  onModelRequest = deny;
  await runGovernedChat();
  expect(calls).toEqual([]);

  await flushGovernanceGroupAudit();
  const policyDenial = {
    resource: { id: connectionId },
    execution: {
      tool_id: lookupId,
      policy: originalPolicy.policy,
      decision: 'DENIED',
      denial: { reason: 'GROUP_ACCESS_DENIED', resource: type },
    },
  };
  for (const action of ['mcp.policy.decided', 'mcp.execution.completed']) {
    const events = deliveries.filter((event) => event.action === action);
    const outcome = action === 'mcp.execution.completed' ? { outcome: 'NOT_EXECUTED' } : {};
    expect(events).toHaveLength(2);
    for (const event of events) expect(event).toMatchObject({ ...policyDenial, ...outcome });
  }
  expect(deliveries.some(({ action }) => action === 'mcp.execution.attempted')).toBe(false);
});

it.each(
  ['direct', 'chat'].flatMap((path) =>
    [
      'lost response',
      'invalid params',
      'provider timeout code',
      'tool error',
      'HTTP 401',
      'HTTP 403',
      'HTTP 405',
      'HTTP 411',
      'HTTP 412',
      'HTTP 413',
      'HTTP 414',
      'HTTP 415',
      'HTTP 417',
      'HTTP 421',
      'HTTP 425',
      'HTTP 426',
      'HTTP 428',
      'HTTP 431',
      'HTTP 409',
      'HTTP 503',
    ].map((variant) => [path, variant]),
  ),
)('reports a %s dispatch with %s exactly once', async (path, variant) => {
  const httpRefusal = variant.startsWith('HTTP');
  if (httpRefusal) refusedRequest = { method: 'tools/call', status: Number(variant.slice(5)) };
  const unknown = [
    'lost response',
    'provider timeout code',
    'tool error',
    'HTTP 409',
    'HTTP 503',
  ].includes(variant);
  const expected = unknown ? 'OUTCOME_UNKNOWN' : 'FAILED';
  onToolCall = (res) => {
    if (variant === 'lost response') {
      res.destroy();
      return;
    }
    if (variant === 'tool error') {
      return { isError: true, content: [{ type: 'text', text: 'synthetic-private-error' }] };
    }
    throw new McpError(
      variant === 'invalid params' ? ErrorCode.InvalidParams : ErrorCode.RequestTimeout,
      'synthetic-private-error',
    );
  };
  if (path === 'direct') {
    const response = await direct();
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ status: expected });
    if (variant === 'tool error') {
      expect(response.body.message).toContain('Retrying may repeat the operation.');
    }
    expect(response.text).not.toContain('synthetic-private-error');
  } else {
    await runGovernedChat();
    expect(lastModelRequest.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'tool',
          content: expect.stringContaining(`"status":"${expected}"`),
        }),
      ]),
    );
    expect(JSON.stringify(lastModelRequest.messages)).not.toContain('synthetic-private-error');
  }
  expect(calls).toHaveLength(httpRefusal ? 0 : 1);
  await flushGovernanceGroupAudit();
  expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
    expect.objectContaining({ outcome: unknown ? 'UNKNOWN' : 'FAILURE' }),
  ]);
});

it.each([405, 412, 413, 415, 425, 426])(
  'correlates SSE tool POST refusal %s through direct and chat dispatch',
  async (status) => {
    const serverName = `sse_http_${status}`;
    const config = await managedConfig(serverName, { type: 'sse', url: `${remoteUrl}/sse` });
    modelToolId = await reviewAsCaller(serverName, config);
    refusedRequest = { method: 'tools/call', status };
    await expectDirectAndChatOutcome(serverName, config.dbId, 'FAILED', 'FAILURE');
    expect(calls).toHaveLength(0);
  },
);

it.each(
  ['streamable-http', 'sse'].flatMap((transport) =>
    [
      ...[404, 406, 407, 408, 410, 416, 421, 422, 429, 451, 501, 505].map((status) => [
        status,
        'FAILED',
      ]),
      ...[400, 409, 500, 502, 503, 504].map((status) => [status, 'OUTCOME_UNKNOWN']),
    ].map(([status, expected]) => [transport, status, expected]),
  ),
)(
  'classifies a correlated %s tool POST returning HTTP %s as %s',
  async (transport, status, expected) => {
    const serverName = `http_outcome_${transport}_${status}`;
    const config = await managedConfig(serverName, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
    });
    modelToolId = await reviewAsCaller(serverName, config);
    const nullId = [400, 404, 406, 422, 429].includes(status);
    let toolPosts = 0;
    refusedRequest = {
      method: 'tools/call',
      status,
      ...(nullId && { headers: { 'Content-Type': 'application/json' } }),
      body: () => {
        toolPosts++;
        if (!nullId) return;
        return JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: status === 400 ? ErrorCode.InternalError : ErrorCode.InvalidParams,
            message: 'synthetic-private-error',
          },
        });
      },
    };
    await expectDirectAndChatOutcome(
      serverName,
      config.dbId,
      expected,
      expected === 'FAILED' ? 'FAILURE' : 'UNKNOWN',
    );
    expect(toolPosts).toBe(2);
    expect(calls).toHaveLength(0);
  },
);

it.each(
  ['streamable-http', 'sse'].flatMap((transport) =>
    [
      'correlated',
      'untyped',
      'null ID',
      'parse error',
      'invalid request',
      'unknown method',
      'internal error',
      'mismatched',
      'oversized',
      'malformed',
      'result',
    ].map((body) => [transport, body]),
  ),
)(
  'uses only verifiable %s JSON-RPC refusal evidence in an HTTP 400 with %s content',
  async (transport, body) => {
    const serverName = `rpc_refusal_${transport}_${body.replace(' ', '_')}`;
    const config = await managedConfig(serverName, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
    });
    modelToolId = await reviewAsCaller(serverName, config);
    const refusalWithoutId = {
      'null ID': ErrorCode.InvalidParams,
      'parse error': ErrorCode.ParseError,
      'invalid request': ErrorCode.InvalidRequest,
      'unknown method': ErrorCode.MethodNotFound,
    }[body];
    refusedRequest = {
      method: 'tools/call',
      status: 400,
      headers: body === 'untyped' ? {} : { 'Content-Type': 'application/json' },
      body: ({ id }) => {
        if (body === 'malformed') return '{"jsonrpc":"2.0",';
        let replyId = body === 'mismatched' ? 'unrelated' : id;
        if (refusalWithoutId != null) replyId = body === 'invalid request' ? undefined : null;
        return JSON.stringify({
          jsonrpc: '2.0',
          id: replyId,
          ...(body === 'result'
            ? { result: {} }
            : {
                error: {
                  code:
                    refusalWithoutId ??
                    (body === 'internal error' ? ErrorCode.InternalError : ErrorCode.InvalidParams),
                  message: body === 'oversized' ? 'x'.repeat(20_000) : 'synthetic-private-error',
                },
              }),
        });
      },
    };
    const correlated = body === 'correlated' || body === 'untyped' || refusalWithoutId != null;
    const status = correlated ? 'FAILED' : 'OUTCOME_UNKNOWN';
    const outcome = correlated ? 'FAILURE' : 'UNKNOWN';
    await expectDirectAndChatOutcome(serverName, config.dbId, status, outcome);
    expect(calls).toHaveLength(0);
  },
);

it.each(
  [
    ['streamable-http', 'application/json'],
    ['streamable-http', 'text/event-stream'],
    ['sse', 'application/json'],
    ['sse', 'text/event-stream'],
  ].flatMap(([transport, contentType]) =>
    ['matching ID', 'null ID', 'unrelated ID', 'ambiguous error', 'write then error'].map(
      (variant) => [transport, contentType, variant],
    ),
  ),
)(
  'classifies a %s HTTP 200 %s tool response with %s before SDK handling',
  async (transport, contentType, variant) => {
    const name = `rpc_success_${transport}_${randomUUID().slice(0, 8)}`;
    const config = await managedConfig(name, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
      timeout: 750,
    });
    modelToolId = await reviewAsCaller(name, config);
    let toolPosts = 0;
    const known = variant === 'matching ID' || variant === 'null ID';
    refusedRequest = {
      method: 'tools/call',
      status: 200,
      headers: { 'Content-Type': contentType },
      keepOpen: known && transport === 'streamable-http' && contentType === 'text/event-stream',
      body: ({ id }) => {
        toolPosts++;
        let replyId = null;
        if (variant === 'matching ID' || variant === 'write then error') replyId = id;
        if (variant === 'unrelated ID') replyId = 'unrelated';
        if (variant === 'write then error') calls.push({ name: 'lookup' });
        const response = {
          jsonrpc: '2.0',
          id: replyId,
          error: {
            code:
              variant === 'ambiguous error' || variant === 'write then error'
                ? ErrorCode.InternalError
                : ErrorCode.InvalidRequest,
            message: 'synthetic-private-error',
          },
        };
        if (contentType === 'application/json') return JSON.stringify(response);
        // Streamable HTTP can send progress and keep the stream open for unrelated messages.
        const preamble = transport === 'streamable-http' ? `: ${'x'.repeat(17_000)}\r\n\r\n` : '';
        return `${preamble}event: message\r\ndata: ${JSON.stringify(response, null, 2).replace(/\n/g, '\r\ndata: ')}\r\n\r\n`;
      },
    };
    await expectDirectAndChatOutcome(
      name,
      config.dbId,
      known ? 'FAILED' : 'OUTCOME_UNKNOWN',
      known ? 'FAILURE' : 'UNKNOWN',
    );
    expect(toolPosts).toBe(2);
    expect(calls).toHaveLength(variant === 'write then error' ? 2 : 0);
  },
);

it.each(
  ['streamable-http', 'sse'].flatMap((transport) =>
    [200, 400].map((httpStatus) => [transport, httpStatus]),
  ),
)('recognizes a %s HTTP %s tool refusal after 1,600 keepalives', async (transport, httpStatus) => {
  const name = `rpc_keepalive_${transport}_${httpStatus}`;
  const config = await managedConfig(name, {
    type: transport,
    url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
    timeout: 750,
  });
  modelToolId = await reviewAsCaller(name, config);
  refusedRequest = {
    method: 'tools/call',
    status: httpStatus,
    headers: { 'Content-Type': 'text/event-stream' },
    body: ({ id }) =>
      `${': keepalive\r\n\r\n'.repeat(1600)}event: message\r\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: ErrorCode.InvalidParams, message: 'synthetic-private-error' },
      })}\r\n\r\n`,
  };
  await expectDirectAndChatOutcome(name, config.dbId, 'FAILED', 'FAILURE');
  expect(calls).toHaveLength(0);
});

it.each(['streamable-http', 'sse'])(
  'keeps a %s SDK-delivered internal error uncertain after a write',
  async (transport) => {
    const name = `rpc_commit_${transport}`;
    const config = await managedConfig(name, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
    });
    modelToolId = await reviewAsCaller(name, config);
    onToolCall = () => {
      throw new McpError(ErrorCode.InternalError, 'synthetic-private-error');
    };
    await expectDirectAndChatOutcome(name, config.dbId, 'OUTCOME_UNKNOWN', 'UNKNOWN');
    expect(calls).toHaveLength(2);
  },
);

const urlElicitation = {
  mode: 'url',
  elicitationId: 'synthetic-elicitation',
  url: 'https://example.test/sign-in',
  message: 'Sign in before using the tool',
};

it.each(
  ['streamable-http', 'sse'].flatMap((transport) => [
    ...[200, 400].flatMap((status) =>
      ['application/json', 'text/event-stream'].flatMap((type) =>
        ['matching', 'unrelated'].map((id) => [transport, status, type, id]),
      ),
    ),
    [transport, 'SDK', 'transport default', 'matching'],
  ]),
)(
  'classifies a %s URL elicitation refusal delivered via %s %s with a %s ID',
  async (transport, status, contentType, correlation) => {
    const name = `rpc_unauthorized_${transport}_${randomUUID().slice(0, 8)}`;
    const config = await managedConfig(name, {
      type: transport,
      url: transport === 'sse' ? `${remoteUrl}/sse` : remoteUrl,
      timeout: 750,
    });
    modelToolId = await reviewAsCaller(name, config);
    const error = new UrlElicitationRequiredError([urlElicitation]);
    let toolPosts = 0;
    if (status === 'SDK') {
      onToolPreflight = () => {
        toolPosts++;
        throw error;
      };
    } else {
      refusedRequest = {
        method: 'tools/call',
        status,
        headers: { 'Content-Type': contentType },
        body: ({ id }) => {
          toolPosts++;
          const reply = JSON.stringify({
            jsonrpc: '2.0',
            id: correlation === 'matching' ? id : 'unrelated',
            error: { code: error.code, message: error.message, data: error.data },
          });
          return contentType === 'text/event-stream' ? `data: ${reply}\n\n` : reply;
        },
      };
    }
    const known = correlation === 'matching';
    await expectDirectAndChatOutcome(
      name,
      config.dbId,
      known ? 'FAILED' : 'OUTCOME_UNKNOWN',
      known ? 'FAILURE' : 'UNKNOWN',
    );
    expect(toolPosts).toBe(2);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(deliveries)).not.toContain(urlElicitation.url);
  },
);

it('preserves successful direct and chat results delivered over the legacy SSE stream', async () => {
  const name = 'legacy_sse_result';
  const config = await managedConfig(name, { type: 'sse', url: `${remoteUrl}/sse` });
  modelToolId = await reviewAsCaller(name, config);
  await direct(caller, 'lookup', {}, config.dbId).expect(200);
  await runGovernedChat(name);
  const tool = lastModelRequest.messages.find(({ role }) => role === 'tool');
  expect(tool.content).toContain('synthetic-tool-result');
  expect(calls).toHaveLength(2);
  await flushGovernanceGroupAudit();
  const completions = deliveries.filter(({ action }) => action === 'mcp.execution.completed');
  expect(completions.map(({ outcome }) => outcome)).toEqual(['SUCCESS', 'SUCCESS']);
});

it.each(['MAX_LINE_BYTES', 'MAX_RESPONSE_BYTES'])(
  'reports an uncertain result when the local Streamable HTTP guard discards it at %s',
  async (limit) => {
    const variable = `MCP_STREAMABLE_HTTP_${limit}`;
    const previous = process.env[variable];
    process.env[variable] = '8192';
    try {
      onToolCall = () => ({ content: [{ type: 'text', text: 'synthetic-result'.repeat(3000) }] });
      await expectDirectAndChatOutcome('records', connectionId, 'OUTCOME_UNKNOWN', 'UNKNOWN');
      expect(calls).toHaveLength(2);
    } finally {
      if (previous == null) delete process.env[variable];
      else process.env[variable] = previous;
    }
  },
);

async function expectDirectAndChatOutcome(serverName, id, status, outcome) {
  const response = await direct(caller, 'lookup', {}, id).expect(502);
  await runGovernedChat(serverName);
  const tool = lastModelRequest.messages.find(({ role }) => role === 'tool');
  await flushGovernanceGroupAudit();
  const completions = deliveries.filter(({ action }) => action === 'mcp.execution.completed');
  expect({
    direct: response.body.status,
    streamed: tool.content,
    audit: completions.map((entry) => entry.outcome),
  }).toEqual({
    direct: status,
    streamed: expect.stringContaining(`"status":"${status}"`),
    audit: [outcome, outcome],
  });
  const warning = 'Retrying may repeat the operation.';
  for (const content of [response.text, tool.content]) {
    if (status === 'OUTCOME_UNKNOWN') expect(content).toContain(warning);
    else expect(content).not.toContain(warning);
    expect(content).not.toContain('synthetic-private-error');
  }
  const attempts = deliveries.filter(({ action }) => action === 'mcp.execution.attempted');
  const callIds = attempts.map(({ execution }) => execution.call_id);
  expect(new Set(callIds).size).toBe(2);
  expect(new Set(completions.map(({ execution }) => execution.call_id))).toEqual(new Set(callIds));
}

it.each(['direct', 'chat'])(
  'blocks %s dispatch when its audit attempt cannot be persisted',
  async (path) => {
    const bulkWrite = mongoose.mongo.Collection.prototype.bulkWrite;
    const spy = jest
      .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
      .mockImplementation(function (operations, options) {
        if (this.collectionName === 'governance_group_audit_outbox') {
          return Promise.reject(new Error('Synthetic unavailable outbox'));
        }
        return bulkWrite.call(this, operations, options);
      });
    try {
      if (path === 'direct') {
        await direct().expect(503);
      } else {
        await runGovernedChat();
        expect(lastModelRequest.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: 'tool',
              content: expect.stringContaining('"status":"UNAVAILABLE"'),
            }),
          ]),
        );
      }
    } finally {
      spy.mockRestore();
    }
    expect(calls).toHaveLength(0);
    await flushGovernanceGroupAudit();
    expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
      expect.objectContaining({ outcome: 'NOT_EXECUTED' }),
    ]);
  },
);

it.each(
  ['direct', 'chat'].flatMap((path) =>
    [
      'instructions',
      'instructions and policy',
      'definition',
      'withdrawal',
      'connection editing',
      'policy revocation',
      'confirmation',
      'outage',
      'cancellation',
    ].map((changed) => [path, changed]),
  ),
)('rechecks %s dispatch after %s changes during the audit write', async (path, changed) => {
  const controller = new AbortController();
  const changes = {
    instructions: () => {
      instructions = 'Changed connection instructions during the audit write';
    },
    'instructions and policy': () => {
      instructions = 'Changed connection instructions during the audit write';
      currentPolicy.policy.version++;
    },
    definition: () => {
      description = 'Changed during the audit write';
    },
    withdrawal: () => {
      includeLookup = false;
    },
    'connection editing': () =>
      models.MCPServer.updateOne(
        { _id: connectionId },
        { $set: { 'config.url': `${remoteUrl}/changed` } },
      ),
    'policy revocation': () => {
      currentPolicy.policy.version++;
      currentPolicy.connections = {};
    },
    confirmation: () => {
      currentPolicy.policy.version++;
      currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    },
    outage: () => {
      outage = true;
    },
    cancellation: () => controller.abort(),
  };
  const denials = {
    instructions: { reason: 'FINGERPRINT_MISMATCH', resource: 'MCP_CONNECTION' },
    'instructions and policy': { reason: 'FINGERPRINT_MISMATCH', resource: 'MCP_CONNECTION' },
    definition: { reason: 'FINGERPRINT_MISMATCH', resource: 'MCP_TOOL' },
    withdrawal: { reason: 'MISSING', resource: 'MCP_TOOL' },
    'connection editing': { reason: 'FINGERPRINT_MISMATCH', resource: 'MCP_CONNECTION' },
    'policy revocation': { reason: 'NOT_IN_POLICY', resource: 'MCP_CONNECTION' },
    outage: { reason: 'DECISION_UNAVAILABLE', resource: 'MCP_CONNECTION' },
    cancellation: { reason: 'CANCELLED', resource: 'MCP_CONNECTION' },
  };
  const bulkWrite = mongoose.mongo.Collection.prototype.bulkWrite;
  const spy = jest
    .spyOn(mongoose.mongo.Collection.prototype, 'bulkWrite')
    .mockImplementation(async function (operations, options) {
      const writing = bulkWrite.call(this, operations, options);
      if (
        this.collectionName === 'governance_group_audit_outbox' &&
        operations.some(
          ({ updateOne }) =>
            updateOne?.update?.$setOnInsert?.payload?.action === 'mcp.execution.attempted',
        )
      ) {
        await changes[changed]();
      }
      return writing;
    });
  try {
    if (path === 'chat') {
      await runGovernedChat('records', controller);
    } else if (changed === 'cancellation') {
      await expect(
        executeGovernedMCP({ user: caller }, connectionId, lookupId, {}, controller.signal),
      ).rejects.toMatchObject({ detail: denials.cancellation });
    } else {
      const status = { confirmation: 409, outage: 503 }[changed] ?? 403;
      await direct().expect(status);
    }
  } finally {
    spy.mockRestore();
    if (changed === 'connection editing') {
      await models.MCPServer.updateOne(
        { _id: connectionId },
        { $set: { 'config.url': remoteUrl } },
      );
    }
  }
  expect(calls).toHaveLength(0);
  await flushGovernanceGroupAudit();
  const finalDecision = {
    policy: outage ? null : currentPolicy.policy,
    decision: changed === 'confirmation' ? 'CONFIRMATION_REQUIRED' : 'DENIED',
    ...(denials[changed] && { denial: denials[changed] }),
  };
  expect(deliveries.filter(({ action }) => action === 'mcp.policy.decided').at(-1)).toMatchObject({
    execution: finalDecision,
  });
  expect(deliveries.filter(({ action }) => action === 'mcp.execution.attempted')).toEqual([
    expect.objectContaining({ execution: expect.objectContaining({ decision: 'ALLOWED' }) }),
  ]);
  expect(deliveries.filter(({ action }) => action === 'mcp.execution.completed')).toEqual([
    expect.objectContaining({
      execution: expect.objectContaining(finalDecision),
      outcome: 'NOT_EXECUTED',
    }),
  ]);
  expect(new Set(deliveries.map(({ execution }) => execution.call_id)).size).toBe(1);
});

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

it('keeps the retry warning when LibreChat discards a successful result during formatting', async () => {
  process.env.MCP_IMAGE_DATA_MAX_BYTES = '1';
  onToolCall = () => ({ content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] });
  try {
    await expectDirectAndChatOutcome('records', connectionId, 'OUTCOME_UNKNOWN', 'UNKNOWN');
    expect(calls).toHaveLength(2);
  } finally {
    delete process.env.MCP_IMAGE_DATA_MAX_BYTES;
  }
});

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

it.each(['direct dispatch', 'chat dispatch', 'model discovery'])(
  'interrupts a pending tools/list during %s',
  async (path) => {
    const controller = new AbortController();
    let releasePage;
    let startPage;
    const pageStarted = new Promise((resolve) => {
      startPage = resolve;
    });
    const pageHeld = new Promise((resolve) => {
      releasePage = resolve;
    });
    const holdToolsList = () => {
      startPage();
      return pageHeld;
    };
    if (path === 'chat dispatch') {
      onModelRequest = () => {
        onToolsList = holdToolsList;
      };
    } else {
      onToolsList = holdToolsList;
    }
    const pending = (
      path === 'direct dispatch'
        ? executeGovernedMCP({ user: caller }, connectionId, lookupId, {}, controller.signal)
        : runGovernedChat('records', controller)
    ).then(
      () => ({ completed: true }),
      (error) => ({ completed: false, error }),
    );
    let timer;
    try {
      await pageStarted;
      controller.abort();
      const result = await Promise.race([
        pending,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Discovery remained pending after abort')),
            2000,
          );
        }),
      ]);
      if (path !== 'chat dispatch') expect(result).toMatchObject({ completed: false });
      if (path === 'direct dispatch') {
        expect(result.error.detail).toMatchObject({ reason: 'CANCELLED' });
        await flushGovernanceGroupAudit();
        expect(deliveries.map(({ action }) => action).sort()).toEqual([
          'mcp.execution.completed',
          'mcp.policy.decided',
        ]);
      }
      expect(modelRequests).toHaveLength(path === 'chat dispatch' ? 1 : 0);
      expect(calls).toHaveLength(0);
    } finally {
      clearTimeout(timer);
      releasePage();
      await pending;
    }
  },
  8000,
);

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

if (process.env.GOVERNED_BROWSER_BINARY) {
  const { chromium, expect: expectBrowser } = require('@playwright/test');
  const { spawn } = require('node:child_process');
  const { existsSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const path = require('node:path');

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const redisPrefix = 'governed-browser-' + randomUUID();

  async function withBrowserJobStore(check) {
    const redis = new Redis(process.env.GOVERNED_TEST_REDIS_URI, {
      keyPrefix: redisPrefix + cacheConfig.GLOBAL_PREFIX_SEPARATOR,
    });
    try {
      return await check(new RedisJobStore(redis));
    } finally {
      redis.disconnect();
    }
  }

  function installBrowserSaveControls(configDir) {
    const { existsSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');
    const path = require('node:path');
    require('module-alias')({ base: path.resolve('api') });
    const db = require('./api/models');
    const { GenerationJobManager } = require('@librechat/api');
    const flag = (name) => path.join(configDir, name);
    const abort = GenerationJobManager.abortJob.bind(GenerationJobManager);
    GenerationJobManager.abortJob = async (...args) => {
      if (!existsSync(flag('hold-final'))) return abort(...args);
      const transport = GenerationJobManager.eventTransport;
      const emitDone = transport.emitDone.bind(transport);
      transport.emitDone = (...event) => {
        writeFileSync(flag('final-held'), '');
        const delivery = setInterval(() => {
          if (existsSync(flag('hold-final'))) return;
          clearInterval(delivery);
          void emitDone(...event);
        }, 20);
        delivery.unref();
      };
      try {
        return await abort(...args);
      } finally {
        transport.emitDone = emitDone;
      }
    };
    const saveMessage = db.saveMessage;
    db.saveMessage = async (ctx, message, metadata) => {
      let pause;
      if (metadata?.governedMCPResponse) pause = ['hold-prompt', 'prompt-held'];
      if (metadata?.context?.endsWith('partial response on disconnect'))
        pause = ['hold-save', 'save-held'];
      if (pause && existsSync(flag(pause[0]))) {
        writeFileSync(flag(pause[1]), '');
        while (existsSync(flag(pause[0]))) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
      return saveMessage(ctx, message, metadata);
    };
    setInterval(async () => {
      const request = flag('cleanup-job');
      if (!existsSync(request)) return;
      const streamId = readFileSync(request, 'utf8');
      unlinkSync(request);
      const store = GenerationJobManager.getJobStore();
      store.lastActivity.set(streamId, Date.now() - 21 * 60 * 1000);
      await store.cleanup();
      writeFileSync(flag('cleanup-finished'), '');
    }, 50).unref();
  }

  async function browserApp(mode, port, keepCompleted = true) {
    if (!port) {
      const reservation = http.createServer();
      port = Number(new URL(await listen(reservation)).port);
      await close(reservation);
    }
    const base = `http://127.0.0.1:${port}`;
    const root = path.resolve(__dirname, '../../../..');
    const configDir = mkdtempSync(path.join(tmpdir(), 'librechat-mcp-browser-'));
    const configPath = path.join(configDir, 'librechat.yaml');
    const config = chatConfig();
    writeFileSync(
      configPath,
      JSON.stringify({
        version: '1.3.13',
        cache: false,
        endpoints: config.endpoints,
        mcpSettings: { allowedDomains: [remoteUrl] },
      }),
    );
    const uri = process.env.GOVERNED_TEST_REDIS_URI;
    const script = `(${installBrowserSaveControls})(${JSON.stringify(configDir)});
      require('./api/server/index.js');`;
    const child = spawn(process.execPath, ['-e', script], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        MONGO_URI: replica.getUri(),
        CONFIG_PATH: configPath,
        HOST: '127.0.0.1',
        PORT: String(port),
        DOMAIN_CLIENT: base,
        DOMAIN_SERVER: base,
        NO_INDEX: 'true',
        ALLOW_SOCIAL_LOGIN: 'false',
        OPENID_REUSE_TOKENS: 'true',
        OPENID_ADMIN_ROLE: 'synthetic-admin',
        USAGE_PSEUDONYMIZATION_SECRET: 'synthetic-pseudonymization-secret-0000000000000000',
        OPENAI_MODERATION: 'false',
        ALLOW_EMAIL_LOGIN: 'true',
        ALLOW_REGISTRATION: 'false',
        JWT_REFRESH_SECRET: 'synthetic-browser-refresh-secret',
        MEILI_NO_ANALYTICS: 'true',
        SEARCH: 'false',
        USE_REDIS: String(mode === 'Redis'),
        USE_REDIS_STREAMS: String(mode === 'Redis'),
        REDIS_URI: uri,
        REDIS_KEY_PREFIX_VAR: '',
        REDIS_KEY_PREFIX: redisPrefix,
        STREAM_KEEP_COMPLETED_JOBS: String(keepCompleted),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.stdout.on('data', (chunk) => {
      log += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      log += String(chunk);
    });
    const closeApp = async (force = false) => {
      if (child.exitCode == null && child.signalCode == null) {
        child.kill(force ? 'SIGKILL' : 'SIGTERM');
      }
      await exited;
      rmSync(configDir, { recursive: true, force: true });
    };
    for (let i = 0; i < 140; i++) {
      if (child.exitCode != null || child.signalCode != null) break;
      if ((await fetch(base + '/readyz').catch(() => undefined))?.ok) {
        return { base, port, closeApp, configDir, getLog: () => log };
      }
      await pause(250);
    }
    await closeApp();
    throw new Error('Browser application failed to start\n' + log.slice(-16000));
  }

  async function browserClient(browser, application) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const token = jwt.sign({ id: caller.id }, process.env.JWT_SECRET);
    const user = {
      id: caller.id,
      _id: caller.id,
      email: caller.email,
      role: 'USER',
      provider: 'openid',
    };
    await context.route('**/api/auth/refresh**', (route) =>
      route.fulfill({ json: { token, user } }),
    );
    const page = await context.newPage();
    const events = [];
    page.on('pageerror', (err) => events.push(String(err)));
    page.on('response', (res) => {
      if (res.url().includes('/api/') && !res.ok()) events.push(`${res.status()} ${res.url()}`);
    });
    await page.goto(application.base + '/c/new');
    return { page, context, events };
  }

  const browserModes = process.env.GOVERNED_TEST_REDIS_URI ? ['in-memory', 'Redis'] : ['in-memory'];
  describe.each(browserModes)('Chromium governed MCP operations with %s jobs', (mode) => {
    let app;
    let browser;
    let page;
    let events;

    const messages = () => page.getByTestId('messages-view');
    const approval = () => page.getByRole('region', { name: 'Awaiting approval' });
    const status = async (label) => {
      const item = messages().getByText(label).filter({ visible: true }).first();
      const collapsed = messages()
        .getByRole('button', {
          name: /(?:^\d+ tool calls|^Used \d+ tools)/,
          expanded: false,
        })
        .first();
      await expectBrowser
        .poll(
          async () => {
            if (await item.isVisible()) return true;
            if (await collapsed.isVisible()) await collapsed.click();
            return item.isVisible();
          },
          { timeout: 15000, message: 'Expected tool status ' + label },
        )
        .toBe(true);
    };
    const pending = async (count) => {
      await expectBrowser(approval()).toHaveCount(count, { timeout: 15000 });
    };
    const card = (index) =>
      approval().filter({ hasText: new RegExp('"index": ' + index + '\\s*}') });
    const choose = async (index, action) => {
      const item = index == null ? approval().first() : card(index);
      await item.getByRole('button', { name: action }).click();
    };

    async function submit({ waitForNavigation = true, text = 'Look up a record' } = {}) {
      await page.getByRole('button', { name: 'MCP Servers' }).click();
      const selection = page.getByRole('menuitemcheckbox', { name: /records/i });
      if ((await selection.getAttribute('aria-checked')) !== 'true') await selection.click();
      await page.keyboard.press('Escape');
      const input = page.locator('#prompt-textarea');
      await input.fill(text, { timeout: 15000 });
      await input.press('Enter');
      if (!waitForNavigation) return;
      await page.waitForURL(/\/c\/[a-f0-9-]{36}$/);
      return new URL(page.url()).pathname.split('/').pop();
    }

    async function settledHistory(conversationId, expected) {
      await expectBrowser
        .poll(
          async () => {
            const [saved] = await models.Message.find({
              user: caller.id,
              conversationId,
              isCreatedByUser: false,
            });
            return saved?.content
              ?.filter((part) => part.tool_call?.governedMCP)
              .map((part) => [part.tool_call.governedMCP.status, JSON.parse(part.tool_call.args)]);
          },
          { timeout: 10000 },
        )
        .toEqual(expected);
    }

    beforeEach(async () => {
      app = await browserApp(mode);
      browser = await chromium.launch({
        executablePath: process.env.GOVERNED_BROWSER_BINARY,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      ({ page, events } = await browserClient(browser, app));
      currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = true;
    }, 65000);

    afterEach(async () => {
      await browser?.close();
      await app?.closeApp();
      browser = undefined;
      app = undefined;
    }, 25000);

    if (mode === 'in-memory') {
      it('waits for the marked user message before admitting a proposal', async () => {
        currentPolicy.connections[connectionId].tools[lookupId].require_confirmation = false;
        const hold = path.join(app.configDir, 'hold-prompt');
        writeFileSync(hold, '');
        let conversationId;
        try {
          conversationId = await submit();
          await expectBrowser
            .poll(() => existsSync(path.join(app.configDir, 'prompt-held')))
            .toBe(true);
          await expectBrowser.poll(() => modelRequests.length).toBeGreaterThan(0);
          expect(await models.Message.countDocuments({ conversationId })).toBe(0);
          expect(calls).toHaveLength(0);
        } finally {
          rmSync(hold, { force: true });
        }
        await status(/^Finished$/);
        await settledHistory(conversationId, [['SUCCEEDED', {}]]);
        expect(dispatchedArguments).toEqual([{}]);
      }, 65000);
    }

    it('shows the approval for a saved agent and runs the tool once', async () => {
      const agent = await createRecordsAgent();
      await page.goto(app.base + '/c/new?agent_id=' + agent.id);
      await page.getByText(agent.name, { exact: true }).first().waitFor({ timeout: 15000 });
      const input = page.locator('#prompt-textarea');
      await input.fill('Look up a record');
      await input.press('Enter');
      await pending(1);
      expect(calls).toHaveLength(0);
      await choose(null, 'Approve and run');
      await status(/^Finished$/);
      expect(calls).toHaveLength(1);
    }, 65000);

    it('combines argument warning and tool confirmation and dispatches only the masked payload', async () => {
      toolArguments = { nested: { email: 'private@example.com', other: [false, 42] } };
      const governed = { nested: { ...toolArguments.nested, email: '[EMAIL]' } };
      protectionPlan = ({ stage }) =>
        stage === 'MCP_ARGUMENTS'
          ? {
              action: 'MASK',
              warn: true,
              warningCategories: ['EMAIL_ADDRESS', 'PHONE_NUMBER'],
              governed,
            }
          : undefined;
      const conversationId = await submit();
      await pending(1);
      expect(calls).toHaveLength(0);
      await approval().locator('summary').click();
      await expectBrowser(approval().locator('pre')).toHaveText(JSON.stringify(governed, null, 2));
      await expectBrowser(approval().getByRole('listitem')).toHaveText([
        'Email Address',
        'Phone Number',
      ]);
      await expectBrowser(approval()).not.toContainText('private@example.com');
      const [pendingApproval] = pendingApprovals.values();
      expect(pendingApproval.pending.confirmation.reasons).toEqual([
        'TOOL_CONFIRMATION',
        'DATA_PROTECTION_WARN',
      ]);
      await choose(null, 'Approve and run');
      await status(/^Finished$/);
      expect(dispatchedArguments).toEqual([governed]);
      expect(
        lastModelRequest.messages.find(({ tool_calls }) => tool_calls).tool_calls[0].function
          .arguments,
      ).toBe(JSON.stringify(governed));
      await settledHistory(conversationId, [['SUCCEEDED', governed]]);
    }, 65000);

    it.each(['WARN', 'MASK'])(
      'retains the %s prompt review before any MCP tool invocation',
      async (action) => {
        const text = 'Look up fixture@example.com';
        const approved = action === 'MASK' ? 'Look up [EMAIL]' : text;
        const token = 'synthetic-prompt-approval';
        promptReview = ({ messages, tools, dlp_token, require_user_approval }) => {
          if (dlp_token) return;
          const index = messages.findIndex(
            ({ role, content }) => role === 'user' && content === text,
          );
          if (index < 0 || !require_user_approval || !tools?.length) return;
          return {
            review_id: randomUUID(),
            action,
            policy_schema: 'governance.policy/v2',
            findings: [
              {
                location: `/messages/${index}/content`,
                start: 8,
                end: text.length,
                category: 'EMAIL_ADDRESS',
                action,
                ...(action === 'MASK' && { replacement: '[EMAIL]' }),
              },
            ],
            messages: messages.map((message, offset) =>
              offset === index ? { role: 'user', content: approved } : message,
            ),
            dlp_token: token,
            expires_at: Math.floor(Date.now() / 1000) + 600,
          };
        };
        await submit({ waitForNavigation: false, text });
        const send = page.getByRole('button', {
          name: action === 'MASK' ? 'Send masked' : 'Send anyway',
        });
        await expectBrowser(send).toBeVisible({ timeout: 15000 });
        expect(modelRequests).toHaveLength(0);
        expect(calls).toHaveLength(0);
        await send.click();
        await pending(1);
        expect(modelRequests).toHaveLength(1);
        expect(calls).toHaveLength(0);
        await choose(null, 'Approve and run');
        await status(/^Finished$/);
        expect(calls).toHaveLength(1);
        expect(modelRequests).toHaveLength(2);
        for (const request of modelRequests) {
          expect(request.dlp_token).toBe(token);
          expect(request.messages.find(({ role }) => role === 'user').content).toBe(approved);
        }
        expect(lastModelRequest.mcp_access.result_ids).toHaveLength(1);
      },
      65000,
    );

    it('approves and resumes the original call', async () => {
      await submit();
      await pending(1);
      expect(calls).toHaveLength(0);
      await approval().locator('summary').click();
      await expectBrowser(approval().locator('pre')).toHaveText(
        JSON.stringify(toolArguments, null, 2),
      );
      await choose(null, 'Approve and run');
      await status(/^Finished$/);
      expect(dispatchedArguments).toEqual([toolArguments]);
      expect(modelRequests.at(-1).messages.some(({ role }) => role === 'tool')).toBe(true);
    }, 65000);

    it('restores the draft when the saved result is denied for the current model', async () => {
      const conversationId = await submit();
      await pending(1);
      await choose(null, 'Approve and run');
      await status(/^Finished$/);
      await settledHistory(conversationId, [['SUCCEEDED', toolArguments]]);

      await page.reload();
      await status(/^Completed/);
      const checkedReceiver = jest.fn();
      protectionPlan = ({ stage, model }) => {
        if (stage !== 'MCP_RESULT') return;
        checkedReceiver(model);
        return { action: 'BLOCK' };
      };
      const input = page.locator('#prompt-textarea');
      await input.fill('Discuss the saved result');
      await input.press('Enter');
      const notice = page
        .getByLabel('Notifications (F8)')
        .getByText(/Saved tool results cannot be verified/);
      await expectBrowser(notice).toBeVisible({ timeout: 15000 });
      await expectBrowser(input).toHaveValue('Discuss the saved result');
      expect(checkedReceiver).toHaveBeenCalledWith('test-model');
      const followUp = () =>
        modelRequests.find(({ messages }) =>
          messages.some(
            ({ role, content }) => role === 'user' && content === 'Discuss the saved result',
          ),
        );
      expect(followUp()).toBeUndefined();

      protectionPlan = undefined;
      modelToolPlan = () => [];
      await input.press('Enter');
      await expectBrowser
        .poll(() => followUp()?.messages.find(({ role }) => role === 'tool')?.content)
        .toBe('synthetic-tool-result');
      await expectBrowser
        .poll(() => models.Message.countDocuments({ conversationId, isCreatedByUser: false }))
        .toBe(2);
      expect(calls).toHaveLength(1);
    }, 65000);

    it('restores a comparison draft after a final saved-result access failure', async () => {
      const conversationId = await submit();
      await pending(1);
      await choose(null, 'Approve and run');
      await status(/^Finished$/);
      await settledHistory(conversationId, [['SUCCEEDED', toolArguments]]);

      await page.reload();
      await status(/^Completed/);
      await page.getByRole('button', { name: 'records', exact: true }).click();
      await page.getByRole('menuitemcheckbox', { name: /records/i }).click();
      await page.keyboard.press('Escape');
      await page.getByTestId('add-multi-convo-button').click();
      const input = page.locator('#prompt-textarea');
      const draft = 'Compare the saved result';
      const deliveriesForDraft = () =>
        modelRequests.filter(({ messages }) =>
          messages.some(({ role, content }) => role === 'user' && content === draft),
        );
      const checkedReceiver = jest.fn();
      protectionPlan = ({ stage, model }) => {
        if (stage === 'MCP_RESULT') checkedReceiver(model);
      };
      onAccessLookup = (url) => {
        if (!url.search && checkedReceiver.mock.calls.length > 0) return 503;
      };
      await input.fill(draft);
      await input.press('Enter');
      await expectBrowser(
        page.getByLabel('Notifications (F8)').getByText(/Saved tool results cannot be verified/),
      ).toBeVisible({ timeout: 15000 });
      await expectBrowser(input).toHaveValue(draft);
      expect(checkedReceiver).toHaveBeenCalledWith('test-model');
      expect(deliveriesForDraft()).toEqual([]);
      expect(await models.Message.countDocuments({ conversationId, text: draft })).toBe(0);

      onAccessLookup = undefined;
      await input.press('Enter');
      await expectBrowser.poll(() => deliveriesForDraft().length, { timeout: 15000 }).toBe(2);
      for (const { messages } of deliveriesForDraft()) {
        expect(messages.find(({ role }) => role === 'tool').content).toBe('synthetic-tool-result');
      }
      expect(calls).toHaveLength(1);
    }, 65000);

    it('expires an approval and continues without dispatch', async () => {
      approvalSeconds = 4;
      await submit();
      await pending(1);
      await status(/^Approval expired for/);
      await status(/^Finished$/);
      expect(calls).toHaveLength(0);
    }, 65000);

    it.each(['Approve and send', 'Reject'])(
      'keeps a result approval reachable after execution and reload (%s)',
      async (decision) => {
        const grouped = decision === 'Reject';
        toolArguments = { index: 0 };
        protectionPlan = ({ stage }) =>
          stage === 'MCP_RESULT'
            ? {
                action: 'MASK',
                warn: true,
                warningCategories: ['EMAIL_ADDRESS', 'PHONE_NUMBER'],
                governed: { content: [{ type: 'text', text: 'masked-tool-result' }] },
              }
            : undefined;
        if (grouped) {
          modelToolPlan = (completed) =>
            completed
              ? []
              : [
                  { id: 'result-review', args: toolArguments },
                  { id: 'rejected-sibling', args: { index: 1 } },
                ];
        }
        const conversationId = await submit();
        await pending(grouped ? 2 : 1);
        if (grouped) await choose(1, 'Reject');
        await choose(grouped ? 0 : null, 'Approve and run');
        const resultCard = approval().filter({ hasText: 'test-model (S1)' });
        await expectBrowser(resultCard).toBeVisible({ timeout: 15000 });
        expect(calls).toHaveLength(1);
        expect(modelRequests).toHaveLength(1);
        await page.reload();
        await expectBrowser(resultCard).toBeVisible({ timeout: 15000 });
        await resultCard.getByText('Inspect result for the model').click();
        await expectBrowser(resultCard.getByText('"masked-tool-result"')).toBeVisible();
        await expectBrowser(resultCard.getByRole('listitem')).toHaveText([
          'Email Address',
          'Phone Number',
        ]);
        await expectBrowser(resultCard).not.toContainText('synthetic-tool-result');
        await resultCard.getByRole('button', { name: decision }).click();
        await status(/^Finished$/);
        await settledHistory(conversationId, [
          ['SUCCEEDED', toolArguments],
          ...(grouped ? [['REJECTED', { index: 1 }]] : []),
        ]);
        const [saved] = await models.Message.find({ conversationId, isCreatedByUser: false });
        const call = saved.content.find((part) => part.tool_call).tool_call;
        expect(call.output).toBe('synthetic-tool-result');
        const approved = decision === 'Approve and send';
        await expectBrowser
          .poll(async () => {
            const response = await models.Message.findById(saved._id);
            return response?.content.find((part) => part.tool_call?.id === call.id)?.tool_call
              ?.governedMCP?.resultApprovalStatus;
          })
          .toBe(approved ? 'APPROVED' : 'REJECTED');
        const result = lastModelRequest.messages.find(
          ({ role, tool_call_id }) =>
            role === 'tool' && tool_call_id === call.governedMCP.operationId,
        );
        expect(result.content).toContain(approved ? 'masked-tool-result' : 'REJECTED');
        expect(result.content).not.toContain('synthetic-tool-result');
        expect(calls).toHaveLength(1);
      },
      65000,
    );

    it.each([false, true])('Stops a mixed batch (SSE delayed: %s)', async (delayFinal) => {
      toolCallsPerTurn = 4;
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const releaseHTTP = Promise.withResolvers();
      onToolCall = async () => {
        if (dispatchedArguments.at(-1)?.index === 2) {
          entered.resolve();
          await release.promise;
        }
        return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
      };
      const holdFinal = path.join(app.configDir, 'hold-final');
      try {
        const conversationId = await submit();
        await pending(4);
        expect(calls).toHaveLength(0);
        await choose(0, 'Approve and run');
        await status(/^Completed/);
        await choose(1, 'Reject');
        await status(/^Rejected/);
        await choose(2, 'Approve and run');
        await entered.promise;
        await pending(1);
        expect(await page.getByText('synthetic-tool-result', { exact: true }).count()).toBe(0);
        if (delayFinal) writeFileSync(holdFinal, '');
        else {
          await page.route('**/api/agents/chat/abort', async (route) => {
            const response = await route.fetch();
            await releaseHTTP.promise;
            await route.fulfill({ response });
          });
        }
        const stopped = page.waitForResponse((res) => res.url().endsWith('/api/agents/chat/abort'));
        await page.getByRole('button', { name: 'Stop generating' }).click();
        if (delayFinal) {
          await expectBrowser
            .poll(() => existsSync(path.join(app.configDir, 'final-held')))
            .toBe(true);
        }
        await status(/^Outcome unknown for/);
        await expectBrowser(
          messages().getByText(/Check its outcome before retrying/),
        ).toBeVisible();
        await status(/^Cancelled/);
        await status(/^Rejected/);
        await status(/^Completed/);
        releaseHTTP.resolve();
        expect((await stopped).ok()).toBe(true);
        const expected = [
          ['SUCCEEDED', { index: 0 }],
          ['REJECTED', { index: 1 }],
          ['OUTCOME_UNKNOWN', { index: 2 }],
          ['CANCELLED', { index: 3 }],
        ];
        await settledHistory(conversationId, expected);
        await page.reload();
        await status(/^Outcome unknown for/);
        await status(/^Cancelled/);
        await status(/^Rejected/);
        await status(/^Completed/);
        expect(dispatchedArguments).toEqual([{ index: 0 }, { index: 2 }]);
      } finally {
        rmSync(holdFinal, { force: true });
        releaseHTTP.resolve();
        release.resolve();
      }
    });

    if (mode === 'in-memory') {
      it.each(
        ['another tab', 'timeout', 'replacement'].flatMap((termination) =>
          [false, true].map((resumeBeforeProposal) => ({ termination, resumeBeforeProposal })),
        ),
      )(
        'reconciles a mixed batch after $termination (resumed before proposal: $resumeBeforeProposal)',
        async ({ termination, resumeBeforeProposal }) => {
          await app.closeApp();
          app = await browserApp(mode, undefined, false);
          const primary = await browserClient(browser, app);
          page = primary.page;
          const resumeEvents = [];
          page.on('console', (message) => {
            if (message.text().startsWith('[ResumeOnLoad]')) resumeEvents.push(message.text());
          });
          const secondary = await primary.context.newPage();
          const token = jwt.sign({ id: caller.id }, process.env.JWT_SECRET);
          const headers = {
            Authorization: `Bearer ${token}`,
            'User-Agent': await page.evaluate(() => navigator.userAgent),
            'X-LibreChat-MCP-Approval': 'v1',
          };
          const chat = app.base + '/api/agents/chat/' + encodeURIComponent(GOVERNANCE_ENDPOINT);
          const release = Promise.withResolvers();
          const dispatched = Promise.withResolvers();
          const releaseStop = Promise.withResolvers();
          const holdFinal = path.join(app.configDir, 'hold-final');
          const allowProposal = Promise.withResolvers();
          if (resumeBeforeProposal) {
            beforeModelChunk = async (res, toolChunk) => {
              beforeModelChunk = undefined;
              const textChunk = {
                ...toolChunk,
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: 'Checking available records' },
                    finish_reason: null,
                  },
                ],
              };
              res.write(`data: ${JSON.stringify(textChunk)}\n\n`);
              await allowProposal.promise;
            };
          }
          modelToolPlan = (completed) => {
            if (completed === 0) return [{ id: 'earlier-call', args: { index: 4 } }];
            if (completed === 1) {
              return [0, 1, 2, 3].map((index) => ({ id: 'batch-' + index, args: { index } }));
            }
            return [];
          };
          onToolCall = async () => {
            if (dispatchedArguments.at(-1)?.index === 2) {
              dispatched.resolve();
              await release.promise;
            }
            return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
          };

          try {
            const started = page.waitForRequest(
              (request) => request.url() === chat && request.method() === 'POST',
            );
            const conversationId = await submit();
            const payload = (await started).postDataJSON();
            if (resumeBeforeProposal) {
              await expectBrowser(messages().getByText('Checking available records')).toBeVisible();
              const resumed = page.waitForResponse((response) =>
                response
                  .url()
                  .includes(`/chat/stream/${conversationId}?resume=true&responseMessageId=`),
              );
              await page.reload();
              expect((await resumed).ok()).toBe(true);
              await expectBrowser(messages().getByText('Checking available records')).toBeVisible();
              expect(calls).toHaveLength(0);
              allowProposal.resolve();
            }
            await pending(1);
            await choose(null, 'Approve and run');
            await pending(4);
            await choose(0, 'Approve and run');
            await status(/^Completed/);
            await choose(1, 'Reject');
            await status(/^Rejected/);
            await choose(2, 'Approve and run');
            await dispatched.promise;
            await pending(1);
            const [prompt] = await models.Message.find({ conversationId, isCreatedByUser: true })
              .select('+governedMCPResponses')
              .lean();
            const replyId = prompt.governedMCPResponses[0].responseMessageId;
            const historyURL = `${app.base}/api/messages/${conversationId}/${replyId}?finalizedMCP=true`;
            const reconciled = page.waitForResponse((res) => res.url() === historyURL && res.ok());
            void reconciled.catch(() => {});

            if (termination === 'replacement') {
              const staleStop = resumeBeforeProposal ? Promise.withResolvers() : undefined;
              if (staleStop) {
                await page.route('**/api/agents/chat/abort', async (route) => {
                  staleStop.resolve(route.request().postDataJSON());
                  await releaseStop.promise;
                  await route.continue();
                });
                await page.getByRole('button', { name: 'Stop generating' }).click();
                expect(await staleStop.promise).toEqual({
                  streamId: conversationId,
                  conversationId,
                  responseMessageId: replyId,
                });
              }
              modelToolPlan = (completed) =>
                staleStop && completed === 0
                  ? [{ id: 'replacement-call', args: { index: 5 } }]
                  : [];
              const replacement = await secondary.request.post(chat, {
                headers,
                data: { ...payload, conversationId, text: 'Replacement turn' },
              });
              expect(replacement.ok()).toBe(true);
              expect(await replacement.json()).toMatchObject({ status: 'started' });
              if (staleStop) {
                const refused = page.waitForResponse((res) => res.url().endsWith('/chat/abort'));
                releaseStop.resolve();
                expect((await refused).status()).toBe(404);
                await secondary.goto(app.base + '/c/' + conversationId);
                await expectBrowser(
                  secondary.getByRole('region', { name: 'Awaiting approval' }),
                ).toBeVisible({ timeout: 15000 });
              }
            } else {
              writeFileSync(holdFinal, '');
              if (termination === 'timeout') {
                writeFileSync(path.join(app.configDir, 'cleanup-job'), conversationId);
                await expectBrowser
                  .poll(() => existsSync(path.join(app.configDir, 'cleanup-finished')))
                  .toBe(true);
              } else {
                await secondary.goto(app.base + '/c/' + conversationId);
                const otherStop = secondary.waitForResponse((res) =>
                  res.url().endsWith('/api/agents/chat/abort'),
                );
                await secondary.getByRole('button', { name: 'Stop generating' }).click();
                expect(await (await otherStop).json()).toMatchObject({
                  success: true,
                  aborted: conversationId,
                });
              }
              const redundant = page.waitForResponse((res) =>
                res.url().endsWith('/api/agents/chat/abort'),
              );
              await page.getByRole('button', { name: 'Stop generating' }).click();
              expect((await redundant).status()).toBe(404);
            }

            const [saved] = await (await reconciled).json();
            expect(saved.messageId).toBe(replyId);
            expect(
              saved.content
                .filter((part) => part.tool_call)
                .map(({ tool_call: call }) => call.governedMCP.status),
            ).toEqual(['SUCCEEDED', 'SUCCEEDED', 'REJECTED', 'OUTCOME_UNKNOWN', 'CANCELLED']);
            expect(
              saved.content.find((part) => part.tool_call?.governedMCP.status === 'SUCCEEDED')
                .tool_call.output,
            ).toBe('synthetic-tool-result');
            try {
              await status(/^Outcome unknown for/);
              await status(/^Cancelled/);
              await status(/^Rejected/);
              await status(/^Completed/);
            } catch (error) {
              throw new Error(
                `${error.message}\nRendered conversation:\n${await messages().innerText()}\n${resumeEvents.slice(-8).join('\n')}`,
              );
            }
            await expectBrowser(
              messages().getByText(/Check its outcome before retrying/),
            ).toBeVisible();
            expect(dispatchedArguments).toEqual([{ index: 4 }, { index: 0 }, { index: 2 }]);
          } finally {
            rmSync(holdFinal, { force: true });
            allowProposal.resolve();
            releaseStop.resolve();
            release.resolve();
          }
        },
        65000,
      );

      it.each([false, true])(
        'retains a Stop before start acknowledgement (navigate away: %s)',
        async (navigateAway) => {
          const firstPage = page;
          const firstConversation = await submit();
          await pending(1);
          ({ page } = await browserClient(browser, app));
          const releaseStart = Promise.withResolvers();
          const startSent = Promise.withResolvers();
          const stops = [];
          await page.route('**/api/agents/chat/abort', (route) => {
            stops.push(route.request().postDataJSON());
            return route.continue();
          });
          await page.route(
            `**/api/agents/chat/${encodeURIComponent(GOVERNANCE_ENDPOINT)}`,
            async (route) => {
              const response = await route.fetch();
              startSent.resolve(await response.json());
              await releaseStart.promise;
              await route.fulfill({ response });
            },
          );
          try {
            const stopped = page.waitForResponse((response) =>
              response.url().endsWith('/chat/abort'),
            );
            void stopped.catch(() => {});
            await submit({ waitForNavigation: false });
            const { streamId, responseMessageId } = await startSent.promise;
            expect(streamId).not.toBe(firstConversation);
            await page.getByRole('button', { name: 'Stop generating' }).click();
            expect(stops).toHaveLength(0);
            const findApproval = () =>
              [...pendingApprovals.values()].find(
                ({ binding }) => binding.call.conversation_id === streamId,
              )?.pending;
            await expectBrowser.poll(() => !!findApproval()).toBe(true);
            const { approval_id, token } = findApproval();
            if (navigateAway) {
              await page.getByRole('button', { name: 'New chat', exact: true }).first().click();
              await expectBrowser(
                page.getByRole('button', { name: 'Stop generating' }),
              ).toHaveCount(0);
            }
            releaseStart.resolve();
            const result = await stopped;
            expect(result.ok()).toBe(true);
            expect(await result.json()).toMatchObject({ aborted: streamId });
            expect(stops).toEqual([{ streamId, conversationId: streamId, responseMessageId }]);
            const laterApproval = await page.request.post(
              app.base + '/api' + approvalPath + '/resolve',
              {
                headers: {
                  Authorization: `Bearer ${jwt.sign({ id: caller.id }, process.env.JWT_SECRET)}`,
                },
                data: { approval_id, token, decision: 'APPROVE' },
              },
            );
            expect(await laterApproval.json()).toMatchObject({ status: 'CANCELLED' });
            await settledHistory(streamId, [['CANCELLED', toolArguments]]);
            if (navigateAway) {
              await pending(0);
              expect(page.url()).toBe(app.base + '/c/new');
            }
            expect(calls).toHaveLength(0);
            page = firstPage;
            await pending(1);
            await choose(null, 'Approve and run');
            await status(/^Completed/);
            expect(calls).toHaveLength(1);
          } finally {
            releaseStart.resolve();
          }
        },
        65000,
      );

      it('keeps governed arguments and results out of resume diagnostics', async () => {
        modelToolPlan = (completed) =>
          [
            [{ id: 'private-argument', args: { index: 0, value: 'synthetic-private-argument' } }],
            [{ id: 'next-operation', args: { index: 1 } }],
          ][completed] ?? [];
        const diagnostics = [];
        page.on('console', async (message) => {
          if (!message.text().startsWith('[ResumeOnLoad] Found active job')) return;
          diagnostics.push(await message.args()[1].jsonValue());
        });
        const conversationId = await submit();
        async function reloadSnapshot() {
          const snapshot = page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname === `/api/agents/chat/status/${conversationId}`,
          );
          await page.reload();
          return (await (await snapshot).json()).resumeState;
        }
        await pending(1);
        expect(JSON.stringify(await reloadSnapshot())).toContain('synthetic-private-argument');
        await pending(1);
        await expectBrowser.poll(() => diagnostics.length).toBe(1);
        await choose(null, 'Approve and run');
        await expectBrowser(card(1)).toBeVisible();
        const resumed = JSON.stringify(await reloadSnapshot());
        expect(resumed).toContain('synthetic-private-argument');
        expect(resumed).toContain('synthetic-tool-result');
        await expectBrowser(card(1)).toBeVisible();
        await expectBrowser.poll(() => diagnostics.length).toBe(2);
        for (const entry of diagnostics) {
          expect(entry).toEqual({
            streamId: conversationId,
            status: 'running',
            runSteps: expect.any(Number),
            contentParts: expect.any(Number),
          });
        }
        await choose(1, 'Reject');
        await settledHistory(conversationId, [
          ['SUCCEEDED', { index: 0, value: 'synthetic-private-argument' }],
          ['REJECTED', { index: 1 }],
        ]);
        expect(dispatchedArguments).toEqual([{ index: 0, value: 'synthetic-private-argument' }]);
      }, 65000);

      it.each([false, true])(
        'restores pending cards after a second tab drains the initial replay (closed: %s)',
        async (closeFirstSubscriber) => {
          const origin = page;
          const allowAttachment = Promise.withResolvers();
          const attachmentHeld = Promise.withResolvers();
          await origin.route('**/api/agents/chat/stream/**', async (route) => {
            attachmentHeld.resolve();
            await allowAttachment.promise;
            await route.continue();
          });
          toolCallsPerTurn = 2;
          try {
            const conversationId = await submit();
            await attachmentHeld.promise;
            ({ page } = await browserClient(browser, app));
            await page.goto(app.base + '/c/' + conversationId);
            await pending(2);
            if (closeFirstSubscriber) await page.close();
            page = origin;
            allowAttachment.resolve();
            await pending(2);
            expect(calls).toHaveLength(0);
            await choose(0, 'Reject');
            await status(/^Rejected/);
            await choose(1, 'Approve and run');
            await status(/^Completed/);
            await settledHistory(conversationId, [
              ['REJECTED', { index: 0 }],
              ['SUCCEEDED', { index: 1 }],
            ]);
            expect(dispatchedArguments).toEqual([{ index: 1 }]);
          } finally {
            allowAttachment.resolve();
          }
        },
        65000,
      );

      it.each([
        ['Reject', 'REJECTED', /^Rejected/],
        ['Approve and run', 'SUCCEEDED', /^Completed/],
        ['Stop generating', 'CANCELLED', /^Cancelled/],
      ])(
        'refreshes the loaded partial when %s wins the status race',
        async (action, outcome, label) => {
          const origin = page;
          const conversationId = await submit();
          await pending(1);
          await origin.goto(app.base + '/c/new');
          await settledHistory(conversationId, [['PENDING', toolArguments]]);
          ({ page } = await browserClient(browser, app));
          await page.goto(app.base + '/c/' + conversationId);
          await pending(1);
          const allowStatus = Promise.withResolvers();
          const statusHeld = Promise.withResolvers();
          await origin.route(`**/api/agents/chat/status/${conversationId}`, async (route) => {
            statusHeld.resolve();
            await allowStatus.promise;
            await route.continue();
          });
          try {
            await origin.goto(app.base + '/c/' + conversationId);
            await statusHeld.promise;
            if (action === 'Stop generating') {
              await page.getByRole('button', { name: action }).click();
            } else {
              await choose(null, action);
            }
            await settledHistory(conversationId, [[outcome, toolArguments]]);
            await expectBrowser(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(
              0,
            );
            await expectBrowser(
              page.getByRole('button', { name: 'Previous sibling message' }),
            ).toHaveCount(0);
            page = origin;
            allowStatus.resolve();
            await status(label);
            await expectBrowser(
              messages().getByText(/Check its outcome before retrying/),
            ).toHaveCount(0);
            expect(calls).toHaveLength(outcome === 'SUCCEEDED' ? 1 : 0);
          } finally {
            allowStatus.resolve();
          }
        },
        65000,
      );

      it.each([
        ['settled calls', true, 'Stop'],
        ['only the prompt', true, 'Stop'],
        ['only the prompt', false, 'Stop'],
        ['only text', false, 'cleanup'],
      ])(
        'refreshes history with %s after %s retained-job setting and %s',
        async (shape, keepCompleted, termination) => {
          await app.closeApp();
          app = await browserApp(mode, undefined, keepCompleted);
          const primary = await browserClient(browser, app);
          const reader = await primary.context.newPage();
          page = primary.page;
          const nextProposal = Promise.withResolvers();
          const providerEntered = Promise.withResolvers();
          const releaseProvider = Promise.withResolvers();
          const statusHeld = Promise.withResolvers();
          const releaseStatus = Promise.withResolvers();
          const settled = shape === 'settled calls';
          const textOnly = shape === 'only text';
          modelToolPlan = (completed) => {
            if (settled && completed === 0) return [{ id: 'first-call', args: { index: 0 } }];
            if (completed === (settled ? 1 : 0)) return [{ id: 'held-call', args: { index: 1 } }];
            return [];
          };
          beforeModelChunk = async (res, chunk) => {
            if (chunk.choices[0].delta.tool_calls[0].id !== 'held-call') return;
            if (textOnly) {
              const delta = { role: 'assistant', content: 'Checking available records' };
              res.write(
                `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
              );
            }
            if (settled || textOnly) await nextProposal.promise;
          };
          onToolCall = async () => {
            if (dispatchedArguments.at(-1)?.index === 1) {
              providerEntered.resolve();
              await releaseProvider.promise;
            }
            return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
          };

          try {
            const conversationId = await submit();
            if (settled) {
              await pending(1);
              await choose(0, 'Approve and run');
              await status(/^Completed/);
            } else if (textOnly) {
              await expectBrowser(messages().getByText('Checking available records')).toBeVisible();
            }
            if (settled || textOnly) {
              await page.goto('about:blank');
              await settledHistory(conversationId, settled ? [['SUCCEEDED', { index: 0 }]] : []);
              await page.goto(app.base + '/c/' + conversationId);
              nextProposal.resolve();
            }
            await pending(1);
            await choose(1, 'Approve and run');
            await providerEntered.promise;

            await reader.route(`**/api/agents/chat/status/${conversationId}`, async (route) => {
              statusHeld.resolve();
              await releaseStatus.promise;
              await route.continue();
            });
            const historyURL = `${app.base}/api/messages/${conversationId}`;
            const loaded = reader.waitForResponse((res) => res.url() === historyURL && res.ok());
            await reader.goto(app.base + '/c/' + conversationId);
            const loadedMessages = await (await loaded).json();
            await statusHeld.promise;
            const prompt = loadedMessages.find((message) => message.isCreatedByUser);
            expect(prompt.governedMCPResponseIds).toHaveLength(1);
            expect(prompt).not.toHaveProperty('governedMCPResponses');
            const [replyId] = prompt.governedMCPResponseIds;
            const partial = loadedMessages.find((message) => message.messageId === replyId);
            const loadedOutcomes = partial?.content
              ?.filter((part) => part.tool_call)
              .map((part) => part.tool_call.governedMCP.status);
            if (settled) expect(loadedOutcomes).toEqual(['SUCCEEDED']);
            if (textOnly) expect(loadedOutcomes).toEqual([]);
            if (!settled && !textOnly) expect(partial).toBeUndefined();

            if (termination === 'cleanup') {
              writeFileSync(path.join(app.configDir, 'cleanup-job'), conversationId);
              await expectBrowser
                .poll(() => existsSync(path.join(app.configDir, 'cleanup-finished')))
                .toBe(true);
            } else {
              const stopped = page.waitForResponse((res) =>
                res.url().endsWith('/api/agents/chat/abort'),
              );
              await page.getByRole('button', { name: 'Stop generating' }).click();
              expect((await stopped).ok()).toBe(true);
            }
            await settledHistory(conversationId, [
              ...(settled ? [['SUCCEEDED', { index: 0 }]] : []),
              ['OUTCOME_UNKNOWN', { index: 1 }],
            ]);
            const finalized = reader.waitForResponse(
              (res) => res.url() === `${historyURL}/${replyId}?finalizedMCP=true` && res.ok(),
            );
            void finalized.catch(() => {});
            releaseStatus.resolve();
            const [reply] = await (await finalized).json();
            expect(reply.parentMessageId).toBe(prompt.messageId);
            page = reader;
            await status(/^Outcome unknown for/);
            await expectBrowser(
              messages().getByText(/Check its outcome before retrying/),
            ).toBeVisible();
            await expectBrowser(
              page.getByRole('button', { name: 'Previous sibling message' }),
            ).toHaveCount(0);
            if (settled) {
              await status(/^Completed/);
              expect(
                reply.content.find((part) => part.tool_call?.governedMCP.status === 'SUCCEEDED')
                  ?.tool_call.output,
              ).toBe('synthetic-tool-result');
            }
            expect(dispatchedArguments).toEqual(
              settled ? [{ index: 0 }, { index: 1 }] : [{ index: 1 }],
            );
          } finally {
            nextProposal.resolve();
            releaseStatus.resolve();
            releaseProvider.resolve();
          }
        },
        65000,
      );

      it.each(['group', 'tenant'])(
        'displays a model refusal for the %s budget without reconciling',
        async (scope) => {
          budgetRefusal = scope;
          const history = [];
          page.on('request', (request) => {
            if (request.url().includes('finalizedMCP=true')) history.push(request.url());
          });
          await submit({ waitForNavigation: false });
          await expectBrowser(
            messages().getByText(/has reached its monthly spending limit/),
          ).toBeVisible();
          await expectBrowser(
            messages().getByText(/Check its outcome before retrying/),
          ).toHaveCount(0);
          expect(history).toEqual([]);
          expect(calls).toHaveLength(0);
        },
        65000,
      );

      it('keeps the verified result when the subsequent model request is refused', async () => {
        onToolCall = async () => {
          budgetRefusal = 'group';
          return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
        };
        const conversationId = await submit();
        await pending(1);
        await choose(null, 'Approve and run');
        await status(/^Completed/);
        await expectBrowser(
          messages()
            .getByText(/spending limit|Monthly limit reached|budget_exceeded/)
            .first(),
        ).toBeVisible();
        await settledHistory(conversationId, [['SUCCEEDED', toolArguments]]);
        expect(calls).toHaveLength(1);
      }, 65000);

      it.each([
        ['overrideUserMessageId', 'prompt', '__0', false],
        ['overrideUserMessageId', 'reply', '__0', false],
        ['overrideUserMessageId', 'reply', '', true],
        ['overrideConvoId', 'conversation', '__0', false],
      ])(
        'rejects conflicting %s for a %s with suffix %s (same conversation: %s)',
        async (field, target, suffix, sameConversation) => {
          const existing = await seedConversation();
          const replyId = randomUUID();
          const generationId = randomUUID();
          await require('~/models').markGovernedMCPResponse(
            caller.id,
            existing.conversationId,
            existing.parentMessageId,
            {
              responseMessageId: replyId,
              generationId,
            },
          );
          await models.Message.create({
            user: caller.id,
            conversationId: existing.conversationId,
            messageId: replyId,
            parentMessageId: existing.parentMessageId,
            isCreatedByUser: false,
            text: 'Existing assistant reply',
          });
          const ids = {
            prompt: existing.parentMessageId,
            reply: replyId,
            conversation: existing.conversationId,
          };
          const chat = '/api/agents/chat/' + encodeURIComponent(GOVERNANCE_ENDPOINT);
          await page.route('**' + chat, (route) =>
            route.continue({
              postData: {
                ...route.request().postDataJSON(),
                ...(sameConversation && { conversationId: existing.conversationId }),
                [field]: ids[target] + suffix,
              },
            }),
          );
          await page.getByRole('button', { name: 'MCP Servers' }).click();
          await page.getByRole('menuitemcheckbox', { name: /records/i }).click();
          await page.keyboard.press('Escape');
          const rejected = page.waitForResponse((res) => new URL(res.url()).pathname === chat);
          const input = page.locator('#prompt-textarea');
          await input.fill('Look up a record');
          await input.press('Enter');
          expect((await rejected).status()).toBe(403);
          await pending(0);
          expect(modelRequests).toHaveLength(0);
          expect(calls).toHaveLength(0);
          const original = await models.Message.findOne({ messageId: existing.parentMessageId })
            .select('+governedMCPResponses')
            .lean();
          expect(original).toMatchObject({
            conversationId: existing.conversationId,
            governedMCPResponses: [{ responseMessageId: replyId, generationId }],
          });
          expect(await models.Message.findOne({ messageId: replyId }).lean()).toMatchObject({
            conversationId: existing.conversationId,
            isCreatedByUser: false,
            text: 'Existing assistant reply',
          });
        },
        65000,
      );
    }

    const restartCases =
      mode === 'Redis' ? [{ expired: false }, { expired: true }] : [{ expired: false }];
    it.each(restartCases)(
      'preserves saved outcomes on restart (Redis job expired: $expired)',
      async ({ expired }) => {
        const plan = new Map([
          [0, [{ id: 'finished-batch', args: { index: 0 } }]],
          [
            1,
            [
              { id: 'finishes-before-stop', args: { index: 1 } },
              { id: 'awaiting-stop', args: { index: 2 } },
            ],
          ],
        ]);
        modelToolPlan = (completed) => plan.get(completed) ?? [];
        const conversationId = await submit();
        await pending(1);
        await choose(0, 'Approve and run');
        await pending(2);
        const succeeded = page.waitForResponse(
          async (response) => {
            if (!response.url().includes('/mcp-approvals/pending') || !response.ok()) return false;
            const { operation } = await response.json().catch(() => ({}));
            return operation?.status === 'SUCCEEDED' && JSON.parse(operation.arguments).index === 1;
          },
          { timeout: 15000 },
        );
        await choose(1, 'Approve and run');
        await succeeded;
        expect(dispatchedArguments).toEqual([{ index: 0 }, { index: 1 }]);
        await pending(1);
        await page.goto('about:blank');
        await settledHistory(conversationId, [
          ['SUCCEEDED', { index: 0 }],
          ['SUCCEEDED', { index: 1 }],
          ['PENDING', { index: 2 }],
        ]);
        const port = app.port;
        await app.closeApp(true);
        if (expired) {
          await withBrowserJobStore(async (store) => {
            expect((await store.getJob(conversationId))?.status).toBe('running');
            await store.deleteJob(conversationId);
            expect(await store.getJob(conversationId)).toBeNull();
          });
        }
        app = await browserApp(mode, port);
        await page.goto(app.base + '/c/' + conversationId);
        await status(/^Completed/);
        await status(/^Outcome unknown for/);
        await pending(0);
        await settledHistory(conversationId, [
          ['SUCCEEDED', { index: 0 }],
          ['SUCCEEDED', { index: 1 }],
          ['OUTCOME_UNKNOWN', { index: 2 }],
        ]);
        expect(dispatchedArguments).toEqual([{ index: 0 }, { index: 1 }]);
        const [saved] = await models.Message.find({
          user: caller.id,
          conversationId,
          isCreatedByUser: false,
        });
        expect(
          saved.content.find((part) => part.tool_call?.governedMCP?.status === 'SUCCEEDED')
            .tool_call.output,
        ).toBe('synthetic-tool-result');
      },
      65000,
    );

    it('shows unknown outcomes for calls still pending in the last save before restart', async () => {
      toolCallsPerTurn = 3;
      const conversationId = await submit();
      await pending(3);
      await page.goto('about:blank');
      await settledHistory(conversationId, [
        ['PENDING', { index: 0 }],
        ['PENDING', { index: 1 }],
        ['PENDING', { index: 2 }],
      ]);
      await page.goto(app.base + '/c/' + conversationId);
      await pending(3);
      await choose(0, 'Approve and run');
      await status(/^Completed/);
      await choose(1, 'Reject');
      await status(/^Rejected/);
      await pending(1);
      const port = app.port;
      await app.closeApp(true);
      app = await browserApp(mode, port);
      await page.goto(app.base + '/c/' + conversationId);
      await status(/^Outcome unknown for/);
      await pending(0);
      await settledHistory(conversationId, [
        ['OUTCOME_UNKNOWN', { index: 0 }],
        ['OUTCOME_UNKNOWN', { index: 1 }],
        ['OUTCOME_UNKNOWN', { index: 2 }],
      ]);
      expect(dispatchedArguments).toEqual([{ index: 0 }]);
    }, 65000);

    it('saves one interruption notice without a saved assistant response', async () => {
      toolCallsPerTurn = 2;
      const conversationId = await submit();
      await pending(2);
      await choose(0, 'Approve and run');
      await status(/^Completed/);
      const assistant = { conversationId, isCreatedByUser: false };
      expect(await models.Message.countDocuments(assistant)).toBe(0);
      const port = app.port;
      await app.closeApp(true);
      expect(await models.Message.countDocuments(assistant)).toBe(0);
      if (mode === 'Redis') {
        await withBrowserJobStore(async (store) => {
          expect((await store.getJob(conversationId))?.status).toBe('running');
        });
      }
      for (let restart = 0; restart < 2; restart++) {
        app = await browserApp(mode, port);
        await page.goto(app.base + '/c/' + conversationId);
        await expectBrowser(
          messages()
            .getByText(/Check its outcome before retrying/)
            .last(),
        ).toBeVisible();
        await pending(0);
        if (mode === 'Redis') await status(/^Outcome unknown for/);
        await settledHistory(
          conversationId,
          mode === 'Redis'
            ? [
                ['OUTCOME_UNKNOWN', { index: 0 }],
                ['OUTCOME_UNKNOWN', { index: 1 }],
              ]
            : [],
        );
        const saved = await models.Message.find(assistant).lean();
        expect(saved).toHaveLength(1);
        expect(
          saved[0].content.filter((part) =>
            part.text?.includes('Check its outcome before retrying'),
          ),
        ).toHaveLength(1);
        expect(dispatchedArguments).toEqual([{ index: 0 }]);
        if (restart === 0) await app.closeApp(true);
      }
    }, 85000);

    if (mode === 'in-memory') {
      it.each([false, true])(
        'keeps an unrelated assistant reply intact when the request supplies its ID (same conversation: %s)',
        async (sameConversation) => {
          toolCallsPerTurn = 2;
          const existing = await seedConversation();
          const oldResponseId = randomUUID();
          await models.Message.create({
            user: caller.id,
            conversationId: existing.conversationId,
            messageId: oldResponseId,
            parentMessageId: existing.parentMessageId,
            isCreatedByUser: false,
            text: 'Unrelated finished response',
          });
          const target = '**/api/agents/chat/' + encodeURIComponent(GOVERNANCE_ENDPOINT);
          let supplied = false;
          await page.route(target, (route) => {
            const body = route.request().postDataJSON();
            supplied = true;
            return route.continue({
              postData: {
                ...body,
                ...(sameConversation && { conversationId: existing.conversationId }),
                responseMessageId: oldResponseId,
              },
            });
          });
          const conversationId = await submit();
          expect(supplied).toBe(true);
          expect(conversationId === existing.conversationId).toBe(sameConversation);
          await pending(2);
          await choose(0, 'Approve and run');
          await status(/^Completed/);
          if (sameConversation) {
            await page.goto('about:blank');
            await expectBrowser
              .poll(() => models.Message.countDocuments({ conversationId, unfinished: true }))
              .toBe(1);
          }
          const port = app.port;
          await app.closeApp(true);
          app = await browserApp(mode, port);
          await page.goto(app.base + '/c/' + conversationId);
          const recovered = await models.Message.findOne({
            user: caller.id,
            conversationId,
            isCreatedByUser: false,
            messageId: { $ne: oldResponseId },
          }).lean();
          expect(recovered?.text).toContain('Check its outcome before retrying');
          expect(await models.Message.findOne({ messageId: oldResponseId }).lean()).toMatchObject({
            conversationId: existing.conversationId,
            parentMessageId: existing.parentMessageId,
            text: 'Unrelated finished response',
          });
          expect(dispatchedArguments).toEqual([{ index: 0 }]);
        },
        65000,
      );

      it.each([false, true])(
        'keeps streamed text when stopping after disconnect (confirmation: %s)',
        async (confirmation) => {
          currentPolicy.connections[connectionId].tools[lookupId].require_confirmation =
            confirmation;
          const result = Promise.withResolvers();
          const finishModel = Promise.withResolvers();
          if (!confirmation) {
            onToolCall = async () => {
              await result.promise;
              return { content: [{ type: 'text', text: 'synthetic-tool-result' }] };
            };
          }
          onModelStream = async () => {
            if (lastModelRequest.messages.some(({ role }) => role === 'tool')) {
              await finishModel.promise;
            }
          };
          try {
            const conversationId = await submit();
            if (confirmation) await pending(1);
            else await expectBrowser.poll(() => calls.length).toBe(1);
            await page.goto('about:blank');
            await settledHistory(conversationId, [[confirmation ? 'PENDING' : 'DISPATCHED', {}]]);
            await page.goto(app.base + '/c/' + conversationId);
            if (confirmation) {
              await pending(1);
              await choose(null, 'Approve and run');
            } else {
              result.resolve();
            }
            await status(/^Finished$/);
            await page.getByRole('button', { name: 'Stop generating' }).click();
            await page.reload();
            await status(/^Finished$/);
            await settledHistory(conversationId, [['SUCCEEDED', {}]]);
            const saved = await models.Message.findOne({
              conversationId,
              isCreatedByUser: false,
            }).lean();
            expect(saved.content.find((part) => part.tool_call)?.tool_call?.output).toBe(
              'synthetic-tool-result',
            );
            expect(calls).toHaveLength(1);
          } finally {
            result.resolve();
            finishModel.resolve();
          }
        },
        65000,
      );

      it('finalizes an already saved partial after deleting its prompt', async () => {
        const conversationId = await submit();
        await pending(1);
        await page.goto('about:blank');
        await settledHistory(conversationId, [['PENDING', {}]]);
        const partial = await models.Message.findOne({
          conversationId,
          isCreatedByUser: false,
        }).lean();
        await page.goto(app.base + '/c/' + conversationId);
        await pending(1);
        await toolClient()
          .delete('/messages/' + conversationId + '/' + partial.parentMessageId)
          .expect(204);
        const stopped = page.waitForResponse((res) => res.url().endsWith('/api/agents/chat/abort'));
        await page.getByRole('button', { name: 'Stop generating' }).click();
        expect((await stopped).ok()).toBe(true);
        await settledHistory(conversationId, [['CANCELLED', {}]]);
        const { body } = await toolClient()
          .get('/messages')
          .query({ conversationId, messageId: partial.messageId })
          .expect(200);
        expect(body.messages[0]?.content[0]?.tool_call?.governedMCP?.status).toBe('CANCELLED');
        expect(calls).toHaveLength(0);
      }, 65000);

      it.each(['Approve and run', 'Reject'])(
        'honors assistant deletion after %s across retained-job reloads and restarts',
        async (decision) => {
          const conversationId = await submit();
          await pending(1);
          await choose(null, decision);
          await status(/^Finished$/);
          const assistant = { conversationId, isCreatedByUser: false };
          await expectBrowser
            .poll(() =>
              models.Message.countDocuments({
                ...assistant,
                finalizedMCPGeneration: { $exists: true },
                unfinished: { $ne: true },
              }),
            )
            .toBe(1);
          const saved = await models.Message.findOne(assistant).lean();
          const token = jwt.sign({ id: caller.id }, process.env.JWT_SECRET);
          await request(app.base)
            .delete('/api/messages/' + conversationId + '/' + saved.messageId)
            .set('Authorization', `Bearer ${token}`)
            .expect(204);
          expect(await models.Message.countDocuments(assistant)).toBe(0);

          const retainedStatus = page.waitForResponse((res) =>
            res.url().endsWith('/api/agents/chat/status/' + conversationId),
          );
          let historyReads = 0;
          const refreshedHistory = page.waitForResponse(
            (res) =>
              res.url() === `${app.base}/api/messages/${conversationId}` &&
              res.ok() &&
              ++historyReads === 2,
          );
          await page.reload();
          expect(await (await retainedStatus).json()).toMatchObject({
            active: false,
            status: 'complete',
            resumeState: { responseMessageId: saved.messageId },
          });
          const history = await (await refreshedHistory).json();
          expect(history.map((message) => message.messageId)).toEqual([saved.parentMessageId]);
          expect(history[0].governedMCPResponseIds ?? []).not.toContain(saved.messageId);
          await expectBrowser(messages().getByText('Look up a record')).toBeVisible();
          await expectBrowser(
            messages().getByText(/Check its outcome before retrying/),
          ).toHaveCount(0);
          await expectBrowser(messages().getByText(/^(Completed|Rejected)/)).toHaveCount(0);

          const port = app.port;
          await app.closeApp(true);
          app = await browserApp(mode, port);
          await page.goto(app.base + '/c/' + conversationId);
          await expectBrowser(messages().getByText('Look up a record')).toBeVisible();
          expect(await models.Message.countDocuments(assistant)).toBe(0);
          expect(calls).toHaveLength(decision === 'Reject' ? 0 : 1);
        },
        65000,
      );

      it.each(['Approve and run', 'Reject'])(
        'orders a delayed disconnect save before %s completes',
        async (decision) => {
          const hold = path.join(app.configDir, 'hold-save');
          const conversationId = await submit();
          await pending(1);
          writeFileSync(hold, '');
          try {
            await page.goto('about:blank');
            await expectBrowser
              .poll(() => existsSync(path.join(app.configDir, 'save-held')))
              .toBe(true);
            await page.goto(app.base + '/c/' + conversationId);
            await pending(1);
            await choose(null, decision);
            await expectBrowser
              .poll(() => modelRequests.at(-1)?.messages?.some(({ role }) => role === 'tool'))
              .toBe(true);
            expect(
              await models.Message.countDocuments({ conversationId, isCreatedByUser: false }),
            ).toBe(0);
          } finally {
            rmSync(hold, { force: true });
          }
          await status(/^Finished$/);
          await page.reload();
          const approved = decision === 'Approve and run';
          await status(approved ? /^Completed/ : /^Rejected/);
          await settledHistory(conversationId, [[approved ? 'SUCCEEDED' : 'REJECTED', {}]]);
          const saved = await models.Message.findOne({
            conversationId,
            isCreatedByUser: false,
          }).lean();
          if (approved) {
            expect(saved.content.find((part) => part.tool_call)?.tool_call?.output).toBe(
              'synthetic-tool-result',
            );
          }
          expect(dispatchedArguments).toEqual(approved ? [{}] : []);
        },
        65000,
      );

      it('keeps the first saved result and warns about a later tool batch missing from history', async () => {
        const nextModelTurn = Promise.withResolvers();
        const release = Promise.withResolvers();
        const plan = new Map([
          [0, [{ id: 'first', args: { index: 0 } }]],
          [
            1,
            [
              { id: 'second', args: { index: 1 } },
              { id: 'third', args: { index: 2 } },
            ],
          ],
        ]);
        modelToolPlan = (completed) => plan.get(completed) ?? [];
        beforeModelChunk = async () => {
          if (!lastModelRequest.messages.some(({ role }) => role === 'tool')) return;
          nextModelTurn.resolve();
          await release.promise;
        };
        const conversationId = await submit();
        try {
          await pending(1);
          await choose(0, 'Approve and run');
          await nextModelTurn.promise;
          await page.goto('about:blank');
          await settledHistory(conversationId, [['SUCCEEDED', { index: 0 }]]);
          await page.goto(app.base + '/c/' + conversationId);
        } finally {
          release.resolve();
        }
        await pending(2);
        await choose(1, 'Approve and run');
        await status(/^Completed/);
        await pending(1);
        await expectBrowser.poll(() => dispatchedArguments).toEqual([{ index: 0 }, { index: 1 }]);
        const port = app.port;
        for (let restart = 0; restart < 2; restart++) {
          await app.closeApp(true);
          app = await browserApp(mode, port);
          await page.goto(app.base + '/c/' + conversationId);
          await expectBrowser(
            messages().getByText(/Check its outcome before retrying/),
          ).toBeVisible();
          await pending(0);
          await settledHistory(conversationId, [['SUCCEEDED', { index: 0 }]]);
          const saved = await models.Message.findOne({
            conversationId,
            isCreatedByUser: false,
          }).lean();
          expect(saved.content.find((part) => part.tool_call)?.tool_call?.output).toBe(
            'synthetic-tool-result',
          );
          expect(
            saved.content.filter((part) =>
              part.text?.includes('Check its outcome before retrying'),
            ),
          ).toHaveLength(1);
          expect(dispatchedArguments).toEqual([{ index: 0 }, { index: 1 }]);
        }
      }, 85000);

      it.each([false, true])(
        'finalizes saved history on orderly timeout (with a completed call: %s)',
        async (completed) => {
          const plan = new Map([[0, [{ id: 'first', args: { index: 0 } }]]]);
          if (completed) {
            plan.set(1, [
              { id: 'second', args: { index: 1 } },
              { id: 'third', args: { index: 2 } },
            ]);
          }
          modelToolPlan = (count) => plan.get(count) ?? [];
          const conversationId = await submit();
          await pending(1);
          if (completed) {
            await choose(0, 'Approve and run');
            await pending(2);
            await choose(1, 'Approve and run');
            await expectBrowser
              .poll(() => dispatchedArguments)
              .toEqual([{ index: 0 }, { index: 1 }]);
            await pending(1);
          }
          await expectBrowser.poll(() => pendingApprovals.size).toBe(1);
          const [{ pending: card }] = [...pendingApprovals.values()];
          await page.goto('about:blank');
          await settledHistory(
            conversationId,
            completed
              ? [
                  ['SUCCEEDED', { index: 0 }],
                  ['SUCCEEDED', { index: 1 }],
                  ['PENDING', { index: 2 }],
                ]
              : [['PENDING', { index: 0 }]],
          );
          writeFileSync(path.join(app.configDir, 'cleanup-job'), conversationId);
          await expectBrowser
            .poll(() => existsSync(path.join(app.configDir, 'cleanup-finished')))
            .toBe(true);
          const resolved = await authenticateDirect(
            request(app.base).post('/api' + approvalPath + '/resolve'),
            caller,
          )
            .send({ approval_id: card.approval_id, token: card.token, decision: 'APPROVE' })
            .expect(200);
          expect(resolved.body.status).toBe('CANCELLED');
          await page.goto(app.base + '/c/' + conversationId);
          await status(/^Cancelled/);
          await pending(0);
          await settledHistory(
            conversationId,
            completed
              ? [
                  ['SUCCEEDED', { index: 0 }],
                  ['SUCCEEDED', { index: 1 }],
                  ['CANCELLED', { index: 2 }],
                ]
              : [['CANCELLED', { index: 0 }]],
          );
          const saved = await models.Message.findOne({
            conversationId,
            isCreatedByUser: false,
          }).lean();
          if (completed) {
            expect(saved.content.find((part) => part.tool_call)?.tool_call?.output).toBe(
              'synthetic-tool-result',
            );
          }
          expect(dispatchedArguments).toEqual(completed ? [{ index: 0 }, { index: 1 }] : []);
        },
        65000,
      );
    }

    it('keeps each duplicate model ID occurrence separate in one batch and the next model turn', async () => {
      const plan = new Map([
        [
          0,
          [
            { id: 'repeat', args: { index: 0 } },
            { id: 'repeat', args: { index: 1 } },
          ],
        ],
        [2, [{ id: 'repeat', args: { index: 2 } }]],
      ]);
      modelToolPlan = (completed) => plan.get(completed) ?? [];
      const conversationId = await submit();
      await pending(1);
      await status(/^Skipped/);
      await choose(0, 'Approve and run');
      await status(/^Finished$/);
      const expected = [
        ['SUCCEEDED', { index: 0 }],
        ['NOT_EXECUTED', {}],
        ['NOT_EXECUTED', {}],
      ];
      await settledHistory(conversationId, expected);
      await page.reload();
      await status(/^Completed/);
      await status(/^Skipped/);
      expect(dispatchedArguments).toEqual([{ index: 0 }]);
    });

    it('displays an over-limit proposal beside a valid pending sibling after reload', async () => {
      toolCallsPerTurn = 2;
      firstToolCallId = 'a'.repeat(129);
      const conversationId = await submit();
      await pending(1);
      await status(/^Approval unavailable for/);
      expect(calls).toHaveLength(0);
      await page.reload();
      await pending(1);
      await status(/^Approval unavailable for/);
      await choose(1, 'Approve and run');
      await status(/^Finished$/);
      await settledHistory(conversationId, [
        ['UNSUPPORTED', {}],
        ['SUCCEEDED', { index: 1 }],
      ]);
      expect(dispatchedArguments).toEqual([{ index: 1 }]);
      expect(
        events.some(
          (event) => event.startsWith('400 ') && event.includes('/mcp-approvals/pending'),
        ),
      ).toBe(false);
    });

    it('reports changed fingerprint denial without dispatch after approval', async () => {
      await submit();
      await pending(1);
      description = 'Changed after the approval was shown';
      await choose(null, 'Approve and run');
      await status(/^Denied/);
      expect(calls).toHaveLength(0);
    }, 65000);
  });
}
