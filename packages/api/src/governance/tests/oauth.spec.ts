import { Keyv } from 'keyv';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import type { IUser } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import { createOAuthTestFixture, failAuditWrites, outbox } from './oauth.helper';

let fixture: Awaited<ReturnType<typeof createOAuthTestFixture>>;
let administration: typeof import('../mcp');
let authorization: typeof import('../oauth');
let storage: typeof import('~/mcp/oauth').MCPTokenStorage;
let actor: IUser;
const connectionId = '507f1f77bcf86cd799439011';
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

it('orders OAuth retries independently of grants and across connection bindings', async () => {
  const begin = (connection: string, attempt: string) =>
    fixture.runAsSystem(async () => {
      let order: number | undefined;
      const grantGeneration = await authorization.beginGovernanceMCPOAuthAttempt(
        actor.id,
        connection,
        attempt,
        async (_generation, attemptGeneration) => {
          order = attemptGeneration;
        },
      );
      return { grantGeneration, order };
    });
  const first = await begin(connectionId, 'first');
  const second = await begin(connectionId, 'second');
  const rebound = await begin('507f1f77bcf86cd799439012', 'rebound');
  expect(second.grantGeneration).toBe(first.grantGeneration);
  expect(second.order).toBeGreaterThan(first.order!);
  expect(rebound.order).toBeGreaterThan(second.order!);
});

const callbackOutcomes = [
  'success',
  'audit failure',
  'cancelled',
  'cancellation audit failure',
  'runtime destination changed before exchange',
  'runtime destination changed during exchange',
  'replacement during exchange',
  'failed exchange after replacement',
  'replacement during publication',
] as const;

