import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { Constants } from 'librechat-data-provider';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { MCPGovernanceDefinitions } from 'librechat-data-provider';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { IUser } from '@librechat/data-schemas';
import type { ClientSession } from 'mongoose';
import type { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ServerRequest } from '~/types/http';
import { liveOAuthToolDefinitions, observeMCPDefinitions } from '../definitions';

let mockRegistry: MCPServersRegistry;
let mockAdminDisconnect: ReturnType<typeof import('~/mcp/disconnect').createMCPOAuthDisconnect>;
const mockDisconnectUserConnection = jest.fn().mockResolvedValue(undefined);
const mockDiscover = jest
  .fn()
  .mockResolvedValue({ tools: [], oauthRequired: false, oauthUrl: null });
const mockReinitialize = jest.fn().mockResolvedValue({ success: true, oauthRequired: false });

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('~/governance/audit'),
  ...jest.requireActual('~/governance/mcp'),
  ...jest.requireActual('~/governance/servers'),
  ...jest.requireActual('~/governance/mode'),
  ...jest.requireActual('~/mcp/utils'),
  ...jest.requireActual('~/mcp/errors'),
  checkAccess: jest.fn().mockResolvedValue(false),
}));
jest.mock(
  '~/server/services/MCP',
  () => ({
    resolveMcpConfigNames: jest.fn().mockResolvedValue([]),
    resolveAllMcpConfigs: (userId: string, user: IUser) =>
      jest
        .requireActual<typeof import('../connections')>('../connections')
        .getGovernanceMCPConfigs(mockRegistry, userId, user.role),
  }),
  { virtual: true },
);
jest.mock('~/server/services/Config', () => ({}), { virtual: true });
jest.mock('~/server/services/PermissionService', () => ({}), { virtual: true });
jest.mock(
  '~/server/middleware/roles/capabilities',
  () => ({ hasCapability: jest.fn().mockResolvedValue(true) }),
  { virtual: true },
);
jest.mock(
  '~/config',
  () => ({
    getMCPServersRegistry: () => mockRegistry,
    getMCPManager: () => ({ disconnectUserConnection: mockDisconnectUserConnection }),
  }),
  { virtual: true },
);
jest.mock('~/models', () => ({}), { virtual: true });

const environment = process.env;
let replica: MongoMemoryReplSet;
let schemas: typeof import('@librechat/data-schemas');
let models: ReturnType<typeof import('@librechat/data-schemas').createModels>;
let actor: IUser;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  if (req.path.startsWith('/definitions')) return next();
  Object.assign(req, { user: actor });
  void schemas.runAsSystem(async () => next());
});
const outbox = () => mongoose.connection.db!.collection('governance_group_audit_outbox');
async function hasPendingRetry(userId: string, connectionId: string): Promise<boolean> {
  const { hasPendingMCPProviderRevocation } = await import('../connections');
  return schemas.runAsSystem(() => hasPendingMCPProviderRevocation(userId, connectionId));
}
const config = {
  type: 'sse',
  url: 'https://mcp.example/server',
  title: 'Managed remote',
  apiKey: { source: 'admin', authorization_type: 'bearer', key: 'confidential-service-key' },
};

beforeAll(async () => {
  process.env.CREDS_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CREDS_IV = '0123456789abcdef0123456789abcdef';
  schemas = await import('@librechat/data-schemas');
  models = schemas.createModels(mongoose);
  replica = await MongoMemoryReplSet.create({
    binary: { version: '8.2.1' },
    replSet: { count: 1 },
  });
  await mongoose.connect(replica.getUri());
  await models.MCPServer.init();
  await models.MCPGovernanceTool.init();
  await models.AclEntry.init();
  await schemas.createMethods(mongoose).seedDefaultRoles();
  await mongoose.connection.db!.createCollection('governance_group_audit_outbox');
  await mongoose.connection.db!.createCollection('governance_mcp_definition_snapshots');
  await mongoose.connection.db!.createCollection('governance_mcp_admin_inspections');
  const controllers = await import('../../../../../api/server/controllers/mcp');
  const { createGovernanceMCPHandlers, requireGovernanceMCPAdministrator } = await import('../mcp');
  app.get('/servers', requireGovernanceMCPAdministrator, controllers.getMCPServersList);
  app.get('/servers/:serverName', requireGovernanceMCPAdministrator, controllers.getMCPServerById);
  app.post('/servers', requireGovernanceMCPAdministrator, controllers.createMCPServerController);
  app.patch(
    '/servers/:serverName',
    requireGovernanceMCPAdministrator,
    controllers.updateMCPServerController,
  );
  app.delete(
    '/servers/:serverName',
    requireGovernanceMCPAdministrator,
    controllers.deleteMCPServerController,
  );
  const { createGovernanceMCPReinitialization } = await import('../inspection');
  const reinitialize = createGovernanceMCPReinitialization({
    getRegistry: () => mockRegistry,
    getManager: () => ({ disconnectUserConnection: mockDisconnectUserConnection }),
    reinitialize: mockReinitialize,
    getFlowId: async () => 'test-flow',
    getFlowManager: jest.fn(),
    queueAudit: (await import('../audit')).queueGovernanceMCPAudit,
  });
  app.post('/servers/:serverName/reinitialize', requireGovernanceMCPAdministrator, reinitialize);
  const { inspect, definitions, revoke } = createGovernanceMCPHandlers({
    getRegistry: () => mockRegistry,
    getManager: () => ({ disconnectUserConnection: async () => {} }),
    discover: mockDiscover,
    revoke: (...args) => mockAdminDisconnect(...args),
  });
  app.get('/servers/:serverName/inspect', requireGovernanceMCPAdministrator, inspect);
  app.get('/servers/:serverName/definitions', requireGovernanceMCPAdministrator, definitions);
  const { readMCPGovernanceDefinitions } = await import('../mcp');
  const { preAuthTenantMiddleware } = await import('~/middleware/preAuthTenant');
  app.get(
    ['/definitions', '/definitions/:connectionId'],
    preAuthTenantMiddleware,
    readMCPGovernanceDefinitions,
  );
  const { readMCPGovernanceSnapshot } = await import('../snapshots');
  app.get(
    '/definitions/snapshot/:kind/:resourceId/:fingerprint',
    preAuthTenantMiddleware,
    readMCPGovernanceSnapshot,
  );
  const { recheckMCPAdminObservation } = await import('../mcp');
  app.post('/definitions/review', preAuthTenantMiddleware, recheckMCPAdminObservation);

  app.post('/servers/:serverName/revoke', requireGovernanceMCPAdministrator, revoke);
}, 120000);

afterAll(async () => {
  await mongoose.disconnect();
  await replica.stop();
});
beforeEach(async () => {
  mockAdminDisconnect = async () => {
    throw new Error('Unexpected provider revocation');
  };
  mockDisconnectUserConnection.mockClear();
  mockDiscover.mockClear();
  mockReinitialize.mockClear();
  process.env = {
    ...process.env,
    GOVERNANCE_PILOT_ENABLED: 'true',
    GOVERNANCE_MCP_AUDIT_URL: 'https://gateway.example/api/v1/internal/mcp-audit',
    GOVERNANCE_MCP_COMPARISON_KEY: '3'.repeat(64),
    LIBRECHAT_SERVICE_CREDENTIAL: 'audit-service-credential',
  };
  await schemas.runAsSystem(async () => {
    await models.MCPServer.deleteMany({});
    await models.MCPGovernanceTool.deleteMany({});
    await mongoose.connection.db!.collection('governance_mcp_definition_snapshots').deleteMany({});
    await mongoose.connection.db!.collection('governance_mcp_redactions').deleteMany({});
    await mongoose.connection.db!.collection('governance_mcp_admin_inspections').deleteMany({});
    await models.AclEntry.deleteMany({});
    await models.User.deleteMany({});
    await models.Token.deleteMany({});
    await mongoose.connection.db!.collection('governance_mcp_oauth_authorizations').deleteMany({});
    await mongoose.connection.db!.collection('governance_mcp_pending_revocations').deleteMany({});
    await outbox().deleteMany({});
    actor = await models.User.create({
      email: 'admin@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'administrator-subject',
    });
  });
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  jest
    .spyOn(MCPServerInspector, 'inspect')
    .mockImplementation(async (_name, input) => ({ ...input }));
  const { MCPServersRegistry } = await import('~/mcp/registry/MCPServersRegistry');
  mockRegistry = new MCPServersRegistry(mongoose, ['mcp.example']);
  jest.spyOn(MCPServersRegistry, 'getInstance').mockReturnValue(mockRegistry);
});
afterEach(() => {
  process.env = environment;
  jest.restoreAllMocks();
});

async function create() {
  const response = await request(app).post('/servers').send({ config });
  expect(response.status).toBe(201);
  return response.body.serverName as string;
}

const basicOAuthConfig = {
  type: 'sse' as const,
  title: 'Managed OAuth',
  url: 'https://mcp.example/server',
  oauth: {
    client_id: 'mcp-client',
    authorization_url: 'https://identity.example/authorize',
    token_url: 'https://identity.example/token',
  },
};

const oauthConfig = {
  ...basicOAuthConfig,
  oauth: {
    ...basicOAuthConfig.oauth,
    revocation_endpoint: 'https://identity.example/revoke',
  },
};

type TestOAuthConfig = typeof basicOAuthConfig & {
  oauth: { client_secret?: string; revocation_endpoint?: string };
};

async function createOAuthConnection(
  initialConfig: Omit<TestOAuthConfig, 'oauth'> & {
    oauth: Partial<TestOAuthConfig['oauth']>;
  } = oauthConfig,
  discoveredRevocationEndpoint?: string,
  runInGrantContext = schemas.runAsSystem,
) {
  const { getGovernanceMCPOAuthBinding } = await import('../authorization');
  const { storeGovernanceMCPOAuth } = await import('../mcp');
  const { getGovernanceMCPOAuthGeneration, advanceGovernanceMCPOAuthGeneration } = await import(
    '../oauth'
  );
  const { createMCPOAuthDisconnect } = await import('~/mcp/disconnect');
  const { MCPOAuthHandler, MCPTokenStorage } = await import('~/mcp/oauth');
  const methods = schemas.createMethods(mongoose);
  const created = await request(app).post('/servers').send({ config: initialConfig }).expect(201);
  const { serverName, dbId } = created.body as { serverName: string; dbId: string };
  const current = await schemas.runAsSystem(() =>
    mockRegistry.getServerConfig(serverName, actor.id),
  );
  const binding = getGovernanceMCPOAuthBinding(current)!;
  expect(binding).toBeDefined();
  const revokeOAuthToken = jest.fn().mockResolvedValue(undefined);
  const disconnect = createMCPOAuthDisconnect({
    getRegistry: () => mockRegistry,
    getFlowManager: () => ({ deleteFlow: async () => true }),
    tokenMethods: methods,
    handler: {
      generateFlowId: MCPOAuthHandler.generateFlowId,
      generateTokenFlowId: MCPOAuthHandler.generateTokenFlowId,
      revokeOAuthToken,
    },
    storage: MCPTokenStorage,
    getBinding: getGovernanceMCPOAuthBinding,
  });

  return {
    dbId,
    serverName,
    binding,
    disconnect,
    revokeOAuthToken,
    edit: (update: Partial<TestOAuthConfig>, disconnectOAuthLocallyFor?: string) =>
      request(app)
        .patch(`/servers/${serverName}`)
        .send({ config: { ...initialConfig, ...update }, disconnectOAuthLocallyFor }),
    remove: (disconnectOAuthLocallyFor?: string) => {
      const deletion = request(app).delete(`/servers/${serverName}`);
      return disconnectOAuthLocallyFor ? deletion.send({ disconnectOAuthLocallyFor }) : deletion;
    },
    grant: (owner: IUser, onLock?: () => Promise<void>, scope?: string) =>
      runInGrantContext(async () =>
        storeGovernanceMCPOAuth(
          { user: owner } as ServerRequest,
          dbId,
          {
            userId: owner.id,
            serverName,
            binding,
            tokens: { access_token: 'personal-oauth-access', token_type: 'Bearer', scope },
            clientInfo: { client_id: 'mcp-client' },
            ...(discoveredRevocationEndpoint && {
              metadata: { revocation_endpoint: discoveredRevocationEndpoint },
            }),
            createToken: methods.createToken,
            updateToken: methods.updateToken,
            findToken: methods.findToken,
            lockConnection: async (session: ClientSession) => {
              await mockRegistry.lockGovernanceMCPOAuthConnection(
                serverName,
                dbId,
                binding,
                session,
              );
              await onLock?.();
            },
          },
          await getGovernanceMCPOAuthGeneration(owner.id, dbId),
        ),
      ),
    revoke: (owner: IUser) =>
      runInGrantContext(() =>
        disconnect(
          owner.id,
          `${Constants.mcp_prefix}${serverName}`,
          undefined,
          async (operation) => {
            const session = await mongoose.startSession();
            try {
              await session.withTransaction(async () => {
                await advanceGovernanceMCPOAuthGeneration(owner.id, dbId, session);
                await operation(session);
              });
            } finally {
              await session.endSession();
            }
          },
        ),
      ),
  };
}

it('blocks target edits and deletion until each administrator revokes their own grant', async () => {
  const connection = await createOAuthConnection();
  const otherAdmin = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'other-admin@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'other-administrator-subject',
    }),
  );
  await connection.grant(actor);
  await connection.grant(otherAdmin);
  await connection.edit({ title: 'New display title' }).expect(200);

  const newUrl = 'https://mcp.example/replacement';
  const blocked = await connection.edit({ url: newUrl }).expect(409);
  expect(blocked.body).toEqual({
    error: 'MCP_OAUTH_REVOCATION_REQUIRED',
    message: expect.any(String),
  });
  expect(blocked.text).not.toContain(otherAdmin.openidId);
  await connection.remove().expect(409);
  await expect(connection.revoke(actor)).resolves.toEqual({ outcome: 'success' });
  await connection.remove().expect(409);
  await expect(connection.revoke(otherAdmin)).resolves.toEqual({ outcome: 'success' });

  const updated = await connection.edit({ url: newUrl }).expect(200);
  expect(updated.body.url).toBe(newUrl);
  await connection.remove().expect(200);
  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBe(0);
  expect(
    (await outbox().find({ 'payload.outcome': 'failure' }).toArray()).map(({ payload }) => [
      payload.action,
      payload.resource.id,
    ]),
  ).toEqual([
    ['mcp.updated', connection.dbId],
    ['mcp.deleted', connection.dbId],
    ['mcp.deleted', connection.dbId],
  ]);
});

it('clears a demoted administrator’s grant and audits the cleanup with the endpoint change', async () => {
  const connection = await createOAuthConnection();
  const formerAdmin = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'former@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'former-subject',
    }),
  );
  await connection.grant(formerAdmin);
  const unrelated = await createOAuthConnection({ ...oauthConfig, title: 'Unrelated OAuth' });
  await unrelated.grant(formerAdmin);
  await schemas.runAsSystem(() =>
    models.User.updateOne({ _id: formerAdmin._id }, { role: 'USER' }),
  );

  failAudit(true);
  const url = 'https://mcp.example/new-target';
  await connection.edit({ url }).expect(400);
  const { isGovernanceMCPOAuthAuthorized } = await import('../oauth');
  const stillAuthorized = () =>
    schemas.runAsSystem(() =>
      isGovernanceMCPOAuthAuthorized(formerAdmin.id, connection.dbId, connection.binding),
    );
  expect(await stillAuthorized()).toBe(true);
  expect(
    await schemas.runAsSystem(() => models.Token.countDocuments({ userId: formerAdmin.id })),
  ).toBe(4);

  await connection.edit({ url }).expect(200);
  expect(await stillAuthorized()).toBe(false);
  expect(
    await schemas.runAsSystem(() => models.Token.countDocuments({ userId: formerAdmin.id })),
  ).toBe(2);
  expect(
    await schemas.runAsSystem(() =>
      isGovernanceMCPOAuthAuthorized(formerAdmin.id, unrelated.dbId, unrelated.binding),
    ),
  ).toBe(true);
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
  const events = await outbox()
    .find({
      'payload.action': {
        $in: ['mcp.oauth.disconnected_locally', 'mcp.oauth.provider_revocation'],
      },
    })
    .toArray();
  expect(events.map(({ payload }) => payload)).toEqual([
    expect.objectContaining({
      action: 'mcp.oauth.disconnected_locally',
      outcome: 'success',
      actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
      resource: { type: 'mcp_connection', id: connection.dbId },
    }),
    expect.objectContaining({
      action: 'mcp.oauth.provider_revocation',
      outcome: 'failure',
      reason: 'not_attempted',
      actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
      resource: { type: 'mcp_connection', id: connection.dbId },
    }),
  ]);
  expect(JSON.stringify(events)).not.toMatch(/former-subject|personal-oauth-access/);
});

it('can delete a connection after the owner of a pending revocation is removed', async () => {
  const connection = await createOAuthConnection();
  const departingAdmin = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'departing@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'departing-subject',
    }),
  );
  await connection.grant(departingAdmin);
  connection.revokeOAuthToken.mockRejectedValueOnce(
    Object.assign(new Error('Unavailable'), { status: 503 }),
  );
  await expect(connection.revoke(departingAdmin)).resolves.toMatchObject({ outcome: 'failure' });
  const pending = mongoose.connection.db!.collection('governance_mcp_pending_revocations');
  expect(await pending.countDocuments()).toBe(1);
  await connection.remove().expect(409);
  await schemas.runAsSystem(() => models.User.deleteOne({ _id: departingAdmin._id }));

  await connection.remove().expect(200);
  expect(await pending.countDocuments()).toBe(0);
  expect(connection.revokeOAuthToken).toHaveBeenCalledTimes(1);
});

it('disconnects locally without sending credentials when no revocation endpoint is known', async () => {
  const connection = await createOAuthConnection(basicOAuthConfig);
  await connection.grant(actor);
  const { mcpRevocationStore } = await import('~/mcp/revocationStore');
  await schemas.runAsSystem(async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(() =>
        mcpRevocationStore(actor.id, connection.dbId).save(
          {
            tokens: { refresh_token: 'legacy-pending-refresh' },
            target: {
              serverUrl: basicOAuthConfig.url,
              clientId: 'mcp-client',
              clientSecret: 'legacy-secret',
            },
          },
          session,
        ),
      );
    } finally {
      await session.endSession();
    }
  });

  await expect(connection.revoke(actor)).resolves.toEqual({
    outcome: 'failure',
    reason: 'not_attempted',
  });
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBe(0);
  expect(
    await mongoose.connection.db!.collection('governance_mcp_pending_revocations').countDocuments(),
  ).toBe(0);
  await connection.remove().expect(200);
});

it('revokes at the endpoint discovered from the authorization server metadata', async () => {
  const endpoint = 'https://identity.example/oauth/revoke';
  const connection = await createOAuthConnection(basicOAuthConfig, endpoint);
  await connection.grant(actor);
  await expect(connection.revoke(actor)).resolves.toEqual({ outcome: 'success' });
  expect(connection.revokeOAuthToken).toHaveBeenCalledWith(
    connection.serverName,
    'personal-oauth-access',
    'access',
    expect.objectContaining({ revocationEndpoint: endpoint }),
    {},
    ['mcp.example'],
    undefined,
  );
});

it('keeps the connection available while a provider revocation needs retry', async () => {
  const connection = await createOAuthConnection();
  await connection.grant(actor);
  connection.revokeOAuthToken.mockRejectedValueOnce(
    Object.assign(new Error('Unavailable'), { status: 503 }),
  );
  await expect(connection.revoke(actor)).resolves.toMatchObject({ outcome: 'failure' });
  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBe(0);
  await connection.edit({ url: 'https://mcp.example/replacement' }).expect(409);
  await connection.remove().expect(409);

  await expect(connection.revoke(actor)).resolves.toEqual({ outcome: 'success' });
  await connection.remove().expect(200);
});

it('lets the retry owner recover from a permanently broken provider endpoint without claiming revocation', async () => {
  const connection = await createOAuthConnection();
  await connection.grant(actor);
  connection.revokeOAuthToken.mockRejectedValue(
    Object.assign(new Error('Bad endpoint'), { status: 404 }),
  );
  await expect(connection.revoke(actor)).resolves.toMatchObject({ outcome: 'failure' });
  const replacement = {
    ...oauthConfig.oauth,
    revocation_endpoint: 'https://identity.example/new-revoke',
  };
  await connection.edit({ oauth: replacement }).expect(409);
  await connection.remove().expect(409);
  expect(await hasPendingRetry(actor.id, connection.dbId)).toBe(true);

  await request(app)
    .post(`/servers/${connection.serverName}/revoke`)
    .send({ discardPendingProviderRevocation: true })
    .expect(200, {
      success: false,
      provider_revocation: { outcome: 'failure', reason: 'not_attempted' },
      provider_retry_discarded: true,
    });
  expect(await hasPendingRetry(actor.id, connection.dbId)).toBe(false);
  expect(connection.revokeOAuthToken).toHaveBeenCalledTimes(1);
  expect(
    await outbox().findOne({ 'payload.action': 'mcp.oauth.provider_revocation' }),
  ).toMatchObject({
    payload: {
      actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
      resource: { type: 'mcp_connection', id: connection.dbId },
      outcome: 'failure',
      reason: 'not_attempted',
    },
  });
  await connection.edit({ oauth: replacement }).expect(200);
  await connection.remove().expect(200);
});

