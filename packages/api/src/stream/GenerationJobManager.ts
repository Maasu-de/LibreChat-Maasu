import { AsyncLocalStorage } from 'node:async_hooks';
import { logger, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  Constants,
  UsageEvents,
  parseTextParts,
  reconcileContextUsage,
  promptTokensFromUsage,
} from 'librechat-data-provider';
import type {
  TMessageContentParts,
  TContextUsageEvent,
  TTokenUsageEvent,
  Agents,
} from 'librechat-data-provider';
import type { StandardGraph } from '@librechat/agents';
import type {
  SerializableJobData,
  IEventTransport,
  JobVersion,
  UsageMetadata,
  AbortResult,
  IJobStore,
} from './interfaces/IJobStore';
import type { GenerationJobStore } from '~/app/metrics';
import type * as t from '~/types';
import {
  recordGenerationStreamResumePendingEvents,
  recordGenerationStreamSubscription,
  setGenerationJobsInFlight,
  recordGenerationJob,
} from '~/app/metrics';
import { InMemoryEventTransport } from './implementations/InMemoryEventTransport';
import { InMemoryJobStore } from './implementations/InMemoryJobStore';
import { filterPersistableAbortContent } from './abortContent';
import { generationKey, streamFromGenerationKey } from './generation';

/** Error surfaced to any client still attached when a stale/hung job is reaped. */
const REAPED_JOB_ERROR = 'Generation timed out';
const OAUTH_TOOL_CALL_PREFIX = `oauth${Constants.mcp_delimiter}`;
const TERMINAL_JOB_STATUSES = new Set<SerializableJobData['status']>([
  'complete',
  'error',
  'aborted',
]);

function isTerminalJob(job: SerializableJobData | null): job is SerializableJobData {
  return job != null && TERMINAL_JOB_STATUSES.has(job.status);
}

function getToolCallName(toolCall: unknown): unknown {
  return toolCall != null && typeof toolCall === 'object' && 'name' in toolCall
    ? toolCall.name
    : undefined;
}

function hasOAuthToolCall(toolCalls: unknown): boolean {
  return (
    Array.isArray(toolCalls) &&
    toolCalls.some((toolCall) => {
      const name = getToolCallName(toolCall);
      return typeof name === 'string' && name.startsWith(OAUTH_TOOL_CALL_PREFIX);
    })
  );
}

function getReplayStepId(event: t.ServerSentEvent): unknown {
  if (!('event' in event) || !event.data || typeof event.data !== 'object') {
    return undefined;
  }

  if (event.event === 'on_run_step' || event.event === 'on_run_step_delta') {
    return 'id' in event.data ? event.data.id : undefined;
  }

  if (event.event === 'on_run_step_completed') {
    const result = 'result' in event.data ? event.data.result : undefined;
    return result != null && typeof result === 'object' && 'id' in result ? result.id : undefined;
  }

  return undefined;
}

function isOAuthReplayEvent(event: t.ServerSentEvent): boolean {
  if (!('event' in event) || !event.data || typeof event.data !== 'object') {
    return false;
  }

  if (event.event === 'on_run_step') {
    const stepDetails = 'stepDetails' in event.data ? event.data.stepDetails : undefined;
    return (
      stepDetails != null &&
      typeof stepDetails === 'object' &&
      'tool_calls' in stepDetails &&
      hasOAuthToolCall(stepDetails.tool_calls)
    );
  }

  if (event.event === 'on_run_step_delta') {
    const delta = 'delta' in event.data ? event.data.delta : undefined;
    if (delta == null || typeof delta !== 'object') {
      return false;
    }
    if (!('tool_calls' in delta) || !hasOAuthToolCall(delta.tool_calls)) {
      return false;
    }

    return true;
  }

  if (event.event === 'on_run_step_completed') {
    const result = 'result' in event.data ? event.data.result : undefined;
    if (result == null || typeof result !== 'object' || !('tool_call' in result)) {
      return false;
    }
    const name = getToolCallName(result.tool_call);
    return typeof name === 'string' && name.startsWith(OAUTH_TOOL_CALL_PREFIX);
  }

  return false;
}

/**
 * Configuration options for GenerationJobManager
 */
export interface GenerationJobManagerOptions {
  jobStore?: IJobStore;
  eventTransport?: IEventTransport;
  /**
   * If true, cleans up event transport immediately when job completes.
   * If false, keeps EventEmitters until periodic cleanup for late reconnections.
   * Default: true (immediate cleanup to save memory)
   */
  cleanupOnComplete?: boolean;
}

/**
 * Runtime state for active jobs - not serializable, kept in-memory per instance.
 * Contains AbortController, ready promise, and other non-serializable state.
 *
 * @property abortController - Controller to abort the generation
 * @property readyPromise - Resolves immediately (legacy, kept for API compatibility)
 * @property resolveReady - Function to resolve readyPromise
 * @property finalEvent - Cached final event for late subscribers
 * @property errorEvent - Cached error event for late subscribers (errors before client connects)
 * @property syncSent - Whether sync event was sent (reset when all subscribers leave)
 * @property earlyEventBuffer - Buffer for events emitted before first subscriber connects
 * @property hasSubscriber - Whether at least one subscriber has connected
 * @property allSubscribersLeftHandlers - Internal handlers for disconnect events.
 *   These are stored separately from eventTransport subscribers to avoid being counted
 *   in subscriber count. This is critical: if these were registered via subscribe(),
 *   they would count as subscribers, causing isFirstSubscriber() to return false
 *   when the real client connects, which would prevent readyPromise from resolving.
 */
interface RuntimeJobState {
  abortReady?: Promise<void>;
  abortController: AbortController;
  generationId?: string;
  readyPromise: Promise<void>;
  resolveReady: () => void;
  finalEvent?: t.ServerSentEvent;
  errorEvent?: string;
  syncSent: boolean;
  earlyEventBuffer: t.ServerSentEvent[];
  hasSubscriber: boolean;
  allSubscribersLeftHandlers?: Array<(...args: unknown[]) => void>;
}

/**
 * Manages generation jobs for resumable LLM streams.
 *
 * Architecture: Composes two pluggable services via dependency injection:
 * - jobStore: Job metadata + content state (InMemory → Redis for horizontal scaling)
 * - eventTransport: Pub/sub events (InMemory → Redis Pub/Sub for horizontal scaling)
 *
 * Content state is tied to jobs:
 * - In-memory: jobStore holds WeakRef to graph for live content/run steps access
 * - Redis: jobStore persists chunks, reconstructs content on demand
 *
 * All storage methods are async to support both in-memory and external stores (Redis, etc.).
 *
 * @example Redis injection:
 * ```ts
 * const manager = new GenerationJobManagerClass({
 *   jobStore: new RedisJobStore(redisClient),
 *   eventTransport: new RedisPubSubTransport(redisClient),
 * });
 * ```
 */
class GenerationJobManagerClass {
  /** Job metadata + content state storage - swappable for Redis, etc. */
  private jobStore: IJobStore;
  /** Event pub/sub transport - swappable for Redis Pub/Sub, etc. */
  private eventTransport: IEventTransport;

  /** Runtime state - always in-memory, not serializable */
  private runtimeState = new Map<string, RuntimeJobState>();
  private localGenerations = new Map<string, string>();

  /** The originating generation is inherited by graph, tool, and title callbacks. */
  private generationContext = new AsyncLocalStorage<{
    job?: Pick<t.GenerationJob, 'streamId' | 'generationId'>;
  }>();

