import { z } from 'zod';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { isDeepStrictEqual } from 'node:util';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { MCPApprovalReason, MCPResultSource } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { MCPApprovalEvaluation, ToolReceiver } from './approvals';
import { mcpArgumentSchemaDialect } from './definitions';

type Payload = { call_id: string } & (
  | { stage: 'MCP_ARGUMENTS'; receiver: ToolReceiver; arguments: object }
  | { stage: 'MCP_RESULT'; source_tool: ToolReceiver; model: string; result: object }
);

const tool = z
  .object({
    kind: z.literal('MCP_TOOL'),
    connection_id: z.string(),
    tool_id: z.string(),
    connection_fingerprint: z.string(),
    tool_fingerprint: z.string(),
  })
  .strict();

const target = z.discriminatedUnion('stage', [
  z.object({ stage: z.literal('MCP_ARGUMENTS'), receiver: tool }).strict(),
  z
    .object({
      stage: z.literal('MCP_RESULT'),
      source_tool: tool,
      receiver: z
        .object({
          kind: z.literal('MODEL'),
          model_id: z.string(),
          tier: z.enum(['S1', 'S2']),
        })
        .strict(),
    })
    .strict(),
]);

const action = z.enum(['ALLOW', 'WARN', 'MASK', 'BLOCK']);
const granted = z
  .object({
    policy: z.object({ id: z.string().uuid(), version: z.number().int().positive() }).strict(),
    target,
    access: z.object({ status: z.literal('GRANTED') }).strict(),
    action: z.enum(['ALLOW', 'WARN', 'MASK']),
    findings: z.array(
      z
        .object({
          finding: z
            .object({
              finding_id: z.string().uuid(),
              location: z.string(),
              category: z.string(),
              start: z.number().int().nonnegative(),
              end: z.number().int().positive(),
              confidence: z.number().min(0).max(1),
              source: z.string(),
            })
            .strict(),
          effect: z.union([
            z.object({ action: z.literal('MASK'), replacement: z.string() }).strict(),
            z.object({ action: action.exclude(['MASK']) }).strict(),
          ]),
          provenance: z.union([
            z
              .object({
                source: z.literal('RULE'),
                category: z.string(),
                rule_id: z.string().uuid(),
                display_id: z.string(),
              })
              .strict(),
            z
              .object({
                source: z.enum(['CATEGORY_DEFAULT', 'UNCONFIGURED_CATEGORY']),
                category: z.string(),
              })
              .strict(),
          ]),
        })
        .strict(),
    ),
    confirmation: z.discriminatedUnion('required', [
      z.object({ required: z.literal(false) }).strict(),
      z
        .object({
          required: z.literal(true),
          reasons: z.array(z.enum(['TOOL_CONFIRMATION', 'DATA_PROTECTION_WARN'])).nonempty(),
        })
        .strict(),
    ]),
  })
  .strict();

const decision = z.union([
  z
    .object({
      evaluation: granted,
      governed: z.custom<Record<string, unknown>>(
        (value) => value != null && typeof value === 'object' && !Array.isArray(value),
      ),
    })
    .strict(),
  z.object({ evaluation: z.object({ action: z.literal('BLOCK') }), governed: z.null() }).strict(),
]);

export function requiresMCPApproval(
  evaluation: z.infer<typeof granted>,
): evaluation is z.infer<typeof granted> & MCPApprovalEvaluation {
  return evaluation.confirmation.required;
}

