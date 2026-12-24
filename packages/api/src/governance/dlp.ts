import { randomUUID } from 'crypto';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes, isEphemeralAgentId } from 'librechat-data-provider';
import type {
  TPayload,
  GovernanceTier,
  TEphemeralAgent,
  GovernanceDecision,
  GovernanceDlpReview,
  GovernanceModelRestriction,
} from 'librechat-data-provider';
import type {
  ComparisonSlot,
  DlpFileContext,
  GatewayReview,
  ReviewStore,
  StoredReview,
} from './review';
import type { GovernedMCPConnections, GovernedTool } from './tools';
import type { GovernanceAgentRequest } from './agents';
import type { FileContext } from '~/files/context';
import type { ServerRequest } from '~/types/http';
import type { CheckedMCPHistory, MCPHistoryResult, ResultDecision } from './results';
import {
  readReview,
  reviewTtl,
  getReviewStore,
  toClientReview,
  findSubmittedText,
  toModelRestriction,
  findingsInFiles,
  findingsInInstructions,
  findingsInReviewContext,
  toModelBlockReview,
  findingsInSubmittedText,
} from './review';
import { GOVERNANCE_ENDPOINT, isGovernancePilotEnabled, hasGovernanceFileReferences } from './mode';
import { createGovernanceAgentFetch, agentRequestHeaders } from './agents';
import { getGovernanceMasking } from './mask';
import { auditMCPResultWithholding, checkMCPHistory, protectMCPResultForModel } from './results';
import { loadGovernedMCPAccess } from './access';
import { pausedMCPDispatchMessage, unknownMCPOutcomeMessage } from './operation';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { isEnabled } from '~/utils/common';

const DLP_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';
/** Base path under which the gateway serves completions and models. */
const GATEWAY_BASE_PATH = /\/v1$/;
const LIBRECHAT_USER_HEADER = 'X-LibreChat-User-ID';
const LIBRECHAT_GROUPS_HEADER = 'X-LibreChat-Group-IDs';
const LIBRECHAT_CONVERSATION_HEADER = 'X-LibreChat-Conversation-ID';
const LIBRECHAT_MESSAGE_HEADER = 'X-LibreChat-Message-ID';

const DLP_FAILURE_MESSAGE =
  'The message could not be checked against the data loss prevention policy. Please try again later.';
const DLP_REVIEW_PENDING_MESSAGE = 'This message needs your review before it is sent to the model.';
const DLP_APPROVAL_INVALID_MESSAGE =
  'The approval for this message is no longer valid. Please send the message again.';
const DLP_UNSUPPORTED_MESSAGE =
  'This message could not be checked against your organization\'s data loss prevention policy because the "Use Responses API" option is enabled. Turn it off for this conversation to continue. No content was sent to the model.';
const COMPARISON_BLOCKED_MESSAGE =
  "This model was not called: your organization's AI governance policy blocks this message.";
const COMPARISON_FAILURE_MESSAGE = 'This model could not respond. Please try again later.';
const COMPARISON_INTERRUPTED_MESSAGE =
  '\n\nThis model stopped responding, so its answer is incomplete. Please try again later.';
const COMPARISON_REVIEW_MESSAGE =
  'This model was not called: the message needs your review first. Send it to this model alone to review it.';
const COMPARISON_OTHER_MODEL_MESSAGE =
  'This model was not called: the confirmation applies to the other model. Send the original message to this model alone to review it.';
const comparisonRestrictedMessage = ({ categories }: GovernanceModelRestriction): string =>
  `This model was not called: it can't receive prompts that contain ${categories
    .map((category) => category.toLowerCase().replace(/_/g, ' '))
    .join(', ')}.`;

export type {
  GovernanceDecision,
  GovernanceFinding,
  GovernanceMaskedContent,
} from 'librechat-data-provider';

export interface GovernanceChatMessage {
  role: string;
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  uninspectableToolMessage?: true;
}

/** The text-only Chat Completions fields understood by the Governance Backend. */
export interface GovernanceChatCompletionRequest {
  model: string;
  messages: GovernanceChatMessage[];
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  max_tokens?: number;
  tools?: {
    type: 'function';
    function: {
      name: string;
      description?: string;
      parameters: GovernedTool['definition']['inputSchema'];
    };
  }[];
  tool_choice?: 'auto' | 'none' | 'required';
  mcp_access?: {
    policy: GovernedTool['policy'];
    tools: Record<
      string,
      { connection_id: string; connection_fingerprint: string; tool_fingerprint: string }
    >;
    result_ids?: string[];
    result_model?: string;
    result_tier?: 'S1' | 'S2';
  };
  /** Return a review instead of calling the model when DLP finds anything. */
  require_user_approval?: boolean;
  /** Approval token of the stage 1 review being completed. */
  dlp_token?: string;
  /** Additional user-provided messages newly introduced to this agent run. */
  review_message_indices?: number[];
}

export type GovernanceFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type CurrentMCPAccess = Awaited<ReturnType<typeof loadGovernedMCPAccess>>;
type ComparedMCPHistory = { groupIds: string[]; histories: Map<string, CheckedMCPHistory> };
type CheckComparedMCPHistory = (
  model: string,
  signal?: AbortSignal,
) => Promise<ComparedMCPHistory | undefined>;

export interface GovernanceFetchParams {
  userId: string;
  /** The user's LibreChat group IDs, so the gateway can apply group-scoped policy overrides. */
  groupIds?: string[];
  mcpTools?: Map<string, GovernedTool>;
  refreshMCPTools?: (signal?: AbortSignal) => Promise<GovernedMCPConnections>;
  mcpRequest?: ServerRequest;
  checkComparedMCPHistory?: CheckComparedMCPHistory;
  fetch?: GovernanceFetch;
  /** The user's submitted text, which reviews and approvals are bound to. */
  text?: string;
  /** Review the user approved; its stored request is sent instead of the rebuilt one. */
  reviewId?: string;
  /** The attached-document blocks this turn added to messages. */
  fileContexts?: () => DlpFileContext[];
  /**
   * Receives a review the user has to decide on. The model call then ends without a completion.
   * A block caused by findings that do not allow the requested model also receives that restriction.
   */
  onReview?: (review: GovernanceDlpReview, restriction?: GovernanceModelRestriction) => void;
  showReviewedModel?: boolean;
  comparisonSlot?: ComparisonSlot;
  /** Called when the gateway starts a completion, which means the request passed DLP. */
  onSent?: () => void;
  /** Told after each send of the approved review whether a failure put it back for another try. */
  onApprovalKept?: (kept: boolean) => void;
  /** Receives the approved review when its send starts, so the sent message can show its masks. */
  onApproved?: (review: StoredReview) => void;
  reviews?: ReviewStore;
  /** Server-owned saved-agent context, which enables the agent parameter allowlist. */
  agentRequest?: (init?: RequestInit) => GovernanceAgentRequest | undefined;
  onAgentApproval?: (context: GovernanceAgentRequest) => void;
  reviewedInstructions?: Set<string>;
  conversationCreatedAt?: () => string | undefined;
}

/** Raised when the DLP integration cannot be set up. A rejected completion is a 400 instead. */
export class GovernanceDlpError extends Error {
  code: string;

  constructor(code: string, message: string = DLP_FAILURE_MESSAGE) {
    super(message);
    this.name = 'GovernanceDlpError';
    this.code = code;
  }
}

