import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { GOVERNANCE_ENDPOINT, PrincipalType, ResourceType } from 'librechat-data-provider';
import { createModels, createMethods, runAsSystem } from '@librechat/data-schemas';
import type { ClientSession, FilterQuery } from 'mongoose';
import type { IConversation, IUser } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import { deleteGovernanceConversations } from '../deletion';
import { isGovernancePilotEnabled } from '../mode';
import { createAdminGroupsHandlers } from '../../admin/groups';
import {
  flushGovernanceGroupAudit,
  startGovernanceGroupAuditDelivery,
  replayGovernanceGroupAudit,
  queueGovernanceMCPAudit,
  isGovernanceMCPAuditConfigured,
} from '../audit';

const environment = process.env;
let replica: MongoMemoryReplSet;
let actor: IUser;
const models = createModels(mongoose);
const methods = createMethods(mongoose, {
  coordinateConversationDeletion: isGovernancePilotEnabled,
});
const handlers = createAdminGroupsHandlers({
  ...methods,
  listGroups: (filter = {}) =>
    methods.listGroups({ ...filter, source: filter.source === 'entra' ? 'entra' : undefined }),
  countGroups: (filter = {}) =>
    methods.countGroups({ ...filter, source: filter.source === 'entra' ? 'entra' : undefined }),
});
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as ServerRequest).user = actor;
  void runAsSystem(async () => {
    next();
  });
});
app.post('/groups', async (req, res) => {
  await handlers.createGroup(req as ServerRequest, res);
});
app.patch('/groups/:id', async (req, res) => {
  await handlers.updateGroup(req as ServerRequest, res);
});
app.delete('/groups/:id', async (req, res) => {
  await handlers.deleteGroup(req as ServerRequest, res);
});
app.post('/groups/:id/members', async (req, res) => {
  await handlers.addGroupMember(req as ServerRequest, res);
});
app.delete('/groups/:id/members/:userId', async (req, res) => {
  await handlers.removeGroupMember(req as ServerRequest, res);
});
const outbox = () => mongoose.connection.db!.collection('governance_group_audit_outbox');
const deletionOutbox = () =>
  mongoose.connection.db!.collection('governance_chat_deletion_audit_outbox');

beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({
    binary: { version: '8.2.1' },
    replSet: { count: 1 },
  });
  await mongoose.connect(replica.getUri());
  await models.Conversation.init();
  await models.Message.init();
  await models.Group.createCollection();
  await models.User.createCollection();
  await mongoose.connection.db!.createCollection('governance_group_audit_outbox');
  await mongoose.connection.db!.createCollection('governance_chat_deletion_audit_outbox');
  await mongoose.connection.db!.createCollection('governance_deleted_conversations');
  await mongoose.connection.db!.createCollection('governance_conversation_writes');
}, 60000);
afterAll(async () => {
  await mongoose.disconnect();
  await replica.stop();
});
beforeEach(async () => {
  process.env = {
    ...environment,
    GOVERNANCE_PILOT_ENABLED: 'true',
    GOVERNANCE_CHAT_DELETION_AUDIT_URL: 'https://gateway.example/internal/chat-deletion-audit',
    GOVERNANCE_AUDIT_URL: 'https://gateway.example/internal/group-audit',
    LIBRECHAT_SERVICE_CREDENTIAL: 'test-credential',
  };
  delete process.env.GOVERNANCE_API_BASE_URL;
  await runAsSystem(async () => {
    await models.Conversation.deleteMany({});
    await models.ConversationTag.deleteMany({});
    await models.Message.deleteMany({});
    await models.SharedLink.deleteMany({});
    await models.ToolCall.deleteMany({});
    await models.Group.deleteMany({});
    await models.User.deleteMany({});
    await outbox().deleteMany({});
    await deletionOutbox().deleteMany({});
    actor = await models.User.create({
      email: 'admin@test.example',
      name: 'Admin',
      provider: 'openid',
      role: 'ADMIN',
      openidId: 'stable-subject',
      openidIssuer: 'https://identity.example',
    });
  });
});
afterEach(() => {
  process.env = environment;
  jest.restoreAllMocks();
});

it.each(['true', 'TRUE', 'True', ' true '])(
  'audits CRUD and memberships with pilot mode %j',
  async (enabled) => {
    process.env.GOVERNANCE_PILOT_ENABLED = enabled;
    const sink = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }));
    const user = await runAsSystem(() =>
      models.User.create({ email: 'member@test.example', provider: 'openid', role: 'USER' }),
    );
    const created = await request(app)
      .post('/groups')
      .send({ name: 'Engineering', source: 'local' });
    expect(created.status).toBe(201);
    const id = created.body.group._id;
    expect((await request(app).patch(`/groups/${id}`).send({ name: 'Platform' })).status).toBe(200);
    expect(
      (await request(app).post(`/groups/${id}/members`).send({ userId: user._id.toString() }))
        .status,
    ).toBe(200);
    const groups = await runAsSystem(() => methods.getUserGroups(user._id));
    expect(groups.map((group) => group._id.toString())).toContain(id);
    expect((await request(app).delete(`/groups/${id}/members/${user._id}`)).status).toBe(200);
    expect(await runAsSystem(() => methods.getUserGroups(user._id))).toHaveLength(0);
    expect((await request(app).delete(`/groups/${id}`)).status).toBe(200);
    expect(await runAsSystem(() => methods.findGroupById(id))).toBeNull();
    expect(sink).not.toHaveBeenCalled();
    expect(await outbox().countDocuments()).toBe(5);
    await flushGovernanceGroupAudit();
    const events = sink.mock.calls.map((call) => JSON.parse(call[1]?.body as string));
    expect(events.map((event) => event.action)).toEqual([
      'group.created',
      'group.updated',
      'membership.added',
      'membership.removed',
      'group.deleted',
    ]);
    expect(new Set(events.map((event) => event.mutation_id)).size).toBe(5);
    for (const event of events) {
      expect(event.actor).toEqual({
        issuer: 'https://identity.example',
        user_id: 'stable-subject',
      });
      expect(event.resource.id).toBe(id);
      expect(event.outcome).toBe('success');
      expect(Number.isFinite(Date.parse(event.occurred_at))).toBe(true);
      expect(event).not.toHaveProperty('email');
      expect(event).not.toHaveProperty('token');
      if (event.action.startsWith('membership.'))
        expect(event.resource.affected_user_id).toBe(user._id.toString());
    }
    expect(await outbox().countDocuments()).toBe(0);
  },
);