export async function protectGovernedMCP(
  user: IUser,
  groupIds: string[],
  payload: Payload,
  signal?: AbortSignal,
) {
  if (payload.stage === 'MCP_ARGUMENTS' && hasUninspectableNumber(payload.arguments)) {
    throw new Error('MCP data protection is unavailable');
  }
  const base = process.env.GOVERNANCE_API_BASE_URL;
  const credential = process.env.LIBRECHAT_SERVICE_CREDENTIAL;
  if (!base || !credential) throw new Error('MCP data protection is unavailable');
  const url = new URL(base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/\/v1\/?$/.test(url.pathname)
  ) {
    throw new Error('MCP data protection is unavailable');
  }
  url.pathname = url.pathname.replace(/\/v1\/?$/, '/api/v1/internal/mcp-protection');
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: {
      Authorization: `Bearer ${credential}`,
      'Content-Type': 'application/json',
      'X-LibreChat-User-ID': user.id,
      'X-LibreChat-Group-IDs': JSON.stringify(groupIds),
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error('MCP data protection is unavailable');
  const checked = decision.parse(await response.json());
  if (checked.governed === null) return null;
  const { target: receiver, findings, confirmation, action } = checked.evaluation;
  const matches =
    receiver.stage === 'MCP_ARGUMENTS'
      ? payload.stage === 'MCP_ARGUMENTS' && isDeepStrictEqual(receiver.receiver, payload.receiver)
      : payload.stage === 'MCP_RESULT' &&
        isDeepStrictEqual(receiver.source_tool, payload.source_tool) &&
        receiver.receiver.model_id === payload.model;
  const warn = findings.some((finding) => finding.effect.action === 'WARN');
  const mask = findings.some((finding) => finding.effect.action === 'MASK');
  const reasons: MCPApprovalReason[] = confirmation.required ? confirmation.reasons : [];
  let expectedAction = 'ALLOW';
  if (mask) expectedAction = 'MASK';
  else if (warn) expectedAction = 'WARN';
  if (
    !matches ||
    findings.some((finding) => finding.effect.action === 'BLOCK') ||
    action !== expectedAction ||
    warn !== reasons.includes('DATA_PROTECTION_WARN') ||
    (receiver.stage === 'MCP_RESULT' && reasons.includes('TOOL_CONFIRMATION'))
  ) {
    throw new Error('MCP data protection decision does not match the delivery');
  }
  return checked;
}

export function sameMCPProtection(
  before: NonNullable<Awaited<ReturnType<typeof protectGovernedMCP>>>,
  after: NonNullable<Awaited<ReturnType<typeof protectGovernedMCP>>>,
): boolean {
  return isDeepStrictEqual(before, after);
}

export function validMCPArguments(schema: Tool['inputSchema'], args: object): boolean {
  try {
    const dialect = mcpArgumentSchemaDialect(schema);
    if (!dialect) return false;
    const options = {
      strict: false,
      ownProperties: true,
      addUsedSchema: false,
      logger: false as const,
    };
    const ajv =
      dialect === 'draft-07'
        ? new Ajv({ ...options, ignoreKeywordsWithRef: true })
        : new Ajv2020(options);
    addFormats(ajv);
    const { $schema: _dialect, ...definition } = schema;
    return ajv.compile(definition)(args) === true;
  } catch {
    return false;
  }
}

export function hasUninspectableNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    // JSON serialization can discard non-finite values and the SDK can round large integers.
    return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
  }
  return (
    value != null && typeof value === 'object' && Object.values(value).some(hasUninspectableNumber)
  );
}

export function inspectableMCPResult(result: CallToolResult) {
  const content = [];
  for (const item of result.content) {
    if (item.type === 'text') {
      content.push({ type: 'text', text: item.text });
    } else if (item.type === 'resource' && 'text' in item.resource) {
      const { uri, mimeType, text } = item.resource;
      content.push({ type: 'resource', resource: { uri, mimeType, text } });
    } else if (item.type === 'resource_link') {
      const { uri, mimeType, name, title, description } = item;
      content.push({ type: 'resource_link', uri, mimeType, name, title, description });
    } else {
      return undefined;
    }
  }
  return {
    content,
    ...(result.structuredContent && { structuredContent: result.structuredContent }),
  };
}

export function mcpResultPayload(
  output: string,
  format: MCPResultSource['format'],
): object | undefined {
  if (format === 'text') return { content: [{ type: 'text', text: output }] };
  if (format === 'json') {
    const parsed: unknown = JSON.parse(output);
    if (
      parsed != null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      !hasUninspectableNumber(parsed)
    ) {
      return parsed;
    }
  }
}