export function isGovernanceDlpEnabled(): boolean {
  return isEnabled(process.env.GOVERNANCE_DLP_ENABLED);
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function gatewayRoot(value: string): string {
  return trimTrailingSlash(value).replace(GATEWAY_BASE_PATH, '');
}

function getDlpConfiguration(): { gatewayUrl: string; serviceCredential: string } {
  const gatewayUrl = gatewayRoot(process.env.GOVERNANCE_API_BASE_URL ?? '');
  const serviceCredential = process.env.LIBRECHAT_SERVICE_CREDENTIAL ?? '';

  if (!gatewayUrl || !serviceCredential) {
    throw new GovernanceDlpError('dlp_not_configured');
  }

  return { gatewayUrl, serviceCredential };
}

function normalizeDecision(value: string | undefined): GovernanceDecision | undefined {
  const decision = value?.toUpperCase();
  if (decision === 'ALLOW' || decision === 'WARN' || decision === 'MASK' || decision === 'BLOCK') {
    return decision;
  }
  return undefined;
}

/** The message-form request body fields that decide whether a send takes the DLP approval flow. */
export type GovernanceSubmissionBody = Partial<
  Pick<
    TPayload,
    | 'text'
    | 'files'
    | 'tools'
    | 'agent_id'
    | 'assistant_id'
    | 'isContinued'
    | 'isRegenerate'
    | 'addedConvo'
    | 'editedContent'
    | 'ephemeralAgent'
  >
>;

/** True when the ephemeral agent has any tool selected that would bypass a plain-text send. */
export function hasSelectedTools(ephemeralAgent?: TEphemeralAgent | null): boolean {
  return (
    (Array.isArray(ephemeralAgent?.mcp) && ephemeralAgent.mcp.length > 0) ||
    ephemeralAgent?.web_search === true ||
    ephemeralAgent?.file_search === true ||
    ephemeralAgent?.execute_code === true
  );
}

/** True for a nonempty text submission, including enabled attachments and ephemeral-agent follow-ups. */
export function isPlainTextSubmission(body: GovernanceSubmissionBody): boolean {
  const hasFiles = hasGovernanceFileReferences(body?.files);
  return (
    typeof body?.text === 'string' &&
    body.text.trim().length > 0 &&
    body.editedContent == null &&
    body.isContinued !== true &&
    body.isRegenerate !== true &&
    body.addedConvo == null &&
    (body.agent_id == null ||
      (typeof body.agent_id === 'string' && isEphemeralAgentId(body.agent_id))) &&
    body.assistant_id == null &&
    (body.files == null || (Array.isArray(body.files) && body.files.length === 0) || hasFiles) &&
    (body.tools == null || (Array.isArray(body.tools) && body.tools.length === 0)) &&
    !hasSelectedTools(body.ephemeralAgent)
  );
}

/** True when an OpenAI-compatible completion base URL targets the configured gateway. */
export function isGovernanceGatewayUrl(completionBaseUrl: string): boolean {
  const configuredGatewayUrl = gatewayRoot(process.env.GOVERNANCE_API_BASE_URL ?? '');
  if (!configuredGatewayUrl || gatewayRoot(completionBaseUrl) !== configuredGatewayUrl) {
    // Endpoint initializers call this for every configured endpoint. A deployment without the
    // governance integration, or an unrelated endpoint, must be left untouched.
    return false;
  }

  // A matching gateway with DLP enabled must be fully configured. Do not turn a missing service
  // credential into an ordinary, ungoverned completion path.
  if (isGovernanceDlpEnabled()) {
    getDlpConfiguration();
  }

  return true;
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function getRequestPathname(input: RequestInfo | URL): string {
  return new URL(getRequestUrl(input), 'http://localhost').pathname;
}

/** The gateway's only completion endpoint, which scans, masks and blocks in the same call. */
function isDlpChatCompletionsUrl(input: RequestInfo | URL): boolean {
  return getRequestPathname(input).endsWith(DLP_CHAT_COMPLETIONS_PATH);
}

/**
 * The OpenAI Responses API (`/responses`) sends user content in a request shape the Governance
 * Backend does not accept, so it cannot be scanned. Such a request is rejected rather than sent on
 * without DLP enforcement.
 */
function isResponsesApiUrl(input: RequestInfo | URL): boolean {
  return getRequestPathname(input).endsWith('/responses');
}

async function getRequestBody(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<string | undefined> {
  if (typeof init?.body === 'string') {
    return init.body;
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.clone().text();
  }
  return undefined;
}

function isTextMessage(value: unknown): value is GovernanceChatMessage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const message = value as { role?: unknown; content?: unknown };
  return (
    typeof message.role === 'string' &&
    (!isGovernancePilotEnabled() || ['system', 'user', 'assistant'].includes(message.role)) &&
    typeof message.content === 'string' &&
    Object.keys(message).every((key) => key === 'role' || key === 'content')
  );
}

function toGovernedMCPMessage(
  value: unknown,
  tools: Map<string, GovernedTool>,
): GovernanceChatMessage | undefined {
  if (isTextMessage(value)) return value;
  if (!value || typeof value !== 'object') return;
  const message = value as {
    role?: string;
    content?: string | null;
    tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
    tool_call_id?: string;
  };
  if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
    return {
      role: 'tool',
      content: typeof message.content === 'string' ? message.content : '',
      tool_call_id: message.tool_call_id,
      ...(typeof message.content !== 'string' && { uninspectableToolMessage: true }),
    };
  }
  if (
    message.role !== 'assistant' ||
    !Array.isArray(message.tool_calls) ||
    message.tool_calls.length === 0 ||
    (message.content != null && typeof message.content !== 'string')
  )
    return;
  const calls = message.tool_calls.map((call) => {
    if (
      call?.type !== 'function' ||
      typeof call.id !== 'string' ||
      typeof call.function?.name !== 'string' ||
      !tools.has(call.function.name) ||
      typeof call.function.arguments !== 'string'
    )
      return;
    return {
      id: call.id,
      type: 'function' as const,
      function: {
        name: call.function.name,
        arguments: call.function.arguments,
      },
    };
  });
  if (calls.some((call) => !call)) return;
  return {
    role: 'assistant',
    content: message.content ?? '',
    tool_calls: calls.filter((call) => call != null),
  };
}

function matchesMCPResultAccess(
  { source }: MCPHistoryResult,
  reviewed: Extract<ResultDecision, { status: 'AUTHORIZED' }>,
  current: CurrentMCPAccess,
): boolean {
  const connection = current.connections[source.connectionId];
  return (
    reviewed.policy.id === current.policy?.id &&
    reviewed.policy.version === current.policy.version &&
    JSON.stringify(reviewed.groupIds) === JSON.stringify(current.groupIds) &&
    connection?.reviewed_fingerprint === source.connectionFingerprint &&
    connection.tools[source.toolId]?.reviewed_fingerprint === source.toolFingerprint
  );
}

async function prepareMCPModelInput(
  req: ServerRequest,
  request: GovernanceChatCompletionRequest,
  groupIds: string[],
  signal?: AbortSignal,
  checkComparedMCPHistory?: CheckComparedMCPHistory,
): Promise<string[]> {
  let access = request.mcp_access;
  let effectiveGroups = groupIds;
  const live = req.governanceGeneration;
  const records = new Map(
    await Promise.all(
      request.messages.flatMap(
        ({ tool_calls }) =>
          tool_calls?.map(
            async (call) =>
              [
                call.id,
                live &&
                  (await GenerationJobManager.getMCPCall(
                    live.streamId,
                    live.generationId,
                    call.id,
                  )),
              ] as const,
          ) ?? [],
      ),
    ),
  );

  const pending = request.messages.flatMap((message) => {
    const id = message.tool_call_id;
    if (!id) {
      for (const call of message.tool_calls ?? []) {
        const record = records.get(call.id);
        if (!record || call.function.name !== record.toolName) {
          throw new Error('The governed MCP call is unavailable');
        }
        call.function.arguments = record.arguments;
      }
      return [];
    }
    const record = records.get(id);
    if (!record) throw new Error('The governed MCP result is unavailable');
    if (record.status !== 'SUCCEEDED' || !record.resultSource) {
      message.content = JSON.stringify({
        status: record.status === 'SUCCEEDED' ? 'UNAVAILABLE' : record.status,
        ...(record.status === 'OUTCOME_UNKNOWN' && { message: unknownMCPOutcomeMessage }),
        ...(record.status === 'FAILED' && { message: 'The MCP call failed.' }),
        ...(record.status === 'NOT_EXECUTED' &&
          message.content ===
            JSON.stringify({
              status: 'NOT_EXECUTED',
              message: pausedMCPDispatchMessage,
            }) && { message: pausedMCPDispatchMessage }),
      });
      return [];
    }
    const source = message.uninspectableToolMessage
      ? { ...record.resultSource, format: 'unsupported' as const }
      : record.resultSource;
    delete message.uninspectableToolMessage;
    const result = { operationId: id, source, output: message.content };
    return [{ message, result, canPrompt: record.resultApprovalStatus == null }];
  });
  const checked = await Promise.all(
    pending.map(async ({ message, result, canPrompt }) => ({
      message,
      result,
      decision: await protectMCPResultForModel({
        req,
        result,
        model: request.model,
        signal,
        canPrompt,
      }),
    })),
  );
  let history: CheckedMCPHistory | undefined;
  let latestUser = request.messages.length - 1;
  if (req.governanceMCPHistory?.length) {
    while (latestUser >= 0 && request.messages[latestUser].role !== 'user') latestUser--;
    if (latestUser < 0) throw new Error('The governed chat has no user message');
    if (req.body.addedConvo) {
      if (!checkComparedMCPHistory || access || records.size) {
        throw new Error('The receiving comparison model is unavailable');
      }
      const compared = await checkComparedMCPHistory(request.model, signal);
      history = compared?.histories.get(request.model);
      if (!compared || !history) throw new Error('The receiving comparison policy is unavailable');
      effectiveGroups = compared.groupIds;
    } else {
      history = await checkMCPHistory(req, request.model, signal);
    }
  }

  // A sibling result can wait for user input after this result was authorized.
  // Load one current actor and policy snapshot for the batch and the model header.
  const needsSnapshot = !checkComparedMCPHistory && (pending.length > 0 || !!history?.length);
  const current =
    needsSnapshot && req.user
      ? await loadGovernedMCPAccess(req.user, signal).catch(() => undefined)
      : undefined;
  if (current) effectiveGroups = current.groupIds;
  const savedResults = (history ?? []).map((entry) => ({ ...entry }));
  const deliveries = checkComparedMCPHistory ? checked : [...checked, ...savedResults];
  const tiers = new Set(
    deliveries.flatMap(({ decision }) =>
      decision.status === 'AUTHORIZED' ? [decision.receiver.tier] : [],
    ),
  );
  while (true) {
    const now = Date.now();
    const audits = deliveries.flatMap((entry) => {
      const reviewed = entry.decision;
      if (reviewed.status !== 'AUTHORIZED') return [];
      let status: 'EXPIRED' | 'INVALID' | 'UNAVAILABLE' | 'CANCELLED';
      if (signal?.aborted) status = 'CANCELLED';
      else if (!current) status = 'UNAVAILABLE';
      else if (reviewed.expiresAt != null && reviewed.expiresAt <= now) status = 'EXPIRED';
      else if (
        !matchesMCPResultAccess(entry.result, reviewed, current) ||
        tiers.size > 1 ||
        (access &&
          (reviewed.policy.id !== access.policy.id ||
            reviewed.policy.version !== access.policy.version))
      )
        status = 'INVALID';
      else return [];
      entry.decision = { status };
      return [auditMCPResultWithholding(req, entry.result, reviewed, status)];
    });
    if (!audits.length) break;
    // Persisting a withholding can outlast another approval's remaining lifetime.
    await Promise.all(audits);
  }
  signal?.throwIfAborted();
  if (needsSnapshot && !current) {
    throw new Error('The receiving model policy is unavailable');
  }

  const addResult = (
    result: MCPHistoryResult,
    reviewed: Extract<ResultDecision, { status: 'AUTHORIZED' }>,
  ) => {
    access ??= { policy: reviewed.policy, tools: {} };
    const { source, operationId } = result;
    access.result_model = reviewed.receiver.model_id;
    access.result_tier = reviewed.receiver.tier;
    (access.result_ids ??= []).push(operationId);
    access.tools[source.toolId] = {
      connection_id: source.connectionId,
      connection_fingerprint: source.connectionFingerprint,
      tool_fingerprint: source.toolFingerprint,
    };
  };
  for (const { message, result, decision } of checked) {
    if (decision.status === 'AUTHORIZED') addResult(result, decision);
    message.content =
      decision.status === 'AUTHORIZED'
        ? decision.content
        : JSON.stringify(decision.unsupported ?? { status: decision.status });
  }
  const savedMessages: GovernanceChatMessage[] = [];
  for (const { result, decision } of savedResults) {
    if (decision.status !== 'AUTHORIZED') {
      throw new Error('The saved tool results could not be checked for this model');
    }
    addResult(result, decision);
    savedMessages.push(
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: result.operationId,
            type: 'function',
            function: { name: result.source.toolId, arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: result.operationId, content: decision.content },
    );
  }
  if (savedMessages.length) {
    request.messages.splice(latestUser, 0, ...savedMessages);
  }
  if (access) request.mcp_access = access;
  return effectiveGroups;
}

function parseChatCompletionRequest(
  body: string,
  agentParameters: boolean,
  mcpTools?: Map<string, GovernedTool>,
): GovernanceChatCompletionRequest | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }

  const request = value as {
    model?: unknown;
    messages?: unknown;
    stream?: unknown;
    temperature?: unknown;
    top_p?: unknown;
    frequency_penalty?: unknown;
    presence_penalty?: unknown;
    max_tokens?: unknown;
    max_completion_tokens?: unknown;
    tools?: { type?: string; function?: { name?: string } }[];
    tool_choice?: unknown;
  };
  const originalMessages =
    agentParameters && Array.isArray(request.messages)
      ? request.messages.map((message: unknown) => {
          if (
            message != null &&
            typeof message === 'object' &&
            !Array.isArray(message) &&
            'role' in message &&
            message.role === 'developer'
          ) {
            return { ...message, role: 'system' };
          }
          return message;
        })
      : request.messages;
  const selected =
    mcpTools && Array.isArray(request.tools) && request.tools.length > 0
      ? request.tools.map((tool) =>
          tool?.type === 'function' && typeof tool.function?.name === 'string'
            ? mcpTools.get(tool.function.name)
            : undefined,
        )
      : undefined;
  const messages =
    selected && Array.isArray(originalMessages)
      ? originalMessages.map((message) => toGovernedMCPMessage(message, mcpTools!))
      : originalMessages;
  if (
    (isGovernancePilotEnabled() &&
      Object.entries(value).some(
        ([key, field]) =>
          ['tools', 'tool_choice', 'functions', 'function_call', 'modalities', 'audio'].includes(
            key,
          ) &&
          field != null &&
          !(selected && (key === 'tools' || key === 'tool_choice')),
      )) ||
    typeof request.model !== 'string' ||
    !Array.isArray(messages) ||
    (selected
      ? selected.some((tool) => !tool) || messages.some((message) => !message)
      : !messages.every(isTextMessage)) ||
    (request.stream !== undefined && typeof request.stream !== 'boolean') ||
    (request.temperature !== undefined &&
      (typeof request.temperature !== 'number' || !Number.isFinite(request.temperature)))
  ) {
    return undefined;
  }

  const normalizedRequest: GovernanceChatCompletionRequest = {
    model: request.model,
    messages: messages as GovernanceChatMessage[],
    ...(selected && {
      tools: selected.map((tool) => ({
        type: 'function',
        function: {
          name: tool!.name,
          description: tool!.definition.description,
          parameters: tool!.definition.inputSchema,
        },
      })),
    }),
    ...(selected &&
      (request.tool_choice === 'auto' ||
        request.tool_choice === 'none' ||
        request.tool_choice === 'required') && { tool_choice: request.tool_choice }),
    ...(typeof request.stream === 'boolean' ? { stream: request.stream } : {}),
    ...(typeof request.temperature === 'number' ? { temperature: request.temperature } : {}),
  };
  if (!agentParameters) {
    return normalizedRequest;
  }
  if (
    request.max_tokens !== undefined &&
    request.max_completion_tokens !== undefined &&
    request.max_tokens !== request.max_completion_tokens
  ) {
    return undefined;
  }

  const parameters: Pick<
    GovernanceChatCompletionRequest,
    'top_p' | 'frequency_penalty' | 'presence_penalty' | 'max_tokens'
  > = {};
  for (const [key, min, max, integer] of [
    ['top_p', 0, 1, false],
    ['frequency_penalty', -2, 2, false],
    ['presence_penalty', -2, 2, false],
    ['max_tokens', 1, Infinity, true],
  ] as const) {
    const parameter =
      key === 'max_tokens' && request.max_tokens === undefined
        ? request.max_completion_tokens
        : request[key];
    if (parameter === undefined) continue;
    if (
      typeof parameter !== 'number' ||
      !Number.isFinite(parameter) ||
      parameter < min ||
      parameter > max ||
      (integer && !Number.isInteger(parameter))
    ) {
      return undefined;
    }
    parameters[key] = parameter;
  }

  return { ...normalizedRequest, ...parameters };
}

function withGovernanceRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  request: GovernanceChatCompletionRequest,
  userId: string,
  groupIds: string[],
): RequestInit {
  const governed = {
    ...withGovernanceHeaders(input, init, userId, groupIds),
    body: JSON.stringify(request),
  };
  attributedGroups.set(governed, groupIds);
  return governed;
}

/** Share server-resolved groups with the transport for this outgoing request. */
const attributedGroups = new WeakMap<RequestInit, string[]>();

function withGovernanceHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  userId: string,
  groupIds: string[],
): RequestInit {
  const requestHeaders =
    typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined;
  const headers = new Headers(requestHeaders);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  headers.set(LIBRECHAT_USER_HEADER, userId);
  headers.set(LIBRECHAT_GROUPS_HEADER, JSON.stringify(groupIds));
  return { ...init, headers };
}

type DlpRejectionCode =
  | 'dlp_review_required'
  | 'dlp_approval_invalid'
  | 'dlp_malformed_response'
  | 'dlp_unsupported_request';

/**
 * Ends the model call with a 400 that carries the reason. Every rejection is returned this way
 * and never thrown: the SDK retries a thrown fetch error and then reports it as a connection
 * error, which hides the message.
 */
function rejectCompletion(code: DlpRejectionCode, message: string = DLP_FAILURE_MESSAGE): Response {
  return new Response(JSON.stringify({ error: { message, type: 'governance_dlp_error', code } }), {
    status: 400,
    headers: { 'Content-Type': 'application/json' },
  });
}

