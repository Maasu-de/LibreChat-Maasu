import { logger } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import {
  deleteAllSharedLinksWithCleanup,
  deleteConvoSharedLinksWithCleanup,
} from '~/shared-links/service';
import { createConversationDeletionAudit } from './audit';

export async function deleteGovernedConversations(
  actor: ServerRequest['user'],
  conversationId: string | undefined,
  db: Pick<AllMethods, 'deleteConversationHistory' | 'deleteToolCalls'>,
): ReturnType<AllMethods['deleteConversationHistory']> {
  if (!actor?.id) throw new Error('User not authenticated');
  const user = actor.id;
  const bulk = conversationId === undefined;
  const recordAudit = createConversationDeletionAudit(actor, bulk ? 'all' : 'single');
  const result = await db.deleteConversationHistory(user, conversationId, recordAudit);
  if (!bulk && result.deletedCount === 0) return result;

  const cleanup = [
    ['tool calls', () => db.deleteToolCalls(user, conversationId)],
    [
      'shared links',
      () =>
        bulk
          ? deleteAllSharedLinksWithCleanup(user)
          : deleteConvoSharedLinksWithCleanup(user, conversationId),
    ],
  ] as const;
  await Promise.all(
    cleanup.map(async ([name, run]) => {
      try {
        await run();
      } catch (error) {
        logger.error(`[Conversation deletion] Post-commit ${name} cleanup failed`, error);
      }
    }),
  );
  return result;
}
