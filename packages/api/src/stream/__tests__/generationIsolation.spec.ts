import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { IJobStore } from '../interfaces/IJobStore';
import { GenerationJobManagerClass } from '../GenerationJobManager';
import { InMemoryEventTransport } from '../implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '../implementations/InMemoryJobStore';
import { RedisEventTransport } from '../implementations/RedisEventTransport';
import { RedisJobStore } from '../implementations/RedisJobStore';

const redisUri = process.env.USE_REDIS === 'true' ? process.env.REDIS_URI : undefined;
const owner = 'generation-test-owner';
const modes = [
  { mode: 'memory', redis: false },
  ...(redisUri ? [{ mode: 'redis', redis: true }] : []),
];

describe.each(modes)('$mode generation isolation', ({ redis }) => {
  let client: Redis | undefined;
  let replicaClient: Redis | undefined;
  let manager: GenerationJobManagerClass;
  let other: GenerationJobManagerClass;
  let store: IJobStore;
  let streamId: string;

  beforeEach(() => {
    client = redis && redisUri ? new Redis(redisUri) : undefined;
    manager = new GenerationJobManagerClass();
    other = redis ? new GenerationJobManagerClass() : manager;
    streamId = randomUUID();
  });

  function configure(cleanupOnComplete: boolean) {
    if (!client) {
      store = new InMemoryJobStore();
      manager.configure({
        jobStore: store,
        eventTransport: new InMemoryEventTransport(),
        cleanupOnComplete,
      });
      return;
    }
    store = new RedisJobStore(client);
    manager.configure({
      jobStore: store,
      eventTransport: new RedisEventTransport(client, client.duplicate()),
      isRedis: true,
      cleanupOnComplete,
    });
    replicaClient = client.duplicate();
    other.configure({
      jobStore: new RedisJobStore(replicaClient),
      eventTransport: new RedisEventTransport(replicaClient, replicaClient.duplicate()),
      isRedis: true,
      cleanupOnComplete,
    });
  }

  afterEach(async () => {
    await store?.deleteJob(streamId);
    if (other !== manager) await other.destroy();
    await manager.destroy();
    client?.disconnect();
    replicaClient?.disconnect();
  });

  test('exposes the reserved reply before proposals and prevents admission after an error', async () => {
    configure(false);
    const responseMessageId = randomUUID();
    const job = await manager.createJob(streamId, owner, streamId, responseMessageId);
    const beforeProposal = { governedMCP: true, responseMessageId };
    expect(job.metadata).toMatchObject(beforeProposal);
    expect((await other.getJob(streamId))?.metadata).toMatchObject(beforeProposal);
    expect(await other.getResumeState(streamId)).toMatchObject({
      ...beforeProposal,
      createdEventEmitted: false,
    });
    await manager.emitError(streamId, 'budget exceeded');
    await expect(
      manager.proposeMCPCall(streamId, job.generationId!, {
        operationId: randomUUID(),
        toolName: 'lookup',
        status: 'PENDING',
        arguments: '{}',
        order: 0,
      }),
    ).rejects.toThrow('Generation ended before the MCP operation could be recorded');
  });

  test.each([true, false])(
    'keeps a replacement live while an older abort finishes (cleanup: %s)',
    async (cleanup) => {
      configure(cleanup);
      const first = await manager.createJob(streamId, owner);
      const blocker = Promise.withResolvers<void>();
      const snapshotEntered = Promise.withResolvers<void>();
      const read = other.getJobStore().getContentParts.bind(other.getJobStore());
      jest.spyOn(other.getJobStore(), 'getContentParts').mockImplementationOnce(async (...args) => {
        snapshotEntered.resolve();
        await blocker.promise;
        return read(...args);
      });
      const abort = other.abortJob(streamId, { userId: owner });
      await snapshotEntered.promise;

      const next = await other.createJob(streamId, owner);
      const done = jest.fn();
      const error = jest.fn();
      const subscription = await other.subscribe(streamId, jest.fn(), done, error);
      await other.updateMetadata(streamId, { responseMessageId: 'replacement' });

      blocker.resolve();
      expect(await abort).toMatchObject({ success: true, content: [] });
      expect(first.generationId).not.toBe(next.generationId);
      expect(await next.isCurrent()).toBe(true);
      expect(await other.getActiveJobIdsForUser(owner)).toContain(streamId);
      expect((await other.getResumeState(streamId))?.responseMessageId).toBe('replacement');
      expect(done).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      subscription?.unsubscribe();
    },
  );

  test.each([
    { cleanup: true, error: undefined, method: 'deleteJob' },
    { cleanup: false, error: undefined, method: 'updateJob' },
    { cleanup: true, error: 'failed', method: 'updateJob' },
  ] as const)(
    'ignores stale $method after completion starts (error: $error)',
    async ({ cleanup, error, method }) => {
      configure(cleanup);
      const first = await manager.createJob(streamId, owner);
      const release = Promise.withResolvers<void>();
      const writeEntered = Promise.withResolvers<void>();
      if (method === 'deleteJob') {
        const deleteJob = store.deleteJob.bind(store);
        jest.spyOn(store, 'deleteJob').mockImplementationOnce(async (...args) => {
          writeEntered.resolve();
          await release.promise;
          return deleteJob(...args);
        });
      } else {
        const updateJob = store.updateJob.bind(store);
        jest.spyOn(store, 'updateJob').mockImplementationOnce(async (...args) => {
          writeEntered.resolve();
          await release.promise;
          return updateJob(...args);
        });
      }
      const complete = manager.completeJob(streamId, error, first.generationId);
      await writeEntered.promise;
      const next = await other.createJob(streamId, owner);
      await other.updateMetadata(streamId, { responseMessageId: 'replacement' });
      release.resolve();
      await complete;

      expect(await next.isCurrent()).toBe(true);
      expect(await other.getActiveJobIdsForUser(owner)).toContain(streamId);
      expect((await other.getResumeState(streamId))?.responseMessageId).toBe('replacement');
    },
  );

  test('rejects Stop for a legacy job snapshot after a replacement is installed', async () => {
    configure(false);
    const replacement = await manager.createJob(streamId, owner);
    const stale = await other.abortJob(streamId, { userId: owner, generationId: undefined });
    expect(stale.success).toBe(false);
    expect(await replacement.isCurrent()).toBe(true);
  });

  test('does not replay old job data or accept callbacks from a displaced generation', async () => {
    configure(false);
    const late = Promise.withResolvers<void>();
    const oldReady = Promise.withResolvers<void>();
    const run = manager.withGenerationContext(async () => {
      const first = await manager.createJob(streamId, owner);
      manager.bindGeneration(first);
      await manager.updateMetadata(streamId, { responseMessageId: 'old-response' });
      await manager.emitChunk(streamId, {
        event: 'title',
        data: { conversationId: streamId, title: 'old title' },
      });
      await manager.emitChunk(streamId, {
        event: 'on_run_step',
        data: {
          id: 'old-step',
          index: 0,
          stepDetails: {
            type: 'tool_calls',
            tool_calls: [{ id: 'old-call', name: 'oauth_mcp_records' }],
          },
        },
      } as Parameters<typeof manager.emitChunk>[1]);
      oldReady.resolve();
      await late.promise;
      await manager.updateMetadata(streamId, { responseMessageId: 'late-old-response' });
      await manager.emitChunk(streamId, { event: 'title', data: { title: 'late old title' } });
      await manager.emitError(streamId, 'late old error');
      await manager.emitDone(streamId, { final: true } as Parameters<typeof manager.emitDone>[1]);
    });
    await oldReady.promise;

    const next = await other.createJob(streamId, owner);
    const received = jest.fn();
    const done = jest.fn();
    const error = jest.fn();
    const sub = await other.subscribe(streamId, received, done, error);
    await other.updateMetadata(streamId, { responseMessageId: 'replacement' });
    late.resolve();
    await run;
    await other.emitChunk(streamId, { event: 'title', data: { title: 'new title' } });
    expect(await next.isCurrent()).toBe(true);
    expect(await manager.getResumeState(streamId)).toMatchObject({
      responseMessageId: 'replacement',
      aggregatedContent: [],
      runSteps: [],
      titleEvent: { data: { title: 'new title' } },
    });
    expect((await manager.getResumeState(streamId))?.replayEvents).toBeUndefined();
    expect((await store.getJob(streamId))?.finalEvent).toBeUndefined();
    expect(done).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    sub?.unsubscribe();
  });

  test('skips the partial-save handler when the terminal event closes a subscription', async () => {
    configure(false);
    const job = await manager.createJob(streamId, owner);
    const savePartial = jest.fn();
    job.emitter.on('allSubscribersLeft', savePartial);
    const disconnected = Promise.withResolvers<void>();
    const subscription = await manager.subscribe(streamId, jest.fn(), () => {
      subscription?.unsubscribe();
      disconnected.resolve();
    });
    const contentRead = jest.spyOn(store, 'getContentParts');
    await manager.emitDone(streamId, { final: true } as Parameters<typeof manager.emitDone>[1]);
    await disconnected.promise;
    expect(contentRead).not.toHaveBeenCalled();
    expect(savePartial).not.toHaveBeenCalled();
  });

  test('ignores delayed metadata and content writes with the previous generation identity', async () => {
    configure(false);
    const first = await manager.createJob(streamId, owner);
    const next = await other.createJob(streamId, owner);
    const replacementStore = other.getJobStore();
    const step = { id: 'replacement-step', index: 0 } as Parameters<
      NonNullable<IJobStore['saveRunSteps']>
    >[1][number];

    await replacementStore.updateJob(streamId, { responseMessageId: 'replacement' }, next);
    await replacementStore.saveRunSteps?.(streamId, [step], next);
    await store.updateJob(streamId, { responseMessageId: 'old' }, first);
    await store.appendChunk(streamId, { event: 'on_run_step', data: { id: 'old-step' } }, first);
    await store.saveRunSteps?.(streamId, [{ ...step, id: 'old-step' }], first);
    store.clearContentState(streamId, first);

    const resume = await other.getResumeState(streamId);
    expect(resume?.responseMessageId).toBe('replacement');
    expect(resume?.aggregatedContent).toEqual([]);
    expect(resume?.runSteps.map(({ id }) => id)).toEqual(redis ? [step.id] : []);
  });

  if (redis) {
    test.each(['Stop', 'replacement'])(
      'delivers remote %s after the browser disconnects',
      async (action) => {
        configure(true);
        const job = await manager.createJob(streamId, owner);
        const subscription = await manager.subscribe(streamId, jest.fn());
        subscription?.unsubscribe();
        const stopped = new Promise<void>((resolve) => {
          job.abortController.signal.addEventListener('abort', () => resolve(), { once: true });
        });

        if (action === 'Stop') {
          expect((await other.abortJob(streamId, { userId: owner })).success).toBe(true);
        } else {
          expect(await (await other.createJob(streamId, owner)).isCurrent()).toBe(true);
        }
        await stopped;
        expect(await job.isCurrent()).toBe(false);
      },
    );
  }
});