it.each(['TRUE', ' True '])('requires audit configuration with pilot mode %j', async (enabled) => {
  process.env.GOVERNANCE_PILOT_ENABLED = enabled;
  delete process.env.GOVERNANCE_AUDIT_URL;

  const response = await request(app).post('/groups').send({ name: 'Must be audited' });

  expect(response.status).toBe(503);
  expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
  expect(await outbox().countDocuments()).toBe(0);
});

it.each([
  ['https://gateway.example/v1', 'https://gateway.example/api/v1/internal/group-audit'],
  ['https://gateway.example/v1/', 'https://gateway.example/api/v1/internal/group-audit'],
  [
    'https://gateway.example/prefix/v1/',
    'https://gateway.example/prefix/api/v1/internal/group-audit',
  ],
])('derives and delivers audit events from gateway base %s', async (base, endpoint) => {
  delete process.env.GOVERNANCE_AUDIT_URL;
  process.env.GOVERNANCE_API_BASE_URL = base;
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

  const response = await request(app).post('/groups').send({ name: 'Audited by default' });

  expect(response.status).toBe(201);
  expect(sink).not.toHaveBeenCalled();
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: 'POST' }));
  expect(await outbox().countDocuments()).toBe(0);
});

it('prefers an explicit audit endpoint over the gateway base URL', async () => {
  process.env.GOVERNANCE_API_BASE_URL = 'https://gateway.example/v1';
  process.env.GOVERNANCE_AUDIT_URL = 'https://audit.example/custom-group-audit';
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));

  const response = await request(app).post('/groups').send({ name: 'Explicit audit endpoint' });

  expect(response.status).toBe(201);
  expect(sink).not.toHaveBeenCalled();
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledWith(
    process.env.GOVERNANCE_AUDIT_URL,
    expect.objectContaining({ method: 'POST' }),
  );
});

it.each([
  'not-a-url',
  'file:///v1',
  'https://user:password@gateway.example/v1',
  'https://gateway.example/v1?key=secret',
  'https://gateway.example/v1#fragment',
  'https://gateway.example/unrelated',
])('rejects an invalid audit base %s before mutating groups', async (base) => {
  delete process.env.GOVERNANCE_AUDIT_URL;
  process.env.GOVERNANCE_API_BASE_URL = base;

  const response = await request(app).post('/groups').send({ name: 'Must be audited' });

  expect(response.status).toBe(503);
  expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
});

it('starts audit retries for normalized pilot mode and only starts one worker', () => {
  const interval = jest.spyOn(global, 'setInterval');
  process.env.GOVERNANCE_PILOT_ENABLED = 'false';
  startGovernanceGroupAuditDelivery();
  expect(interval).not.toHaveBeenCalled();

  process.env.GOVERNANCE_PILOT_ENABLED = ' TRUE ';
  try {
    startGovernanceGroupAuditDelivery();
    startGovernanceGroupAuditDelivery();
    expect(interval).toHaveBeenCalledTimes(1);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 5000);
  } finally {
    for (const result of interval.mock.results) {
      if (result.type === 'return') clearInterval(result.value);
    }
  }
});

it('keeps a durable event through an outage and reconnection, retrying the same ID', async () => {
  const sink = jest
    .spyOn(global, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 503 }));
  const response = await request(app).post('/groups').send({ name: 'Durable' });
  expect(response.status).toBe(201);
  expect(await runAsSystem(() => methods.findGroupById(response.body.group._id))).toBeTruthy();
  expect(await outbox().findOne()).toBeTruthy();
  await flushGovernanceGroupAudit();
  expect(await outbox().findOne()).toMatchObject({
    retryCount: 1,
    lastError: { kind: 'http', status: 503 },
  });
  await outbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
  await mongoose.disconnect();
  await mongoose.connect(replica.getUri());
  sink.mockImplementation(async () => new Response(null, { status: 204 }));
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments()).toBe(0);
  expect(JSON.parse(sink.mock.calls[0][1]?.body as string)).toEqual(
    JSON.parse(sink.mock.calls[1][1]?.body as string),
  );
});

