import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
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
  affectedSubjectRef,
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
    PILOT_TENANT_ID: '00000000-0000-0000-0000-000000000001',
    USAGE_PSEUDONYMIZATION_SECRET: 'audit-test-secret',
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
        expect(event.resource.affected_subject_ref).toBe(affectedSubjectRef(user._id.toString()));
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

it('preserves historical names and safe update details, suppressing no-op updates', async () => {
  const created = await request(app).post('/groups').send({ name: 'Engineering' });
  const id = created.body.group._id;
  await request(app)
    .patch(`/groups/${id}`)
    .send({ name: 'Platform', email: 'group@private.example' });
  await request(app).patch(`/groups/${id}`).send({ name: 'Platform' });
  await request(app).delete(`/groups/${id}`);
  const records = await outbox().find().sort({ createdAt: 1 }).toArray();
  expect(records.map((record) => record.payload.action)).toEqual([
    'group.created',
    'group.updated',
    'group.deleted',
  ]);
  expect(records[0].payload.resource.name).toBe('Engineering');
  expect(records[1].payload).toMatchObject({
    before: { name: 'Engineering', has_email: false },
    after: { name: 'Platform', has_email: true },
    changed_fields: ['name', 'email'],
  });
  expect(records[2].payload.resource.name).toBe('Platform');
  expect(JSON.stringify(records)).not.toContain('group@private.example');
});

it('uses the native request actor pseudonym for external members through every mutation', async () => {
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'member@private.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'external-member',
    }),
  );
  const created = await request(app)
    .post('/groups')
    .send({
      name: 'History',
      memberIds: [user._id.toString(), 'external-member'],
    });
  const id = created.body.group._id;
  expect(created.status).toBe(201);
  await request(app).post(`/groups/${id}/members`).send({ userId: user._id.toString() });
  await request(app).delete(`/groups/${id}/members/${user._id}`);
  await request(app).delete(`/groups/${id}/members/${user._id}`);
  await request(app).post(`/groups/${id}/members`).send({ userId: user._id.toString() });
  await request(app).delete(`/groups/${id}`);
  const records = await outbox().find().sort({ createdAt: 1 }).toArray();
  const memberships = records
    .map((record) => record.payload)
    .filter((event) => event.action.startsWith('membership.'));
  expect(memberships.map((event) => [event.action, event.cause])).toEqual([
    ['membership.added', undefined],
    ['membership.removed', 'member_removed'],
    ['membership.added', undefined],
    ['membership.removed', 'group_deleted'],
  ]);
  for (const event of memberships) {
    expect(event.resource.affected_subject_ref).toBe(affectedSubjectRef(user._id.toString()));
    expect(event.resource.affected_subject_ref_kind).toBe('user');
    expect(event.resource).not.toHaveProperty('affected_user_id');
  }
  expect(records.filter((record) => record.payload.action === 'group.deleted')).toHaveLength(1);
  expect(JSON.stringify(records)).not.toContain('external-member');
  expect(JSON.stringify(records)).not.toContain(user._id.toString());
});

