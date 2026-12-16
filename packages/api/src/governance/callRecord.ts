import type { Agents } from 'librechat-data-provider';

export const unknownMCPOutcomeMessage =
  'The MCP call was sent, but its outcome could not be confirmed. Retrying may repeat the operation.';

export type GovernedMCPCallRecord =
  | { state: 'proposed' | 'preparing' | 'waiting' | 'dispatched' }
  | { state: 'settled'; output: string; governedMCPOutcome: boolean };

export interface GovernedMCPRunRecords {
  calls: Map<string, GovernedMCPCallRecord>;
  /** The Stop event and the graph's later database save use the same outcomes. */
  atStop?: ReadonlyMap<string, GovernedMCPCallRecord>;
}

/** Copy recorded outcomes into saved content without mutating the graph's live parts. */
export function applyGovernedMCPCallRecords(
  content: Agents.MessageContentComplex[],
  records: ReadonlyMap<string, GovernedMCPCallRecord> | undefined,
  stopped: boolean,
): Agents.MessageContentComplex[] {
  if (!records?.size) return content;
  return content.map((part) => {
    const call = part?.type === 'tool_call' ? part.tool_call : undefined;
    if (!call?.id) return part;
    const record = records.get(call.id);
    if (!record) return part;
    if (record.state === 'settled') {
      if (call.governedMCPOutcome === record.governedMCPOutcome && call.output != null) {
        return part;
      }
      return {
        ...part,
        tool_call: {
          ...call,
          output: record.output,
          governedMCPOutcome: record.governedMCPOutcome,
          progress: 1,
        },
      };
    }
    if (!stopped) return part;
    const beforeDispatchStatus = record.state === 'waiting' ? 'CANCELLED' : 'NOT_EXECUTED';
    const outcome =
      record.state === 'dispatched'
        ? { status: 'OUTCOME_UNKNOWN', message: unknownMCPOutcomeMessage }
        : { status: beforeDispatchStatus };
    return {
      ...part,
      tool_call: {
        ...call,
        output: JSON.stringify(outcome),
        governedMCPOutcome: true,
        progress: 1,
      },
    };
  });
}
