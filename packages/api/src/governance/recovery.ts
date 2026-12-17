import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { Agents } from 'librechat-data-provider';
import { ContentTypes, isTerminalMCPCall } from 'librechat-data-provider';
import { projectMCPContent, unknownMCPOutcomeMessage } from './operation';

type MessageMethods = Pick<
  ReturnType<typeof createMethods>,
  'getMessages' | 'updateMessage' | 'saveMessage'
>;

export function createMCPPartialWriter(
  messages: MessageMethods,
): (
  job: SerializableJobData,
  content: Agents.MessageContentComplex[],
  interrupted?: boolean,
) => Promise<Agents.MessageContentComplex[] | undefined> {
  return async (job, content, interrupted = false) => {
    const { responseMessageId, conversationId, userId, tenantId, governedCalls } = job;
    if (!responseMessageId || !conversationId || !governedCalls) return;
    return tenantStorage.run({ tenantId, userId }, async () => {
      const [saved] = await messages.getMessages({
        messageId: responseMessageId,
        conversationId,
        user: userId,
        isCreatedByUser: false,
      });
      if (interrupted) {
        const existing = (saved?.content ?? []) as Agents.MessageContentComplex[];
        const records = Object.fromEntries(
          Object.entries(governedCalls).map(([id, record]) => [
            id,
            { ...record, status: 'OUTCOME_UNKNOWN' as const, resultApprovalStatus: undefined },
          ]),
        );
        const stopped = projectMCPContent(interruptMCPContent(existing), records, true);
        if (saved) {
          await messages.updateMessage(userId, { messageId: responseMessageId, content: stopped });
          return stopped;
        }
        const parentMessageId = job.userMessage?.messageId;
        if (!parentMessageId) return;
        const [parent] = await messages.getMessages({
          messageId: parentMessageId,
          conversationId,
          user: userId,
          isCreatedByUser: true,
        });
        if (!parent) return;
        const notice: Agents.MessageContentComplex[] = [
          { type: ContentTypes.TEXT, text: unknownMCPOutcomeMessage },
          ...stopped,
        ];
        const created = await messages.saveMessage(
          { userId },
          {
            messageId: responseMessageId,
            conversationId,
            parentMessageId,
            content: notice,
            text: unknownMCPOutcomeMessage,
            sender: job.sender ?? 'AI',
            endpoint: job.endpoint,
            iconURL: job.iconURL,
            model: job.model,
            isCreatedByUser: false,
            unfinished: true,
            isTemporary: parent.isTemporary,
            expiredAt: parent.expiredAt,
          },
        );
        return created ? notice : undefined;
      }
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

function interruptMCPContent(
  content: Agents.MessageContentComplex[],
): Agents.MessageContentComplex[] {
  return content.map((part) => {
    const call = part?.type === 'tool_call' ? part.tool_call : undefined;
    const view = call?.governedMCP;
    if (!view || !call) return part;
    const status = isTerminalMCPCall(view.status) ? view.status : 'OUTCOME_UNKNOWN';
    const resultApprovalStatus =
      view.resultApprovalStatus === 'PENDING' ? 'CANCELLED' : view.resultApprovalStatus;
    return {
      ...part,
      tool_call: { ...call, governedMCP: { ...view, status, resultApprovalStatus } },
    };
  });
}

/** Before traffic resumes, settle saved projections whose operation records are gone. */
export async function recoverSavedMCPHistory(
  messages: Pick<MessageMethods, 'getMessages' | 'updateMessage'>,
): Promise<void> {
  const partial = await runAsSystem(() =>
    messages.getMessages(
      {
        unfinished: true,
        $or: [
          {
            'content.tool_call.governedMCP.status': { $in: ['PENDING', 'APPROVED', 'DISPATCHED'] },
          },
          { 'content.tool_call.governedMCP.resultApprovalStatus': 'PENDING' },
        ],
      },
      'messageId user tenantId content',
      { sort: false },
    ),
  );
  for (const saved of partial) {
    const userId = saved.user?.toString();
    if (!userId || !saved.messageId) continue;
    const content = interruptMCPContent((saved.content ?? []) as Agents.MessageContentComplex[]);
    await tenantStorage.run({ userId, tenantId: saved.tenantId }, async () => {
      await messages.updateMessage(userId, { messageId: saved.messageId, content });
    });
  }
}