it.each(['member_removed', 'group_deleted'] as const)(
  'marks pre-provisioning references and preserves them through retries before %s',
  async (cause) => {
    const externalId = 'not-provisioned-yet';
    const created = await request(app)
      .post('/groups')
      .send({ name: 'Future account', memberIds: [externalId] });
    expect(created.status).toBe(201);
    const id = created.body.group._id;
    expect(created.body.group.memberIds).toEqual([externalId]);
    const addition = await outbox().findOne({ 'payload.action': 'membership.added' });
    expect(addition?.payload.resource).toMatchObject({
      affected_subject_ref: affectedSubjectRef(externalId),
      affected_subject_ref_kind: 'unresolved_member',
    });

    const user = await runAsSystem(() =>
      models.User.create({
        email: 'provisioned@test.example',
        provider: 'openid',
        role: 'USER',
        idOnTheSource: externalId,
      }),
    );
    const groups = await runAsSystem(() => methods.findGroupsByMemberId(user._id));
    expect(groups.map((group) => group._id.toString())).toContain(id);
    expect(
      (await request(app).patch(`/groups/${id}`).send({ description: 'After login' })).status,
    ).toBe(200);
    expect(await outbox().countDocuments({ 'payload.action': 'membership.added' })).toBe(1);
    expect(await outbox().countDocuments({ 'payload.action': 'membership.removed' })).toBe(0);
    const removed = await request(app).delete(
      cause === 'group_deleted' ? `/groups/${id}` : `/groups/${id}/members/${user._id}`,
    );
    expect(removed.status).toBe(200);
    expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(0);
    const removal = await outbox().findOne({ 'payload.action': 'membership.removed' });
    expect(removal?.payload).toMatchObject({
      cause,
      resource: {
        affected_subject_ref: affectedSubjectRef(user._id.toString()),
        affected_subject_ref_kind: 'user',
      },
    });
    expect(removal?.payload.resource.affected_subject_ref).not.toBe(
      addition?.payload.resource.affected_subject_ref,
    );
    expect((await outbox().findOne({ _id: addition!._id }))?.payload).toEqual(addition?.payload);
    const records = await outbox().find().toArray();
    expect(JSON.stringify(records)).not.toContain(externalId);
    expect(JSON.stringify(records)).not.toContain(user._id.toString());
    const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
    await flushGovernanceGroupAudit();
    expect(await outbox().countDocuments()).toBe(records.length);
    await outbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    sink.mockResolvedValue(new Response(null, { status: 204 }));
    await flushGovernanceGroupAudit();
    expect(await outbox().countDocuments()).toBe(0);
    const delivered = sink.mock.calls.map((call) => JSON.parse(call[1]?.body as string));
    for (const record of records) {
      expect(delivered.filter((event) => event.mutation_id === record._id)).toEqual([
        record.payload,
        record.payload,
      ]);
    }
  },
);

it('records one removal per former member on group deletion, including unresolved external IDs', async () => {
  const created = await request(app)
    .post('/groups')
    .send({
      name: 'External',
      memberIds: ['external-one', 'external-two', 'external-one'],
    });
  expect(created.status).toBe(201);
  await outbox().deleteMany({});
  await request(app).delete(`/groups/${created.body.group._id}`);
  const records = await outbox().find().toArray();
  expect(records).toHaveLength(3);
  expect(records.filter((record) => record.payload.action === 'membership.removed')).toHaveLength(
    2,
  );
  for (const record of records.filter((record) => record.payload.action === 'membership.removed')) {
    expect(record.payload.cause).toBe('group_deleted');
    expect(record.payload.resource.affected_subject_ref).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(record.payload.resource.affected_subject_ref_kind).toBe('unresolved_member');
  }
});

it('scopes pseudonyms to the tenant and matches the Gateway HMAC contract', () => {
  expect(affectedSubjectRef('member')).toBe(
    'sha256:72959ee6469da7bba8061983cef89d0aa6c049f5de5b2cefb143290cfa78fd80',
  );
  const first = affectedSubjectRef('member');
  process.env.PILOT_TENANT_ID = '00000000-0000-0000-0000-000000000002';
  expect(affectedSubjectRef('member')).not.toBe(first);
});

it('rolls back a populated deletion when its removal deliveries cannot be persisted', async () => {
  const created = await request(app)
    .post('/groups')
    .send({ name: 'Keep me', memberIds: ['external'] });
  const id = created.body.group._id;
  await outbox().deleteMany({});
  await mongoose.connection.db!.command({
    collMod: 'governance_group_audit_outbox',
    validator: { $expr: { $literal: false } },
  });
  try {
    expect((await request(app).delete(`/groups/${id}`)).status).toBe(500);
    const retained = await runAsSystem(() => methods.findGroupById(id));
    expect(retained?.memberIds).toEqual(['external']);
    expect(await outbox().countDocuments()).toBe(0);
  } finally {
    await mongoose.connection.db!.command({
      collMod: 'governance_group_audit_outbox',
      validator: {},
    });
  }
});