it('rolls back group writes if their durable audit cannot be persisted', async () => {
  await mongoose.connection.db!.command({
    collMod: 'governance_group_audit_outbox',
    validator: { $expr: { $literal: false } },
  });
  try {
    const response = await request(app).post('/groups').send({ name: 'Must roll back' });
    expect(response.status).toBe(500);
    expect(await runAsSystem(() => models.Group.countDocuments({ name: 'Must roll back' }))).toBe(
      0,
    );
    expect(await outbox().countDocuments()).toBe(0);
  } finally {
    await mongoose.connection.db!.command({
      collMod: 'governance_group_audit_outbox',
      validator: {},
    });
  }
});

it('backs off transient failures without blocking later events and preserves occurrence time', async () => {
  const sink = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(
      Response.json({ token: 'must not persist', error: 'private detail' }, { status: 503 }),
    )
    .mockResolvedValue(new Response(null, { status: 204 }));
  await request(app).post('/groups').send({ name: 'Retry' });
  await request(app).post('/groups').send({ name: 'Later' });
  const original = await outbox().find().sort({ createdAt: 1 }).next();
  const started = Date.now();
  await flushGovernanceGroupAudit();
  const pending = await outbox().findOne();
  expect(pending?.retryCount).toBe(1);
  expect(pending?.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(started + 5000);
  expect(pending?.lastError).toEqual({ kind: 'http', status: 503 });
  expect(pending?.payload.occurred_at).toBe(original?.payload.occurred_at);
  expect(await outbox().countDocuments()).toBe(1);
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledTimes(2);
  await outbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments()).toBe(0);
});

it('quarantines rejected events, alerts, delivers later events and supports replay', async () => {
  const { logger } = await import('@librechat/data-schemas');
  const alert = jest.spyOn(logger, 'error');
  const sink = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(Response.json({ message: 'private details' }, { status: 422 }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  await request(app).post('/groups').send({ name: 'Rejected' });
  await request(app).post('/groups').send({ name: 'Deliverable' });
  await flushGovernanceGroupAudit();
  const rejected = await outbox().findOne();
  expect(rejected?.status).toBe('quarantined');
  expect(rejected?.lastError).toEqual({ kind: 'http', status: 422 });
  expect(alert).toHaveBeenCalledWith(
    expect.stringContaining('Event quarantined'),
    expect.objectContaining({ status: 422 }),
  );
  expect(sink).toHaveBeenCalledTimes(2);
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledTimes(2);
  expect(await replayGovernanceGroupAudit([rejected!._id.toString()])).toBe(1);
  await flushGovernanceGroupAudit();
  expect(JSON.parse(sink.mock.calls[0][1]?.body as string)).toEqual(
    JSON.parse(sink.mock.calls[2][1]?.body as string),
  );
  expect(await outbox().countDocuments()).toBe(0);
});

it('recovers abandoned delivery leases and excludes active leases across workers', async () => {
  jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  await request(app).post('/groups').send({ name: 'Lease' });
  await outbox().updateMany({}, { $set: { leaseUntil: new Date(Date.now() + 60000) } });
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments()).toBe(1);
  await outbox().updateMany({}, { $set: { leaseUntil: new Date(0) } });
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments()).toBe(0);
});

it('drains newly queued group events while deletion delivery is still in flight', async () => {
  const deletionStarted = Promise.withResolvers<void>();
  const deletionResponse = Promise.withResolvers<Response>();
  const deliveredGroup = Promise.withResolvers<boolean>();
  const success = new Response(null, { status: 204 });
  const sink = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    if (url === process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL) {
      deletionStarted.resolve();
      return deletionResponse.promise;
    }
    deliveredGroup.resolve(true);
    return success;
  });

  await runAsSystem(async () => {
    await seedHistory('mine', actor.id, 'owned-message');
    await deleteGovernanceConversations({ user: actor }, methods, 'mine');
  });
  const firstFlush = flushGovernanceGroupAudit();
  const pendingFlushes = [firstFlush];
  try {
    await deletionStarted.promise;
    expect((await request(app).post('/groups').send({ name: 'Independent delivery' })).status).toBe(
      201,
    );
    for (let tick = 0; tick < 50; tick++) {
      pendingFlushes.push(flushGovernanceGroupAudit());
      if (await Promise.race([deliveredGroup.promise, delay(20, false)])) break;
    }
    expect(sink.mock.calls.map(([url]) => url)).toEqual([
      process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL,
      process.env.GOVERNANCE_AUDIT_URL,
    ]);
  } finally {
    deletionResponse.resolve(success);
    await Promise.all(pendingFlushes);
  }
  expect(await outbox().countDocuments()).toBe(0);
  expect(await deletionOutbox().countDocuments()).toBe(0);
});

async function seedHistory(conversationId: string, user: string, messageId: string) {
  await models.Conversation.create({
    conversationId,
    user,
    endpoint: GOVERNANCE_ENDPOINT,
    title: 'Private title',
  });
  await models.Message.create({ conversationId, user, messageId, text: 'Private text' });
}

