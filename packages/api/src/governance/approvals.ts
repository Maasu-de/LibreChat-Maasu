import { z } from 'zod';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  GovernanceDecision,
  MCPApprovalConfirmation,
  MCPApprovalLookup,
  MCPApprovalOutcomeView,
  MCPApprovalResolution,
  MCPApprovalResolutionRequest,
  MCPApprovalView,
  MCPUnsupportedApproval,
} from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { FormattedToolResponse } from '~/mcp/types';
import { getGovernedMCPTenant } from './authorization';
import { loadGovernedMCPAccess } from './access';

type PolicyRef = { id: string; version: number };
type ToolReceiver = {
  kind: 'MCP_TOOL';
  connection_id: string;
  tool_id: string;
  connection_fingerprint: string;
  tool_fingerprint: string;
};
type ModelReceiver = { kind: 'MODEL'; model_id: string; tier: 'S1' | 'S2' };
type DeliveryTarget =
  | { stage: 'MCP_ARGUMENTS'; receiver: ToolReceiver }
  | { stage: 'MCP_RESULT'; source_tool: ToolReceiver; receiver: ModelReceiver };

interface FindingDecision {
  finding: {
    finding_id: string;
    location: string;
    category: string;
    start: number;
    end: number;
    confidence: number;
    source: string;
  };
  effect: { action: GovernanceDecision; replacement?: string };
  provenance: { category: string } & (
    | { source: 'RULE'; rule_id: string; display_id: string }
    | { source: 'CATEGORY_DEFAULT' | 'UNCONFIGURED_CATEGORY' }
  );
}

export interface MCPApprovalEvaluation {
  policy: PolicyRef;
  target: DeliveryTarget;
  access: { status: 'GRANTED' };
  action: Exclude<GovernanceDecision, 'BLOCK'>;
  findings: FindingDecision[];
  confirmation: MCPApprovalConfirmation;
}

interface ApprovalBinding {
  actor: { tenant_id: string; user_id: string };
  operation_id: string;
  policy: PolicyRef;
  target: DeliveryTarget;
  call: { conversation_id: string; run_id: string; call_id: string };
  payload_fingerprint: string;
  decision_fingerprint: string;
  action: GovernanceDecision;
}

export interface MCPApprovalLocation {
  conversationId: string;
  messageId: string;
  toolCallId: string;
}

export interface MCPApprovalPath {
  conversationId: string;
  runId: string;
  location?: MCPApprovalLocation;
  onPending?: (approval: MCPApprovalView) => void;
  onResolution?: (resolution: MCPApprovalResolution) => void;
  directResult?: Promise<FormattedToolResponse>;
  isCurrent?: () => Promise<boolean>;
}

interface ApprovalOperation {
  user: IUser;
  path?: MCPApprovalPath;
  callId: string;
  evaluation: MCPApprovalEvaluation;
  /** Exact serialized governed arguments or result. The caller sends this snapshot after approval. */
  payload: string;
  identity: Pick<MCPApprovalView, 'tool' | 'connection'>;
  signal?: AbortSignal;
  groupIds: string[];
}

interface WaitingApproval {
  binding: ApprovalBinding;
  view: MCPApprovalView;
  signal?: AbortSignal;
  path: MCPApprovalPath;
  user: IUser;
  groupIds: string[];
  settle: (resolution: MCPApprovalResolution) => void;
  cancel: () => void;
  expire: () => void;
  resolving: boolean;
}

type ApprovalOwner = Pick<IUser, 'id' | 'openidId' | 'openidIssuer'> & { tenantId: string };
type CancelledApproval = {
  owner: ApprovalOwner;
  tokenHash: Buffer;
  stage: MCPApprovalView['stage'];
  expiresAt: number;
};

const active = new Map<string, WaitingApproval>();
const byLocation = new Map<string, WaitingApproval>();
const cancelled = new Map<string, CancelledApproval>();
const maxWaiting = 1000;
const outcomeLifetimeMs = 30 * 60 * 1000;
const outcomes = new Map<
  string,
  { runId: string; outcome: MCPApprovalOutcomeView; timer: NodeJS.Timeout }
>();

function forgetOutcome(key: string): void {
  clearTimeout(outcomes.get(key)?.timer);
  outcomes.delete(key);
}