it('audits effective source-alias removal even when a native alias remains', async () => {
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'alias@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'alias-external',
    }),
  );
  const group = await runAsSystem(() =>
    methods.createGroup({
      name: 'Aliases',
      source: 'local',
      memberIds: [user._id.toString(), 'alias-external'],
    }),
  );
  expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(1);
  expect((await request(app).delete(`/groups/${group._id}/members/alias-external`)).status).toBe(
    200,
  );
  expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(0);
  const removal = await outbox().findOne();
  expect(removal?.payload).toMatchObject({ action: 'membership.removed', cause: 'member_removed' });
  expect(await outbox().countDocuments()).toBe(1);
  await request(app).delete(`/groups/${group._id}`);
  const records = await outbox().find().toArray();
  const removals = records.filter((record) => record.payload.action === 'membership.removed');
  expect(removals).toHaveLength(1);
  expect(removals[0].payload.resource.affected_subject_ref).toBe(
    affectedSubjectRef(user._id.toString()),
  );
});

it('audits adding the effective source alias when only a native alias was stored', async () => {
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'source-alias@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'effective-source',
    }),
  );
  const group = await runAsSystem(() =>
    methods.createGroup({
      name: 'Native alias',
      source: 'local',
      memberIds: [user._id.toString()],
    }),
  );
  expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(0);
  expect(
    (await request(app).post(`/groups/${group._id}/members`).send({ userId: user._id.toString() }))
      .status,
  ).toBe(200);
  expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(1);
  expect(
    (await request(app).post(`/groups/${group._id}/members`).send({ userId: user._id.toString() }))
      .status,
  ).toBe(200);
  const records = await outbox().find().toArray();
  expect(records).toHaveLength(1);
  expect(records[0].payload).toMatchObject({
    action: 'membership.added',
    resource: {
      affected_subject_ref: affectedSubjectRef(user._id.toString()),
    },
  });
});

it('emits one removal for a deleted effective member with multiple stored aliases', async () => {
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'deleted-alias@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'deleted-source',
    }),
  );
  const group = await runAsSystem(() =>
    methods.createGroup({
      name: 'Deleted aliases',
      source: 'local',
      memberIds: [user._id.toString(), 'deleted-source'],
    }),
  );
  expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(1);
  expect((await request(app).delete(`/groups/${group._id}`)).status).toBe(200);
  const records = await outbox().find().toArray();
  expect(records).toHaveLength(2);
  const removal = records.find((record) => record.payload.action === 'membership.removed');
  expect(removal?.payload).toMatchObject({
    cause: 'group_deleted',
    resource: {
      affected_subject_ref: affectedSubjectRef(user._id.toString()),
    },
  });
});

it.each(['PILOT_TENANT_ID', 'USAGE_PSEUDONYMIZATION_SECRET'])(
  'rejects pilot group writes when %s is missing',
  async (setting) => {
    delete process.env[setting];
    expect((await request(app).post('/groups').send({ name: 'Must not persist' })).status).toBe(
      503,
    );
    expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
    expect(await outbox().countDocuments()).toBe(0);
  },
);

it('canonicalizes uppercase tenant UUIDs like the Gateway', () => {
  process.env.PILOT_TENANT_ID = 'ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF';
  expect(affectedSubjectRef('member')).toBe(
    'sha256:5a50950938c9fb4dcb20daf972388944bb49cffd082ce37a6977d5ed4e88dd58',
  );
});

it('rejects group names with a NUL character before writing a group or audit delivery', async () => {
  const name = 'North\u0000Team';
  const created = await request(app).post('/groups').send({ name });
  expect(created.status).toBe(400);
  expect(created.body.error).toBe('name must not contain NUL characters');
  expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);

  const valid = await request(app).post('/groups').send({ name: 'North Team' });
  const id = valid.body.group._id;
  await outbox().deleteMany({});
  const renamed = await request(app).patch(`/groups/${id}`).send({ name });
  expect(renamed.status).toBe(400);
  expect(renamed.body.error).toBe('name must not contain NUL characters');
  expect((await runAsSystem(() => methods.findGroupById(id)))?.name).toBe('North Team');
  expect(await outbox().countDocuments()).toBe(0);
});