it.each([
  [
    'the sibling of the internal group endpoint',
    'https://audit.example/prefix/api/v1/internal/group-audit/',
    '',
    'https://audit.example/prefix/api/v1/internal/chat-deletion-audit',
  ],
  [
    'the explicit deletion override',
    'https://audit.example/api/v1/internal/group-audit',
    'https://deletion.example/custom',
    'https://deletion.example/custom',
  ],
  [
    'the model base when no audit URLs are configured',
    '',
    '',
    'https://models.example/prefix/api/v1/internal/chat-deletion-audit',
  ],
])('delivers single and bulk deletion events to %s', async (_, groupUrl, deletionUrl, endpoint) => {
  process.env.GOVERNANCE_AUDIT_URL = groupUrl;
  process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL = deletionUrl;
  process.env.GOVERNANCE_API_BASE_URL = 'https://models.example/prefix/v1/';
  const sink = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
    return new Response(null, { status: url === endpoint ? 204 : 404 });
  });

  await runAsSystem(async () => {
    await seedHistory('single', actor.id, 'single-message');
    await seedHistory('bulk', actor.id, 'bulk-message');
    await deleteGovernanceConversations({ user: actor }, methods, 'single');
    await deleteGovernanceConversations({ user: actor }, methods);
  });
  await flushGovernanceGroupAudit();

  expect(sink.mock.calls.map(([url]) => url)).toEqual([endpoint, endpoint]);
  expect(await deletionOutbox().countDocuments()).toBe(0);
});

it('requires a deletion override for a custom group route', async () => {
  process.env.GOVERNANCE_AUDIT_URL = 'https://audit.example/custom-group-audit';
  delete process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL;
  process.env.GOVERNANCE_API_BASE_URL = 'https://models.example/v1';

  await runAsSystem(async () => {
    await seedHistory('mine', actor.id, 'owned-message');
    await expect(deleteGovernanceConversations({ user: actor }, methods, 'mine')).rejects.toThrow(
      'Governance chat deletion audit is not configured',
    );
    expect(await models.Conversation.exists({ conversationId: 'mine' })).toBeTruthy();
  });
  expect(await deletionOutbox().countDocuments()).toBe(0);
});

it.each(['single', 'bulk'])('blocks late generation saves after %s deletion', async (scope) => {
  await runAsSystem(async () => {
    const deletedId = '33a1e6d7-823a-44e0-a800-deacc274226d';
    const newId = 'e9c9538e-1f22-401d-a2a1-45ab27b5d5b8';
    const ctx = { userId: actor.id };
    await seedHistory(deletedId, actor.id, 'prompt');
    await deleteGovernanceConversations(
      { user: actor },
      methods,
      scope === 'single' ? deletedId : undefined,
    );

    expect(
      await methods.saveMessage(ctx, {
        conversationId: deletedId,
        messageId: 'late-reply',
        parentMessageId: 'prompt',
      }),
    ).toBeNull();
    expect(await methods.saveConvo(ctx, { conversationId: deletedId, title: 'Late' })).toBeNull();
    expect(await models.Message.exists({ conversationId: deletedId })).toBeNull();
    expect(await models.Conversation.exists({ conversationId: deletedId })).toBeNull();

    expect(
      await methods.saveMessage(ctx, { conversationId: newId, messageId: 'first-message' }),
    ).toMatchObject({ conversationId: newId });
    expect(await methods.saveConvo(ctx, { conversationId: newId, title: 'New' })).toMatchObject({
      conversationId: newId,
    });
  });
});

it.each(['single', 'bulk'])(
  'serializes a first message with conversation creation and %s deletion',
  async (scope) => {
    await runAsSystem(async () => {
      const user = actor.id;
      const conversationId = randomUUID();
      const ctx = { userId: user };
      const transaction = mongoose.connection.transaction.bind(mongoose.connection);
      let interleaved = false;
      jest.spyOn(mongoose.connection, 'transaction').mockImplementationOnce((work, options) =>
        transaction(async (session) => {
          if (!interleaved) {
            interleaved = true;
            // Establish the message transaction's snapshot before creation and deletion commit.
            expect(
              await models.Conversation.exists({ user, conversationId }).session(session),
            ).toBeNull();
            expect(await methods.saveConvo(ctx, { conversationId, title: 'Chat' })).toMatchObject({
              conversationId,
            });
            const deletion = await deleteGovernanceConversations(
              { user: actor },
              methods,
              scope === 'single' ? conversationId : undefined,
            );
            expect(deletion.deletedCount).toBe(1);
          }
          return work(session);
        }, options),
      );

      const saved = await methods.saveMessage(ctx, {
        conversationId,
        messageId: randomUUID(),
        text: 'First message',
      });

      expect(saved).toBeNull();
      expect(await models.Conversation.exists({ user, conversationId })).toBeNull();
      expect(await models.Message.exists({ user, conversationId })).toBeNull();
      expect(await deletionOutbox().countDocuments()).toBe(1);
    });
  },
);

