import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import type { StandardGraph } from '@librechat/agents';
import type { MCPCallRecord } from '~/governance/operation';
import type { Agents, MCPCallStatus } from 'librechat-data-provider';
import type { Redis, Cluster } from 'ioredis';
import type {
  CreatedJobData,
  SerializableJobData,
  PersistedChunk,
  UsageMetadata,
  IJobStore,
  JobStatus,
  JobVersion,
} from '~/stream/interfaces/IJobStore';
import { aggregateStreamChunks, serializeStreamContent } from '~/stream/content';
import { generationKey, streamFromGenerationKey } from '~/stream/generation';

/**
 * Key prefixes for Redis storage.
 * All keys include the streamId for easy cleanup.
 * Note: streamId === conversationId, so no separate mapping needed.
 *
 * IMPORTANT: Uses hash tags {streamId} for Redis Cluster compatibility.
 * All keys for the same stream hash to the same slot, enabling:
 * - Pipeline operations across related keys
 * - Atomic multi-key operations
 */
const KEYS = {
  /** Job metadata: stream:{streamId}:job */
  job: (streamId: string) => `stream:{${streamId}}:job`,
  /** Chunk stream (Redis Streams): stream:{streamId}:chunks */
  chunks: (streamId: string) => `stream:{${streamId}}:chunks`,
  /** Run steps: stream:{streamId}:runsteps */
  runSteps: (streamId: string) => `stream:{${streamId}}:runsteps`,
  /** Running jobs set for cleanup (global set - single slot) */
  runningJobs: 'stream:running',
  /** User's active jobs set, tenant-qualified when tenantId is available */
  userJobs: (userId: string, tenantId?: string) =>
    tenantId ? `stream:user:{${tenantId}:${userId}}:jobs` : `stream:user:{${userId}}:jobs`,
};

/** Metadata and replay keys share a cluster slot. Check their owner within each mutation. */
const CHECK_VERSION = `if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
  if ARGV[1] ~= "*" and (redis.call("HGET", KEYS[1], "generationId") or "") ~= ARGV[1] then
    return 0
  end
  if ARGV[2] ~= "*" and (redis.call("HGET", KEYS[1], "stopping") or "0") ~= ARGV[2] then
    return 0
  end`;

function versionArgs(version?: JobVersion): [string, string] {
  if (!version) return ['*', '*'];
  return [
    version.generationId ?? '',
    version.stopping == null ? '*' : String(Number(version.stopping)),
  ];
}

/**
 * Default TTL values in seconds.
 * Can be overridden via constructor options.
 */
const DEFAULT_TTL = {
  /** TTL for completed jobs (5 minutes) */
  completed: 300,
  /** TTL for running jobs/chunks (20 minutes - failsafe for crashed jobs) */
  running: 1200,
  /** TTL for chunks after completion (0 = delete immediately) */
  chunksAfterComplete: 0,
  /** TTL for run steps after completion (0 = delete immediately) */
  runStepsAfterComplete: 0,
  /** Safety-net TTL for per-user job tracking sets (24 hours). Refreshed on each createJob. */
  userJobsSet: 86400,
};

/**
 * Redis implementation of IJobStore.
 * Enables horizontal scaling with multi-instance deployments.
 *
 * Storage strategy:
 * - Job metadata: Redis Hash (fast field access)
 * - Chunks: Redis Streams (append-only, efficient for streaming)
 * - Run steps: Redis String (JSON serialized)
 *
 * Note: streamId === conversationId, so getJob(conversationId) works directly.
 *
 * @example
 * ```ts
 * import { ioredisClient } from '~/cache';
 * const store = new RedisJobStore(ioredisClient);
 * await store.initialize();
 * ```
 */
/**
 * Configuration options for RedisJobStore
 */
export interface RedisJobStoreOptions {
  /** TTL for completed jobs in seconds (default: 300 = 5 minutes) */
  completedTtl?: number;
  /** TTL for running jobs/chunks in seconds (default: 1200 = 20 minutes) */
  runningTtl?: number;
  /** TTL for chunks after completion in seconds (default: 0 = delete immediately) */
  chunksAfterCompleteTtl?: number;
  /** TTL for run steps after completion in seconds (default: 0 = delete immediately) */
  runStepsAfterCompleteTtl?: number;
  /** TTL for per-user job tracking sets in seconds (default: 86400 = 24 hours). 0 = no TTL. */
  userJobsSetTtl?: number;
}