describe('member-ID rules remain specific to the deployment mode', () => {
  const cases = [
    { label: 'an empty string', id: '', status: 201, stored: '' },
    { label: 'a whitespace-only string', id: ' \t\n', status: 201, stored: ' \t\n' },
    {
      label: 'a long external identifier',
      id: 'x'.repeat(257),
      status: 201,
      stored: 'x'.repeat(257),
    },
    { label: 'a number', id: 42, status: 201, stored: '42' },
    { label: 'a boolean', id: false, status: 201, stored: 'false' },
    { label: 'null', id: null, status: 201, stored: null },
    { label: 'an object', id: { member: 'external' }, status: 400, stored: null },
    { label: 'an array', id: ['external'], status: 400, stored: null },
  ];
  it.each(cases)(
    'preserves non-pilot creation/casting of $label',
    async ({ id, status, stored }) => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'false';
      const response = await request(app)
        .post('/groups')
        .send({
          name: 'Existing non-pilot rules',
          memberIds: [actor._id.toString(), id],
        });
      expect(response.status).toBe(status);
      if (status === 201) {
        const group = await runAsSystem(() => methods.findGroupById(response.body.group._id));
        expect(group?.memberIds).toEqual([actor._id.toString(), stored]);
      } else {
        expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
      }
      expect(await outbox().countDocuments()).toBe(0);
    },
  );
  it.each(cases)('preserves pilot rejection of $label before any write', async ({ id }) => {
    const response = await request(app)
      .post('/groups')
      .send({
        name: 'Existing pilot rules',
        memberIds: [actor._id.toString(), id],
      });
    expect(response.status).toBe(500);
    expect(response.body.error).toBe('Failed to create group');
    expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
    expect(await outbox().countDocuments()).toBe(0);
  });
  it.each(['true', 'false'])(
    'preserves invalid-ID removal rules with pilot mode %s',
    async (enabled) => {
      process.env.GOVERNANCE_PILOT_ENABLED = enabled;
      for (const memberId of ['x'.repeat(257), ' \t\n']) {
        const group = await runAsSystem(() =>
          methods.createGroup({
            name: 'Legacy member',
            source: 'local',
            memberIds: [memberId],
          }),
        );
        const response = await request(app).delete(
          `/groups/${group._id}/members/${encodeURIComponent(memberId)}`,
        );
        expect(response.status).toBe(enabled === 'true' ? 500 : 200);
        const current = await runAsSystem(() => methods.findGroupById(group._id));
        expect(current?.memberIds).toEqual(enabled === 'true' ? [memberId] : []);
        expect(await outbox().countDocuments()).toBe(0);
      }
    },
  );
});

it('accepts external member identifiers at the 1- and 256-character boundaries', async () => {
  const memberIds = ['a', 'x'.repeat(256)];
  const response = await request(app).post('/groups').send({ name: 'Valid boundaries', memberIds });
  expect(response.status).toBe(201);
  const group = await runAsSystem(() => methods.findGroupById(response.body.group._id));
  expect(group?.memberIds).toEqual(memberIds);
  const records = await outbox().find().toArray();
  expect(records.filter((record) => record.payload.action === 'membership.added')).toHaveLength(2);
});

