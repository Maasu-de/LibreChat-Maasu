import { logger } from '@librechat/data-schemas';
import type { ConversationMethods, ToolCallMethods } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import {
  deleteConvoSharedLinksWithCleanup,
  deleteAllSharedLinksWithCleanup,
} from '~/shared-links/service';
import { commitAuditedChatDeletion } from './audit';

type DeletionRequest = Pick<ServerRequest, 'user'>;
type ConversationDeletionResponse = Awaited<ReturnType<ConversationMethods['deleteConvos']>> & {
  cleanupFailures?: string[];
};

export async function deleteGovernanceConversations(
  req: DeletionRequest,
  db: Pick<ConversationMethods, 'deleteConvos'> & Pick<ToolCallMethods, 'deleteToolCalls'>,
  conversationId?: string,
): Promise<ConversationDeletionResponse> {
  const user = req.user?.id;
  if (!user) throw new Error('Authenticated user is required');
  const {
    conversationIds: _conversationIds,
    cleanup,
    cleanupSearch,
    ...result
  } = await commitAuditedChatDeletion(req, async (session) => {
    const result = await db.deleteConvos(user, conversationId ? { conversationId } : {}, session);
    return {
      result,
      deletedCount: result.deletedCount,
      resource: conversationId
        ? { scope: 'conversation', conversation_id: conversationId }
        : { scope: 'all_conversations', conversation_ids: result.conversationIds },
    };
  });

  if (conversationId && result.deletedCount === 0) return result;
  const tasks = {
    conversation_metadata: cleanup,
    search_index: cleanupSearch,
    tool_calls: () => db.deleteToolCalls(user, conversationId),
    shared_links: () =>
      conversationId
        ? deleteConvoSharedLinksWithCleanup(user, conversationId, { awaitPermissions: true })
        : deleteAllSharedLinksWithCleanup(user, { awaitPermissions: true }),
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