export class RedisJobStore implements IJobStore {
  private redis: Redis | Cluster;
  private onRunningJobRemoval?: (job: SerializableJobData) => Promise<boolean>;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private ttl: typeof DEFAULT_TTL;

  /** Whether Redis client is in cluster mode (affects pipeline usage) */
  private isCluster: boolean;

  /**
   * Local cache for graph references on THIS instance.
   * Enables fast reconnects when client returns to the same server.
   * Uses WeakRef to allow garbage collection when graph is no longer needed.
   */
  private localGraphCache = new Map<string, WeakRef<StandardGraph>>();

  /**
   * Local cache for collectedUsage arrays.
   * Generation happens on a single instance, so collectedUsage is only available locally.
   * For cross-replica abort, the abort handler falls back to text-based token counting.
   */
  private localCollectedUsageCache = new Map<string, UsageMetadata[]>();

  /** Cleanup interval in ms (1 minute) */
  private cleanupIntervalMs = 60000;

  constructor(redis: Redis | Cluster, options?: RedisJobStoreOptions) {
    this.redis = redis;
    this.ttl = {
      completed: options?.completedTtl ?? DEFAULT_TTL.completed,
      running: options?.runningTtl ?? DEFAULT_TTL.running,
      chunksAfterComplete: options?.chunksAfterCompleteTtl ?? DEFAULT_TTL.chunksAfterComplete,
      runStepsAfterComplete: options?.runStepsAfterCompleteTtl ?? DEFAULT_TTL.runStepsAfterComplete,
      userJobsSet: options?.userJobsSetTtl ?? DEFAULT_TTL.userJobsSet,
    };
    // Detect cluster mode using ioredis's isCluster property
    this.isCluster = (redis as Cluster).isCluster === true;
  }

  async initialize(
    onRunningJobRemoval?: (job: SerializableJobData) => Promise<boolean>,
  ): Promise<void> {
    this.onRunningJobRemoval = onRunningJobRemoval;
    if (this.cleanupInterval) {
      return;
    }

    // Start periodic cleanup
    this.cleanupInterval = setInterval(() => {
      this.cleanup().catch((err) => {
        logger.error('[RedisJobStore] Cleanup error:', err);
      });
    }, this.cleanupIntervalMs);

    if (this.cleanupInterval.unref) {
      this.cleanupInterval.unref();
    }

    logger.info('[RedisJobStore] Initialized with cleanup interval');
  }

  async createJob(
    streamId: string,
    userId: string,
    conversationId?: string,
    tenantId?: string,
    governedResponseId?: string,
  ): Promise<CreatedJobData> {
    const job: SerializableJobData = {
      streamId,
      userId,
      ...(tenantId && { tenantId }),
      status: 'running',
      createdAt: Date.now(),
      generationId: randomUUID(),
      stopping: false,
      conversationId,
      ...(governedResponseId && { governedMCP: true, responseMessageId: governedResponseId }),
      syncSent: false,
    };

    const key = KEYS.job(streamId);
    const member = generationKey(streamId, job.generationId);
    const userJobsKey = KEYS.userJobs(userId, tenantId);
    const [created, previousGenerationId, wasRunning] = (await this.redis.eval(
      `local owner = redis.call("HGET", KEYS[1], "userId")
        local tenant = redis.call("HGET", KEYS[1], "tenantId")
        if (owner and owner ~= ARGV[1]) or (tenant and tenant ~= ARGV[2]) then return {0, "", 0} end
        local generation = redis.call("HGET", KEYS[1], "generationId") or ""
        local wasRunning = redis.call("HGET", KEYS[1], "status") == "running" and 1 or 0
        redis.call("DEL", KEYS[1], KEYS[2], KEYS[3])
        redis.call("HSET", KEYS[1], unpack(ARGV, 4))
        redis.call("EXPIRE", KEYS[1], ARGV[3])
        return {1, generation, wasRunning}`,
      3,
      key,
      KEYS.chunks(streamId),
      KEYS.runSteps(streamId),
      userId,
      tenantId ?? '',
      this.ttl.running,
      ...Object.entries(this.serializeJob(job)).flat(),
    )) as [number, string, number];
    if (created !== 1) throw new Error('Generation job owner mismatch');

    if (previousGenerationId) {
      const replaced = generationKey(streamId, previousGenerationId);
      this.clearLocalContent(replaced);
      await this.untrackJob(replaced, userJobsKey);
    }

    // For cluster mode, we can't pipeline keys on different slots
    // The job key uses hash tag {streamId}, runningJobs and userJobs are on different slots
    if (this.isCluster) {
      await this.redis.sadd(KEYS.runningJobs, member);
      await this.redis.sadd(userJobsKey, member);
      if (this.ttl.userJobsSet > 0) {
        await this.redis.expire(userJobsKey, this.ttl.userJobsSet);
      }
    } else {
      const pipeline = this.redis.pipeline();
      pipeline.sadd(KEYS.runningJobs, member);
      pipeline.sadd(userJobsKey, member);
      if (this.ttl.userJobsSet > 0) {
        pipeline.expire(userJobsKey, this.ttl.userJobsSet);
      }
      await pipeline.exec();
    }

    logger.debug(`[RedisJobStore] Created job: ${streamId}`);
    return {
      ...job,
      replacedGenerationId: wasRunning && previousGenerationId ? previousGenerationId : undefined,
    };
  }