it.each([
  {
    scope: 'issuers',
    issuers: ['https://issuer-one.example', 'https://issuer-two.example'],
    tenants: ['tenant-a', 'tenant-a'],
  },
  {
    scope: 'tenants',
    issuers: ['https://issuer.example', 'https://issuer.example'],
    tenants: ['tenant-a', 'tenant-b'],
  },
])(
  'audits every effective member sharing a source alias across $scope',
  async ({ issuers, tenants }) => {
    const sharedAlias = 'review-shared-source';
    const users = await runAsSystem(() =>
      models.User.create(
        issuers.map((issuer, index) => ({
          email: `shared-${index}@test.example`,
          provider: 'openid',
          role: 'USER',
          openidId: 'shared-subject',
          openidIssuer: issuer,
          tenantId: tenants[index],
          idOnTheSource: sharedAlias,
        })),
      ),
    );
    const references = users.map((user) => affectedSubjectRef(user._id.toString())).sort();
    expect(new Set(references).size).toBe(2);
    const created = await request(app)
      .post('/groups')
      .send({ name: 'Shared members', memberIds: [sharedAlias] });
    expect(created.status).toBe(201);
    const id = created.body.group._id;
    expect(created.body.group.memberIds).toEqual([sharedAlias]);
    for (const user of users) {
      const groups = await runAsSystem(() => methods.findGroupsByMemberId(user._id));
      expect(groups.map((group) => group._id.toString())).toContain(id);
    }
    let records = await outbox().find().toArray();
    expect(records).toHaveLength(3);
    expect(
      records
        .filter((record) => record.payload.action === 'membership.added')
        .map((record) => record.payload.resource.affected_subject_ref)
        .sort(),
    ).toEqual(references);

    expect(
      (await request(app).post(`/groups/${id}/members`).send({ userId: users[0]._id.toString() }))
        .status,
    ).toBe(200);
    expect(await outbox().countDocuments()).toBe(3);
    expect((await request(app).delete(`/groups/${id}/members/${sharedAlias}`)).status).toBe(200);
    for (const user of users) {
      expect(await runAsSystem(() => methods.findGroupsByMemberId(user._id))).toHaveLength(0);
    }
    records = await outbox().find().toArray();
    expect(records).toHaveLength(5);
    const individualRemovals = records.filter(
      (record) => record.payload.action === 'membership.removed',
    );
    expect(individualRemovals.map((record) => record.payload.cause)).toEqual([
      'member_removed',
      'member_removed',
    ]);
    expect(
      individualRemovals.map((record) => record.payload.resource.affected_subject_ref).sort(),
    ).toEqual(references);
    expect((await request(app).delete(`/groups/${id}/members/${sharedAlias}`)).status).toBe(200);
    expect(await outbox().countDocuments()).toBe(5);

    expect(
      (await request(app).post(`/groups/${id}/members`).send({ userId: users[0]._id.toString() }))
        .status,
    ).toBe(200);
    expect(await outbox().countDocuments()).toBe(7);
    expect(
      (await request(app).post(`/groups/${id}/members`).send({ userId: users[1]._id.toString() }))
        .status,
    ).toBe(200);
    expect(await outbox().countDocuments()).toBe(7);
    for (const user of users) {
      const groups = await runAsSystem(() => methods.findGroupsByMemberId(user._id));
      expect(groups.map((group) => group._id.toString())).toContain(id);
    }
    expect((await request(app).delete(`/groups/${id}`)).status).toBe(200);
    records = await outbox().find().toArray();
    expect(records).toHaveLength(10);
    expect(records.filter((record) => record.payload.action === 'group.deleted')).toHaveLength(1);
    const deletionRemovals = records.filter((record) => record.payload.cause === 'group_deleted');
    expect(
      deletionRemovals.map((record) => record.payload.resource.affected_subject_ref).sort(),
    ).toEqual(references);
    for (const user of users) expect(JSON.stringify(records)).not.toContain(user._id.toString());
    expect(JSON.stringify(records)).not.toContain(sharedAlias);
  },
);

it('drains legacy deliveries before cutover without rewriting their audit payloads', async () => {
  const createdAt = new Date('2026-10-22T09:00:00Z');
  const actions = [
    'group.created',
    'group.updated',
    'group.deleted',
    'membership.added',
    'membership.removed',
  ];
  const records = actions.map((action, index) => {
    const id = randomUUID();
    return {
      _id: id,
      createdAt,
      status: index === 0 ? 'quarantined' : 'pending',
      retryCount: 0,
      nextAttemptAt: createdAt,
      payload: {
        mutation_id: id,
        action,
        outcome: 'success',
        actor: { issuer: 'https://identity.example', user_id: 'stable-subject' },
        resource: {
          type: 'group',
          id: 'a'.repeat(24),
          ...(action.startsWith('membership.') ? { affected_user_id: 'legacy-member' } : {}),
        },
      },
    };
  });
  await mongoose.connection
    .db!.collection<(typeof records)[number]>('governance_group_audit_outbox')
    .insertMany(records);
  const groupBacklog = { 'payload.resource.type': 'group' };
  expect(await outbox().countDocuments(groupBacklog)).toBe(5);
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments(groupBacklog)).toBe(1);
  expect(await replayGovernanceGroupAudit([records[0]._id])).toBe(1);
  await flushGovernanceGroupAudit();
  expect(await outbox().countDocuments(groupBacklog)).toBe(0);
  const delivered = sink.mock.calls.map((call) => JSON.parse(call[1]?.body as string));
  for (const record of records) {
    expect(delivered.find((event) => event.mutation_id === record._id)).toEqual({
      ...record.payload,
      occurred_at: createdAt.toISOString(),
    });
  }
});

