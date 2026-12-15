import { GraphEvents, createContentAggregator } from '@librechat/agents';
import type { ContentAggregator, ContentAggregatorResult } from '@librechat/agents';
import type { Agents } from 'librechat-data-provider';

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
