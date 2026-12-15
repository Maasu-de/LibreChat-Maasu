import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { MeiliSearch } from 'meilisearch';
import { EModelEndpoint } from 'librechat-data-provider';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { DocumentWithMeiliIndex, SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type { IConversation, IMessage } from '~/types';
import { createConversationMethods } from '~/methods/conversation';
import { createMessageMethods } from '~/methods/message';
import mongoMeili from '~/models/plugins/mongoMeili';
import { createConversationModel } from '~/models/convo';
import { createMessageModel } from '~/models/message';

interface DynamicMeiliDocument extends mongoose.Document {
  docId: string;
  user: string;
  title: string;
  isTemporary?: boolean;
  expiredAt?: Date | null;
  _meiliIndex?: boolean;
}

type DynamicMeiliModel = mongoose.Model<DynamicMeiliDocument> & SchemaWithMeiliMethods;

const createDynamicMeiliModel = (modelName: string): DynamicMeiliModel => {
  const schema = new mongoose.Schema<DynamicMeiliDocument>({
    docId: {
      type: String,
      required: true,
      meiliIndex: true,
    },
    title: {
      type: String,
      meiliIndex: true,
    },
    user: {
      type: String,
      meiliIndex: true,
    },
    isTemporary: {
      type: Boolean,
      default: false,
    },
    expiredAt: {
      type: Date,
    },
  });

  schema.plugin(mongoMeili, {
    mongoose,
    host: 'foo',
    apiKey: 'bar',
    indexName: modelName.toLowerCase(),
    primaryKey: 'docId',
  });

  return mongoose.model<DynamicMeiliDocument>(modelName, schema) as unknown as DynamicMeiliModel;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const mockAddDocuments = jest.fn();
const mockAddDocumentsInBatches = jest.fn();
const mockUpdateDocuments = jest.fn();
const mockDeleteDocument = jest.fn();
const mockDeleteDocuments = jest.fn().mockResolvedValue({ taskUid: 1 });
const mockWaitForTask = jest.fn().mockResolvedValue({ status: 'succeeded' });
const mockGetDocument = jest.fn();
const mockIndex = jest.fn().mockReturnValue({
  getRawInfo: jest.fn(),
  updateSettings: jest.fn(),
  addDocuments: mockAddDocuments,
  addDocumentsInBatches: mockAddDocumentsInBatches,
  updateDocuments: mockUpdateDocuments,
  deleteDocument: mockDeleteDocument,
  deleteDocuments: mockDeleteDocuments,
  getDocument: mockGetDocument,
  getDocuments: jest.fn().mockReturnValue({ results: [] }),
});
jest.mock('meilisearch', () => {
  return {
    MeiliSearch: jest.fn().mockImplementation(() => {
      return {
        index: mockIndex,
        waitForTask: mockWaitForTask,
      };
    }),
  };
});

describe('Meilisearch Mongoose plugin', () => {
  const OLD_ENV = process.env;

  let mongoServer: MongoMemoryReplSet;

  beforeAll(async () => {
    process.env = {
      ...OLD_ENV,
      SEARCH: 'true',
      // Set a fake meilisearch host/key so that we activate the meilisearch plugin
      MEILI_HOST: 'foo',
      MEILI_MASTER_KEY: 'bar',
    };

    mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const mongoUri = mongoServer.getUri();
    await mongoose.connect(mongoUri);
  });

  beforeEach(() => {
    mockAddDocuments.mockClear();
    mockAddDocumentsInBatches.mockClear();
    mockUpdateDocuments.mockClear();
    mockDeleteDocument.mockClear();
    mockDeleteDocuments.mockClear();
    mockWaitForTask.mockClear();
    mockGetDocument.mockClear();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();

    process.env = OLD_ENV;
  });

  test('saving conversation indexes w/ meilisearch', async () => {
    await createConversationModel(mongoose).create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
    });
    expect(mockAddDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId: expect.anything() })],
      { primaryKey: 'conversationId' },
    );
  });

  test('saving conversation indexes with expiredAt=null w/ meilisearch', async () => {
    await createConversationModel(mongoose).create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
      expiredAt: null,
    });
    expect(mockAddDocuments).toHaveBeenCalled();
  });

  test('saving retained non-temporary conversation indexes w/ meilisearch', async () => {
    await createConversationModel(mongoose).create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
      isTemporary: false,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(mockAddDocuments).toHaveBeenCalled();
  });

  test('saving expired retained non-temporary conversation does NOT index w/ meilisearch', async () => {
    await createConversationModel(mongoose).create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
      isTemporary: false,
      expiredAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    expect(mockAddDocuments).not.toHaveBeenCalled();
  });

  test('saving temporary conversation does NOT index w/ meilisearch', async () => {
    await createConversationModel(mongoose).create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
      isTemporary: true,
      expiredAt: new Date(),
    });
    expect(mockAddDocuments).not.toHaveBeenCalled();
  });

  test('saving messages indexes w/ meilisearch', async () => {
    await createMessageModel(mongoose).create({
      messageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
    });
    expect(mockAddDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ messageId: expect.anything() })],
      { primaryKey: 'messageId' },
    );
  });

  test('governed chat saves return while search writes are pending and reconcile after deletion', async () => {
    const Conversation = createConversationModel(mongoose) as mongoose.Model<IConversation> &
      Pick<SchemaWithMeiliMethods, 'indexAfterCommit'>;
    const Message = createMessageModel(mongoose) as mongoose.Model<IMessage> &
      Pick<SchemaWithMeiliMethods, 'indexAfterCommit'>;
    const indexConversation = jest.spyOn(Conversation, 'indexAfterCommit');
    const indexMessage = jest.spyOn(Message, 'indexAfterCommit');
    const messages = createMessageMethods(mongoose, () => true);
    const conversations = createConversationMethods(mongoose, messages, () => true);
    const user = new mongoose.Types.ObjectId().toString();
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const indexedIds = new Set<string>();
    const { promise: messageWriteStarted, resolve: startMessageWrite } =
      Promise.withResolvers<void>();
    const { promise: conversationWriteStarted, resolve: startConversationWrite } =
      Promise.withResolvers<void>();
    const { promise: writesReleased, resolve: releaseWrites } = Promise.withResolvers<void>();
    mockAddDocuments
      .mockImplementationOnce(async () => {
        startMessageWrite();
        await writesReleased;
        indexedIds.add(messageId);
      })
      .mockImplementationOnce(async () => {
        startConversationWrite();
        await writesReleased;
        indexedIds.add(conversationId);
      });

    const saveChat = async () => {
      const ctx = { userId: user };
      const message = await messages.saveMessage(ctx, { conversationId, messageId, text: 'Test' });
      const conversation = await conversations.saveConvo(ctx, {
        conversationId,
        endpoint: EModelEndpoint.openAI,
      });
      return { message, conversation };
    };
    const pendingSave = saveChat();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const [saved] = await Promise.race([
        Promise.all([pendingSave, messageWriteStarted, conversationWriteStarted]),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Chat save waited for search writes')), 3000);
        }),
      ]);
      expect(saved.message).toMatchObject({ messageId });
      expect(saved.conversation).toMatchObject({ conversationId });
      const deletion = await mongoose.connection.transaction((session) =>
        conversations.deleteConvos(user, { conversationId }, session),
      );
      expect(deletion).toMatchObject({ deletedCount: 1, messages: { deletedCount: 1 } });
      await deletion.cleanupSearch();

      const removeIndexedId = async ([id]: string[]) => {
        indexedIds.delete(id);
        return { taskUid: 2 };
      };
      mockDeleteDocuments
        .mockClear()
        .mockImplementationOnce(removeIndexedId)
        .mockImplementationOnce(removeIndexedId);
    } finally {
      clearTimeout(timeout);
      releaseWrites();
      await pendingSave;
      await Promise.all([
        indexMessage.mock.results[0]?.value,
        indexConversation.mock.results[0]?.value,
      ]);
    }

    expect(indexedIds.size).toBe(0);
    expect(mockDeleteDocuments).toHaveBeenCalledTimes(2);
    expect(mockDeleteDocuments).toHaveBeenCalledWith([messageId]);
    expect(mockDeleteDocuments).toHaveBeenCalledWith([conversationId]);
    expect(await Message.exists({ messageId })).toBeNull();
    expect(await Conversation.exists({ conversationId })).toBeNull();
  });

  test('retries a failed removal task after a late post-commit index write', async () => {
    const Message = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
    const messageId = new mongoose.Types.ObjectId().toString();
    const message = await mongoose.connection.transaction(
      async (session) =>
        await Message.findOneAndUpdate(
          { messageId },
          {
            conversationId: new mongoose.Types.ObjectId().toString(),
            user: new mongoose.Types.ObjectId().toString(),
            isCreatedByUser: true,
            text: 'Synthetic message',
          },
          { session, new: true, upsert: true },
        ).orFail(),
    );

    const indexedMessages = new Set<string>();
    let startWrite!: () => void;
    let releaseWrite!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      startWrite = resolve;
    });
    const writeReleased = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    mockAddDocuments.mockImplementationOnce(async () => {
      startWrite();
      await writeReleased;
      indexedMessages.add(messageId);
    });
    mockDeleteDocuments
      .mockResolvedValueOnce({ taskUid: 1 })
      .mockResolvedValueOnce({ taskUid: 2 })
      .mockResolvedValueOnce({ taskUid: 3 });
    mockWaitForTask.mockImplementationOnce(async () => {
      indexedMessages.delete(messageId);
      return { status: 'succeeded' };
    });
    mockWaitForTask.mockImplementationOnce(async () => {
      expect(indexedMessages.has(messageId)).toBe(true);
      return { status: 'failed' };
    });
    mockWaitForTask.mockImplementationOnce(async () => {
      indexedMessages.delete(messageId);
      return { status: 'succeeded' };
    });

    const pendingIndex = Message.indexAfterCommit(message);
    try {
      await writeStarted;
      await mongoose.connection.transaction(
        async (session) =>
          await Message.deleteMany({ conversationId: message.conversationId }, { session }),
      );
      await Message.deleteFromMeili([messageId]);
    } finally {
      releaseWrite();
      await pendingIndex;
    }

    expect(mockDeleteDocuments.mock.calls).toEqual([[[messageId]], [[messageId]], [[messageId]]]);
    expect(mockWaitForTask.mock.calls.map(([taskUid]) => taskUid)).toEqual([1, 2, 3]);
    expect(indexedMessages.has(messageId)).toBe(false);
  });

  test.each(['ordinary save', 'governed edit'])(
    'returns a message %s during stalled indexing and removes the stale search entry',
    async (operation) => {
      const Conversation = createConversationModel(mongoose);
      const Message = createMessageModel(mongoose) as mongoose.Model<IMessage> &
        Pick<SchemaWithMeiliMethods, 'indexAfterCommit'>;
      const isEdit = operation === 'governed edit';
      const messages = createMessageMethods(mongoose, () => isEdit);
      const conversations = createConversationMethods(mongoose, messages);
      const user = new mongoose.Types.ObjectId().toString();
      const conversationId = randomUUID();
      const messageId = randomUUID();
      const text = 'Synthetic message';
      await Conversation.create({ conversationId, user, endpoint: EModelEndpoint.openAI });
      if (isEdit) {
        await Message.create({
          messageId,
          conversationId,
          user,
          text: 'Original synthetic message',
        });
      }

      const indexMessage = jest.spyOn(Message, 'indexAfterCommit');
      const indexedMessages = new Set<string>(isEdit ? [messageId] : []);
      const { promise: writeStarted, resolve: startWrite } = Promise.withResolvers<void>();
      const { promise: writeReleased, resolve: releaseWrite } = Promise.withResolvers<void>();
      mockAddDocuments.mockImplementationOnce(async () => {
        startWrite();
        await writeReleased;
        indexedMessages.add(messageId);
      });
      mockDeleteDocuments.mockImplementation(async (ids: string[]) => {
        for (const id of ids) {
          indexedMessages.delete(id);
        }
        return { taskUid: 1 };
      });

      const pendingWrite = isEdit
        ? messages.updateMessage(user, { messageId, text })
        : messages.saveMessage({ userId: user }, { conversationId, messageId, text });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const [saved] = await Promise.race([
          Promise.all([pendingWrite, writeStarted]),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Message write waited for search')), 3000);
          }),
        ]);
        expect(saved).toMatchObject({ messageId, text });
        expect(await Message.findOne({ messageId })).toMatchObject({ text });
        const result = await mongoose.connection.transaction((session) =>
          conversations.deleteConvos(user, {}, session),
        );
        expect(result.deletedCount).toBe(1);
        await result.cleanupSearch();
        expect(indexedMessages.has(messageId)).toBe(false);
      } finally {
        clearTimeout(timeout);
        releaseWrite();
        try {
          await pendingWrite;
          await indexMessage.mock.results[0]?.value;
        } finally {
          indexMessage.mockRestore();
          mockDeleteDocuments.mockResolvedValue({ taskUid: 1 });
        }
      }

      expect(await Message.exists({ messageId })).toBeNull();
      expect(indexedMessages.has(messageId)).toBe(false);
      expect(
        mockDeleteDocuments.mock.calls.filter(([ids]) => ids.includes(messageId)),
      ).toHaveLength(2);
    },
  );

  test('saving messages with expiredAt=null indexes w/ meilisearch', async () => {
    await createMessageModel(mongoose).create({
      messageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
      expiredAt: null,
    });
    expect(mockAddDocuments).toHaveBeenCalled();
  });

  test('saving retained non-temporary messages indexes w/ meilisearch', async () => {
    await createMessageModel(mongoose).create({
      messageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
      isTemporary: false,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(mockAddDocuments).toHaveBeenCalled();
  });

  test('saving expired retained non-temporary message does NOT index w/ meilisearch', async () => {
    await createMessageModel(mongoose).create({
      messageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
      isTemporary: false,
      expiredAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    expect(mockAddDocuments).not.toHaveBeenCalled();
  });

  test('saving temporary messages does NOT index w/ meilisearch', async () => {
    await createMessageModel(mongoose).create({
      messageId: new mongoose.Types.ObjectId(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
      isTemporary: true,
      expiredAt: new Date(),
    });
    expect(mockAddDocuments).not.toHaveBeenCalled();
  });

  test('updating an indexed conversation calls updateDocuments with primaryKey', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    const convo = await conversationModel.create({
      conversationId: new mongoose.Types.ObjectId().toString(),
      user: new mongoose.Types.ObjectId(),
      title: 'Original Title',
      endpoint: EModelEndpoint.openAI,
    });
    mockUpdateDocuments.mockClear();

    convo._meiliIndex = true;
    convo.title = 'Updated Title';
    await convo.save();

    expect(mockUpdateDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId: expect.anything() })],
      { primaryKey: 'conversationId' },
    );
  });

  test('updating an indexed message calls updateDocuments with primaryKey: messageId', async () => {
    const messageModel = createMessageModel(mongoose);
    const msg = await messageModel.create({
      messageId: new mongoose.Types.ObjectId().toString(),
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
    });
    mockUpdateDocuments.mockClear();

    msg._meiliIndex = true;
    msg.text = 'Updated text';
    await msg.save();

    expect(mockUpdateDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ messageId: expect.anything() })],
      { primaryKey: 'messageId' },
    );
  });

  test('deleteObjectFromMeili calls deleteDocument with messageId, not _id', async () => {
    const messageModel = createMessageModel(mongoose);
    const msgId = new mongoose.Types.ObjectId().toString();
    const msg = await messageModel.create({
      messageId: msgId,
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      isCreatedByUser: true,
    });
    mockDeleteDocument.mockClear();

    const typedMsg = msg as unknown as import('./mongoMeili').DocumentWithMeiliIndex;
    await new Promise<void>((resolve, reject) => {
      typedMsg.deleteObjectFromMeili!((err) => (err ? reject(err) : resolve()));
    });

    expect(mockDeleteDocument).toHaveBeenCalledWith(msgId);
    expect(mockDeleteDocument).not.toHaveBeenCalledWith(String(msg._id));
  });

  test('updateDocuments receives preprocessed data with primaryKey', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    const conversationId = 'abc|def|ghi';
    const convo = await conversationModel.create({
      conversationId,
      user: new mongoose.Types.ObjectId(),
      title: 'Pipe Test',
      endpoint: EModelEndpoint.openAI,
    });
    mockUpdateDocuments.mockClear();

    convo._meiliIndex = true;
    convo.title = 'Updated Pipe Test';
    await convo.save();

    expect(mockUpdateDocuments).toHaveBeenCalledWith(
      [expect.objectContaining({ conversationId: 'abc--def--ghi' })],
      { primaryKey: 'conversationId' },
    );
  });

  test('sync w/ meili does not include TTL documents', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    await conversationModel.create({
      conversationId: new mongoose.Types.ObjectId(),
      user: new mongoose.Types.ObjectId(),
      title: 'Test Conversation',
      endpoint: EModelEndpoint.openAI,
      isTemporary: true,
      expiredAt: new Date(),
    });

    await conversationModel.syncWithMeili();

    expect(mockAddDocuments).not.toHaveBeenCalled();
  });

  test('transactional deletions leave search untouched until committed cleanup', async () => {
    const conversationModel = createConversationModel(mongoose) as ReturnType<
      typeof createConversationModel
    > &
      Pick<SchemaWithMeiliMethods, 'deleteFromMeili'>;
    const messageModel = createMessageModel(mongoose) as ReturnType<typeof createMessageModel> &
      Pick<SchemaWithMeiliMethods, 'deleteFromMeili'>;
    const conversationId = new mongoose.Types.ObjectId().toString();
    const messageId = new mongoose.Types.ObjectId().toString();
    const user = new mongoose.Types.ObjectId().toString();
    await conversationModel.create({ conversationId, user, endpoint: EModelEndpoint.openAI });
    await messageModel.create({ messageId, conversationId, user, text: 'Searchable message' });

    const session = await mongoose.startSession();
    const remove = async () => {
      await conversationModel.deleteMany({ conversationId, user }, { session });
      await messageModel.deleteMany({ conversationId, user }, { session });
      expect(mockDeleteDocument).not.toHaveBeenCalled();
      expect(mockDeleteDocuments).not.toHaveBeenCalled();
    };
    try {
      const rollback = new Error('outbox rejected');
      await expect(
        session.withTransaction(async () => {
          await remove();
          throw rollback;
        }),
      ).rejects.toThrow(rollback);
      expect(await conversationModel.exists({ conversationId, user })).toBeTruthy();
      expect(await messageModel.exists({ messageId, user })).toBeTruthy();
      await session.withTransaction(remove);
    } finally {
      await session.endSession();
    }

    expect(await conversationModel.exists({ conversationId, user })).toBeNull();
    expect(await messageModel.exists({ messageId, user })).toBeNull();
    await conversationModel.deleteFromMeili([conversationId]);
    await messageModel.deleteFromMeili([messageId]);
    expect(mockDeleteDocuments.mock.calls).toEqual([[[conversationId]], [[messageId]]]);
  });

  test('bulk deletion removes ordinary and legacy conversations using their indexed keys', async () => {
    const Conversation = createConversationModel(mongoose);
    createMessageModel(mongoose);
    const db = createConversationMethods(mongoose, createMessageMethods(mongoose));
    const user = new mongoose.Types.ObjectId().toString();
    const conversationIds = ['ordinary-chat', 'legacy|chat|id'];
    const indexedKeys = ['ordinary-chat', 'legacy--chat--id'];
    for (const conversationId of conversationIds) {
      await Conversation.create({ conversationId, user, endpoint: EModelEndpoint.openAI });
    }
    expect(mockAddDocuments.mock.calls.map(([docs]) => docs[0].conversationId)).toEqual(
      indexedKeys,
    );

    const result = await mongoose.connection.transaction((session) =>
      db.deleteConvos(user, {}, session),
    );

    expect(result.deletedCount).toBe(2);
    expect(result.conversationIds).toEqual(expect.arrayContaining(conversationIds));
    expect(mockDeleteDocuments).not.toHaveBeenCalled();
    await result.cleanupSearch();
    expect(mockDeleteDocuments).toHaveBeenCalledTimes(1);
    expect(mockDeleteDocuments).toHaveBeenCalledWith(expect.arrayContaining(indexedKeys));
  });

  test('sync w/ meili excludes legacy temporary conversations without isTemporary', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    await conversationModel.deleteMany({});
    mockAddDocumentsInBatches.mockClear();
    const conversationId = new mongoose.Types.ObjectId().toString();

    await conversationModel.collection.insertOne({
      conversationId,
      user: new mongoose.Types.ObjectId().toString(),
      title: 'Legacy Temporary Conversation',
      endpoint: EModelEndpoint.openAI,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      _meiliIndex: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await conversationModel.syncWithMeili();
    const storedDoc = await conversationModel.collection.findOne({ conversationId });

    expect(mockAddDocumentsInBatches).not.toHaveBeenCalled();
    expect(storedDoc?._meiliIndex).toBe(false);
  });

  test('saving hydrated legacy temporary conversations without isTemporary does NOT index', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    await conversationModel.deleteMany({});
    mockAddDocuments.mockClear();
    mockUpdateDocuments.mockClear();
    const conversationId = new mongoose.Types.ObjectId().toString();

    await conversationModel.collection.insertOne({
      conversationId,
      user: new mongoose.Types.ObjectId().toString(),
      title: 'Legacy Temporary Conversation',
      endpoint: EModelEndpoint.openAI,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      _meiliIndex: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const legacyConvo = await conversationModel.findOne({ conversationId });
    expect(legacyConvo).toBeTruthy();

    legacyConvo!.title = 'Updated Legacy Temporary Conversation';
    await legacyConvo!.save();
    const storedDoc = await conversationModel.collection.findOne({ conversationId });

    expect(mockAddDocuments).not.toHaveBeenCalled();
    expect(mockUpdateDocuments).not.toHaveBeenCalled();
    expect(storedDoc?._meiliIndex).toBe(false);
  });

  test('findOneAndUpdate on legacy temporary conversations without isTemporary does NOT index', async () => {
    const conversationModel = createConversationModel(
      mongoose,
    ) as unknown as SchemaWithMeiliMethods;
    await conversationModel.deleteMany({});
    mockAddDocuments.mockClear();
    mockUpdateDocuments.mockClear();
    const conversationId = new mongoose.Types.ObjectId().toString();

    await conversationModel.collection.insertOne({
      conversationId,
      user: new mongoose.Types.ObjectId().toString(),
      title: 'Legacy Temporary Conversation',
      endpoint: EModelEndpoint.openAI,
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      _meiliIndex: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await conversationModel.findOneAndUpdate(
      { conversationId },
      { $set: { title: 'Updated via findOneAndUpdate' } },
      { new: true },
    );
    const storedDoc = await conversationModel.collection.findOne({ conversationId });

    expect(mockAddDocuments).not.toHaveBeenCalled();
    expect(mockUpdateDocuments).not.toHaveBeenCalled();
    expect(storedDoc?._meiliIndex).toBe(false);
  });

  test('sync w/ meili excludes legacy temporary messages without isTemporary', async () => {
    const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
    await messageModel.deleteMany({});
    mockAddDocumentsInBatches.mockClear();
    const messageId = new mongoose.Types.ObjectId().toString();

    await messageModel.collection.insertOne({
      messageId,
      conversationId: new mongoose.Types.ObjectId().toString(),
      user: new mongoose.Types.ObjectId().toString(),
      isCreatedByUser: true,
      text: 'Legacy temporary message',
      expiredAt: new Date(Date.now() + 60 * 60 * 1000),
      _meiliIndex: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await messageModel.syncWithMeili();
    const storedDoc = await messageModel.collection.findOne({ messageId });

    expect(mockAddDocumentsInBatches).not.toHaveBeenCalled();
    expect(storedDoc?._meiliIndex).toBe(false);
  });

  test('sync w/ meili treats null isTemporary with no expiration like missing legacy fields', async () => {
    const modelName = `DynamicMeiliNullTemporary${new mongoose.Types.ObjectId().toString()}`;
    const dynamicModel = createDynamicMeiliModel(modelName);
    mockAddDocumentsInBatches.mockClear();

    try {
      await dynamicModel.collection.insertOne({
        docId: 'legacy-null-temporary',
        user: 'user-123',
        title: 'Legacy Null Temporary',
        isTemporary: null as unknown as boolean,
        expiredAt: null,
        _meiliIndex: false,
      });

      const progress = await dynamicModel.getSyncProgress();
      await dynamicModel.syncWithMeili();
      const storedDoc = await dynamicModel.collection.findOne({ docId: 'legacy-null-temporary' });

      expect(progress.totalDocuments).toBe(1);
      expect(mockAddDocumentsInBatches).toHaveBeenCalled();
      expect(storedDoc?._meiliIndex).toBe(true);
    } finally {
      await mongoose.connection.dropCollection(modelName.toLowerCase()).catch(() => undefined);
      delete mongoose.models[modelName];
    }
  });

  test('sync queries use a fresh expiration cutoff after plugin initialization', async () => {
    const modelName = `DynamicMeiliCutoff${new mongoose.Types.ObjectId().toString()}`;
    const dynamicModel = createDynamicMeiliModel(modelName);
    mockAddDocumentsInBatches.mockClear();

    try {
      await dynamicModel.collection.insertOne({
        docId: 'expires-soon',
        user: 'user-123',
        title: 'Expires Soon',
        isTemporary: false,
        expiredAt: new Date(Date.now() + 25),
        _meiliIndex: false,
      });

      await wait(100);

      const progress = await dynamicModel.getSyncProgress();
      await dynamicModel.syncWithMeili();
      const storedDoc = await dynamicModel.collection.findOne({ docId: 'expires-soon' });

      expect(progress.totalDocuments).toBe(0);
      expect(mockAddDocumentsInBatches).not.toHaveBeenCalled();
      expect(storedDoc?._meiliIndex).toBe(false);
    } finally {
      await dynamicModel.deleteMany({});
      mongoose.deleteModel(modelName);
    }
  });

  describe('estimatedDocumentCount usage in syncWithMeili', () => {
    test('syncWithMeili completes successfully with estimatedDocumentCount', async () => {
      // Clear any previous documents
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      // Create test documents
      await conversationModel.create({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Conversation 1',
        endpoint: EModelEndpoint.openAI,
      });

      await conversationModel.create({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Conversation 2',
        endpoint: EModelEndpoint.openAI,
      });

      // Trigger sync - should use estimatedDocumentCount internally
      await expect(conversationModel.syncWithMeili()).resolves.not.toThrow();

      // Verify documents were processed
      expect(mockAddDocuments).toHaveBeenCalled();
    });

    test('syncWithMeili handles empty collection correctly', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      // Verify collection is empty
      const count = await messageModel.estimatedDocumentCount();
      expect(count).toBe(0);

      // Sync should complete without error even with 0 estimated documents
      await expect(messageModel.syncWithMeili()).resolves.not.toThrow();
    });

    test('estimatedDocumentCount returns count for non-empty collection', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      // Create documents
      await conversationModel.create({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test 1',
        endpoint: EModelEndpoint.openAI,
      });

      await conversationModel.create({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test 2',
        endpoint: EModelEndpoint.openAI,
      });

      const estimatedCount = await conversationModel.estimatedDocumentCount();
      expect(estimatedCount).toBeGreaterThanOrEqual(2);
    });

    test('estimatedDocumentCount is available on model', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;

      // Verify the method exists and is callable
      expect(typeof messageModel.estimatedDocumentCount).toBe('function');

      // Should be able to call it
      const result = await messageModel.estimatedDocumentCount();
      expect(typeof result).toBe('number');
      expect(result).toBeGreaterThanOrEqual(0);
    });

    test('syncWithMeili handles mix of syncable and TTL documents correctly', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});
      mockAddDocuments.mockClear();

      // Create syncable documents (expiredAt: null)
      await messageModel.create({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        expiredAt: null,
      });

      await messageModel.create({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: false,
        expiredAt: null,
      });

      // Create TTL documents (expiredAt set to a date)
      await messageModel.create({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        isTemporary: true,
        expiredAt: new Date(),
      });

      await messageModel.create({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: false,
        isTemporary: true,
        expiredAt: new Date(),
      });

      // estimatedDocumentCount should count all documents (both syncable and TTL)
      const estimatedCount = await messageModel.estimatedDocumentCount();
      expect(estimatedCount).toBe(4);

      // Actual syncable documents (expiredAt: null)
      const syncableCount = await messageModel.countDocuments({ expiredAt: null });
      expect(syncableCount).toBe(2);

      // Sync should complete successfully even though estimated count is higher than processed count
      await expect(messageModel.syncWithMeili()).resolves.not.toThrow();

      // Only syncable documents should be indexed (2 documents, not 4)
      // The mock should be called once per batch, and we have 2 documents
      expect(mockAddDocuments).toHaveBeenCalled();

      // Verify that only 2 documents were indexed (the syncable ones)
      const indexedCount = await messageModel.countDocuments({ _meiliIndex: true });
      expect(indexedCount).toBe(2);
    });
  });

  describe('New batch processing and retry functionality', () => {
    test('aborts a stalled HTTP response body while polling a deletion task', async () => {
      const realMeiliSearch = jest.requireActual<typeof import('meilisearch')>('meilisearch');
      let statusRequested = false;
      const server = createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/tasks/1') {
          statusRequested = true;
          res.flushHeaders();
          const fallback = setTimeout(() => res.end('{"status":"succeeded"}'), 2_000);
          res.on('close', () => clearTimeout(fallback));
        } else if (req.method === 'POST') {
          res.writeHead(202).end('{"taskUid":1}');
        } else {
          res.end('{}');
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      try {
        if (!address || typeof address === 'string') throw new Error('HTTP server has no port');
        const schema = new mongoose.Schema({ docId: String });
        schema.plugin(mongoMeili, {
          mongoose,
          host: `http://127.0.0.1:${address.port}`,
          apiKey: 'test-key',
          indexName: 'cleanup_deadline',
          primaryKey: 'docId',
        });
        const model = mongoose.model<DocumentWithMeiliIndex, SchemaWithMeiliMethods>(
          'CleanupDeadline',
          schema,
        );

        const timeout = AbortSignal.timeout;
        const deadline = jest
          .spyOn(AbortSignal, 'timeout')
          .mockImplementationOnce(() => timeout(500));
        try {
          jest
            .mocked(MeiliSearch)
            .mockImplementationOnce((config) => new realMeiliSearch.MeiliSearch(config));
          await expect(model.deleteFromMeili(['deleted-message'])).rejects.toThrow();
          expect(statusRequested).toBe(true);
          expect(deadline).toHaveBeenCalledWith(10_000);
        } finally {
          deadline.mockRestore();
          mongoose.deleteModel('CleanupDeadline');
        }
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    });

    test.each(['failed', 'canceled'])(
      'reports a %s deletion task after submission',
      async (status) => {
        const Message = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
        mockWaitForTask.mockResolvedValueOnce({ status });

        await expect(Message.deleteFromMeili(['deleted-message'])).rejects.toThrow(
          `Meili cleanup task 1 ended with ${status}`,
        );
        expect(mockDeleteDocuments).toHaveBeenCalledWith(['deleted-message']);
        expect(mockWaitForTask).toHaveBeenCalledWith(1, { timeOutMs: 10000, intervalMs: 100 });
      },
    );

    test('removes messages from a deleted conversation after an in-flight sync batch', async () => {
      const Message = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      const user = new mongoose.Types.ObjectId().toString();
      const conversationId = new mongoose.Types.ObjectId().toString();
      const [removed, kept] = ['removed', 'kept'].map((label) => ({
        _id: new mongoose.Types.ObjectId(),
        messageId: `${conversationId}-${label}`,
        conversationId: `${conversationId}-${label}`,
        user,
      }));
      await Message.collection.insertMany([removed, kept]);

      const indexedMessages = new Set([removed.messageId, kept.messageId]);
      const removeIndexed = async (ids: string[]) => {
        ids.forEach((id) => indexedMessages.delete(id));
        return { taskUid: 1 };
      };
      mockDeleteDocuments
        .mockImplementationOnce(removeIndexed)
        .mockImplementationOnce(removeIndexed);

      // Commit deletion and finish its cleanup before the stale batch reaches MeiliSearch.
      mockAddDocumentsInBatches.mockImplementationOnce(async () => {
        await mongoose.connection.transaction(async (session) => {
          await Message.deleteMany({ conversationId: removed.conversationId, user }, { session });
        });
        await Message.deleteFromMeili([removed.messageId]);
        indexedMessages.add(removed.messageId);
      });
      try {
        await Message.processSyncBatch(mockIndex(), [removed, kept]);

        expect(mockDeleteDocuments.mock.calls).toEqual([
          [[removed.messageId]],
          [[removed.messageId]],
        ]);
        expect([...indexedMessages]).toEqual([kept.messageId]);
        expect(await Message.collection.findOne({ _id: kept._id })).toMatchObject({
          _meiliIndex: true,
        });
      } finally {
        await Message.collection.deleteMany({ _id: { $in: [removed._id, kept._id] } });
      }
    });

    test('processSyncBatch uses addDocumentsInBatches', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();
      mockAddDocuments.mockClear();

      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Conversation',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      // Run sync which should call processSyncBatch internally
      await conversationModel.syncWithMeili();

      // Verify addDocumentsInBatches was called with explicit primaryKey
      expect(mockAddDocumentsInBatches).toHaveBeenCalledWith(expect.any(Array), undefined, {
        primaryKey: 'conversationId',
      });
    });

    test('addObjectToMeili retries on failure', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;

      // Mock addDocuments to fail twice then succeed
      mockAddDocuments
        .mockRejectedValueOnce(new Error('Network error'))
        .mockRejectedValueOnce(new Error('Network error'))
        .mockResolvedValueOnce({});

      // Create a document which triggers addObjectToMeili
      await conversationModel.create({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Retry',
        endpoint: EModelEndpoint.openAI,
      });

      // Wait for async operations to complete
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Verify addDocuments was called multiple times due to retries
      expect(mockAddDocuments).toHaveBeenCalledTimes(3);
    });

    test('getSyncProgress returns accurate progress information', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      // Insert documents directly to control the _meiliIndex flag
      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Indexed',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: true,
        expiredAt: null,
      });

      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Not Indexed',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      const progress = await conversationModel.getSyncProgress();

      expect(progress.totalDocuments).toBe(2);
      expect(progress.totalProcessed).toBe(1);
      expect(progress.isComplete).toBe(false);
    });

    test('getSyncProgress excludes TTL documents from counts', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      // Insert syncable documents (expiredAt: null)
      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Syncable Indexed',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: true,
        expiredAt: null,
      });

      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Syncable Not Indexed',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      // Insert TTL documents (expiredAt set) - these should NOT be counted
      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'TTL Document 1',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: true,
        expiredAt: new Date(),
      });

      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'TTL Document 2',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: new Date(),
      });

      const progress = await conversationModel.getSyncProgress();

      // Only syncable documents should be counted (2 total, 1 indexed)
      expect(progress.totalDocuments).toBe(2);
      expect(progress.totalProcessed).toBe(1);
      expect(progress.isComplete).toBe(false);
    });

    test('getSyncProgress shows completion when all syncable documents are indexed', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      // All syncable documents are indexed
      await messageModel.collection.insertOne({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        _meiliIndex: true,
        expiredAt: null,
      });

      await messageModel.collection.insertOne({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: false,
        _meiliIndex: true,
        expiredAt: null,
      });

      // Add TTL document - should not affect completion status
      await messageModel.collection.insertOne({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        _meiliIndex: false,
        expiredAt: new Date(),
      });

      const progress = await messageModel.getSyncProgress();

      expect(progress.totalDocuments).toBe(2);
      expect(progress.totalProcessed).toBe(2);
      expect(progress.isComplete).toBe(true);
    });
  });

  describe('Error handling in processSyncBatch', () => {
    test('syncWithMeili fails when processSyncBatch encounters addDocumentsInBatches error', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Insert a document to sync
      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Conversation',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      // Mock addDocumentsInBatches to fail
      mockAddDocumentsInBatches.mockRejectedValueOnce(new Error('MeiliSearch connection error'));

      // Sync should throw the error
      await expect(conversationModel.syncWithMeili()).rejects.toThrow(
        'MeiliSearch connection error',
      );

      // Verify the error was logged
      expect(mockAddDocumentsInBatches).toHaveBeenCalled();

      // Document should NOT be marked as indexed since sync failed
      // Note: direct collection.insertOne doesn't set default values, so _meiliIndex may be undefined
      const doc = await conversationModel.findOne({});
      expect(doc?._meiliIndex).not.toBe(true);
    });

    test('syncWithMeili fails when processSyncBatch encounters updateMany error', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Insert a document
      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test Conversation',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      // Mock addDocumentsInBatches to succeed but simulate updateMany failure
      mockAddDocumentsInBatches.mockResolvedValueOnce({});

      // Spy on updateMany and make it fail
      const updateManySpy = jest
        .spyOn(conversationModel, 'updateMany')
        .mockRejectedValueOnce(new Error('Database connection error'));

      // Sync should throw the error
      await expect(conversationModel.syncWithMeili()).rejects.toThrow('Database connection error');

      expect(updateManySpy).toHaveBeenCalled();

      // Restore original implementation
      updateManySpy.mockRestore();
    });

    test('processSyncBatch logs error and throws when addDocumentsInBatches fails', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      mockAddDocumentsInBatches.mockRejectedValueOnce(new Error('Network timeout'));

      await messageModel.collection.insertOne({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        _meiliIndex: false,
        expiredAt: null,
      });

      const indexMock = mockIndex();
      const documents = await messageModel.find({ _meiliIndex: false }).lean();

      // Should throw the error
      await expect(messageModel.processSyncBatch(indexMock, documents)).rejects.toThrow(
        'Network timeout',
      );

      expect(mockAddDocumentsInBatches).toHaveBeenCalled();
    });

    test('processSyncBatch handles empty document array gracefully', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      const indexMock = mockIndex();

      // Should not throw with empty array
      await expect(conversationModel.processSyncBatch(indexMock, [])).resolves.not.toThrow();

      // Should not call addDocumentsInBatches
      expect(mockAddDocumentsInBatches).not.toHaveBeenCalled();
    });

    test('syncWithMeili stops processing when batch fails and does not process remaining documents', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Create multiple documents
      for (let i = 0; i < 5; i++) {
        await conversationModel.collection.insertOne({
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: `Test Conversation ${i}`,
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: false,
          expiredAt: null,
        });
      }

      // Mock addDocumentsInBatches to fail on first call
      mockAddDocumentsInBatches.mockRejectedValueOnce(new Error('First batch failed'));

      // Sync should fail on the first batch
      await expect(conversationModel.syncWithMeili()).rejects.toThrow('First batch failed');

      // Should have attempted only once before failing
      expect(mockAddDocumentsInBatches).toHaveBeenCalledTimes(1);

      // No documents should be indexed since sync failed
      const indexedCount = await conversationModel.countDocuments({ _meiliIndex: true });
      expect(indexedCount).toBe(0);
    });

    test('error in processSyncBatch is properly logged before being thrown', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      const testError = new Error('Test error for logging');
      mockAddDocumentsInBatches.mockRejectedValueOnce(testError);

      await messageModel.collection.insertOne({
        messageId: new mongoose.Types.ObjectId(),
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        _meiliIndex: false,
        expiredAt: null,
      });

      const indexMock = mockIndex();
      const documents = await messageModel.find({ _meiliIndex: false }).lean();

      // Should throw the same error that was passed to it
      await expect(messageModel.processSyncBatch(indexMock, documents)).rejects.toThrow(testError);
    });

    test('syncWithMeili properly propagates processSyncBatch errors', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      await conversationModel.collection.insertOne({
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        title: 'Test',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: false,
        expiredAt: null,
      });

      const customError = new Error('Custom sync error');
      mockAddDocumentsInBatches.mockRejectedValueOnce(customError);

      // The error should propagate all the way up
      await expect(conversationModel.syncWithMeili()).rejects.toThrow('Custom sync error');
    });
  });

  describe('cleanupMeiliIndex', () => {
    let mockGetDocuments: jest.Mock;

    beforeEach(() => {
      mockGetDocuments = jest.fn();
      mockDeleteDocuments.mockClear();
      mockIndex.mockReturnValue({
        getRawInfo: jest.fn(),
        updateSettings: jest.fn(),
        addDocuments: mockAddDocuments,
        addDocumentsInBatches: mockAddDocumentsInBatches,
        updateDocuments: mockUpdateDocuments,
        deleteDocument: mockDeleteDocument,
        deleteDocuments: mockDeleteDocuments,
        getDocument: mockGetDocument,
        getDocuments: mockGetDocuments,
      });
    });

    test('cleanupMeiliIndex deletes orphaned documents from MeiliSearch', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      const existingConvoId = new mongoose.Types.ObjectId().toString();
      const orphanedConvoId1 = new mongoose.Types.ObjectId().toString();
      const orphanedConvoId2 = new mongoose.Types.ObjectId().toString();

      // Create one document in MongoDB
      await conversationModel.collection.insertOne({
        conversationId: existingConvoId,
        user: new mongoose.Types.ObjectId(),
        title: 'Existing Conversation',
        endpoint: EModelEndpoint.openAI,
        _meiliIndex: true,
        expiredAt: null,
      });

      // Mock MeiliSearch to return 3 documents (1 exists in MongoDB, 2 are orphaned)
      mockGetDocuments.mockResolvedValueOnce({
        results: [
          { conversationId: existingConvoId },
          { conversationId: orphanedConvoId1 },
          { conversationId: orphanedConvoId2 },
        ],
      });

      const indexMock = mockIndex();
      await conversationModel.cleanupMeiliIndex(indexMock, 'conversationId', 100, 0);

      // Should delete the 2 orphaned documents
      expect(mockDeleteDocuments).toHaveBeenCalledWith([orphanedConvoId1, orphanedConvoId2]);
    });

    test('cleanupMeiliIndex handles offset correctly when documents are deleted', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      const existingIds = [
        new mongoose.Types.ObjectId().toString(),
        new mongoose.Types.ObjectId().toString(),
        new mongoose.Types.ObjectId().toString(),
      ];

      const orphanedIds = [
        new mongoose.Types.ObjectId().toString(),
        new mongoose.Types.ObjectId().toString(),
      ];

      // Create existing documents in MongoDB
      for (const id of existingIds) {
        await messageModel.collection.insertOne({
          messageId: id,
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          _meiliIndex: true,
          expiredAt: null,
        });
      }

      // Mock MeiliSearch to return batches with mixed existing and orphaned documents
      // First batch: 3 documents (1 existing, 2 orphaned) with batchSize=3
      mockGetDocuments
        .mockResolvedValueOnce({
          results: [
            { messageId: existingIds[0] },
            { messageId: orphanedIds[0] },
            { messageId: orphanedIds[1] },
          ],
        })
        // Second batch: should use offset=1 (3 - 2 deleted = 1)
        // results.length=2 < batchSize=3, so loop should stop after this
        .mockResolvedValueOnce({
          results: [{ messageId: existingIds[1] }, { messageId: existingIds[2] }],
        });

      const indexMock = mockIndex();
      await messageModel.cleanupMeiliIndex(indexMock, 'messageId', 3, 0);

      // Should have called getDocuments with correct offsets
      expect(mockGetDocuments).toHaveBeenCalledTimes(2);
      expect(mockGetDocuments).toHaveBeenNthCalledWith(1, { limit: 3, offset: 0 });
      // After deleting 2 documents, offset should be: 0 + (3 - 2) = 1
      expect(mockGetDocuments).toHaveBeenNthCalledWith(2, { limit: 3, offset: 1 });

      // Should delete only the orphaned documents
      expect(mockDeleteDocuments).toHaveBeenCalledWith([orphanedIds[0], orphanedIds[1]]);
    });

    test('cleanupMeiliIndex preserves existing documents', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      const existingId1 = new mongoose.Types.ObjectId().toString();
      const existingId2 = new mongoose.Types.ObjectId().toString();

      // Create documents in MongoDB
      await conversationModel.collection.insertMany([
        {
          conversationId: existingId1,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 1',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
        {
          conversationId: existingId2,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 2',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
      ]);

      // Mock MeiliSearch to return the same documents
      mockGetDocuments.mockResolvedValueOnce({
        results: [{ conversationId: existingId1 }, { conversationId: existingId2 }],
      });

      const indexMock = mockIndex();
      await conversationModel.cleanupMeiliIndex(indexMock, 'conversationId', 100, 0);

      // Should NOT delete any documents
      expect(mockDeleteDocuments).not.toHaveBeenCalled();
    });

    test('cleanupMeiliIndex handles empty MeiliSearch index', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;

      // Mock empty MeiliSearch index
      mockGetDocuments.mockResolvedValueOnce({
        results: [],
      });

      const indexMock = mockIndex();
      await messageModel.cleanupMeiliIndex(indexMock, 'messageId', 100, 0);

      // Should not attempt to delete anything
      expect(mockDeleteDocuments).not.toHaveBeenCalled();
      expect(mockGetDocuments).toHaveBeenCalledTimes(1);
    });

    test('cleanupMeiliIndex stops when results.length < batchSize', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      const id1 = new mongoose.Types.ObjectId().toString();
      const id2 = new mongoose.Types.ObjectId().toString();

      await conversationModel.collection.insertMany([
        {
          conversationId: id1,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 1',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
        {
          conversationId: id2,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 2',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
      ]);

      // Mock: results.length (2) is less than batchSize (100), should process once and stop
      mockGetDocuments.mockResolvedValueOnce({
        results: [{ conversationId: id1 }, { conversationId: id2 }],
      });

      const indexMock = mockIndex();
      await conversationModel.cleanupMeiliIndex(indexMock, 'conversationId', 100, 0);

      // Should only call getDocuments once
      expect(mockGetDocuments).toHaveBeenCalledTimes(1);
      expect(mockDeleteDocuments).not.toHaveBeenCalled();
    });

    test('cleanupMeiliIndex handles multiple batches correctly', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      const existingIds = Array.from({ length: 5 }, () => new mongoose.Types.ObjectId().toString());
      const orphanedIds = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId().toString());

      // Create existing documents in MongoDB
      for (const id of existingIds) {
        await messageModel.collection.insertOne({
          messageId: id,
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          _meiliIndex: true,
          expiredAt: null,
        });
      }

      // Mock multiple batches with batchSize=3
      mockGetDocuments
        // Batch 1: 2 existing, 1 orphaned
        .mockResolvedValueOnce({
          results: [
            { messageId: existingIds[0] },
            { messageId: existingIds[1] },
            { messageId: orphanedIds[0] },
          ],
        })
        // Batch 2: offset should be 0 + (3 - 1) = 2
        .mockResolvedValueOnce({
          results: [
            { messageId: existingIds[2] },
            { messageId: orphanedIds[1] },
            { messageId: orphanedIds[2] },
          ],
        })
        // Batch 3: offset should be 2 + (3 - 2) = 3
        .mockResolvedValueOnce({
          results: [{ messageId: existingIds[3] }, { messageId: existingIds[4] }],
        });

      const indexMock = mockIndex();
      await messageModel.cleanupMeiliIndex(indexMock, 'messageId', 3, 0);

      expect(mockGetDocuments).toHaveBeenCalledTimes(3);
      expect(mockGetDocuments).toHaveBeenNthCalledWith(1, { limit: 3, offset: 0 });
      expect(mockGetDocuments).toHaveBeenNthCalledWith(2, { limit: 3, offset: 2 });
      expect(mockGetDocuments).toHaveBeenNthCalledWith(3, { limit: 3, offset: 3 });

      // Should have deleted orphaned documents in batches
      expect(mockDeleteDocuments).toHaveBeenCalledTimes(2);
      expect(mockDeleteDocuments).toHaveBeenNthCalledWith(1, [orphanedIds[0]]);
      expect(mockDeleteDocuments).toHaveBeenNthCalledWith(2, [orphanedIds[1], orphanedIds[2]]);
    });

    test('cleanupMeiliIndex handles delay between batches', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      const id1 = new mongoose.Types.ObjectId().toString();
      const id2 = new mongoose.Types.ObjectId().toString();

      await conversationModel.collection.insertMany([
        {
          conversationId: id1,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 1',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
        {
          conversationId: id2,
          user: new mongoose.Types.ObjectId(),
          title: 'Conversation 2',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: true,
          expiredAt: null,
        },
      ]);

      mockGetDocuments
        .mockResolvedValueOnce({
          results: [{ conversationId: id1 }],
        })
        .mockResolvedValueOnce({
          results: [{ conversationId: id2 }],
        })
        .mockResolvedValueOnce({
          results: [],
        });

      const indexMock = mockIndex();
      const startTime = Date.now();
      await conversationModel.cleanupMeiliIndex(indexMock, 'conversationId', 1, 100);
      const endTime = Date.now();

      // Should have taken at least 200ms due to delay (2 delays between 3 batches)
      expect(endTime - startTime).toBeGreaterThanOrEqual(200);
      expect(mockGetDocuments).toHaveBeenCalledTimes(3);
    });

    test('cleanupMeiliIndex handles errors gracefully', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;

      mockGetDocuments.mockRejectedValueOnce(new Error('MeiliSearch connection error'));

      const indexMock = mockIndex();

      // Should not throw, errors are caught and logged
      await expect(
        messageModel.cleanupMeiliIndex(indexMock, 'messageId', 100, 0),
      ).resolves.not.toThrow();
    });

    test('cleanupMeiliIndex with all documents being orphaned', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      const orphanedId1 = new mongoose.Types.ObjectId().toString();
      const orphanedId2 = new mongoose.Types.ObjectId().toString();
      const orphanedId3 = new mongoose.Types.ObjectId().toString();

      // MeiliSearch has documents but MongoDB is empty
      mockGetDocuments.mockResolvedValueOnce({
        results: [
          { conversationId: orphanedId1 },
          { conversationId: orphanedId2 },
          { conversationId: orphanedId3 },
        ],
      });

      const indexMock = mockIndex();
      await conversationModel.cleanupMeiliIndex(indexMock, 'conversationId', 100, 0);

      // Should delete all documents since none exist in MongoDB
      expect(mockDeleteDocuments).toHaveBeenCalledWith([orphanedId1, orphanedId2, orphanedId3]);
    });

    test('cleanupMeiliIndex adjusts offset to 0 when all batch documents are deleted', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      const orphanedIds = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId().toString());
      const existingId = new mongoose.Types.ObjectId().toString();

      // Create one existing document
      await messageModel.collection.insertOne({
        messageId: existingId,
        conversationId: new mongoose.Types.ObjectId(),
        user: new mongoose.Types.ObjectId(),
        isCreatedByUser: true,
        _meiliIndex: true,
        expiredAt: null,
      });

      mockGetDocuments
        // Batch 1: All 3 are orphaned
        .mockResolvedValueOnce({
          results: [
            { messageId: orphanedIds[0] },
            { messageId: orphanedIds[1] },
            { messageId: orphanedIds[2] },
          ],
        })
        // Batch 2: offset should be 0 + (3 - 3) = 0
        .mockResolvedValueOnce({
          results: [{ messageId: existingId }],
        });

      const indexMock = mockIndex();
      await messageModel.cleanupMeiliIndex(indexMock, 'messageId', 3, 0);

      expect(mockGetDocuments).toHaveBeenCalledTimes(2);
      expect(mockGetDocuments).toHaveBeenNthCalledWith(1, { limit: 3, offset: 0 });
      // After deleting all 3, offset remains at 0
      expect(mockGetDocuments).toHaveBeenNthCalledWith(2, { limit: 3, offset: 0 });

      expect(mockDeleteDocuments).toHaveBeenCalledWith([
        orphanedIds[0],
        orphanedIds[1],
        orphanedIds[2],
      ]);
    });
  });

  describe('processSyncBatch does not modify updatedAt timestamps', () => {
    test('syncWithMeili preserves original updatedAt on conversations', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      const pastDate = new Date('2024-01-15T12:00:00Z');

      // Insert documents with specific updatedAt timestamps using raw collection
      await conversationModel.collection.insertMany([
        {
          conversationId: new mongoose.Types.ObjectId().toString(),
          user: new mongoose.Types.ObjectId(),
          title: 'Old Conversation 1',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: false,
          expiredAt: null,
          createdAt: pastDate,
          updatedAt: pastDate,
        },
        {
          conversationId: new mongoose.Types.ObjectId().toString(),
          user: new mongoose.Types.ObjectId(),
          title: 'Old Conversation 2',
          endpoint: EModelEndpoint.openAI,
          _meiliIndex: false,
          expiredAt: null,
          createdAt: pastDate,
          updatedAt: pastDate,
        },
      ]);

      // Verify timestamps before sync
      const beforeSync = await conversationModel.find({}).lean();
      for (const doc of beforeSync) {
        expect(new Date(doc.updatedAt as Date).getTime()).toBe(pastDate.getTime());
      }

      // Run sync which calls processSyncBatch internally
      await conversationModel.syncWithMeili();

      // Verify _meiliIndex was updated
      const indexedCount = await conversationModel.countDocuments({ _meiliIndex: true });
      expect(indexedCount).toBe(2);

      // Verify updatedAt was NOT modified
      const afterSync = await conversationModel.find({}).lean();
      for (const doc of afterSync) {
        expect(new Date(doc.updatedAt as Date).getTime()).toBe(pastDate.getTime());
      }
    });

    test('syncWithMeili preserves original updatedAt on messages', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      const pastDate = new Date('2023-06-01T08:30:00Z');

      await messageModel.collection.insertMany([
        {
          messageId: new mongoose.Types.ObjectId().toString(),
          conversationId: new mongoose.Types.ObjectId().toString(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          _meiliIndex: false,
          expiredAt: null,
          createdAt: pastDate,
          updatedAt: pastDate,
        },
        {
          messageId: new mongoose.Types.ObjectId().toString(),
          conversationId: new mongoose.Types.ObjectId().toString(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: false,
          _meiliIndex: false,
          expiredAt: null,
          createdAt: pastDate,
          updatedAt: pastDate,
        },
      ]);

      const beforeSync = await messageModel.find({}).lean();
      for (const doc of beforeSync) {
        expect(new Date(doc.updatedAt as Date).getTime()).toBe(pastDate.getTime());
      }

      await messageModel.syncWithMeili();

      const indexedCount = await messageModel.countDocuments({ _meiliIndex: true });
      expect(indexedCount).toBe(2);

      const afterSync = await messageModel.find({}).lean();
      for (const doc of afterSync) {
        expect(new Date(doc.updatedAt as Date).getTime()).toBe(pastDate.getTime());
      }
    });
  });

  describe('Missing _meiliIndex property handling in sync process', () => {
    test('syncWithMeili includes documents with missing _meiliIndex', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Insert documents with different _meiliIndex states
      await conversationModel.collection.insertMany([
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'Missing _meiliIndex',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          // _meiliIndex is not set (missing/undefined)
        },
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'Explicit false',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          _meiliIndex: false,
        },
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'Already indexed',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          _meiliIndex: true,
        },
      ]);

      // Run sync
      await conversationModel.syncWithMeili();

      // Should have processed 2 documents (missing and false, but not true)
      expect(mockAddDocumentsInBatches).toHaveBeenCalled();

      // Check that both documents without _meiliIndex=true are now indexed
      const indexedCount = await conversationModel.countDocuments({
        expiredAt: null,
        _meiliIndex: true,
      });
      expect(indexedCount).toBe(3); // All 3 should now be indexed

      // Verify documents with missing _meiliIndex were updated
      const docsWithMissingIndex = await conversationModel.countDocuments({
        expiredAt: null,
        title: 'Missing _meiliIndex',
        _meiliIndex: true,
      });
      expect(docsWithMissingIndex).toBe(1);
    });

    test('getSyncProgress counts documents with missing _meiliIndex as not indexed', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});

      // Insert documents with different _meiliIndex states
      await messageModel.collection.insertMany([
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          _meiliIndex: true,
        },
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          _meiliIndex: false,
        },
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          // _meiliIndex is missing
        },
      ]);

      const progress = await messageModel.getSyncProgress();

      // Total should be 3
      expect(progress.totalDocuments).toBe(3);
      // Only 1 is indexed (with _meiliIndex: true)
      expect(progress.totalProcessed).toBe(1);
      // Not complete since 2 documents are not indexed
      expect(progress.isComplete).toBe(false);
    });

    test('query with _meiliIndex: { $ne: true } includes missing values', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});

      // Insert documents with different _meiliIndex states
      await conversationModel.collection.insertMany([
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'Missing',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          // _meiliIndex is missing
        },
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'False',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          _meiliIndex: false,
        },
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'True',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          _meiliIndex: true,
        },
      ]);

      // Query for documents where _meiliIndex is not true (used in syncWithMeili)
      const unindexedDocs = await conversationModel.find({
        expiredAt: null,
        _meiliIndex: { $ne: true },
      });

      // Should find 2 documents (missing and false, but not true)
      expect(unindexedDocs.length).toBe(2);
      const titles = unindexedDocs.map((doc) => doc.title).sort();
      expect(titles).toEqual(['False', 'Missing']);
    });

    test('syncWithMeili processes all documents where _meiliIndex is not true', async () => {
      const messageModel = createMessageModel(mongoose) as unknown as SchemaWithMeiliMethods;
      await messageModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Create a mix of documents with missing and false _meiliIndex
      await messageModel.collection.insertMany([
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          // _meiliIndex missing
        },
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          _meiliIndex: false,
        },
        {
          messageId: new mongoose.Types.ObjectId(),
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          isCreatedByUser: true,
          expiredAt: null,
          // _meiliIndex missing
        },
      ]);

      // Count documents that should be synced (where _meiliIndex: { $ne: true })
      const toSyncCount = await messageModel.countDocuments({
        expiredAt: null,
        _meiliIndex: { $ne: true },
      });
      expect(toSyncCount).toBe(3); // All 3 should be synced

      await messageModel.syncWithMeili();

      // All should now be indexed
      const indexedCount = await messageModel.countDocuments({
        expiredAt: null,
        _meiliIndex: true,
      });
      expect(indexedCount).toBe(3);
    });

    test('syncWithMeili treats missing _meiliIndex same as false', async () => {
      const conversationModel = createConversationModel(
        mongoose,
      ) as unknown as SchemaWithMeiliMethods;
      await conversationModel.deleteMany({});
      mockAddDocumentsInBatches.mockClear();

      // Insert one document with missing _meiliIndex and one with false
      await conversationModel.collection.insertMany([
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'Missing',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          // _meiliIndex is missing
        },
        {
          conversationId: new mongoose.Types.ObjectId(),
          user: new mongoose.Types.ObjectId(),
          title: 'False',
          endpoint: EModelEndpoint.openAI,
          expiredAt: null,
          _meiliIndex: false,
        },
      ]);

      // Both should be picked up by the sync query
      const toSync = await conversationModel.find({
        expiredAt: null,
        _meiliIndex: { $ne: true },
      });
      expect(toSync.length).toBe(2);

      await conversationModel.syncWithMeili();

      // Both should be indexed after sync
      const afterSync = await conversationModel.find({
        expiredAt: null,
        _meiliIndex: true,
      });
      expect(afterSync.length).toBe(2);
    });
  });
});