it('captures actual producer deliveries for the Gateway ingestion and CSV contract', async () => {
  const first = await runAsSystem(() =>
    models.User.create({
      email: 'contract-first@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'contract-source',
    }),
  );
  const second = await runAsSystem(() =>
    models.User.create({
      email: 'contract-second@test.example',
      provider: 'openid',
      role: 'USER',
    }),
  );
  const created = await request(app)
    .post('/groups')
    .send({
      name: 'Producer contract',
      memberIds: ['contract-source', 'not-provisioned'],
    });
  expect(created.status).toBe(201);
  const id = created.body.group._id;
  expect(
    (await request(app).post(`/groups/${id}/members`).send({ userId: second._id.toString() }))
      .status,
  ).toBe(200);
  expect(
    (await request(app).patch(`/groups/${id}`).send({ name: 'Renamed contract' })).status,
  ).toBe(200);
  expect((await request(app).delete(`/groups/${id}/members/${first._id}`)).status).toBe(200);
  expect((await request(app).delete(`/groups/${id}`)).status).toBe(200);
  const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
  await flushGovernanceGroupAudit();
  const deliveries = sink.mock.calls.map((call) => JSON.parse(call[1]?.body as string));
  expect(deliveries).toHaveLength(9);
  const memberships = deliveries.filter((event) => event.action.startsWith('membership.'));
  expect(memberships).toHaveLength(6);
  expect(
    memberships.filter((event) => event.resource.affected_subject_ref_kind === 'user'),
  ).toHaveLength(4);
  expect(
    memberships.filter((event) => event.resource.affected_subject_ref_kind === 'unresolved_member'),
  ).toHaveLength(2);
  expect(memberships.filter((event) => event.cause === 'member_removed')).toHaveLength(1);
  expect(memberships.filter((event) => event.cause === 'group_deleted')).toHaveLength(2);
  expect(JSON.stringify(deliveries)).not.toContain('not-provisioned');
  expect(JSON.stringify(deliveries)).not.toContain(first._id.toString());
  expect(JSON.stringify(deliveries)).not.toContain(second._id.toString());
  const fixturePath = process.env.GOVERNANCE_GROUP_AUDIT_FIXTURE_PATH;
  if (fixturePath) {
    const producerRef = process.env.GOVERNANCE_GROUP_AUDIT_PRODUCER_REF;
    if (!producerRef) throw new Error('A producer commit is required for contract fixture capture');
    await writeFile(
      fixturePath,
      JSON.stringify({ producer_ref: producerRef, deliveries }, null, 2) + '\n',
    );
  }
});

