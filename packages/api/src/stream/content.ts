import { GraphEvents, createContentAggregator } from '@librechat/agents';
import type { ContentAggregator, ContentAggregatorResult } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';
import type { PersistedChunk } from './interfaces/IJobStore';

const contentEvents = new Set<string>([
  'on_run_step',
  'on_message_delta',
  'on_reasoning_delta',
  'on_run_step_delta',
  'on_run_step_completed',
  'on_agent_update',
]);

export function aggregateStreamChunks(chunks: PersistedChunk[]): {
  content: (Agents.MessageContentComplex | undefined)[];
  runSteps: Agents.RunStep[];
} {
  const { contentParts, aggregateContent } = createStreamContentAggregator();
  const runSteps = new Map<string, Agents.RunStep>();
  for (const { event } of chunks) {
    if (!('event' in event) || !event.data || !contentEvents.has(event.event)) continue;
    aggregateContent(event as Parameters<ContentAggregator>[0]);
    if (event.event === 'on_run_step' && typeof event.data === 'object' && event.data.id) {
      const step = event.data as Agents.RunStep;
      runSteps.set(step.id, step);
    }
  }
  return {
    content: contentParts,
    runSteps: [...runSteps.values()],
  };
}

/** Keep the wire array dense for existing clients and carry any skipped positions separately. */
export function serializeStreamContent(parts: (Agents.MessageContentComplex | undefined)[]): {
  content: Agents.MessageContentComplex[];
  contentPartIndexes?: number[];
} {
  const content: Agents.MessageContentComplex[] = [];
  const indexes: number[] = [];
  let isSparse = false;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part == null) continue;
    isSparse ||= index !== content.length;
    content.push(part);
    indexes.push(index);
  }
  return isSparse ? { content, contentPartIndexes: indexes } : { content };
}

/** Preserve the operation projection when the SDK builds an ordinary tool part. */
export function createStreamContentAggregator(): ContentAggregatorResult {
  const aggregator = createContentAggregator();
  const aggregateContent: ContentAggregator = (event) => {
    aggregator.aggregateContent(event);
    if (
      event.event !== GraphEvents.ON_RUN_STEP &&
      event.event !== GraphEvents.ON_RUN_STEP_COMPLETED
    )
      return;
    const data = event.data as { id?: string; result?: Agents.ToolEndEvent };
    const step = aggregator.stepMap.get(data.result?.id ?? data.id ?? '');
    if (step?.stepDetails.type !== 'tool_calls') return;
    const call =
      event.event === GraphEvents.ON_RUN_STEP_COMPLETED
        ? data.result?.tool_call
        : step.stepDetails.tool_calls[0];
    const part = aggregator.contentParts[step.index];
    if (
      !call ||
      !('governedMCP' in call) ||
      !call.governedMCP ||
      part?.type !== 'tool_call' ||
      part.tool_call?.id !== call.governedMCP.operationId
    )
      return;
    part.tool_call.governedMCP = call.governedMCP;
    part.tool_call.args = call.governedMCP.arguments;
  };
  return { ...aggregator, aggregateContent };
}
