/**
 * Tests for the stale running-job failsafe that prevents abandoned/hung
 * generations from leaking their content state in memory until the process OOMs.
 *
 * - InMemoryJobStore reaps jobs stuck in "running" past `staleJobTimeout`
 *   (mirrors RedisJobStore's running-job TTL).
 * - GenerationJobManager aborts the in-flight generation when its job is reaped
 *   or replaced, so client/graph references can be garbage collected.
 *
 * @see https://github.com/danny-avila/LibreChat/issues/13391
 */

/** Suppress winston Console transport output (survives jest.resetModules) */
jest.spyOn(console, 'log').mockImplementation();

describe('InMemoryJobStore - stale running-job failsafe', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it('reaps a running job older than staleJobTimeout', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ ttlAfterComplete: 0, staleJobTimeout: 1000 });
    await store.initialize();

    await store.createJob('s1', 'u1', 's1');
    await store.updateJob('s1', { createdAt: Date.now() - 5000 });

    const removed = await store.cleanup();

    expect(removed).toBe(1);
    expect(await store.hasJob('s1')).toBe(false);

    await store.destroy();
  });

  it('does not reap a running job with recent activity even if created long ago', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ staleJobTimeout: 1000 });
    await store.initialize();

    await store.createJob('s1', 'u1', 's1');
    await store.updateJob('s1', { createdAt: Date.now() - 5000 });
    // Actively streaming: a long but live generation must not be reaped.
    store.recordActivity('s1');

    const removed = await store.cleanup();

    expect(removed).toBe(0);
    expect(await store.hasJob('s1')).toBe(true);

    await store.destroy();
  });

  it('does not reap a replacement job that reuses a stale stream id', async () => {
    jest.useFakeTimers();
    try {
      const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
      const store = new InMemoryJobStore({ ttlAfterComplete: 0, staleJobTimeout: 1000 });
      await store.initialize();

      await store.createJob('s1', 'u1', 's1');
      store.recordActivity('s1'); // old generation's activity
      await jest.advanceTimersByTimeAsync(5000); // ...goes stale

      // Replacement reuses the same streamId (old job never terminated).
      await store.createJob('s1', 'u1', 's1');
      const removed = await store.cleanup();

      expect(removed).toBe(0); // fresh replacement must not be reaped immediately
      expect(await store.hasJob('s1')).toBe(true);

      await store.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not reap a running job within the staleJobTimeout', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ staleJobTimeout: 60000 });
    await store.initialize();

    await store.createJob('s1', 'u1', 's1');

    const removed = await store.cleanup();

    expect(removed).toBe(0);
    expect(await store.hasJob('s1')).toBe(true);

    await store.destroy();
  });

  it('treats staleJobTimeout=0 as disabling the running-job failsafe', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ staleJobTimeout: 0 });
    await store.initialize();

    await store.createJob('s1', 'u1', 's1');
    await store.updateJob('s1', { createdAt: Date.now() - 3_600_000 });

    const removed = await store.cleanup();

    expect(removed).toBe(0);
    expect(await store.hasJob('s1')).toBe(true);

    await store.destroy();
  });

  it('removes per-user tracking when reaping a stale running job', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ staleJobTimeout: 1000 });
    await store.initialize();

    await store.createJob('s1', 'u1', 's1');
    expect(await store.getActiveJobIdsByUser('u1')).toEqual(['s1']);

    await store.updateJob('s1', { createdAt: Date.now() - 5000 });
    await store.cleanup();

    expect(await store.getActiveJobIdsByUser('u1')).toEqual([]);
    expect(await store.getJobCount()).toBe(0);

    await store.destroy();
  });

  it('reaps terminal jobs while leaving fresh running jobs intact', async () => {
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const store = new InMemoryJobStore({ ttlAfterComplete: 0, staleJobTimeout: 60000 });
    await store.initialize();

    await store.createJob('done', 'u1', 'done');
    await store.updateJob('done', { status: 'complete', completedAt: Date.now() });
    await store.createJob('live', 'u1', 'live');

    const removed = await store.cleanup();

    expect(removed).toBe(1);
    expect(await store.hasJob('done')).toBe(false);
    expect(await store.hasJob('live')).toBe(true);

    await store.destroy();
  });
});