  withGenerationContext<T>(callback: () => T): T {
    return this.generationContext.run({}, callback);
  }

  bindGeneration(job: t.GenerationJob): void {
    const context = this.generationContext.getStore();
    if (context) context.job = { streamId: job.streamId, generationId: job.generationId };
  }

  private getRuntimeForWrite(streamId: string): RuntimeJobState | undefined {
    const origin = this.generationContext.getStore()?.job;
    const localKey = this.localGenerations.get(streamId);
    if (
      origin?.streamId === streamId &&
      localKey !== generationKey(streamId, origin.generationId)
    ) {
      return undefined;
    }
    return this.runtimeState.get(localKey ?? streamId);
  }

  private matchesJob(job: SerializableJobData | null, version: JobVersion): boolean {
    return job != null && job.generationId === version.generationId;
  }

  /** Jobs actively generating in this process. */
  private runningJobs = new Set<string>();

  /** Serializes replay-event read/modify/write updates per stream. */
  private replayEventWriteQueues = new Map<string, Promise<void>>();

  /** Serializes token-usage read/modify/write updates per stream. */
  private tokenUsageWriteQueues = new Map<string, Promise<void>>();

  private cleanupInterval: NodeJS.Timeout | null = null;

  /** Whether we're using Redis stores */
  private _isRedis = false;

  /** Whether to cleanup event transport immediately on job completion */
  private _cleanupOnComplete = true;

  constructor(options?: GenerationJobManagerOptions) {
    this.jobStore =
      options?.jobStore ?? new InMemoryJobStore({ ttlAfterComplete: 0, maxJobs: 1000 });
    this.eventTransport = options?.eventTransport ?? new InMemoryEventTransport();
    this._cleanupOnComplete = options?.cleanupOnComplete ?? true;
  }

  /**
   * Initialize the job manager with periodic cleanup.
   * Call this once at application startup.
   */
  initialize(): void {
    if (this.cleanupInterval) {
      return;
    }

    this.jobStore.initialize();

    this.cleanupInterval = setInterval(() => {
      this.cleanup();
    }, 60000);

    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }

    logger.debug('[GenerationJobManager] Initialized');
  }

  /**
   * Configure the manager with custom stores.
   * Call this BEFORE initialize() to use Redis or other stores.
   *
   * @example Using Redis
   * ```ts
   * import { createStreamServicesFromCache } from '~/stream/createStreamServices';
   * import { cacheConfig, ioredisClient } from '~/cache';
   *
   * const services = createStreamServicesFromCache({ cacheConfig, ioredisClient });
   * GenerationJobManager.configure(services);
   * GenerationJobManager.initialize();
   * ```
   */
  configure(services: {
    jobStore: IJobStore;
    eventTransport: IEventTransport;
    isRedis?: boolean;
    cleanupOnComplete?: boolean;
  }): void {
    const previousStore = this.storeLabel;
    if (this.cleanupInterval) {
      logger.warn(
        '[GenerationJobManager] Reconfiguring after initialization - destroying existing services',
      );
      this.destroy();
    }

    this.runningJobs.clear();
    setGenerationJobsInFlight(previousStore, 0);

    this.jobStore = services.jobStore;
    this.eventTransport = services.eventTransport;
    this._isRedis = services.isRedis ?? false;
    this._cleanupOnComplete = services.cleanupOnComplete ?? true;
    this.syncRunningJobMetrics();

    logger.info(
      `[GenerationJobManager] Configured with ${this._isRedis ? 'Redis' : 'in-memory'} stores`,
    );
  }

  /**
   * Check if using Redis stores.
   */
  get isRedis(): boolean {
    return this._isRedis;
  }

  private get storeLabel(): GenerationJobStore {
    return this._isRedis ? 'redis' : 'memory';
  }

  private syncRunningJobMetrics(store: GenerationJobStore = this.storeLabel): void {
    setGenerationJobsInFlight(store, this.runningJobs.size);
  }

  /**
   * Get the job store instance (for advanced use cases).
   */
  getJobStore(): IJobStore {
    return this.jobStore;
  }

  /**
   * Create a new generation job.
   *
   * This sets up:
   * 1. Serializable job data in the job store
   * 2. Runtime state including readyPromise (resolves when first SSE client connects)
   * 3. allSubscribersLeft callback for handling client disconnections
   *
   * The readyPromise mechanism ensures generation doesn't start before the client
   * is ready to receive events. The controller awaits this promise (with a short timeout)
   * before starting LLM generation.
   *
   * @param streamId - Unique identifier for this stream
   * @param userId - User who initiated the request
   * @param conversationId - Optional conversation ID for lookup
   * @returns A facade object for the GenerationJob
   */
  async createJob(
    streamId: string,
    userId: string,
    conversationId?: string,
  ): Promise<t.GenerationJob> {
    const tenantId = getTenantId();
    const safeTenantId = tenantId && tenantId !== SYSTEM_TENANT_ID ? tenantId : undefined;
    const jobData = await this.jobStore.createJob(streamId, userId, conversationId, safeTenantId);

    /**
     * Create runtime state with readyPromise.
     *
     * With the resumable stream architecture, we no longer need to wait for the
     * first subscriber before starting generation:
     * - Redis mode: Events are persisted and can be replayed via sync
     * - In-memory mode: Content is aggregated and sent via sync on connect
     *
     * We resolve readyPromise immediately to eliminate startup latency.
     * The sync mechanism handles late-connecting clients.
     */
    const { promise: readyPromise, resolve: resolveReady } = Promise.withResolvers<void>();

    const key = generationKey(streamId, jobData.generationId);
    const runtime = this.getOrCreateRuntimeState(streamId, jobData);
    runtime.readyPromise = readyPromise;
    runtime.resolveReady = resolveReady;
    if (jobData.replacedGenerationId) {
      const previousKey = generationKey(streamId, jobData.replacedGenerationId);
      this.runtimeState.get(previousKey)?.abortController.abort();
      if (this.runningJobs.delete(previousKey)) this.syncRunningJobMetrics();
      this.eventTransport.emitAbort?.(previousKey, jobData.replacedGenerationId);
      Promise.resolve(this.eventTransport.emitError(previousKey, 'Generation replaced')).catch(
        (err) => {
          logger.error('[GenerationJobManager] Failed to notify the replaced generation:', err);
        },
      );
    }
    try {
      await this.listenForAbort(streamId, runtime);
    } catch (error) {
      runtime.abortController.abort();
      resolveReady();
      await this.jobStore.deleteJob(streamId, runtime);
      this.finishRuntime(streamId, runtime, true);
      throw error;
    }
    const current = await this.jobStore.getJob(streamId);
    if (
      !this.matchesJob(current, runtime) ||
      current?.status !== 'running' ||
      current.stopping ||
      runtime.abortController.signal.aborted
    ) {
      runtime.abortController.abort();
      resolveReady();
      return this.buildJobFacade(streamId, jobData, runtime);
    }
    this.localGenerations.set(streamId, key);
    this.runningJobs.add(key);
    this.syncRunningJobMetrics();
    recordGenerationJob(this.storeLabel, 'created');

    // Resolve immediately - early event buffer handles late subscribers
    resolveReady();

    logger.debug(`[GenerationJobManager] Created job: ${streamId}`);

    // Return facade for backwards compatibility
    return this.buildJobFacade(streamId, jobData, runtime);
  }

  /**
   * Build a GenerationJob facade from composed services.
   *
   * This facade provides a unified API (job.emitter, job.abortController, etc.)
   * while internally delegating to the injected services (jobStore, eventTransport,
   * contentState). This allows swapping implementations (e.g., Redis) without
   * changing consumer code.
   *
   * IMPORTANT: The emitterProxy.on('allSubscribersLeft') handler registration
   * does NOT use eventTransport.subscribe(). This is intentional:
   *
   * If we used subscribe() for internal handlers, those handlers would count
   * as subscribers. When the real SSE client connects, isFirstSubscriber()
   * would return false (because internal handler was "first"), and readyPromise
   * would never resolve - causing a 5-second timeout delay before generation starts.
   *
   * Instead, allSubscribersLeft handlers are stored in runtime.allSubscribersLeftHandlers
   * and called directly from the onAllSubscribersLeft callback in createJob().
   *
   * @param streamId - The stream identifier
   * @param jobData - Serializable job metadata from job store
   * @param runtime - Non-serializable runtime state (abort controller, promises, etc.)
   * @returns A GenerationJob facade object
   */
  private buildJobFacade(
    streamId: string,
    jobData: SerializableJobData,
    runtime: RuntimeJobState,
  ): t.GenerationJob {
    /**
     * Proxy emitter that delegates to eventTransport for most operations.
     * Exception: allSubscribersLeft handlers are stored separately to avoid
     * incrementing subscriber count (see class JSDoc above).
     */
    const emitterProxy = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === 'allSubscribersLeft') {
          // Store handler for internal callback - don't use subscribe() to avoid counting as a subscriber
          if (!runtime.allSubscribersLeftHandlers) {
            runtime.allSubscribersLeftHandlers = [];
          }
          runtime.allSubscribersLeftHandlers.push(handler);
        }
      },
      emit: () => {
        /* handled via eventTransport */
      },
      listenerCount: () =>
        this.eventTransport.getSubscriberCount(generationKey(streamId, runtime.generationId)),
      setMaxListeners: () => {
        /* no-op for proxy */
      },
      removeAllListeners: () =>
        this.eventTransport.cleanup(generationKey(streamId, runtime.generationId)),
      off: () => {
        /* handled via unsubscribe */
      },
    };

    return {
      streamId,
      emitter: emitterProxy as unknown as t.GenerationJob['emitter'],
      status: jobData.status as t.GenerationJobStatus,
      createdAt: jobData.createdAt,
      generationId: jobData.generationId,
      isCurrent: async () => {
        const isLocal = () =>
          this.runtimeState.get(generationKey(streamId, runtime.generationId)) === runtime &&
          !runtime.abortController.signal.aborted;
        if (!isLocal() || !jobData.generationId) return false;
        const current = await this.jobStore.getJob(streamId);
        return (
          isLocal() &&
          current?.status === 'running' &&
          !current.stopping &&
          current.generationId === jobData.generationId
        );
      },
      completedAt: jobData.completedAt,
      abortController: runtime.abortController,
      error: jobData.error,
      metadata: {
        userId: jobData.userId,
        tenantId: jobData.tenantId,
        conversationId: jobData.conversationId,
        userMessage: jobData.userMessage,
        responseMessageId: jobData.responseMessageId,
        sender: jobData.sender,
        endpoint: jobData.endpoint,
        iconURL: jobData.iconURL,
        model: jobData.model,
        promptTokens: jobData.promptTokens,
      },
      readyPromise: runtime.readyPromise,
      resolveReady: runtime.resolveReady,
      finalEvent: runtime.finalEvent,
      syncSent: runtime.syncSent,
    };
  }

  /**
   * Get or create runtime state for a job.
   *
   * This enables cross-replica support in Redis mode:
   * - If runtime exists locally (same replica), return it
   * - If job exists in Redis but not locally (cross-replica), create minimal runtime
   *
   * The lazily-created runtime state is sufficient for:
   * - Subscribing to events (via Redis pub/sub)
   * - Getting resume state
   * - Handling reconnections
   * - Receiving cross-replica abort signals (via Redis pub/sub)
   *
   * @param streamId - The stream identifier
   * @returns Runtime state or null if job doesn't exist anywhere
   */
  private getOrCreateRuntimeState(streamId: string, jobData: SerializableJobData): RuntimeJobState {
    const key = generationKey(streamId, jobData.generationId);
    const existingRuntime = this.runtimeState.get(key);
    if (existingRuntime) {
      return existingRuntime;
    }

    let finalEvent: t.ServerSentEvent | undefined;
    if (jobData.finalEvent) {
      try {
        finalEvent = JSON.parse(jobData.finalEvent) as t.ServerSentEvent;
      } catch {
        // Ignore parse errors.
      }
    }

    const runtime: RuntimeJobState = {
      abortController: new AbortController(),
      generationId: jobData.generationId,
      readyPromise: Promise.resolve(),
      resolveReady: () => {},
      syncSent: jobData.syncSent ?? false,
      earlyEventBuffer: [],
      hasSubscriber: false,
      finalEvent,
      errorEvent: jobData.error,
    };
    this.runtimeState.set(key, runtime);
    this.listenForDisconnect(streamId, runtime);
    return runtime;
  }

  private listenForDisconnect(streamId: string, runtime: RuntimeJobState): void {
    const key = generationKey(streamId, runtime.generationId);
    this.eventTransport.onAllSubscribersLeft(key, () => {
      if (this.runtimeState.get(key) !== runtime) return;
      runtime.syncSent = false;
      runtime.hasSubscriber = false;
      this.jobStore.updateJob(streamId, { syncSent: false }, runtime).catch((err) => {
        logger.error('[GenerationJobManager] Failed to reset sync:', err);
      });
      const canSavePartial = () =>
        this.runtimeState.get(key) === runtime &&
        !runtime.abortController.signal.aborted &&
        !runtime.finalEvent &&
        !runtime.errorEvent;
      if (!runtime.allSubscribersLeftHandlers?.length || !canSavePartial()) return;
      this.generationContext
        .run({ job: { streamId, generationId: runtime.generationId } }, async () => {
          const content = await this.jobStore.getContentParts(streamId, runtime);
          const current = await this.jobStore.getJob(streamId);
          if (
            !this.matchesJob(current, runtime) ||
            current?.status !== 'running' ||
            current.stopping ||
            !canSavePartial()
          ) {
            return;
          }
          for (const handler of runtime.allSubscribersLeftHandlers ?? []) {
            try {
              handler(content?.content ?? []);
            } catch (err) {
              logger.error('[GenerationJobManager] Stream disconnect handler failed:', err);
            }
          }
        })
        .catch((err) => {
          logger.error('[GenerationJobManager] Failed to handle stream disconnect:', err);
        });
    });
  }

  private async listenForAbort(streamId: string, runtime: RuntimeJobState): Promise<void> {
    if (!runtime.abortReady) {
      runtime.abortReady = Promise.resolve(
        this.eventTransport.onAbort?.(
          generationKey(streamId, runtime.generationId),
          (generationId) => {
            if (generationId !== runtime.generationId) return;
            runtime.abortController.abort();
            if (this.runningJobs.delete(generationKey(streamId, generationId))) {
              this.syncRunningJobMetrics();
            }
          },
        ),
      );
    }
    await runtime.abortReady;
  }

  /**
   * Get a job by streamId.
   */
  async getJob(streamId: string): Promise<t.GenerationJob | undefined> {
    const jobData = await this.jobStore.getJob(streamId);
    if (!jobData) {
      return undefined;
    }

    const runtime = this.getOrCreateRuntimeState(streamId, jobData);
    await this.listenForAbort(streamId, runtime);

    return this.buildJobFacade(streamId, jobData, runtime);
  }

  /**
   * Check if a job exists.
   */
  async hasJob(streamId: string): Promise<boolean> {
    return this.jobStore.hasJob(streamId);
  }

  /**
   * Get job status.
   */
  async getJobStatus(streamId: string): Promise<t.GenerationJobStatus | undefined> {
    const jobData = await this.jobStore.getJob(streamId);
    return jobData?.status as t.GenerationJobStatus | undefined;
  }

  /**
   * Mark job as complete.
   * If cleanupOnComplete is true (default), immediately cleans up job resources.
   * Exception: Jobs with errors are NOT immediately deleted to allow late-connecting
   * clients to receive the error (race condition where error occurs before client connects).
   * Note: eventTransport is NOT cleaned up here to allow the final event to be
   * fully transmitted. It will be cleaned up when subscribers disconnect or
   * by the periodic cleanup job.
   */
  async completeJob(streamId: string, error?: string, generationId?: string): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    const version = { generationId: generationId ?? runtime?.generationId, stopping: false };
    const current = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(current, version) || current?.status !== 'running' || current.stopping)
      return;
    if (runtime?.generationId === version.generationId) runtime?.abortController.abort();
    const remove = !error && this._cleanupOnComplete;
    if (remove) {
      await this.jobStore.deleteJob(streamId, version);
    } else {
      await this.jobStore.updateJob(
        streamId,
        {
          status: error ? 'error' : 'complete',
          completedAt: Date.now(),
          ...(error ? { error } : {}),
        },
        version,
      );
    }
    if (!this._isRedis) this.jobStore.clearContentState(streamId, version);
    this.finishRuntime(streamId, version, remove);
    recordGenerationJob(this.storeLabel, error ? 'error' : 'completed');
  }

  private finishRuntime(streamId: string, version: JobVersion, remove: boolean): void {
    const key = generationKey(streamId, version.generationId);
    this.runStepBuffers?.delete(key);
    this.replayEventWriteQueues.delete(key);
    this.tokenUsageWriteQueues.delete(key);
    if (remove) {
      this.runtimeState.delete(key);
      if (this.localGenerations.get(streamId) === key) this.localGenerations.delete(streamId);
    }
    this.runningJobs.delete(key);
    this.syncRunningJobMetrics();
  }

  /**
   * Abort a job (user-initiated).
   * Returns all data needed for token spending and message saving.
   *
   * Cross-replica support (Redis mode):
   * - Emits abort signal via Redis pub/sub
   * - The replica running generation receives signal and aborts its AbortController
   */
  async abortJob(
    streamId: string,
    owner?: { userId: string; tenantId?: string; generationId?: string },
  ): Promise<AbortResult> {
    const jobData = await this.jobStore.getJob(streamId);
    if (
      !jobData ||
      (owner &&
        (jobData.status !== 'running' ||
          jobData.userId !== owner.userId ||
          (jobData.tenantId != null && jobData.tenantId !== owner.tenantId) ||
          ('generationId' in owner && jobData.generationId !== owner.generationId))) ||
      (jobData.status === 'running' &&
        jobData.generationId &&
        !(await this.jobStore.markStopping(streamId, jobData.generationId)))
    ) {
      if (!owner) {
        logger.warn(`[GenerationJobManager] Cannot abort - job not found: ${streamId}`);
        recordGenerationJob(this.storeLabel, 'abort_failed');
      }
      return {
        text: '',
        content: [],
        jobData: null,
        success: false,
        finalEvent: null,
        collectedUsage: [],
      };
    }
    const version = { generationId: jobData.generationId, stopping: !!jobData.generationId };
    const key = generationKey(streamId, version.generationId);
    const runtime = this.runtimeState.get(key);

    this.eventTransport.emitAbort?.(key, version.generationId);
    runtime?.abortController.abort();

    const result = await this.jobStore.getContentParts(streamId, version);
    const isSameGeneration = this.matchesJob(await this.jobStore.getJob(streamId), version);
    const abortContent = filterPersistableAbortContent(
      isSameGeneration ? (result?.content ?? []) : [],
    );
    const shouldPersistAbortContent = abortContent.length > 0;
    const collectedUsage = this.jobStore.getCollectedUsage(streamId, version);

    /** Text from content parts for fallback token counting */
    const text = shouldPersistAbortContent
      ? parseTextParts(abortContent as TMessageContentParts[])
      : '';

    /** Detect "early abort" - aborted before any generation happened (e.g., during tool loading)
    In this case, no messages were saved to DB, so frontend shouldn't navigate to conversation */
    const isEarlyAbort = !shouldPersistAbortContent && jobData.createdEventEmitted !== true;

    /** Final event for abort */
    const userMessageId = jobData.userMessage?.messageId;

    const abortFinalEvent: t.ServerSentEvent = {
      final: true,
      // Don't include conversation for early aborts - it doesn't exist in DB
      conversation: isEarlyAbort ? null : { conversationId: jobData.conversationId },
      title: 'New Chat',
      requestMessage: jobData.userMessage
        ? {
            messageId: userMessageId,
            parentMessageId: jobData.userMessage.parentMessageId,
            conversationId: jobData.conversationId,
            text: jobData.userMessage.text ?? '',
            quotes: jobData.userMessage.quotes,
            isCreatedByUser: true,
          }
        : null,
      responseMessage: isEarlyAbort
        ? null
        : {
            messageId: jobData.responseMessageId ?? `${userMessageId ?? 'aborted'}_`,
            parentMessageId: userMessageId,
            conversationId: jobData.conversationId,
            content: abortContent,
            sender: jobData.sender ?? 'AI',
            endpoint: jobData.endpoint,
            iconURL: jobData.iconURL,
            model: jobData.model,
            unfinished: true,
            error: false,
            isCreatedByUser: false,
          },
      aborted: true,
      // Flag for early abort - no messages saved, frontend should go to new chat
      earlyAbort: isEarlyAbort,
    } satisfies t.FinalEvent as t.ServerSentEvent;

    if (runtime) {
      runtime.finalEvent = abortFinalEvent;
    }

    await this.eventTransport.emitDone(key, abortFinalEvent);
    if (this._cleanupOnComplete) {
      await this.jobStore.deleteJob(streamId, version);
    } else {
      await this.jobStore.updateJob(
        streamId,
        {
          status: 'aborted',
          completedAt: Date.now(),
          finalEvent: JSON.stringify(abortFinalEvent),
        },
        version,
      );
    }
    if (!this._isRedis) this.jobStore.clearContentState(streamId, version);
    this.finishRuntime(streamId, version, this._cleanupOnComplete);
    recordGenerationJob(this.storeLabel, 'aborted');

    return {
      success: true,
      jobData,
      content: abortContent,
      finalEvent: abortFinalEvent,
      text,
      collectedUsage,
    };
  }

  /**
   * Subscribe to a job's event stream.
   *
   * This is called when an SSE client connects to /chat/stream/:streamId.
   * On first subscription:
   * - Resolves readyPromise (legacy, for API compatibility)
   * - Replays any buffered early events (e.g., 'created' event)
   *
   * Supports cross-replica reconnection in Redis mode:
   * - If job exists in Redis but not locally, creates minimal runtime state
   * - Events are delivered via Redis pub/sub, not in-memory EventEmitter
   *
   * @param streamId - The stream to subscribe to
   * @param onChunk - Handler for chunk events (streamed tokens, run steps, etc.)
   * @param onDone - Handler for completion event (includes final message)
   * @param onError - Handler for error events
   * @param options - Subscription configuration
   * @param options.skipBufferReplay - When true, skips replaying the earlyEventBuffer.
   *   Use this when a sync event was already sent (resume), since the sync's
   *   aggregatedContent already includes all buffered events.
   * @returns Subscription object with unsubscribe function, or null if job not found
   */
  async subscribe(
    streamId: string,
    onChunk: t.ChunkHandler,
    onDone?: t.DoneHandler,
    onError?: t.ErrorHandler,
    options?: t.SubscribeOptions,
  ): Promise<{ unsubscribe: t.UnsubscribeFn } | null> {
    const subscriptionType = options?.skipBufferReplay ? 'resume' : 'initial';
    const jobData = await this.jobStore.getJob(streamId);
    if (!jobData || (options?.version && !this.matchesJob(jobData, options.version))) {
      recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'not_found');
      return null;
    }
    const runtime = this.getOrCreateRuntimeState(streamId, jobData);
    const key = generationKey(streamId, runtime.generationId);

    // If job already complete/error, send final event or error
    // Error status takes precedence to ensure errors aren't misreported as successes
    setImmediate(() => {
      if (isTerminalJob(jobData)) {
        // Check for error status FIRST and prioritize error handling
        if (jobData.status === 'error' && (runtime.errorEvent || jobData.error)) {
          const errorToSend = runtime.errorEvent ?? jobData.error;
          if (errorToSend) {
            logger.debug(
              `[GenerationJobManager] Sending stored error to late subscriber: ${streamId}`,
            );
            onError?.(errorToSend);
          }
        } else if (runtime.finalEvent) {
          onDone?.(runtime.finalEvent);
        }
      }
    });

    const subscription = this.eventTransport.subscribe(key, {
      onChunk: (event) => {
        const e = event as t.ServerSentEvent;
        if (!(e as Record<string, unknown>)._internal) {
          onChunk(e);
        }
      },
      onDone: (event) => onDone?.(event as t.ServerSentEvent),
      onError,
    });

    try {
      if (subscription.ready) {
        await subscription.ready;
      }
      const current = await this.jobStore.getJob(streamId);
      if (!this.matchesJob(current, jobData)) {
        subscription.unsubscribe();
        recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'not_found');
        return null;
      }
      recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'success');
    } catch (err) {
      subscription.unsubscribe();
      recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'error');
      throw err;
    }

    const isFirst = this.eventTransport.isFirstSubscriber(key);

    if (!runtime.hasSubscriber) {
      runtime.hasSubscriber = true;

      /**
       * Pass earlyReplayCount to syncReorderBuffer so it can prune duplicate pub/sub
       * entries (seqs 0..count-1) without touching live in-flight chunks.
       *
       * Only set when the buffer was actually replayed — those specific seqs were
       * delivered via onChunk and their pub/sub copies are duplicates.
       * When skipBufferReplay is true, the resume sync payload delivers aggregated
       * content up to the Redis counter, so syncReorderBuffer should trust currentSeq
       * as the frontier (earlyReplayCount = 0).
       */
      let earlyReplayCount = 0;

      if (runtime.earlyEventBuffer.length > 0) {
        if (options?.skipBufferReplay) {
          logger.debug(
            `[GenerationJobManager] Skipping ${runtime.earlyEventBuffer.length} buffered events for ${streamId} (skipBufferReplay)`,
          );
        } else {
          earlyReplayCount = runtime.earlyEventBuffer.length;
          logger.debug(
            `[GenerationJobManager] Replaying ${earlyReplayCount} buffered events for ${streamId}`,
          );
          for (const bufferedEvent of runtime.earlyEventBuffer) {
            onChunk(bufferedEvent);
          }
        }
        runtime.earlyEventBuffer = [];
      } else if (this._isRedis && !options?.skipBufferReplay && jobData?.userMessage) {
        /**
         * Cross-replica fallback: the created event was buffered on the generating
         * instance and published via Redis pub/sub before this subscriber was active.
         * Reconstruct from persisted metadata. Only fields stored by trackUserMessage()
         * are available (messageId, parentMessageId, conversationId, text);
         * sender/isCreatedByUser are invariant for user messages and added back here.
         */
        logger.debug(
          `[GenerationJobManager] Cross-replica subscribe: emitting created event from metadata for ${streamId}`,
        );
        const createdEvent: t.CreatedEvent = {
          created: true,
          message: {
            ...jobData.userMessage,
            sender: 'User',
            isCreatedByUser: true,
          },
          streamId,
        };
        onChunk(createdEvent);
      }

      try {
        await this.eventTransport.syncReorderBuffer?.(key, earlyReplayCount);
      } catch (err) {
        logger.warn(
          `[GenerationJobManager] Failed to sync reorder buffer for ${streamId}; proceeding with current nextSeq:`,
          err,
        );
      }
    }

    if (isFirst) {
      runtime.resolveReady();
      logger.debug(
        `[GenerationJobManager] First subscriber ready, resolving promise for ${streamId}`,
      );
    }

    return subscription;
  }

  /**
   * Atomic resume + subscribe: snapshots resume state and drains the early event buffer
   * in one synchronous step, then subscribes with skipBufferReplay.
   *
   * Closes the timing gap between separate `getResumeState()` and `subscribe()` calls
   * where events could arrive in earlyEventBuffer after the snapshot but before subscribe
   * clears the buffer.
   *
   * In-memory mode: drained buffer events are returned as `pendingEvents` since
   * they exist nowhere else. The caller must deliver them after the sync payload.
   * Redis mode: `pendingEvents` is empty — chunks are persisted via appendChunk
   * and will appear in aggregatedContent on the next resume.
   */
  async subscribeWithResume(
    streamId: string,
    onChunk: t.ChunkHandler,
    onDone?: t.DoneHandler,
    onError?: t.ErrorHandler,
    version?: JobVersion,
  ): Promise<t.SubscribeWithResumeResult> {
    const jobAtSnapshot = await this.jobStore.getJob(streamId);
    if (!jobAtSnapshot || (version && !this.matchesJob(jobAtSnapshot, version))) {
      return { subscription: null, resumeState: null, pendingEvents: [] };
    }
    const terminalAtSnapshot = isTerminalJob(jobAtSnapshot);
    const runtime = this.runtimeState.get(generationKey(streamId, jobAtSnapshot.generationId));
    const bufferLengthAtSnapshot = !this._isRedis ? (runtime?.earlyEventBuffer.length ?? 0) : 0;

    const resumeState = terminalAtSnapshot
      ? null
      : await this.getResumeState(streamId, jobAtSnapshot);
    recordGenerationStreamSubscription(
      this.storeLabel,
      'resume_state',
      resumeState ? 'found' : 'missing',
    );

    let pendingEvents: t.ServerSentEvent[] = [];
    if (!this._isRedis && runtime && runtime.generationId === jobAtSnapshot.generationId) {
      pendingEvents = runtime.earlyEventBuffer.slice(bufferLengthAtSnapshot);
      runtime.earlyEventBuffer = [];
    }

    const subscription = await this.subscribe(streamId, onChunk, onDone, onError, {
      skipBufferReplay: true,
      version: jobAtSnapshot,
    });

    const jobAfterSubscribe = terminalAtSnapshot
      ? jobAtSnapshot
      : await this.jobStore.getJob(streamId);
    if (!subscription || isTerminalJob(jobAfterSubscribe)) {
      return { subscription, resumeState: null, pendingEvents: [] };
    }

    if (pendingEvents.length > 0) {
      recordGenerationStreamResumePendingEvents(this.storeLabel, pendingEvents.length);
      logger.debug(
        `[GenerationJobManager] Captured ${pendingEvents.length} gap events for ${streamId}`,
      );
    }

    return { subscription, resumeState, pendingEvents };
  }

  /**
   * Emit a chunk event to all subscribers.
   * Uses runtime state check for performance (avoids async job store lookup per token).
   *
   * If no subscriber has connected yet, buffers the event for replay when they do.
   * This ensures early events (like 'created') aren't lost due to race conditions.
   *
   * In Redis mode, awaits the publish to guarantee event ordering.
   * This is critical for streaming deltas (tool args, message content) to arrive in order.
   */
  async emitChunk(streamId: string, event: t.ServerSentEvent): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime || runtime.abortController.signal.aborted) {
      return;
    }

    const version = { generationId: runtime.generationId, stopping: false };
    const key = generationKey(streamId, version.generationId);

    // Refresh job activity so the store's stale-job failsafe reaps on inactivity
    // (a hung generation), not on age (a long but live stream). Parity with
    // RedisJobStore refreshing the running TTL on each appendChunk.
    this.jobStore.recordActivity?.(streamId, version);

    await this.trackUserMessage(streamId, event, version);
    await this.trackTitleEvent(streamId, event, version);
    await this.trackReplayEvent(streamId, event, version);
    await this.trackContextUsage(streamId, event, version);
    await this.trackTokenUsage(streamId, event, version);

    if (runtime.abortController.signal.aborted) return;

    // For Redis mode, persist chunk for later reconstruction (fire-and-forget for resumability)
    if (this._isRedis) {
      // The SSE event structure is { event: string, data: unknown, ... }
      // The aggregator expects { event: string, data: unknown } where data is the payload
      const eventObj = event as Record<string, unknown>;
      const eventType = eventObj.event as string | undefined;
      const eventData = eventObj.data;

      if (eventType && eventData !== undefined) {
        // Store in format expected by aggregateContent: { event, data }
        this.jobStore
          .appendChunk(streamId, { event: eventType, data: eventData }, version)
          .catch((err) => {
            logger.error(`[GenerationJobManager] Failed to append chunk:`, err);
          });

        // For run step events, also save to run steps key for quick retrieval
        if (eventType === 'on_run_step' || eventType === 'on_run_step_completed') {
          this.saveRunStepFromEvent(streamId, eventData as Record<string, unknown>, version);
        }
      }
    }

    if (!runtime.hasSubscriber) {
      runtime.earlyEventBuffer.push(event);
      if (!this._isRedis) {
        return;
      }
    }

    await this.eventTransport.emitChunk(key, event);
  }

  /**
   * Extract and save run step from event data.
   * The data is already the run step object from the event payload.
   */
  private saveRunStepFromEvent(
    streamId: string,
    data: Record<string, unknown>,
    version: JobVersion,
  ): void {
    // The data IS the run step object
    const runStep = data as Agents.RunStep;
    if (!runStep.id) {
      return;
    }

    // Fire and forget - accumulate run steps
    this.accumulateRunStep(streamId, runStep, version);
  }

  /**
   * Accumulate run steps for a stream (Redis mode only).
   * Uses a simple in-memory buffer that gets flushed to Redis.
   * Not used in in-memory mode - run steps come from live graph via WeakRef.
   */
  private runStepBuffers: Map<string, Agents.RunStep[]> | null = null;

  private accumulateRunStep(streamId: string, runStep: Agents.RunStep, version: JobVersion): void {
    // Lazy initialization - only create map when first used (Redis mode)
    if (!this.runStepBuffers) {
      this.runStepBuffers = new Map();
    }

    const key = generationKey(streamId, version.generationId);
    let buffer = this.runStepBuffers.get(key);
    if (!buffer) {
      buffer = [];
      this.runStepBuffers.set(key, buffer);
    }

    // Update or add run step
    const existingIdx = buffer.findIndex((rs) => rs.id === runStep.id);
    if (existingIdx >= 0) {
      buffer[existingIdx] = runStep;
    } else {
      buffer.push(runStep);
    }

    // Save to Redis
    if (this.jobStore.saveRunSteps) {
      this.jobStore.saveRunSteps(streamId, buffer, version).catch((err) => {
        logger.error(`[GenerationJobManager] Failed to save run steps:`, err);
      });
    }
  }

  /**
   * Persist the last title event so resume sync can replay it. Content
   * aggregation only reconstructs message parts, so UI-only events need their
   * own metadata slot.
   */
  private async trackTitleEvent(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    if (!('event' in event) || event.event !== 'title') {
      return;
    }

    await this.jobStore.updateJob(
      streamId,
      {
        titleEvent: JSON.stringify(event),
      },
      version,
    );
  }

  /**
   * Persist the latest context usage snapshot (one per model call) so a
   * resuming client can restore the context gauge without waiting for the
   * next model call.
   */
  private async trackContextUsage(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    if (!('event' in event) || event.event !== UsageEvents.ON_CONTEXT_USAGE) {
      return;
    }

    /** Share the token-usage queue so snapshot + usage writes are serialized per
     *  stream: `persistTokenUsage` reconciles the stored snapshot (read-modify-
     *  write), and a snapshot landing between its read and write — or a stale
     *  reconciled write landing after a newer snapshot — would clobber the newer
     *  run's gauge when visible calls interleave. FIFO ordering keeps each call's
     *  pre-invoke snapshot ahead of its own usage and behind the next snapshot. */
    await this.queueJobWrite(
      this.tokenUsageWriteQueues,
      generationKey(streamId, version.generationId),
      () =>
        this.jobStore.updateJob(
          streamId,
          {
            contextUsage: JSON.stringify((event as { data?: unknown }).data ?? null),
          },
          version,
        ),
    );
  }

  /**
   * Chains a read/modify/write job update onto the stream's queue so
   * concurrent writers can't clobber each other's merged state.
   */
  private async queueJobWrite(
    queues: Map<string, Promise<void>>,
    streamId: string,
    write: () => Promise<void>,
  ): Promise<void> {
    const previousWrite = queues.get(streamId) ?? Promise.resolve();
    const nextWrite = previousWrite
      .catch(() => {
        // Keep the queue moving even if a prior metadata write failed.
      })
      .then(write);

    queues.set(streamId, nextWrite);

    try {
      await nextWrite;
    } finally {
      if (queues.get(streamId) === nextWrite) {
        queues.delete(streamId);
      }
    }
  }

  /**
   * Persist replay-only stream events that are needed to reconstruct active
   * UI state on resume but are not represented by aggregated message content.
   */
  private async trackReplayEvent(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    if (!isOAuthReplayEvent(event)) {
      return;
    }

    await this.queueJobWrite(
      this.replayEventWriteQueues,
      generationKey(streamId, version.generationId),
      () => this.persistReplayEvent(streamId, event, version),
    );
  }

  /**
   * Persist per-model-call token usage so resuming clients can rebuild
   * usage totals on any replica (the live collectedUsage array only exists
   * on the generating instance).
   */
  private async trackTokenUsage(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    if (!('event' in event) || event.event !== UsageEvents.ON_TOKEN_USAGE) {
      return;
    }

    await this.queueJobWrite(
      this.tokenUsageWriteQueues,
      generationKey(streamId, version.generationId),
      () => this.persistTokenUsage(streamId, event as { data?: unknown }, version),
    );
  }

  private async persistTokenUsage(
    streamId: string,
    event: { data?: unknown },
    version: JobVersion,
  ): Promise<void> {
    const jobData = await this.jobStore.getJob(streamId);
    if (!jobData || !this.matchesJob(jobData, version) || event.data == null) {
      return;
    }

    let tokenUsage: unknown[] = [];
    if (jobData.tokenUsage) {
      try {
        tokenUsage = JSON.parse(jobData.tokenUsage) as unknown[];
      } catch {
        tokenUsage = [];
      }
    }
    tokenUsage.push(event.data);

    const update: Partial<SerializableJobData> = { tokenUsage: JSON.stringify(tokenUsage) };

    /** Reconcile the resume snapshot to this call's ACTUAL prompt tokens. A primary
     *  usage is the post-invoke truth for the call the latest stored snapshot
     *  precedes (no snapshot is captured between a call's pre-invoke dispatch and
     *  its usage), so a resuming client restores the real context instead of the
     *  calibration-inflated estimate — and a mid-call resume (no usage yet) simply
     *  keeps the raw snapshot rather than mis-applying an earlier call's tokens. */
    const usage = event.data as TTokenUsageEvent;
    if (usage.usage_type == null && jobData.contextUsage) {
      try {
        const snapshot = JSON.parse(jobData.contextUsage) as TContextUsageEvent | null;
        if (
          snapshot != null &&
          (snapshot.runId == null || usage.runId == null || snapshot.runId === usage.runId)
        ) {
          update.contextUsage = JSON.stringify(
            reconcileContextUsage(snapshot, promptTokensFromUsage(usage)),
          );
        }
      } catch {
        /* leave the stored snapshot as-is on parse failure */
      }
    }

    await this.jobStore.updateJob(streamId, update, version);
  }

  private async persistReplayEvent(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    const jobData = await this.jobStore.getJob(streamId);
    if (!jobData || !this.matchesJob(jobData, version)) {
      return;
    }

    let replayEvents: t.ServerSentEvent[] = [];
    if (jobData.replayEvents) {
      try {
        replayEvents = JSON.parse(jobData.replayEvents) as t.ServerSentEvent[];
      } catch {
        replayEvents = [];
      }
    }

    const stepId = getReplayStepId(event);
    const eventName = 'event' in event ? event.event : undefined;
    const existingIndex =
      stepId == null
        ? -1
        : replayEvents.findIndex((candidate) => {
            if (!('event' in candidate) || candidate.event !== eventName) {
              return false;
            }
            return getReplayStepId(candidate) === stepId;
          });

    if (existingIndex >= 0) {
      replayEvents[existingIndex] = event;
    } else {
      replayEvents.push(event);
    }

    await this.jobStore.updateJob(
      streamId,
      {
        replayEvents: JSON.stringify(replayEvents),
      },
      version,
    );
  }

  /**
   * Persist user message metadata from the created event.
   * Awaited in emitChunk so the HSET commits before the PUBLISH,
   * guaranteeing any cross-replica getJob() after the pub/sub window
   * finds userMessage in Redis.
   */
  private async trackUserMessage(
    streamId: string,
    event: t.ServerSentEvent,
    version: JobVersion,
  ): Promise<void> {
    if (!('created' in event)) {
      return;
    }

    const { message } = event;
    const updates: Partial<SerializableJobData> = {
      createdEventEmitted: true,
      userMessage: {
        messageId: message.messageId,
        parentMessageId: message.parentMessageId,
        conversationId: message.conversationId,
        text: message.text,
        quotes: message.quotes,
      },
    };

    if (message.conversationId) {
      updates.conversationId = message.conversationId;
    }

    await this.jobStore.updateJob(streamId, updates, version);
  }

  /**
   * Update job metadata.
   */
  async updateMetadata(
    streamId: string,
    metadata: Partial<t.GenerationJobMetadata>,
  ): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime || runtime.abortController.signal.aborted) return;
    const version = { generationId: runtime.generationId, stopping: false };
    const updates: Partial<SerializableJobData> = {};
    if (metadata.responseMessageId) {
      updates.responseMessageId = metadata.responseMessageId;
    }
    if (metadata.sender) {
      updates.sender = metadata.sender;
    }
    if (metadata.conversationId) {
      updates.conversationId = metadata.conversationId;
    }
    if (metadata.userMessage) {
      updates.userMessage = metadata.userMessage;
    }
    if (metadata.endpoint) {
      updates.endpoint = metadata.endpoint;
    }
    if (metadata.iconURL) {
      updates.iconURL = metadata.iconURL;
    }
    if (metadata.model) {
      updates.model = metadata.model;
    }
    if (metadata.promptTokens !== undefined) {
      updates.promptTokens = metadata.promptTokens;
    }
    await this.jobStore.updateJob(streamId, updates, version);
  }

  /**
   * Set reference to the graph's contentParts array.
   */
  setContentParts(streamId: string, contentParts: Agents.MessageContentComplex[]): void {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime || runtime.abortController.signal.aborted) return;
    this.jobStore.setContentParts(streamId, contentParts, runtime);
  }

  /**
   * Set reference to the collectedUsage array.
   * This array accumulates token usage from all models during generation.
   */
  setCollectedUsage(streamId: string, collectedUsage: UsageMetadata[]): void {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime || runtime.abortController.signal.aborted) return;
    this.jobStore.setCollectedUsage(streamId, collectedUsage, runtime);
  }

  /**
   * Set reference to the graph instance.
   */
  setGraph(streamId: string, graph: StandardGraph): void {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime || runtime.abortController.signal.aborted) return;
    this.jobStore.setGraph(streamId, graph, runtime);
  }

  /**
   * Get resume state for reconnecting clients.
   */
  async getResumeState(streamId: string, version?: JobVersion): Promise<t.ResumeState | null> {
    const jobData = await this.jobStore.getJob(streamId);
    const origin = this.generationContext.getStore()?.job;
    const expected = version ?? (origin?.streamId === streamId ? origin : undefined);
    if (!jobData || (expected && !this.matchesJob(jobData, expected))) return null;

    const result = await this.jobStore.getContentParts(streamId, jobData);
    const aggregatedContent = result?.content ?? [];
    const runSteps = await this.jobStore.getRunSteps(streamId, jobData);
    if (!this.matchesJob(await this.jobStore.getJob(streamId), jobData)) return null;
    let titleEvent: t.ResumeState['titleEvent'];
    if (jobData.titleEvent) {
      try {
        titleEvent = JSON.parse(jobData.titleEvent) as t.ResumeState['titleEvent'];
      } catch {
        // Ignore malformed persisted title events.
      }
    }
    let replayEvents: t.ResumeState['replayEvents'];
    if (jobData.replayEvents) {
      try {
        replayEvents = JSON.parse(jobData.replayEvents) as t.ResumeState['replayEvents'];
      } catch {
        // Ignore malformed persisted replay events.
      }
    }

    let contextUsage: t.ResumeState['contextUsage'];
    if (jobData.contextUsage) {
      try {
        contextUsage = JSON.parse(jobData.contextUsage) as t.ResumeState['contextUsage'];
      } catch {
        // Ignore malformed persisted context usage.
      }
    }

    /** Persisted per model call by trackTokenUsage — unlike the live
     *  collectedUsage reference, this survives cross-replica resumes. */
    let collectedUsage: t.ResumeState['collectedUsage'];
    if (jobData.tokenUsage) {
      try {
        const parsed = JSON.parse(jobData.tokenUsage) as t.ResumeState['collectedUsage'];
        collectedUsage = parsed && parsed.length > 0 ? parsed : undefined;
      } catch {
        // Ignore malformed persisted token usage.
      }
    }

    logger.debug(`[GenerationJobManager] getResumeState:`, {
      streamId,
      runStepsLength: runSteps.length,
      aggregatedContentLength: aggregatedContent.length,
      collectedUsageLength: collectedUsage?.length ?? 0,
    });

    return {
      runSteps,
      aggregatedContent,
      userMessage: jobData.userMessage,
      responseMessageId: jobData.responseMessageId,
      conversationId: jobData.conversationId,
      sender: jobData.sender,
      iconURL: jobData.iconURL,
      model: jobData.model,
      titleEvent,
      replayEvents,
      collectedUsage,
      contextUsage,
    };
  }

  /**
   * Mark that sync has been sent.
   * Persists to Redis for cross-replica consistency.
   */
  markSyncSent(streamId: string, version?: JobVersion): void {
    const runtime = version
      ? this.runtimeState.get(generationKey(streamId, version.generationId))
      : this.getRuntimeForWrite(streamId);
    if (!runtime) return;
    runtime.syncSent = true;
    this.jobStore.updateJob(streamId, { syncSent: true }, runtime).catch((err) => {
      logger.error(`[GenerationJobManager] Failed to persist syncSent flag:`, err);
    });
  }

  /**
   * Check if sync has been sent.
   * Checks local runtime first, then falls back to Redis for cross-replica scenarios.
   */
  async wasSyncSent(streamId: string): Promise<boolean> {
    const localSyncSent = this.getRuntimeForWrite(streamId)?.syncSent;
    if (localSyncSent !== undefined) {
      return localSyncSent;
    }
    // Cross-replica: check Redis
    const jobData = await this.jobStore.getJob(streamId);
    return jobData?.syncSent ?? false;
  }

  /**
   * Emit a done event.
   * Persists finalEvent to Redis for cross-replica access.
   */
  async emitDone(streamId: string, event: t.ServerSentEvent): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime) return;
    const version = { generationId: runtime.generationId, stopping: false };
    const current = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(current, version) || current?.stopping) return;
    runtime.finalEvent = event;
    await this.jobStore.updateJob(streamId, { finalEvent: JSON.stringify(event) }, version);
    await this.eventTransport.emitDone(generationKey(streamId, version.generationId), event);
  }

  /** Emit an error for the originating generation. */
  async emitError(streamId: string, error: string): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime) return;
    const version = { generationId: runtime.generationId, stopping: false };
    const current = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(current, version) || current?.stopping) return;
    runtime.errorEvent = error;
    await this.jobStore.updateJob(streamId, { error }, version);
    await this.eventTransport.emitError(generationKey(streamId, version.generationId), error);
  }

  private async cleanup(): Promise<void> {
    const count = await this.jobStore.cleanup();
    const keys = new Set([
      ...this.eventTransport.getTrackedStreamIds(),
      ...this.runtimeState.keys(),
    ]);
    for (const key of keys) {
      const streamId = streamFromGenerationKey(key);
      const job = await this.jobStore.getJob(streamId);
      if (job && generationKey(streamId, job.generationId) === key) continue;
      const runtime = this.runtimeState.get(key);
      runtime?.abortController.abort();
      if (runtime) {
        this.jobStore.clearContentState(streamId, runtime);
        this.finishRuntime(streamId, runtime, true);
      }
      if (this.eventTransport.getSubscriberCount(key) > 0) {
        try {
          await this.eventTransport.emitError(key, REAPED_JOB_ERROR);
        } catch (err) {
          logger.error(`[GenerationJobManager] Failed to notify reaped stream ${streamId}:`, err);
        }
      }
      this.eventTransport.cleanup(key);
    }

    if (count > 0) {
      logger.debug(`[GenerationJobManager] Cleaned up ${count} expired jobs`);
    }
  }

  /**
   * Get stream info for status endpoint.
   */
  async getStreamInfo(streamId: string): Promise<{
    active: boolean;
    status: t.GenerationJobStatus;
    aggregatedContent?: Agents.MessageContentComplex[];
    createdAt: number;
  } | null> {
    const jobData = await this.jobStore.getJob(streamId);
    if (!jobData) {
      return null;
    }

    const result = await this.jobStore.getContentParts(streamId, jobData);
    if (!this.matchesJob(await this.jobStore.getJob(streamId), jobData)) return null;
    const aggregatedContent = result?.content ?? [];

    return {
      active: jobData.status === 'running',
      status: jobData.status as t.GenerationJobStatus,
      aggregatedContent,
      createdAt: jobData.createdAt,
    };
  }

  /**
   * Get total job count.
   */
  async getJobCount(): Promise<number> {
    return this.jobStore.getJobCount();
  }

  /** Returns sizes of internal runtime maps for diagnostics */
  getRuntimeStats(): {
    runtimeStateSize: number;
    runStepBufferSize: number;
    eventTransportStreams: number;
  } {
    return {
      runtimeStateSize: this.runtimeState.size,
      runStepBufferSize: this.runStepBuffers?.size ?? 0,
      eventTransportStreams: this.eventTransport.getTrackedStreamIds().length,
    };
  }

  /**
   * Get job count by status.
   */
  async getJobCountByStatus(): Promise<Record<t.GenerationJobStatus, number>> {
    const [running, complete, error, aborted] = await Promise.all([
      this.jobStore.getJobCountByStatus('running'),
      this.jobStore.getJobCountByStatus('complete'),
      this.jobStore.getJobCountByStatus('error'),
      this.jobStore.getJobCountByStatus('aborted'),
    ]);
    return { running, complete, error, aborted };
  }

  /**
   * Get active job IDs for a user.
   * Returns conversation IDs of running jobs belonging to the user.
   * Performs self-healing cleanup of stale entries.
   *
   * @param userId - The user ID to query
   * @returns Array of conversation IDs with active jobs
   */
  async getActiveJobIdsForUser(userId: string, tenantId?: string): Promise<string[]> {
    return this.jobStore.getActiveJobIdsByUser(userId, tenantId);
  }

  /**
   * Destroy the manager.
   * Cleans up all resources including runtime state, buffers, and stores.
   */
  async destroy(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    await this.jobStore.destroy();
    this.eventTransport.destroy();
    this.runtimeState.clear();
    this.localGenerations.clear();
    this.runningJobs.clear();
    this.syncRunningJobMetrics();
    this.runStepBuffers?.clear();
    this.replayEventWriteQueues.clear();
    this.tokenUsageWriteQueues.clear();

    logger.debug('[GenerationJobManager] Destroyed');
  }
}

export const GenerationJobManager: GenerationJobManagerClass = new GenerationJobManagerClass();
export { GenerationJobManagerClass };