  async getJob(streamId: string): Promise<SerializableJobData | null> {
    const data = await this.redis.hgetall(KEYS.job(streamId));
    if (!data || Object.keys(data).length === 0) {
      return null;
    }
    return this.deserializeJob(data);
  }

  async updateJob(
    streamId: string,
    updates: Partial<SerializableJobData>,
    version?: JobVersion,
  ): Promise<void> {
    const fields = Object.entries(this.serializeJob(updates as SerializableJobData)).flat();
    if (fields.length === 0) return;

    const terminal =
      updates.status != null && ['complete', 'error', 'aborted'].includes(updates.status);
    if (!terminal) {
      await this.redis.eval(
        `${CHECK_VERSION}
          redis.call("HSET", KEYS[1], unpack(ARGV, 3))
          return 1`,
        1,
        KEYS.job(streamId),
        ...versionArgs(version),
        ...fields,
      );
      return;
    }

    const job = await this.getJob(streamId);
    if (!job) return;
    const updated = await this.redis.eval(
      `${CHECK_VERSION}
        redis.call("HSET", KEYS[1], unpack(ARGV, 6))
        redis.call("EXPIRE", KEYS[1], ARGV[3])
        for i = 2, 3 do
          local ttl = ARGV[i + 2]
          if ttl == "0" then redis.call("DEL", KEYS[i])
          else redis.call("EXPIRE", KEYS[i], ttl) end
        end
        return 1`,
      3,
      KEYS.job(streamId),
      KEYS.chunks(streamId),
      KEYS.runSteps(streamId),
      ...versionArgs(version ?? job),
      this.ttl.completed,
      this.ttl.chunksAfterComplete,
      this.ttl.runStepsAfterComplete,
      ...fields,
    );
    if (updated === 1) {
      const member = generationKey(streamId, job.generationId);
      this.clearLocalContent(member);
      await this.untrackJob(member, KEYS.userJobs(job.userId, job.tenantId));
    }
  }

  async writeMCPCall(
    streamId: string,
    version: JobVersion,
    record: MCPCallRecord,
    expected: MCPCallStatus | undefined,
    processId: string,
    expiresAt?: number,
  ): Promise<boolean> {
    const updated = await this.redis
      .eval(
        `${CHECK_VERSION}
        if redis.call("HGET", KEYS[1], "status") ~= "running" then return 0 end
        if ARGV[4] == "" and (redis.call("HGET", KEYS[1], "error") or "") ~= "" then return 0 end
        if ARGV[7] ~= "" then
          local now = redis.call("TIME")
          if now[1] * 1000 + math.floor(now[2] / 1000) >= tonumber(ARGV[7]) then return 0 end
        end
        local value = redis.call("HGET", KEYS[1], ARGV[3])
        local old = value and cjson.decode(value)
        if (old and old.status or "") ~= ARGV[4] then return 0 end
        local next = cjson.decode(ARGV[6])
        if old and old.claimed and not next.claimed then return 0 end
        if old and old.status == next.status and (old.claimed or old.status == "SUCCEEDED") then
          local setsArguments = old.status == "PENDING" and old.claimed and not old.argumentsChecked and next.argumentsChecked
          if not setsArguments then
            local result = next.resultApprovalStatus
            if old.status ~= "SUCCEEDED" or not result then return 0 end
            if result == "PENDING" and old.resultApprovalStatus then return 0 end
            if result ~= "PENDING" and old.resultApprovalStatus ~= "PENDING" then return 0 end
          end
        end
        redis.call("HSETNX", KEYS[1], "governedProcess", ARGV[5])
        redis.call("HSET", KEYS[1], ARGV[3], ARGV[6])
        return 1`,
        1,
        KEYS.job(streamId),
        ...versionArgs(version),
        'mcp:' + record.operationId,
        expected ?? '',
        processId,
        JSON.stringify(record),
        expiresAt ?? '',
      )
      .catch(() => {
        throw new Error('Could not persist the governed MCP operation');
      });
    return updated === 1;
  }

