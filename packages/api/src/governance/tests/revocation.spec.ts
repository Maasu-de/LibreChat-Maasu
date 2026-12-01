import { once } from 'node:events';
import { createServer } from 'node:http';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { Keyv } from 'keyv';
import { MCPServerUserInputSchema } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { MCPOAuthTokens } from '~/mcp/oauth';
import type { ServerRequest } from '~/types/http';

import { trackSockets } from '~/mcp/__tests__/helpers/oauthTestServer';
import { createOAuthTestFixture, failAuditWrites, outbox } from './oauth.helper';

let fixture: Awaited<ReturnType<typeof createOAuthTestFixture>>;
let administration: typeof import('../mcp');
let authorization: typeof import('../oauth');
let storage: typeof import('~/mcp/oauth').MCPTokenStorage;
let actor: IUser;
const connectionId = '507f1f77bcf86cd799439011';
const otherConnectionId = '507f1f77bcf86cd799439012';
const serverName = 'administrative';
const tokenData = () => ({
  userId: actor.id,
  serverName,
  tokens: { access_token: 'access-secret', refresh_token: 'refresh-secret', token_type: 'Bearer' },
  clientInfo: { client_id: 'client', client_secret: 'client-secret' },
  createToken: fixture.methods.createToken,
  updateToken: fixture.methods.updateToken,
  findToken: fixture.methods.findToken,
});

beforeAll(async () => {
  fixture = await createOAuthTestFixture();
  administration = await import('../mcp');
  authorization = await import('../oauth');
  storage = (await import('~/mcp/oauth')).MCPTokenStorage;
}, 60000);

afterAll(async () => {
  await fixture?.close();
});

beforeEach(async () => {
  actor = await fixture.reset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function revokeAuthorization(
  provider: import('librechat-data-provider').MCPProviderRevocation = { outcome: 'success' },
) {
  const handlers = administration.createGovernanceMCPHandlers({
    getRegistry: () => ({
      getServerConfig: async () => ({
        type: 'sse',
        url: 'https://mcp.example/server',
        dbId: connectionId,
      }),
    }),
    getManager: () => ({ disconnectUserConnection: async () => {} }),
    discover: async () => ({ tools: [], oauthRequired: false, oauthUrl: null }),
    revoke: async (userId, _plugin, _config, commit, recordProviderOutcome) => {
      if (!commit) throw new Error('Governed deletion must supply a transaction');
      await commit(async (session) =>
        storage.deleteUserTokens({
          userId,
          serverName,
          deleteToken: async (filter) => {
            await fixture.methods.deleteTokens(filter, session);
          },
        }),
      );
      await recordProviderOutcome?.(provider);
      return provider;
    },
  });
  const app = express();
  app.use((req, _res, next) => {
    (req as ServerRequest).user = actor;
    next();
  });
  app.post('/:serverName/revoke', handlers.revoke);
  return request(app).post(`/${serverName}/revoke`);
}

it('rejects a callback whose token exchange finishes after successful revocation', async () => {
  await fixture.runAsSystem(async () => {
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    const revoked = await revokeAuthorization();
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({
      success: true,
      local_disconnection: { outcome: 'success' },
      provider_revocation: { outcome: 'success' },
    });
    expect(await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId)).toBe(false);

    await expect(
      administration.storeGovernanceMCPOAuth(
        { user: actor } as ServerRequest,
        connectionId,
        tokenData(),
        generation,
      ),
    ).rejects.toThrow();

    expect(await fixture.models.Token.countDocuments()).toBe(0);
    const events = await outbox().find().toArray();
    expect(events).toHaveLength(2);
    expect(events[0].payload).toMatchObject({
      action: 'mcp.oauth.disconnected_locally',
      outcome: 'success',
    });
  });
});

it('allows a fresh authorization started after revocation', async () => {
  await fixture.runAsSystem(async () => {
    const previous = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    expect((await revokeAuthorization()).status).toBe(200);
    const current = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    expect(current).toBeGreaterThan(previous);

    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      current,
    );

    expect(await fixture.models.Token.countDocuments()).toBe(3);
    expect(await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId)).toBe(true);
    expect(
      await storage.getTokens({
        userId: actor.id,
        serverName,
        findToken: fixture.methods.findToken,
      }),
    ).toMatchObject({ access_token: 'access-secret', refresh_token: 'refresh-secret' });
    const events = await outbox().find().sort({ createdAt: 1 }).toArray();
    expect(events.map(({ payload }) => payload.action)).toEqual([
      'mcp.oauth.disconnected_locally',
      'mcp.oauth.provider_revocation',
      'mcp.oauth.authorized',
    ]);
  });
});

