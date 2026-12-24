import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { logger, getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import {
  Constants,
  ContentTypes,
  StepEvents,
  UsageEvents,
  isTerminalMCPCall,
  parseTextParts,
  reconcileContextUsage,
  promptTokensFromUsage,
} from 'librechat-data-provider';
import type {
  TMessageContentParts,
  TContextUsageEvent,
  TTokenUsageEvent,
  Agents,
  MCPCallStatus,
  MCPResultSource,
  MCPResultApprovalStatus,
} from 'librechat-data-provider';
import type { StandardGraph } from '@librechat/agents';
import type { MCPCallRecord } from '~/governance/operation';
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
import { aggregateStreamChunks, serializeStreamContent } from './content';
import { generationKey, streamFromGenerationKey } from './generation';
import {
  advanceMCPCall,
  projectMCPContent,
  projectMCPSteps,
  stoppedMCPStatus,
} from '~/governance/operation';

const processId = randomUUID();

type MCPPartialWriter = (
  job: SerializableJobData,
  content: Agents.MessageContentComplex[],
  interrupted?: boolean,
) => Promise<Agents.MessageContentComplex[] | undefined>;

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

type StreamTerminal = { event: t.ServerSentEvent } | { error: string };
type BufferedChunk = { event: t.ServerSentEvent; cursor?: string };

function readFinalEvent(job: SerializableJobData): t.ServerSentEvent | undefined {
  if (!job.finalEvent) return;
  try {
    return JSON.parse(job.finalEvent) as t.ServerSentEvent;
  } catch {
    /* Ignore malformed retained events. */
  }
}

function getStoredTerminal(job: SerializableJobData): StreamTerminal | undefined {
  if (job.status === 'error' && job.error) return { error: job.error };
  const event = readFinalEvent(job);
  if (event) return { event };
  if (job.error) return { error: job.error };
  if (isTerminalJob(job)) return { error: 'Generation ended without a retained outcome' };
}

function isCoveredCursor(cursor: string, boundary: string): boolean {
  const [time, sequence] = cursor.split('-').map(BigInt);
  const [boundaryTime, boundarySequence] = boundary.split('-').map(BigInt);
  return time < boundaryTime || (time === boundaryTime && sequence <= boundarySequence);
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

function upsertReplayEvent<T extends t.ServerSentEvent>(events: T[], event: T): void {
  const stepId = getReplayStepId(event);
  const eventName = 'event' in event ? event.event : undefined;
  const existingIndex =
    stepId == null
      ? -1
      : events.findIndex(
          (candidate) =>
            'event' in candidate &&
            candidate.event === eventName &&
            getReplayStepId(candidate) === stepId,
        );
  if (existingIndex < 0) events.push(event);
  else events[existingIndex] = event;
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
  earlyEventBuffer: BufferedChunk[];
  hasSubscriber: boolean;
  allSubscribersLeftHandlers?: Array<(...args: unknown[]) => void>;
  pendingResponseSave?: Promise<unknown>;
  finalizingResponse?: boolean;
  auditSkippedMCPCall?: (record: MCPCallRecord) => Promise<void>;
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
  private persistMCPPartial?: MCPPartialWriter;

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

    this.jobStore.initialize(async (job) => {
      const runtime = this.runtimeState.get(generationKey(job.streamId, job.generationId));
      if (!this.persistMCPPartial || (!job.governedCalls && !runtime?.pendingResponseSave)) {
        return false;
      }
      if (job.error || job.finalEvent) {
        await this.completeJob(job.streamId, job.error, job.generationId);
        await this.jobStore.deleteJob(job.streamId, {
          generationId: job.generationId,
          stopping: false,
        });
      } else {
        await this.abortJob(job.streamId, job, 'cleanup');
      }
      return true;
    });

    this.cleanupInterval = setInterval(() => {
      this.cleanup().catch((error) => {
        logger.error('[GenerationJobManager] Stream cleanup failed:', error);
      });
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
    persistMCPPartial?: MCPPartialWriter;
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
    this.persistMCPPartial = services.persistMCPPartial;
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
    governedResponseId?: string,
  ): Promise<t.GenerationJob> {
    const tenantId = getTenantId();
    const safeTenantId = tenantId && tenantId !== SYSTEM_TENANT_ID ? tenantId : undefined;
    const previous = this.persistMCPPartial && (await this.jobStore.getJob(streamId));
    if (
      previous &&
      previous.userId === userId &&
      previous.tenantId === safeTenantId &&
      previous.generationId
    ) {
      const runtime = this.runtimeState.get(generationKey(streamId, previous.generationId));
      if (runtime) runtime.finalizingResponse = true;
      if (previous.governedCalls || runtime?.pendingResponseSave) {
        await this.finalizeReplacedResponse(previous, runtime, previous.generationId);
      }
    }
    const jobData = await this.jobStore.createJob(
      streamId,
      userId,
      conversationId,
      safeTenantId,
      governedResponseId,
    );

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
          !current.finalEvent &&
          !current.error &&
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
        governedMCP: jobData.governedMCP || !!jobData.governedCalls || undefined,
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

    const runtime: RuntimeJobState = {
      abortController: new AbortController(),
      generationId: jobData.generationId,
      readyPromise: Promise.resolve(),
      resolveReady: () => {},
      syncSent: jobData.syncSent ?? false,
      earlyEventBuffer: [],
      hasSubscriber: false,
      finalEvent: readFinalEvent(jobData),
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
        !runtime.errorEvent &&
        !runtime.finalizingResponse;
      if (
        !runtime.allSubscribersLeftHandlers?.length ||
        !canSavePartial() ||
        runtime.pendingResponseSave
      )
        return;
      this.generationContext
        .run({ job: { streamId, generationId: runtime.generationId } }, () =>
          this.queueResponseSave(runtime, async () => {
            const content = await this.jobStore.getContentParts(streamId, runtime);
            const current = await this.jobStore.getJob(streamId);
            if (
              !this.matchesJob(current, runtime) ||
              current?.status !== 'running' ||
              current.stopping ||
              current.finalEvent ||
              current.error ||
              !canSavePartial()
            ) {
              return;
            }
            const snapshot = projectMCPContent(content?.content ?? [], current.governedCalls, true);
            for (const handler of runtime.allSubscribersLeftHandlers ?? []) {
              try {
                await handler(snapshot);
              } catch (err) {
                logger.error('[GenerationJobManager] Stream disconnect handler failed:', err);
              }
            }
          }),
        )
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
    const version = {
      generationId: generationId ?? this.getRuntimeForWrite(streamId)?.generationId,
      stopping: false,
    };
    const runtime = this.runtimeState.get(generationKey(streamId, version.generationId));
    const current = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(current, version) || current?.status !== 'running' || current.stopping)
      return;
    runtime?.abortController.abort();
    await this.queueResponseSave(runtime, async () => {
      if (error && current.governedCalls) {
        const records = await this.stopMCPCalls(current, version);
        await this.persistStoppedMCPResponse(current, version, records);
      }
    });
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
    mode?: 'restart' | 'cleanup',
  ): Promise<AbortResult> {
    const recover = mode === 'restart';
    const initialJob = await this.jobStore.getJob(streamId);
    if (
      !initialJob ||
      initialJob.status !== 'running' ||
      initialJob.finalEvent ||
      initialJob.error ||
      (owner &&
        (initialJob.userId !== owner.userId ||
          (initialJob.tenantId != null && initialJob.tenantId !== owner.tenantId) ||
          ('generationId' in owner && initialJob.generationId !== owner.generationId))) ||
      (initialJob.generationId &&
        !(recover && initialJob.stopping) &&
        !(await this.jobStore.markStopping(streamId, initialJob.generationId)))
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
    const version = { generationId: initialJob.generationId, stopping: !!initialJob.generationId };
    const key = generationKey(streamId, version.generationId);
    const runtime = this.runtimeState.get(key);

    this.eventTransport.emitAbort?.(key, version.generationId);
    runtime?.abortController.abort();
    const { jobData, projected } = await this.queueResponseSave(runtime, async () => {
      const records = recover
        ? initialJob.governedCalls
        : await this.stopMCPCalls(initialJob, version);
      const result = await this.jobStore.getContentParts(streamId, version);
      const current = await this.jobStore.getJob(streamId);
      if (!current || !this.matchesJob(current, version)) {
        return { jobData: initialJob, projected: [] };
      }
      const storedContent = result?.content ?? [];
      const savedContent = await this.persistStoppedMCPResponse(
        current,
        version,
        records,
        storedContent,
        recover,
      );
      return {
        jobData: current,
        projected: savedContent ?? projectMCPContent(storedContent, records, true),
      };
    });
    const abortContent = filterPersistableAbortContent(projected);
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

    const finalEvent = JSON.stringify(abortFinalEvent);
    const removeJob = mode != null || this._cleanupOnComplete;
    await this.jobStore.updateJob(
      streamId,
      removeJob ? { finalEvent } : { status: 'aborted', completedAt: Date.now(), finalEvent },
      version,
    );
    await this.eventTransport.emitDone(key, abortFinalEvent);
    if (removeJob) {
      await this.jobStore.deleteJob(streamId, version);
    }
    if (!this._isRedis) this.jobStore.clearContentState(streamId, version);
    this.finishRuntime(streamId, version, removeJob);
    recordGenerationJob(this.storeLabel, 'aborted');

    return {
      success: true,
      jobData,
      content: abortContent,
      finalEvent: abortFinalEvent,
      text,
      collectedUsage,
      mcpResponseManaged: !!jobData.governedCalls && !!this.persistMCPPartial,
    };
  }

  async recoverInterruptedMCPJobs(): Promise<void> {
    for (const job of await this.jobStore.getRunningJobs()) {
      if (job.governedProcess && job.governedProcess !== processId) {
        await this.abortJob(job.streamId, job, 'restart');
      }
    }
  }

  /** Attach live listeners before reading the persisted remainder of the stream. */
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
    const key = generationKey(streamId, jobData.generationId);
    let replayBoundary = options?.chunkCursor;
    let sentCreated = options?.createdInSnapshot ?? false;
    let attaching = true;
    let closed = false;
    let terminal = getStoredTerminal(jobData);
    const buffered: BufferedChunk[] = [];

    const deliverChunk = (event: t.ServerSentEvent) => {
      if ((event as Record<string, unknown>)._internal) return;
      if ('created' in event) {
        if (sentCreated) return;
        sentCreated = true;
      }
      onChunk(event);
    };

    const deliverLive = (event: t.ServerSentEvent, cursor?: string) => {
      if (
        closed ||
        terminal ||
        (cursor && replayBoundary && isCoveredCursor(cursor, replayBoundary))
      ) {
        return;
      }
      deliverChunk(event);
    };

    // Pub/Sub sequences order live frames. Only a stored chunk cursor proves replay coverage.
    const subscriptionSequence = await this.eventTransport.getSequence?.(key);
    const transportSubscription = this.eventTransport.subscribe(key, {
      onChunk: (event, cursor) => {
        if (attaching) buffered.push({ event: event as t.ServerSentEvent, cursor });
        else deliverLive(event as t.ServerSentEvent, cursor);
      },
      onDone: (event) => finish({ event: event as t.ServerSentEvent }),
      onError: (error) => finish({ error }),
    });
    let detached = false;
    const subscription = {
      unsubscribe: () => {
        if (detached) return;
        detached = true;
        transportSubscription.unsubscribe();
      },
    };

    const finish = (outcome: StreamTerminal) => {
      if (closed) return;
      if (attaching) {
        terminal ??= outcome;
        return;
      }
      closed = true;
      outcome = terminal ?? outcome;
      if ('event' in outcome) runtime.finalEvent = outcome.event;
      else runtime.errorEvent = outcome.error;
      subscription.unsubscribe();
      if ('event' in outcome) onDone?.(outcome.event);
      else onError?.(outcome.error);
    };

    try {
      if (transportSubscription.ready) await transportSubscription.ready;
      const replayPersisted = options?.replayInitial || options?.chunkCursor != null;
      const chunks =
        replayPersisted && !terminal
          ? await this.jobStore.readChunks?.(streamId, jobData, replayBoundary)
          : undefined;
      if (!runtime.hasSubscriber) {
        await this.eventTransport.syncReorderBuffer?.(key, 0, subscriptionSequence);
      }

      const liveSteps =
        !this._isRedis &&
        jobData.governedMCP &&
        (options?.replayInitial || options?.skipBufferReplay)
          ? await this.jobStore.getRunSteps(streamId, jobData)
          : [];
      const current = await this.jobStore.getJob(streamId);
      const matching = current && this.matchesJob(current, jobData) ? current : null;
      if (matching) terminal = getStoredTerminal(matching) ?? terminal;
      if (!matching && !terminal) {
        subscription.unsubscribe();
        recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'not_found');
        return null;
      }
      recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'success');
      options?.onAttached?.(matching, terminal != null);

      attaching = false;
      if (terminal) {
        finish(terminal);
        return subscription;
      }

      const earlyEvents = !runtime.hasSubscriber ? runtime.earlyEventBuffer : [];
      runtime.earlyEventBuffer = [];
      runtime.hasSubscriber = true;
      runtime.resolveReady();
      const earlyBufferOffset = options?.skipBufferReplay ? options.earlyBufferOffset : 0;
      const earlyReplay = earlyBufferOffset == null ? [] : earlyEvents.slice(earlyBufferOffset);
      const deliverCreated = () => {
        if (sentCreated || !matching?.createdEventEmitted || !matching.userMessage) return;
        deliverChunk({
          created: true,
          message: { ...matching.userMessage, sender: 'User', isCreatedByUser: true },
          streamId,
          responseMessageId: matching.responseMessageId,
        });
      };
      if (liveSteps.length && matching?.governedCalls) {
        // An earlier subscriber may have drained the proposal event. Restore only
        // missing governed steps, using their original indexes and checked records.
        const replayedSteps = new Set<string>();
        for (const { event } of [...earlyReplay, ...buffered]) {
          if (
            'event' in event &&
            event.event === StepEvents.ON_RUN_STEP &&
            typeof event.data === 'object' &&
            typeof event.data.id === 'string'
          ) {
            replayedSteps.add(event.data.id);
          }
        }
        for (const step of projectMCPSteps(liveSteps, matching.governedCalls)) {
          if (replayedSteps.has(step.id) || step.stepDetails.type !== 'tool_calls') continue;
          const missingCalls = step.stepDetails.tool_calls?.filter((call) => {
            const id = 'governedMCP' in call && call.governedMCP?.operationId;
            return id && matching.governedCalls?.[id] && !options?.operationsInSnapshot?.has(id);
          });
          if (!missingCalls?.length) continue;
          deliverCreated();
          deliverChunk({
            event: StepEvents.ON_RUN_STEP,
            data: { ...step, stepDetails: { ...step.stepDetails, tool_calls: missingCalls } },
          });
        }
      }
      for (const { event, cursor } of earlyReplay) {
        if (options?.replayInitial && cursor) continue;
        if (cursor && (!replayBoundary || !isCoveredCursor(cursor, replayBoundary))) {
          replayBoundary = cursor;
        }
        deliverChunk(event);
      }
      if (
        options?.skipBufferReplay
          ? options.createdInSnapshot === false
          : this._isRedis || (options?.replayInitial && matching?.governedMCP)
      ) {
        deliverCreated();
      }

      if (chunks?.length) replayBoundary = chunks[chunks.length - 1].cursor;
      for (const { event } of chunks ?? []) deliverChunk(event);
      for (const { event, cursor } of buffered) deliverLive(event, cursor);
      buffered.length = 0;
      return subscription;
    } catch (err) {
      subscription.unsubscribe();
      recordGenerationStreamSubscription(this.storeLabel, subscriptionType, 'error');
      throw err;
    }
  }

  /**
   * Build the sync snapshot, then capture gap events from its Redis cursor or
   * the in-memory early buffer. The caller sends sync before the captured events.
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
    const runtime = this.runtimeState.get(generationKey(streamId, jobAtSnapshot.generationId));
    const bufferLengthAtSnapshot = runtime?.earlyEventBuffer.length ?? 0;
    const snapshot = isTerminalJob(jobAtSnapshot)
      ? null
      : await this.readResumeState(streamId, jobAtSnapshot, this._isRedis);
    const resumeState = snapshot?.state ?? null;
    const operationsInSnapshot = new Set<string>();
    if (!this._isRedis && resumeState?.governedMCP) {
      for (const part of resumeState.aggregatedContent ?? []) {
        const operation = part?.type === ContentTypes.TOOL_CALL && part.tool_call?.governedMCP;
        if (operation) operationsInSnapshot.add(operation.operationId);
      }
    }
    recordGenerationStreamSubscription(
      this.storeLabel,
      'resume_state',
      resumeState ? 'found' : 'missing',
    );

    const pendingEvents: t.ServerSentEvent[] = [];
    let capturing = true;
    let terminalAtAttach = false;
    const subscription = await this.subscribe(
      streamId,
      (event) => {
        if (!capturing) {
          onChunk(event);
        } else if (resumeState && 'created' in event) {
          resumeState.userMessage = event.message;
          resumeState.createdEventEmitted = true;
        } else {
          pendingEvents.push(event);
        }
      },
      onDone,
      onError,
      {
        skipBufferReplay: true,
        version: jobAtSnapshot,
        chunkCursor: snapshot?.cursor,
        createdInSnapshot: resumeState?.createdEventEmitted === true,
        operationsInSnapshot,
        earlyBufferOffset: this._isRedis ? undefined : bufferLengthAtSnapshot,
        onAttached: (current, terminal) => {
          terminalAtAttach = terminal;
          if (!resumeState) return;
          if (current?.createdEventEmitted && !resumeState.createdEventEmitted) {
            resumeState.responseMessageId = current.responseMessageId;
          } else {
            resumeState.responseMessageId ??= current?.responseMessageId;
          }
        },
      },
    );
    capturing = false;

    if (!subscription || terminalAtAttach) {
      return { subscription, resumeState: null, pendingEvents: [] };
    }
    if (pendingEvents.length > 0) {
      recordGenerationStreamResumePendingEvents(this.storeLabel, pendingEvents.length);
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

    let cursor: string | void = undefined;
    if (this._isRedis && 'event' in event && event.data !== undefined) {
      try {
        cursor = await this.jobStore.appendChunk(streamId, event, version);
      } catch {
        logger.error('[GenerationJobManager] Failed to append stream chunk');
      }
      if (event.event === 'on_run_step' || event.event === 'on_run_step_completed') {
        this.saveRunStepFromEvent(streamId, event.data as Record<string, unknown>, version);
      }
    }

    if (!runtime.hasSubscriber) {
      runtime.earlyEventBuffer.push({ event, cursor: cursor || undefined });
      if (!this._isRedis) return;
    }

    await this.eventTransport.emitChunk(key, event, cursor || undefined);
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

    upsertReplayEvent(replayEvents, event);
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

  async proposeMCPCall(
    streamId: string,
    generationId: string,
    record: MCPCallRecord,
  ): Promise<void> {
    const written = await this.jobStore.writeMCPCall(
      streamId,
      { generationId, stopping: false },
      record,
      undefined,
      processId,
    );
    if (!written) throw new Error('Generation ended before the MCP operation could be recorded');
    await this.auditSkippedMCPCall(streamId, generationId, record);
  }

  registerMCPNonExecutionAudit(
    streamId: string,
    generationId: string,
    audit: (record: MCPCallRecord) => Promise<void>,
  ): void {
    const runtime = this.runtimeState.get(generationKey(streamId, generationId));
    if (runtime) runtime.auditSkippedMCPCall = audit;
  }

  private async auditSkippedMCPCall(
    streamId: string,
    generationId: string | undefined,
    record: MCPCallRecord,
  ): Promise<void> {
    // A claimed call is audited by the shared execution boundary through completion.
    if (record.claimed || !isTerminalMCPCall(record.status)) return;
    const runtime = this.runtimeState.get(generationKey(streamId, generationId));
    await runtime?.auditSkippedMCPCall?.(record).catch(() => {
      logger.warn('[GovernanceMCP] Could not audit a skipped operation');
    });
  }

  async getMCPCall(
    streamId: string,
    generationId: string,
    operationId: string,
  ): Promise<MCPCallRecord | undefined> {
    const job = await this.jobStore.getJob(streamId);
    if (!job || job.generationId !== generationId) return;
    return job.governedCalls && Object.prototype.hasOwnProperty.call(job.governedCalls, operationId)
      ? job.governedCalls[operationId]
      : undefined;
  }

  async claimMCPCall(
    streamId: string,
    generationId: string,
    operationId: string,
  ): Promise<boolean> {
    const record = await this.getMCPCall(streamId, generationId, operationId);
    if (!record || record.claimed || record.status !== 'PENDING') return false;
    return this.jobStore.writeMCPCall(
      streamId,
      { generationId, stopping: false },
      { ...record, claimed: true },
      record.status,
      processId,
    );
  }

  async readMCPCall(
    streamId: string,
    messageId: string,
    operationId: string,
    owner: { userId: string; tenantId?: string },
  ): Promise<MCPCallRecord | undefined> {
    const job = await this.jobStore.getJob(streamId);
    if (
      job?.userId !== owner.userId ||
      job.tenantId !== owner.tenantId ||
      job.responseMessageId !== messageId
    )
      return;
    return job.governedCalls && Object.prototype.hasOwnProperty.call(job.governedCalls, operationId)
      ? job.governedCalls[operationId]
      : undefined;
  }

  async advanceMCPCall(
    streamId: string,
    generationId: string,
    operationId: string,
    status: MCPCallStatus,
    expiresAt?: number,
    resultSource?: MCPResultSource,
  ): Promise<boolean> {
    const record = await this.getMCPCall(streamId, generationId, operationId);
    if (!record) return false;
    const next = advanceMCPCall(record, status, resultSource);
    if (!next) return false;
    const written = await this.jobStore.writeMCPCall(
      streamId,
      { generationId, stopping: false },
      next,
      record.status,
      processId,
      expiresAt,
    );
    if (written) await this.auditSkippedMCPCall(streamId, generationId, next);
    return written;
  }

  async setMCPGovernedArguments(
    streamId: string,
    generationId: string,
    operationId: string,
    args: string,
  ): Promise<boolean> {
    const record = await this.getMCPCall(streamId, generationId, operationId);
    if (!record?.claimed || record.status !== 'PENDING' || record.argumentsChecked) return false;
    return this.jobStore.writeMCPCall(
      streamId,
      { generationId, stopping: false },
      { ...record, arguments: args, argumentsChecked: true },
      'PENDING',
      processId,
    );
  }

  async setMCPResultApproval(
    streamId: string,
    messageId: string,
    operationId: string,
    owner: { userId: string; tenantId?: string },
    status: MCPResultApprovalStatus,
  ): Promise<boolean> {
    const job = await this.jobStore.getJob(streamId);
    if (
      !job?.generationId ||
      job.governedProcess !== processId ||
      job.userId !== owner.userId ||
      job.tenantId !== owner.tenantId ||
      job.responseMessageId !== messageId
    )
      return false;
    const record = job.governedCalls?.[operationId];
    if (record?.status !== 'SUCCEEDED') return false;
    return this.jobStore.writeMCPCall(
      streamId,
      { generationId: job.generationId, stopping: false },
      { ...record, resultApprovalStatus: status },
      record.status,
      processId,
    );
  }

  async projectMCPResponse(
    streamId: string,
    generationId: string,
    content: Agents.MessageContentComplex[],
  ): Promise<Agents.MessageContentComplex[]> {
    const job = await this.jobStore.getJob(streamId);
    return job?.generationId === generationId
      ? projectMCPContent(content, job.governedCalls, true)
      : content;
  }

  async finalizeMCPResponse(
    streamId: string,
    generationId: string,
    content: Agents.MessageContentComplex[],
  ): Promise<Agents.MessageContentComplex[]> {
    const job = await this.jobStore.getJob(streamId);
    if (job?.generationId === generationId && !job.stopping) {
      await this.stopMCPCalls(job, { generationId, stopping: false }, 'NOT_EXECUTED');
    }
    return this.projectMCPResponse(streamId, generationId, content);
  }

  async saveMCPResponse<T extends object>(
    streamId: string,
    generationId: string,
    write: () => Promise<T>,
  ): Promise<T | object> {
    const runtime = this.runtimeState.get(generationKey(streamId, generationId));
    if (!runtime) return {};
    const save = async () => {
      const job = await this.jobStore.getJob(streamId);
      if (job?.generationId !== generationId || job.stopping || job.status !== 'running') return {};
      return write();
    };
    runtime.finalizingResponse = true;
    return this.queueResponseSave(runtime, save);
  }

  private async queueResponseSave<T>(
    runtime: RuntimeJobState | undefined,
    write: () => Promise<T>,
  ): Promise<T> {
    if (!runtime) return write();
    const pending = (runtime.pendingResponseSave ?? Promise.resolve()).then(write, write);
    runtime.pendingResponseSave = pending;
    try {
      return await pending;
    } finally {
      if (runtime.pendingResponseSave === pending) runtime.pendingResponseSave = undefined;
    }
  }

  private async finalizeReplacedResponse(
    previous: SerializableJobData,
    runtime: RuntimeJobState | undefined,
    generationId: string,
  ): Promise<void> {
    if (!(await this.jobStore.markStopping(previous.streamId, generationId))) {
      await runtime?.pendingResponseSave?.catch(() => undefined);
      return;
    }
    runtime?.abortController.abort();
    const version = { generationId, stopping: true };
    await this.queueResponseSave(runtime, async () => {
      const records = await this.stopMCPCalls(previous, version);
      await this.persistStoppedMCPResponse(previous, version, records);
    });
  }

  private async persistStoppedMCPResponse(
    job: SerializableJobData,
    version: JobVersion,
    records: SerializableJobData['governedCalls'],
    content?: Agents.MessageContentComplex[],
    recover = false,
  ): Promise<Agents.MessageContentComplex[] | undefined> {
    if (!records || !this.persistMCPPartial) return;
    try {
      const parts =
        content ?? (await this.jobStore.getContentParts(job.streamId, version))?.content;
      return await this.persistMCPPartial({ ...job, governedCalls: records }, parts ?? [], recover);
    } catch (error) {
      if (recover) throw error;
      logger.error('[GenerationJobManager] Could not update the saved MCP partial response');
    }
  }

  private async stopMCPCalls(
    job: SerializableJobData,
    version: JobVersion,
    waiting: 'CANCELLED' | 'NOT_EXECUTED' = 'CANCELLED',
  ) {
    const current = await this.jobStore.getJob(job.streamId);
    if (!this.matchesJob(current, version) || !current?.governedCalls) return;
    for (const record of Object.values(current.governedCalls)) {
      const stopped = stoppedMCPStatus(record.status);
      const next =
        record.resultApprovalStatus === 'PENDING'
          ? { ...record, resultApprovalStatus: 'CANCELLED' as const }
          : advanceMCPCall(record, stopped === 'CANCELLED' ? waiting : stopped);
      if (!next) continue;
      const written = await this.jobStore.writeMCPCall(
        job.streamId,
        version,
        next,
        record.status,
        processId,
      );
      if (written && next.status !== record.status) {
        await this.auditSkippedMCPCall(job.streamId, version.generationId, next);
      }
    }
    const stopped = await this.jobStore.getJob(job.streamId);
    return this.matchesJob(stopped, version) ? stopped?.governedCalls : undefined;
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
    return (await this.readResumeState(streamId, version))?.state ?? null;
  }

  private async readResumeState(
    streamId: string,
    version?: JobVersion,
    persisted = false,
  ): Promise<{ state: t.ResumeState; cursor?: string } | null> {
    let jobData = await this.jobStore.getJob(streamId);
    const origin = this.generationContext.getStore()?.job;
    const expected = version ?? (origin?.streamId === streamId ? origin : undefined);
    if (!jobData || (expected && !this.matchesJob(jobData, expected))) return null;

    const chunks = persisted ? await this.jobStore.readChunks?.(streamId, jobData) : undefined;
    const stored = chunks && aggregateStreamChunks(chunks);
    const cached = stored ? null : await this.jobStore.getContentParts(streamId, jobData);
    const { content: aggregatedContent, contentPartIndexes } = cached?.contentPartIndexes
      ? cached
      : serializeStreamContent(stored?.content ?? cached?.content ?? []);
    const runSteps = stored?.runSteps ?? (await this.jobStore.getRunSteps(streamId, jobData));
    const current = await this.jobStore.getJob(streamId);
    if (!current || !this.matchesJob(current, jobData)) return null;
    jobData = current;
    let titleEvent: t.ResumeState['titleEvent'];
    if (jobData.titleEvent) {
      try {
        titleEvent = JSON.parse(jobData.titleEvent) as t.ResumeState['titleEvent'];
      } catch {
        // Ignore malformed persisted title events.
      }
    }
    let replayEvents: t.ResumeState['replayEvents'];
    if (chunks) {
      const oauthEvents: t.StreamEvent[] = [];
      for (const { event } of chunks) {
        if ('event' in event && isOAuthReplayEvent(event)) upsertReplayEvent(oauthEvents, event);
      }
      if (oauthEvents.length) replayEvents = oauthEvents;
    } else if (jobData.replayEvents) {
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
      cursor: chunks && (chunks[chunks.length - 1]?.cursor ?? '0-0'),
      state: {
        runSteps: projectMCPSteps(runSteps, jobData.governedCalls),
        aggregatedContent: projectMCPContent(aggregatedContent, jobData.governedCalls),
        contentPartIndexes,
        userMessage: jobData.userMessage,
        createdEventEmitted: jobData.createdEventEmitted === true,
        responseMessageId: jobData.responseMessageId,
        governedMCP: jobData.governedMCP || !!jobData.governedCalls || undefined,
        conversationId: jobData.conversationId,
        sender: jobData.sender,
        iconURL: jobData.iconURL,
        model: jobData.model,
        titleEvent,
        replayEvents,
        collectedUsage,
        contextUsage,
      },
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
    const finalEvent = JSON.stringify(event);
    await this.jobStore.updateJob(streamId, { finalEvent }, version);
    const stored = await this.jobStore.getJob(streamId);
    if (
      !this.matchesJob(stored, version) ||
      stored?.stopping ||
      stored?.finalEvent !== finalEvent
    ) {
      return;
    }
    runtime.finalEvent = event;
    await this.eventTransport.emitDone(generationKey(streamId, version.generationId), event);
  }

  /** Emit an error for the originating generation. */
  async emitError(streamId: string, error: string): Promise<void> {
    const runtime = this.getRuntimeForWrite(streamId);
    if (!runtime) return;
    const version = { generationId: runtime.generationId, stopping: false };
    const current = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(current, version) || current?.stopping) return;
    await this.jobStore.updateJob(streamId, { error }, version);
    const stored = await this.jobStore.getJob(streamId);
    if (!this.matchesJob(stored, version) || stored?.stopping || stored?.error !== error) return;
    runtime.errorEvent = error;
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
    const current = await this.jobStore.getJob(streamId);
    if (!current || !this.matchesJob(current, jobData)) return null;
    const aggregatedContent = projectMCPContent(result?.content ?? [], current.governedCalls);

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