it.each(callbackOutcomes)(
  'completes the typed callback atomically with outcome %s',
  async (outcome) => {
    const { createGovernanceMCPOAuthCancellation, createGovernanceMCPOAuthCompletion } =
      await import('../callback');
    const { getGovernanceMCPOAuthBinding } = await import('../authorization');
    const { getTenantId } = await import('@librechat/data-schemas');
    const { MCPOAuthHandler } = await import('~/mcp/oauth');
    const { FlowStateManager } = await import('~/flow/manager');
    const config = { type: 'sse' as const, url: 'https://mcp.example/server', dbId: connectionId };
    const binding = getGovernanceMCPOAuthBinding(config)!;
    const tenantId = await fixture.runAsSystem(async () => getTenantId());
    const flowId = MCPOAuthHandler.generateFlowId(actor.id, serverName, tenantId, binding);
    const flowManager = new FlowStateManager<import('~/mcp/oauth').MCPOAuthTokens | null>(
      new Keyv(),
      { ttl: 60000, ci: true },
    );
    const runtime = outcome.startsWith('runtime destination');
    const tokenEndpoint = 'https://mcp.example/token';
    const authorizationServer = 'https://mcp.example/';
    const flowState = {
      userId: actor.id,
      serverName,
      serverUrl: config.url,
      tenantId,
      binding,
      state: 'callback-state',
      clientInfo: { client_id: 'client', client_secret: 'client-secret' },
      ...(runtime && {
        governedRuntime: true as const,
        authorizationServer,
        metadata: {
          issuer: 'https://mcp.example',
          authorization_endpoint: 'https://mcp.example/authorize',
          token_endpoint: tokenEndpoint,
        },
      }),
    };
    await flowManager.initFlow(flowId, 'mcp_oauth', flowState);
    const app = express();
    app.use(express.json());
    const cancel = createGovernanceMCPOAuthCancellation({
      getFlowManager: () => flowManager,
      getServerConfig: async () => config,
    });
    app.post('/:serverName/cancel', (req, res, next) => {
      (req as ServerRequest).user = actor;
      return cancel(req, res, next);
    });
    let cancelResponse: request.Response | undefined;
    const getEligibleConfig = jest
      .fn()
      .mockResolvedValueOnce(
        outcome === 'runtime destination changed during exchange'
          ? { config, routing: { tokenEndpoint, allowedDomains: ['mcp.example'] } }
          : undefined,
      )
      .mockResolvedValue(undefined);
    const exchange = jest.fn();
    const replaceAttempt = async () => {
      const state = 'new-callback-state';
      const generation = await authorization.beginGovernanceMCPOAuthAttempt(
        actor.id,
        connectionId,
        authorization.getGovernanceMCPOAuthAttemptId(state)!,
      );
      await flowManager.initFlow(flowId, 'mcp_oauth', {
        ...flowState,
        state,
        governedAttempt: { connectionId, generation },
      });
    };
    const complete = createGovernanceMCPOAuthCompletion({
      findUser: fixture.methods.findUser,
      getEligibleConfig,
      getServerConfig: async () => config,
      tokenMethods: fixture.methods,
      handler: {
        completeOAuthFlow: async () => {
          exchange();
          if (outcome === 'cancelled' || outcome === 'cancellation audit failure') {
            const auditFailure =
              outcome === 'cancellation audit failure' ? failAuditWrites() : null;
            try {
              cancelResponse = await request(app)
                .post(`/${serverName}/cancel`)
                .send({
                  flowId,
                  attemptId: authorization.getGovernanceMCPOAuthAttemptId(flowState.state),
                });
            } finally {
              auditFailure?.mockRestore();
            }
          }
          if (
            outcome === 'replacement during exchange' ||
            outcome === 'failed exchange after replacement'
          ) {
            await replaceAttempt();
            if (outcome === 'failed exchange after replacement') throw new Error('Exchange failed');
          }
          return { ...tokenData().tokens, obtained_at: Date.now() };
        },
        buildStoredClientMetadata: MCPOAuthHandler.buildStoredClientMetadata,
        generateTokenFlowId: MCPOAuthHandler.generateTokenFlowId.bind(MCPOAuthHandler),
      },
      storeAuthorization: administration.storeGovernanceMCPOAuth,
      withGeneration: authorization.withGovernanceMCPOAuthGeneration,
    });
    app.get('/:serverName', (req, res) =>
      complete(req, res, {
        flowId,
        code: 'authorization-code',
        state: flowState.state,
        flowState,
        flowManager,
        parsedFlowId: MCPOAuthHandler.parseFlowId(flowId)!,
      }),
    );
    await fixture.runAsSystem(async () => {
      const id = authorization.getGovernanceMCPOAuthAttemptId(flowState.state)!;
      const generation = await authorization.beginGovernanceMCPOAuthAttempt(
        actor.id,
        connectionId,
        id,
      );
      Object.assign(flowState, { governedAttempt: { connectionId, generation } });
      await flowManager.initFlow(flowId, 'mcp_oauth', flowState);
      if (outcome === 'replacement during publication') {
        const publish = flowManager.publishOAuthAttempt.bind(flowManager);
        jest.spyOn(flowManager, 'publishOAuthAttempt').mockImplementationOnce(async (...args) => {
          await replaceAttempt();
          await publish(...args);
        });
      }
      const failure = outcome === 'audit failure' ? failAuditWrites() : undefined;
      const response = await request(app).get(`/${serverName}`);
      failure?.mockRestore();
      if (outcome === 'cancelled') {
        expect(cancelResponse).toMatchObject({
          status: 200,
          body: { success: true, message: 'MCP OAuth flow cancelled' },
        });
      }
      if (outcome.includes('replacement')) {
        const committed = outcome === 'replacement during publication';
        expect(response.headers.location).toContain(committed ? '/oauth/success' : '/oauth/error');
        expect(await fixture.models.Token.countDocuments()).toBe(committed ? 3 : 0);
        expect(await flowManager.getFlowState(flowId, 'mcp_oauth')).toMatchObject({
          status: 'PENDING',
          metadata: { state: 'new-callback-state' },
        });
        return;
      }
      if (outcome === 'cancellation audit failure') {
        expect(cancelResponse).toMatchObject({
          status: 500,
          body: { error: 'Failed to cancel OAuth flow' },
        });
        expect(await outbox().countDocuments({ 'payload.action': 'mcp.oauth.cancelled' })).toBe(0);
      }
      const success = outcome === 'success' || outcome === 'cancellation audit failure';
      expect(response.status).toBe(302);
      expect(response.headers.location).toContain(success ? '/oauth/success' : '/oauth/error');
      expect(await fixture.models.Token.countDocuments()).toBe(success ? 3 : 0);
      const flow = await flowManager.getFlowState(flowId, 'mcp_oauth');
      expect(flow?.status).toBe(success ? 'COMPLETED' : 'FAILED');
      if (runtime) {
        expect(getEligibleConfig).toHaveBeenCalledWith(
          expect.objectContaining({ _id: actor._id }),
          serverName,
          expect.objectContaining({
            authorizationServer,
            metadata: expect.objectContaining({ token_endpoint: tokenEndpoint }),
          }),
        );
        expect(exchange).toHaveBeenCalledTimes(
          outcome === 'runtime destination changed during exchange' ? 1 : 0,
        );
      }
      if (outcome === 'cancelled') {
        expect(flow?.error).toBe('User cancelled OAuth flow');
        const cancellation = await outbox().findOne({ 'payload.action': 'mcp.oauth.cancelled' });
        expect(cancellation?.payload).toMatchObject({
          action: 'mcp.oauth.cancelled',
          outcome: 'success',
          actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
          resource: { type: 'mcp_connection', id: connectionId },
          occurred_at: cancellation?.createdAt.toISOString(),
        });
        expect(JSON.stringify(cancellation)).not.toMatch(
          /callback-state|authorization-code|access-secret|client-secret/,
        );
        expect(
          (await outbox().findOne({ 'payload.action': 'mcp.oauth.authorized' }))?.payload,
        ).toMatchObject({
          action: 'mcp.oauth.authorized',
          outcome: 'failure',
        });
        await expect(request(app).post(`/${serverName}/cancel`)).resolves.toMatchObject({
          status: 409,
          body: { error: 'MCP OAuth authorization is no longer pending' },
        });
        expect(await outbox().countDocuments({ 'payload.action': 'mcp.oauth.cancelled' })).toBe(1);
        expect(
          await authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
        ).toBe(false);
      }
      if (success) {
        expect(flow?.result).toBeNull();
        expect((await outbox().findOne())?.payload).toMatchObject({
          action: 'mcp.oauth.authorized',
          outcome: 'success',
          resource: { id: connectionId },
        });
        expect(
          await storage.getTokens({
            userId: actor.id,
            serverName,
            binding,
            findToken: fixture.methods.findToken,
          }),
        ).toMatchObject(tokenData().tokens);
      }
      expect(response.text).not.toContain('access-secret');
      expect(JSON.stringify(await fixture.models.Token.find().lean())).not.toContain(
        'access-secret',
      );
    });
  },
);