it('reports authorization only for the connection configuration that received the grant', async () => {
  await fixture.runAsSystem(async () => {
    const binding = 'a'.repeat(64);
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      { ...tokenData(), binding },
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
    );
    expect(
      await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
    ).toBe(true);
    expect(
      await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, 'b'.repeat(64)),
    ).toBe(false);
    expect(await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId)).toBe(false);
  });
});

it('rejects an authorization transaction with a snapshot from before revocation committed', async () => {
  await fixture.runAsSystem(async () => {
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await fixture.models.Token.countDocuments().session(session);
      expect((await revokeAuthorization()).status).toBe(200);
      await expect(
        authorization.claimGovernanceMCPOAuthGeneration(
          actor.id,
          connectionId,
          generation,
          session,
        ),
      ).rejects.toThrow();
    } finally {
      await session.abortTransaction();
      await session.endSession();
    }
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    expect(
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
    ).toBeGreaterThan(generation);
  });
});

it('rolls back the revocation generation and token deletion when audit insertion fails', async () => {
  await fixture.runAsSystem(async () => {
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
    );
    await outbox().deleteMany({});
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    const tokens = await fixture.models.Token.find().sort({ identifier: 1 }).lean();
    const failure = failAuditWrites();
    const revoked = await revokeAuthorization();
    failure.mockRestore();

    expect(revoked.status).toBe(500);
    expect(await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId)).toBe(
      generation,
    );
    expect(await fixture.models.Token.find().sort({ identifier: 1 }).lean()).toEqual(tokens);
    expect(await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId)).toBe(true);
    expect(await outbox().countDocuments()).toBe(0);
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      generation,
    );
    expect(await fixture.models.Token.countDocuments()).toBe(3);
  });
});

it('rolls back the authorization generation when storing its audit fails', async () => {
  await fixture.runAsSystem(async () => {
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    const failure = failAuditWrites();
    await expect(
      administration.storeGovernanceMCPOAuth(
        { user: actor } as ServerRequest,
        connectionId,
        tokenData(),
        generation,
      ),
    ).rejects.toThrow('audit unavailable');
    failure.mockRestore();

    expect(await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId)).toBe(
      generation,
    );
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    expect(await outbox().countDocuments()).toBe(0);
    expect(await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId)).toBe(false);
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      generation,
    );
    expect(await fixture.models.Token.countDocuments()).toBe(3);
  });
});

it('isolates revocation generations by administrator, connection, and tenant', async () => {
  const otherUserId = new mongoose.Types.ObjectId().toString();
  const scopes = [
    { tenantId: 'first', userId: actor.id, connectionId },
    { tenantId: 'first', userId: otherUserId, connectionId },
    { tenantId: 'first', userId: actor.id, connectionId: otherConnectionId },
    { tenantId: 'second', userId: actor.id, connectionId },
  ];
  const generations = await Promise.all(
    scopes.map((scope) =>
      fixture.tenantStorage.run({ tenantId: scope.tenantId }, async () =>
        authorization.getGovernanceMCPOAuthGeneration(scope.userId, scope.connectionId),
      ),
    ),
  );
  const first = scopes[0];
  await fixture.tenantStorage.run({ tenantId: first.tenantId }, async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () =>
        authorization.claimGovernanceMCPOAuthGeneration(
          first.userId,
          first.connectionId,
          generations[0],
          session,
        ),
      );
    } finally {
      await session.endSession();
    }
  });
  const updated = await Promise.all(
    scopes.map((scope) =>
      fixture.tenantStorage.run({ tenantId: scope.tenantId }, async () =>
        authorization.getGovernanceMCPOAuthGeneration(scope.userId, scope.connectionId),
      ),
    ),
  );
  expect(updated[0]).toBeGreaterThan(generations[0]);
  expect(updated.slice(1)).toEqual(generations.slice(1));
});

it('does not publish or reconnect a committed grant after revocation wins the next transaction', async () => {
  await fixture.runAsSystem(async () => {
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      generation,
    );
    expect((await revokeAuthorization()).status).toBe(200);
    const publish = jest.fn(async () => {});

    await expect(
      authorization.withGovernanceMCPOAuthGeneration(
        actor.id,
        connectionId,
        generation + 1,
        publish,
      ),
    ).rejects.toThrow('MCP OAuth authorization is no longer current');

    expect(publish).not.toHaveBeenCalled();
    expect(await fixture.models.Token.countDocuments()).toBe(0);
  });
});

