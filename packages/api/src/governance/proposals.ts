import { randomUUID } from 'node:crypto';
import type { MCPCallStatus } from 'librechat-data-provider';
import type { MCPCallRecord } from './operation';
import { isMCPCallIdentifier, mcpArgumentsDigest } from './operation';
import { hasUninspectableNumber } from './protection';

interface ToolDelta {
  index: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface CompletionChunk {
  choices?: Array<{
    index: number;
    delta: { tool_calls?: ToolDelta[]; content?: string; role?: string };
    finish_reason?: string | null;
  }>;
}

interface Proposal {
  index: number;
  modelId: string;
  conflictingId?: boolean;
  name: string;
  arguments: string;
}

function parseCompletion<T>(data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    throw new Error('The governed model returned an invalid completion');
  }
}

export function createMCPProposals(
  write: (record: MCPCallRecord) => Promise<void>,
  isSupportedTool: (name: string) => boolean,
) {
  // Model IDs are used only to reject repetitions and unsupported identifiers.
  const seen = new Set<string>();
  let order = 0;
  const propose = async (proposal: Proposal): Promise<ToolDelta> => {
    const operationId = randomUUID();
    const duplicate = seen.has(proposal.modelId);
    seen.add(proposal.modelId);
    let args = '{}';
    let validArgs = false;
    let unsafeNumbers = false;
    try {
      const parsed: unknown = JSON.parse(proposal.arguments);
      validArgs = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed);
      unsafeNumbers = validArgs && hasUninspectableNumber(parsed);
      if (validArgs && !unsafeNumbers) args = JSON.stringify(parsed);
    } catch {
      validArgs = false;
    }
    let status: MCPCallStatus = 'PENDING';
    if (proposal.conflictingId) {
      status = 'NOT_EXECUTED';
    } else if (!isMCPCallIdentifier(proposal.modelId)) {
      status = 'UNSUPPORTED';
    } else if (duplicate || !validArgs || !isSupportedTool(proposal.name)) {
      status = 'NOT_EXECUTED';
    } else if (unsafeNumbers) {
      status = 'UNAVAILABLE';
    }
    await write({
      operationId,
      toolName: proposal.name,
      arguments: '{}',
      status,
      order: order++,
      proposedArgumentsDigest: mcpArgumentsDigest(args),
    });
    return {
      index: proposal.index,
      id: operationId,
      type: 'function',
      function: { name: proposal.name, arguments: args },
    };
  };

  return async (response: Response): Promise<Response> => {
    if (!response.ok || !response.body) return response;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    const responseInit = { status: response.status, statusText: response.statusText, headers };
    if (headers.get('content-type')?.includes('application/json')) {
      const completion = parseCompletion<{
        choices?: { message?: { tool_calls?: Omit<ToolDelta, 'index'>[] } }[];
      }>(await response.clone().text());
      let changed = false;
      for (const { message } of completion.choices ?? []) {
        if (!message?.tool_calls?.length) continue;
        changed = true;
        const normalized: Omit<ToolDelta, 'index'>[] = [];
        for (const [index, call] of message.tool_calls.entries()) {
          const { index: toolIndex, ...delta } = await propose({
            index,
            modelId: call.id ?? '',
            name: call.function?.name ?? '',
            arguments: call.function?.arguments ?? '',
          });
          normalized[toolIndex] = delta;
        }
        message.tool_calls = normalized;
      }
      return changed ? Response.json(completion, responseInit) : response;
    }
    if (!headers.get('content-type')?.includes('text/event-stream')) return response;
    const drafts = new Map<number, Map<number, Proposal>>();
    let pending = '';
    const emit = (chunk: object, controller: TransformStreamDefaultController<string>) =>
      controller.enqueue('data: ' + JSON.stringify(chunk) + '\n\n');

    const transformEvent = async (
      event: string,
      controller: TransformStreamDefaultController<string>,
    ) => {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') {
        controller.enqueue(event + '\n\n');
        return;
      }
      const chunk = parseCompletion<CompletionChunk>(data);
      let transformed = false;
      for (const choice of chunk.choices ?? []) {
        const { delta } = choice;
        if (!delta) continue;
        let proposals = drafts.get(choice.index);
        if (delta.tool_calls?.length) {
          if (!proposals) {
            proposals = new Map();
            drafts.set(choice.index, proposals);
          }
          for (const call of delta.tool_calls) {
            const proposal = proposals.get(call.index) ?? {
              index: call.index,
              modelId: '',
              name: '',
              arguments: '',
            };
            if (call.id && !proposal.modelId) {
              proposal.modelId = call.id;
            } else if (call.id && call.id !== proposal.modelId) {
              proposal.conflictingId = true;
            }
            proposal.name += call.function?.name ?? '';
            proposal.arguments += call.function?.arguments ?? '';
            proposals.set(call.index, proposal);
          }
          delete delta.tool_calls;
          transformed = true;
        }
        if (!choice.finish_reason || !proposals?.size) continue;
        drafts.delete(choice.index);
        transformed = true;
        // Deliver each normalized proposal as its own usual tool-call chunk. The
        // SDK can otherwise merge provisional chunks into the same graph part.
        for (const proposal of [...proposals.values()].sort((a, b) => a.index - b.index)) {
          const call = await propose(proposal);
          emit(
            {
              ...chunk,
              usage: undefined,
              choices: [
                {
                  ...choice,
                  delta: { role: 'assistant', tool_calls: [call] },
                  finish_reason: null,
                },
              ],
            },
            controller,
          );
        }
      }
      if (!transformed) {
        controller.enqueue(event + '\n\n');
        return;
      }
      // Buffered fragments with no other delta do not form an assistant message.
      chunk.choices = chunk.choices?.filter(
        (choice) => choice.finish_reason || Object.keys(choice.delta ?? {}).length,
      );
      emit(chunk, controller);
    };
    const body = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(
        new TransformStream<string, string>({
          async transform(chunk, controller) {
            pending += chunk;
            for (
              let boundary = /\r?\n\r?\n/.exec(pending);
              boundary;
              boundary = /\r?\n\r?\n/.exec(pending)
            ) {
              await transformEvent(pending.slice(0, boundary.index), controller);
              pending = pending.slice(boundary.index + boundary[0].length);
            }
          },
          async flush(controller) {
            if (pending.trim()) await transformEvent(pending, controller);
          },
        }),
      )
      .pipeThrough(new TextEncoderStream());
    return new Response(body, responseInit);
  };
}