  async markStopping(streamId: string, generationId: string): Promise<boolean> {
    const stopped = await this.redis.eval(
      `if redis.call("HGET", KEYS[1], "generationId") ~= ARGV[1]
          or redis.call("HGET", KEYS[1], "status") ~= "running"
          or (redis.call("HGET", KEYS[1], "finalEvent") or "") ~= ""
          or (redis.call("HGET", KEYS[1], "error") or "") ~= ""
          or redis.call("HGET", KEYS[1], "stopping") == "1" then return 0 end
        redis.call("HSET", KEYS[1], "stopping", "1")
        return 1`,
      1,
      KEYS.job(streamId),
      generationId,
    );
    return stopped === 1;
  }

  async deleteJob(streamId: string, version?: JobVersion): Promise<void> {
    const job = await this.getJob(streamId);
    if (!job) return;
    const deleted = await this.redis.eval(
      `${CHECK_VERSION}
        redis.call("DEL", KEYS[1], KEYS[2], KEYS[3])
        return 1`,
      3,
      KEYS.job(streamId),
      KEYS.chunks(streamId),
      KEYS.runSteps(streamId),
      ...versionArgs(version ?? job),
    );
    if (deleted === 1) {
      const member = generationKey(streamId, job.generationId);
      this.clearLocalContent(member);
      await this.untrackJob(member, KEYS.userJobs(job.userId, job.tenantId));
      logger.debug(`[RedisJobStore] Deleted job: ${streamId}`);
    }
  }

  private async untrackJob(member: string, userJobsKey: string): Promise<void> {
    await Promise.all([
      this.redis.srem(KEYS.runningJobs, member),
      this.redis.srem(userJobsKey, member),
    ]);
  }

  async hasJob(streamId: string): Promise<boolean> {
    const exists = await this.redis.exists(KEYS.job(streamId));
    return exists === 1;
  }

  async getRunningJobs(): Promise<SerializableJobData[]> {
    const streamIds = await this.redis.smembers(KEYS.runningJobs);
    if (streamIds.length === 0) {
      return [];
    }

    const jobs: SerializableJobData[] = [];
    for (const member of streamIds) {
      const streamId = streamFromGenerationKey(member);
      const job = await this.getJob(streamId);
      if (job?.status === 'running' && generationKey(streamId, job.generationId) === member) {
        jobs.push(job);
      }
    }
    return jobs;
  }

  async cleanup(): Promise<number> {
    const now = Date.now();
    const streamIds = await this.redis.smembers(KEYS.runningJobs);
    let cleaned = 0;

    // Clean up stale local graph cache entries (WeakRefs that were collected)
    for (const [streamId, graphRef] of this.localGraphCache) {
      if (!graphRef.deref()) {
        this.localGraphCache.delete(streamId);
      }
    }

    // Process in batches of 50 to avoid sequential per-job round-trips
    const BATCH_SIZE = 50;
    for (let i = 0; i < streamIds.length; i += BATCH_SIZE) {
      const batch = streamIds.slice(i, i + BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map(async (member) => {
          const streamId = streamFromGenerationKey(member);
          const job = await this.getJob(streamId);

          // Job no longer exists (TTL expired) - remove from set
          if (!job || member !== generationKey(streamId, job.generationId)) {
            await this.redis.srem(KEYS.runningJobs, member);
            this.clearLocalContent(member);
            return 1;
          }

          // Job completed but still in running set (shouldn't happen, but handle it)
          // Only remove from tracking sets — do NOT delete the job hash, which has
          // its own completedTtl so clients can still poll for final status.
          if (job.status !== 'running') {
            await this.untrackJob(member, KEYS.userJobs(job.userId, job.tenantId));
            this.clearLocalContent(member);
            return 1;
          }

          // Stale running job (failsafe - running for > configured TTL)
          if (now - job.createdAt > this.ttl.running * 1000) {
            logger.warn(`[RedisJobStore] Cleaning up stale job: ${streamId}`);
            if (!(await this.onRunningJobRemoval?.(job))) {
              await this.deleteJob(streamId, job);
            }
            return 1;
          }

          return 0;
        }),
      );
      for (const result of results) {
        if (result.status === 'fulfilled') {
          cleaned += result.value;
        } else {
          logger.warn(`[RedisJobStore] Cleanup failed for a job:`, result.reason);
        }
      }
    }

    if (cleaned > 0) {
      logger.debug(`[RedisJobStore] Cleaned up ${cleaned} jobs`);
    }

    return cleaned;
  }