it('keeps the personal retry-discard action scoped to its owner', async () => {
  const connection = await createOAuthConnection();
  const other = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'retry-owner@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'retry-owner',
    }),
  );
  await connection.grant(other);
  connection.revokeOAuthToken.mockRejectedValueOnce(new Error('Provider unavailable'));
  await expect(connection.revoke(other)).resolves.toMatchObject({ outcome: 'failure' });
  expect(await hasPendingRetry(actor.id, connection.dbId)).toBe(false);
  expect(await hasPendingRetry(other.id, connection.dbId)).toBe(true);
  await request(app)
    .post(`/servers/${connection.serverName}/revoke`)
    .send({ discardPendingProviderRevocation: true })
    .expect(409);
  expect(await hasPendingRetry(other.id, connection.dbId)).toBe(true);
  expect(await outbox().countDocuments({ 'payload.action': 'mcp.oauth.provider_revocation' })).toBe(
    0,
  );
});

it('keeps retry credentials when the discard audit cannot be written', async () => {
  const connection = await createOAuthConnection();
  await connection.grant(actor);
  connection.revokeOAuthToken.mockRejectedValueOnce(new Error('Provider unavailable'));
  await expect(connection.revoke(actor)).resolves.toMatchObject({ outcome: 'failure' });
  failAudit();
  await request(app)
    .post(`/servers/${connection.serverName}/revoke`)
    .send({ discardPendingProviderRevocation: true })
    .expect(503);
  expect(await hasPendingRetry(actor.id, connection.dbId)).toBe(true);
});

it('rejects an earlier OAuth completion after the target changes or the connection is deleted', async () => {
  const connection = await createOAuthConnection();
  await connection.edit({ url: 'https://mcp.example/replacement' }).expect(200);
  await expect(connection.grant(actor)).rejects.toThrow(
    'MCP OAuth authorization is no longer current',
  );
  await connection.remove().expect(200);
  await expect(connection.grant(actor)).rejects.toThrow(
    'MCP OAuth authorization is no longer current',
  );
  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBe(0);
});

it('serializes a connection deletion with an OAuth grant that is committing', async () => {
  const connection = await createOAuthConnection();
  let notifyLocked!: () => void;
  let releaseLock!: () => void;
  const locked = new Promise<void>((resolve) => (notifyLocked = resolve));
  const release = new Promise<void>((resolve) => (releaseLock = resolve));
  const grant = connection.grant(actor, async () => {
    notifyLocked();
    await release;
  });
  await expect(
    Promise.race([locked, grant]).then(async () => {
      const deleting = connection.remove().then((response) => response);
      releaseLock();
      await grant;
      return deleting;
    }),
  ).resolves.toMatchObject({ status: 409 });
});

function failAudit(once = false) {
  const database = mongoose.connection.db!;
  const original = database.collection.bind(database);
  let failed = false;
  jest.spyOn(database, 'collection').mockImplementation((name, options) => {
    if (name === 'governance_group_audit_outbox' && (!once || !failed)) {
      failed = true;
      throw new Error('private outbox failure');
    }
    return original(name, options);
  });
}

it('commits create, update, and delete with matching success events and encrypted credentials', async () => {
  const name = await create();
  const created = await schemas.runAsSystem(() =>
    models.MCPServer.findOne({ serverName: name }).lean(),
  );
  expect(created).toMatchObject({ author: actor._id, managedByGovernance: true });
  expect(JSON.stringify(created)).not.toContain('confidential-service-key');
  const id = created!._id.toString();
  const update = await request(app)
    .patch(`/servers/${name}`)
    .send({
      config: {
        ...config,
        title: 'Updated remote',
        apiKey: { source: 'admin', authorization_type: 'bearer' },
      },
    });
  expect(update.status).toBe(200);
  expect(update.body.dbId).toBe(id);
  expect(update.body.title).toBe('Updated remote');
  expect(JSON.stringify(update.body)).not.toContain('confidential-service-key');
  expect((await request(app).delete(`/servers/${name}`)).status).toBe(200);
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(0);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(0);
  const events = await outbox().find({}).sort({ createdAt: 1 }).toArray();
  expect(
    events.map(({ payload }) => [payload.action, payload.outcome, payload.resource.id]),
  ).toEqual([
    ['mcp.created', 'success', id],
    ['mcp.updated', 'success', id],
    ['mcp.deleted', 'success', id],
  ]);
  expect(JSON.stringify(events)).not.toContain('confidential-service-key');
});

it('saves explicitly configured OAuth for SSE endpoints that only challenge GET', async () => {
  const existing = await create();
  const { MCPServersRegistry } = await import('~/mcp/registry/MCPServersRegistry');
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  jest.mocked(MCPServerInspector.inspect).mockRestore();

  const requests: string[] = [];
  const remote = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/events' && req.method === 'GET') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="fixture"' }).end();
      return;
    }
    res.writeHead(req.url === '/events' ? 405 : 404).end();
  });
  await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
  try {
    const address = remote.address();
    if (!address || typeof address === 'string') throw new Error('SSE fixture has no TCP port');
    const origin = `http://127.0.0.1:${address.port}`;
    mockRegistry = new MCPServersRegistry(mongoose, [origin]);
    const input = {
      ...basicOAuthConfig,
      url: `${origin}/events`,
      oauth: {
        client_id: 'fixture-client',
        authorization_url: `${origin}/authorize`,
        token_url: `${origin}/token`,
      },
    };

    const created = await request(app).post('/servers').send({ config: input }).expect(201);
    const updated = await request(app)
      .patch(`/servers/${existing}`)
      .send({ config: input })
      .expect(200);

    for (const { body } of [created, updated]) {
      expect(body).toMatchObject({ type: 'sse', requiresOAuth: true, oauth: input.oauth });
    }
    expect(requests).toEqual([]);
  } finally {
    remote.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      remote.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each(['no authentication', 'API key'] as const)(
  'keeps %s after switching from OAuth and saving another edit',
  async (authentication) => {
    const created = await request(app)
      .post('/servers')
      .send({
        config: {
          type: 'sse',
          url: config.url,
          title: config.title,
          oauth: {
            client_id: 'managed-client',
            client_secret: 'previous-oauth-secret',
            authorization_url: 'https://identity.example/authorize',
            token_url: 'https://identity.example/token',
          },
        },
      });
    expect(created.status).toBe(201);
    const serverName = created.body.serverName as string;
    const apiKey =
      authentication === 'API key'
        ? { source: 'admin', authorization_type: 'bearer', key: 'replacement-service-key' }
        : undefined;
    const switched = await request(app)
      .patch(`/servers/${serverName}`)
      .send({
        config: {
          type: 'sse',
          url: config.url,
          title: config.title,
          ...(apiKey && { apiKey }),
        },
      });
    expect(switched.status).toBe(200);
    expect(switched.body.oauth).toBeUndefined();
    expect(switched.body.apiKey).toEqual(
      apiKey ? { source: 'admin', authorization_type: 'bearer' } : undefined,
    );

    const renamed = await request(app)
      .patch(`/servers/${serverName}`)
      .send({
        config: {
          type: switched.body.type,
          url: switched.body.url,
          title: 'Renamed connection',
          ...(switched.body.apiKey && { apiKey: switched.body.apiKey }),
        },
      });
    expect(renamed.status).toBe(200);
    expect(renamed.body.oauth).toBeUndefined();
    const saved = await schemas.runAsSystem(() => models.MCPServer.findOne({ serverName }).lean());
    expect(saved!.config.oauth).toBeUndefined();
    if (apiKey) {
      expect(await schemas.decryptV2(saved!.config.apiKey!.key!)).toBe(apiKey.key);
    } else {
      expect(saved!.config.apiKey).toBeUndefined();
    }
  },
);

it('requires a new client secret when switching from configured OAuth to discovery', async () => {
  const created = await request(app)
    .post('/servers')
    .send({
      config: {
        type: 'sse',
        url: config.url,
        title: config.title,
        oauth: {
          client_id: 'managed-client',
          client_secret: 'existing-oauth-secret',
          authorization_url: 'https://identity.example/authorize',
          token_url: 'https://identity.example/token',
        },
      },
    });
  expect(created.status).toBe(201);
  const serverName = created.body.serverName as string;
  const updated = await request(app)
    .patch(`/servers/${serverName}`)
    .send({ config: { type: 'sse', url: config.url, title: config.title, oauth: {} } });
  expect(updated.status).toBe(400);
  expect(updated.body.error).toBe('MCP_OAUTH_SECRET_REENTRY_REQUIRED');
  const saved = await schemas.runAsSystem(() => models.MCPServer.findOne({ serverName }).lean());
  expect(await schemas.decryptV2(saved!.config.oauth!.client_secret!)).toBe(
    'existing-oauth-secret',
  );
});

describe.each(['API key', 'OAuth client secret'] as const)('%s preservation', (credential) => {
  function connectionConfig(secret?: string) {
    return {
      type: 'sse' as const,
      url: config.url,
      title: config.title,
      ...(credential === 'API key'
        ? {
            apiKey: {
              source: 'admin' as const,
              authorization_type: 'bearer' as const,
              ...(secret ? { key: secret } : {}),
            },
          }
        : {
            oauth: {
              client_id: 'managed-client',
              authorization_url: 'https://identity.example/authorize',
              token_url: 'https://identity.example/token',
              ...(secret ? { client_secret: secret } : {}),
            },
          }),
    };
  }

  it.each([false, true])(
    'retains a second administrator rotation with a cached configuration; rotation during inspection: %s',
    async (duringInspection) => {
      const firstAdministrator = actor;
      const originalSecret = 'original-connection-secret';
      const rotatedSecret = 'rotated-connection-secret';
      const created = await request(app)
        .post('/servers')
        .send({ config: connectionConfig(originalSecret) });
      expect(created.status).toBe(201);
      const serverName = created.body.serverName as string;
      await schemas.runAsSystem(() =>
        mockRegistry.getServerConfig(serverName, firstAdministrator.id),
      );
      const secondAdministrator = await schemas.runAsSystem(() =>
        models.User.create({
          email: 'second-admin@example.test',
          provider: 'openid',
          role: 'GOVERNANCE_ADMIN',
          openidIssuer: 'https://identity.example',
          openidId: 'second-administrator-subject',
        }),
      );
      const rotate = async () => {
        actor = secondAdministrator;
        try {
          const response = await request(app)
            .patch(`/servers/${serverName}`)
            .send({ config: connectionConfig(rotatedSecret) });
          expect(response.status).toBe(200);
        } finally {
          actor = firstAdministrator;
        }
      };
      if (!duringInspection) await rotate();
      const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
      let inspectedSecret: string | undefined;
      jest.mocked(MCPServerInspector.inspect).mockImplementationOnce(async (_name, input) => {
        inspectedSecret = input.apiKey?.key ?? input.oauth?.client_secret;
        if (duringInspection) await rotate();
        return { ...input };
      });
      const response = await request(app)
        .patch(`/servers/${serverName}`)
        .send({ config: { ...connectionConfig(), title: 'Updated connection title' } });
      expect(response.status).toBe(200);
      expect(response.body.title).toBe('Updated connection title');
      expect(inspectedSecret).toBe(duringInspection ? originalSecret : rotatedSecret);
      const saved = await schemas.runAsSystem(() =>
        models.MCPServer.findOne({ serverName }).lean(),
      );
      const encryptedSecret = saved!.config.apiKey?.key ?? saved!.config.oauth?.client_secret;
      expect(await schemas.decryptV2(encryptedSecret!)).toBe(rotatedSecret);
      for (const secret of [originalSecret, rotatedSecret]) {
        expect(JSON.stringify(saved)).not.toContain(secret);
        expect(JSON.stringify(response.body)).not.toContain(secret);
        expect(JSON.stringify(await outbox().find({}).toArray())).not.toContain(secret);
      }
    },
  );
});

it('rolls back both server and owner ACL when create audit storage fails', async () => {
  failAudit();
  const response = await request(app).post('/servers').send({ config }).timeout(10000);
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(response.text).not.toContain('private outbox failure');
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(0);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(0);
});
it('audits rejected creations with distinct attempt references and no submitted secrets', async () => {
  const responses = await Promise.all(
    [
      { type: 'stdio', command: 'confidential-command' },
      { ...config, url: 'https://mcp.example/server?key=confidential-url-key' },
    ].map((input) => request(app).post('/servers').send({ config: input })),
  );
  expect(responses.map(({ status }) => status)).toEqual([400, 400]);
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(0);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(0);
  const events = await outbox().find({}).toArray();
  expect(events).toHaveLength(2);
  expect(new Set(events.map(({ payload }) => payload.resource.id)).size).toBe(2);
  for (const event of events) {
    expect(event.payload).toMatchObject({
      action: 'mcp.created',
      outcome: 'failure',
      actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
      resource: { type: 'mcp_connection', id: expect.stringMatching(/^[a-f0-9]{24}$/) },
      occurred_at: expect.any(String),
    });
  }
  expect(JSON.stringify(events)).not.toMatch(/confidential|mcp\.example/);
});
it('audits an inspection failure with a safe creation-attempt reference', async () => {
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  jest
    .mocked(MCPServerInspector.inspect)
    .mockRejectedValueOnce(new Error('Unreachable server with confidential-service-key'));
  const response = await request(app).post('/servers').send({ config });
  expect(response.status).toBe(400);
  expect(response.body).toEqual({
    error: 'MCP_INSPECTION_FAILED',
    message: 'Could not connect to the MCP server',
  });
  expect(response.text).not.toContain('confidential-service-key');
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(0);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(0);
  const events = await outbox().find({}).toArray();
  expect(events).toHaveLength(1);
  expect(events[0].payload).toMatchObject({
    action: 'mcp.created',
    outcome: 'failure',
    actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
    resource: { type: 'mcp_connection', id: expect.stringMatching(/^[a-f0-9]{24}$/) },
  });
  expect(JSON.stringify(events)).not.toMatch(/confidential|mcp\.example/);
});

it('returns a safe domain error when editing a connection', async () => {
  const name = await create();
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  const { MCPDomainNotAllowedError } = await import('~/mcp/errors');
  jest
    .mocked(MCPServerInspector.inspect)
    .mockRejectedValueOnce(new MCPDomainNotAllowedError('private-host.example'));

  const response = await request(app)
    .patch(`/servers/${name}`)
    .send({
      config: { ...config, url: 'https://private-host.example/mcp' },
    });

  expect(response.status).toBe(403);
  expect(response.body).toEqual({
    error: 'MCP_DOMAIN_NOT_ALLOWED',
    message: 'The MCP server domain is not allowed',
  });
  expect(response.text).not.toMatch(/private-host|confidential-service-key/);
  const stored = await schemas.runAsSystem(() => models.MCPServer.findOne({ serverName: name }));
  expect(stored?.config).toMatchObject({ url: config.url });
  expect((await outbox().findOne({ 'payload.action': 'mcp.updated' }))?.payload).toMatchObject({
    outcome: 'failure',
    resource: { id: stored?._id.toString() },
  });
});

it('audits a rolled-back creation after a transient audit-storage failure', async () => {
  failAudit(true);
  const response = await request(app).post('/servers').send({ config });
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(0);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(0);
  const events = await outbox().find({}).toArray();
  expect(events).toHaveLength(1);
  expect(events[0].payload).toMatchObject({
    action: 'mcp.created',
    outcome: 'failure',
    resource: { type: 'mcp_connection', id: expect.stringMatching(/^[a-f0-9]{24}$/) },
  });
  expect(JSON.stringify(events)).not.toContain('confidential-service-key');
});
it('does not audit rejected creation input outside governed mode', async () => {
  process.env.GOVERNANCE_PILOT_ENABLED = 'false';
  const response = await request(app)
    .post('/servers')
    .send({ config: { type: 'stdio', command: 'confidential-command' } });
  expect(response.status).toBe(400);
  expect(await outbox().countDocuments()).toBe(0);
});
it('rolls back an update when enqueue fails and records the actual failed outcome', async () => {
  const name = await create();
  const previous = await schemas.runAsSystem(() =>
    models.MCPServer.findOne({ serverName: name }).lean(),
  );
  await outbox().deleteMany({});
  failAudit(true);
  const response = await request(app)
    .patch(`/servers/${name}`)
    .send({ config: { ...config, title: 'Must roll back' } });
  expect(response.status).toBeGreaterThanOrEqual(400);
  const current = await schemas.runAsSystem(() =>
    models.MCPServer.findOne({ serverName: name }).lean(),
  );
  expect(current!.config).toEqual(previous!.config);
  expect(current!.governanceConnectionDefinition).toEqual(previous!.governanceConnectionDefinition);
  expect(current!.updatedAt).toEqual(previous!.updatedAt);
  expect((await outbox().findOne())?.payload).toMatchObject({
    action: 'mcp.updated',
    outcome: 'failure',
  });
});

it('keeps a connection visible and repairable after its routing key is removed', async () => {
  process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS = 'workspace';
  const legacy = { ...basicOAuthConfig, url: basicOAuthConfig.url + '?workspace=team' };
  const connection = await createOAuthConnection(legacy, oauthConfig.oauth.revocation_endpoint);
  await connection.grant(actor);
  delete process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS;

  const list = await request(app).get('/servers').expect(200);
  expect(list.body[connection.serverName]).toMatchObject({
    dbId: connection.dbId,
    url: legacy.url,
  });
  const details = await request(app).get(`/servers/${connection.serverName}`).expect(200);
  expect(details.body).toMatchObject({ dbId: connection.dbId, url: legacy.url });
  await request(app).get(`/servers/${connection.serverName}/inspect`).expect(400);
  expect(mockDiscover).not.toHaveBeenCalled();
  await request(app).post(`/servers/${connection.serverName}/reinitialize`).expect(400);
  expect(mockReinitialize).not.toHaveBeenCalled();
  await connection.edit({ title: 'Still disallowed' }).expect(400);

  // A separate, allowed provider endpoint can still revoke this administrator's grant.
  await expect(connection.revoke(actor)).resolves.toEqual({ outcome: 'success' });
  expect(connection.revokeOAuthToken).toHaveBeenCalledTimes(1);
  await connection.edit({ url: basicOAuthConfig.url }).expect(200);
  await request(app).get(`/servers/${connection.serverName}/inspect`).expect(200);
  expect(mockDiscover).toHaveBeenCalledTimes(1);
  await connection.remove().expect(200);
});

it('disconnects locally without contacting an OAuth revocation URL blocked by a routing change', async () => {
  process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS = 'workspace';
  const connection = await createOAuthConnection({
    ...oauthConfig,
    oauth: {
      ...oauthConfig.oauth,
      revocation_endpoint: oauthConfig.oauth.revocation_endpoint + '?workspace=team',
    },
  });
  await connection.grant(actor);
  delete process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS;

  await expect(connection.revoke(actor)).resolves.toEqual({
    outcome: 'failure',
    reason: 'not_attempted',
  });
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
  expect(await hasPendingRetry(actor.id, connection.dbId)).toBe(true);
  await request(app)
    .post(`/servers/${connection.serverName}/revoke`)
    .send({ discardPendingProviderRevocation: true })
    .expect(200);
  await connection.remove().expect(200);
});

it.each([
  ['unmanaged remote', { type: 'sse', url: 'https://legacy.example/mcp' }, false],
  ['unsupported marked', { type: 'websocket', url: 'wss://legacy.example/mcp' }, true],
  ['secret URL', { type: 'sse', url: 'https://legacy.example/mcp?client_secret=fixture' }, true],
])('does not change or delete a hidden %s connection', async (_label, legacyConfig, marked) => {
  const legacy = await schemas.runAsSystem(() =>
    models.MCPServer.create({
      serverName: 'legacy',
      author: actor._id,
      config: legacyConfig,
      ...(marked && { managedByGovernance: true }),
    }),
  );
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  await request(app).get('/servers/legacy').expect(404);
  expect((await request(app).get('/servers').expect(200)).body).not.toHaveProperty('legacy');
  await request(app).patch('/servers/legacy').send({ config }).expect(404);
  await request(app).delete('/servers/legacy').expect(404);
  expect(MCPServerInspector.inspect).not.toHaveBeenCalled();
  const persisted = await schemas.runAsSystem(() => models.MCPServer.findById(legacy._id).lean());
  expect(persisted?.config).toEqual(legacyConfig);
  expect(persisted?.managedByGovernance).toBe(marked ? true : undefined);
  expect(await outbox().countDocuments()).toBe(0);
});

it('does not update a replacement record created during inspection', async () => {
  const name = await create();
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  const replacementConfig = { type: 'sse', url: 'https://replacement.example/mcp' };
  jest.mocked(MCPServerInspector.inspect).mockImplementationOnce(async (_name, input) => {
    await schemas.runAsSystem(async () => {
      await models.MCPServer.deleteOne({ serverName: name });
      await models.MCPServer.create({
        serverName: name,
        author: actor._id,
        managedByGovernance: true,
        config: replacementConfig,
      });
    });
    return { ...input };
  });

  await request(app).patch(`/servers/${name}`).send({ config }).expect(404);
  expect(
    (await schemas.runAsSystem(() => models.MCPServer.findOne({ serverName: name }).lean()))
      ?.config,
  ).toEqual(replacementConfig);
  expect(
    await outbox().countDocuments({
      'payload.action': 'mcp.updated',
      'payload.outcome': 'success',
    }),
  ).toBe(0);
});

it('restores server and ACL after delete audit failure and responds during a persistent outage', async () => {
  const name = await create();
  const previousACL = await schemas.runAsSystem(() => models.AclEntry.find({}).lean());
  failAudit();
  const response = await request(app).delete(`/servers/${name}`).timeout(10000);
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(
    await schemas.runAsSystem(() => models.MCPServer.countDocuments({ serverName: name })),
  ).toBe(1);
  expect(await schemas.runAsSystem(() => models.AclEntry.find({}).lean())).toEqual(previousACL);
});
it('preserves unique names and audit events for concurrent creates with the same title', async () => {
  const responses = await Promise.all(
    Array.from({ length: 3 }, () => request(app).post('/servers').send({ config })),
  );
  expect(responses.map(({ status }) => status)).toEqual([201, 201, 201]);
  expect(new Set(responses.map(({ body }) => body.serverName)).size).toBe(3);
  expect(await schemas.runAsSystem(() => models.MCPServer.countDocuments())).toBe(3);
  expect(await schemas.runAsSystem(() => models.AclEntry.countDocuments())).toBe(3);
  expect(
    await outbox().countDocuments({
      'payload.action': 'mcp.created',
      'payload.outcome': 'success',
    }),
  ).toBe(3);
});

it.each(['url', 'type', 'authorization_type', 'custom_header'])(
  'rejects service-key rebinding before inspection: %s',
  async (field) => {
    const name = await create();
    const updated = { ...config, apiKey: { source: 'admin', authorization_type: 'bearer' } };
    if (field === 'url') Object.assign(updated, { url: 'https://other.example/mcp' });
    if (field === 'type') Object.assign(updated, { type: 'streamable-http' });
    if (field === 'authorization_type')
      Object.assign(updated.apiKey, { authorization_type: 'basic' });
    if (field === 'custom_header')
      Object.assign(updated.apiKey, { authorization_type: 'custom', custom_header: 'X-Other' });
    const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
    jest.mocked(MCPServerInspector.inspect).mockClear();
    const response = await request(app).patch(`/servers/${name}`).send({ config: updated });
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('MCP_API_KEY_REENTRY_REQUIRED');
    expect(MCPServerInspector.inspect).not.toHaveBeenCalled();
    const saved = await schemas.runAsSystem(() =>
      models.MCPServer.findOne({ serverName: name }).lean(),
    );
    expect('url' in saved!.config && saved!.config.url).toBe(config.url);
    expect(response.text).not.toContain(config.apiKey.key);
  },
);

it.each(['authorization_url', 'token_url', 'client_id', 'revocation_endpoint'])(
  'rejects retained OAuth secret rebinding before inspection: %s',
  async (field) => {
    const oauth = {
      client_id: 'client',
      client_secret: 'oauth-secret',
      authorization_url: 'https://identity.example/authorize',
      token_url: 'https://identity.example/token',
      revocation_endpoint: 'https://identity.example/revoke',
    };
    const created = await request(app)
      .post('/servers')
      .send({ config: { type: 'sse', url: config.url, title: config.title, oauth } });
    expect(created.status).toBe(201);
    const { client_secret: _secret, ...updatedOAuth } = oauth;
    Object.assign(updatedOAuth, {
      [field]: field === 'client_id' ? 'other-client' : 'https://other.example/oauth',
    });
    const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
    jest.mocked(MCPServerInspector.inspect).mockClear();
    const response = await request(app)
      .patch(`/servers/${created.body.serverName}`)
      .send({ config: { type: 'sse', url: config.url, title: config.title, oauth: updatedOAuth } });
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('MCP_OAUTH_SECRET_REENTRY_REQUIRED');
    expect(MCPServerInspector.inspect).not.toHaveBeenCalled();
    expect(response.text).not.toContain('oauth-secret');
  },
);

it('distinguishes omitting a revocation override from clearing it without the stored secret', async () => {
  const original = {
    ...oauthConfig,
    oauth: {
      ...oauthConfig.oauth,
      client_secret: 'oauth-secret',
      revocation_endpoint_auth_methods_supported: ['client_secret_basic'],
    },
  };
  const created = await request(app).post('/servers').send({ config: original }).expect(201);
  const path = `/servers/${created.body.serverName}`;
  const omitted = { ...basicOAuthConfig, title: 'Renamed connection' };
  const retained = await request(app).patch(path).send({ config: omitted }).expect(200);
  expect(retained.body.oauth.revocation_endpoint).toBe(original.oauth.revocation_endpoint);

  const rejected = await request(app)
    .patch(path)
    .send({ config: omitted, clearOAuthRevocationEndpoint: true })
    .expect(400);
  expect(rejected.body.error).toBe('MCP_OAUTH_SECRET_REENTRY_REQUIRED');
  expect(rejected.text).not.toContain(original.oauth.client_secret);

  const cleared = await request(app)
    .patch(path)
    .send({
      config: {
        ...omitted,
        oauth: { ...omitted.oauth, client_secret: original.oauth.client_secret },
      },
      clearOAuthRevocationEndpoint: true,
    })
    .expect(200);
  expect(cleared.body.oauth.revocation_endpoint).toBeUndefined();
  expect(cleared.text).not.toContain(original.oauth.client_secret);
  const stored = await schemas.runAsSystem(() =>
    mockRegistry.getServerConfig(created.body.serverName, actor.id),
  );
  expect(stored?.oauth?.revocation_endpoint).toBeUndefined();
  expect(stored?.oauth?.revocation_endpoint_auth_methods_supported).toBeUndefined();
  expect(stored?.oauth?.client_secret).toBe(original.oauth.client_secret);
});

it.each(['API key', 'OAuth secret'])(
  'rejects %s rebinding at the database boundary',
  async (credential) => {
    const connection =
      credential === 'API key'
        ? config
        : {
            type: 'sse',
            url: config.url,
            title: config.title,
            oauth: {
              client_id: 'client',
              client_secret: 'secret',
              authorization_url: 'https://identity.example/authorize',
              token_url: 'https://identity.example/token',
            },
          };
    const created = await request(app).post('/servers').send({ config: connection });
    expect(created.status).toBe(201);
    await schemas.runAsSystem(async () => {
      const { ServerConfigsDB } = await import('~/mcp/registry/db/ServerConfigsDB');
      const repository = new ServerConfigsDB(mongoose);
      const existing = await repository.get(created.body.serverName, actor.id);
      if (!existing) throw new Error('Missing connection');
      const updated = { ...existing, url: 'https://other.example/mcp' };
      if (updated.apiKey) updated.apiKey = { ...updated.apiKey, key: undefined };
      if (updated.oauth) updated.oauth = { ...updated.oauth, client_secret: undefined };
      await expect(
        repository.update(created.body.serverName, updated, actor.id),
      ).rejects.toMatchObject({
        code:
          credential === 'API key'
            ? 'MCP_API_KEY_REENTRY_REQUIRED'
            : 'MCP_OAUTH_SECRET_REENTRY_REQUIRED',
      });
    });
  },
);

it.each(
  (['rebind', 'remove OAuth', 'delete'] as const).flatMap((operation) =>
    (['readable', 'unreadable'] as const).map((secret) => [operation, secret] as const),
  ),
)('clears a rejected caller grant on %s with a %s client secret', async (operation, secret) => {
  const connection = await createOAuthConnection({
    ...oauthConfig,
    oauth: { ...oauthConfig.oauth, client_secret: 'fixture-secret' },
  });
  const owner = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'rejected-owner@example.test',
      provider: 'openid',
      role: 'USER',
      openidIssuer: 'https://identity.example',
      openidId: 'rejected-owner',
    }),
  );
  await connection.grant(owner);
  const { getGovernanceMCPOAuthAuthorizedGrant, rejectGovernanceMCPOAuthGrant } = await import(
    '../oauth'
  );
  await schemas.runAsSystem(async () => {
    const grant = await getGovernanceMCPOAuthAuthorizedGrant(
      owner.id,
      connection.dbId,
      connection.binding,
    );
    await rejectGovernanceMCPOAuthGrant(
      owner.id,
      connection.dbId,
      connection.binding,
      grant.grantGeneration,
    );
    expect(await models.Token.countDocuments({ userId: owner.id })).toBe(2);
    if (secret === 'unreadable') {
      await models.MCPServer.updateOne(
        { _id: connection.dbId },
        { $set: { 'config.oauth.client_secret': '00:00' } },
      );
    }
  });

  if (operation === 'rebind') {
    await connection.edit({ url: 'https://mcp.example/replacement' }).expect(200);
  } else if (operation === 'remove OAuth') {
    await request(app)
      .patch(`/servers/${connection.serverName}`)
      .send({ config: { type: 'sse', url: oauthConfig.url, requiresOAuth: false } })
      .expect(200);
  } else {
    await connection.remove().expect(200);
  }

  expect(await schemas.runAsSystem(() => models.Token.countDocuments({ userId: owner.id }))).toBe(
    0,
  );
  expect(mockDisconnectUserConnection).toHaveBeenCalledWith(owner.id, connection.serverName);
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
});

