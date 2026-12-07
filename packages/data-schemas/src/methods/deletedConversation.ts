import type { ClientSession, mongo } from 'mongoose';

type ConversationKey = { user: string; conversationId: string };

export function deletedConversations(
  mongoose: typeof import('mongoose'),
): mongo.Collection<{ _id: ConversationKey }> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Conversation deletion database unavailable');
  return db.collection<{ _id: ConversationKey }>('governance_deleted_conversations');
}

export async function lockConversationWrites(
  mongoose: typeof import('mongoose'),
  user: string,
  conversationIds: string[],
  session: ClientSession,
): Promise<void> {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Conversation deletion database unavailable');
  const writes = db.collection<{ _id: ConversationKey; revision: number }>(
    'governance_conversation_writes',
  );

  // The write conflicts with saves or deletions after this transaction's snapshot,
  // including when there was no conversation document to lock in that snapshot.
  // eslint-disable-next-line no-restricted-syntax -- The native collection keys every write by user.
  await writes.bulkWrite(
    [...conversationIds].sort().map((conversationId) => ({
      updateOne: {
        filter: { _id: { user, conversationId } },
        update: { $inc: { revision: 1 } },
        upsert: true,
      },
    })),
    { session },
  );
}

export async function lockLiveConversationWrites(
  mongoose: typeof import('mongoose'),
  user: string,
  conversationIds: string[],
  session: ClientSession,
): Promise<boolean> {
  const deleted = await deletedConversations(mongoose).findOne(
    { _id: { $in: conversationIds.map((conversationId) => ({ user, conversationId })) } },
    { session },
  );
  if (deleted) return false;

  await lockConversationWrites(mongoose, user, conversationIds, session);
  return true;
}