describe('GenerationJobManager - generation abort on reaping', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  it('aborts and cleans up a hung running job once the store reaps it', async () => {
    const { GenerationJobManagerClass } = await import('../GenerationJobManager');
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const { InMemoryEventTransport } = await import('../implementations/InMemoryEventTransport');

    jest.useFakeTimers();
    try {
      const manager = new GenerationJobManagerClass();
      manager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 0, staleJobTimeout: 1000 }),
        eventTransport: new InMemoryEventTransport(),
        isRedis: false,
      });
      manager.initialize();

      const job = await manager.createJob('conv-2', 'user-1', 'conv-2');
      expect(await manager.hasJob('conv-2')).toBe(true);
      expect(job.abortController.signal.aborted).toBe(false);

      // Advance past the stale timeout + the 60s cleanup interval.
      await jest.advanceTimersByTimeAsync(61000);

      expect(job.abortController.signal.aborted).toBe(true);
      expect(await manager.hasJob('conv-2')).toBe(false);
      expect(manager.getRuntimeStats().runtimeStateSize).toBe(0);
      expect(manager.getRuntimeStats().eventTransportStreams).toBe(0);

      await manager.destroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['error', 'replacement', 'Stop', 'capacity', 'failed snapshot'] as const)(
    'orders the disconnect snapshot before governed %s finalization',
    async (path) => {
      const { GenerationJobManagerClass } = await import('../GenerationJobManager');
      const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
      const { InMemoryEventTransport } = await import('../implementations/InMemoryEventTransport');
      const manager = new GenerationJobManagerClass();
      const store = new InMemoryJobStore({ maxJobs: 1 });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const writes: string[] = [];
      const latestText = { type: 'text' as const, text: 'Text streamed after disconnect' };
      manager.configure({
        jobStore: store,
        eventTransport: new InMemoryEventTransport(),
        persistMCPPartial: async (job, content) => {
          expect(await store.getJob(job.streamId)).not.toBeNull();
          expect(content).toEqual([latestText]);
          writes.push(job.governedCalls?.rejected.status ?? '');
          writes.push(job.governedCalls?.waiting.status ?? '');
          return [];
        },
      });
      manager.initialize();

      try {
        const job = await manager.createJob('conversation', 'user');
        const generationId = job.generationId!;
        for (const operationId of ['rejected', 'waiting']) {
          await manager.proposeMCPCall('conversation', generationId, {
            operationId,
            status: 'PENDING',
            toolName: 'lookup',
            arguments: '{}',
          });
        }
        job.emitter.on('allSubscribersLeft', async () => {
          entered.resolve();
          await release.promise;
          if (path === 'failed snapshot') throw new Error('test disconnect save failed');
          writes.push('snapshot');
        });
        const subscription = await manager.subscribe('conversation', () => undefined);
        subscription?.unsubscribe();
        await entered.promise;
        manager.setContentParts('conversation', [latestText]);
        await manager.advanceMCPCall('conversation', generationId, 'rejected', 'REJECTED');

        const finalize = () => {
          if (path === 'capacity') return manager.createJob('other', 'user');
          if (path === 'replacement') return manager.createJob('conversation', 'user');
          if (path === 'Stop') return manager.abortJob('conversation');
          return manager.completeJob('conversation', 'test error', generationId);
        };
        const terminal = finalize();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(writes).toEqual([]);
        release.resolve();
        await terminal;
        expect(writes).toEqual([
          ...(path === 'failed snapshot' ? [] : ['snapshot']),
          'REJECTED',
          'CANCELLED',
        ]);
        expect(job.abortController.signal.aborted).toBe(true);
        if (path === 'capacity') expect(await store.hasJob('conversation')).toBe(false);
      } finally {
        release.resolve();
        await manager.destroy();
      }
    },
  );

  it('uses the admitted response identity when the first operation arrives as Stop starts', async () => {
    const { GenerationJobManagerClass } = await import('../GenerationJobManager');
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const { InMemoryEventTransport } = await import('../implementations/InMemoryEventTransport');
    const manager = new GenerationJobManagerClass();
    const store = new InMemoryJobStore();
    const persistMCPPartial = jest.fn();
    manager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      persistMCPPartial,
    });
    manager.initialize();

    try {
      const streamId = 'conversation';
      const { generationId } = await manager.createJob(streamId, 'user');
      await manager.updateMetadata(streamId, { responseMessageId: 'preliminary' });
      const stop = store.markStopping.bind(store);
      jest.spyOn(store, 'markStopping').mockImplementationOnce(async (id, generationId) => {
        await manager.updateMetadata(id, { responseMessageId: 'reserved' });
        await manager.proposeMCPCall(id, generationId, {
          operationId: 'operation',
          toolName: 'lookup',
          status: 'PENDING',
          arguments: '{}',
        });
        return stop(id, generationId);
      });
      const result = await manager.abortJob(streamId, { userId: 'user', generationId });
      expect(result.mcpResponseManaged).toBe(true);
      expect(result.finalEvent).toMatchObject({
        responseMessage: {
          messageId: 'reserved',
          content: [{ tool_call: { governedMCP: { status: 'CANCELLED' } } }],
        },
      });
      expect(persistMCPPartial).toHaveBeenCalledWith(
        expect.objectContaining({ responseMessageId: 'reserved' }),
        [],
        false,
      );
    } finally {
      await manager.destroy();
    }
  });

  it('sends a terminal error to a still-connected client when its job is reaped', async () => {
    const { GenerationJobManagerClass } = await import('../GenerationJobManager');
    const { InMemoryJobStore } = await import('../implementations/InMemoryJobStore');
    const { InMemoryEventTransport } = await import('../implementations/InMemoryEventTransport');

    jest.useFakeTimers();
    try {
      const manager = new GenerationJobManagerClass();
      manager.configure({
        jobStore: new InMemoryJobStore({ ttlAfterComplete: 0, staleJobTimeout: 1000 }),
        eventTransport: new InMemoryEventTransport(),
        isRedis: false,
      });
      manager.initialize();

      await manager.createJob('conv-3', 'user-1', 'conv-3');
      const errors: string[] = [];
      const subscription = await manager.subscribe(
        'conv-3',
        () => undefined,
        () => undefined,
        (error) => errors.push(error),
      );

      // Hung generation: no chunks emitted; advance past the stale timeout + cleanup tick.
      await jest.advanceTimersByTimeAsync(61000);

      expect(errors).toContain('Generation timed out');
      expect(await manager.hasJob('conv-3')).toBe(false);

      subscription?.unsubscribe();
      await manager.destroy();
    } finally {
      jest.useRealTimers();
    }
  });
});