it('lets the administrator disconnect their own grant with an unreadable client secret', async () => {
  const connection = await createOAuthConnection({
    ...oauthConfig,
    oauth: { ...oauthConfig.oauth, client_secret: 'fixture-secret' },
  });
  mockAdminDisconnect = connection.disconnect;
  await connection.grant(actor);
  await schemas.runAsSystem(async () => {
    expect(await models.Token.countDocuments({ userId: actor.id })).toBe(2);
    await models.MCPServer.updateOne(
      { _id: connection.dbId },
      { $set: { 'config.oauth.client_secret': '00:00' } },
    );
  });
  const { body } = await request(app).post(`/servers/${connection.serverName}/revoke`).expect(200);
  expect(body).toMatchObject({
    local_disconnection: { outcome: 'success' },
    provider_revocation: { outcome: 'failure', reason: 'client_metadata_unavailable' },
  });
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
  expect(await schemas.runAsSystem(() => models.Token.countDocuments({ userId: actor.id }))).toBe(
    0,
  );
});

it.each(['update', 'delete'] as const)(
  'lets an administrator explicitly clear shared OAuth grants locally during %s',
  async (operation) => {
    const connection = await createOAuthConnection();
    const other = await schemas.runAsSystem(() =>
      models.User.create({
        email: 'other-owner@example.test',
        provider: 'openid',
        role: 'GOVERNANCE_ADMIN',
        openidIssuer: 'https://identity.example',
        openidId: 'other-owner',
      }),
    );
    await connection.grant(other);
    connection.revokeOAuthToken.mockRejectedValueOnce(new Error('Provider unavailable'));
    await expect(connection.revoke(other)).resolves.toMatchObject({ outcome: 'failure' });
    await connection.grant(other);
    await connection.grant(actor);
    expect(await hasPendingRetry(other.id, connection.dbId)).toBe(true);
    connection.revokeOAuthToken.mockClear();

    const url = 'https://mcp.example/replacement';
    const mutate = (id?: string) =>
      operation === 'update' ? connection.edit({ url }, id) : connection.remove(id);
    await mutate().expect(409);
    await mutate('507f1f77bcf86cd799439011').expect(404);
    expect(mockDisconnectUserConnection).not.toHaveBeenCalled();
    expect(await hasPendingRetry(other.id, connection.dbId)).toBe(true);

    const result = await mutate(connection.dbId).expect(200);
    if (operation === 'update') expect(result.body.url).toBe(url);
    expect(await hasPendingRetry(other.id, connection.dbId)).toBe(false);
    expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBe(0);
    const { isGovernanceMCPOAuthAuthorized } = await import('../oauth');
    for (const owner of [actor, other]) {
      expect(
        await schemas.runAsSystem(() =>
          isGovernanceMCPOAuthAuthorized(owner.id, connection.dbId, connection.binding),
        ),
      ).toBe(false);
      expect(mockDisconnectUserConnection).toHaveBeenCalledWith(owner.id, connection.serverName);
    }
    expect(connection.revokeOAuthToken).not.toHaveBeenCalled();

    const events = await outbox()
      .find({
        'payload.action': {
          $in: ['mcp.oauth.disconnected_locally', 'mcp.oauth.provider_revocation'],
        },
      })
      .toArray();
    expect(events.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({
        action: 'mcp.oauth.disconnected_locally',
        actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
        resource: { type: 'mcp_connection', id: connection.dbId },
        outcome: 'success',
      }),
      expect.objectContaining({
        action: 'mcp.oauth.provider_revocation',
        outcome: 'failure',
        reason: 'not_attempted',
      }),
    ]);
    expect(JSON.stringify(events)).not.toContain(other.openidId);
    expect(JSON.stringify(events)).not.toContain('personal-oauth-access');
  },
);

it('leaves shared OAuth grants intact when their cleanup audit cannot be queued', async () => {
  const connection = await createOAuthConnection();
  await connection.grant(actor);
  failAudit(true);

  await connection.remove(connection.dbId).expect(500);

  const { isGovernanceMCPOAuthAuthorized } = await import('../oauth');
  expect(
    await schemas.runAsSystem(() =>
      isGovernanceMCPOAuthAuthorized(actor.id, connection.dbId, connection.binding),
    ),
  ).toBe(true);
  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBeGreaterThan(0);
  expect(
    await schemas.runAsSystem(() => models.MCPServer.findById(connection.dbId)),
  ).not.toBeNull();
  expect(mockDisconnectUserConnection).not.toHaveBeenCalled();
  expect(connection.revokeOAuthToken).not.toHaveBeenCalled();
});

it('denies shared local cleanup to a regular user', async () => {
  const connection = await createOAuthConnection();
  await connection.grant(actor);
  actor.role = 'USER';

  await connection.remove(connection.dbId).expect(403);

  expect(await schemas.runAsSystem(() => models.Token.countDocuments())).toBeGreaterThan(0);
  expect(mockDisconnectUserConnection).not.toHaveBeenCalled();
});

it('retains exact connection and tool snapshots after refresh and deletion', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inspect = async (description: string) => {
    mockDiscover.mockResolvedValueOnce({
      tools: [
        {
          name: 'lookup',
          description,
          inputSchema: { type: 'object', properties: { value: {} } },
        },
      ],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    return body.governance as MCPGovernanceDefinitions;
  };
  const before = await inspect('Lookup A');
  await request(app)
    .patch(`/servers/${serverName}`)
    .send({ config: { ...config, url: 'https://mcp.example/new-server' } })
    .expect(200);
  const after = await inspect('Lookup B');
  expect(await inspect('Lookup B')).toEqual(after);
  expect((await request(app).get(`/definitions/${dbId}`).expect(200)).body).toEqual(after);
  expect(after.connection.fingerprint).not.toBe(before.connection.fingerprint);
  expect(after.tools[0].fingerprint).not.toBe(before.tools[0].fingerprint);

  const verify = async (
    kind: 'MCP_CONNECTION' | 'MCP_TOOL',
    entry: MCPGovernanceDefinitions['connection'] | MCPGovernanceDefinitions['tools'][number],
  ) => {
    const fingerprint = `sha256:${entry.fingerprint}`;
    const path = `/definitions/snapshot/${kind}/${entry.id}/${encodeURIComponent(fingerprint)}`;
    const { body } = await request(app).get(path).expect('Cache-Control', 'no-store').expect(200);
    expect(body).toEqual({
      status: 'FOUND',
      snapshot: { kind, resource_id: entry.id, fingerprint, definition: entry.definition },
    });
    expect(JSON.stringify(body)).not.toContain(config.apiKey.key);
    const tenant = '00000000-0000-0000-0000-000000000001';
    await request(app)
      .get(path)
      .set('X-Tenant-Id', tenant)
      .expect(200, {
        status: 'MISSING',
        reference: { tenant_id: tenant, kind, resource_id: entry.id, fingerprint },
      });
  };

  await verify('MCP_CONNECTION', before.connection);
  await verify('MCP_TOOL', before.tools[0]);
  await verify('MCP_CONNECTION', after.connection);
  await verify('MCP_TOOL', after.tools[0]);
  await request(app).delete(`/servers/${serverName}`).expect(200);
  await request(app).get(`/definitions/${dbId}`).expect(404);
  await verify('MCP_CONNECTION', before.connection);
  await verify('MCP_TOOL', before.tools[0]);
});

it('rechecks the exact administrator observation and rejects unrelated or unverified evidence', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inspect = async (inputSchema: object = { type: 'object' }) => {
    mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    return {
      observation_id: body.adminObservationId,
      tool: (body.governance as MCPGovernanceDefinitions).tools[0],
    };
  };
  const original = await inspect();
  expect(original.observation_id).toMatch(/^[a-f0-9-]{36}$/);
  await request(app)
    .get(`/definitions/${dbId}`)
    .expect('X-MCP-Admin-Observation-Id', original.observation_id)
    .expect(200);
  const reference = {
    kind: 'MCP_TOOL',
    resource_id: original.tool.id,
    fingerprint: `sha256:${original.tool.fingerprint}`,
    observation_id: original.observation_id,
  };
  const administrator = { issuer: actor.openidIssuer, user_id: actor.openidId };
  const recheck = (requested = reference, admin = administrator) =>
    request(app)
      .post('/definitions/review')
      .send({ ...requested, administrator: admin });
  const { body: matched } = await recheck().expect(200);
  expect(matched).toEqual({
    status: 'MATCHED',
    reference: { tenant_id: null, ...reference },
  });
  expect(
    (await recheck(reference, { ...administrator, user_id: 'another-admin' })).body.reason,
  ).toBe('MISSING');
  expect((await recheck().set('X-Tenant-Id', 'another-tenant')).body.reason).toBe('MISSING');

  const next = await inspect();
  expect(next.tool.fingerprint).toBe(original.tool.fingerprint);
  expect(next.observation_id).not.toBe(original.observation_id);
  expect((await recheck().expect(200)).body).toMatchObject({
    status: 'CHANGED',
    current: { observation_id: next.observation_id, verified: true },
  });

  const opaque = await inspect({
    type: 'object',
    properties: { result: { $ref: '/schema?selector=opaque' } },
  });
  const opaqueReference = {
    ...reference,
    observation_id: opaque.observation_id,
    fingerprint: `sha256:${opaque.tool.fingerprint}`,
  };
  expect((await recheck(opaqueReference).expect(200)).body).toMatchObject({
    status: 'UNAVAILABLE',
    reason: 'UNVERIFIED',
  });
  await request(app).patch(`/servers/${serverName}`).send({ config }).expect(200);
  expect((await recheck(opaqueReference).expect(200)).body.reason).toBe('STALE');
});