it.each(['legacy', 'versioned'])(
  'invalidates only the rejected %s grant across cancellation and fresh sign-in',
  async (kind) => {
    await fixture.runAsSystem(async () => {
      const binding = 'grant-binding';
      const commit = (generation: number, attemptId?: string) =>
        administration.storeGovernanceMCPOAuth(
          { user: actor } as ServerRequest,
          connectionId,
          { ...tokenData(), binding },
          generation,
          attemptId,
          attemptId != null,
        );
      await commit(await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId));
      if (kind === 'legacy') {
        const collection = fixture.models.Token.db.db!.collection(
          'governance_mcp_oauth_authorizations',
        );
        expect(
          (await collection.updateOne({}, { $unset: { grantGeneration: '' } })).modifiedCount,
        ).toBe(1);
      }
      const rejected = await authorization.getGovernanceMCPOAuthAuthorizedGrant(
        actor.id,
        connectionId,
        binding,
      );
      await expect(
        authorization.getGovernanceMCPOAuthAuthorizedGeneration(actor.id, connectionId, binding),
      ).resolves.toBe(rejected.generation);
      const cancelled = await authorization.beginGovernanceMCPOAuthAttempt(
        actor.id,
        connectionId,
        'cancelled-attempt',
      );
      await expect(
        authorization.cancelGovernanceMCPOAuthGeneration(
          actor.id,
          connectionId,
          cancelled,
          'cancelled-attempt',
          undefined,
          true,
        ),
      ).resolves.toBe(true);
      const replacement = await authorization.beginGovernanceMCPOAuthAttempt(
        actor.id,
        connectionId,
        'replacement-attempt',
      );
      const rejectGrant = () =>
        authorization.rejectGovernanceMCPOAuthGrant(
          actor.id,
          connectionId,
          binding,
          rejected.grantGeneration,
        );
      await rejectGrant();
      await expect(
        authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
      ).resolves.toBe(false);
      await expect(
        authorization.getGovernanceMCPOAuthAuthorizedGeneration(actor.id, connectionId, binding),
      ).rejects.toBeInstanceOf(authorization.GovernanceMCPOAuthStaleError);
      await commit(replacement, 'replacement-attempt');
      await rejectGrant();
      await expect(
        authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
      ).resolves.toBe(true);
    });
  },
);

