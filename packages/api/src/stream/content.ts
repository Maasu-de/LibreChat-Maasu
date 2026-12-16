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

/** Keep governed outcome metadata alongside the tool output in history and Redis replay. */
export function createStreamContentAggregator(): ContentAggregatorResult {
  const aggregator = createContentAggregator();
  const aggregateContent: ContentAggregator = (event) => {
    aggregator.aggregateContent(event);
    if (event.event !== GraphEvents.ON_RUN_STEP_COMPLETED) return;
    const call = (event.data as { result?: Agents.ToolEndEvent }).result?.tool_call;
    if (!call?.id || call.governedMCPOutcome == null) return;
    for (let index = aggregator.contentParts.length - 1; index >= 0; index--) {
      const part = aggregator.contentParts[index];
      if (part?.type !== 'tool_call' || part.tool_call?.id !== call.id) continue;
      part.tool_call.governedMCPOutcome = call.governedMCPOutcome;
      return;
    }
  };
  return { ...aggregator, aggregateContent };
}