it.each(['single', 'bulk'])(
  'saves chats and completes %s audited deletion with secondaryPreferred',
  async (scope) => {
    await mongoose.disconnect();
    try {
      await mongoose.connect(replica.getUri(), { readPreference: 'secondaryPreferred' });
      await runAsSystem(async () => {
        const user = actor.id;
        const conversationId = randomUUID();
        const messageId = 'first-message';
        const ctx = { userId: user };
        expect(await methods.saveMessage(ctx, { conversationId, messageId })).toMatchObject({
          messageId,
        });
        expect(await methods.saveConvo(ctx, { conversationId, title: 'Chat' })).toMatchObject({
          conversationId,
        });
        const link = await models.SharedLink.create({ user, conversationId });
        const permission = await models.AclEntry.create({
          principalType: PrincipalType.PUBLIC,
          resourceType: ResourceType.SHARED_LINK,
          resourceId: link._id,
        });

        const result = await deleteGovernanceConversations(
          { user: actor },
          methods,
          scope === 'single' ? conversationId : undefined,
        );

        expect(result).toMatchObject({ deletedCount: 1, messages: { deletedCount: 1 } });
        expect(result.cleanupFailures).toBeUndefined();
        expect(await models.Conversation.exists({ user, conversationId })).toBeNull();
        expect(await models.Message.exists({ user, conversationId })).toBeNull();
        expect(await models.SharedLink.exists({ _id: link._id })).toBeNull();
        expect(await models.AclEntry.exists({ _id: permission._id })).toBeNull();
        expect(await deletionOutbox().countDocuments()).toBe(1);
        expect(mongoose.connection.getClient().readPreference.mode).toBe('secondaryPreferred');
      });
    } finally {
      await mongoose.disconnect();
      await mongoose.connect(replica.getUri());
    }
  },
);

it('audits one conversation and reports cleanup failure after commit', async () => {
  actor.role = 'USER';
  await runAsSystem(async () => {
    await seedHistory('mine', actor.id, 'owned-message');
    await seedHistory('theirs', 'other-user', 'other-message');
    expect(await deleteGovernanceConversations({ user: actor }, methods, 'theirs')).toMatchObject({
      deletedCount: 0,
    });
    const cleanup = jest.spyOn(methods, 'deleteToolCalls').mockRejectedValue(new Error('test'));
    const result = await deleteGovernanceConversations({ user: actor }, methods, 'mine');
    expect(result).toMatchObject({
      deletedCount: 1,
      messages: { deletedCount: 1 },
      cleanupFailures: ['tool_calls'],
    });
    expect(cleanup).toHaveBeenCalledWith(actor.id, 'mine');
    expect(await deleteGovernanceConversations({ user: actor }, methods, 'mine')).toMatchObject({
      deletedCount: 0,
    });
    expect(await models.Conversation.exists({ conversationId: 'mine' })).toBeNull();
    expect(await models.Message.exists({ messageId: 'owned-message' })).toBeNull();
    expect(await models.Conversation.exists({ conversationId: 'theirs' })).toBeTruthy();
    expect(await deletionOutbox().countDocuments()).toBe(1);
    expect(await deletionOutbox().findOne()).toMatchObject({
      payload: { resource: { scope: 'conversation', conversation_id: 'mine', deleted_count: 1 } },
    });
  });
});

it('retries owned single-conversation cleanup without auditing the no-op', async () => {
  await runAsSystem(async () => {
    const user = actor.id;
    const conversationId = 'mine';
    const toolCall = { conversationId, messageId: 'owned-message', toolId: 'tool' };
    await seedHistory(conversationId, user, toolCall.messageId);
    const [ownedCall, unrelatedCall] = await models.ToolCall.create([
      { ...toolCall, user },
      { ...toolCall, user: new mongoose.Types.ObjectId() },
    ]);
    const [ownedLink, unrelatedLink] = await models.SharedLink.create([
      { conversationId, user },
      { conversationId, user: unrelatedCall.user.toString() },
    ]);
    const [ownedAcl, unrelatedAcl] = await models.AclEntry.create(
      [ownedLink, unrelatedLink].map((link) => ({
        principalType: PrincipalType.PUBLIC,
        resourceType: ResourceType.SHARED_LINK,
        resourceId: link._id,
      })),
    );
    const pendingLink = await models.SharedLink.create({ conversationId: 'pending', user });

    jest.spyOn(methods, 'deleteToolCalls').mockRejectedValueOnce(new Error('test'));
    jest.spyOn(models.AclEntry, 'deleteMany').mockRejectedValueOnce(new Error('test'));
    expect(
      await deleteGovernanceConversations({ user: actor }, methods, conversationId),
    ).toMatchObject({ deletedCount: 1, cleanupFailures: ['tool_calls', 'shared_links'] });
    expect(await models.SharedLink.exists({ _id: ownedLink._id })).toBeTruthy();
    expect(await models.AclEntry.exists({ _id: ownedAcl._id })).toBeTruthy();
    expect(await models.ToolCall.exists({ _id: ownedCall._id })).toBeTruthy();

    const retry = await deleteGovernanceConversations({ user: actor }, methods, conversationId);
    expect(retry.deletedCount).toBe(0);
    expect(retry.cleanupFailures).toBeUndefined();
    expect(retry).not.toHaveProperty('alreadyDeleted');
    expect(await models.ToolCall.exists({ _id: ownedCall._id })).toBeNull();
    expect(await models.SharedLink.exists({ _id: ownedLink._id })).toBeNull();
    expect(await models.AclEntry.exists({ _id: ownedAcl._id })).toBeNull();
    expect(await models.ToolCall.exists({ _id: unrelatedCall._id })).toBeTruthy();
    expect(await models.SharedLink.exists({ _id: unrelatedLink._id })).toBeTruthy();
    expect(await models.AclEntry.exists({ _id: unrelatedAcl._id })).toBeTruthy();

    await deleteGovernanceConversations({ user: actor }, methods, 'pending');
    expect(await models.SharedLink.exists({ _id: pendingLink._id })).toBeTruthy();
    expect(await deletionOutbox().countDocuments()).toBe(1);
  });
});

