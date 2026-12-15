import { Keyv } from 'keyv';
import { logger } from '@librechat/data-schemas';
import type { StoredDataNoRaw } from 'keyv';
import type { FlowState, FlowMetadata, FlowManagerOptions } from './types';
import type { MCPOAuthFlowMetadata } from '~/mcp/oauth/types';
import { registerShutdownTask } from '../app/shutdown';
import { FlowStateStorage } from './storage';
import {
  GovernanceMCPOAuthStaleError,
  getGovernanceMCPOAuthAttemptId,
  readGovernanceMCPOAuthAttemptStatus,
} from '~/governance/oauth';
import { math } from '~/utils/math';

/**
 * Lifetime of a PENDING OAuth flow: how long the auth button stays valid and an
 * in-flight flow can be reused before it is replaced. Mirrors
 * `mcpConfig.OAUTH_HANDLING_TIMEOUT` (`MCP_OAUTH_HANDLING_TIMEOUT`) so the reuse
 * window matches the wait the server grants the user. Default: 10 minutes.
 */
export const PENDING_STALE_MS: number = math(
  process.env.MCP_OAUTH_HANDLING_TIMEOUT ?? 10 * 60 * 1000,
);

export function isWithinOAuthHandlingWindow(createdAt: number): boolean {
  const age = Date.now() - createdAt;
  return age >= 0 && age < PENDING_STALE_MS;
}

const SECONDS_THRESHOLD = 1e10;

type OAuthAttemptOutcome<T> =
  | { status: 'COMPLETED'; completedAt: number; result: T }
  | { status: 'FAILED'; failedAt: number; error: string };

/**
 * Normalizes an expiration timestamp to milliseconds.
 * Timestamps below 10 billion are assumed to be in seconds (valid until ~2286).
 */
export function normalizeExpiresAt(timestamp: number): number {
  return timestamp < SECONDS_THRESHOLD ? timestamp * 1000 : timestamp;
}

export class FlowStateManager<T = unknown> {
  private keyv: Keyv;
  private storage: FlowStateStorage<T>;
  private ttl: number;
  private intervals: Set<NodeJS.Timeout>;
  private readonly pendingOAuthPublications = new Map<string, Promise<void>>();

  constructor(store: Keyv, options?: FlowManagerOptions) {
    if (!options) {
      options = { ttl: 60000 * 3 };
    }
    const { ci = false, ttl } = options;

    if (!ci && !(store instanceof Keyv)) {
      throw new Error('Invalid store provided to FlowStateManager');
    }

    this.ttl = ttl;
    this.keyv = store;
    this.storage = new FlowStateStorage<T>(store, ttl);
    this.intervals = new Set();

    if (!ci) {
      this.setupCleanupHandlers();
    }
  }

  private setupCleanupHandlers() {
    // Register cleanup with the centralized graceful-shutdown coordinator
    // (see ../app/shutdown.ts) rather than attaching direct signal
    // handlers — multiple competing handlers race the HTTP drain.
    registerShutdownTask('flow manager cleanup', () => {
      logger.info('Cleaning up FlowStateManager intervals...');
      this.intervals.forEach((interval) => clearInterval(interval));
      this.intervals.clear();
    });
  }

  /**
   * Flow keys are intentionally NOT tenant-scoped. OAuth callbacks arrive
   * without tenant ALS context (the provider redirect doesn't carry
   * X-Tenant-Id). MCP flow IDs carry their tenant scope; governed MCP
   * metadata and results are encrypted before entering the shared cache.
   */
  private getFlowKey(flowId: string, type: string): string {
    return `${type}:${flowId}`;
  }

  private async readFlow(key: string): Promise<FlowState<T> | undefined> {
    const flow = await this.storage.get(key);
    if (flow?.status !== 'PENDING' || !key.startsWith('mcp_oauth:bound:')) return flow;
    const attemptId = getGovernanceMCPOAuthAttemptId(flow.metadata.state);
    if (attemptId) {
      const terminal = await this.keyv.get<OAuthAttemptOutcome<T>>(`${key}:outcome:${attemptId}`);
      if (terminal) return { ...flow, ...terminal };
    }
    const { governedAttempt, userId, tenantId } = flow.metadata as MCPOAuthFlowMetadata;
    const status =
      governedAttempt && attemptId
        ? await readGovernanceMCPOAuthAttemptStatus(
            userId,
            governedAttempt.connectionId,
            tenantId,
            governedAttempt.generation,
            attemptId,
          )
        : 'PENDING';
    if (status === 'PENDING' && isWithinOAuthHandlingWindow(flow.createdAt)) return flow;
    if (status === 'COMPLETED') {
      return { ...flow, status, result: null as T, completedAt: Date.now() };
    }
    return {
      ...flow,
      status: 'FAILED',
      error: status === 'PENDING' ? 'OAuth authorization expired' : 'OAuth authorization failed',
      failedAt: Date.now(),
    };
  }