  async getJobCount(): Promise<number> {
    // This is approximate - counts jobs in running set + scans for job keys
    // For exact count, would need to scan all job:* keys
    const runningCount = await this.redis.scard(KEYS.runningJobs);
    return runningCount;
  }

  async getJobCountByStatus(status: JobStatus): Promise<number> {
    if (status === 'running') {
      return this.redis.scard(KEYS.runningJobs);
    }

    // For other statuses, we'd need to scan - return 0 for now
    // In production, consider maintaining separate sets per status if needed
    return 0;
  }

  /**
   * Get active job IDs for a user.
   * Returns conversation IDs of running jobs belonging to the user.
   * Also performs self-healing cleanup: removes stale entries for jobs that no longer exist.
   *
   * @param userId - The user ID to query
   * @returns Array of conversation IDs with active jobs
   */
  async getActiveJobIdsByUser(userId: string, tenantId?: string): Promise<string[]> {
    const userJobsKey = KEYS.userJobs(userId, tenantId);
    const trackedIds = await this.redis.smembers(userJobsKey);

    if (trackedIds.length === 0) {
      return [];
    }

    const activeIds: string[] = [];
    const staleIds: string[] = [];

    for (const member of trackedIds) {
      const streamId = streamFromGenerationKey(member);
      const job = await this.getJob(streamId);
      // Only include if job exists AND is still running
      if (
        job?.status === 'running' &&
        job.userId === userId &&
        job.tenantId === tenantId &&
        member === generationKey(streamId, job.generationId)
      ) {
        activeIds.push(streamId);
      } else {
        // Self-healing: job completed/deleted but mapping wasn't cleaned - mark for removal
        staleIds.push(member);
      }
    }

    if (staleIds.length > 0) {
      await this.redis.srem(userJobsKey, ...staleIds);
      logger.debug(
        `[RedisJobStore] Self-healed ${staleIds.length} stale job entries for user ${userId}`,
      );
    }

    return activeIds;
  }

  async destroy(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    // Clear local caches
    this.localGraphCache.clear();
    this.localCollectedUsageCache.clear();
    // Don't close the Redis connection - it's shared
    logger.info('[RedisJobStore] Destroyed');
  }

  // ===== Content State Methods =====
  // For Redis, content is primarily reconstructed from chunks.
  // However, we keep a LOCAL graph cache for fast same-instance reconnects.

  /**
   * Store graph reference in local cache.
   * This enables fast reconnects when client returns to the same instance.
   * Falls back to Redis chunk reconstruction for cross-instance reconnects.
   *
   * @param streamId - The stream identifier
   * @param graph - The graph instance (stored as WeakRef)
   */
  setGraph(streamId: string, graph: StandardGraph, version?: JobVersion): void {
    this.localGraphCache.set(generationKey(streamId, version?.generationId), new WeakRef(graph));
  }

  /**
   * No-op for Redis - content parts are reconstructed from chunks.
   * Metadata (agentId, groupId) is embedded directly on content parts by the agent runtime.
   */
  setContentParts(): void {
    // Content parts are reconstructed from chunks during getContentParts
    // No separate storage needed
  }

  /**
   * Store collectedUsage reference in local cache.
   * This is used for abort handling to spend tokens for all models.
   * Note: Only available on the generating instance; cross-replica abort uses fallback.
   */
  setCollectedUsage(streamId: string, collectedUsage: UsageMetadata[], version?: JobVersion): void {
    this.localCollectedUsageCache.set(
      generationKey(streamId, version?.generationId),
      collectedUsage,
    );
  }

  /**
   * Get collected usage for a job.
   * Only available if this is the generating instance.
   */
  getCollectedUsage(streamId: string, version?: JobVersion): UsageMetadata[] {
    return this.localCollectedUsageCache.get(generationKey(streamId, version?.generationId)) ?? [];
  }