it.each(['inspection', 'reinitialization', 'overlapping inspection'] as const)(
  'clears draft review evidence after a failed %s without losing the saved catalog',
  async (entryPoint) => {
    const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
      .body;
    const inspectPath = `/servers/${serverName}/inspect`;
    const inspectingAdmin = actor;
    const discovery = { tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] };
    mockDiscover.mockResolvedValueOnce(discovery);
    const { body } = await request(app).get(inspectPath).expect(200);
    const tool = (body.governance as MCPGovernanceDefinitions).tools[0];
    const recheck = () =>
      request(app)
        .post('/definitions/review')
        .send({
          administrator: {
            issuer: inspectingAdmin.openidIssuer,
            user_id: inspectingAdmin.openidId,
          },
          kind: 'MCP_TOOL',
          resource_id: tool.id,
          fingerprint: `sha256:${tool.fingerprint}`,
          observation_id: body.adminObservationId,
        })
        .expect(200);
    expect((await recheck()).body.status).toBe('MATCHED');

    let started!: () => void;
    let finish!: () => void;
    const discovering = new Promise<void>((resolve) => {
      started = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockDiscover.mockImplementationOnce(async () => {
      started();
      await releaseDiscovery;
      if (entryPoint === 'overlapping inspection') throw new Error('Earlier discovery failed');
      return discovery;
    });
    const pending = request(app)
      .get(inspectPath)
      .expect(entryPoint === 'overlapping inspection' ? 500 : 200)
      .then(({ body }) => body);
    await discovering;
    try {
      if (entryPoint === 'inspection') {
        mockDiscover.mockRejectedValueOnce(new Error('Provider unavailable'));
        await request(app).get(inspectPath).expect(500);
      } else if (entryPoint === 'reinitialization') {
        mockReinitialize.mockResolvedValueOnce(undefined);
        await request(app).post(`/servers/${serverName}/reinitialize`).expect(500);
      } else {
        actor = await schemas.runAsSystem(() =>
          models.User.create({
            email: 'second-review-admin@example.test',
            provider: 'openid',
            role: 'GOVERNANCE_ADMIN',
            openidIssuer: 'https://identity.example',
            openidId: 'second-review-subject',
          }),
        );
        mockDiscover.mockRejectedValueOnce(new Error('Later discovery failed'));
        await request(app).get(inspectPath).expect(500);
        expect((await recheck()).body.status).toBe('MATCHED');
      }
      if (entryPoint !== 'overlapping inspection') {
        expect((await recheck()).body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
      }
    } finally {
      actor = inspectingAdmin;
      finish();
      await pending;
    }
    expect((await pending).adminObservationId).toBeUndefined();
    expect((await recheck()).body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
    const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
    expect(saved.body.tools).toEqual([tool]);
    expect(saved.headers['x-mcp-admin-observation-id']).toBeUndefined();
  },
);

it.each(['query parameter', 'administrator domain'] as const)(
  'rejects review after removing an allowed %s and keeps saved definitions readable',
  async (removed) => {
    process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS = 'workspace';
    const withRouting = { ...config, url: config.url + '?workspace=team' };
    const { dbId, serverName } = (
      await request(app).post('/servers').send({ config: withRouting }).expect(201)
    ).body;
    mockDiscover.mockResolvedValueOnce({
      tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const tool = (body.governance as MCPGovernanceDefinitions).tools[0];
    const recheck = () =>
      request(app)
        .post('/definitions/review')
        .send({
          administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
          kind: 'MCP_TOOL',
          resource_id: tool.id,
          fingerprint: `sha256:${tool.fingerprint}`,
          observation_id: body.adminObservationId,
        })
        .expect(200);
    expect((await recheck()).body.status).toBe('MATCHED');
    if (removed === 'query parameter') {
      delete process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS;
      await request(app).get(`/servers/${serverName}/inspect`).expect(400);
    } else {
      jest.spyOn(mockRegistry, 'resolveAllowlists').mockResolvedValue({
        allowedDomains: ['changed.example'],
        useSSRFProtection: false,
      });
    }
    expect((await recheck()).body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
    if (removed === 'administrator domain') {
      expect(mockRegistry.resolveAllowlists).toHaveBeenCalledWith({
        userId: actor.id,
        role: actor.role,
      });
    }
    expect((await request(app).get(`/definitions/${dbId}`).expect(200)).body.tools).toEqual([tool]);
  },
);

it.each(['revoked', 'narrowed'] as const)(
  'marks an exact administrator observation stale when its OAuth grant is %s',
  async (change) => {
    const runInDefaultTenant = <T>(operation: () => Promise<T>) =>
      schemas.tenantStorage.run({}, operation);
    const connection = await createOAuthConnection(oauthConfig, undefined, runInDefaultTenant);
    await connection.grant(actor, undefined, 'read export');
    const { getGovernanceMCPOAuthGeneration } = await import('../oauth');
    const { observeMCPDefinitions } = await import('../definitions');
    const generation = await runInDefaultTenant(() =>
      getGovernanceMCPOAuthGeneration(actor.id, connection.dbId),
    );
    mockDiscover.mockImplementationOnce(async ({ serverConfig }) => {
      const tools = [{ name: 'lookup', inputSchema: { type: 'object' as const } }];
      return {
        tools,
        governanceObservation: observeMCPDefinitions(tools, serverConfig, undefined, [], {
          grant: { generation, scope: 'read export' },
        }),
      };
    });
    const { body } = await request(app)
      .get(`/servers/${connection.serverName}/inspect`)
      .expect(200);
    const tool = (body.governance as MCPGovernanceDefinitions).tools[0];
    const recheck = () =>
      request(app)
        .post('/definitions/review')
        .send({
          administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
          kind: 'MCP_TOOL',
          resource_id: tool.id,
          fingerprint: `sha256:${tool.fingerprint}`,
          observation_id: body.adminObservationId,
        })
        .expect(200);
    expect((await recheck()).body).toMatchObject({ status: 'MATCHED' });
    if (change === 'revoked') {
      await connection.revoke(actor);
    } else {
      const { MCPTokenStorage } = await import('~/mcp/oauth');
      const { createToken, updateToken, findToken } = schemas.createMethods(mongoose);
      const store = (scope: string) =>
        runInDefaultTenant(() =>
          MCPTokenStorage.storeTokens({
            userId: actor.id,
            serverName: connection.serverName,
            binding: connection.binding,
            tokens: { access_token: 'refreshed-access', token_type: 'Bearer', scope },
            createToken,
            updateToken,
            findToken,
          }),
        );
      await store('export read');
      expect((await recheck()).body.status).toBe('MATCHED');
      await store('read');
    }
    expect((await recheck()).body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
  },
);

it('preserves pre-upgrade tool identities until verified definitions are discovered', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  await schemas.runAsSystem(() =>
    models.MCPServer.updateOne(
      { _id: dbId },
      {
        $unset: { governanceConnectionDefinition: 1 },
        $set: {
          'config.tools': 'lookup',
          'config.toolFunctions': {
            [`old_tool${Constants.mcp_delimiter}${serverName}`]: {
              type: 'function',
              function: { description: 'Unverified legacy description' },
            },
          },
        },
      },
    ),
  );
  const read = async () =>
    ((await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions)
      .tools;

  const legacy = await read();
  expect(legacy.map(({ definition }) => definition.name)).toEqual(['lookup', 'old_tool']);
  expect(
    legacy.every(({ unverifiedSchemaFields }) => unverifiedSchemaFields?.includes('inputSchema')),
  ).toBe(true);
  expect(JSON.stringify(legacy)).not.toContain('Unverified legacy description');
  const fingerprint = `sha256:${legacy[0].fingerprint}`;
  const exact = () =>
    request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${legacy[0].id}/${fingerprint}`)
      .expect(200, {
        status: 'FOUND',
        snapshot: {
          kind: 'MCP_TOOL',
          resource_id: legacy[0].id,
          fingerprint,
          definition: legacy[0].definition,
          unverified_schema_fields: legacy[0].unverifiedSchemaFields,
          unverified_schema_reasons: legacy[0].unverifiedSchemaReasons,
        },
      });
  await exact();

  mockDiscover.mockResolvedValueOnce({
    tools: [
      { name: 'lookup', description: 'Verified definition', inputSchema: { type: 'object' } },
    ],
  });
  await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const refreshed = await read();
  expect(refreshed.map(({ id }) => id)).toEqual(legacy.map(({ id }) => id));
  expect(refreshed[0].definition.description).toBe('Verified definition');
  expect(refreshed[0].unverifiedSchemaFields).toBeUndefined();
  expect(refreshed[1].unverifiedSchemaFields).toContain('inputSchema');
  await exact();
});

it('stores current definitions, reconciles complete refreshes, and audits only fingerprint changes', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inspect = () => request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const read = async () =>
    (await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions;
  const changes = () => outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();

  await request(app)
    .get('/definitions')
    .expect(200, { connectionIds: [dbId] });
  await request(app).get(`/definitions/${dbId}`).set('X-Tenant-Id', 'other-tenant').expect(404);
  const initial = await read();
  expect(initial.connection).toMatchObject({
    id: dbId,
    available: true,
    changedFields: [],
    definition: { endpoint: config.url, transport: 'sse', authentication: { mode: 'api-key' } },
  });
  expect(initial.tools).toEqual([]);
  expect(JSON.stringify(initial)).not.toContain(config.apiKey.key);
  expect(mockDiscover).not.toHaveBeenCalled();

  const lookup = {
    name: 'lookup',
    description: `Search records ${config.apiKey.key}`,
    inputSchema: { type: 'object', properties: { b: { type: 'number' }, a: { type: 'string' } } },
    outputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
    execution: { taskSupport: 'optional' },
    _meta: { token: 'private-extension-token' },
  };
  const old = { name: 'old', inputSchema: { type: 'object' } };
  const removed = { name: 'removed', inputSchema: { type: 'object' } };
  const firstList = [lookup, old, removed];
  mockDiscover.mockResolvedValueOnce({ tools: firstList });
  const first = (await inspect()).body.governance as MCPGovernanceDefinitions;
  expect(first).toEqual(await read());
  expect(first.tools[0].definition).toMatchObject({
    description: 'Search records [redacted]',
    outputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
    execution: { taskSupport: 'optional' },
  });
  expect(JSON.stringify(first)).not.toMatch(/confidential-service-key|private-extension-token/);
  mockDiscover.mockResolvedValueOnce({
    tools: [
      {
        ...lookup,
        inputSchema: {
          properties: { a: { type: 'string' }, b: { type: 'number' } },
          type: 'object',
        },
      },
      old,
      removed,
    ],
  });
  expect((await inspect()).body.governance).toEqual(first);

  // A failed tools/list is not a complete empty list.
  mockDiscover.mockResolvedValueOnce({ tools: null });
  expect((await inspect()).body.governance).toEqual(first);
  expect(await changes()).toHaveLength(0);

  mockReinitialize.mockResolvedValueOnce({
    success: true,
    oauthRequired: false,
    tools: [
      {
        ...lookup,
        inputSchema: { type: 'object', required: ['a'], properties: lookup.inputSchema.properties },
      },
      { ...old, name: 'renamed' },
    ],
  });
  await request(app).post(`/servers/${serverName}/reinitialize`).expect(200);
  const refreshed = await read();
  const byName = Object.fromEntries(refreshed.tools.map((tool) => [tool.definition.name, tool]));
  expect(byName.lookup).toMatchObject({
    id: first.tools[0].id,
    available: true,
    changedFields: ['inputSchema'],
  });
  expect(byName.lookup.fingerprint).not.toBe(first.tools[0].fingerprint);
  expect(byName.old).toEqual({ ...first.tools[1], available: false });
  expect(byName.removed).toEqual({ ...first.tools[2], available: false });
  expect(byName.renamed).toMatchObject({ available: true, changedFields: [] });
  expect(byName.renamed.id).not.toBe(byName.old.id);
  const audited = await changes();
  expect(audited).toHaveLength(1);
  expect(audited[0].payload).toMatchObject({
    actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
    occurred_at: expect.any(String),
    resource: { type: 'mcp_connection', id: dbId },
    definition_change: {
      tool_id: byName.lookup.id,
      previous_fingerprint: first.tools[0].fingerprint,
      current_fingerprint: byName.lookup.fingerprint,
      changed_fields: ['inputSchema'],
    },
  });
  expect(JSON.stringify(audited)).not.toContain('properties');

  await request(app).delete(`/servers/${serverName}`).expect(200);
  await request(app).get(`/definitions/${dbId}`).expect(404);
});

it('audits a change to a non-secret password validation pattern', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inspect = async (pattern: string) => {
    mockDiscover.mockResolvedValueOnce({
      tools: [
        {
          name: 'create_account',
          inputSchema: {
            type: 'object',
            properties: { password: { type: 'string', format: 'password', pattern } },
          },
        },
      ],
    });
    const response = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    return (response.body.governance as MCPGovernanceDefinitions).tools[0];
  };

  const before = await inspect('^.{8,}$');
  const after = await inspect('^.{12,}$');
  expect(after.id).toBe(before.id);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  expect(after.changedFields).toEqual(['inputSchema']);
  expect(after.definition.inputSchema).toMatchObject({
    properties: { password: { pattern: '^.{12,}$' } },
  });
  const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
  expect(saved.body.tools).toEqual([after]);
  expect(await inspect('^.{12,}$')).toEqual(after);

  const changes = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
  expect(changes).toHaveLength(1);
  expect(changes[0].payload.definition_change).toEqual({
    tool_id: before.id,
    previous_fingerprint: before.fingerprint,
    current_fingerprint: after.fingerprint,
    changed_fields: ['inputSchema'],
  });
});

it.each([
  {
    name: 'direct siblings',
    branches: [{ format: 'password' }, { enum: ['synthetic-private-constraint'] }],
    definitions: {},
  },
  {
    name: 'referenced siblings',
    branches: [{ $ref: '#/$defs/format' }, { $ref: '#/$defs/allowed' }],
    definitions: {
      format: { format: 'password' },
      allowed: { const: 'synthetic-private-constraint' },
    },
  },
  {
    name: 'unresolved reference',
    branches: [{ $ref: '#/$defs/missing' }, { const: 'synthetic-private-constraint' }],
    definitions: {},
  },
])(
  'redacts allOf literals in live and retained definitions with $name',
  async ({ branches, definitions }) => {
    const serverName = await create();
    mockDiscover.mockResolvedValueOnce({
      tools: [
        {
          name: 'lookup',
          inputSchema: {
            type: 'object',
            $defs: definitions,
            properties: {
              value: { allOf: branches },
              mode: { enum: ['public'], maxLength: 12 },
            },
          },
        },
      ],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    expect(tool.definition.inputSchema).toMatchObject({
      properties: { mode: { enum: ['public'], maxLength: 12 } },
    });
    expect(tool.unverifiedSchemaReasons?.inputSchema).toContain('redacted-constraint');
    const fingerprint = `sha256:${tool.fingerprint}`;
    const { body: retained } = await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/${fingerprint}`)
      .expect(200);
    expect(retained).toMatchObject({
      status: 'FOUND',
      snapshot: {
        fingerprint,
        definition: tool.definition,
        unverified_schema_reasons: tool.unverifiedSchemaReasons,
      },
    });
    expect(JSON.stringify([body, retained])).not.toContain('synthetic-private-constraint');
  },
);

it.each([
  ['inline object', { type: 'object' }],
  ['referenced object', { type: 'object' }],
  ['nested object', { type: 'object' }],
  ['default tuple', { type: 'array' }],
  ['2020-12 tuple', { type: 'array', $schema: 'https://json-schema.org/draft/2020-12/schema' }],
  ['Draft-07 tuple', { type: 'array', $schema: 'http://json-schema.org/draft-07/schema#' }],
  ['tuple with an unsupported child', { type: 'array' }],
] as const)('redacts the same child across %s allOf branches', async (kind, container) => {
  const serverName = await create();
  const secret = 'synthetic-composed-constraint';
  const left = { properties: { value: { format: 'password' } } };
  const right = { properties: { value: { const: secret } } };
  const publicObject = { properties: { value: { const: 'public' } } };
  const tupleKeyword = kind === 'Draft-07 tuple' ? 'items' : 'prefixItems';
  const currentTuple = [
    { prefixItems: [{ format: 'password' }] },
    { prefixItems: [{ const: secret }, { const: 'public-position' }] },
  ];
  const branches = {
    'inline object': [left, right],
    'referenced object': [{ $ref: '#/$defs/left' }, { $ref: '#/$defs/right' }],
    'nested object': [{ properties: { auth: left } }, { properties: { auth: right } }],
    'default tuple': currentTuple,
    '2020-12 tuple': currentTuple,
    'Draft-07 tuple': [
      { items: [{ format: 'password' }] },
      { items: [{ enum: [secret] }, { const: 'public-position' }] },
    ],
    'tuple with an unsupported child': [
      { prefixItems: [{ $schema: 'http://json-schema.org/draft-04/schema#' }] },
      currentTuple[1],
    ],
  }[kind];
  const inputSchema = {
    type: 'object' as const,
    properties: {
      display: publicObject,
      value: { ...container, allOf: branches },
    },
    ...(kind === 'referenced object' ? { $defs: { left, right } } : {}),
  };
  mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
  const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
  expect(tool.definition.inputSchema).toMatchObject({ properties: { display: publicObject } });
  if (container.type === 'array') {
    expect(tool.definition.inputSchema).toMatchObject({
      properties: {
        value: {
          allOf: expect.arrayContaining([
            { [tupleKeyword]: [expect.any(Object), { const: 'public-position' }] },
          ]),
        },
      },
    });
  }
  expect(tool.unverifiedSchemaReasons?.inputSchema).toContain(
    kind === 'tuple with an unsupported child' ? 'unsupported-dialect' : 'redacted-constraint',
  );
  const fingerprint = `sha256:${tool.fingerprint}`;
  const { body: retained } = await request(app)
    .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/${fingerprint}`)
    .expect(200);
  expect(retained).toMatchObject({
    status: 'FOUND',
    snapshot: {
      fingerprint,
      definition: tool.definition,
      unverified_schema_reasons: tool.unverifiedSchemaReasons,
    },
  });
  expect(JSON.stringify([body, retained])).not.toContain(secret);
});

it.each(
  [
    {
      dialect: '2020-12',
      uri: 'https://json-schema.org/draft/2020-12/schema',
      tuple: 'prefixItems',
      tail: 'items',
    },
    {
      dialect: 'Draft-07',
      uri: 'http://json-schema.org/draft-07/schema#',
      tuple: 'items',
      tail: 'additionalItems',
    },
  ].flatMap((dialect) =>
    (
      [
        'general credential',
        'tuple credential',
        'nested general credential',
        'nested tuple credential',
        'nested array credential',
        'whole-object const',
        'whole-object enum',
        'whole-object const with an unresolved child',
        'non-overlapping tail',
      ] as const
    ).map((kind) => ({ ...dialect, kind })),
  ),
)('projects $dialect array rules with a $kind', async ({ uri, tuple, tail, kind }) => {
  const serverName = await create();
  const secret = 'synthetic-item-constraint';
  const publicValue = 'public-array-constraint';
  const publicSibling = 'public-sibling-constraint';
  const credential = { format: 'password' };
  const nested = (value: { format: string } | { const: string }, mode?: string) => ({
    properties: { auth: { properties: { value, ...(mode ? { mode: { const: mode } } : {}) } } },
  });
  const objectLiteral = { auth: { value: secret }, mode: publicSibling };
  const publicObject = { auth: { value: publicValue } };
  const branches = {
    'general credential': [
      { [tuple]: [true], [tail]: credential },
      { [tuple]: [{ const: publicValue }, { const: secret }] },
    ],
    'tuple credential': [
      { [tuple]: [credential, { const: publicValue }] },
      { items: { const: secret } },
    ],
    'nested general credential': [
      { [tuple]: [true], [tail]: nested(credential) },
      { [tuple]: [nested({ const: publicValue }), nested({ const: secret }, publicSibling)] },
    ],
    'nested tuple credential': [
      { [tuple]: [nested(credential), nested({ const: publicValue })] },
      { items: nested({ const: secret }, publicSibling) },
    ],
    'nested array credential': [
      { items: { [tuple]: [nested(credential)] } },
      {
        [tuple]: [
          { [tuple]: [nested({ const: secret }, publicSibling), nested({ const: publicValue })] },
        ],
      },
    ],
    'whole-object const': [
      { [tuple]: [true], [tail]: nested(credential) },
      { [tuple]: [{ const: publicObject }, { const: objectLiteral }] },
    ],
    'whole-object enum': [
      { [tuple]: [nested(credential), { const: publicObject }] },
      { items: { enum: [objectLiteral] } },
    ],
    'whole-object const with an unresolved child': [
      { [tuple]: [true], [tail]: { properties: { auth: { $ref: '#/$defs/missing' } } } },
      { [tuple]: [{ const: publicObject }, { const: objectLiteral }] },
    ],
    'non-overlapping tail': [
      { [tuple]: [credential] },
      { [tuple]: [true], [tail]: { const: publicValue } },
    ],
  };
  mockDiscover.mockResolvedValueOnce({
    tools: [
      {
        name: 'lookup',
        inputSchema: {
          type: 'object',
          $schema: uri,
          properties: { value: { type: 'array', allOf: branches[kind] } },
        },
      },
    ],
  });
  const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
  const safeSchema = JSON.stringify(tool.definition.inputSchema);
  expect(safeSchema).toContain(publicValue);
  if (kind.startsWith('nested') || kind.startsWith('whole-object')) {
    expect(safeSchema).toContain(publicSibling);
  }
  expect(safeSchema).not.toContain(secret);
  expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(
    kind === 'non-overlapping tail' ? undefined : ['redacted-constraint'],
  );
  const { body: retained } = await request(app)
    .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/sha256:${tool.fingerprint}`)
    .expect(200);
  expect(retained).toMatchObject({
    status: 'FOUND',
    snapshot: { definition: tool.definition },
  });
  expect(retained.snapshot.unverified_schema_reasons).toEqual(tool.unverifiedSchemaReasons);
});

it.each([
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema', 'prefixItems', '$defs'],
  ['Draft-07', 'http://json-schema.org/draft-07/schema#', 'items', 'definitions'],
])('redacts contains overlaps and audits public changes in %s', async (_, dialect, tuple, defs) => {
  const serverName = await create();
  const fixture = 'fixture-array-value';
  const inspect = async (label: string) => {
    const inputSchema = {
      type: 'object' as const,
      $schema: dialect,
      [defs]: { rule: { contains: { properties: { value: { format: 'password' } } } } },
      properties: {
        records: {
          allOf: [
            { $ref: '#/' + defs + '/rule' },
            { [tuple]: [true, { const: { value: fixture, label } }] },
          ],
        },
      },
    };
    mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(['redacted-constraint']);
    expect(tool.definition.inputSchema).toMatchObject({
      properties: {
        records: {
          allOf: expect.arrayContaining([
            { [tuple]: [true, { const: { value: '[redacted]', label } }] },
          ]),
        },
      },
    });
    expect(JSON.stringify(body)).not.toContain(fixture);
    return tool;
  };
  const first = await inspect('first');
  const second = await inspect('second');
  expect(second.fingerprint).not.toBe(first.fingerprint);
  for (const tool of [first, second]) {
    const { body } = await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/sha256:${tool.fingerprint}`)
      .expect(200);
    expect(body).toMatchObject({
      status: 'FOUND',
      snapshot: {
        definition: tool.definition,
        unverified_schema_reasons: tool.unverifiedSchemaReasons,
      },
    });
  }
  const stored = await mongoose.connection
    .db!.collection('governance_mcp_definition_snapshots')
    .find({ 'snapshot.resource_id': first.id })
    .toArray();
  expect(stored).toHaveLength(2);
  expect(JSON.stringify(stored)).not.toContain(fixture);
  const events = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
  expect(events.map(({ payload }) => payload.definition_change)).toEqual([
    {
      tool_id: first.id,
      previous_fingerprint: first.fingerprint,
      current_fingerprint: second.fingerprint,
      changed_fields: ['inputSchema'],
    },
  ]);
});

describe.each([
  ['2020-12', 'https://json-schema.org/draft/2020-12/schema', '$defs'],
  ['Draft-07', 'http://json-schema.org/draft-07/schema#', 'definitions'],
])('%s overlapping object constraints', (_, dialect, definitionsKey) => {
  const privateValue = { const: 'fixture-only-value' };
  const privateFormat = { format: 'password' };
  const publicValue = { const: 'public-label' };
  it.each([
    [
      'conditional child and a mandatory property',
      { anyOf: [{ properties: { value: privateFormat } }, { type: 'object' }] },
      { properties: { value: privateValue, label: publicValue } },
    ],
    [
      'conditional rules in independent branches',
      { oneOf: [{ properties: { value: privateFormat } }, {}] },
      { anyOf: [{ properties: { value: privateValue, label: publicValue } }, {}] },
    ],
    [
      'dependent property rule',
      {
        [definitionsKey === '$defs' ? 'dependentSchemas' : 'dependencies']: {
          enabled: { properties: { value: privateFormat } },
        },
      },
      { properties: { value: privateValue, label: publicValue } },
    ],
    [
      'matching patterns',
      { patternProperties: { '^v': privateFormat } },
      { patternProperties: { '^v': privateValue } },
    ],
    [
      'uncertain patterns',
      { patternProperties: { 'v.*': privateFormat } },
      { patternProperties: { '.*e': privateValue } },
    ],
    [
      'catch-all rules',
      { additionalProperties: privateFormat },
      { additionalProperties: privateValue },
    ],
    [
      'pattern and named property',
      { patternProperties: { '^v': privateFormat } },
      { properties: { value: privateValue, label: publicValue } },
    ],
    [
      'nested rules',
      { additionalProperties: { properties: { inner: privateFormat } } },
      { patternProperties: { '^v': { properties: { inner: privateValue } } } },
    ],
  ] as const)('projects %s through inspection and exact lookup', async (_, left, right) => {
    const serverName = await create();
    const inputSchema = {
      type: 'object' as const,
      $schema: dialect,
      [definitionsKey]: { rules: right },
      properties: {
        label: publicValue,
        value: { allOf: [left, { $ref: '#/' + definitionsKey + '/rules' }] },
      },
    };
    mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    expect(tool.definition.inputSchema).toMatchObject({ properties: { label: publicValue } });
    if ('properties' in right) {
      expect(tool.definition.inputSchema).toMatchObject({
        [definitionsKey]: { rules: { properties: { label: publicValue } } },
      });
    }
    expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(['redacted-constraint']);
    const { body: retained } = await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/sha256:${tool.fingerprint}`)
      .expect(200);
    expect(retained).toMatchObject({
      status: 'FOUND',
      snapshot: {
        definition: tool.definition,
        unverified_schema_reasons: tool.unverifiedSchemaReasons,
      },
    });
    const stored = await mongoose.connection
      .db!.collection('governance_mcp_definition_snapshots')
      .find({ 'snapshot.resource_id': tool.id })
      .toArray();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify([body, retained, stored])).not.toContain(privateValue.const);
  });

  it.each([
    'whole object',
    'disjoint patterns',
    definitionsKey === '$defs' ? 'evaluated property' : 'ignored Draft-07 fallback',
  ])('retains and audits a public literal (%s)', async (form) => {
    const serverName = await create();
    const inspect = async (value: string) => {
      const publicBranch =
        form === 'whole object'
          ? { const: { public: value } }
          : { patternProperties: { '^alpha$': { const: value } } };
      const rules =
        form === 'whole object'
          ? {
              patternProperties: { '^public$': { type: 'string' } },
              additionalProperties: privateFormat,
            }
          : form === 'ignored Draft-07 fallback'
            ? { unevaluatedProperties: privateFormat }
            : { patternProperties: { '^beta$': privateFormat } };
      const inputSchema = {
        type: 'object' as const,
        $schema: dialect,
        [definitionsKey]: { rules },
        ...(form === 'evaluated property' && { unevaluatedProperties: privateFormat }),
        allOf: [{ $ref: '#/' + definitionsKey + '/rules' }, publicBranch],
      };
      mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
      const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
      const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
      expect(tool.unverifiedSchemaReasons).toBeUndefined();
      expect(tool.definition.inputSchema).toMatchObject({
        allOf: expect.arrayContaining([publicBranch]),
      });
      return tool;
    };
    const before = await inspect('first');
    const after = await inspect('second');
    expect(after.fingerprint).not.toBe(before.fingerprint);
    for (const tool of [before, after]) {
      const { body } = await request(app)
        .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/sha256:${tool.fingerprint}`)
        .expect(200);
      expect(body).toMatchObject({ status: 'FOUND', snapshot: { definition: tool.definition } });
      expect(body.snapshot.unverified_schema_reasons).toBeUndefined();
    }
    const events = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
    expect(events.map(({ payload }) => payload.definition_change)).toEqual([
      {
        tool_id: before.id,
        previous_fingerprint: before.fingerprint,
        current_fingerprint: after.fingerprint,
        changed_fields: ['inputSchema'],
      },
    ]);
  });
});

describe('reference use and retained comparison status', () => {
  const privateSample = 'synthetic-private-sample';
  const draft07 = 'http://json-schema.org/draft-07/schema#';
  const current = 'https://json-schema.org/draft/2020-12/schema';

  async function inspectAndRecheck(
    server: string,
    inputSchema: Tool['inputSchema'],
    verified: boolean,
  ) {
    mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
    const { body } = await request(app).get(`/servers/${server}/inspect`).expect(200);
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    const fingerprint = `sha256:${tool.fingerprint}`;
    const retained = await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/${fingerprint}`)
      .expect(200);
    expect(retained.body.snapshot.definition).toEqual(tool.definition);
    expect(JSON.stringify([body, retained.body])).not.toContain(privateSample);
    const reasons = verified ? undefined : ['redacted-constraint'];
    expect(tool.unverifiedSchemaReasons?.inputSchema).toEqual(reasons);
    expect(retained.body.snapshot.unverified_schema_reasons?.inputSchema).toEqual(reasons);
    const observed = observeMCPDefinitions([{ name: 'lookup', inputSchema }], {
      type: 'sse',
      url: config.url,
    });
    const [caller] = liveOAuthToolDefinitions(
      body.governance.connection.id,
      observed.tools,
      [tool],
      {},
    );
    expect(caller.fingerprint).toBe(tool.fingerprint);
    expect(caller.definition).toEqual(tool.definition);
    expect(caller.unverifiedSchemaReasons?.inputSchema).toEqual(reasons);
    const review = await request(app)
      .post('/definitions/review')
      .send({
        administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
        kind: 'MCP_TOOL',
        resource_id: tool.id,
        fingerprint,
        observation_id: body.adminObservationId,
      })
      .expect(200);
    expect(review.body).toMatchObject(
      verified ? { status: 'MATCHED' } : { status: 'UNAVAILABLE', reason: 'UNVERIFIED' },
    );
    return tool;
  }

  async function comparePlans(
    inspect: (plan: string) => Promise<MCPGovernanceDefinitions['tools'][number]>,
    changed: boolean,
  ) {
    const before = await inspect('standard');
    const after = await inspect('premium');
    expect(after.fingerprint !== before.fingerprint).toBe(changed);
    const events = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
    expect(events.map(({ payload }) => payload.definition_change)).toEqual(
      changed
        ? [
            {
              tool_id: after.id,
              previous_fingerprint: before.fingerprint,
              current_fingerprint: after.fingerprint,
              changed_fields: ['inputSchema'],
            },
          ]
        : [],
    );
    return after;
  }

  it.each([
    { kind: 'sample', verified: true },
    { kind: 'active constraint', verified: false },
  ])('isolates a child reference while masking its retained $kind', async ({ verified }) => {
    const server = await create();
    const parent = { $ref: '#/$defs/record' };
    const inspect = (plan: string) =>
      inspectAndRecheck(
        server,
        {
          $schema: current,
          type: 'object',
          $defs: {
            record: {
              properties: {
                value: {
                  type: 'string',
                  default: privateSample,
                  ...(!verified && { const: privateSample }),
                },
              },
            },
          },
          properties: {
            protected: { ...parent, properties: { value: { format: 'password' } } },
            unqualified: parent,
            plan: { $ref: '#/$defs/record/properties/value', const: plan },
          },
        },
        verified,
      );
    const after = await comparePlans(inspect, true);
    expect(after.definition.inputSchema).toMatchObject({
      properties: { plan: { const: 'premium' } },
    });
  });

  it('keeps an active reference unverified if masking removes its target under an ignored sibling', async () => {
    const server = await create();
    const tool = await inspectAndRecheck(
      server,
      {
        type: 'object',
        $schema: draft07,
        definitions: { text: { type: 'string' } },
        properties: {
          label: {
            $ref: '#/definitions/text',
            format: 'password',
            const: { type: 'string', default: privateSample },
          },
          consumer: { $ref: '#/properties/label/const' },
        },
      },
      false,
    );
    expect(tool.definition.inputSchema).toMatchObject({
      properties: { consumer: { $ref: '#/properties/label/const' } },
    });
  });

  it.each([
    { dialect: draft07, targetFormat: 'plain', verified: true },
    { dialect: draft07, targetFormat: 'password', verified: false },
    { dialect: current, targetFormat: 'plain', verified: false },
  ])(
    'classifies reference siblings under $dialect with a $targetFormat target',
    async ({ dialect, targetFormat, verified }) => {
      const definitions = dialect === draft07 ? 'definitions' : '$defs';
      const ref = { $ref: '#/' + definitions + '/subject' };
      const server = await create();
      const tool = await inspectAndRecheck(
        server,
        {
          type: 'object',
          $schema: dialect,
          [definitions]: {
            subject: {
              type: 'string',
              format: targetFormat,
              ...(targetFormat === 'password' && { const: privateSample }),
            },
          },
          properties: {
            label: { ...ref, format: 'password', const: privateSample, default: privateSample },
          },
        },
        verified,
      );
      expect(tool.definition.inputSchema).toMatchObject({ properties: { label: ref } });
    },
  );

  it.each([
    { kind: 'shared public type', shared: true, draft07: false, masked: false },
    { kind: 'shared password type', shared: true, draft07: false, masked: true },
    { kind: 'Draft-07 reference siblings', shared: false, draft07: true, masked: false },
    { kind: '2020-12 reference siblings', shared: false, draft07: false, masked: true },
  ])('retains and audits constraints with $kind', async ({ shared, draft07, masked }) => {
    const serverName = await create();
    const definitions = draft07 ? 'definitions' : '$defs';
    const ref = { $ref: '#/' + definitions + '/shared' };
    const inspect = async (plan: string) => {
      const publicRule = { properties: { plan: { const: plan } } };
      const inputSchema = {
        type: 'object' as const,
        $schema: draft07
          ? 'http://json-schema.org/draft-07/schema#'
          : 'https://json-schema.org/draft/2020-12/schema',
        [definitions]: {
          shared: shared
            ? { type: 'string', default: privateSample, ...(masked && { format: 'password' }) }
            : {},
        },
        ...(shared
          ? { properties: { apiKey: ref, plan: { ...ref, const: plan } } }
          : { allOf: [{ ...ref, properties: { plan: { format: 'password' } } }, publicRule] }),
      };
      const tool = await inspectAndRecheck(serverName, inputSchema, !masked);
      const expectedPlan = masked ? '[redacted]' : plan;
      expect(tool.definition.inputSchema).toMatchObject(
        shared
          ? { properties: { plan: { ...ref, const: expectedPlan } } }
          : {
              allOf: expect.arrayContaining([{ properties: { plan: { const: expectedPlan } } }]),
            },
      );
      return tool;
    };
    await comparePlans(inspect, !masked);
  });
});

it.each([
  ['http://json-schema.org/draft-07/schema#', 'definitions', 'dependentSchemas'],
  ['https://json-schema.org/draft/2020-12/schema', '$defs', 'dependencies'],
])(
  'audits a public dependency literal only when its value changes under %s',
  async ($schema, defs, inactive) => {
    const serverName = await create();
    const id = 'https://schemas.example/catalog';
    const inspect = async (label: string, fragment: string) => {
      const inputSchema = {
        type: 'object' as const,
        $schema,
        $id: id,
        properties: { choice: { $ref: id + fragment } },
        [defs]: {
          choice: {
            [inactive]: { enabled: { properties: { label: { format: 'password' } } } },
            const: { enabled: true, label },
          },
        },
      };
      mockDiscover.mockResolvedValueOnce({ tools: [{ name: 'lookup', inputSchema }] });
      const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
      const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
      expect(tool.unverifiedSchemaReasons).toBeUndefined();
      expect(tool.definition.inputSchema).toMatchObject({
        [defs]: { choice: { const: { enabled: true, label } } },
        properties: { choice: { $ref: id + '#/' + defs + '/choice' } },
      });
      return tool;
    };
    const encoded = '#%2F' + encodeURIComponent(defs) + '%2Fchoice';
    const first = await inspect('standard', '#/' + defs + '/choice');
    const equivalent = await inspect('standard', encoded);
    expect(equivalent.definition).toEqual(first.definition);
    expect(equivalent.fingerprint).toBe(first.fingerprint);
    const changed = await inspect('premium', encoded);
    expect(changed.fingerprint).not.toBe(first.fingerprint);
    for (const tool of [first, changed]) {
      const { body } = await request(app)
        .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/sha256:${tool.fingerprint}`)
        .expect(200);
      expect(body).toMatchObject({ status: 'FOUND', snapshot: { definition: tool.definition } });
    }
    const events = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
    expect(events.map(({ payload }) => payload.definition_change)).toEqual([
      {
        tool_id: first.id,
        previous_fingerprint: first.fingerprint,
        current_fingerprint: changed.fingerprint,
        changed_fields: ['inputSchema'],
      },
    ]);
  },
);

it('redacts old saved tool constraints on both reads and removes them on refresh', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const path = `/servers/${serverName}`;
  mockDiscover.mockResolvedValueOnce({
    tools: [
      {
        name: 'lookup',
        inputSchema: {
          type: 'object',
          properties: { password: { type: 'string', pattern: '^synthetic-constraint$' } },
        },
      },
    ],
  });
  const first = (
    await request(app)
      .get(path + '/inspect')
      .expect(200)
  ).body.governance as MCPGovernanceDefinitions;
  const safeTool = first.tools[0];
  expect(safeTool.definition.inputSchema).toEqual({
    type: 'object',
    properties: { password: { type: 'string', pattern: '[redacted]' } },
  });

  await models.MCPGovernanceTool.updateOne(
    { _id: safeTool.id },
    {
      $set: {
        'tool.definition.inputSchema.properties.password.pattern': '^synthetic-constraint$',
        'tool.fingerprint': '1'.repeat(64),
        fingerprintParts: { legacy: '2'.repeat(64) },
      },
    },
  );
  const read = () => request(app).get(`/definitions/${dbId}`).expect(200);
  expect((await read()).body).toEqual(first);
  expect(
    (
      await request(app)
        .get(path + '/definitions')
        .expect(200)
    ).body,
  ).toEqual(first);

  mockReinitialize.mockResolvedValueOnce({ success: true, oauthRequired: false, tools: [] });
  await request(app)
    .post(path + '/reinitialize')
    .expect(200);
  const unavailable = { ...safeTool, available: false, changedFields: ['inputSchema'] };
  expect((await read()).body.tools).toEqual([unavailable]);
  const stored = await models.MCPGovernanceTool.findById(safeTool.id)
    .select('+fingerprintParts')
    .lean();
  expect(stored?.tool).toEqual(unavailable);
  expect(stored?.fingerprintParts).toBeUndefined();
});

it('does not fingerprint credential rotation and display edits, but audits endpoint changes', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const read = async () =>
    (await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions;
  const patch = (next: typeof config) =>
    request(app).patch(`/servers/${serverName}`).send({ config: next }).expect(200);
  const tool = { name: 'lookup', inputSchema: { type: 'object' } };
  mockDiscover.mockResolvedValueOnce({ tools: [tool], serverInstructions: 'Use approved records' });
  await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const first = await read();
  expect(first.connection.definition.serverInstructions).toBe('Use approved records');
  await outbox().deleteMany({});

  const rotated = {
    ...config,
    title: 'Changed display title',
    apiKey: { ...config.apiKey, key: 'rotated-service-key' },
  };
  await patch(rotated);
  expect(await read()).toEqual(first);
  expect(await outbox().countDocuments({ 'payload.action': 'mcp.definition.changed' })).toBe(0);

  await patch({ ...rotated, url: 'https://mcp.example/other' });
  const next = await read();
  expect(next.connection.id).toBe(dbId);
  expect(next.connection.fingerprint).not.toBe(first.connection.fingerprint);
  expect(next.connection.changedFields).toEqual(['endpoint', 'serverInstructions']);
  expect(next.connection.definition.serverInstructions).toBeUndefined();
  expect(next.tools).toEqual(first.tools);
  expect(JSON.stringify(next)).not.toContain(rotated.apiKey.key);
  expect(await outbox().findOne({ 'payload.action': 'mcp.definition.changed' })).toMatchObject({
    payload: {
      resource: { type: 'mcp_connection', id: dbId },
      definition_change: {
        previous_fingerprint: first.connection.fingerprint,
        current_fingerprint: next.connection.fingerprint,
        changed_fields: ['endpoint', 'serverInstructions'],
      },
    },
  });
  mockDiscover.mockResolvedValueOnce({ tools: [] });
  await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  expect((await read()).tools).toEqual([{ ...first.tools[0], available: false }]);
});

it('ignores rotated credentials echoed in server instructions but audits changes to the instructions', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const path = '/servers/' + serverName;
  const inspect = async (serverInstructions: string) => {
    mockDiscover.mockResolvedValueOnce({ tools: [], serverInstructions });
    const { body } = await request(app)
      .get(path + '/inspect')
      .expect(200);
    return (body.governance as MCPGovernanceDefinitions).connection;
  };
  const changes = () => outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
  const before = await inspect(`Use approved records. Session: ${config.apiKey.key}`);
  expect(before.definition.serverInstructions).toBe('Use approved records. Session: [redacted]');
  await outbox().deleteMany({ 'payload.action': 'mcp.definition.changed' });

  const key = 'rotated-mcp-service-key';
  await request(app)
    .patch(path)
    .send({ config: { ...config, apiKey: { ...config.apiKey, key } } })
    .expect(200);
  expect(await inspect(`Use approved records. Session: ${key}`)).toEqual(before);
  expect(await changes()).toEqual([]);

  const changed = await inspect(`Use approved invoices. Session: ${key}`);
  const { body } = await request(app)
    .get('/definitions/' + dbId)
    .expect(200);
  expect(body.connection).toEqual(changed);
  expect(changed.definition.serverInstructions).toBe('Use approved invoices. Session: [redacted]');
  expect(changed.fingerprint).not.toBe(before.fingerprint);
  expect((await changes()).map(({ payload }) => payload.definition_change)).toEqual([
    {
      previous_fingerprint: before.fingerprint,
      current_fingerprint: changed.fingerprint,
      changed_fields: ['serverInstructions'],
    },
  ]);
});

it('audits a public-to-confidential OAuth transition without auditing secret rotation', async () => {
  const publicConfig = {
    type: 'sse',
    url: 'https://mcp.example/oauth-client',
    title: 'Pinned OAuth client',
    oauth: {
      client_id: 'pinned-client',
      authorization_url: 'https://identity.example/authorize',
      token_url: 'https://identity.example/token',
    },
  };
  const { dbId, serverName } = (
    await request(app).post('/servers').send({ config: publicConfig }).expect(201)
  ).body;
  const read = async () =>
    ((await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions)
      .connection;
  const setSecret = (client_secret: string) =>
    request(app)
      .patch(`/servers/${serverName}`)
      .send({ config: { ...publicConfig, oauth: { ...publicConfig.oauth, client_secret } } })
      .expect(200);
  const changes = () =>
    outbox()
      .find({ 'payload.resource.id': dbId, 'payload.action': 'mcp.definition.changed' })
      .toArray();

  const before = await read();
  expect(before.definition.oauth?.tokenEndpointAuthMethod).toBe('none');
  await setSecret('synthetic-initial-oauth-secret');
  const after = await read();
  expect(after.definition.oauth?.tokenEndpointAuthMethod).toBe('client_secret_basic');
  await setSecret('synthetic-rotated-oauth-secret');
  expect(await read()).toEqual(after);
  expect(await changes()).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({
        definition_change: {
          previous_fingerprint: before.fingerprint,
          current_fingerprint: after.fingerprint,
          changed_fields: ['oauth'],
        },
      }),
    }),
  ]);
  expect(JSON.stringify(after)).not.toContain('synthetic-initial-oauth-secret');
});

it.each([
  ['route-marker', 'different-key'],
  ['different-key', 'route-marker'],
] as const)(
  'fingerprints the endpoint again only if rotation changes the visible endpoint (%s → %s)',
  async (key, rotatedKey) => {
    const url = 'https://mcp.example/search/route-marker';
    const connectionConfig = { ...config, url, apiKey: { ...config.apiKey, key } };
    const { dbId, serverName } = (
      await request(app).post('/servers').send({ config: connectionConfig }).expect(201)
    ).body;
    const path = `/servers/${serverName}`;
    const read = async () =>
      (await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions;
    const before = (await read()).connection;
    await request(app)
      .patch(path)
      .send({ config: { ...connectionConfig, apiKey: { ...config.apiKey, key: rotatedKey } } })
      .expect(200);
    mockDiscover.mockResolvedValueOnce({ tools: [] });
    await request(app)
      .get(path + '/inspect')
      .expect(200);
    const after = (await read()).connection;
    const newlyMasked = rotatedKey === 'route-marker';
    expect(after).toMatchObject({
      changedFields: newlyMasked ? ['endpoint'] : [],
      definition: { endpoint: 'https://mcp.example/search/[redacted]' },
    });
    expect(after.fingerprint === before.fingerprint).toBe(!newlyMasked);
    const changes = () => outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
    const rotationEvents = newlyMasked
      ? [
          {
            previous_fingerprint: before.fingerprint,
            current_fingerprint: after.fingerprint,
            changed_fields: ['endpoint'],
          },
        ]
      : [];
    expect((await changes()).map(({ payload }) => payload.definition_change)).toEqual(
      rotationEvents,
    );

    await request(app)
      .patch(path)
      .send({
        config: {
          ...connectionConfig,
          url: 'https://mcp.example/search/new-route',
          apiKey: { ...config.apiKey, key: rotatedKey },
        },
      })
      .expect(200);
    const edited = (await read()).connection;
    expect(edited.fingerprint).not.toBe(before.fingerprint);
    expect((await changes()).map(({ payload }) => payload.definition_change)).toEqual([
      ...rotationEvents,
      {
        previous_fingerprint: after.fingerprint,
        current_fingerprint: edited.fingerprint,
        changed_fields: ['endpoint'],
      },
    ]);
  },
);

it.each([
  ['workspace', 'rotated-test-key', false],
  ['initial-test-key', 'workspace', true],
] as const)(
  'fingerprints remasked snapshots only when their visible content changes (%s → %s)',
  async (key, rotatedKey, newlyMasked) => {
    const original = { ...config, apiKey: { ...config.apiKey, key } };
    const field = rotatedKey === 'workspace' ? 'workspace' : 'collection';
    const { dbId, serverName } = (
      await request(app).post('/servers').send({ config: original }).expect(201)
    ).body;
    const path = `/servers/${serverName}`;
    const read = async () =>
      (await request(app).get(`/definitions/${dbId}`).expect(200)).body as MCPGovernanceDefinitions;
    const tool = (variant = false) => ({
      name: 'lookup_workspace',
      description: 'Look up workspace records',
      inputSchema: {
        type: 'object' as const,
        properties: {
          [field + 'AccessToken']: {
            type: 'string',
            default: 'example-only-value',
            pattern: '^example-only-constraint$',
          },
          [field]: { type: 'string', minLength: variant ? 2 : 1 },
        },
      },
    });
    const inspect = async (variant = false) => {
      mockDiscover.mockResolvedValueOnce({
        serverInstructions: 'Use workspace records',
        tools: [tool(variant)],
      });
      await request(app)
        .get(path + '/inspect')
        .expect(200);
    };

    await inspect();
    const initial = await read();
    await outbox().deleteMany({ 'payload.action': 'mcp.definition.changed' });
    await request(app)
      .patch(path)
      .send({ config: { ...original, apiKey: { ...config.apiKey, key: rotatedKey } } })
      .expect(200);
    // Saving can re-mask already saved tools before another complete discovery.
    const saved = await read();
    expect(saved.tools[0].fingerprint === initial.tools[0].fingerprint).toBe(!newlyMasked);
    await inspect();
    const rotated = await read();
    expect(rotated.connection).toMatchObject({
      definition: { serverInstructions: 'Use [redacted] records' },
      changedFields: newlyMasked ? ['serverInstructions'] : initial.connection.changedFields,
    });
    expect(rotated.connection.fingerprint === initial.connection.fingerprint).toBe(!newlyMasked);
    expect(rotated.tools[0]).toMatchObject({
      id: initial.tools[0].id,
      definition: { description: 'Look up [redacted] records' },
      changedFields: newlyMasked ? ['description', 'inputSchema', 'name'] : [],
    });
    expect(rotated.tools[0].fingerprint).toBe(saved.tools[0].fingerprint);
    const { MCPConnection } = await import('~/mcp/connection');
    const serverConfig: ParsedServerConfig = {
      dbId,
      type: 'sse',
      url: original.url,
      apiKey: { source: 'admin', authorization_type: 'bearer', key: rotatedKey },
    };
    const dispatch = new MCPConnection({
      serverName,
      serverConfig,
      useSSRFProtection: false,
    });
    Object.assign(dispatch, { transport: {}, connectionState: 'connected' });
    jest.spyOn(dispatch, 'fetchTools').mockResolvedValue([tool()]);
    const observe = () => dispatch.observeToolForDispatch('lookup_workspace');
    const caller = await schemas.tenantStorage.run({}, observe);
    expect(caller).toMatchObject({
      status: 'unverified',
      tool: {
        fingerprint: rotated.tools[0].fingerprint,
        definition: rotated.tools[0].definition,
      },
    });
    await expect(
      schemas.tenantStorage.run({ tenantId: 'another-tenant' }, observe),
    ).resolves.toEqual({
      status: 'unavailable',
      reason: 'UNAVAILABLE',
      resource: 'MCP_CONNECTION',
    });

    const stored = await schemas.runAsSystem(() =>
      models.MCPServer.findById(dbId).select('+governanceInstructionComparisonTag').lean(),
    );
    expect(stored?.governanceInstructionComparisonTag).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(rotated)).not.toContain(stored!.governanceInstructionComparisonTag!);
    const storedTool = await models.MCPGovernanceTool.findById(rotated.tools[0].id)
      .select('+comparisonTags +fingerprintParts')
      .lean();
    expect(storedTool?.comparisonTags?.description).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(rotated)).not.toContain(storedTool!.comparisonTags!.description!);
    expect(storedTool?.fingerprintParts).toBeUndefined();
    expect(JSON.stringify(stored?.governanceConnectionDefinition)).not.toContain(
      'example-only-value',
    );
    expect(JSON.stringify(rotated)).not.toContain('example-only-');
    expect(JSON.stringify(storedTool)).not.toContain('example-only-');
    const definitionChanges = () =>
      outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
    const rotationEvents = newlyMasked
      ? [
          {
            previous_fingerprint: initial.connection.fingerprint,
            current_fingerprint: rotated.connection.fingerprint,
            changed_fields: ['serverInstructions'],
          },
          {
            tool_id: initial.tools[0].id,
            previous_fingerprint: initial.tools[0].fingerprint,
            current_fingerprint: rotated.tools[0].fingerprint,
            changed_fields: ['description', 'inputSchema', 'name'],
          },
        ]
      : [];
    expect((await definitionChanges()).map(({ payload }) => payload.definition_change)).toEqual(
      rotationEvents,
    );

    await inspect(true);
    const edited = await read();
    expect(edited.tools[0].fingerprint).not.toBe(rotated.tools[0].fingerprint);
    await inspect();
    const restored = await read();
    expect(restored.tools[0].definition).toEqual(rotated.tools[0].definition);
    expect(restored.tools[0].fingerprint).toBe(rotated.tools[0].fingerprint);
    await inspect();
    expect(await read()).toEqual(restored);
    expect((await definitionChanges()).map(({ payload }) => payload.definition_change)).toEqual([
      ...rotationEvents,
      {
        tool_id: initial.tools[0].id,
        changed_fields: ['inputSchema'],
        previous_fingerprint: rotated.tools[0].fingerprint,
        current_fingerprint: edited.tools[0].fingerprint,
      },
      {
        tool_id: initial.tools[0].id,
        changed_fields: ['inputSchema'],
        previous_fingerprint: edited.tools[0].fingerprint,
        current_fingerprint: restored.tools[0].fingerprint,
      },
    ]);
  },
);

it('retains a caller-only snapshot without publishing it as the administrator observation', async () => {
  const serverName = await create();
  const tool = { name: 'lookup', inputSchema: { type: 'object' as const } };
  mockDiscover.mockResolvedValueOnce({ tools: [{ ...tool, description: 'Administrator view' }] });
  const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const { connection, tools } = body.governance as MCPGovernanceDefinitions;
  const { MCPConnection } = await import('~/mcp/connection');
  const serverConfig: ParsedServerConfig = {
    ...config,
    type: 'sse',
    dbId: connection.id,
    apiKey: { ...config.apiKey, source: 'admin', authorization_type: 'bearer' },
  };
  const caller = new MCPConnection({
    serverName,
    serverConfig,
    useSSRFProtection: false,
  });
  Object.assign(caller, { transport: {}, connectionState: 'connected' });
  jest.spyOn(caller, 'fetchTools').mockResolvedValue([{ ...tool, description: 'Caller view' }]);
  const instructions = jest.spyOn(caller.client, 'getInstructions').mockReturnValue('Caller view');
  const observe = () =>
    schemas.tenantStorage.run({}, () => caller.observeToolForDispatch('lookup'));
  const result = await observe();
  expect(result.status).toBe('verified');
  if (result.status !== 'verified') throw new Error('Expected verified caller definition');
  expect(result.tool.id).toBe(tools[0].id);
  expect(result.tool.fingerprint).not.toBe(tools[0].fingerprint);
  expect(result.connection.definition.serverInstructions).toBe('Caller view');
  expect(result.connection.fingerprint).not.toBe(connection.fingerprint);
  instructions.mockReturnValue('New caller instructions');
  const next = await observe();
  expect(next.status).toBe('verified');
  if (next.status !== 'verified') throw new Error('Expected a verified changed connection');
  expect(next.tool).toEqual(result.tool);
  expect(next.connection.fingerprint).not.toBe(result.connection.fingerprint);
  for (const observed of [result.connection, next.connection]) {
    const fingerprint = `sha256:${observed.fingerprint}`;
    const { body: retained } = await request(app)
      .get(`/definitions/snapshot/MCP_CONNECTION/${observed.id}/${fingerprint}`)
      .expect(200);
    expect(retained).toMatchObject({
      status: 'FOUND',
      snapshot: { fingerprint, definition: observed.definition },
    });
  }
  const exact = `/definitions/snapshot/MCP_TOOL/${result.tool.id}/sha256:${result.tool.fingerprint}`;
  expect((await request(app).get(exact).expect(200)).body).toMatchObject({
    status: 'FOUND',
    snapshot: { definition: result.tool.definition },
  });
  expect((await request(app).get(`/definitions/${connection.id}`).expect(200)).body).toEqual({
    connection,
    tools,
  });
  expect(await observe()).toMatchObject({
    status: 'verified',
    tool: result.tool,
    connection: next.connection,
  });
});

it.each([
  ...['(0x)', '(?:0x)', '(?:0[xX])', '(?:0x|0X)'].flatMap((prefix) =>
    ['?', '{0,1}'].map((optional) => [prefix + optional, `^${prefix}${optional}HEX$`] as const),
  ),
  ['prefixed arm first', '^(?:0xHEX|HEX)$'] as const,
  ['unprefixed arm first', '^(?:HEX|0xHEX)$'] as const,
  ['separately anchored prefixed arm first', '^0xHEX$|^HEX$'] as const,
  ['separately anchored unprefixed arm first', '^HEX$|^0xHEX$'] as const,
])('audits changed hexadecimal lengths with the %s form', async (_, template) => {
  const serverName = await create();
  const inspect = async (length: number) => {
    const pattern = template.replaceAll('HEX', `[A-Fa-f0-9]{${length}}`);
    mockDiscover.mockResolvedValueOnce({
      tools: [
        {
          name: 'lookup',
          inputSchema: {
            type: 'object',
            properties: {
              token: { type: 'string', pattern },
            },
          },
        },
      ],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    expect(tool.unverifiedSchemaReasons).toBeUndefined();
    expect(tool.definition.inputSchema).toMatchObject({ properties: { token: { pattern } } });
    return tool;
  };
  const before = await inspect(32);
  const after = await inspect(64);
  expect(after.fingerprint).not.toBe(before.fingerprint);
  const events = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
  expect(events.map(({ payload }) => payload.definition_change)).toEqual([
    {
      tool_id: before.id,
      previous_fingerprint: before.fingerprint,
      current_fingerprint: after.fingerprint,
      changed_fields: ['inputSchema'],
    },
  ]);
});

it('clears a resolved reference reason while keeping an unrelated credential masked', async () => {
  const serverName = await create();
  const inspect = async (reference: string) => {
    mockDiscover.mockResolvedValueOnce({
      tools: [
        {
          name: 'lookup',
          inputSchema: {
            type: 'object',
            description: `Use ${config.apiKey.key}`,
            properties: { filter: { $ref: reference } },
          },
        },
      ],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    return (body.governance as MCPGovernanceDefinitions).tools[0];
  };
  const opaque = await inspect('/schema?selector=private-fixture');
  expect(opaque.unverifiedSchemaReasons).toEqual({ inputSchema: ['redacted-reference'] });
  const verified = await inspect('/schema');
  expect(verified.definition).toEqual(opaque.definition);
  expect(verified.definition.inputSchema.description).toBe('Use [redacted]');
  expect(verified.unverifiedSchemaReasons).toBeUndefined();
  expect(verified.fingerprint).not.toBe(opaque.fingerprint);
});

it.each(['inspect', 'reinitialize'] as const)(
  'invalidates previous administrator evidence after an ambiguous %s',
  async (entryPoint) => {
    const serverName = await create();
    const route = `/servers/${serverName}/inspect`;
    const tool = { name: 'lookup', inputSchema: { type: 'object' as const } };
    mockDiscover.mockResolvedValueOnce({ tools: [tool] });
    const { body: observed } = await request(app).get(route).expect(200);
    const ambiguous = { tools: [tool, { ...tool, description: 'Conflicting' }] };
    if (entryPoint === 'inspect') {
      mockDiscover.mockResolvedValueOnce(ambiguous);
      const { body } = await request(app).get(route).expect(200);
      expect(body).toMatchObject({
        success: false,
        incomplete: true,
        governance: observed.governance,
      });
      expect(body.adminObservationId).toBeUndefined();
    } else {
      mockReinitialize.mockResolvedValueOnce({ ...ambiguous, success: true });
      await request(app).post(`/servers/${serverName}/reinitialize`).expect(500);
    }
    const entry = (observed.governance as MCPGovernanceDefinitions).tools[0];
    const recheck = await request(app)
      .post('/definitions/review')
      .send({
        administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
        kind: 'MCP_TOOL',
        resource_id: entry.id,
        fingerprint: `sha256:${entry.fingerprint}`,
        observation_id: observed.adminObservationId,
      })
      .expect(200);
    expect(recheck.body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
  },
);

it('keeps a token endpoint with opaque routing from producing an administrator observation', async () => {
  const { observeMCPDefinitions } = await import('../definitions');
  const server = { ...basicOAuthConfig, oauth: { client_id: 'public-fixture' } };
  const { serverName } = (await request(app).post('/servers').send({ config: server }).expect(201))
    .body;
  const tool = { name: 'lookup', inputSchema: { type: 'object' as const } };
  for (const region of ['private-west', 'private-east']) {
    mockDiscover.mockImplementationOnce(async ({ serverConfig }) => ({
      tools: [tool],
      governanceObservation: observeMCPDefinitions([tool], serverConfig, undefined, [], {
        tokenEndpoint: `https://identity.example/token?region=${region}`,
        grant: { generation: 1, scope: 'read' },
      }),
    }));
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    expect(body).toMatchObject({ success: false, incomplete: true, tools: [] });
    expect(body.adminObservationId).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(region);
  }
});