  /** Serialize the generation check and cache write for one flow in the pilot process. */
  async publishPendingOAuthAttempt(
    flowId: string,
    metadata: MCPOAuthFlowMetadata & { governedAttempt: { attemptGeneration: number } },
  ): Promise<void> {
    const { governedAttempt, userId, tenantId } = metadata;
    const attemptId = getGovernanceMCPOAuthAttemptId(metadata.state);
    if (!attemptId) throw new Error('MCP OAuth attempt is missing state');
    const key = this.getFlowKey(flowId, 'mcp_oauth');
    const write = (this.pendingOAuthPublications.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        const cached = (await this.storage.get(key))?.metadata as MCPOAuthFlowMetadata | undefined;
        const cachedGeneration = cached?.governedAttempt?.attemptGeneration;
        if (
          cachedGeneration !== undefined &&
          cachedGeneration >= governedAttempt.attemptGeneration
        ) {
          throw new GovernanceMCPOAuthStaleError();
        }
        // The durable attempt also fences delayed writes after cache expiry or revocation.
        const status = await readGovernanceMCPOAuthAttemptStatus(
          userId,
          governedAttempt.connectionId,
          tenantId,
          governedAttempt.generation,
          attemptId,
        );
        if (status !== 'PENDING') throw new GovernanceMCPOAuthStaleError();
        await this.initFlow(flowId, 'mcp_oauth', metadata);
        const published = await this.readFlow(key);
        if (published?.status !== 'PENDING' || published.metadata.state !== metadata.state) {
          throw new GovernanceMCPOAuthStaleError();
        }
      });
    this.pendingOAuthPublications.set(key, write);
    try {
      await write;
    } finally {
      if (this.pendingOAuthPublications.get(key) === write) {
        this.pendingOAuthPublications.delete(key);
      }
    }
  }

  /** Publish a committed outcome under its own attempt key, independent of a retry's cache writes. */
  async publishOAuthAttempt(
    flowId: string,
    attemptId: string,
    outcome: OAuthAttemptOutcome<null>,
  ): Promise<void> {
    await this.keyv.set(`mcp_oauth:${flowId}:outcome:${attemptId}`, outcome, this.ttl);
  }

  waitForOAuthAttempt(flowId: string, state: string, signal?: AbortSignal): Promise<T> {
    return this.monitorFlow(this.getFlowKey(flowId, 'mcp_oauth'), 'mcp_oauth', signal, state);
  }

  private isTokenExpired(flowState: FlowState<T> | undefined): boolean {
    if (!flowState?.result || typeof flowState.result !== 'object') {
      return false;
    }

    if (!('expires_at' in flowState.result)) {
      return false;
    }

    const expiresAt = (flowState.result as { expires_at: unknown }).expires_at;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
      return false;
    }

    return normalizeExpiresAt(expiresAt) < Date.now();
  }

  /**
   * Stores initial PENDING flow state without starting the monitor loop.
   * Use this when you need to guarantee the state is persisted before
   * performing an action (e.g., an OAuth redirect), then call createFlow()
   * separately to start monitoring for completion.
   */
  async initFlow(flowId: string, type: string, metadata: FlowMetadata = {}): Promise<void> {
    const flowKey = this.getFlowKey(flowId, type);
    const initialState: FlowState<T> = {
      type,
      status: 'PENDING',
      metadata,
      createdAt: Date.now(),
    };
    const logKey = type === 'mcp_oauth_state' ? type : flowKey;
    logger.debug(`[${logKey}] Storing initial flow state`);
    await this.storage.set(flowKey, initialState);
  }

  /**
   * Creates a new flow and waits for its completion
   */
  async createFlow(
    flowId: string,
    type: string,
    metadata: FlowMetadata = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const flowKey = this.getFlowKey(flowId, type);

    let existingState = await this.storage.get(flowKey);
    if (existingState) {
      logger.debug(`[${flowKey}] Flow already exists`);
      return this.monitorFlow(flowKey, type, signal);
    }

    await new Promise((resolve) => setTimeout(resolve, 250));

    existingState = await this.storage.get(flowKey);
    if (existingState) {
      logger.debug(`[${flowKey}] Flow exists on 2nd check`);
      return this.monitorFlow(flowKey, type, signal);
    }

    const initialState: FlowState<T> = {
      type,
      status: 'PENDING',
      metadata,
      createdAt: Date.now(),
    };

    logger.debug(`[${flowKey}] Creating initial flow state`);
    await this.storage.set(flowKey, initialState);
    return this.monitorFlow(flowKey, type, signal);
  }

  private monitorFlow(
    flowKey: string,
    type: string,
    signal?: AbortSignal,
    state?: unknown,
  ): Promise<T> {
    const boundOAuth = flowKey.startsWith('mcp_oauth:bound:');
    const deleteUnboundFlow = async () => {
      if (!boundOAuth) await this.keyv.delete(flowKey);
    };
    return new Promise<T>((resolve, reject) => {
      const checkInterval = 2000;
      let elapsedTime = 0;
      let isCleanedUp = false;
      let intervalId: NodeJS.Timeout | null = null;
      let missingStateRetried = false;
      let isRetrying = false;

      // Cleanup function to avoid duplicate cleanup
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        if (intervalId) {
          clearInterval(intervalId);
          this.intervals.delete(intervalId);
        }
        if (signal && abortHandler) {
          signal.removeEventListener('abort', abortHandler);
        }
      };

      // Immediate abort handler - responds instantly to abort signal
      const abortHandler = async () => {
        cleanup();
        logger.warn(`[${flowKey}] Flow aborted (immediate)`);
        const message = `${type} flow aborted`;
        try {
          await deleteUnboundFlow();
        } catch {
          // Ignore delete errors during abort
        }
        reject(new Error(message));
      };

      // Register abort handler immediately if signal provided
      if (signal) {
        if (signal.aborted) {
          // Already aborted, reject immediately
          cleanup();
          reject(new Error(`${type} flow aborted`));
          return;
        }
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      intervalId = setInterval(async () => {
        if (isCleanedUp || isRetrying) return;

        try {
          let flowState = await this.readFlow(flowKey);

          if (!flowState) {
            if (!missingStateRetried) {
              missingStateRetried = true;
              isRetrying = true;
              logger.warn(
                `[${flowKey}] Flow state not found, retrying once after 500ms (race recovery)`,
              );
              await new Promise((r) => setTimeout(r, 500));
              flowState = await this.readFlow(flowKey);
              isRetrying = false;
            }

            if (!flowState) {
              cleanup();
              logger.error(`[${flowKey}] Flow state not found after retry`);
              reject(new Error(`${type} Flow state not found`));
              return;
            }
          }

          if (boundOAuth && state !== undefined && flowState.metadata.state !== state) {
            cleanup();
            reject(new Error(`${type} flow replaced`));
            return;
          }

          if (signal?.aborted) {
            cleanup();
            logger.warn(`[${flowKey}] Flow aborted`);
            const message = `${type} flow aborted`;
            await deleteUnboundFlow();
            reject(new Error(message));
            return;
          }

          if (flowState.status !== 'PENDING') {
            cleanup();
            logger.debug(`[${flowKey}] Flow completed`);

            if (flowState.status === 'COMPLETED' && flowState.result !== undefined) {
              resolve(flowState.result);
            } else if (flowState.status === 'FAILED') {
              await deleteUnboundFlow();
              reject(new Error(flowState.error ?? `${type} flow failed`));
            }
            return;
          }

          elapsedTime += checkInterval;
          if (elapsedTime >= this.ttl) {
            cleanup();
            logger.error(
              `[${flowKey}] Flow timed out | Elapsed time: ${elapsedTime} | TTL: ${this.ttl}`,
            );
            await deleteUnboundFlow();
            reject(new Error(`${type} flow timed out`));
          }
          logger.debug(`[${flowKey}] Flow state elapsed time: ${elapsedTime}, checking again...`);
        } catch (error) {
          logger.error(`[${flowKey}] Error checking flow state:`, error);
          cleanup();
          reject(error);
        }
      }, checkInterval);

      this.intervals.add(intervalId);
    });
  }

  /**
   * Completes a flow successfully
   */
  async completeFlow(flowId: string, type: string, result: T): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.storage.get(flowKey);

    if (!flowState) {
      logger.warn(
        `[FlowStateManager] completeFlow: flow not found — key=${flowKey}. ` +
          'Possible causes: flow TTL expired before callback arrived, flow was never created, or ' +
          'the callback is routing to a different instance without shared Keyv storage.',
        { flowId, type },
      );
      return false;
    }

    /** Prevent duplicate completion */
    if (flowState.status === 'COMPLETED') {
      logger.debug(
        '[FlowStateManager] Flow already completed, skipping to prevent duplicate completion',
        {
          flowId,
          type,
        },
      );
      return true;
    }

    const updatedState: FlowState<T> = {
      ...flowState,
      status: 'COMPLETED',
      result,
      completedAt: Date.now(),
    };

    await this.storage.set(flowKey, updatedState);

    logger.debug('[FlowStateManager] Flow completed successfully', {
      flowId,
      type,
    });

    return true;
  }

  /**
   * Checks if a flow is stale based on its age and status
   * @param flowId - The flow identifier
   * @param type - The flow type
   * @param staleThresholdMs - Age in milliseconds after which a non-pending flow is considered stale (default: 2 minutes)
   * @returns Object with isStale boolean and age in milliseconds
   */
  async isFlowStale(
    flowId: string,
    type: string,
    staleThresholdMs: number = PENDING_STALE_MS,
  ): Promise<{ isStale: boolean; age: number; status?: string }> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.storage.get(flowKey);

    if (!flowState) {
      return { isStale: false, age: 0 };
    }

    if (flowState.status === 'PENDING') {
      return { isStale: false, age: 0, status: flowState.status };
    }

    const completedAt = flowState.completedAt || flowState.failedAt;
    const createdAt = flowState.createdAt;

    let flowAge = 0;
    if (completedAt) {
      flowAge = Date.now() - completedAt;
    } else if (createdAt) {
      flowAge = Date.now() - createdAt;
    }

    return {
      isStale: flowAge > staleThresholdMs,
      age: flowAge,
      status: flowState.status,
    };
  }

  /**
   * Marks a flow as failed
   */
  async failFlow(flowId: string, type: string, error: Error | string): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    const flowState = await this.storage.get(flowKey);

    if (!flowState) {
      return false;
    }

    if (flowState.status === 'COMPLETED') {
      logger.debug(
        '[FlowStateManager] Flow already completed, skipping failure to prevent overwrite',
        {
          flowId,
          type,
        },
      );
      return true;
    }

    const updatedState: FlowState<T> = {
      ...flowState,
      status: 'FAILED',
      error: error instanceof Error ? error.message : error,
      failedAt: Date.now(),
    };

    await this.storage.set(flowKey, updatedState);
    return true;
  }

  /**
   * Gets current flow state
   */
  async getFlowState(flowId: string, type: string): Promise<StoredDataNoRaw<FlowState<T>> | null> {
    const flowKey = this.getFlowKey(flowId, type);
    return this.readFlow(flowKey);
  }

  /**
   * Creates a new flow and waits for its completion, only executing the handler if no existing flow is found
   * @param flowId - The ID of the flow
   * @param type - The type of flow
   * @param handler - Async function to execute if no existing flow is found
   * @param signal - Optional AbortSignal to cancel the flow
   */
  async createFlowWithHandler(
    flowId: string,
    type: string,
    handler: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const flowKey = this.getFlowKey(flowId, type);
    let existingState = await this.storage.get(flowKey);
    if (existingState && !this.isTokenExpired(existingState)) {
      logger.debug(`[${flowKey}] Flow already exists with valid token`);
      return this.monitorFlow(flowKey, type, signal);
    }

    await new Promise((resolve) => setTimeout(resolve, 250));

    existingState = await this.storage.get(flowKey);
    if (existingState && !this.isTokenExpired(existingState)) {
      logger.debug(`[${flowKey}] Flow exists on 2nd check with valid token`);
      return this.monitorFlow(flowKey, type, signal);
    }

    const initialState: FlowState<T> = {
      type,
      status: 'PENDING',
      metadata: {},
      createdAt: Date.now(),
    };
    logger.debug(`[${flowKey}] Creating initial flow state`);
    await this.storage.set(flowKey, initialState);

    try {
      const result = await handler();
      await this.completeFlow(flowId, type, result);
      const completedState = await this.storage.get(flowKey);
      if (completedState?.status === 'COMPLETED' && completedState.result !== undefined) {
        return completedState.result;
      }
      return result;
    } catch (error) {
      await this.failFlow(flowId, type, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  /**
   * Deletes a flow state
   */
  async deleteFlow(flowId: string, type: string): Promise<boolean> {
    const flowKey = this.getFlowKey(flowId, type);
    const logKey = type === 'mcp_oauth_state' ? type : flowKey;
    try {
      await this.keyv.delete(flowKey);
      logger.debug(`[${logKey}] Flow deleted`);
      return true;
    } catch (error) {
      logger.error(
        `[${logKey}] Error deleting flow:`,
        type === 'mcp_oauth_state' ? undefined : error,
      );
      return false;
    }
  }
}
