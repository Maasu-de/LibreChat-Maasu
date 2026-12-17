import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { Agents } from 'librechat-data-provider';
import { isTerminalMCPCall } from 'librechat-data-provider';
import { projectMCPContent, stoppedMCPStatus } from './operation';

type MessageMethods = Pick<ReturnType<typeof createMethods>, 'getMessages' | 'updateMessage'>;

export function createMCPPartialWriter(
  messages: MessageMethods,
): (
  job: SerializableJobData,
  content: Agents.MessageContentComplex[],
) => Promise<Agents.MessageContentComplex[] | undefined> {
  return async (job, content) => {
    const { responseMessageId, conversationId, userId, tenantId, governedCalls } = job;
    if (!responseMessageId || !conversationId || !governedCalls) return;
    return tenantStorage.run({ tenantId, userId }, async () => {
      const [saved] = await messages.getMessages({
        messageId: responseMessageId,
        conversationId,
        user: userId,
        isCreatedByUser: false,
      });
      if (!saved) return;
      const existing = (saved.content ?? []) as Agents.MessageContentComplex[];
      const stopped = projectMCPContent(
        existing.length ? existing : content,
        governedCalls,
        true,
        content,
      );
      await messages.updateMessage(userId, {
        messageId: responseMessageId,
        content: stopped,
        unfinished: true,
      });
      return stopped;
    });
  };
}

/** Before traffic resumes, settle the last checked projections saved by the volatile job store. */
export async function recoverVolatileMCPHistory(messages: MessageMethods): Promise<void> {
  const partial = await runAsSystem(() =>
    messages.getMessages(
      {
        unfinished: true,
        'content.tool_call.governedMCP.status': { $in: ['PENDING', 'APPROVED', 'DISPATCHED'] },
      },
      'messageId user tenantId content',
      { sort: false },
    ),
  );
  for (const saved of partial) {
    const userId = saved.user?.toString();
    if (!userId || !saved.messageId) continue;
    const content = ((saved.content ?? []) as Agents.MessageContentComplex[]).map((part) => {
      const call = part?.type === 'tool_call' ? part.tool_call : undefined;
      const view = call?.governedMCP;
      if (!view || !call || isTerminalMCPCall(view.status)) return part;
      return {
        ...part,
        tool_call: {
          ...call,
          governedMCP: { ...view, status: stoppedMCPStatus(view.status, true) },
        },
      };
    });
    await tenantStorage.run({ userId, tenantId: saved.tenantId }, async () => {
      await messages.updateMessage(userId, { messageId: saved.messageId, content });
    });
  }
}