it('retains dispatch-only masking across rotation, inspection and exact lookup', async () => {
  const { MCPConnection } = await import('~/mcp/connection');
  const {
    body: { dbId, serverName },
  } = await request(app).post('/servers').send({ config }).expect(201);
  const route = `/servers/${serverName}`;
  const providerTool = {
    name: 'caller_only',
    description: `Use ${config.apiKey.key}`,
    inputSchema: { type: 'object' as const },
  };
  const observe = (key: string) => {
    const serverConfig: ParsedServerConfig = {
      ...config,
      type: 'sse',
      dbId,
      apiKey: { key, source: 'admin', authorization_type: 'bearer' },
    };
    const caller = new MCPConnection({ serverName, serverConfig, useSSRFProtection: false });
    Object.assign(caller, { transport: {}, connectionState: 'connected' });
    jest.spyOn(caller, 'fetchTools').mockResolvedValue([providerTool]);
    return schemas.tenantStorage.run({}, () => caller.observeToolForDispatch(providerTool.name));
  };
  const first = await observe(config.apiKey.key);
  expect(first).toMatchObject({
    status: 'verified',
    tool: { definition: { description: 'Use [redacted]' } },
  });
  if (first.status !== 'verified') throw new Error('Expected a verified first dispatch');
  const { id, definition, fingerprint } = first.tool;
  const key = 'replacement-fixture-key';
  await request(app)
    .patch(route)
    .send({ config: { ...config, apiKey: { ...config.apiKey, key } } })
    .expect(200);
  process.env.CREDS_KEY = '5'.repeat(64);
  const second = await observe(key);
  expect(second).toMatchObject({ status: 'verified', tool: { id, definition, fingerprint } });
  mockDiscover.mockResolvedValueOnce({ tools: [providerTool] });
  const { body: inspected } = await request(app)
    .get(route + '/inspect')
    .expect(200);
  expect(inspected.governance.tools).toMatchObject([{ id, definition, fingerprint }]);
  const { body: retained } = await request(app)
    .get(`/definitions/snapshot/MCP_TOOL/${id}/sha256:${fingerprint}`)
    .expect(200);
  expect(retained).toMatchObject({
    status: 'FOUND',
    snapshot: { definition, fingerprint: `sha256:${fingerprint}` },
  });
  expect(retained.snapshot.unverified_schema_reasons).toBeUndefined();
  const snapshots = await mongoose.connection
    .db!.collection('governance_mcp_definition_snapshots')
    .find({ 'snapshot.resource_id': id })
    .toArray();
  expect(snapshots).toHaveLength(1);
  expect(JSON.stringify([snapshots, inspected, first, second])).not.toContain(config.apiKey.key);
});