function rejectMCPHistory(): Response {
  return rejectCompletion(
    'dlp_unsupported_request',
    'Tool results could not be verified for this model.',
  );
}

interface ApprovalParams {
  input: RequestInfo | URL;
  init?: RequestInit;
  request: GovernanceChatCompletionRequest;
  userId: string;
  groupIds: string[];
  text: string;
  reviewId?: string;
  fileContexts: () => DlpFileContext[];
  onReview: NonNullable<GovernanceFetchParams['onReview']>;
  showReviewedModel?: boolean;
  comparisonSlot?: ComparisonSlot;
  onApprovalKept?: (kept: boolean) => void;
  onApproved?: (review: StoredReview) => void;
  fetch: GovernanceFetch;
  reviews: ReviewStore;
  agentRequest?: (init?: RequestInit) => GovernanceAgentRequest | undefined;
  onAgentApproval?: (context: GovernanceAgentRequest) => void;
  conversationCreatedAt?: () => string | undefined;
  onMCPPromptApproved?: (original: GovernanceChatMessage[], approved: StoredReview) => void;
}

const isMCPToolMessage = ({ role, tool_calls }: GovernanceChatMessage) =>
  role === 'tool' || !!tool_calls?.length;

function applyMCPPromptReview(
  messages: GovernanceChatMessage[],
  prompt: GovernanceChatMessage[],
): GovernanceChatMessage[] | undefined {
  const current = messages.filter((message) => !isMCPToolMessage(message));
  if (
    current.length !== prompt.length ||
    current.some(
      (message, index) =>
        message.role !== prompt[index].role || typeof prompt[index].content !== 'string',
    )
  )
    return;
  let index = 0;
  return messages.map((message) =>
    isMCPToolMessage(message) ? message : { ...message, content: prompt[index++].content },
  );
}

function withApproval(
  { input, init, request, userId, groupIds }: ApprovalParams,
  messages: GovernanceChatMessage[],
  dlpToken?: string,
): RequestInit {
  const approval: GovernanceChatCompletionRequest = {
    ...request,
    messages,
    require_user_approval: true,
    ...(dlpToken !== undefined ? { dlp_token: dlpToken, review_message_indices: undefined } : {}),
  };
  return withGovernanceRequest(input, init, approval, userId, groupIds);
}

/**
 * Handles a stage 1 review: it is stored for the user's approval and handed to `onReview`, and
 * the model call ends. Findings in the submitted text, attached files, and newly introduced
 * agent instructions are shown separately. Approval sends the gateway's exact masked messages.
 */
async function handleReview(params: ApprovalParams, review: GatewayReview): Promise<Response> {
  const decision = normalizeDecision(review.action);
  if (!decision) {
    return rejectCompletion('dlp_malformed_response');
  }
  const fileContexts = params.fileContexts();
  const submitted = findSubmittedText(params.request.messages, params.text);
  if (!submitted) {
    return rejectCompletion('dlp_unsupported_request');
  }

  const findings = findingsInSubmittedText(review.findings ?? [], submitted);
  const fileFindings = findingsInFiles(
    params.request.messages,
    review.findings ?? [],
    submitted,
    fileContexts,
  );
  const masking = getGovernanceMasking(params.text, findings);
  const instructions = findingsInInstructions(
    params.request.messages,
    review.findings ?? [],
    params.request.review_message_indices,
  );
  if (review.policy_schema === 'governance.policy/v2') {
    instructions.push(
      ...findingsInReviewContext(
        params.request.messages,
        review.findings ?? [],
        submitted,
        fileContexts,
        params.request.review_message_indices,
      ),
    );
  }
  if (decision === 'BLOCK') {
    params.onReview(
      review.block_reason === 'model_not_allowed'
        ? toModelBlockReview(review, params.request.model, findings, fileFindings, instructions)
        : toClientReview(review, decision, findings, masking, fileFindings, instructions),
      toModelRestriction(review, params.request.model),
    );
    return rejectCompletion('dlp_review_required', DLP_REVIEW_PENDING_MESSAGE);
  }

  const { messages, dlp_token: dlpToken } = review;
  if (
    !messages ||
    !dlpToken ||
    (params.request.mcp_access && messages.length !== params.request.messages.length)
  ) {
    return rejectCompletion('dlp_malformed_response');
  }
  if (findings.length === 0 && fileFindings.length === 0 && instructions.length === 0) {
    return rejectCompletion('dlp_malformed_response');
  }

  const { text: approvedText } = masking;
  if (!messages[submitted.messageIndex]?.content.endsWith(approvedText)) {
    return rejectCompletion('dlp_malformed_response');
  }
  for (const index of params.request.review_message_indices ?? []) {
    const message = params.request.messages[index];
    const instructionFindings = (review.findings ?? []).filter(
      (finding) => finding.location === `/messages/${index}/content`,
    );
    const masked = getGovernanceMasking(message.content, instructionFindings).text;
    if (messages[index]?.role !== message.role || messages[index]?.content !== masked) {
      return rejectCompletion('dlp_malformed_response');
    }
  }

  await params.reviews.set(
    review.review_id,
    {
      userId: params.userId,
      model: params.request.model,
      text: approvedText,
      messages: params.request.mcp_access
        ? messages.filter((_, index) => !isMCPToolMessage(params.request.messages[index]))
        : messages,
      ...(params.request.mcp_access && { mcpPrompt: true }),
      dlpToken,
      comparisonSlot: params.comparisonSlot,
      expiresAt: review.expires_at,
      masks: masking.masks,
      maskedFileIds: fileFindings.flatMap(({ fileId, action }) =>
        fileId !== undefined && action === 'MASK' ? [fileId] : [],
      ),
      agentRequest: params.agentRequest?.(params.init),
      ...(params.agentRequest?.(params.init)
        ? {
            instructionMessages: systemInstructions(params.request.messages),
            conversationCreatedAt: params.conversationCreatedAt?.(),
          }
        : {}),
    },
    reviewTtl(review.expires_at),
  );
  const clientReview = toClientReview(
    review,
    decision,
    findings,
    masking,
    fileFindings,
    instructions,
  );
  if (params.showReviewedModel) {
    clientReview.reviewedModel = params.request.model;
  }
  params.onReview(clientReview);
  return rejectCompletion('dlp_review_required', DLP_REVIEW_PENDING_MESSAGE);
}

/** A failed send worth repeating: a timeout, a rate limit or a server error. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Sends the approved stage 2 request. The review is claimed before it is sent, so concurrent
 * confirmations cannot both send it. It is restored when the send fails in a way that can be
 * retried, by the SDK or by the user, and not when the gateway rejects the approval itself.
 */