it('serializes revocation behind an authorization publication already in progress', async () => {
  await fixture.runAsSystem(async () => {
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      generation,
    );
    let releasePublication: () => void = () => {};
    let publicationStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      publicationStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releasePublication = resolve;
    });
    const publishing = authorization.withGovernanceMCPOAuthGeneration(
      actor.id,
      connectionId,
      generation + 1,
      async () => {
        publicationStarted();
        await released;
      },
    );
    await started;
    const session = await mongoose.startSession();
    session.startTransaction();
    try {
      await expect(
        authorization.advanceGovernanceMCPOAuthGeneration(actor.id, connectionId, session),
      ).rejects.toThrow();
    } finally {
      await session.abortTransaction();
      await session.endSession();
      releasePublication();
      await publishing;
    }

    expect((await revokeAuthorization()).status).toBe(200);
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    expect(await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId)).toBe(
      generation + 2,
    );
  });
});

it('keeps local deletion successful and audits a provider 503 separately', async () => {
  await fixture.runAsSystem(async () => {
    await storage.storeTokens(tokenData());
    const provider = {
      outcome: 'failure' as const,
      reason: 'provider_unavailable' as const,
      http_status: 503,
    };
    const response = await revokeAuthorization(provider);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: false,
      local_disconnection: { outcome: 'success' },
      provider_revocation: provider,
    });
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    const events = await outbox().find().sort({ createdAt: 1 }).toArray();
    expect(
      events.map(({ payload }) => ({
        action: payload.action,
        outcome: payload.outcome,
        reason: payload.reason,
        http_status: payload.http_status,
      })),
    ).toEqual([
      { action: 'mcp.oauth.disconnected_locally', outcome: 'success' },
      { action: 'mcp.oauth.provider_revocation', ...provider },
    ]);
    expect(JSON.stringify(events)).not.toContain('access-secret');
  });
});