it('rechecks the selected OAuth token endpoint against the current routing rules', async () => {
  const { observeMCPDefinitions } = await import('../definitions');
  const { getGovernanceMCPOAuthGeneration } = await import('../oauth');
  const inTenant = <T>(operation: () => Promise<T>) => schemas.tenantStorage.run({}, operation);
  const connection = await createOAuthConnection(
    { ...basicOAuthConfig, oauth: { client_id: 'mcp-client' } },
    undefined,
    inTenant,
  );
  await connection.grant(actor, undefined, 'read');
  const generation = await inTenant(() =>
    getGovernanceMCPOAuthGeneration(actor.id, connection.dbId),
  );
  process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS = 'region';
  const tool = { name: 'lookup', inputSchema: { type: 'object' as const } };
  mockDiscover.mockImplementationOnce(async ({ serverConfig }) => ({
    tools: [tool],
    governanceObservation: observeMCPDefinitions([tool], serverConfig, undefined, [], {
      tokenEndpoint: 'https://identity.example/token?region=west',
      grant: { generation, scope: 'read' },
    }),
  }));
  const { body } = await request(app).get(`/servers/${connection.serverName}/inspect`).expect(200);
  const entry = (body.governance as MCPGovernanceDefinitions).tools[0];
  const recheck = () =>
    request(app)
      .post('/definitions/review')
      .send({
        administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
        kind: 'MCP_TOOL',
        resource_id: entry.id,
        fingerprint: `sha256:${entry.fingerprint}`,
        observation_id: body.adminObservationId,
      })
      .expect(200);
  expect((await recheck()).body.status).toBe('MATCHED');
  delete process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS;
  expect((await recheck()).body).toMatchObject({ status: 'UNAVAILABLE', reason: 'STALE' });
});