it.each([false, true])(
  'preserves existing long group names in deliveries (rename: %s)',
  async (rename) => {
    const name = 'Directory team ' + 'x'.repeat(501);
    const user = await runAsSystem(() =>
      models.User.create({
        email: 'long-name@test.example',
        provider: 'openid',
        role: 'USER',
      }),
    );
    const group = await runAsSystem(() => methods.createGroup({ name, source: 'local' }));
    expect(
      (
        await request(app)
          .post(`/groups/${group._id}/members`)
          .send({ userId: user._id.toString() })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .patch(`/groups/${group._id}`)
          .send(rename ? { name: 'Short name' } : { description: 'Set' })
      ).status,
    ).toBe(200);
    expect((await request(app).delete(`/groups/${group._id}/members/${user._id}`)).status).toBe(
      200,
    );
    expect(
      (
        await request(app)
          .post(`/groups/${group._id}/members`)
          .send({ userId: user._id.toString() })
      ).status,
    ).toBe(200);
    expect((await request(app).delete(`/groups/${group._id}`)).status).toBe(200);
    const sink = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    await flushGovernanceGroupAudit();
    const deliveries = sink.mock.calls.map((call) => JSON.parse(call[1]?.body as string));
    const update = deliveries.find((event) => event.action === 'group.updated');
    expect(update.before.name).toBe(name);
    expect(update.after.name).toBe(rename ? 'Short name' : name);
    const deletion = deliveries.find((event) => event.action === 'group.deleted');
    expect(deletion.resource.name).toBe(rename ? 'Short name' : name);
    expect(deliveries.filter((event) => event.action === 'membership.removed')).toHaveLength(2);
    for (const event of deliveries.filter((event) => event.cause === 'group_deleted')) {
      expect(event.resource.name).toBe(deletion.resource.name);
    }
  },
);

it.each([
  'ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF',
  'ABCDEFAB1234456789ABABCDEFABCDEF',
  '{ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF}',
  'urn:uuid:ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF',
])(
  'uses the canonical Gateway reference for every membership path with tenant %s',
  async (tenant) => {
    process.env.PILOT_TENANT_ID = tenant;
    const user = await runAsSystem(() =>
      models.User.create({
        _id: new mongoose.Types.ObjectId('665f1c2e9b1e8a0012345678'),
        email: 'uuid-member@test.example',
        provider: 'openid',
        role: 'USER',
        idOnTheSource: 'uuid-source',
      }),
    );
    const created = await request(app)
      .post('/groups')
      .send({ name: 'Canonical tenant', memberIds: ['uuid-source'] });
    expect(created.status).toBe(201);
    const id = created.body.group._id;
    expect((await request(app).delete(`/groups/${id}/members/${user._id}`)).status).toBe(200);
    expect(
      (await request(app).post(`/groups/${id}/members`).send({ userId: user._id.toString() }))
        .status,
    ).toBe(200);
    expect((await request(app).delete(`/groups/${id}`)).status).toBe(200);
    const records = await outbox().find().toArray();
    const memberships = records.filter((record) => record.payload.action.startsWith('membership.'));
    expect(memberships).toHaveLength(4);
    for (const record of memberships) {
      expect(record.payload.resource.affected_subject_ref).toBe(
        'sha256:1a68672a35f70a17cf00e015c6217b14cf5105075809159e30c1d6fe0b7adcd7',
      );
      expect(record.payload.resource.affected_subject_ref_kind).toBe('user');
    }
  },
);

it.each(['not-a-uuid', '{abcdefab-1234-4567-89ab-abcdefabcdef'])(
  'rejects invalid tenant configuration %s before group writes',
  async (tenant) => {
    process.env.PILOT_TENANT_ID = tenant;
    expect((await request(app).post('/groups').send({ name: 'Must not persist' })).status).toBe(
      503,
    );
    expect(await runAsSystem(() => models.Group.countDocuments())).toBe(0);
    expect(await outbox().countDocuments()).toBe(0);
  },
);