async function authorizeAndRevoke(auditUnavailable: boolean) {
  const { createGovernanceMCPOAuthCompletion } = await import('../callback');
  const { getGovernanceMCPOAuthBinding } = await import('../authorization');
  const { createMCPOAuthDisconnect } = await import('~/mcp/disconnect');
  const { FlowStateManager } = await import('~/flow/manager');
  const { MCPOAuthHandler } = await import('~/mcp/oauth');
  const tokens = tokenData().tokens;
  const revoked: [string | null, string | null][] = [];
  let auditFailure: ReturnType<typeof failAuditWrites> | undefined;
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = new URLSearchParams(Buffer.concat(chunks).toString());
    if (req.method === 'POST' && req.url === '/token' && body.get('code') === 'test-code') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tokens));
      return;
    }
    if (req.method === 'POST' && req.url === '/oauth/revoke') {
      revoked.push([body.get('token_type_hint'), body.get('token')]);
      if (auditUnavailable && revoked.length === 2) auditFailure = failAuditWrites();
      res.writeHead(200).end();
      return;
    }
    res.writeHead(404).end();
  });
  const close = trackSockets(provider);
  provider.listen(0, '127.0.0.1');
  try {
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('OAuth fixture has no TCP port');
    const origin = `http://127.0.0.1:${address.port}`;
    const allowedDomains = [origin];
    const input = {
      type: 'streamable-http' as const,
      url: `${origin}/mcp`,
      oauth: {
        client_id: 'client',
        client_secret: 'client-secret',
        authorization_url: `${origin}/authorize`,
        token_url: `${origin}/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
      },
    };
    expect(MCPServerUserInputSchema.parse(input)).toMatchObject(input);
    const config = { ...input, dbId: connectionId, requiresOAuth: true };
    const binding = getGovernanceMCPOAuthBinding(config);
    const flowManager = new FlowStateManager<MCPOAuthTokens | null>(new Keyv(), {
      ttl: 60000,
      ci: true,
    });
    const getServerConfig = async () => config;
    const resolveAllowlists = jest.fn(async () => ({ allowedDomains, useSSRFProtection: false }));
    const revoke = createMCPOAuthDisconnect({
      getRegistry: () => ({
        getServerConfig,
        getOAuthServers: async () => new Set([serverName]),
        resolveAllowlists,
      }),
      getFlowManager: () => flowManager,
      tokenMethods: fixture.methods,
      handler: MCPOAuthHandler,
      storage,
      getBinding: getGovernanceMCPOAuthBinding,
    });
    const handlers = administration.createGovernanceMCPHandlers({
      getRegistry: () => ({ getServerConfig }),
      getManager: () => ({ disconnectUserConnection: async () => {} }),
      discover: async () => ({ tools: [], oauthRequired: false, oauthUrl: null }),
      revoke,
    });
    const complete = createGovernanceMCPOAuthCompletion({
      findUser: fixture.methods.findUser,
      getServerConfig,
      tokenMethods: fixture.methods,
      handler: MCPOAuthHandler,
      getGeneration: authorization.getGovernanceMCPOAuthGeneration,
      storeAuthorization: administration.storeGovernanceMCPOAuth,
      withGeneration: authorization.withGovernanceMCPOAuthGeneration,
    });

    return await fixture.runAsSystem(async () => {
      const { flowId, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
        serverName,
        config.url,
        actor.id,
        {},
        config.oauth,
        allowedDomains,
        undefined,
        undefined,
        undefined,
        binding,
      );
      await flowManager.initFlow(flowId, 'mcp_oauth', flowMetadata);
      const app = express();
      app.use((req, _res, next) => {
        (req as ServerRequest).user = actor;
        next();
      });
      app.post('/:serverName/callback', (req, res) =>
        complete(req, res, {
          flowId,
          code: 'test-code',
          state: flowMetadata.state,
          flowState: flowMetadata,
          flowManager,
          parsedFlowId: MCPOAuthHandler.parseFlowId(flowId)!,
        }),
      );
      app.post('/:serverName/revoke', handlers.revoke);

      const callback = await request(app).post(`/${serverName}/callback`).expect(302);
      expect(callback.headers.location).toContain('/oauth/success');
      expect(
        await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
      ).toBe(true);

      const requestRevocation = () => request(app).post(`/${serverName}/revoke`);
      const success = {
        success: true,
        local_disconnection: { outcome: 'success' },
        provider_revocation: { outcome: 'success' },
      };
      const tokenRequests = [
        ['access_token', tokens.access_token],
        ['refresh_token', tokens.refresh_token],
      ];
      const pending = mongoose.connection.db!.collection('governance_mcp_pending_revocations');
      const providerEvents = { 'payload.action': 'mcp.oauth.provider_revocation' };
      if (auditUnavailable) {
        await requestRevocation().expect(503, {
          ...success,
          success: false,
          message: 'Provider revocation audit could not be recorded',
        });
        auditFailure?.mockRestore();
        expect(revoked).toEqual(tokenRequests);
        expect(await fixture.models.Token.countDocuments()).toBe(0);
        expect(await pending.countDocuments()).toBe(1);
        expect(await outbox().countDocuments(providerEvents)).toBe(0);
      }
      await requestRevocation().expect(200, success);
      expect(revoked).toEqual(
        auditUnavailable ? [...tokenRequests, ...tokenRequests] : tokenRequests,
      );
      expect(resolveAllowlists).toHaveBeenCalledWith({ userId: actor.id });
      expect(await fixture.models.Token.countDocuments()).toBe(0);
      expect(await pending.countDocuments()).toBe(0);
      const events = await outbox().find(providerEvents).toArray();
      return events.map(({ payload }) => payload.outcome);
    });
  } finally {
    auditFailure?.mockRestore();
    await close();
  }
}

it('authorizes then revokes both tokens at the configured endpoint of a manually registered client', async () => {
  expect(await authorizeAndRevoke(false)).toEqual(['success']);
});

it('preserves the retry record when a successful provider revocation cannot be audited', async () => {
  expect(await authorizeAndRevoke(true)).toEqual(['success']);
});

it.each([{ methods: ['none'] }, { methods: undefined }])(
  'revokes a public-client token without sending a secret (%j)',
  async ({ methods }) => {
    const { MCPOAuthHandler } = await import('~/mcp/oauth');
    const received: Record<string, string>[] = [];
    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      received.push(Object.fromEntries(body));
      const valid =
        body.get('client_id') === 'public-client' &&
        !body.has('client_secret') &&
        !req.headers.authorization;
      res.writeHead(valid ? 200 : 400).end();
    });
    const close = trackSockets(provider);
    provider.listen(0, '127.0.0.1');
    try {
      await once(provider, 'listening');
      const address = provider.address();
      if (!address || typeof address === 'string') throw new Error('OAuth fixture has no TCP port');
      const origin = `http://127.0.0.1:${address.port}`;
      await MCPOAuthHandler.revokeOAuthToken(
        serverName,
        'test-refresh-token',
        'refresh',
        {
          serverUrl: `${origin}/mcp`,
          clientId: 'public-client',
          clientSecret: '',
          revocationEndpoint: `${origin}/revoke`,
          revocationEndpointAuthMethodsSupported: methods,
        },
        {},
        [origin],
      );
      expect(received).toEqual([
        {
          client_id: 'public-client',
          token: 'test-refresh-token',
          token_type_hint: 'refresh_token',
        },
      ]);
    } finally {
      await close();
    }
  },
);