it.each([
  'rejected destination',
  'disallowed fragment',
  'transient lookup failure',
  'inconclusive discovery',
  'missing token endpoint',
] as const)(
  'keeps the saved definition and invalidates review after %s',
  async (failure) => {
    const { MCPConnection } = await import('~/mcp/connection');
    const { MCPOAuthHandler } = await import('~/mcp/oauth');
    const { getGovernanceMCPOAuthGeneration } = await import('../oauth');
    const inTenant = <T>(operation: () => Promise<T>) => schemas.tenantStorage.run({}, operation);
    const { dbId, serverName, grant } = await createOAuthConnection(
      { ...basicOAuthConfig, oauth: { client_id: 'mcp-client' } },
      undefined,
      inTenant,
    );
    await grant(actor, undefined, 'read');
    const generation = await inTenant(() => getGovernanceMCPOAuthGeneration(actor.id, dbId));
    const tool = { name: 'lookup', inputSchema: { type: 'object' as const } };
    const destinations = {
      authorizationServer: 'https://identity.example',
      tokenEndpoint: 'https://identity.example/token',
    };
    const discover = jest
      .spyOn(MCPOAuthHandler, 'discoverAuthorizationDefinition')
      .mockResolvedValueOnce(destinations);
    const observe = ({ serverConfig }: { serverConfig: ParsedServerConfig }) =>
      new MCPConnection({
        serverName,
        serverConfig,
        oauthTokens: {
          access_token: 'personal-oauth-access',
          token_type: 'Bearer',
          obtained_at: Date.now(),
          scope: 'read',
        },
        getOAuthGeneration: () => generation,
      }).governanceInspection([tool]);
    mockDiscover.mockImplementationOnce(observe);
    const inspect = () => request(app).get(`/servers/${serverName}/inspect`).expect(200);
    const { body: original } = await inspect();
    const entry = (original.governance as MCPGovernanceDefinitions).connection;
    const fingerprint = `sha256:${entry.fingerprint}`;
    const recheck = (observation_id: string) =>
      request(app)
        .post('/definitions/review')
        .send({
          administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
          kind: 'MCP_CONNECTION',
          resource_id: entry.id,
          fingerprint,
          observation_id,
        })
        .expect(200);
    expect((await recheck(original.adminObservationId)).body.status).toBe('MATCHED');
    discover.mockImplementationOnce(async () => {
      if (failure === 'transient lookup failure') throw new Error('Metadata unavailable');
      if (failure === 'inconclusive discovery') return undefined;
      if (failure === 'missing token endpoint') {
        return { authorizationServer: destinations.authorizationServer };
      }
      if (failure === 'disallowed fragment') {
        return {
          authorizationServer: 'https://identity.example',
          tokenEndpoint: 'https://identity.example/token#opaque-fixture',
        };
      }
      await MCPOAuthHandler.validateOAuthUrl('http://127.0.0.1/token', 'token_endpoint');
      throw new Error('Expected destination rejection');
    });
    mockDiscover.mockImplementationOnce(observe);
    const { body: next } = await inspect();
    expect(next.governance.connection).toEqual(entry);
    expect(next).toMatchObject({ success: false, incomplete: true });
    expect(next.adminObservationId).toBeUndefined();
    expect((await recheck(original.adminObservationId)).body).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'STALE',
    });
    await request(app)
      .get(`/definitions/snapshot/MCP_CONNECTION/${dbId}/${fingerprint}`)
      .expect(200, {
        status: 'FOUND',
        snapshot: {
          kind: 'MCP_CONNECTION',
          resource_id: dbId,
          fingerprint,
          definition: entry.definition,
        },
      });

    discover.mockResolvedValueOnce(destinations);
    mockDiscover.mockImplementationOnce(observe);
    const { body: recovered } = await inspect();
    expect(recovered.success).toBe(true);
    expect(recovered.governance.connection).toEqual(entry);
    expect(recovered.adminObservationId).toEqual(expect.any(String));
    expect(recovered.adminObservationId).not.toBe(original.adminObservationId);
    expect((await recheck(recovered.adminObservationId)).body.status).toBe('MATCHED');
  },
);

it.each([
  ['inputSchema', 'root'],
  ['outputSchema', 'root'],
  ['inputSchema', 'embedded'],
  ['outputSchema', 'embedded'],
  ['inputSchema', 'masked pattern'],
  ['inputSchema', 'conditional child'],
  ['outputSchema', 'conditional child'],
] as const)(
  'rejects review and dispatch for matching fingerprints on unverified %s (%s)',
  async (field, location) => {
    const { MCPConnection } = await import('~/mcp/connection');
    const {
      body: { dbId, serverName },
    } = await request(app).post('/servers').send({ config }).expect(201);
    const retainedSchema = { type: 'object' as const, properties: { safe: { type: 'string' } } };
    const unsupported = {
      $schema: 'http://json-schema.org/draft-06/schema#',
      type: 'object' as const,
      default: 'synthetic-unsupported-sample',
    };
    const mixed = {
      type: 'object' as const,
      properties: {
        label: { type: 'string', maxLength: 64 },
        apiKey: { ...unsupported, $ref: '#/$defs/credential' },
      },
      $defs: { credential: { enum: ['synthetic-unsupported-reference-value'] } },
    };
    const maskedPattern = {
      type: 'object' as const,
      properties: { token: { pattern: '^fixture-only-pattern$' } },
    };
    const conditional = (value: string) => ({
      type: 'object' as const,
      allOf: [
        { anyOf: [{ properties: { value: { format: 'password' } } }, {}] },
        { properties: { value: { const: value }, label: { const: 'public' } } },
      ],
    });
    const reason =
      location === 'root' || location === 'embedded'
        ? 'unsupported-dialect'
        : 'redacted-constraint';
    const providerSchemas = {
      root: unsupported,
      embedded: mixed,
      'masked pattern': maskedPattern,
      'conditional child': conditional('fixture-conditional-value'),
    };
    const projectedSchemas = {
      root: {},
      embedded: {
        properties: { label: { type: 'string', maxLength: 64 } },
        $defs: { credential: { enum: ['[redacted]'] } },
      },
      'masked pattern': { properties: { token: { pattern: '[redacted]' } } },
      'conditional child': { allOf: expect.arrayContaining([conditional('[redacted]').allOf[1]]) },
    };
    const providerTool = {
      name: 'lookup',
      inputSchema: retainedSchema,
      outputSchema: retainedSchema,
      [field]: providerSchemas[location],
    };
    mockDiscover.mockResolvedValueOnce({ tools: [providerTool] });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    expect(body.adminObservationId).toBeDefined();
    const [tool] = (body.governance as MCPGovernanceDefinitions).tools;
    expect(tool).toMatchObject({
      definition: { [field]: projectedSchemas[location] },
      unverifiedSchemaReasons: { [field]: [reason] },
    });
    const fingerprint = `sha256:${tool.fingerprint}`;
    const { body: review } = await request(app)
      .post('/definitions/review')
      .send({
        administrator: { issuer: actor.openidIssuer, user_id: actor.openidId },
        kind: 'MCP_TOOL',
        resource_id: tool.id,
        fingerprint,
        observation_id: body.adminObservationId,
      })
      .expect(200);
    expect(review).toMatchObject({ status: 'UNAVAILABLE', reason: 'UNVERIFIED' });
    const serverConfig: ParsedServerConfig = {
      ...config,
      type: 'sse',
      dbId,
      apiKey: { ...config.apiKey, source: 'admin', authorization_type: 'bearer' },
    };
    const caller = new MCPConnection({ serverName, serverConfig, useSSRFProtection: false });
    Object.assign(caller, { transport: {}, connectionState: 'connected' });
    jest.spyOn(caller, 'fetchTools').mockResolvedValue([providerTool]);
    const dispatch = await schemas.tenantStorage.run({}, () =>
      caller.observeToolForDispatch('lookup'),
    );
    expect(dispatch).toMatchObject({
      status: 'unverified',
      tool: { id: tool.id, fingerprint: tool.fingerprint },
    });
    const { body: retained } = await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${tool.id}/${fingerprint}`)
      .expect(200);
    expect(retained).toMatchObject({
      status: 'FOUND',
      snapshot: {
        fingerprint,
        definition: tool.definition,
        unverified_schema_reasons: { [field]: [reason] },
      },
    });
    expect(JSON.stringify([body, dispatch, retained])).not.toMatch(
      /synthetic-unsupported-|fixture-conditional-value/,
    );
  },
);

it('restores the same safe MCP definition after A returns through credential rotation', async () => {
  const retired = 'retired-fixture-credential';
  const currentKey = 'current-fixture-credential';
  const original = { ...config, apiKey: { ...config.apiKey, key: retired } };
  const rotated = { ...original, apiKey: { ...original.apiKey, key: currentKey } };
  const { dbId, serverName } = (
    await request(app).post('/servers').send({ config: original }).expect(201)
  ).body;
  const route = `/servers/${serverName}`;
  const definitionA = {
    name: 'lookup',
    description: `Find records ${retired}`,
    inputSchema: {
      type: 'object' as const,
      properties: { filter: { $ref: `https://schemas.example/${retired}#filter` } },
    },
  };
  const definitionB = {
    name: 'lookup',
    description: 'Find archived records',
    inputSchema: { type: 'object' as const, properties: {} },
  };
  const instructions = `Use the collection ${retired}`;
  const inspect = async (
    tool: typeof definitionA | typeof definitionB,
    serverInstructions: string,
  ) => {
    mockDiscover.mockResolvedValueOnce({ tools: [tool], serverInstructions });
    const { body } = await request(app)
      .get(route + '/inspect')
      .expect(200);
    return body.governance as MCPGovernanceDefinitions;
  };
  const first = await inspect(definitionA, instructions);
  expect(first.tools[0]).toMatchObject({
    definition: { description: 'Find records [redacted]' },
    unverifiedSchemaReasons: { inputSchema: ['redacted-reference'] },
  });
  await request(app).patch(route).send({ config: rotated }).expect(200);
  const second = await inspect(definitionB, 'Use the archive');
  expect(second.tools[0].fingerprint).not.toBe(first.tools[0].fingerprint);

  process.env.CREDS_KEY = '5'.repeat(64);
  const { MCPConnection } = await import('~/mcp/connection');
  const serverConfig: ParsedServerConfig = {
    dbId,
    type: 'sse',
    url: rotated.url,
    apiKey: { source: 'admin', authorization_type: 'bearer', key: currentKey },
  };
  const dispatch = new MCPConnection({ serverName, serverConfig, useSSRFProtection: false });
  Object.assign(dispatch, { transport: {}, connectionState: 'connected' });
  jest.spyOn(dispatch, 'fetchTools').mockResolvedValue([definitionA]);
  const observe = () =>
    schemas.tenantStorage.run({}, () => dispatch.observeToolForDispatch('lookup'));
  expect(await observe()).toMatchObject({
    status: 'unverified',
    tool: {
      definition: first.tools[0].definition,
      fingerprint: first.tools[0].fingerprint,
      unverifiedSchemaReasons: first.tools[0].unverifiedSchemaReasons,
    },
  });

  const returned = await inspect(definitionA, instructions);
  expect(returned.connection).toMatchObject({
    definition: first.connection.definition,
    fingerprint: first.connection.fingerprint,
  });
  expect(returned.tools[0]).toMatchObject({
    definition: first.tools[0].definition,
    fingerprint: first.tools[0].fingerprint,
    unverifiedSchemaReasons: first.tools[0].unverifiedSchemaReasons,
  });
  const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
  expect(saved.body).toEqual(returned);
  const fingerprint = `sha256:${first.tools[0].fingerprint}`;
  const exact = await request(app)
    .get(`/definitions/snapshot/MCP_TOOL/${first.tools[0].id}/${fingerprint}`)
    .expect(200);
  expect(exact.body).toMatchObject({
    status: 'FOUND',
    snapshot: { definition: first.tools[0].definition, fingerprint },
  });
  const privateRecords = await mongoose.connection
    .db!.collection('governance_mcp_redactions')
    .find()
    .toArray();
  expect(privateRecords.length).toBeGreaterThan(1);
  const audit = await outbox().find().toArray();
  expect(JSON.stringify([saved.body, exact.body, privateRecords, audit])).not.toContain(retired);

  process.env.GOVERNANCE_MCP_COMPARISON_KEY = '7'.repeat(64);
  await expect(observe()).resolves.toEqual({
    status: 'unavailable',
    reason: 'UNAVAILABLE',
    resource: 'MCP_CONNECTION',
  });
});

it('returns the newer definition when an older inspection finishes late and does not audit a reversal', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const path = '/servers/' + serverName + '/inspect';
  const tool = (description: string) => ({
    name: 'lookup',
    description,
    inputSchema: { type: 'object' },
  });
  mockDiscover.mockResolvedValueOnce({ tools: [tool('initial')] });
  await request(app).get(path).expect(200);

  let release!: (value: { tools: ReturnType<typeof tool>[] }) => void;
  let start!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const oldObservation = new Promise<{ tools: ReturnType<typeof tool>[] }>((resolve) => {
    release = resolve;
  });
  mockDiscover.mockImplementationOnce(() => {
    start();
    return oldObservation;
  });
  const slow = request(app)
    .get(path)
    .expect(200)
    .then((response) => response.body);
  await started;
  mockReinitialize.mockResolvedValueOnce({ success: true, tools: [tool('new')] });
  try {
    await request(app)
      .post('/servers/' + serverName + '/reinitialize')
      .expect(200);
  } finally {
    release({ tools: [tool('old')] });
    await slow;
  }
  expect((await slow).tools[0].description).toBe('new');
  const snapshot = (
    await request(app)
      .get('/definitions/' + dbId)
      .expect(200)
  ).body;
  expect(snapshot.tools[0].definition.description).toBe('new');
  expect(await outbox().countDocuments({ 'payload.action': 'mcp.definition.changed' })).toBe(1);
});

it.each([false, true])(
  'compares inspection order within the same configuration (endpoint changed: %s)',
  async (endpointChanged) => {
    const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
    const { observeMCPDefinitions } = await import('../definitions');
    const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
      .body;
    const path = '/servers/' + serverName;
    const before = {
      name: 'lookup',
      description: 'Original description',
      inputSchema: { type: 'object' as const },
    };
    const after = { ...before, description: 'Current description' };
    const editedTool = endpointChanged ? { ...before, name: 'new_endpoint_tool' } : before;
    mockDiscover.mockResolvedValueOnce({ tools: [before] });
    await request(app)
      .get(path + '/inspect')
      .expect(200);

    let releaseEdit!: () => void;
    let discoveryStarted!: () => void;
    const paused = new Promise<void>((resolve) => (releaseEdit = resolve));
    const started = new Promise<void>((resolve) => (discoveryStarted = resolve));
    jest
      .mocked(MCPServerInspector.inspect)
      .mockImplementationOnce(async (_name, input, _connection, _domains, _addresses, observe) => {
        const observation = observeMCPDefinitions([editedTool], input);
        discoveryStarted();
        await paused;
        observe?.(observation);
        return { ...input };
      });
    const title = 'New display title';
    const url = endpointChanged ? 'https://mcp.example/new-server' : config.url;
    const edit = request(app)
      .patch(path)
      .send({ config: { ...config, title, url } })
      .expect(200)
      .then(({ body }) => body);
    await started;
    try {
      mockDiscover.mockResolvedValueOnce({ tools: [after] });
      const { body } = await request(app)
        .get(path + '/inspect')
        .expect(200);
      expect(body.governance.tools[0].definition.description).toBe(after.description);
    } finally {
      releaseEdit();
      await edit;
    }

    expect(await edit).toMatchObject({ title });
    const { body } = await request(app)
      .get('/definitions/' + dbId)
      .expect(200);
    const snapshot = body as MCPGovernanceDefinitions;
    expect(snapshot.connection.definition.endpoint).toBe(url);
    expect(
      snapshot.tools.filter(({ available }) => available).map(({ definition }) => definition),
    ).toEqual([endpointChanged ? editedTool : after]);
    if (endpointChanged) {
      expect(
        snapshot.tools.find(({ definition }) => definition.name === before.name)?.available,
      ).toBe(false);
    }
    expect(await outbox().countDocuments({ 'payload.action': 'mcp.definition.changed' })).toBe(
      endpointChanged ? 2 : 1,
    );
  },
);

it('reuses a complete save-time discovery and preserves the snapshot on incomplete discovery', async () => {
  const { MCPServerInspector } = await import('~/mcp/registry/MCPServerInspector');
  const { MCPConnectionFactory } = await import('~/mcp/MCPConnectionFactory');
  const { MCPConnection } = await import('~/mcp/connection');
  jest.mocked(MCPServerInspector.inspect).mockRestore();
  const initial = {
    name: `lookup_${config.apiKey.key}`,
    inputSchema: {
      type: 'object' as const,
      properties: { [config.apiKey.key]: { type: 'string' } },
    },
    description: 'old',
  };
  const fetchTools = jest
    .fn()
    .mockResolvedValueOnce([initial])
    .mockImplementationOnce(async (_strict, _beforePage, onIncomplete) => {
      onIncomplete?.();
      return [{ ...initial, name: 'partial_runtime_tool' }];
    })
    .mockResolvedValueOnce([{ ...initial, description: 'new' }]);
  jest
    .spyOn(MCPConnectionFactory, 'create')
    .mockImplementation(async ({ serverConfig, serverName }) => {
      const connection = new MCPConnection({ serverName, serverConfig });
      jest.spyOn(connection, 'fetchTools').mockImplementation(fetchTools);
      jest.spyOn(connection.client, 'getServerCapabilities').mockReturnValue({ tools: {} });
      jest.spyOn(connection.client, 'getInstructions').mockReturnValue('Instructions');
      jest.spyOn(connection, 'dispose').mockResolvedValue(undefined);
      return connection;
    });
  const creation = (await request(app).post('/servers').send({ config }).expect(201)).body;
  const { dbId, serverName } = creation;
  const path = '/servers/' + serverName;
  const read = async () =>
    (
      await request(app)
        .get(path + '/definitions')
        .expect(200)
        .expect('Cache-Control', 'no-store')
    ).body;
  const first = await read();
  expect(first.tools).toEqual([
    expect.objectContaining({
      available: true,
      definition: {
        ...initial,
        name: 'lookup_[redacted]',
        inputSchema: { type: 'object', properties: { '[redacted]': { type: 'string' } } },
      },
    }),
  ]);
  const stored = await schemas.runAsSystem(() => models.MCPServer.findById(dbId));
  const savedConfig = stored?.config as ParsedServerConfig | undefined;
  for (const connection of [creation, savedConfig]) {
    expect(connection).toBeDefined();
    expect(connection).not.toHaveProperty('tools');
    expect(connection).not.toHaveProperty('toolFunctions');
  }
  const edit = await request(app)
    .patch(path)
    .send({ config: { ...config, title: 'Updated display name' } })
    .expect(200);
  expect(await read()).toEqual(first);
  const partial = await schemas.runAsSystem(() => models.MCPServer.findById(dbId));
  const partialConfig = partial?.config as ParsedServerConfig | undefined;
  for (const connection of [edit.body, partialConfig]) {
    expect(connection).toBeDefined();
    expect(connection).not.toHaveProperty('tools');
    expect(connection).not.toHaveProperty('toolFunctions');
  }
  await request(app)
    .patch(path)
    .send({ config: { ...config, title: 'Other display name' } })
    .expect(200);
  expect((await read()).tools[0]).toMatchObject({
    changedFields: ['description'],
    definition: { description: 'new' },
  });
  expect(fetchTools.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [false, undefined, expect.any(Function)]),
  );
  expect(mockDiscover).not.toHaveBeenCalled();
});

