import { StepTypes, ToolCallTypes } from 'librechat-data-provider';
import type { StandardGraph } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { ServerSentEvent } from '~/types';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';

jest.spyOn(console, 'log').mockImplementation();

function createInMemoryManager(): GenerationJobManagerClass {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60000 }),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  return manager;
}

class SnapshotReplayJobStore extends InMemoryJobStore {
  async getJob(streamId: string) {
    const job = await super.getJob(streamId);
    return job ? { ...job } : null;
  }

  async updateJob(streamId: string, updates: Parameters<InMemoryJobStore['updateJob']>[1]) {
    if (updates.replayEvents) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await super.updateJob(streamId, updates);
  }
}

function createSnapshotReplayManager(): GenerationJobManagerClass {
  const manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new SnapshotReplayJobStore({ ttlAfterComplete: 60000 }),
    eventTransport: new InMemoryEventTransport(),
    isRedis: false,
  });
  manager.initialize();
  return manager;
}

describe('GenerationJobManager resume replay events', () => {
  let manager: GenerationJobManagerClass | undefined;

  afterEach(async () => {
    await manager?.destroy();
    manager = undefined;
  });

  test.each(['attached', 'detached', 'resume gap', 'partial snapshot'])(
    'replays a governed proposal the initial subscriber consumed (%s)',
    async (attachment) => {
      const jobs = createInMemoryManager();
      manager = jobs;
      const streamId = 'conversation';
      const replyId = 'reserved-reply';
      const { generationId } = await jobs.createJob(streamId, 'owner', streamId, replyId);
      await jobs.updateMetadata(streamId, { userMessage: { messageId: 'preliminary' } });
      const graph = { contentData: [] as Agents.RunStep[] };
      jobs.setGraph(streamId, graph as StandardGraph);
      const first = await jobs.subscribe(streamId, jest.fn());
      await jobs.emitChunk(streamId, {
        created: true,
        streamId,
        responseMessageId: replyId,
        message: { messageId: 'authoritative', sender: 'User', isCreatedByUser: true },
      });
      const operation = {
        operationId: 'operation',
        arguments: '{"checked":true}',
        status: 'PENDING' as const,
      };
      const tool: Agents.ToolCall = {
        type: ToolCallTypes.TOOL_CALL,
        id: operation.operationId,
        name: 'lookup',
        args: '{}',
        governedMCP: operation,
      };
      const proposal: Agents.RunStep = {
        type: StepTypes.TOOL_CALLS,
        usage: null,
        id: 'step',
        runId: replyId,
        index: 2,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [tool],
        },
      };
      const emitProposal = async () => {
        await jobs.proposeMCPCall(streamId, generationId!, { ...operation, toolName: 'lookup' });
        graph.contentData.push(proposal);
        await jobs.emitChunk(streamId, { event: 'on_run_step', data: { ...proposal } });
      };
      const onChunk = jest.fn();
      const expected = {
        ...proposal,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [{ ...tool, args: operation.arguments }],
        },
      };

      if (attachment === 'resume gap' || attachment === 'partial snapshot') {
        if (attachment === 'resume gap') {
          const subscribe = jobs.subscribe.bind(jobs);
          jest.spyOn(jobs, 'subscribe').mockImplementationOnce(async (...args) => {
            await emitProposal();
            return subscribe(...args);
          });
        } else {
          const store = jobs.getJobStore();
          const getRunSteps = store.getRunSteps.bind(store);
          jest.spyOn(store, 'getRunSteps').mockImplementationOnce(async (...args) => {
            await emitProposal();
            return getRunSteps(...args);
          });
        }
        const resumed = await jobs.subscribeWithResume(streamId, onChunk);
        expect(resumed.resumeState?.userMessage?.messageId).toBe('authoritative');
        expect(resumed.pendingEvents).toEqual([{ event: 'on_run_step', data: expected }]);
        expect(onChunk).not.toHaveBeenCalled();
        resumed.subscription?.unsubscribe();
      } else {
        await emitProposal();
        if (attachment === 'detached') first?.unsubscribe();
        const next = await jobs.subscribe(streamId, onChunk, undefined, undefined, {
          replayInitial: true,
        });
        expect(onChunk.mock.calls.map(([event]) => event)).toEqual([
          expect.objectContaining({
            created: true,
            responseMessageId: replyId,
            message: expect.objectContaining({ messageId: 'authoritative' }),
          }),
          { event: 'on_run_step', data: expected },
        ]);
        next?.unsubscribe();
      }
      first?.unsubscribe();
    },
  );

  test('keeps same-timestamp replacement separate from stale completion and Stop', async () => {
    manager = createInMemoryManager();
    const timestamp = jest.spyOn(Date, 'now').mockReturnValue(42);
    try {
      const first = await manager.createJob('conversation', 'owner', 'conversation');
      await expect(manager.createJob('conversation', 'other', 'conversation')).rejects.toThrow(
        'Generation job owner mismatch',
      );
      expect(await first.isCurrent()).toBe(true);
      const second = await manager.createJob('conversation', 'owner', 'conversation');
      expect(second.createdAt).toBe(first.createdAt);
      expect(first.abortController.signal.aborted).toBe(true);
      expect(await first.isCurrent()).toBe(false);
      await manager.completeJob('conversation', undefined, first.generationId);
      expect(await second.isCurrent()).toBe(true);
      expect((await manager.abortJob('conversation', { userId: 'other' })).success).toBe(false);
      expect(await second.isCurrent()).toBe(true);
      expect((await manager.abortJob('conversation', { userId: 'owner' })).success).toBe(true);
      expect(second.abortController.signal.aborted).toBe(true);
      expect(await second.isCurrent()).toBe(false);
    } finally {
      timestamp.mockRestore();
    }
  });

  test('includes OAuth run step and delta replay events in resume state', async () => {
    manager = createInMemoryManager();
    const streamId = `oauth-delta-resume-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    const runStepEvent = {
      event: 'on_run_step',
      data: {
        id: 'step-oauth',
        runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
        index: 0,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-oauth', name: 'oauth_mcp_Google-Workspace', args: '' }],
        },
      },
    } satisfies ServerSentEvent;
    const authEvent = {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/oauth',
          expires_at: 1780791946,
        },
      },
    } satisfies ServerSentEvent;

    await manager.emitChunk(streamId, runStepEvent);
    await manager.emitChunk(streamId, authEvent);
    await manager.emitChunk(streamId, {
      event: 'on_run_step',
      data: {
        id: 'step-regular',
        runId: 'response-1',
        index: 1,
        stepDetails: {
          type: 'tool_calls',
          tool_calls: [{ id: 'call-regular', name: 'regular-tool', args: '{}' }],
        },
      },
    });
    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-no-auth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'regular-tool', args: '{}' }],
        },
      },
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toEqual([runStepEvent, authEvent]);
  });

  test('replaces OAuth replay event for the same step id', async () => {
    manager = createInMemoryManager();
    const streamId = `oauth-delta-replace-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/first',
          expires_at: 1780791946,
        },
      },
    });

    const replacementEvent = {
      event: 'on_run_step_delta',
      data: {
        id: 'step-oauth',
        delta: {
          tool_calls: [{ name: 'oauth_mcp_Google-Workspace', args: '' }],
          auth: 'https://auth.example.com/latest',
          expires_at: 1780792000,
        },
      },
    } satisfies ServerSentEvent;

    await manager.emitChunk(streamId, replacementEvent);

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toEqual([replacementEvent]);
  });

  test('does not replay non-MCP action auth deltas', async () => {
    manager = createInMemoryManager();
    const streamId = `action-auth-delta-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    await manager.emitChunk(streamId, {
      event: 'on_run_step_delta',
      data: {
        id: 'step-action-auth',
        delta: {
          type: 'tool_calls',
          tool_calls: [{ name: 'google_calendar_action_api_example_com', args: '' }],
          auth: 'https://auth.example.com/action',
          expires_at: 1780791946,
        },
      },
    });

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toBeUndefined();
  });

  test('serializes replay event updates for concurrent MCP OAuth prompts', async () => {
    manager = createSnapshotReplayManager();
    const streamId = `oauth-delta-concurrent-${Date.now()}`;
    await manager.createJob(streamId, 'user-1', streamId);

    const createRunStepEvent = (serverName: string, index: number) =>
      ({
        event: 'on_run_step',
        data: {
          id: `step-oauth-${serverName}`,
          runId: 'USE_PRELIM_RESPONSE_MESSAGE_ID',
          index,
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: `call-${serverName}`, name: `oauth_mcp_${serverName}`, args: '' }],
          },
        },
      }) satisfies ServerSentEvent;

    const createAuthEvent = (serverName: string) =>
      ({
        event: 'on_run_step_delta',
        data: {
          id: `step-oauth-${serverName}`,
          delta: {
            type: 'tool_calls',
            tool_calls: [{ name: `oauth_mcp_${serverName}`, args: '' }],
            auth: `https://auth.example.com/${serverName}`,
            expires_at: 1780791946,
          },
        },
      }) satisfies ServerSentEvent;

    const events = [
      createRunStepEvent('Google-Workspace', 0),
      createAuthEvent('Google-Workspace'),
      createRunStepEvent('clickhouse-docs', 1),
      createAuthEvent('clickhouse-docs'),
    ];

    await Promise.all(events.map((event) => manager!.emitChunk(streamId, event)));

    const resumeState = await manager.getResumeState(streamId);

    expect(resumeState?.replayEvents).toHaveLength(events.length);
    expect(resumeState?.replayEvents).toEqual(expect.arrayContaining(events));
  });
});