  /**
   * Get aggregated content - tries local cache first, falls back to Redis reconstruction.
   *
   * Optimization: If this instance has the live graph (same-instance reconnect),
   * we return the content directly without Redis round-trip.
   * For cross-instance reconnects, we reconstruct from Redis Streams.
   *
   * @param streamId - The stream identifier
   * @returns Content parts array or null if not found
   */
  async getContentParts(
    streamId: string,
    version?: JobVersion,
  ): Promise<{
    content: Agents.MessageContentComplex[];
    contentPartIndexes?: number[];
  } | null> {
    // 1. Try local graph cache first (fast path for same-instance reconnect)
    const member = generationKey(streamId, version?.generationId);
    const graphRef = this.localGraphCache.get(member);
    if (graphRef) {
      const graph = graphRef.deref();
      if (graph) {
        const localParts = graph.getContentParts();
        if (localParts && localParts.length > 0) {
          return {
            content: localParts,
          };
        }
      } else {
        // WeakRef was collected, remove from cache
        this.localGraphCache.delete(member);
      }
    }

    // 2. Fall back to Redis chunk reconstruction (cross-instance reconnect)
    const chunks = await this.readChunks(streamId, version);
    if (chunks.length === 0) {
      return null;
    }

    return serializeStreamContent(aggregateStreamChunks(chunks).content);
  }

  /**
   * Get run steps - tries local cache first, falls back to Redis.
   *
   * Optimization: If this instance has the live graph, we get run steps
   * directly without Redis round-trip.
   *
   * @param streamId - The stream identifier
   * @returns Run steps array
   */
  async getRunSteps(streamId: string, version?: JobVersion): Promise<Agents.RunStep[]> {
    // 1. Try local graph cache first (fast path for same-instance reconnect)
    const member = generationKey(streamId, version?.generationId);
    const graphRef = this.localGraphCache.get(member);
    if (graphRef) {
      const graph = graphRef.deref();
      if (graph) {
        const localSteps = graph.getRunSteps();
        if (localSteps && localSteps.length > 0) {
          return localSteps;
        }
      }
      // Note: Don't delete from cache here - graph may still be valid
      // but just not have run steps yet
    }

    // 2. Fall back to Redis (cross-instance reconnect)
    const key = KEYS.runSteps(streamId);
    const data = await this.redis.get(key);
    if (!data) {
      return [];
    }
    try {
      return JSON.parse(data);
    } catch {
      return [];
    }
  }

  /**
   * Clear content state for a job.
   * Removes both local cache and Redis data.
   */
  clearContentState(streamId: string, version?: JobVersion): void {
    this.clearLocalContent(generationKey(streamId, version?.generationId));
    this.redis
      .eval(
        `${CHECK_VERSION}
        return redis.call("DEL", KEYS[2], KEYS[3])`,
        3,
        KEYS.job(streamId),
        KEYS.chunks(streamId),
        KEYS.runSteps(streamId),
        ...versionArgs(version),
      )
      .catch((err) => {
        logger.error(`[RedisJobStore] Failed to clear content state for ${streamId}:`, err);
      });
  }

  private clearLocalContent(member: string): void {
    this.localGraphCache.delete(member);
    this.localCollectedUsageCache.delete(member);
  }

  /** Persist a chunk only while the originating generation is still accepting output. */
  async appendChunk(
    streamId: string,
    event: unknown,
    version?: JobVersion,
  ): Promise<string | void> {
    const cursor = await this.redis.eval(
      `${CHECK_VERSION}
        local cursor = redis.call("XADD", KEYS[2], "*", "event", ARGV[3])
        redis.call("EXPIRE", KEYS[2], ARGV[4])
        return cursor`,
      2,
      KEYS.job(streamId),
      KEYS.chunks(streamId),
      ...versionArgs(version),
      JSON.stringify(event),
      this.ttl.running,
    );
    if (typeof cursor === 'string') return cursor;
  }

  /**
   * Get all chunks from Redis Stream.
   */
  async readChunks(
    streamId: string,
    version?: JobVersion,
    after?: string,
  ): Promise<PersistedChunk[]> {
    const entries = (await this.redis.eval(
      `${CHECK_VERSION}
        return redis.call("XRANGE", KEYS[2], ARGV[3], "+")`,
      2,
      KEYS.job(streamId),
      KEYS.chunks(streamId),
      ...versionArgs(version),
      after ?? '-',
    )) as [string, string[]][] | 0;
    if (entries === 0) return [];

    const chunks: PersistedChunk[] = [];
    for (const [cursor, fields] of entries) {
      if (cursor === after) continue;
      const field = fields.indexOf('event');
      if (field < 0) continue;
      const payload = fields[field + 1];
      if (payload == null) continue;
      try {
        const event = JSON.parse(payload) as PersistedChunk['event'] | null;
        if (event && typeof event === 'object' && 'event' in event) chunks.push({ cursor, event });
      } catch {
        /* ignore malformed entries */
      }
    }
    return chunks;
  }