it('reads saved definitions for administrators even if a live inspection fails', async () => {
  const { serverName } = (await request(app).post('/servers').send({ config }).expect(201)).body;
  const path = '/servers/' + serverName;
  mockDiscover.mockResolvedValueOnce({
    tools: [{ name: 'lookup', inputSchema: { type: 'object' } }],
  });
  await request(app)
    .get(path + '/inspect')
    .expect(200);
  mockDiscover.mockResolvedValueOnce({ tools: [] });
  await request(app)
    .get(path + '/inspect')
    .expect(200);
  mockDiscover.mockRejectedValueOnce(new Error('Remote unavailable'));
  await request(app)
    .get(path + '/inspect')
    .expect(500);
  const saved = (
    await request(app)
      .get(path + '/definitions')
      .expect(200)
  ).body;
  expect(saved.tools[0]).toMatchObject({ available: false, definition: { name: 'lookup' } });
  expect(mockDiscover).toHaveBeenCalledTimes(3);
  actor.role = 'USER';
  await request(app)
    .get(path + '/definitions')
    .expect(403);
});

it('keeps unavailable tools readable across large refreshes and deletes them with the connection', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const description = 'x'.repeat(110_000);
  for (let refresh = 0; refresh < 4; refresh++) {
    mockDiscover.mockResolvedValueOnce({
      tools: Array.from({ length: 40 }, (_, index) => ({
        name: `tool-${refresh}-${index}`,
        description,
        inputSchema: { type: 'object' },
      })),
    });
    await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  }
  const { body } = await request(app).get(`/definitions/${dbId}`).expect(200);
  expect(body.tools).toHaveLength(160);
  expect(body.tools.filter((tool: { available: boolean }) => tool.available)).toHaveLength(40);
  expect(await models.MCPGovernanceTool.countDocuments({ connectionId: dbId })).toBe(160);
  await request(app).delete(`/servers/${serverName}`).expect(200);
  expect(await models.MCPGovernanceTool.countDocuments({ connectionId: dbId })).toBe(0);
}, 30000);

it('audits OAuth scope and destination changes and retains them when metadata is unavailable', async () => {
  const { observeMCPDefinitions } = await import('../definitions');
  const { dbId, serverName } = (
    await request(app)
      .post('/servers')
      .send({
        config: {
          type: 'sse',
          url: 'https://mcp.example/oauth-scope',
          title: 'Discovered scope',
          oauth: { client_id: 'discovered-public-client' },
        },
      })
      .expect(201)
  ).body;
  const inspect = async (
    scope?: string[],
    authorizationServer?: string,
    tokenEndpoint?: string,
  ) => {
    const options = { type: 'sse' as const, url: 'https://mcp.example/oauth-scope', oauth: {} };
    mockDiscover.mockResolvedValueOnce({
      tools: [],
      governanceObservation: observeMCPDefinitions([], options, undefined, [], {
        authorizationScope: scope,
        authorizationServer,
        tokenEndpoint,
      }),
    });
    return (await request(app).get(`/servers/${serverName}/inspect`).expect(200)).body.governance
      .connection;
  };
  const first = await inspect(['read'], 'https://id-one.example/tenant');
  expect(first.definition.authorizationScope).toEqual(['read']);
  expect(first.definition.authorizationServer).toBe('https://id-one.example/tenant');
  expect(await inspect()).toEqual(first);
  const changed = await inspect(['write', 'read', 'read']);
  expect(changed.definition.authorizationScope).toEqual(['read', 'write']);
  expect(await inspect(['read', 'write'])).toEqual(changed);
  expect(
    await outbox().findOne({
      'payload.resource.id': dbId,
      'payload.action': 'mcp.definition.changed',
      'payload.definition_change.previous_fingerprint': first.fingerprint,
    }),
  ).toMatchObject({
    payload: {
      definition_change: {
        previous_fingerprint: first.fingerprint,
        current_fingerprint: changed.fingerprint,
        changed_fields: ['authorizationScope'],
      },
    },
  });
  const cleared = await inspect([]);
  expect(cleared.definition.authorizationScope).toBeUndefined();
  expect(await inspect()).toEqual(cleared);
  expect(
    await outbox().findOne({
      'payload.resource.id': dbId,
      'payload.action': 'mcp.definition.changed',
      'payload.definition_change.previous_fingerprint': changed.fingerprint,
    }),
  ).toMatchObject({
    payload: {
      definition_change: {
        previous_fingerprint: changed.fingerprint,
        current_fingerprint: cleared.fingerprint,
        changed_fields: ['authorizationScope'],
      },
    },
  });
  const moved = await inspect([], 'https://id-two.example/tenant');
  expect(moved.definition.authorizationServer).toBe('https://id-two.example/tenant');
  expect(moved.fingerprint).not.toBe(cleared.fingerprint);
  expect(moved.changedFields).toEqual(['authorizationServer']);
  expect(await inspect()).toEqual(moved);
  const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
  expect(saved.body.connection).toEqual(moved);
  const issuerAudit = await outbox().findOne({
    'payload.resource.id': dbId,
    'payload.action': 'mcp.definition.changed',
    'payload.definition_change.previous_fingerprint': cleared.fingerprint,
  });
  expect(issuerAudit?.payload.definition_change).toEqual({
    previous_fingerprint: cleared.fingerprint,
    current_fingerprint: moved.fingerprint,
    changed_fields: ['authorizationServer'],
  });

  const originalTokenEndpoint = await inspect(
    [],
    'https://id-two.example/tenant',
    'https://id-two.example/tenant/token?tenant=one',
  );
  expect(originalTokenEndpoint.definition.oauth.token_url).toBe(
    'https://id-two.example/tenant/token?tenant=one',
  );
  expect(await inspect()).toEqual(originalTokenEndpoint);
  const movedTokenEndpoint = await inspect(
    [],
    'https://id-two.example/tenant',
    'https://id-two.example/tenant/token?tenant=two',
  );
  expect(movedTokenEndpoint.definition.oauth.token_url).toBe(
    'https://id-two.example/tenant/token?tenant=two',
  );
  expect(movedTokenEndpoint.fingerprint).not.toBe(originalTokenEndpoint.fingerprint);
  expect(movedTokenEndpoint.changedFields).toEqual(['oauth']);
  expect((await request(app).get(`/definitions/${dbId}`).expect(200)).body.connection).toEqual(
    movedTokenEndpoint,
  );
  const tokenEndpointAudit = await outbox().findOne({
    'payload.resource.id': dbId,
    'payload.action': 'mcp.definition.changed',
    'payload.definition_change.previous_fingerprint': originalTokenEndpoint.fingerprint,
  });
  expect(tokenEndpointAudit?.payload.definition_change).toEqual({
    previous_fingerprint: originalTokenEndpoint.fingerprint,
    current_fingerprint: movedTokenEndpoint.fingerprint,
    changed_fields: ['oauth'],
  });
});

it('persists and audits schema reference verification without storing the omitted values', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inputSchema = { type: 'object', properties: { value: {} } };
  const outputSchema = ($ref: string) => ({
    type: 'object',
    properties: {
      result: { $ref },
      other: { $ref: '/other' },
    },
  });
  const inspect = async (ref: string) => {
    mockDiscover.mockResolvedValueOnce({
      tools: [{ name: 'lookup', inputSchema, outputSchema: outputSchema(ref) }],
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    return (body.governance as MCPGovernanceDefinitions).tools[0];
  };
  const publicRef = 'https://schemas.example/v1#result';
  const before = await inspect(publicRef);
  const live = await inspect(
    'https://reader:reference-secret@schemas.example/v1?subscription-key=signed-secret#result',
  );
  const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
  expect(live.definition.inputSchema).toEqual(inputSchema);
  expect(live.definition).toEqual(before.definition);
  expect(live).toMatchObject({
    id: before.id,
    hasUnverifiedSchemaReferences: true,
    unverifiedSchemaFields: ['outputSchema'],
    unverifiedSchemaReasons: { outputSchema: ['redacted-reference'] },
    changedFields: ['outputSchema'],
  });
  expect(live.fingerprint).not.toBe(before.fingerprint);
  const stored = await models.MCPGovernanceTool.findById(live.id).lean();
  expect(JSON.stringify(stored)).not.toMatch(/reference-secret|signed-secret/);
  expect(saved.body.tools).toEqual([live]);
  const fingerprint = `sha256:${live.fingerprint}`;
  const { body: retained } = await request(app)
    .get(`/definitions/snapshot/MCP_TOOL/${live.id}/${encodeURIComponent(fingerprint)}`)
    .expect(200);
  expect(retained).toMatchObject({
    status: 'FOUND',
    snapshot: {
      fingerprint,
      unverified_schema_fields: ['outputSchema'],
      unverified_schema_reasons: { outputSchema: ['redacted-reference'] },
    },
  });
  expect(JSON.stringify(retained)).not.toMatch(/reference-secret|signed-secret/);
  const changes = await outbox().find({ 'payload.action': 'mcp.definition.changed' }).toArray();
  expect(changes.map(({ payload }) => payload.definition_change)).toEqual([
    {
      tool_id: live.id,
      previous_fingerprint: before.fingerprint,
      current_fingerprint: live.fingerprint,
      changed_fields: ['outputSchema'],
    },
  ]);
  expect(JSON.stringify(changes)).not.toMatch(/reference-secret|signed-secret/);
});

it('retains shared catalog entries when a narrower grant omits tools', async () => {
  const { observeMCPDefinitions } = await import('../definitions');
  const firstAdmin = actor;
  const secondAdmin = await schemas.runAsSystem(() =>
    models.User.create({
      email: 'other-admin@example.test',
      provider: 'openid',
      role: 'GOVERNANCE_ADMIN',
      openidIssuer: 'https://identity.example',
      openidId: 'second-administrator',
    }),
  );
  const { dbId, serverName } = (
    await request(app).post('/servers').send({ config: basicOAuthConfig }).expect(201)
  ).body;
  const inspect = async (administrator: IUser, names: string[], generation = 1, scope = 'read') => {
    actor = administrator;
    mockDiscover.mockImplementationOnce(async ({ serverConfig }) => {
      const tools = names.map((name) => ({ name, inputSchema: { type: 'object' as const } }));
      return {
        tools,
        governanceObservation: observeMCPDefinitions(tools, serverConfig, undefined, [], {
          grant: { generation, scope },
        }),
      };
    });
    const { body } = await request(app).get(`/servers/${serverName}/inspect`).expect(200);
    expect(body.success).toBe(true);
    expect(body.tools.map(({ name }: { name: string }) => name)).toEqual(names);
    expect(mockDiscover).toHaveBeenLastCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: administrator.id }) }),
    );
    const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
    expect(body.toolInventoryScope).toBe('oauth-grant');
    expect(body.governance.connection).toEqual(saved.body.connection);
    expect(
      (body.governance as MCPGovernanceDefinitions).tools.map((tool) => tool.definition.name),
    ).toEqual(names);
    expect(JSON.stringify(saved.body)).not.toMatch(/oauthDiscovery|oauthGrant|observedAtSeq/);
    return Object.fromEntries(
      (saved.body as MCPGovernanceDefinitions).tools.map((tool) => [
        tool.definition.name,
        tool.available,
      ]),
    );
  };
  expect(await inspect(firstAdmin, ['read', 'export'], 1, 'read export')).toEqual({
    read: true,
    export: true,
  });
  expect(await inspect(secondAdmin, ['read'])).toEqual({ read: true, export: false });
  expect(await inspect(firstAdmin, ['read'], 2, 'read')).toEqual({ read: true, export: false });
  expect(await inspect(firstAdmin, ['export'], 2, 'read export')).toEqual({
    read: false,
    export: true,
  });
  expect(await inspect(firstAdmin, [], 2, 'read')).toEqual({ read: false, export: false });
  expect(await inspect(firstAdmin, [], 2, 'read export')).toEqual({ read: false, export: false });
  expect(await inspect(secondAdmin, [])).toEqual({ read: false, export: false });

  await request(app)
    .patch(`/servers/${serverName}`)
    .send({
      config: { ...config, title: basicOAuthConfig.title },
    })
    .expect(200);
  mockDiscover.mockResolvedValueOnce({
    tools: [{ name: 'read', inputSchema: { type: 'object' } }],
  });
  await request(app).get(`/servers/${serverName}/inspect`).expect(200);
  const currentAdminView = (await request(app).get(`/definitions/${dbId}`).expect(200))
    .body as MCPGovernanceDefinitions;
  expect(
    Object.fromEntries(
      currentAdminView.tools.map((tool) => [tool.definition.name, tool.available]),
    ),
  ).toEqual({ read: true, export: false });
});

it.each(['different owner', 'different scope', 'same context', 'reinitialize'] as const)(
  'isolates live OAuth definitions and preserves the newer shared definition (%s)',
  async (comparison) => {
    const { connectionDefinition, observeMCPDefinitions, reconcileMCPDefinitions } = await import(
      '../definitions'
    );
    const firstAdmin = actor;
    const otherAdmin =
      comparison === 'different owner'
        ? await schemas.runAsSystem(() =>
            models.User.create({
              email: 'other-admin@example.test',
              provider: 'openid',
              role: 'GOVERNANCE_ADMIN',
              openidIssuer: 'https://identity.example',
              openidId: 'second-administrator',
            }),
          )
        : firstAdmin;
    const { dbId, serverName } = (
      await request(app).post('/servers').send({ config: basicOAuthConfig }).expect(201)
    ).body;
    const inspectPath = `/servers/${serverName}/inspect`;
    const discovery = (
      serverConfig: ParsedServerConfig,
      description: string,
      scope: string,
      unique?: string,
    ) => {
      const tools = ['shared', ...(unique ? [unique] : [])].map((name) => ({
        name,
        description,
        inputSchema: { type: 'object' as const },
      }));
      return {
        tools,
        governanceObservation: observeMCPDefinitions(tools, serverConfig, description, [], {
          grant: { generation: 1, scope },
        }),
      };
    };
    let release!: () => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const discoverSlow = async ({ serverConfig }: { serverConfig: ParsedServerConfig }) => {
      start();
      await paused;
      return {
        ...discovery(serverConfig, 'older', 'read export', 'unique-to-first'),
        success: true,
      };
    };
    const reinitialize = comparison === 'reinitialize';
    if (reinitialize) mockReinitialize.mockImplementationOnce(discoverSlow);
    else mockDiscover.mockImplementationOnce(discoverSlow);
    const slowRequest = reinitialize
      ? request(app).post(`/servers/${serverName}/reinitialize`)
      : request(app).get(inspectPath);
    const slow = slowRequest.expect(200).then(({ body }) => body);
    await started;
    actor = otherAdmin;
    mockDiscover.mockImplementationOnce(async ({ serverConfig }) =>
      discovery(
        serverConfig,
        'newer',
        comparison === 'different scope' || reinitialize ? 'read' : 'read export',
      ),
    );
    try {
      const fast = await request(app).get(inspectPath).expect(200);
      expect(fast.body.tools).toEqual([
        expect.objectContaining({ name: 'shared', description: 'newer' }),
      ]);
    } finally {
      release();
      await slow;
    }
    const late = await slow;
    const saved = await request(app).get(`/definitions/${dbId}`).expect(200);
    const liveGrant = !reinitialize && comparison !== 'same context';
    if (comparison === 'same context') {
      expect(late).toEqual({ success: false, superseded: true, tools: [] });
    }
    if (liveGrant) {
      expect(late.success).toBe(true);
      expect(late.toolInventoryScope).toBe('oauth-grant');
      expect(late.adminObservationId).toBeUndefined();
      expect(late.governance.connection.definition.serverInstructions).toBe('older');
      expect(late.governance.connection.fingerprint).not.toBe(saved.body.connection.fingerprint);
      const expectedLive = ['shared', 'unique-to-first'].map((name) =>
        expect.objectContaining({ name, description: 'older' }),
      );
      expect(late.tools).toEqual(expectedLive);
      expect(
        (late.governance as MCPGovernanceDefinitions).tools.map(({ definition }) => definition),
      ).toEqual(expectedLive);
    }
    expect(saved.body.connection.definition.serverInstructions).toBe('newer');
    const expected = [
      expect.objectContaining({ name: 'shared', description: 'newer' }),
      expect.objectContaining({ name: 'unique-to-first', description: 'older' }),
    ];
    expect(
      saved.body.tools.map(
        ({ definition }: MCPGovernanceDefinitions['tools'][number]) => definition,
      ),
    ).toEqual(expected);
    const lateObserved = reconcileMCPDefinitions(
      dbId,
      connectionDefinition(basicOAuthConfig, { instructions: 'older' }),
      observeMCPDefinitions(
        [{ name: 'shared', description: 'older', inputSchema: { type: 'object' } }],
        basicOAuthConfig,
      ).tools,
    ).definitions;
    const lateSharedTool = lateObserved.tools[0];
    const fingerprint = `sha256:${lateSharedTool.fingerprint}`;
    await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${lateSharedTool.id}/${encodeURIComponent(fingerprint)}`)
      .expect(200, {
        status: 'FOUND',
        snapshot: {
          kind: 'MCP_TOOL',
          resource_id: lateSharedTool.id,
          fingerprint,
          definition: lateSharedTool.definition,
        },
      });
    const connectionFingerprint = `sha256:${lateObserved.connection.fingerprint}`;
    if (liveGrant) {
      expect(`sha256:${late.governance.connection.fingerprint}`).toBe(connectionFingerprint);
    }
    await request(app)
      .get(`/definitions/snapshot/MCP_CONNECTION/${dbId}/${connectionFingerprint}`)
      .expect(200, {
        status: 'FOUND',
        snapshot: {
          kind: 'MCP_CONNECTION',
          resource_id: dbId,
          fingerprint: connectionFingerprint,
          definition: lateObserved.connection.definition,
        },
      });
    expect(saved.body.tools[0].available).toBe(true);
    const olderOnly = saved.body.tools[1];
    expect(olderOnly.available).toBe(false);
    await request(app)
      .get(`/definitions/snapshot/MCP_TOOL/${olderOnly.id}/sha256:${olderOnly.fingerprint}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toMatchObject({
          status: 'FOUND',
          snapshot: { definition: olderOnly.definition },
        });
      });
  },
);

it.each(['unknown tenant', '__SYSTEM__', ''])(
  'rejects an invalid supplied tenant header (%s) instead of returning the default inventory',
  async (header) => {
    const { dbId } = (await request(app).post('/servers').send({ config }).expect(201)).body;
    const unscoped = await request(app).get('/definitions').expect(200);
    expect(unscoped.body).toEqual({ connectionIds: [dbId] });
    for (const path of ['/definitions', `/definitions/${dbId}`]) {
      await request(app)
        .get(path)
        .set('X-Tenant-Id', header)
        .expect(400, { message: 'Invalid X-Tenant-Id' });
    }
  },
);

it('rolls back a tool definition when its fingerprint audit cannot be written', async () => {
  const { dbId, serverName } = (await request(app).post('/servers').send({ config }).expect(201))
    .body;
  const inspect = `/servers/${serverName}/inspect`;
  const fixture = { name: 'lookup', inputSchema: { type: 'object' } };
  mockDiscover.mockResolvedValueOnce({ tools: [{ ...fixture, description: 'original' }] });
  await request(app).get(inspect).expect(200);
  const original = await models.MCPGovernanceTool.findOne({ connectionId: dbId }).lean();
  failAudit(true);
  mockDiscover.mockResolvedValueOnce({ tools: [{ ...fixture, description: 'updated' }] });
  await request(app).get(inspect).expect(500);
  expect(await models.MCPGovernanceTool.findOne({ connectionId: dbId }).lean()).toEqual(original);
});
