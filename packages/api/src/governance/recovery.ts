import { runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type { createMethods } from '@librechat/data-schemas';
import type { SerializableJobData } from '~/stream/interfaces/IJobStore';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { ContentTypes, isTerminalMCPCall, parseTextParts } from 'librechat-data-provider';
import { filterPersistableAbortContent } from '~/stream/abortContent';
import { buildAbortedResponseMetadata } from '~/agents/usage';
import { projectMCPContent, unknownMCPOutcomeMessage } from './operation';

type MessageMethods = Pick<
  ReturnType<typeof createMethods>,
  'getMessages' | 'getConvo' | 'updateMessage' | 'saveMessage'
>;

type ResponseJob = Pick<
  SerializableJobData,
  | 'responseMessageId'
  | 'conversationId'
  | 'userId'
  | 'tenantId'
  | 'governedCalls'
  | 'generationId'
  | 'userMessage'
  | 'sender'
  | 'endpoint'
  | 'iconURL'
  | 'model'
  | 'tokenUsage'
  | 'contextUsage'
>;

export function createMCPPartialWriter(
  messages: MessageMethods,
): (
  job: ResponseJob,
  content: Agents.MessageContentComplex[],
  interrupted?: boolean,
) => Promise<Agents.MessageContentComplex[] | undefined> {
  return async (job, content, interrupted = false) => {
    const { responseMessageId, conversationId, userId, tenantId, governedCalls, generationId } =
      job;
    const parentMessageId = job.userMessage?.messageId;
    if (!responseMessageId || !conversationId || !parentMessageId || !governedCalls) return;
    return tenantStorage.run({ tenantId, userId }, async () => {
      const [saved] = await messages.getMessages(
        { messageId: responseMessageId, user: userId },
        '+finalizedMCPGeneration',
      );
      if (
        saved &&
        (saved.isCreatedByUser ||
          saved.conversationId !== conversationId ||
          saved.parentMessageId !== parentMessageId)
      )
        return;
      const existing = [...(saved?.content ?? [])] as Agents.MessageContentComplex[];
      if (saved && (!saved.unfinished || saved.finalizedMCPGeneration === generationId)) {
        return existing;
      }
      if (existing.length === 0 && saved?.text) {
        existing.push({ type: ContentTypes.TEXT, text: saved.text });
      }
      if (!(await messages.getConvo(userId, conversationId))) return;

      let stopped: Agents.MessageContentComplex[];
      if (interrupted) {
        const records = Object.fromEntries(
          Object.entries(governedCalls).map(([id, record]) => [
            id,
            { ...record, status: 'OUTCOME_UNKNOWN' as const, resultApprovalStatus: undefined },
          ]),
        );
        stopped = withInterruptionNotice(
          projectMCPContent(interruptMCPContent(existing), records, true),
        );
      } else {
        const live = filterPersistableAbortContent(content) as Agents.MessageContentComplex[];
        stopped = projectMCPContent(live.length ? live : existing, governedCalls, true, existing);
      }
      const text = parseTextParts(stopped as TMessageContentParts[]);
      const metadata = interrupted ? undefined : buildAbortedResponseMetadata(job);
      if (saved) {
        await messages.updateMessage(userId, {
          messageId: responseMessageId,
          content: stopped,
          text,
          finalizedMCPGeneration: generationId,
          ...(metadata && { metadata }),
        });
        return stopped;
      }
      const [parent] = await messages.getMessages({
        messageId: parentMessageId,
        conversationId,
        user: userId,
        isCreatedByUser: true,
        governedMCPResponses: { $elemMatch: { responseMessageId, generationId } },
      });
      if (!parent || (parent.expiredAt && parent.expiredAt.getTime() <= Date.now())) return;
      const created = await messages.saveMessage(
        { userId },
        {
          messageId: responseMessageId,
          conversationId,
          parentMessageId,
          content: stopped,
          text,
          sender: job.sender ?? 'AI',
          endpoint: job.endpoint ?? parent.endpoint,
          iconURL: job.iconURL ?? parent.iconURL,
          model: job.model ?? parent.model,
          isCreatedByUser: false,
          metadata,
          unfinished: true,
          isTemporary: parent.isTemporary,
          expiredAt: parent.expiredAt,
        },
        { finalizedMCPGeneration: generationId },
      );
      return created ? stopped : undefined;
    });
  };
}

function withInterruptionNotice(
  content: Agents.MessageContentComplex[],
): Agents.MessageContentComplex[] {
  return content.some(
    (part) => part?.type === ContentTypes.TEXT && part.text === unknownMCPOutcomeMessage,
  )
    ? content
    : [...content, { type: ContentTypes.TEXT, text: unknownMCPOutcomeMessage }];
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
export async function recoverSavedMCPHistory(messages: MessageMethods): Promise<void> {
  const persist = createMCPPartialWriter(messages);
  const prompts = await runAsSystem(() =>
    messages.getMessages(
      { isCreatedByUser: true, 'governedMCPResponses.0': { $exists: true } },
      'messageId user tenantId conversationId +governedMCPResponses',
      { sort: false },
    ),
  );
  for (const prompt of prompts) {
    const userId = prompt.user?.toString();
    if (!userId || !prompt.messageId || !prompt.conversationId) continue;
    const generations = new Map(
      prompt.governedMCPResponses?.map(({ responseMessageId, generationId }) => [
        responseMessageId,
        generationId,
      ]),
    );
    for (const [responseMessageId, generationId] of generations) {
      await persist(
        {
          conversationId: prompt.conversationId,
          userId,
          tenantId: prompt.tenantId,
          userMessage: { messageId: prompt.messageId },
          responseMessageId,
          generationId,
          governedCalls: {},
        },
        [],
        true,
      );
    }
  }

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