  /**
   * Save run steps for resume state.
   */
  async saveRunSteps(
    streamId: string,
    runSteps: Agents.RunStep[],
    version?: JobVersion,
  ): Promise<void> {
    await this.redis.eval(
      `${CHECK_VERSION}
        return redis.call("SET", KEYS[2], ARGV[3], "EX", ARGV[4])`,
      2,
      KEYS.job(streamId),
      KEYS.runSteps(streamId),
      ...versionArgs(version),
      JSON.stringify(runSteps),
      this.ttl.running,
    );
  }

  // ===== Consumer Group Methods =====
  // These enable tracking which chunks each client has seen.
  // Based on https://upstash.com/blog/resumable-llm-streams

  /**
   * Create a consumer group for a stream.
   * Used to track which chunks a client has already received.
   *
   * @param streamId - The stream identifier
   * @param groupName - Unique name for the consumer group (e.g., session ID)
   * @param startFrom - Where to start reading ('0' = from beginning, '$' = only new)
   */
  async createConsumerGroup(
    streamId: string,
    groupName: string,
    startFrom: '0' | '$' = '0',
  ): Promise<void> {
    const key = KEYS.chunks(streamId);
    try {
      await this.redis.xgroup('CREATE', key, groupName, startFrom, 'MKSTREAM');
      logger.debug(`[RedisJobStore] Created consumer group ${groupName} for ${streamId}`);
    } catch (err) {
      // BUSYGROUP error means group already exists - that's fine
      const error = err as Error;
      if (!error.message?.includes('BUSYGROUP')) {
        throw err;
      }
    }
  }

  /**
   * Read chunks from a consumer group (only unseen chunks).
   * This is the key to the resumable stream pattern.
   *
   * @param streamId - The stream identifier
   * @param groupName - Consumer group name
   * @param consumerName - Name of the consumer within the group
   * @param count - Maximum number of chunks to read (default: all available)
   * @returns Array of { id, event } where id is the Redis stream entry ID
   */
  async readChunksFromGroup(
    streamId: string,
    groupName: string,
    consumerName: string = 'consumer-1',
    count?: number,
  ): Promise<Array<{ id: string; event: unknown }>> {
    const key = KEYS.chunks(streamId);

    try {
      // XREADGROUP GROUP groupName consumerName [COUNT count] STREAMS key >
      // The '>' means only read new messages not yet delivered to this consumer
      let result;
      if (count) {
        result = await this.redis.xreadgroup(
          'GROUP',
          groupName,
          consumerName,
          'COUNT',
          count,
          'STREAMS',
          key,
          '>',
        );
      } else {
        result = await this.redis.xreadgroup('GROUP', groupName, consumerName, 'STREAMS', key, '>');
      }

      if (!result || result.length === 0) {
        return [];
      }

      // Result format: [[streamKey, [[id, [field, value, ...]], ...]]]
      const [, messages] = result[0] as [string, Array<[string, string[]]>];
      const chunks: Array<{ id: string; event: unknown }> = [];

      for (const [id, fields] of messages) {
        const eventIdx = fields.indexOf('event');
        if (eventIdx >= 0 && eventIdx + 1 < fields.length) {
          try {
            chunks.push({
              id,
              event: JSON.parse(fields[eventIdx + 1]),
            });
          } catch {
            // Skip malformed entries
          }
        }
      }

      return chunks;
    } catch (err) {
      const error = err as Error;
      // NOGROUP error means the group doesn't exist yet
      if (error.message?.includes('NOGROUP')) {
        return [];
      }
      throw err;
    }
  }

  /**
   * Acknowledge that chunks have been processed.
   * This tells Redis we've successfully delivered these chunks to the client.
   *
   * @param streamId - The stream identifier
   * @param groupName - Consumer group name
   * @param messageIds - Array of Redis stream entry IDs to acknowledge
   */
  async acknowledgeChunks(
    streamId: string,
    groupName: string,
    messageIds: string[],
  ): Promise<void> {
    if (messageIds.length === 0) {
      return;
    }

    const key = KEYS.chunks(streamId);
    await this.redis.xack(key, groupName, ...messageIds);
  }