async function sendApproved(params: ApprovalParams, reviewId: string): Promise<Response> {
  const { request, userId, text, reviews, onApprovalKept } = params;
  const stored = await reviews.get(reviewId);
  const messages = stored?.mcpPrompt
    ? applyMCPPromptReview(request.messages, stored.messages)
    : stored?.messages;
  if (
    !stored ||
    !messages ||
    stored.userId !== userId ||
    stored.model !== request.model ||
    stored.text !== text ||
    (stored.comparisonSlot !== undefined && stored.comparisonSlot !== params.comparisonSlot) ||
    !isReviewUnexpired(stored) ||
    (stored.instructionMessages !== undefined &&
      JSON.stringify(stored.instructionMessages) !==
        JSON.stringify(systemInstructions(request.messages))) ||
    stored.agentRequest?.agentId !== params.agentRequest?.(params.init)?.agentId ||
    !(await reviews.delete(reviewId))
  ) {
    return rejectCompletion('dlp_approval_invalid', DLP_APPROVAL_INVALID_MESSAGE);
  }

  onApprovalKept?.(false);
  if (stored.agentRequest) {
    params.onAgentApproval?.(stored.agentRequest);
    const headers = new Headers(params.init?.headers);
    for (const [key, value] of Object.entries(agentRequestHeaders(stored.agentRequest))) {
      headers.set(key, value);
    }
    params = { ...params, init: { ...params.init, headers } };
  }
  params.onApproved?.(stored);
  const restore = async () => {
    await reviews.set(reviewId, stored, reviewTtl(stored.expiresAt));
    onApprovalKept?.(true);
  };
  let approved: Response;
  try {
    approved = await params.fetch(params.input, withApproval(params, messages, stored.dlpToken));
  } catch (error) {
    await restore();
    throw error;
  }
  if (!approved.ok && isRetryableStatus(approved.status)) {
    await restore();
  }
  if (approved.ok && request.mcp_access) {
    params.onMCPPromptApproved?.(request.messages, stored);
  }
  return approved;
}

/** Sends the approved stage 2 request, or stage 1 with `require_user_approval`. */
async function sendForApproval(params: ApprovalParams): Promise<Response> {
  const { input, request, reviewId } = params;
  if (reviewId !== undefined) {
    return sendApproved(params, reviewId);
  }

  const stage1 = await params.fetch(input, withApproval(params, request.messages));
  const { review, response } = await readReview(stage1);
  if (!review) {
    return response;
  }
  await response.body?.cancel();
  return handleReview(params, review);
}

/**
 * Reduces a governed completion to the allow-listed text request before it is streamed to the
 * Governance Backend, leaving the response stream untouched. The gateway enforces DLP on that
 * request itself and, with `onReview`, pauses for the user's approval. A governed completion sent
 * through an unsupported request shape (currently the Responses API) is rejected here rather than
 * forwarded unscanned.
 */
export function createGovernanceDlpFetch({
  userId,
  groupIds = [],
  mcpTools,
  refreshMCPTools,
  mcpRequest,
  checkComparedMCPHistory,
  fetch = globalThis.fetch,
  text = '',
  reviewId,
  fileContexts = () => [],
  onReview,
  showReviewedModel,
  comparisonSlot,
  onSent,
  onApprovalKept,
  onApproved,
  reviews,
  agentRequest,
  onAgentApproval,
  reviewedInstructions = new Set<string>(),
  conversationCreatedAt,
}: GovernanceFetchParams): GovernanceFetch {
  let pendingReviewId = reviewId;
  let approvedMCPPrompt: { original: GovernanceChatMessage[]; review: StoredReview } | undefined;
  return async (input, init) => {
    if (isGovernancePilotEnabled()) {
      const base = process.env.GOVERNANCE_API_BASE_URL?.replace(/\/+$/, '');
      const destination = new URL(getRequestUrl(input));
      if (!base || destination.href !== new URL(`${base}/chat/completions`).href) {
        return rejectCompletion('dlp_unsupported_request');
      }
    }
    if (isResponsesApiUrl(input)) {
      return rejectCompletion('dlp_unsupported_request', DLP_UNSUPPORTED_MESSAGE);
    }

    if (!isDlpChatCompletionsUrl(input)) {
      return fetch(input, init);
    }

    const body = await getRequestBody(input, init);
    const request = body
      ? parseChatCompletionRequest(body, agentRequest?.(init) !== undefined || !!mcpTools, mcpTools)
      : undefined;
    // Non-streaming requests (LibreChat's conversation title) are allowed: the
    // Governance Backend serves both forms through the same governed path.
    if (!request) {
      return rejectCompletion('dlp_unsupported_request');
    }
    let currentGroupIds = groupIds;
    let current: GovernedMCPConnections | undefined;
    if (refreshMCPTools) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      current = await refreshMCPTools(signal ?? undefined).catch(() => undefined);
      signal?.throwIfAborted();
      if (!current) return rejectCompletion('dlp_unsupported_request');
      currentGroupIds = current.groupIds;
    }
    if (request.tools) {
      if (!current) return rejectCompletion('dlp_unsupported_request');
      const references: NonNullable<GovernanceChatCompletionRequest['mcp_access']>['tools'] = {};
      const verified = new Map<string, GovernedTool>();
      const tools = [];
      let policy: GovernedTool['policy'] | undefined;
      for (const definition of request.tools) {
        const { name } = definition.function;
        const before = mcpTools?.get(name);
        const after = current.tools.get(name);
        if (
          !before ||
          !after ||
          before.connectionId !== after.connectionId ||
          before.connectionFingerprint !== after.connectionFingerprint ||
          before.toolFingerprint !== after.toolFingerprint ||
          (policy && (policy.id !== after.policy.id || policy.version !== after.policy.version))
        ) {
          continue;
        }
        verified.set(name, after);
        tools.push(definition);
        policy = after.policy;
        references[name] = {
          connection_id: after.connectionId,
          connection_fingerprint: `sha256:${after.connectionFingerprint}`,
          tool_fingerprint: `sha256:${after.toolFingerprint}`,
        };
      }
      if (!policy) {
        if (!request.messages.every(isTextMessage))
          return rejectCompletion('dlp_unsupported_request');
        delete request.tools;
        delete request.tool_choice;
      } else {
        if (!request.messages.every((message) => toGovernedMCPMessage(message, verified))) {
          return rejectCompletion('dlp_unsupported_request');
        }
        request.tools = tools;
        request.mcp_access = { policy, tools: references };
      }
    }

    if (mcpRequest && (request.mcp_access || mcpRequest.governanceMCPHistory?.length)) {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      try {
        currentGroupIds = await prepareMCPModelInput(
          mcpRequest,
          request,
          currentGroupIds,
          signal ?? undefined,
          checkComparedMCPHistory,
        );
      } catch {
        signal?.throwIfAborted();
        if (mcpRequest.governanceMCPHistory?.length) {
          mcpRequest.governanceMCPHistoryUnavailable = true;
        }
        return rejectMCPHistory();
      }
    }

    if (onReview && agentRequest?.(init)) {
      const indices = request.messages.flatMap((message, index) =>
        message.role === 'system' && !reviewedInstructions.has(message.content) ? [index] : [],
      );
      if (indices.length > 0) {
        request.review_message_indices = indices;
      }
    }

    const latestMessage = request.messages[request.messages.length - 1];
    const continuingMCP = request.mcp_access && latestMessage?.role === 'tool';
    if (continuingMCP && approvedMCPPrompt) {
      const prompt = request.messages.filter((message) => !isMCPToolMessage(message));
      const { original, review } = approvedMCPPrompt;
      if (
        prompt.length !== original.length ||
        prompt.some(
          (message, index) =>
            message.role !== original[index].role ||
            (message.content !== original[index].content &&
              message.content !== review.messages[index].content),
        )
      )
        return rejectCompletion('dlp_approval_invalid', DLP_APPROVAL_INVALID_MESSAGE);
      const messages = applyMCPPromptReview(request.messages, review.messages);
      if (!messages) return rejectCompletion('dlp_approval_invalid', DLP_APPROVAL_INVALID_MESSAGE);
      request.messages = messages;
      request.require_user_approval = true;
      request.dlp_token = review.dlpToken;
    }
    const response =
      onReview && !continuingMCP
        ? await sendForApproval({
            input,
            init,
            request,
            userId,
            groupIds: currentGroupIds,
            text,
            reviewId: pendingReviewId,
            fileContexts,
            onReview,
            showReviewedModel,
            comparisonSlot,
            onApprovalKept,
            onApproved,
            fetch,
            reviews: reviews ?? getReviewStore(),
            agentRequest,
            onAgentApproval,
            conversationCreatedAt,
            onMCPPromptApproved: (messages, review) => {
              approvedMCPPrompt = {
                original: messages.filter((message) => !isMCPToolMessage(message)),
                review,
              };
            },
          })
        : await fetch(input, withGovernanceRequest(input, init, request, userId, currentGroupIds));
    if (response.ok) {
      if (agentRequest?.(init)) {
        pendingReviewId = undefined;
        if (onReview) {
          for (const instruction of systemInstructions(request.messages)) {
            reviewedInstructions.add(instruction);
          }
        }
      }
      onSent?.();
    }
    return response;
  };
}