it.each(['delete', 'individual', 'provision-after-create'] as const)(
  'keeps case-distinct external member histories independent (%s)',
  async (scenario) => {
    const lower = 'abcdef1234567890abcdef12';
    const upper = lower.toUpperCase();
    const createUser = () =>
      runAsSystem(() =>
        models.User.create({
          email: 'case-source@test.example',
          provider: 'openid',
          role: 'USER',
          idOnTheSource: lower,
        }),
      );
    const initialUser = scenario === 'provision-after-create' ? undefined : await createUser();
    const created = await request(app)
      .post('/groups')
      .send({
        name: 'Case-sensitive members',
        memberIds: scenario === 'provision-after-create' ? [upper] : [upper, lower],
      });
    expect(created.status).toBe(201);
    const id = created.body.group._id;
    const user = initialUser ?? (await createUser());
    if (!initialUser) {
      expect(
        (await request(app).post(`/groups/${id}/members`).send({ userId: user._id.toString() }))
          .status,
      ).toBe(200);
    }
    expect(
      (await runAsSystem(() => methods.findGroupsByMemberId(user._id))).map((group) =>
        group._id.toString(),
      ),
    ).toContain(id);
    if (scenario === 'individual') {
      expect((await request(app).delete(`/groups/${id}/members/${upper}`)).status).toBe(200);
      const remaining = await runAsSystem(() => methods.findGroupById(id));
      expect(remaining?.memberIds).toEqual([lower]);
      expect(
        (await runAsSystem(() => methods.findGroupsByMemberId(user._id))).map((group) =>
          group._id.toString(),
        ),
      ).toContain(id);
    }
    expect((await request(app).delete(`/groups/${id}`)).status).toBe(200);
    const records = await outbox().find().toArray();
    const additions = records.filter((record) => record.payload.action === 'membership.added');
    const removals = records.filter((record) => record.payload.action === 'membership.removed');
    const expected = [affectedSubjectRef(upper), affectedSubjectRef(user._id.toString())].sort();
    expect(additions.map((record) => record.payload.resource.affected_subject_ref).sort()).toEqual(
      expected,
    );
    expect(removals.map((record) => record.payload.resource.affected_subject_ref).sort()).toEqual(
      expected,
    );
    const upperRemoval = removals.find(
      (record) => record.payload.resource.affected_subject_ref === affectedSubjectRef(upper),
    );
    expect(upperRemoval?.payload.resource.affected_subject_ref_kind).toBe('unresolved_member');
    expect(upperRemoval?.payload.cause).toBe(
      scenario === 'individual' ? 'member_removed' : 'group_deleted',
    );
  },
);

it('still recognizes uppercase case variants of actual native ObjectIds as ineffective aliases', async () => {
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'native-case@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: 'native-case-source',
    }),
  );
  const created = await request(app)
    .post('/groups')
    .send({
      name: 'Known native alias',
      memberIds: [user._id.toString().toUpperCase(), 'native-case-source'],
    });
  expect(created.status).toBe(201);
  expect((await request(app).delete(`/groups/${created.body.group._id}`)).status).toBe(200);
  const records = await outbox().find().toArray();
  const memberships = records.filter((record) => record.payload.action.startsWith('membership.'));
  expect(memberships).toHaveLength(2);
  for (const record of memberships)
    expect(record.payload.resource.affected_subject_ref).toBe(
      affectedSubjectRef(user._id.toString()),
    );
});

it('validates the raw native ID independently of its longer resolved source alias', async () => {
  const externalId = 'x'.repeat(257);
  const user = await runAsSystem(() =>
    models.User.create({
      email: 'long-resolved-source@test.example',
      provider: 'openid',
      role: 'USER',
      idOnTheSource: externalId,
    }),
  );
  const created = await request(app)
    .post('/groups')
    .send({
      name: 'Long resolved alias',
      memberIds: [user._id.toString()],
    });
  expect(created.status).toBe(201);
  expect(created.body.group.memberIds).toEqual([externalId]);
  const id = created.body.group._id;
  expect((await request(app).delete(`/groups/${id}/members/${externalId}`)).status).toBe(500);
  expect((await runAsSystem(() => methods.findGroupById(id)))?.memberIds).toEqual([externalId]);
  expect((await request(app).delete(`/groups/${id}/members/${user._id}`)).status).toBe(200);
  expect((await runAsSystem(() => methods.findGroupById(id)))?.memberIds).toEqual([]);
  const records = await outbox().find().toArray();
  const memberships = records.filter((record) => record.payload.action.startsWith('membership.'));
  expect(memberships).toHaveLength(2);
  for (const record of memberships) {
    expect(record.payload.resource.affected_subject_ref).toBe(
      affectedSubjectRef(user._id.toString()),
    );
    expect(record.payload.resource.affected_subject_ref_kind).toBe('user');
  }
  expect(JSON.stringify(records)).not.toContain(externalId);
});
