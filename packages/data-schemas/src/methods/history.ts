import type { ClientSession, Model } from 'mongoose';
import type { DocumentWithMeiliIndex, HistorySearchMethods } from '~/models/plugins/mongoMeili';
import type { IConversation, IMessage } from '~/types';
import { getTenantId } from '~/config/tenantContext';
import logger from '~/config/winston';

type Mongoose = typeof import('mongoose');
type HistoryDocument = IConversation | IMessage;

const historySessions = new WeakSet<ClientSession>();

export function isHistorySession(session?: ClientSession | null): boolean {
  return session != null && historySessions.has(session);
}

export async function transactHistory<T>(
  mongoose: Mongoose,
  operation: (session: ClientSession) => Promise<T>,
): Promise<T> {
  const session = await mongoose.startSession();
  historySessions.add(session);
  try {
    return await session.withTransaction(operation, { writeConcern: { w: 'majority' } });
  } finally {
    historySessions.delete(session);
    await session.endSession();
  }
}

function historyState(mongoose: Mongoose) {
  if (!mongoose.connection.db) throw new Error('Conversation history database unavailable');
  return mongoose.connection.db.collection<{ _id: string; deleted?: boolean; revision?: number }>(
    'conversation_history_state',
  );
}

function historyKey(user: string, conversationId: string) {
  return JSON.stringify([getTenantId() ?? null, user, conversationId]);
}

/** Both saves and deletes write the same state row so MongoDB orders them across processes. */
async function lockHistory(
  mongoose: Mongoose,
  session: ClientSession,
  user: string,
  conversationId: string,
): Promise<boolean> {
  try {
    const state = await historyState(mongoose).findOneAndUpdate(
      { _id: historyKey(user, conversationId) },
      { $inc: { revision: 1 } },
      { session, upsert: true, returnDocument: 'after' },
    );
    return state?.deleted !== true;
  } catch (error) {
    // A concurrent first write may insert this exact key before our upsert.
    if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) {
      error.addErrorLabel('TransientTransactionError');
    }
    throw error;
  }
}

export async function markHistoryDeleted(
  mongoose: Mongoose,
  session: ClientSession,
  user: string,
  conversationIds: string[],
): Promise<void> {
  try {
    // eslint-disable-next-line no-restricted-syntax -- These native collection keys include the tenant and owner.
    await historyState(mongoose).bulkWrite(
      conversationIds.map((id) => ({
        updateOne: {
          filter: { _id: historyKey(user, id) },
          update: { $set: { deleted: true } },
          upsert: true,
        },
      })),
      { session },
    );
  } catch (error) {
    if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) {
      error.addErrorLabel('TransientTransactionError');
    }
    throw error;
  }
}

export function getHistorySearch<T extends HistoryDocument>(model: Model<T>) {
  return model as Model<T> & Partial<HistorySearchMethods>;
}

export async function withHistoryWrite<T>(
  mongoose: Mongoose,
  user: string,
  conversationIds: string[],
  save: (session: ClientSession) => Promise<T>,
): Promise<T | null> {
  return await transactHistory(mongoose, async (session) => {
    for (const id of conversationIds) {
      if (!(await lockHistory(mongoose, session, user, id))) return null;
    }
    return await save(session);
  });
}

export async function indexHistoryDocument<T extends HistoryDocument>(
  mongoose: Mongoose,
  model: Model<T>,
  user: string,
  document: T,
): Promise<void> {
  const search = getHistorySearch(model);
  if (search.indexHistoryDocument) {
    try {
      await search.indexHistoryDocument(document as DocumentWithMeiliIndex);
      const conversationId = document.conversationId;
      if (
        conversationId &&
        (await historyState(mongoose).findOne({
          _id: historyKey(user, conversationId),
          deleted: true,
        }))
      ) {
        await search.deleteHistorySearchDocuments?.([
          'messageId' in document ? document.messageId : conversationId,
        ]);
      }
    } catch (error) {
      logger.error('[Conversation history] Post-commit search update failed', error);
    }
  }
}