it('retries only the old provider revocation after the administrator reauthorizes', async () => {
  const { createMCPOAuthDisconnect } = await import('~/mcp/disconnect');
  const { MCPOAuthHandler } = await import('~/mcp/oauth');
  const { getGovernanceMCPOAuthBinding } = await import('../authorization');
  const config = {
    type: 'sse' as const,
    url: 'https://mcp.example/server',
    dbId: connectionId,
    requiresOAuth: true,
    oauth: { revocation_endpoint: 'https://identity.example/revoke' },
  };
  const binding = getGovernanceMCPOAuthBinding(config)!;
  const revokeOAuthToken = jest
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('provider unavailable'), { status: 503 }))
    .mockResolvedValue(undefined);
  const disconnectUserConnection = jest.fn(async () => {});
  const revoke = createMCPOAuthDisconnect({
    getRegistry: () => ({
      getServerConfig: async () => config,
      getOAuthServers: async () => new Set([serverName]),
      resolveAllowlists: async () => ({ useSSRFProtection: true }),
    }),
    getFlowManager: () => ({ deleteFlow: async () => true }),
    tokenMethods: fixture.methods,
    handler: {
      generateFlowId: MCPOAuthHandler.generateFlowId,
      generateTokenFlowId: MCPOAuthHandler.generateTokenFlowId,
      revokeOAuthToken,
    },
    storage,
    getBinding: getGovernanceMCPOAuthBinding,
  });
  const handlers = administration.createGovernanceMCPHandlers({
    getRegistry: () => ({ getServerConfig: async () => config }),
    getManager: () => ({ disconnectUserConnection }),
    discover: async () => ({ tools: [], oauthRequired: false, oauthUrl: null }),
    revoke,
  });
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    (req as ServerRequest).user = actor;
    next();
  });
  app.post('/:serverName/revoke', handlers.revoke);
  const requestRevocation = () => request(app).post(`/${serverName}/revoke`);

  await fixture.runAsSystem(async () => {
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      { ...tokenData(), binding },
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
    );
    const records = mongoose.connection.db!.collection('governance_mcp_pending_revocations');
    await requestRevocation().expect(200, {
      success: false,
      local_disconnection: { outcome: 'success' },
      provider_revocation: { outcome: 'failure', reason: 'provider_unavailable', http_status: 503 },
    });
    expect(
      await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
    ).toBe(false);
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    const pending = await records.find().toArray();
    expect(pending).toHaveLength(1);
    expect(JSON.stringify(pending)).not.toMatch(/access-secret|refresh-secret|client-secret/);

    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    const newGrant = {
      ...tokenData(),
      tokens: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'Bearer',
      },
      binding,
    };
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      newGrant,
      generation,
    );

    const activeGeneration = await authorization.getGovernanceMCPOAuthGeneration(
      actor.id,
      connectionId,
    );
    const retry = () => requestRevocation().send({ retryPendingProviderRevocation: true });
    await retry().expect(200, { success: true, provider_revocation: { outcome: 'success' } });
    await retry().expect(409);
    expect(revokeOAuthToken.mock.calls.map((args) => args[1])).toEqual([
      'access-secret',
      'refresh-secret',
      'access-secret',
    ]);
    expect(await records.countDocuments()).toBe(0);
    expect(disconnectUserConnection).toHaveBeenCalledTimes(1);
    expect(await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId)).toBe(
      activeGeneration,
    );
    expect(
      await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
    ).toBe(true);
    expect(await storage.getTokens(newGrant)).toMatchObject(newGrant.tokens);
    expect(
      await outbox().countDocuments({ 'payload.action': 'mcp.oauth.disconnected_locally' }),
    ).toBe(1);
    expect(
      await outbox().countDocuments({
        'payload.action': 'mcp.oauth.provider_revocation',
        'payload.outcome': 'success',
      }),
    ).toBe(1);
  });
});
