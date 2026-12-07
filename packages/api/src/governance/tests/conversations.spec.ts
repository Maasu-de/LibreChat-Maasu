import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMethods,
  createModels,
  logger,
  runAsSystem,
  tenantStorage,
} from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import { flushGovernanceGroupAudit } from '../audit';
import { isGovernancePilotEnabled } from '../mode';
import { deleteGovernedConversations } from '../conversations';

const models = createModels(mongoose);
const methods = createMethods(mongoose, { protectConversationHistory: isGovernancePilotEnabled });
const environment = process.env;
let replica: MongoMemoryReplSet;
let actor: IUser;
let otherUser: string;

const db = () => mongoose.connection.db!;
const outbox = () => db().collection('governance_group_audit_outbox');
const inTenant = <T>(fn: () => Promise<T>, tenantId = 'tenant-a') =>
  tenantStorage.run({ tenantId }, fn);

async function seedConversation(user: string, id = randomUUID(), tenantId?: string) {
  await inTenant(async () => {
    await models.Conversation.create({
      user,
      conversationId: id,
      title: 'private chat title',
      endpoint: 'agents',
    });
    await models.Message.create({
      user,
      conversationId: id,
      messageId: randomUUID(),
      text: 'private message',
    });
  }, tenantId);
  return id;
}

async function seedCleanupRecords(user: string, conversationId: string) {
  await inTenant(async () => {
    await models.SharedLink.create({ user, conversationId, shareId: randomUUID() });
    await models.ToolCall.create({
      user,
      conversationId,
      messageId: randomUUID(),
      toolId: 'example-tool',
    });
  });
}

function remove(conversationId?: string) {
  return inTenant(() => deleteGovernedConversations(actor, conversationId, methods));
}

beforeAll(async () => {
  replica = await MongoMemoryReplSet.create({
    binary: { version: '8.2.1' },
    replSet: { count: 1 },
  });
  await mongoose.connect(replica.getUri());
  await Promise.all([
    models.User.init(),
    models.Conversation.init(),
    models.Message.init(),
    models.ToolCall.init(),
    models.SharedLink.init(),
    db().createCollection('governance_group_audit_outbox'),
    db().createCollection('conversation_history_state'),
  ]);
}, 60000);

beforeEach(async () => {
  process.env = {
    ...environment,
    GOVERNANCE_PILOT_ENABLED: 'true',
    GOVERNANCE_CONVERSATION_AUDIT_URL: 'https://gateway.example/internal/conversation-audit',
    LIBRECHAT_SERVICE_CREDENTIAL: 'test-credential',
  };
  await runAsSystem(async () => {
    await Promise.all([
      models.User.deleteMany({}),
      models.Conversation.deleteMany({}),
      models.Message.deleteMany({}),
      models.SharedLink.deleteMany({}),
      models.ToolCall.deleteMany({}),
      outbox().deleteMany({}),
      db().collection('conversation_history_state').deleteMany({}),
    ]);
    actor = await models.User.create({
      email: 'actor@example.test',
      provider: 'openid',
      openidId: 'stable-subject',
      openidIssuer: 'https://identity.example',
    });
  });
  otherUser = new mongoose.Types.ObjectId().toHexString();
});

afterEach(() => {
  process.env = environment;
});

afterAll(async () => {
  await mongoose.disconnect();
  await replica?.stop();
});

it('deletes one owned chat and records only metadata while other histories survive', async () => {
  const otherChat = await seedConversation(otherUser);
  expect((await remove(otherChat)).deletedCount).toBe(0);
  expect(await outbox().countDocuments()).toBe(0);

  const conversationId = await seedConversation(actor.id);
  await seedConversation(actor.id, conversationId, 'tenant-b');
  await seedCleanupRecords(actor.id, conversationId);
  expect(await remove(conversationId)).toMatchObject({
    deletedCount: 1,
    messages: { deletedCount: 1 },
  });
  expect((await remove(conversationId)).deletedCount).toBe(0);

  const entries = await outbox().find().toArray();
  expect(entries).toHaveLength(1);
  expect(entries[0].payload).toEqual({
    actor: { issuer: 'https://identity.example', user_id: 'stable-subject' },
    action: 'conversation.deleted',
    outcome: 'success',
    occurred_at: entries[0].createdAt.toISOString(),
    resource: {
      type: 'conversation_deletion',
      id: entries[0]._id,
      scope: 'single',
      conversation_ids: [conversationId],
      deleted_count: 1,
    },
  });
  await inTenant(async () => {
    expect(await methods.getConvo(actor.id, conversationId)).toBeNull();
    expect(await methods.getConvo(otherUser, otherChat)).not.toBeNull();
    expect(await models.SharedLink.countDocuments({ user: actor.id })).toBe(0);
    expect(await models.ToolCall.countDocuments({ user: actor.id })).toBe(0);
  });
  expect(
    await inTenant(() => methods.getConvo(actor.id, conversationId), 'tenant-b'),
  ).not.toBeNull();
});