function retainOutcome(key: string, runId: string, outcome: MCPApprovalOutcomeView): void {
  forgetOutcome(key);
  const oldest = outcomes.keys().next().value;
  if (outcomes.size >= maxWaiting && oldest) forgetOutcome(oldest);
  const timer = setTimeout(() => forgetOutcome(key), outcomeLifetimeMs).unref();
  outcomes.set(key, { runId, outcome, timer });
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function matchesOwner(owner: ApprovalOwner, user: IUser): boolean {
  return (
    owner.id === user.id &&
    owner.tenantId === approvalTenant(user) &&
    owner.openidId === user.openidId &&
    owner.openidIssuer === user.openidIssuer
  );
}

function takeCancellation(
  user: IUser,
  request: MCPApprovalResolutionRequest,
): MCPApprovalResolution | undefined {
  const entry = cancelled.get(request.approval_id);
  if (
    !entry ||
    entry.expiresAt <= Date.now() ||
    !matchesOwner(entry.owner, user) ||
    !timingSafeEqual(entry.tokenHash, tokenHash(request.token))
  )
    return;
  cancelled.delete(request.approval_id);
  return { status: 'CANCELLED', stage: entry.stage, approval_id: request.approval_id };
}

async function isAvailable(path: MCPApprovalPath, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const current = path.isCurrent ? await path.isCurrent().catch(() => false) : true;
  return current && !signal?.aborted;
}

const id = z.string().uuid();
const stage = z.enum(['MCP_ARGUMENTS', 'MCP_RESULT']);
const confirmation = z
  .object({
    required: z.literal(true),
    reasons: z.array(z.enum(['TOOL_CONFIRMATION', 'DATA_PROTECTION_WARN'])).min(1),
  })
  .strict();
const pendingSchema = z
  .object({
    approval_id: id,
    token: z.string().min(1).max(128),
    expires_at: z.number().int().positive(),
    status: z.literal('PENDING'),
    stage,
    confirmation,
  })
  .strict();
const resolutionSchema = z.union([
  z.object({ approval_id: id, status: z.literal('INVALID') }).strict(),
  z
    .object({
      approval_id: id,
      status: z.enum(['APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED']),
      stage,
    })
    .strict(),
]);
export const mcpResolutionRequestSchema: z.ZodType<MCPApprovalResolutionRequest> = z
  .object({
    approval_id: id,
    token: z.string().min(1).max(128),
    decision: z.enum(['APPROVE', 'REJECT', 'CANCEL']),
  })
  .strict();
const locationId = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => !/[\uD800-\uDFFF]/u.test(value));
export const mcpApprovalLocationSchema: z.ZodType<MCPApprovalLocation> = z
  .object({
    conversationId: locationId,
    messageId: locationId,
    toolCallId: locationId,
  })
  .strict();

const fingerprint = (data: string) => 'sha256:' + createHash('sha256').update(data).digest('hex');