  /**
   * Delete a consumer group.
   * Called when a client disconnects and won't reconnect.
   *
   * @param streamId - The stream identifier
   * @param groupName - Consumer group name to delete
   */
  async deleteConsumerGroup(streamId: string, groupName: string): Promise<void> {
    const key = KEYS.chunks(streamId);
    try {
      await this.redis.xgroup('DESTROY', key, groupName);
      logger.debug(`[RedisJobStore] Deleted consumer group ${groupName} for ${streamId}`);
    } catch {
      // Ignore errors - group may not exist
    }
  }

  /**
   * Get pending chunks for a consumer (chunks delivered but not acknowledged).
   * Useful for recovering from crashes.
   *
   * @param streamId - The stream identifier
   * @param groupName - Consumer group name
   * @param consumerName - Consumer name
   */
  async getPendingChunks(
    streamId: string,
    groupName: string,
    consumerName: string = 'consumer-1',
  ): Promise<Array<{ id: string; event: unknown }>> {
    const key = KEYS.chunks(streamId);

    try {
      // Read pending messages (delivered but not acked) by using '0' instead of '>'
      const result = await this.redis.xreadgroup(
        'GROUP',
        groupName,
        consumerName,
        'STREAMS',
        key,
        '0',
      );

      if (!result || result.length === 0) {
        return [];
      }

      const [, messages] = result[0] as [string, Array<[string, string[]]>];
      const chunks: Array<{ id: string; event: unknown }> = [];

      for (const [id, fields] of messages) {
        const eventIdx = fields.indexOf('event');
        if (eventIdx >= 0 && eventIdx + 1 < fields.length) {
          try {
            chunks.push({
              id,
              event: JSON.parse(fields[eventIdx + 1]),
            });
          } catch {
            // Skip malformed entries
          }
        }
      }

      return chunks;
    } catch {
      return [];
    }
  }

  /**
   * Serialize job data for Redis hash storage.
   * Converts complex types to strings.
   */
  private serializeJob(job: Partial<SerializableJobData>): Record<string, string> {
    const result: Record<string, string> = {};

    for (const [key, value] of Object.entries(job)) {
      if (value === undefined) {
        continue;
      }

      if (typeof value === 'object') {
        result[key] = JSON.stringify(value);
      } else if (typeof value === 'boolean') {
        result[key] = value ? '1' : '0';
      } else {
        result[key] = String(value);
      }
    }

    return result;
  }

  /**
   * Deserialize job data from Redis hash.
   */
  private deserializeJob(data: Record<string, string>): SerializableJobData {
    const governedCalls = data.governedProcess
      ? Object.fromEntries(
          Object.entries(data)
            .filter(([field]) => field.startsWith('mcp:'))
            .map(([field, value]) => {
              try {
                return [field.slice(4), JSON.parse(value) as MCPCallRecord] as const;
              } catch {
                throw new Error('Could not read the governed MCP operation');
              }
            }),
        )
      : undefined;
    return {
      governedCalls,
      governedProcess: data.governedProcess,
      governedMCP: data.governedMCP === '1' ? true : undefined,
      streamId: data.streamId,
      userId: data.userId,
      tenantId: data.tenantId || undefined,
      status: data.status as JobStatus,
      createdAt: parseInt(data.createdAt, 10),
      generationId: data.generationId || undefined,
      stopping: data.stopping === '1',
      completedAt: data.completedAt ? parseInt(data.completedAt, 10) : undefined,
      conversationId: data.conversationId || undefined,
      error: data.error || undefined,
      userMessage: data.userMessage ? JSON.parse(data.userMessage) : undefined,
      responseMessageId: data.responseMessageId || undefined,
      createdEventEmitted: data.createdEventEmitted === '1',
      sender: data.sender || undefined,
      syncSent: data.syncSent === '1',
      finalEvent: data.finalEvent || undefined,
      endpoint: data.endpoint || undefined,
      iconURL: data.iconURL || undefined,
      model: data.model || undefined,
      promptTokens: data.promptTokens ? parseInt(data.promptTokens, 10) : undefined,
      titleEvent: data.titleEvent || undefined,
      replayEvents: data.replayEvents || undefined,
      contextUsage: data.contextUsage || undefined,
      tokenUsage: data.tokenUsage || undefined,
    };
  }
}