it.each(['rejected grant', 'newer grant'])(
  'retries an invalidation without a reader and preserves the correct state for the %s',
  async (grantState) => {
    await fixture.runAsSystem(async () => {
      const binding = 'grant-binding';
      const commit = async () =>
        administration.storeGovernanceMCPOAuth(
          { user: actor } as ServerRequest,
          connectionId,
          { ...tokenData(), binding },
          await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
        );
      await commit();
      const { grantGeneration } = await authorization.getGovernanceMCPOAuthAuthorizedGrant(
        actor.id,
        connectionId,
        binding,
      );
      const collection = fixture.models.Token.db.db!.collection(
        'governance_mcp_oauth_authorizations',
      );
      const update = mongoose.mongo.Collection.prototype.updateOne;
      let unavailable = true;
      let signalRetried!: () => void;
      const retried = new Promise<void>((resolve) => {
        signalRetried = resolve;
      });
      jest
        .spyOn(mongoose.mongo.Collection.prototype, 'updateOne')
        .mockImplementation(async function (this: typeof collection, ...args) {
          const [filter, change] = args;
          if (
            this.collectionName !== collection.collectionName ||
            filter.grantGeneration !== grantGeneration ||
            !('$set' in change) ||
            change.$set?.authorized !== false
          ) {
            return update.apply(this, args);
          }
          if (unavailable) throw new Error('Synthetic invalidation outage');
          const result = await update.apply(this, args);
          signalRetried();
          return result;
        });

      await authorization.rejectGovernanceMCPOAuthGrant(
        actor.id,
        connectionId,
        binding,
        grantGeneration,
      );
      expect((await collection.findOne())?.authorized).toBe(true);
      await expect(
        authorization.getGovernanceMCPOAuthAuthorizedGrant(actor.id, connectionId, binding),
      ).rejects.toBeInstanceOf(authorization.GovernanceMCPOAuthStaleError);

      if (grantState === 'newer grant') await commit();
      unavailable = false;
      await retried;
      expect((await collection.findOne())?.authorized).toBe(grantState === 'newer grant');
    });
  },
  15000,
);

it('cancels a new OAuth attempt without erasing an earlier grant', async () => {
  await fixture.runAsSystem(async () => {
    const binding = 'grant-binding';
    const commit = async (generation: number, attemptId: string) =>
      administration.storeGovernanceMCPOAuth(
        { user: actor } as ServerRequest,
        connectionId,
        { ...tokenData(), binding },
        generation,
        attemptId,
      );
    await commit(
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
      'first',
    );
    const generation = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    await expect(
      authorization.cancelGovernanceMCPOAuthGeneration(actor.id, connectionId, generation, 'first'),
    ).resolves.toBe(false);
    await expect(
      authorization.cancelGovernanceMCPOAuthGeneration(actor.id, connectionId, generation, 'next'),
    ).resolves.toBe(true);
    const current = await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId);
    await expect(commit(current, 'next')).rejects.toThrow(
      authorization.GovernanceMCPOAuthStaleError,
    );
    await expect(
      authorization.isGovernanceMCPOAuthAuthorized(actor.id, connectionId, binding),
    ).resolves.toBe(true);
    expect(await fixture.models.Token.countDocuments()).toBe(3);
    expect(await outbox().countDocuments()).toBe(1);
  });
});