function decisionFingerprint(evaluation: MCPApprovalEvaluation): string {
  const json = JSON.stringify(
    {
      ...evaluation,
      findings: evaluation.findings.map((item) => {
        const confidence = Buffer.alloc(8);
        confidence.writeDoubleBE(item.finding.confidence);
        return { ...item, finding: { ...item.finding, confidence: confidence.toString('hex') } };
      }),
    },
    (_key, value) =>
      value != null && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
  );
  const ascii = json.replace(
    /[\x7f-\uffff]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return fingerprint(ascii);
}

function approvalTenant(user: IUser): string {
  const tenant = getGovernedMCPTenant(user) ?? process.env.PILOT_TENANT_ID;
  if (tenant == null || !id.safeParse(tenant).success) {
    throw new Error('MCP approval tenant unavailable');
  }
  return tenant;
}

const locationKey = (user: IUser, location: MCPApprovalLocation) =>
  JSON.stringify([
    approvalTenant(user),
    user.id,
    user.openidId,
    user.openidIssuer,
    location.conversationId,
    location.messageId,
    location.toolCallId,
  ]);

function displayLocationKey(user: IUser, location: MCPApprovalLocation): string | undefined {
  try {
    return locationKey(user, location);
  } catch {
    return;
  }
}

export function forgetMCPApprovalOutcome(
  user: IUser,
  location: MCPApprovalLocation,
  runId: string,
): void {
  const key = displayLocationKey(user, location);
  if (key && outcomes.get(key)?.runId === runId) forgetOutcome(key);
}

export function retainMCPApprovalOutcome(
  user: IUser,
  path: MCPApprovalPath,
  outcome: MCPApprovalOutcomeView,
): void {
  if (!path.location) return;
  const key = displayLocationKey(user, path.location);
  if (key && !byLocation.has(key) && !outcomes.has(key)) {
    retainOutcome(key, path.runId, outcome);
  }
}

function getTool(target: DeliveryTarget): ToolReceiver {
  return target.stage === 'MCP_ARGUMENTS' ? target.receiver : target.source_tool;
}

async function gateway(
  user: IUser,
  groupIds: string[],
  input: object,
  resolve = false,
): Promise<object> {
  const base = process.env.GOVERNANCE_API_BASE_URL;
  const credential = process.env.LIBRECHAT_SERVICE_CREDENTIAL;
  if (!base || !credential || !user.openidIssuer || !user.openidId) {
    throw new Error('MCP approval service unavailable');
  }
  const url = new URL(base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/\/v1\/?$/.test(url.pathname)
  ) {
    throw new Error('MCP approval service unavailable');
  }
  url.pathname = url.pathname.replace(
    /\/v1\/?$/,
    '/api/v1/internal/mcp-approvals' + (resolve ? '/resolve' : ''),
  );
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${credential}`,
      'Content-Type': 'application/json',
      'X-LibreChat-User-ID': user.id,
      'X-LibreChat-Group-IDs': JSON.stringify(groupIds),
      'X-LibreChat-User-Issuer': user.openidIssuer,
      'X-LibreChat-User-Subject': user.openidId,
    },
    signal: AbortSignal.timeout(5000),
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error('MCP approval service unavailable');
  return response.json();
}

const invalid = (approval_id: string): MCPApprovalResolution => ({
  approval_id,
  status: 'INVALID',
});

async function sendResolution(
  entry: WaitingApproval,
  user: IUser,
  resolution: MCPApprovalResolutionRequest,
  groupIds: string[],
): Promise<MCPApprovalResolution> {
  const response = resolutionSchema.parse(
    await gateway(
      user,
      groupIds,
      {
        binding: entry.binding,
        resolution,
      },
      true,
    ),
  );
  if (
    response.approval_id !== resolution.approval_id ||
    (response.status !== 'INVALID' && response.stage !== entry.view.stage)
  ) {
    return invalid(resolution.approval_id);
  }
  return response;
}

/** Hold the continuation in the executing process. A restart cannot recover or replay it. */
export async function awaitMCPApproval({
  user,
  path,
  callId,
  evaluation,
  payload,
  identity,
  signal,
  groupIds,
}: ApprovalOperation): Promise<{
  resolution: MCPApprovalResolution | MCPUnsupportedApproval;
  expiresAt?: number;
}> {
  const { target, confirmation } = evaluation;
  if (!path || (path.location && !mcpApprovalLocationSchema.safeParse(path.location).success)) {
    return { resolution: { status: 'UNSUPPORTED', stage: target.stage, confirmation } };
  }
  signal?.throwIfAborted();
  const key = path.location ? locationKey(user, path.location) : undefined;
  if (active.size >= maxWaiting || (key && byLocation.has(key))) {
    return { resolution: invalid(callId) };
  }
  const binding: ApprovalBinding = {
    actor: { tenant_id: approvalTenant(user), user_id: user.id },
    operation_id: randomUUID(),
    policy: evaluation.policy,
    target,
    call: { conversation_id: path.conversationId, run_id: path.runId, call_id: callId },
    payload_fingerprint: fingerprint(payload),
    decision_fingerprint: decisionFingerprint(evaluation),
    action: evaluation.action,
  };
  const pending = pendingSchema.parse(
    await gateway(user, groupIds, {
      binding,
      evaluation,
      confirmation_supported: true,
    }),
  );
  if (
    pending.stage !== target.stage ||
    pending.confirmation.reasons.length !== confirmation.reasons.length ||
    !confirmation.reasons.every((reason) => pending.confirmation.reasons.includes(reason))
  ) {
    return { resolution: invalid(callId) };
  }
  const view: MCPApprovalView = {
    ...pending,
    ...identity,
    ...(target.stage === 'MCP_RESULT' && { model: target.receiver }),
    payload,
  };
  const { promise, resolve } = Promise.withResolvers<MCPApprovalResolution>();
  let settled = false;
  const entry: WaitingApproval = {
    user,
    binding,
    path,
    view,
    signal,
    groupIds,
    settle: (resolution) => {
      settled = true;
      if (key && byLocation.get(key) === entry && resolution.status !== 'APPROVED') {
        retainOutcome(key, path.runId, { status: resolution.status, stage: pending.stage });
      }
      path.onResolution?.(resolution);
      resolve(resolution);
    },
    cancel: () => end('CANCELLED'),
    expire: () => end('EXPIRED'),
    resolving: false,
  };
  const end = (status: 'EXPIRED' | 'CANCELLED') => {
    if (settled) return;
    if (status === 'CANCELLED') {
      const oldest = cancelled.keys().next().value;
      if (cancelled.size >= maxWaiting && oldest) cancelled.delete(oldest);
      const expiresAt = pending.expires_at * 1000;
      cancelled.set(pending.approval_id, {
        owner: {
          id: user.id,
          tenantId: binding.actor.tenant_id,
          openidId: user.openidId,
          openidIssuer: user.openidIssuer,
        },
        tokenHash: tokenHash(pending.token),
        stage: pending.stage,
        expiresAt,
      });
    }
    entry.settle({ approval_id: pending.approval_id, stage: target.stage, status });
    void sendResolution(
      entry,
      user,
      {
        approval_id: pending.approval_id,
        token: pending.token,
        decision: 'CANCEL',
      },
      groupIds,
    ).catch(() => {});
  };
  const onAbort = entry.cancel;
  let timer: NodeJS.Timeout | undefined;
  try {
    if (
      !(await isAvailable(path, signal)) ||
      signal?.aborted ||
      (key && byLocation.has(key)) ||
      active.size >= maxWaiting
    ) {
      onAbort();
      return { resolution: await promise };
    }
    active.set(pending.approval_id, entry);
    if (key) {
      forgetOutcome(key);
      byLocation.set(key, entry);
    }
    const remaining = pending.expires_at * 1000 - Date.now();
    if (remaining <= 0) {
      entry.expire();
      return { resolution: await promise };
    }
    timer = setTimeout(entry.expire, remaining);
    signal?.addEventListener('abort', onAbort, { once: true });
    path.onPending?.(view);
    return { resolution: await promise, expiresAt: pending.expires_at * 1000 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    active.delete(pending.approval_id);
    if (key && byLocation.get(key) === entry) byLocation.delete(key);
  }
}

export async function getPendingMCPApproval(
  user: IUser,
  location: MCPApprovalLocation,
): Promise<MCPApprovalLookup> {
  const key = locationKey(user, location);
  const entry = byLocation.get(key);
  if (entry && active.get(entry.view.approval_id) === entry) {
    const available = await isAvailable(entry.path, entry.signal);
    if (!available || entry.signal?.aborted) {
      entry.cancel();
    } else if (entry.view.expires_at * 1000 <= Date.now()) {
      entry.expire();
    } else if (active.get(entry.view.approval_id) === entry && !outcomes.has(key)) {
      return { approval: entry.view };
    }
  }
  const outcome = outcomes.get(key)?.outcome;
  return { approval: null, ...(outcome && { outcome }) };
}

/** Only the live continuation can consume the verified decision and resume execution. */
export async function resolveMCPApproval(
  user: IUser,
  request: MCPApprovalResolutionRequest,
): Promise<{ resolution: MCPApprovalResolution; result?: Promise<FormattedToolResponse> }> {
  const entry = active.get(request.approval_id);
  const terminal = () => ({
    resolution: takeCancellation(user, request) ?? invalid(request.approval_id),
  });
  if (
    !entry ||
    entry.resolving ||
    entry.binding.actor.user_id !== user.id ||
    entry.binding.actor.tenant_id !== approvalTenant(user) ||
    entry.user.openidId !== user.openidId ||
    entry.user.openidIssuer !== user.openidIssuer
  ) {
    return terminal();
  }
  const expected = Buffer.from(entry.view.token);
  const submitted = Buffer.from(request.token);
  if (expected.length !== submitted.length || !timingSafeEqual(expected, submitted))
    return terminal();
  entry.resolving = true;
  let resolution: MCPApprovalResolution;
  try {
    if (!(await isAvailable(entry.path, entry.signal))) {
      entry.cancel();
      return terminal();
    }
    const tool = getTool(entry.binding.target);
    const groupIds =
      request.decision === 'APPROVE'
        ? (
            await loadGovernedMCPAccess(user, entry.signal, {
              connectionId: tool.connection_id,
              toolId: tool.tool_id,
            })
          ).groupIds
        : entry.groupIds;
    if (!(await isAvailable(entry.path, entry.signal)) || entry.signal?.aborted) {
      entry.cancel();
      return terminal();
    }
    if (active.get(request.approval_id) !== entry) return terminal();
    resolution = await sendResolution(entry, user, request, groupIds);
  } catch {
    resolution = invalid(request.approval_id);
  }
  if (!(await isAvailable(entry.path, entry.signal)) || entry.signal?.aborted) {
    entry.cancel();
    return terminal();
  }
  if (active.get(request.approval_id) !== entry) {
    return terminal();
  }
  entry.settle(resolution);
  return {
    resolution,
    ...(resolution.status === 'APPROVED' && { result: entry.path.directResult }),
  };
}