it('retries bulk shared-link and permission cleanup without auditing the no-op', async () => {
  await runAsSystem(async () => {
    const user = actor.id;
    const conversationId = 'mine';
    await seedHistory(conversationId, user, 'owned-message');
    const links = await models.SharedLink.create([
      { conversationId, user },
      { conversationId: 'orphan', user },
      { conversationId, user: new mongoose.Types.ObjectId().toString() },
    ]);
    const linkIds = links.map((link) => link._id);
    const permissions = {
      resourceType: ResourceType.SHARED_LINK,
      resourceId: { $in: linkIds },
    };
    await models.AclEntry.create(
      linkIds.map((resourceId) => ({
        principalType: PrincipalType.PUBLIC,
        resourceType: ResourceType.SHARED_LINK,
        resourceId,
      })),
    );
    jest
      .spyOn(models.AclEntry, 'deleteMany')
      .mockRejectedValueOnce(new Error('ACL cleanup failed'));

    const result = await deleteGovernanceConversations({ user: actor }, methods);

    expect(result).toMatchObject({ deletedCount: 1, cleanupFailures: ['shared_links'] });
    expect(await models.Conversation.exists({ user, conversationId })).toBeNull();
    expect(await models.SharedLink.countDocuments({ _id: { $in: linkIds } })).toBe(3);
    expect(await models.AclEntry.countDocuments(permissions)).toBe(3);

    const retry = await deleteGovernanceConversations({ user: actor }, methods);

    expect(retry.deletedCount).toBe(0);
    expect(retry.cleanupFailures).toBeUndefined();
    expect(await models.SharedLink.find({ _id: { $in: linkIds } }).distinct('_id')).toEqual([
      links[2]._id,
    ]);
    expect(await models.AclEntry.find(permissions).distinct('resourceId')).toEqual([links[2]._id]);
    expect(await deletionOutbox().find().toArray()).toMatchObject([
      { payload: { resource: { conversation_ids: [conversationId], deleted_count: 1 } } },
    ]);
  });
});

it('reports bookmark write failure without changing the committed deletion outcome', async () => {
  await runAsSystem(async () => {
    await seedHistory('mine', actor.id, 'owned-message');
    await models.Conversation.updateOne({ conversationId: 'mine' }, { tags: ['bookmark'] });
    const bookmark = await models.ConversationTag.create({
      user: actor.id,
      tag: 'bookmark',
      count: 1,
    });
    jest.spyOn(models.ConversationTag, 'bulkWrite').mockRejectedValueOnce(new Error('test'));

    const result = await deleteGovernanceConversations({ user: actor }, methods, 'mine');

    expect(result).toMatchObject({ deletedCount: 1, cleanupFailures: ['conversation_metadata'] });
    expect(await models.Conversation.exists({ conversationId: 'mine' })).toBeNull();
    expect(await models.ConversationTag.findById(bookmark._id)).toMatchObject({ count: 1 });
    expect(await deletionOutbox().findOne()).toMatchObject({
      payload: { outcome: 'success', resource: { conversation_id: 'mine', deleted_count: 1 } },
    });
  });
});

it.each([false, true])(
  'clears owned orphan links and tool calls independently of the bulk audit (has conversation: %s)',
  async (hasConversation) => {
    await runAsSystem(async () => {
      const user = actor.id;
      const otherUser = new mongoose.Types.ObjectId();
      const toolCall = { conversationId: 'orphan', messageId: 'old-message', toolId: 'tool' };
      const [owned, unrelated] = await models.ToolCall.create([
        { ...toolCall, user },
        { ...toolCall, user: otherUser },
      ]);
      const [ownedLink, unrelatedLink] = await models.SharedLink.create([
        { conversationId: 'orphan', user },
        { conversationId: 'orphan', user: otherUser.toString() },
      ]);
      if (hasConversation) {
        await seedHistory('current', user, 'current-message');
      }

      const result = await deleteGovernanceConversations({ user: actor }, methods);

      expect(result.deletedCount).toBe(Number(hasConversation));
      expect(result.cleanupFailures).toBeUndefined();
      expect(await models.ToolCall.exists({ _id: owned._id })).toBeNull();
      expect(await models.ToolCall.exists({ _id: unrelated._id })).not.toBeNull();
      expect(await models.SharedLink.exists({ _id: ownedLink._id })).toBeNull();
      expect(await models.SharedLink.exists({ _id: unrelatedLink._id })).not.toBeNull();
      const events = await deletionOutbox().find().toArray();
      if (hasConversation) {
        expect(events).toMatchObject([
          { payload: { resource: { conversation_ids: ['current'], deleted_count: 1 } } },
        ]);
      } else {
        expect(events).toEqual([]);
      }
    });
  },
);

