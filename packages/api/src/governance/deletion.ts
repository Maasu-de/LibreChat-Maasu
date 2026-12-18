import mongoose from 'mongoose';
import { deletedConversations, logger } from '@librechat/data-schemas';
import type { ConversationMethods, IConversation, ToolCallMethods } from '@librechat/data-schemas';
import type { Model, Types } from 'mongoose';
import type { ServerRequest } from '~/types/http';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import {
  deleteConvoSharedLinksWithCleanup,
  deleteAllSharedLinksWithCleanup,
} from '~/shared-links/service';
import { commitAuditedChatDeletion } from './audit';

type DeletionRequest = Pick<ServerRequest, 'user'>;
type ConversationDeletionResponse = Awaited<ReturnType<ConversationMethods['deleteConvos']>> & {
  cleanupFailures?: string[];
};

export async function isGovernanceConversationDeleted(
  user: string,
  conversationId: string,
): Promise<boolean> {
  return (
    (await deletedConversations(mongoose).findOne(
      { _id: { user, conversationId } },
      { readPreference: 'primary' },
    )) != null
  );
}

async function findBulkCleanupRecords(
  model: Model<{ conversationId: string; createdAt?: Date }>,
  user: string,
  deletedIds: string[],
  startedAt: Date,
): Promise<Types.ObjectId[]> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  // Capture exact records first and leave newly created data for surviving chats alone,
  // even if a generation has yet to save its conversation.
  const records = await model
    .find({
      user,
      $or: [
        { conversationId: { $in: deletedIds } },
        { createdAt: { $lte: startedAt } },
        { createdAt: { $exists: false } },
      ],
    })
    .select('_id conversationId')
    .read('primary')
    .lean();
  const deleted = new Set(deletedIds);
  const possibleOrphans = new Set<string>();
  for (const record of records) {
    if (!deleted.has(record.conversationId)) possibleOrphans.add(record.conversationId);
  }
  const survivingIds = possibleOrphans.size
    ? await Conversation.distinct('conversationId', {
        user,
        conversationId: { $in: [...possibleOrphans] },
      }).read('primary')
    : [];
  const surviving = new Set(survivingIds);
  return records.filter((record) => !surviving.has(record.conversationId)).map(({ _id }) => _id);
}

export async function deleteGovernanceConversations(
  req: DeletionRequest,
  db: Pick<ConversationMethods, 'deleteConvos'> & Pick<ToolCallMethods, 'deleteToolCalls'>,
  conversationId?: string,
): Promise<ConversationDeletionResponse> {
  const user = req.user?.id;
  if (!user) throw new Error('Authenticated user is required');
  const startedAt = new Date();
  const { conversationIds, alreadyDeleted, cleanup, cleanupSearch, ...result } =
    await commitAuditedChatDeletion(req, async (session) => {
      const result = await db.deleteConvos(user, conversationId ? { conversationId } : {}, session);
      return {
        result,
        deletedCount: result.deletedCount,
        resource: conversationId
          ? { scope: 'conversation', conversation_id: conversationId }
          : { scope: 'all_conversations', conversation_ids: result.conversationIds },
      };
    });

  if (conversationId && result.deletedCount === 0 && !alreadyDeleted) return result;
  const tasks = {
    active_generation: async () => {
      const ids = conversationId ? [conversationId] : conversationIds;
      const outcomes = await Promise.allSettled(
        ids.map((id) =>
          GenerationJobManager.abortJob(id, {
            userId: user,
            tenantId: req.user?.tenantId ?? undefined,
          }),
        ),
      );
      if (outcomes.some((outcome) => outcome.status === 'rejected')) {
        throw new Error('Could not stop deleted conversation generations');
      }
    },
    conversation_metadata: cleanup,
    search_index: cleanupSearch,
    tool_calls: async () => {
      if (conversationId) return db.deleteToolCalls(user, conversationId);
      const recordIds = await findBulkCleanupRecords(
        mongoose.models.ToolCall,
        user,
        conversationIds,
        startedAt,
      );
      if (recordIds.length) await db.deleteToolCalls(user, undefined, { recordIds });
    },
    shared_links: async () => {
      if (conversationId) {
        return deleteConvoSharedLinksWithCleanup(user, conversationId, { awaitPermissions: true });
      }
      const recordIds = await findBulkCleanupRecords(
        mongoose.models.SharedLink,
        user,
        conversationIds,
        startedAt,
      );
      if (recordIds.length) {
        await deleteAllSharedLinksWithCleanup(user, { awaitPermissions: true, recordIds });
      }
    },
  };
  const entries = Object.entries(tasks);
  const outcomes = await Promise.allSettled(entries.map(async ([, run]) => run()));
  const cleanupFailures = entries.flatMap(([name], index) =>
    outcomes[index].status === 'rejected' ? [name] : [],
  );
  if (!cleanupFailures.length) return result;

  logger.warn('[Governance deletion] Post-commit cleanup failed', { cleanupFailures });
  return { ...result, cleanupFailures };
}