it('clears only owned history and still removes orphaned links and tool calls on an empty repeat', async () => {
  const ids = [await seedConversation(actor.id), await seedConversation(actor.id)];
  const otherChat = await seedConversation(otherUser);
  await seedCleanupRecords(otherUser, otherChat);
  await seedCleanupRecords(actor.id, randomUUID());

  expect(await remove()).toMatchObject({ deletedCount: 2, messages: { deletedCount: 2 } });
  await seedCleanupRecords(actor.id, randomUUID());
  expect((await remove()).deletedCount).toBe(0);
  await inTenant(async () => {
    expect(await models.SharedLink.countDocuments({ user: actor.id })).toBe(0);
    expect(await models.ToolCall.countDocuments({ user: actor.id })).toBe(0);
    expect(await models.SharedLink.countDocuments({ user: otherUser })).toBe(1);
    expect(await models.ToolCall.countDocuments({ user: otherUser })).toBe(1);
    expect(await methods.getConvo(otherUser, otherChat)).not.toBeNull();
  });
  const entries = await outbox().find().toArray();
  expect(entries).toHaveLength(1);
  expect(entries[0].payload.resource).toMatchObject({
    scope: 'all',
    conversation_ids: expect.arrayContaining(ids),
    deleted_count: 2,
  });
});

it('rolls back conversations, messages and deletion markers when the audit insert fails', async () => {
  const conversationId = await seedConversation(actor.id);
  await db().command({
    collMod: 'governance_group_audit_outbox',
    validator: { $jsonSchema: { required: ['rejected_by_test'] } },
  });
  try {
    await expect(remove(conversationId)).rejects.toThrow('Document failed validation');
    expect(await outbox().countDocuments()).toBe(0);
    expect(await db().collection('conversation_history_state').countDocuments()).toBe(0);
    expect(await inTenant(() => methods.getConvo(actor.id, conversationId))).not.toBeNull();
    expect(
      await inTenant(() => methods.getMessages({ user: actor.id, conversationId })),
    ).toHaveLength(1);
  } finally {
    await db().command({ collMod: 'governance_group_audit_outbox', validator: {} });
  }
});

it('preserves the committed deletion and audit when post-commit cleanup fails', async () => {
  const conversationId = await seedConversation(actor.id);
  await seedCleanupRecords(actor.id, conversationId);
  const log = jest.spyOn(logger, 'error');
  const fail = jest
    .spyOn(methods, 'deleteToolCalls')
    .mockRejectedValueOnce(new Error('unavailable'));

  expect((await remove(conversationId)).deletedCount).toBe(1);
  expect(await inTenant(() => methods.getConvo(actor.id, conversationId))).toBeNull();
  expect(await inTenant(async () => models.SharedLink.countDocuments({ user: actor.id }))).toBe(0);
  expect(await outbox().countDocuments({ 'payload.outcome': 'success' })).toBe(1);
  expect(fail).toHaveBeenCalledWith(actor.id, conversationId);
  expect(log).toHaveBeenCalledWith(
    '[Conversation deletion] Post-commit tool calls cleanup failed',
    expect.any(Error),
  );
});

it('keeps the original delivery after an outage and after a lost acknowledgement', async () => {
  const conversationId = await seedConversation(actor.id);
  await remove(conversationId);
  const sink = jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockRejectedValueOnce(new Error('acknowledgement lost'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const original = await outbox().findOne();
  await flushGovernanceGroupAudit();
  expect(await outbox().findOne()).toMatchObject({ _id: original?._id, retryCount: 1 });

  await mongoose.disconnect();
  await mongoose.connect(replica.getUri());
  for (let retry = 0; retry < 2; retry++) {
    await outbox().updateMany({}, { $set: { nextAttemptAt: new Date(0) } });
    await flushGovernanceGroupAudit();
  }
  expect(sink).toHaveBeenCalledTimes(3);
  for (const [url, request] of sink.mock.calls) {
    expect(url).toBe(process.env.GOVERNANCE_CONVERSATION_AUDIT_URL);
    expect(JSON.parse(request?.body as string)).toEqual(original?.payload);
  }
  expect(await outbox().countDocuments()).toBe(0);
});

it('serializes concurrent deletes and prevents an in-flight generation from recreating history', async () => {
  const conversationId = await seedConversation(actor.id);
  const ctx = { userId: actor.id };
  const generationStarted = await inTenant(() =>
    methods.saveMessage(ctx, { conversationId, messageId: randomUUID() }),
  );
  expect(generationStarted).toBeDefined();

  const results = await Promise.all([remove(conversationId), remove()]);
  expect(results.map((result) => result.deletedCount).sort()).toEqual([0, 1]);
  expect(await outbox().countDocuments()).toBe(1);

  await inTenant(async () => {
    expect(
      await methods.saveMessage(ctx, { conversationId, messageId: randomUUID() }),
    ).toBeUndefined();
    expect(
      await methods.recordMessage({ user: actor.id, conversationId, messageId: randomUUID() }),
    ).toBeNull();
    expect(await methods.saveConvo(ctx, { conversationId, title: 'late title' })).toBeNull();
    expect(await methods.getMessages({ user: actor.id, conversationId })).toHaveLength(0);
    expect(await methods.getConvo(actor.id, conversationId)).toBeNull();
    const newId = randomUUID();
    expect(
      await methods.saveMessage(ctx, { conversationId: newId, messageId: randomUUID() }),
    ).toBeDefined();
    expect(
      await methods.saveConvo(ctx, { conversationId: newId, endpoint: 'agents' }),
    ).toMatchObject({
      conversationId: newId,
    });
  });
});