function systemInstructions(messages: GovernanceChatMessage[]): string[] {
  return messages.filter((message) => message.role === 'system').map((message) => message.content);
}

/** The gateway's 403 for a selected model that the content does not allow. */
interface ModelNotAllowedBody {
  error?: { code?: string; allowed_tiers?: GovernanceTier[] };
}

/**
 * Restates the gateway's rejection of a model the content does not allow as a typed error, so the
 * chat explains it in the user's language with the allowed tiers. The SDK puts the message in the
 * error it throws, so the type travels as that message.
 */
async function explainModelRejection(response: Response): Promise<Response> {
  if (response.status !== 403) {
    return response;
  }
  const body: ModelNotAllowedBody | undefined = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (body?.error?.code !== ErrorTypes.GOVERNANCE_MODEL_NOT_ALLOWED) {
    return response;
  }
  const info = (body.error.allowed_tiers ?? []).map((tier) => tier.name).join(', ');
  const message = JSON.stringify({ type: ErrorTypes.GOVERNANCE_MODEL_NOT_ALLOWED, info });
  return new Response(JSON.stringify({ error: { ...body.error, message } }), {
    status: response.status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * Adds server-resolved identity and group context to every gateway request. This deliberately
 * does not perform DLP parsing or approval, so completions that the DLP flow cannot govern
 * (files, tools, regenerations, and DLP-disabled deployments) still have accurate usage
 * attribution at the gateway. A rejected model is explained on every one of these paths.
 */
export function createGovernanceAttributionFetch(
  req: ServerRequest,
  fetch: GovernanceFetch = globalThis.fetch,
): GovernanceFetch {
  return async (input, init) => {
    const attributed = withGovernanceHeaders(
      input,
      init,
      req.user?.id ?? '',
      (init && attributedGroups.get(init)) ?? req.governanceGroupIds ?? [],
    );
    const headers = new Headers(attributed.headers);
    const conversationId = req.body?.conversationId;
    if (typeof conversationId === 'string' && conversationId !== '') {
      headers.set(LIBRECHAT_CONVERSATION_HEADER, conversationId);
    }
    if (req.governanceMessageId) {
      headers.set(LIBRECHAT_MESSAGE_HEADER, req.governanceMessageId);
    }
    return explainModelRejection(await fetch(input, { ...attributed, headers }));
  };
}

function markDlpSent(req: ServerRequest): void {
  if (req.governanceDlpSent === true) {
    return;
  }
  req.governanceDlpSent = true;
  const callbacks = req.governanceDlpSentCallbacks ?? [];
  req.governanceDlpSentCallbacks = undefined;
  for (const callback of callbacks) {
    callback();
  }
}

/** True for a governed turn whose completion the gateway has not started: it stores nothing. */
export function isDlpUnsent(req?: ServerRequest): boolean {
  return req?.governanceDlpSent === false;
}

/** True for a comparison turn that only got notices: no compared model ran, so none is billed. */
export function isComparisonUnanswered(req?: ServerRequest): boolean {
  return req?.governanceComparisonAnswered === false;
}

/**
 * The approved review of an unsent turn whose send failed but put the review back, so the user
 * can send it again. Undefined for any other turn.
 */
export function getRetryableDlpReviewId(req?: ServerRequest): string | undefined {
  const reviewId = req?.body?.dlpReviewId;
  if (!isDlpUnsent(req) || req?.governanceDlpApprovalKept !== true) {
    return undefined;
  }
  return typeof reviewId === 'string' && reviewId !== '' ? reviewId : undefined;
}

/** Records an attached-document block added to this turn's submitted message or its history. */
export function addDlpFileContext(
  req: ServerRequest | undefined,
  fileContext: FileContext,
  current: boolean,
): void {
  if (req) {
    req.governanceDlpFileContexts = [
      ...(req.governanceDlpFileContexts ?? []),
      { ...fileContext, current },
    ];
  }
}

/** Runs `callback` once the gateway starts this turn's completion, or at once if not governed. */
export function onDlpSent(req: ServerRequest | undefined, callback: () => void): void {
  if (!req || !isDlpUnsent(req)) {
    callback();
    return;
  }
  req.governanceDlpSentCallbacks = [...(req.governanceDlpSentCallbacks ?? []), callback];
}

/** The approval-off fetch of each turn's governed fetch, for side calls made with its options. */
const sideCallFetches = new WeakMap<GovernanceFetch, GovernanceFetch>();

/** The server-sent events of a completion whose only text is `message`. */
function noticeEvents(message: string): string {
  const chunk = {
    choices: [{ index: 0, delta: { role: 'assistant', content: message }, finish_reason: 'stop' }],
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

/** A streamed completion whose only text is `message`, for a comparison model that was not called. */
function comparisonNotice(message: string): Response {
  return new Response(noticeEvents(message), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

/**
 * Passes a compared model's completion stream on in whole lines, and ends it with a notice instead
 * of an error when it breaks partway, as an error would also end the other model's response. Only
 * whole lines are passed on, so the notice never lands inside a cut-off event. A stream broken by
 * the user stopping the turn still errors.
 */
function isolateStreamFailure(response: Response, signal?: AbortSignal | null): Response {
  const reader = response.body?.getReader();
  if (!reader) {
    return response;
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';
  /** The stream's next whole lines, then its unterminated rest, then `undefined` once it ended. */
  const readLines = async (): Promise<string | undefined> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const rest = pending + decoder.decode();
        pending = '';
        return rest === '' ? undefined : rest;
      }
      pending += decoder.decode(value, { stream: true });
      const end = pending.lastIndexOf('\n') + 1;
      if (end > 0) {
        const lines = pending.slice(0, end);
        pending = pending.slice(end);
        return lines;
      }
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const lines = await readLines();
        if (lines === undefined) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(lines));
      } catch (error) {
        if (signal?.aborted) {
          controller.error(error);
          return;
        }
        logger.warn('[GovernanceDlp] A compared model stream broke; ended it with a notice', {
          error: error instanceof Error ? error.message : String(error),
        });
        controller.enqueue(encoder.encode(`\n${noticeEvents(COMPARISON_INTERRUPTED_MESSAGE)}`));
        controller.close();
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isReviewUnexpired(review: StoredReview): boolean {
  return review.expiresAt == null || Date.now() < review.expiresAt * 1000;
}

async function loadBoundReview(
  req: ServerRequest,
  reviewId: string,
): Promise<StoredReview | undefined> {
  const review = await getReviewStore().get(reviewId);
  if (
    review &&
    review.userId === req.user?.id &&
    review.text === req.body?.text &&
    isReviewUnexpired(review)
  ) {
    return review;
  }
}

/**
 * The discovery list describes new requests. An existing review goes through the governed
 * completion's approval validation, including the gateway's current availability check.
 */
export async function hasBoundDlpReview(
  req: ServerRequest,
  endpoint: string,
  model: string,
  agentId: string,
  comparisonSlot?: ComparisonSlot,
): Promise<boolean> {
  const reviewId = req.body?.dlpReviewId;
  if (
    endpoint !== GOVERNANCE_ENDPOINT ||
    !isGovernancePilotEnabled() ||
    !isGovernanceDlpEnabled() ||
    typeof reviewId !== 'string' ||
    reviewId === ''
  ) {
    return false;
  }
  const review = await loadBoundReview(req, reviewId);
  const boundAgentId =
    req.body.addedConvo != null || isEphemeralAgentId(agentId) ? undefined : agentId;
  return (
    review?.model === model &&
    review.agentRequest?.agentId === boundAgentId &&
    (comparisonSlot === undefined ||
      review.comparisonSlot === undefined ||
      review.comparisonSlot === comparisonSlot)
  );
}

const comparisonReviews = new WeakMap<
  ServerRequest,
  { review: Promise<StoredReview | undefined>; legacySlot?: ComparisonSlot }
>();

/** Keeps where the approved review masks the message, which is stored with the sent message. */
function setDlpMasked(req: ServerRequest, { masks, maskedFileIds }: StoredReview): void {
  req.governanceDlpMasked = { masks: masks ?? [], maskedFileIds: maskedFileIds ?? [] };
}

/** The models of a comparison, whose first gateway calls a turn-ending review waits for. */
const COMPARED_MODELS = 2;
/** How long a turn-ending review waits for the other model's call, which should come back at once. */
const COMPARISON_SETTLE_TIMEOUT_MS = 30_000;

/** Counts one compared model's first gateway call as come back, and resolves once both have. */
function settleComparison(req: ServerRequest): Promise<void> {
  if (!req.governanceComparisonSettled) {
    let settle = () => {};
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    req.governanceComparisonSettled = { remaining: COMPARED_MODELS, settled, settle };
  }
  const comparison = req.governanceComparisonSettled;
  comparison.remaining -= 1;
  if (comparison.remaining <= 0) {
    comparison.settle();
  }
  return comparison.settled;
}

/** Waits for `settled`, but not past a stopped turn or the settle timeout; true once settled. */
async function waitForComparison(
  settled: Promise<unknown>,
  signal?: AbortSignal | null,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(release, COMPARISON_SETTLE_TIMEOUT_MS);
  signal?.addEventListener('abort', release, { once: true });
  try {
    return await Promise.race([settled.then(() => true), released.then(() => false)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', release);
  }
}

async function verifyComparedMCPHistory(
  req: ServerRequest,
  signal?: AbortSignal,
): Promise<ComparedMCPHistory | undefined> {
  const preflight = req.governanceMCPComparedHistory;
  if (!req.user || !preflight?.size) return;
  // A receiver's catalog tier can change independently of the active policy version.
  const histories = await Promise.all(
    [...preflight.keys()].map(
      async (model) => [model, await checkMCPHistory(req, model, signal)] as const,
    ),
  );
  const current = await loadGovernedMCPAccess(req.user, signal).catch(() => undefined);
  const now = Date.now();
  const valid =
    !signal?.aborted &&
    current &&
    histories.every(([model, history]) => {
      const previous = preflight.get(model);
      const first = previous?.[0]?.decision;
      return (
        first?.status === 'AUTHORIZED' &&
        previous?.length === history.length &&
        previous.every(
          ({ result, decision }) =>
            decision.status === 'AUTHORIZED' && matchesMCPResultAccess(result, decision, current),
        ) &&
        history.every(
          ({ result, decision }) =>
            decision.status === 'AUTHORIZED' &&
            decision.receiver.model_id === model &&
            decision.receiver.tier === first.receiver.tier &&
            (decision.expiresAt == null || decision.expiresAt > now) &&
            matchesMCPResultAccess(result, decision, current),
        )
      );
    });
  if (valid) return { groupIds: current.groupIds, histories: new Map(histories) };

  let status: 'CANCELLED' | 'INVALID' | 'UNAVAILABLE' = current ? 'INVALID' : 'UNAVAILABLE';
  if (signal?.aborted) status = 'CANCELLED';
  await Promise.all(
    histories.flatMap(([, history]) =>
      history.flatMap(({ result, decision }) =>
        decision.status === 'AUTHORIZED'
          ? [auditMCPResultWithholding(req, result, decision, status)]
          : [],
      ),
    ),
  );
}

/** The first sends wait for both slots and use one current authorization snapshot. */
function createComparedMCPHistoryGate(req: ServerRequest) {
  const { promise, resolve } = Promise.withResolvers<ComparedMCPHistory | undefined>();
  const aborted = new AbortController();
  const arrivals = new Map<ComparisonSlot, AbortSignal | undefined>();
  const fail = () => {
    req.governanceMCPHistoryUnavailable = true;
    aborted.abort();
    resolve(undefined);
  };
  return {
    fail,
    async check(slot: ComparisonSlot, signal?: AbortSignal) {
      const waiting = signal ? AbortSignal.any([aborted.signal, signal]) : aborted.signal;
      const first = !arrivals.has(slot);
      if (waiting.aborted) {
        if (first) fail();
        return;
      }
      if (first) {
        arrivals.set(slot, signal);
        if (arrivals.size === COMPARED_MODELS) {
          const signals = [...arrivals.values()].filter((value) => value != null);
          resolve(
            verifyComparedMCPHistory(req, AbortSignal.any([aborted.signal, ...signals])).catch(
              () => undefined,
            ),
          );
        }
      }
      if (!(await waitForComparison(promise, waiting))) {
        if (first) fail();
        return;
      }
      const checked = await promise;
      if (!checked) fail();
      return checked;
    },
  };
}

const comparedMCPHistoryGates = new WeakMap<
  ServerRequest,
  ReturnType<typeof createComparedMCPHistoryGate>
>();

/**
 * Sets the review a comparison turn ends with, whichever model's call came back first: models the
 * findings do not allow are shown, together, before a review the user can approve, which is shown
 * before a plain block.
 */
function showComparisonReview(
  req: ServerRequest,
  review: GovernanceDlpReview,
  restriction?: GovernanceModelRestriction,
): void {
  const shown = req.governanceDlpReview?.modelRestriction;
  if (restriction) {
    req.governanceDlpReview = {
      ...review,
      modelRestriction: {
        models: [...(shown?.models ?? []), ...restriction.models],
        categories: [...new Set([...(shown?.categories ?? []), ...restriction.categories])],
      },
    };
    return;
  }
  if (!shown && (review.decision !== 'BLOCK' || !req.governanceDlpReview)) {
    req.governanceDlpReview = review;
  }
}

/** True for a gateway response that its AI governance policy denied. */
async function isGovernanceBlocked(response: Response): Promise<boolean> {
  if (response.status !== 403) {
    return false;
  }
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string };
  } | null;
  return body?.error?.code === 'governance_blocked';
}

/**
 * The governed fetch for one model of a two-model comparison. The gateway reviews each model's
 * call on its own. A review that ends the turn waits for the other model's call, so the review
 * shown is chosen from both: when the findings do not allow a model, that is shown and nothing is
 * sent. A review the user can approve ends the turn as for a single model. Confirmation resumes
 * only the model whose review was displayed. A block or failure, also one partway through the stream,
 * becomes that model's response text instead of an error, because an error would also end the
 * other model's response. So does a review once the other model already answered or is still
 * pending, as the turn then can no longer end with it. A turn that only got such notices is kept.
 */
function createComparisonDlpFetch(
  req: ServerRequest,
  comparisonSlot: ComparisonSlot,
  fetch?: GovernanceFetch,
): GovernanceFetch {
  req.governanceDlpSent ??= false;
  req.governanceComparisonAnswered ??= false;
  let historyGate = comparedMCPHistoryGates.get(req);
  if (req.governanceMCPHistory?.length && !historyGate) {
    historyGate = createComparedMCPHistoryGate(req);
    comparedMCPHistoryGates.set(req, historyGate);
  }
  let firstCall = true;
  return async (input, init) => {
    const counted = firstCall;
    firstCall = false;
    let settled: Promise<void> | undefined;
    const settle = () => (settled ??= counted ? settleComparison(req) : Promise.resolve());
    const historyRejected = () => isDlpUnsent(req) && req.governanceMCPHistoryUnavailable;
    const checkSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    let arrived = false;
    let review: GovernanceDlpReview | undefined;
    let restriction: GovernanceModelRestriction | undefined;
    /** Keeps the turn unless a model's review ends it, which then shows that review instead. */
    const notice = async (message: string) => {
      await waitForComparison(settle(), checkSignal);
      if (historyRejected()) {
        return rejectMCPHistory();
      }
      if (!req.governanceDlpReview) {
        markDlpSent(req);
      }
      return comparisonNotice(message);
    };
    const failure = async (response: Response) =>
      notice(
        (await isGovernanceBlocked(response))
          ? COMPARISON_BLOCKED_MESSAGE
          : COMPARISON_FAILURE_MESSAGE,
      );
    const send = (reviewId?: string) =>
      createGovernanceDlpFetch({
        userId: req.user?.id ?? '',
        groupIds: req.governanceGroupIds,
        fetch,
        text: typeof req.body?.text === 'string' ? req.body.text : '',
        reviewId,
        fileContexts: () => req.governanceDlpFileContexts ?? [],
        showReviewedModel: true,
        comparisonSlot,
        mcpRequest: req,
        checkComparedMCPHistory: historyGate
          ? async (model, signal) => {
              arrived = true;
              if (historyRejected()) return;
              const expected =
                comparisonSlot === 'primary' ? req.body.model : req.body.addedConvo?.model;
              if (model !== expected || !req.governanceMCPComparedHistory?.has(model)) {
                if (counted && !reviewId) historyGate.fail();
                return;
              }
              if (!reviewId) {
                const checked = await historyGate.check(comparisonSlot, signal);
                if (counted || !checked) return checked;
              }
              // A prompt approval resumes only the reviewed slot. It and later attempts still
              // revalidate the saved results for both receivers before sending.
              return verifyComparedMCPHistory(req, signal);
            }
          : undefined,
        onReview: (result, restricted) => {
          review = result;
          restriction = restricted;
        },
        onSent: () => {
          req.governanceComparisonAnswered = true;
          markDlpSent(req);
        },
        onApprovalKept: (kept) => {
          req.governanceDlpApprovalKept = kept;
        },
        onApproved: (stored) => setDlpMasked(req, stored),
      })(input, init);
    const reviewId = req.body?.dlpReviewId;
    if (typeof reviewId === 'string' && reviewId !== '') {
      let continuation = comparisonReviews.get(req);
      if (!continuation) {
        continuation = { review: loadBoundReview(req, reviewId) };
        comparisonReviews.set(req, continuation);
      }
      const approved = await continuation.review;
      if (!approved) {
        return rejectCompletion('dlp_approval_invalid', DLP_APPROVAL_INVALID_MESSAGE);
      }
      const body = await getRequestBody(input, init);
      const request = body && parseChatCompletionRequest(body, false);
      if (!request) {
        return rejectCompletion('dlp_unsupported_request');
      }
      if (request.model !== approved.model) {
        return comparisonNotice(COMPARISON_OTHER_MODEL_MESSAGE);
      }
      // Reviews created before slot binding can still resume one matching receiver.
      const approvedSlot = approved.comparisonSlot ?? (continuation.legacySlot ??= comparisonSlot);
      if (comparisonSlot !== approvedSlot) {
        return comparisonNotice(COMPARISON_OTHER_MODEL_MESSAGE);
      }
      const response = await send(reviewId);
      return response.ok ? isolateStreamFailure(response, init?.signal) : response;
    }
    try {
      const response = await send();
      if (counted && !arrived) historyGate?.fail();
      if (historyRejected()) {
        settle();
        return response;
      }
      if (response.ok) {
        settle();
        return isolateStreamFailure(response, init?.signal);
      }
      if (!review) {
        return await failure(response);
      }
      showComparisonReview(req, review, restriction);
      if (review.decision === 'BLOCK' && !restriction) {
        return await notice(COMPARISON_BLOCKED_MESSAGE);
      }
      const otherCame = await waitForComparison(settle(), init?.signal);
      if (otherCame && isDlpUnsent(req)) {
        return response;
      }
      /** The other model already answered, so the turn can no longer end with this review. */
      req.governanceDlpReview = undefined;
      await response.body?.cancel();
      return comparisonNotice(
        restriction ? comparisonRestrictedMessage(restriction) : COMPARISON_REVIEW_MESSAGE,
      );
    } catch (error) {
      if (counted && !arrived) historyGate?.fail();
      settle();
      if (checkSignal?.aborted) {
        throw error;
      }
      if (historyRejected()) return rejectMCPHistory();
      return notice(COMPARISON_FAILURE_MESSAGE);
    }
  };
}

/**
 * The governed fetch for one chat request. The turn counts as unsent until the gateway starts its
 * completion, and a review the user has to decide on is set on `req`. Without `approval`, as for a
 * title, the gateway masks or blocks the call itself and the turn's state is left untouched.
 */
export function createRequestDlpFetch(
  req: ServerRequest,
  fetch?: GovernanceFetch,
  approval: boolean = true,
  comparisonSlot: ComparisonSlot = 'primary',
): GovernanceFetch {
  const agentRequest = (init?: RequestInit): GovernanceAgentRequest | undefined => {
    const context = req.governanceAgentRequest;
    if (!context) return undefined;
    const headers = new Headers(init?.headers);
    return {
      ...context,
      runId: headers.get('X-LibreChat-Run-ID') ?? context.runId,
      stepId: headers.get('X-LibreChat-Step-ID') ?? context.stepId,
    };
  };
  if (!approval) {
    return createGovernanceAgentFetch(
      req,
      createGovernanceDlpFetch({
        userId: req.user?.id ?? '',
        groupIds: req.governanceGroupIds,
        fetch,
        agentRequest,
        refreshMCPTools: req.refreshGovernanceMCPTools,
      }),
    );
  }
  if (req.body?.addedConvo != null) {
    const comparisonFetch = createComparisonDlpFetch(req, comparisonSlot, fetch);
    sideCallFetches.set(comparisonFetch, createRequestDlpFetch(req, fetch, false));
    return comparisonFetch;
  }
  const { text, dlpReviewId } = req.body ?? {};
  req.governanceDlpSent ??= false;
  const fetchCompletion = createGovernanceAgentFetch(
    req,
    createGovernanceDlpFetch({
      userId: req.user?.id ?? '',
      groupIds: req.governanceGroupIds,
      fetch,
      text: typeof text === 'string' ? text : '',
      reviewId: typeof dlpReviewId === 'string' && dlpReviewId !== '' ? dlpReviewId : undefined,
      agentRequest,
      mcpTools: req.governanceMCPTools,
      mcpRequest: req,
      refreshMCPTools: req.refreshGovernanceMCPTools,
      reviewedInstructions: (req.governanceDlpReviewedInstructions ??= new Set<string>()),
      conversationCreatedAt: () => req.conversationCreatedAt,
      onAgentApproval: (context) => {
        if (req.governanceAgentRun) {
          Object.assign(req.governanceAgentRun, context);
        }
        req.governanceAgentRequest = context;
      },
      fileContexts: () => req.governanceDlpFileContexts ?? [],
      onReview: (review) => {
        req.governanceDlpReview = review;
      },
      onSent: () => markDlpSent(req),
      onApprovalKept: (kept) => {
        req.governanceDlpApprovalKept = kept;
      },
      onApproved: (review) => setDlpMasked(req, review),
    }),
  );
  const governedFetch: GovernanceFetch = async (input, init) => {
    const response = await fetchCompletion(input, init);
    return req.projectMCPProposals && isDlpChatCompletionsUrl(input)
      ? req.projectMCPProposals(response)
      : response;
  };
  sideCallFetches.set(governedFetch, createRequestDlpFetch(req, fetch, false));
  return governedFetch;
}

export async function prepareGovernanceAgentRun(req: ServerRequest): Promise<void> {
  if (
    !isGovernancePilotEnabled() ||
    !req.body.agent_id ||
    isEphemeralAgentId(req.body.agent_id) ||
    req.governanceAgentRun
  ) {
    return;
  }
  const review = req.body.dlpReviewId
    ? await getReviewStore().get(req.body.dlpReviewId)
    : undefined;
  const previous =
    review?.userId === req.user?.id && review?.agentRequest?.agentId === req.body.agent_id
      ? review.agentRequest
      : undefined;
  if (previous && review?.conversationCreatedAt) {
    req.conversationCreatedAt = review.conversationCreatedAt;
  }
  req.governanceAgentRun = previous
    ? { agentId: previous.agentId, runId: previous.runId, steps: 0 }
    : { agentId: req.body.agent_id, runId: randomUUID(), steps: 0 };
}

/**
 * The approval-off fetch for a side call, such as a summarization, that reuses a turn's governed
 * client options. Unlike the turn's own fetch, its completion does not mark the turn as sent.
 */
export function getDlpSideCallFetch(fetch?: GovernanceFetch): GovernanceFetch | undefined {
  return fetch ? sideCallFetches.get(fetch) : undefined;
}