it('keeps shared links and tool calls for a chat saved outside the bulk deletion snapshot', async () => {
  await runAsSystem(async () => {
    const user = actor.id;
    await seedHistory('deleted', user, 'deleted-message');
    const [deletedTool, survivingTool, orphanTool] = await models.ToolCall.create(
      ['deleted', 'surviving', 'orphan'].map((conversationId) => ({
        user,
        conversationId,
        messageId: `${conversationId}-message`,
        toolId: 'tool',
      })),
    );
    const [deletedLink, survivingLink, orphanLink] = await models.SharedLink.create(
      ['deleted', 'surviving', 'orphan'].map((conversationId) => ({ user, conversationId })),
    );
    const deleteConvos = methods.deleteConvos;
    const result = await deleteGovernanceConversations(
      { user: actor },
      {
        ...methods,
        deleteConvos: (async (
          owner: string,
          filter: FilterQuery<IConversation>,
          session: ClientSession,
        ) => {
          const deletion = await deleteConvos(owner, filter, session);
          // The separate write lands after the transaction has selected and deleted its chats.
          await seedHistory('surviving', user, 'surviving-message');
          return deletion;
        }) as typeof deleteConvos,
      },
    );

    expect(result).toMatchObject({ deletedCount: 1 });
    expect(result.cleanupFailures).toBeUndefined();
    expect(await models.Conversation.exists({ user, conversationId: 'surviving' })).not.toBeNull();
    expect(await models.ToolCall.exists({ _id: survivingTool._id })).not.toBeNull();
    expect(await models.SharedLink.exists({ _id: survivingLink._id })).not.toBeNull();
    expect(
      await models.ToolCall.countDocuments({ _id: { $in: [deletedTool._id, orphanTool._id] } }),
    ).toBe(0);
    expect(
      await models.SharedLink.countDocuments({ _id: { $in: [deletedLink._id, orphanLink._id] } }),
    ).toBe(0);
    expect(await deletionOutbox().find().toArray()).toMatchObject([
      { payload: { resource: { conversation_ids: ['deleted'], deleted_count: 1 } } },
    ]);
  });
});

it.each([false, true])('cleans up search after commit (search task fails: %s)', async (fails) => {
  await runAsSystem(async () => {
    await seedHistory('conversation-chat', actor.id, 'conversation-message');
    const deleteIndexedMessages = jest.fn(async (ids: string[]) => {
      expect(await models.Message.countDocuments({ messageId: { $in: ids } })).toBe(0);
      expect(await deletionOutbox().countDocuments()).toBeGreaterThan(0);
    });
    const deleteIndexedConversations = jest.fn(async (ids: string[]) => {
      expect(await models.Conversation.countDocuments({ conversationId: { $in: ids } })).toBe(0);
      expect(await deletionOutbox().countDocuments()).toBe(1);
      if (fails) throw new Error('Meili cleanup task ended with failed');
    });
    Object.assign(models.Message, { deleteFromMeili: deleteIndexedMessages });
    Object.assign(models.Conversation, { deleteFromMeili: deleteIndexedConversations });
    try {
      const result = await deleteGovernanceConversations(
        { user: actor },
        methods,
        'conversation-chat',
      );

      expect(result).toMatchObject({ deletedCount: 1, messages: { deletedCount: 1 } });
      expect(result.cleanupFailures).toEqual(fails ? ['search_index'] : undefined);
      expect(
        await deletionOutbox().findOne({
          'payload.resource.conversation_id': 'conversation-chat',
        }),
      ).toMatchObject({ payload: { outcome: 'success' } });
      expect(deleteIndexedMessages.mock.calls).toEqual([[['conversation-message']]]);
      await Promise.all(deleteIndexedMessages.mock.results.map((result) => result.value));
      expect(deleteIndexedConversations).toHaveBeenCalledWith(['conversation-chat']);
    } finally {
      Reflect.deleteProperty(models.Message, 'deleteFromMeili');
      Reflect.deleteProperty(models.Conversation, 'deleteFromMeili');
    }
  });
});

it('retries a durable bulk deletion with exactly the IDs committed by MongoDB', async () => {
  const sink = jest
    .spyOn(global, 'fetch')
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await runAsSystem(async () => {
    await seedHistory('mine-a', actor.id, 'message-a');
    await seedHistory('mine-b', actor.id, 'message-b');
    await seedHistory('theirs', 'other-user', 'other-message');
    const results = await Promise.all([
      deleteGovernanceConversations({ user: actor }, methods),
      deleteGovernanceConversations({ user: actor }, methods),
    ]);
    expect(results.map(({ deletedCount }) => deletedCount).sort()).toEqual([0, 2]);
    expect(await models.Conversation.countDocuments()).toBe(1);
    expect(await models.Message.countDocuments()).toBe(1);
  });
  expect(await outbox().countDocuments()).toBe(0);
  await flushGovernanceGroupAudit();
  expect(await deletionOutbox().findOne()).toMatchObject({
    retryCount: 1,
    lastError: { kind: 'network' },
  });
  await deletionOutbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
  await mongoose.disconnect();
  await mongoose.connect(replica.getUri());
  await flushGovernanceGroupAudit();
  expect(await deletionOutbox().countDocuments()).toBe(0);
  const [first, retry] = sink.mock.calls;
  expect(first[0]).toBe(process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL);
  expect(retry[1]?.body).toEqual(first[1]?.body);
  expect(JSON.parse(first[1]?.body as string)).toMatchObject({
    resource: {
      scope: 'all_conversations',
      conversation_ids: expect.arrayContaining(['mine-a', 'mine-b']),
      deleted_count: 2,
    },
  });
});