it('commits encrypted access, refresh, and client tokens with the authorization event', async () => {
  await fixture.runAsSystem(async () => {
    await administration.storeGovernanceMCPOAuth(
      { user: actor } as ServerRequest,
      connectionId,
      tokenData(),
      await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
    );
    expect(await fixture.models.Token.countDocuments()).toBe(3);
    expect((await outbox().findOne())?.payload).toMatchObject({
      action: 'mcp.oauth.authorized',
      outcome: 'success',
      resource: { id: connectionId },
    });
    const persisted = JSON.stringify(await fixture.models.Token.find().lean());
    for (const secret of ['access-secret', 'refresh-secret', 'client-secret']) {
      expect(persisted).not.toContain(secret);
      expect(JSON.stringify(await outbox().findOne())).not.toContain(secret);
    }
    expect(
      await storage.getTokens({
        userId: actor.id,
        serverName,
        findToken: fixture.methods.findToken,
      }),
    ).toMatchObject({ access_token: 'access-secret', refresh_token: 'refresh-secret' });
  });
});

it('rolls back token replacements when durable authorization audit insertion fails', async () => {
  await fixture.runAsSystem(async () => {
    await storage.storeTokens(tokenData());
    const before = await fixture.models.Token.find().sort({ identifier: 1 }).lean();
    const failure = failAuditWrites();
    const replacement = {
      ...tokenData(),
      tokens: {
        access_token: 'replacement',
        refresh_token: 'replacement-refresh',
        token_type: 'Bearer',
      },
    };
    await expect(
      administration.storeGovernanceMCPOAuth(
        { user: actor } as ServerRequest,
        connectionId,
        replacement,
        await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
      ),
    ).rejects.toThrow('audit unavailable');
    failure.mockRestore();
    expect(await fixture.models.Token.find().sort({ identifier: 1 }).lean()).toEqual(before);
    expect(await outbox().countDocuments()).toBe(0);
  });
});

it('rolls back earlier token writes when a later token write fails', async () => {
  await fixture.runAsSystem(async () => {
    await expect(
      administration.storeGovernanceMCPOAuth(
        { user: actor } as ServerRequest,
        connectionId,
        {
          ...tokenData(),
          createToken: (token, session) => {
            if (token.type === 'mcp_oauth_refresh') throw new Error('refresh persistence failed');
            return fixture.methods.createToken(token, session);
          },
        },
        await authorization.getGovernanceMCPOAuthGeneration(actor.id, connectionId),
      ),
    ).rejects.toThrow('refresh persistence failed');
    expect(await fixture.models.Token.countDocuments()).toBe(0);
    expect(await outbox().countDocuments()).toBe(0);
  });
});

it.each([false, true])(
  'revocation deletes tokens and audit together; outbox failure: %s',
  async (failAudit) => {
    await fixture.runAsSystem(async () => {
      await storage.storeTokens(tokenData());
      const before = await fixture.models.Token.find().sort({ identifier: 1 }).lean();
      const providerRevoke = jest.fn();
      const disconnect = jest.fn().mockResolvedValue(undefined);
      const handlers = administration.createGovernanceMCPHandlers({
        getRegistry: () => ({
          getServerConfig: jest.fn().mockResolvedValue({ dbId: connectionId }),
        }),
        getManager: () => ({ disconnectUserConnection: disconnect }),
        discover: jest.fn(),
        revoke: async (userId, _plugin, _config, commit) => {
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
          providerRevoke();
        },
      });
      const app = express();
      app.use((req, _res, next) => {
        (req as ServerRequest).user = actor;
        next();
      });
      app.post('/:serverName/revoke', handlers.revoke);
      const failure = failAudit ? failAuditWrites() : undefined;
      const response = await request(app).post(`/${serverName}/revoke`);
      failure?.mockRestore();
      expect(response.status).toBe(failAudit ? 500 : 200);
      expect(disconnect).toHaveBeenCalledWith(actor.id, serverName);
      if (failAudit) {
        expect(await fixture.models.Token.find().sort({ identifier: 1 }).lean()).toEqual(before);
        expect(await outbox().countDocuments()).toBe(0);
        expect(providerRevoke).not.toHaveBeenCalled();
      } else {
        expect(await fixture.models.Token.countDocuments()).toBe(0);
        expect((await outbox().findOne())?.payload).toMatchObject({
          action: 'mcp.oauth.disconnected_locally',
          outcome: 'success',
        });
        expect(providerRevoke).toHaveBeenCalledTimes(1);
      }
    });
  },
);