it.each([302, 200, 404])('retries a deletion after HTTP %i until a direct 204', async (status) => {
  const receiver = express();
  receiver.use(express.json());
  let acknowledged = false;
  let maintenanceVisits = 0;
  const received: object[] = [];
  receiver.get('/maintenance', (_req, res) => {
    maintenanceVisits++;
    res.type('html').send('<p>Maintenance</p>');
  });
  receiver.post('/chat-deletion-audit', (req, res) => {
    received.push(req.body);
    if (acknowledged) {
      res.status(204).end();
    } else if (status === 302) {
      res.redirect('/maintenance');
    } else if (status === 404) {
      res.status(404).end();
    } else {
      res.type('html').send('<p>Maintenance</p>');
    }
  });
  const server = receiver.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test receiver port');
    process.env.GOVERNANCE_CHAT_DELETION_AUDIT_URL = `http://127.0.0.1:${address.port}/chat-deletion-audit`;
    await runAsSystem(async () => {
      await seedHistory('mine', actor.id, 'owned-message');
      await deleteGovernanceConversations({ user: actor }, methods, 'mine');
    });

    const original = await deletionOutbox().findOne();
    expect(original).not.toBeNull();
    await flushGovernanceGroupAudit();
    expect(maintenanceVisits).toBe(0);
    expect(await deletionOutbox().findOne()).toMatchObject({
      _id: original?._id,
      payload: original?.payload,
      status: 'pending',
      retryCount: 1,
      lastError: { kind: 'http', status },
      nextAttemptAt: expect.any(Date),
    });

    acknowledged = true;
    await deletionOutbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await flushGovernanceGroupAudit();
    expect(await deletionOutbox().countDocuments()).toBe(0);
    expect(received).toEqual([original?.payload, original?.payload]);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});

it('rolls back conversation and message deletion when the outbox rejects the event', async () => {
  await mongoose.connection.db!.command({
    collMod: 'governance_chat_deletion_audit_outbox',
    validator: { $expr: { $literal: false } },
  });
  try {
    await runAsSystem(async () => {
      await seedHistory('mine', actor.id, 'owned-message');
      await expect(
        deleteGovernanceConversations({ user: actor }, methods, 'mine'),
      ).rejects.toThrow();
      expect(await models.Conversation.exists({ conversationId: 'mine' })).toBeTruthy();
      expect(await models.Message.exists({ messageId: 'owned-message' })).toBeTruthy();
    });
    expect(await deletionOutbox().countDocuments()).toBe(0);
  } finally {
    await mongoose.connection.db!.command({
      collMod: 'governance_chat_deletion_audit_outbox',
      validator: {},
    });
  }
});

it.each([
  'mcp.created',
  'mcp.updated',
  'mcp.deleted',
  'mcp.inspected',
  'mcp.oauth.authorized',
  'mcp.oauth.revoked',
] as const)('delivers metadata-only %s events to the MCP audit endpoint', async (action) => {
  process.env.GOVERNANCE_MCP_AUDIT_URL = 'https://gateway.example/internal/mcp-audit';
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  const connectionId = new mongoose.Types.ObjectId().toString();
  await queueGovernanceMCPAudit({ user: actor } as ServerRequest, action, connectionId);
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledWith(
    process.env.GOVERNANCE_MCP_AUDIT_URL,
    expect.objectContaining({ method: 'POST' }),
  );
  const payload = JSON.parse(sink.mock.calls[0][1]?.body as string);
  expect(payload).toEqual({
    mutation_id: expect.any(String),
    occurred_at: expect.any(String),
    action,
    outcome: 'success',
    actor: { issuer: actor.openidIssuer, user_id: actor.openidId },
    resource: { type: 'mcp_connection', id: connectionId },
  });
  expect(await outbox().countDocuments()).toBe(0);
});

it('retains failed MCP outcomes through delivery outages with their original ID', async () => {
  process.env.GOVERNANCE_API_BASE_URL = 'https://gateway.example/v1';
  delete process.env.GOVERNANCE_MCP_AUDIT_URL;
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  await queueGovernanceMCPAudit(
    { user: actor } as ServerRequest,
    'mcp.inspected',
    new mongoose.Types.ObjectId().toString(),
    'failure',
  );
  await flushGovernanceGroupAudit();
  expect(sink).toHaveBeenCalledWith(
    'https://gateway.example/api/v1/internal/mcp-audit',
    expect.any(Object),
  );
  const original = await outbox().findOne();
  expect(original?.payload.outcome).toBe('failure');
  await outbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
  sink.mockResolvedValue(new Response(null, { status: 204 }));
  await flushGovernanceGroupAudit();
  expect(JSON.parse(sink.mock.calls[0][1]?.body as string)).toEqual(
    JSON.parse(sink.mock.calls[1][1]?.body as string),
  );
  expect(await outbox().countDocuments()).toBe(0);
});

it('requires MCP audit configuration, OIDC identity and a database connection ID', async () => {
  const req = { user: actor } as ServerRequest;
  delete process.env.GOVERNANCE_MCP_AUDIT_URL;
  expect(isGovernanceMCPAuditConfigured(req)).toBe(false);
  await expect(queueGovernanceMCPAudit(req, 'mcp.created', 'a'.repeat(24))).rejects.toThrow(
    'not configured',
  );
  process.env.GOVERNANCE_MCP_AUDIT_URL = 'https://gateway.example/internal/mcp-audit';
  expect(isGovernanceMCPAuditConfigured(req)).toBe(true);
  expect(
    isGovernanceMCPAuditConfigured({ user: { ...actor, openidId: '' } } as ServerRequest),
  ).toBe(false);
  await expect(
    queueGovernanceMCPAudit(req, 'mcp.created', 'https://secret.example'),
  ).rejects.toThrow('Invalid MCP connection identifier');
  expect(await outbox().countDocuments()).toBe(0);
});
