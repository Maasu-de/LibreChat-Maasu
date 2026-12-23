import { Constants, isEphemeralAgentId } from 'librechat-data-provider';
import type { IUser, IMessage } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { RequestHandler, Response } from 'express';
import type { ServerRequest } from '~/types/http';
import type { MCPHistoryResult } from './results';
import {
  GOVERNANCE_ENDPOINT,
  isGovernancePilotEnabled,
  isGovernanceMCPExecutionEnabled,
  isGovernanceAttachmentsEnabled,
} from './mode';
import { isGovernanceAgentConfiguration } from './agents';
import { isGovernanceMCPApi } from './mcp';
import { checkMCPHistory } from './results';
import { isTerminalMCPCall } from 'librechat-data-provider';

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type Submission = { [key: string]: JsonValue };

const restrictedTurnFields = new Set([
  'editedContent',
  'isContinued',
  'isRegenerate',
  'isEdited',
  'editedMessageId',
]);
const identityOverrides = new Set([
  'overrideConvoId',
  'overrideUserMessageId',
  'overrideParentMessageId',
]);

const restrictedFields = new Set([
  'files',
  'attachments',
  'tools',
  'tool_resources',
  'tool_calls',
  'functions',
  'assistant_id',
  'useResponsesApi',
  'disableStreaming',
  'web_search',
  'file_search',
  'execute_code',
  'mcp',
  'artifacts',
  'skills',
  'manualSkills',
  'skill_ids',
  'subagents',
  'baseURL',
  'baseUrl',
  'reverseProxyUrl',
  'apiKey',
  'headers',
  'summarize',
  'content',
  'messages',
]);
const agentFields = new Set(['tool_options', 'capabilities', 'agent_ids', 'edges', 'actions']);

function populated(value: JsonValue): boolean {
  return (
    value != null && value !== false && value !== '' && (!Array.isArray(value) || value.length > 0)
  );
}

function hasUnsupportedSettings(body: Submission, agentChat = false, allowMcp = false): boolean {
  return Object.entries(body).some(([key, value]) => {
    if (key === 'files' && isGovernanceAttachmentsEnabled()) {
      return false;
    }
    if (
      key === 'ephemeralAgent' &&
      allowMcp &&
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const { mcp, ...settings } = value;
      return (
        (mcp != null &&
          (!Array.isArray(mcp) ||
            !mcp.every((name) => typeof name === 'string' && name.length > 0))) ||
        hasUnsupportedSettings(settings, agentChat)
      );
    }
    if (key === 'addedConvo' && agentChat && value != null) {
      return true;
    }
    if (
      key === 'addedConvo' &&
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      /** A saved conversation's `messages` are message ID references, not submitted content. */
      const { messages: _messages, ...settings } = value;
      return hasUnsupportedSettings(settings);
    }
    if (restrictedFields.has(key) && populated(value)) {
      return true;
    }
    if (restrictedTurnFields.has(key) && (Array.isArray(value) || populated(value))) {
      return true;
    }
    if (identityOverrides.has(key) && value != null) {
      return true;
    }
    if (agentChat && agentFields.has(key) && populated(value)) {
      return typeof value !== 'object' || value == null || Object.keys(value).length > 0;
    }
    if (
      (key === 'provider' || (key === 'endpoint' && !(agentChat && value === 'agents'))) &&
      value != null &&
      value !== GOVERNANCE_ENDPOINT
    ) {
      return true;
    }
    if (key === 'endpointType' && value != null && value !== (agentChat ? 'agents' : 'custom')) {
      return true;
    }
    if (
      key === 'agent_id' &&
      value != null &&
      (typeof value !== 'string' || (!agentChat && !isEphemeralAgentId(value)))
    ) {
      return true;
    }
    return (
      value != null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      hasUnsupportedSettings(value, agentChat)
    );
  });
}

function deny(res: Response): void {
  res.status(403).json({
    type: 'governance_feature_unsupported',
    message:
      'This feature is unavailable in the governed text-only pilot. Start a new gateway chat.',
  });
}

export function isGovernanceMCPApprovalRoute(method: string, path: string): boolean {
  if (!isGovernancePilotEnabled() || !isGovernanceMCPExecutionEnabled()) return false;
  let normalized: string;
  try {
    normalized = decodeURIComponent(path).replace(/\/+$/, '').toLowerCase();
  } catch {
    return false;
  }
  return (
    (method === 'POST' &&
      (/^\/agents\/tools\/mcp:[a-f0-9]{24}:[a-f0-9]{64}\/call$/.test(normalized) ||
        normalized === '/agents/tools/mcp-approvals/resolve')) ||
    (method === 'GET' && normalized === '/agents/tools/mcp-approvals/pending')
  );
}

/** Mounted before feature routers, including API-key-authenticated agent APIs. */
export const enforceGovernancePilot: RequestHandler = (req, res, next) => {
  if (!isGovernancePilotEnabled()) {
    next();
    return;
  }
  let path: string;
  try {
    path = decodeURIComponent(req.path).replace(/\/+$/, '').toLowerCase();
  } catch {
    deny(res);
    return;
  }
  if (path.startsWith('/admin/')) {
    const allowed =
      /^\/admin\/oauth\/openid(?:\/|$)/.test(path) ||
      ['/admin/oauth/refresh', '/admin/oauth/exchange', '/admin/verify'].includes(path) ||
      /^\/admin\/groups(?:\/|$)/.test(path);
    if (!allowed) {
      deny(res);
      return;
    }
  }
  if (isGovernanceMCPApi(req.method, path)) {
    next();
    return;
  }
  if (isGovernanceMCPApprovalRoute(req.method, req.path)) {
    next();
    return;
  }
  const readOnly = req.method === 'GET' || req.method === 'HEAD';
  if (readOnly && (path === '/agents/categories' || path === '/agents/tools/mcp')) {
    next();
    return;
  }
  if (req.method === 'POST' && /^\/agents\/agent_[\w-]+\/revert$/.test(path)) {
    const body: Submission = req.body;
    if (
      body &&
      !Array.isArray(body) &&
      Object.keys(body).length === 1 &&
      typeof body.version_index === 'number' &&
      Number.isSafeInteger(body.version_index) &&
      body.version_index >= 0
    ) {
      next();
      return;
    }
    deny(res);
    return;
  }
  const chat = '/agents/chat';
  if (path.startsWith(`${chat}/`) || path === chat) {
    if (
      (readOnly && /^\/agents\/chat\/(active|status\/[^/]+|stream\/[^/]+)$/.test(path)) ||
      (req.method === 'POST' && path === `${chat}/abort`)
    ) {
      next();
      return;
    }
    const body: Submission = req.body;
    const { conversationId, parentMessageId } = body ?? {};
    const newConversation = !conversationId || conversationId === Constants.NEW_CONVO;
    const selection = req.body?.ephemeralAgent?.mcp;
    if (
      req.method === 'POST' &&
      path === `${chat}/${GOVERNANCE_ENDPOINT.toLowerCase()}` &&
      body?.addedConvo != null &&
      Array.isArray(selection) &&
      selection.length > 0
    ) {
      res.status(403).json({
        type: 'governance_mcp_comparison_tools_selected',
        message: 'Deselect MCP connections before sending a comparison.',
      });
      return;
    }
    const agentChat =
      (path === chat || path === `${chat}/agents`) &&
      body?.endpoint === 'agents' &&
      typeof body.agent_id === 'string' &&
      /^agent_[\w-]+$/.test(body.agent_id);
    if (
      req.method !== 'POST' ||
      (!agentChat && path !== `${chat}/${GOVERNANCE_ENDPOINT.toLowerCase()}`) ||
      !body ||
      Array.isArray(body) ||
      (conversationId != null && typeof conversationId !== 'string') ||
      (parentMessageId != null && (typeof parentMessageId !== 'string' || !parentMessageId)) ||
      (newConversation && parentMessageId != null && parentMessageId !== Constants.NO_PARENT) ||
      (!agentChat && body.endpoint !== GOVERNANCE_ENDPOINT) ||
      typeof body.text !== 'string' ||
      !body.text.trim() ||
      hasUnsupportedSettings(
        body,
        agentChat,
        isGovernanceMCPExecutionEnabled() &&
          !agentChat &&
          body.addedConvo == null &&
          body.dlpReviewId == null,
      )
    ) {
      deny(res);
      return;
    }
    next();
    return;
  }
  if (path === '/agents' || /^\/agents\/agent_[\w-]+(?:\/expanded)?$/.test(path)) {
    if (
      readOnly ||
      (req.method === 'DELETE' && path !== '/agents' && !path.endsWith('/expanded'))
    ) {
      next();
      return;
    }
    const body: Submission = req.body;
    if (
      ((req.method === 'POST' &&
        path === '/agents' &&
        body?.provider === GOVERNANCE_ENDPOINT &&
        typeof body.model === 'string' &&
        body.model) ||
        (req.method === 'PATCH' && path !== '/agents' && !path.endsWith('/expanded'))) &&
      body &&
      !Array.isArray(body) &&
      isGovernanceAgentConfiguration(body)
    ) {
      next();
      return;
    }
    deny(res);
    return;
  }
  if (
    /^\/(agents|assistants|actions|keys|api-keys|mcp|memories|skills|presets|chat)(\/|$)/.test(
      path,
    ) ||
    /^\/permissions\/mcpserver(?:\/|$)/.test(path) ||
    (/^\/user\/(plugins|settings\/skills\/active)$/.test(path) && !readOnly) ||
    (/^\/admin\/(config|skills)(\/|$)/.test(path) && !readOnly) ||
    (/^\/files(\/|$)/.test(path) && !readOnly && !isGovernanceAttachmentsEnabled()) ||
    (/^\/files\/speech(\/|$)/.test(path) && path !== '/files/speech/config') ||
    /^\/convos\/import(\/|$)/.test(path) ||
    // Titles are generated server-side through the governed endpoint; this
    // read-only route only returns the cached title for the user's own chat.
    (/^\/convos\/gen_title(\/|$)/.test(path) && req.method !== 'GET') ||
    (/^\/messages(\/|$)/.test(path) &&
      !readOnly &&
      req.method !== 'DELETE' &&
      !path.endsWith('/feedback'))
  ) {
    deny(res);
    return;
  }
  next();
};

type HistoryMessage = Pick<
  IMessage,
  'messageId' | 'parentMessageId' | 'text' | 'content' | 'files' | 'attachments'
>;

function isGovernanceTextMessage(message: HistoryMessage): boolean {
  return (
    (!message.files?.length || isGovernanceAttachmentsEnabled()) &&
    !message.attachments?.length &&
    (!message.content?.length ||
      message.content.every(
        (part) =>
          part != null && typeof part === 'object' && 'type' in part && part.type === 'text',
      ))
  );
}

function findUnsupportedHistory(
  messages: HistoryMessage[],
  parentMessageId?: string | null,
  results?: MCPHistoryResult[],
): 'tool_result' | 'unsupported' | undefined {
  if (!parentMessageId || parentMessageId === Constants.NO_PARENT) {
    return;
  }
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const visited = new Set<string>();
  let currentId: string | null | undefined = parentMessageId;
  while (currentId && currentId !== Constants.NO_PARENT) {
    if (visited.has(currentId)) {
      return 'unsupported';
    }
    const message = byId.get(currentId);
    if (!message) return 'unsupported';
    if (!isGovernanceTextMessage(message)) {
      const content = message.content as Agents.MessageContentComplex[] | undefined;
      const calls = content?.flatMap((part) =>
        part?.type === 'tool_call' ? [part.tool_call] : [],
      );
      if (!calls?.length) return 'unsupported';
      if (!results) return 'tool_result';
      if (
        (message.files?.length && !isGovernanceAttachmentsEnabled()) ||
        message.attachments?.length ||
        content?.some((part) => part?.type !== 'tool_call' && part?.type !== 'text')
      )
        return 'unsupported';
      for (const call of calls.reverse()) {
        const operation = call?.governedMCP;
        if (!operation || !isTerminalMCPCall(operation.status)) return 'tool_result';
        if (operation.status !== 'SUCCEEDED') continue;
        if (
          !operation.resultSource ||
          operation.resultSource.format === 'unsupported' ||
          typeof call.output !== 'string'
        )
          return 'tool_result';
        results.push({
          operationId: operation.operationId,
          source: operation.resultSource,
          output: call.output,
        });
      }
    }
    visited.add(currentId);
    currentId = message.parentMessageId;
  }
}

export function isGovernanceTextHistory(
  messages: HistoryMessage[],
  parentMessageId?: string | null,
): boolean {
  return findUnsupportedHistory(messages, parentMessageId) == null;
}

/** Check saved content before initialization can reload files or retrieve tool resources. */
export function createGovernanceHistoryGuard(
  getMessages: (
    filter: { conversationId: string; user: string },
    select: string,
  ) => Promise<HistoryMessage[]>,
): RequestHandler {
  return async (req, res, next) => {
    if (
      !isGovernancePilotEnabled() ||
      !req.body.conversationId ||
      req.body.conversationId === 'new'
    ) {
      next();
      return;
    }
    const request = req as ServerRequest;
    const denyResults = () =>
      res.status(403).json({
        type: 'governance_mcp_history_unavailable',
        message:
          'Saved tool results cannot be verified for the selected models. Start a new chat or comparison.',
      });
    try {
      const messages = await getMessages(
        { conversationId: req.body.conversationId, user: (req.user as IUser).id },
        'messageId parentMessageId text content files attachments',
      );
      const results = isGovernanceMCPExecutionEnabled() ? [] : undefined;
      const unsupported = findUnsupportedHistory(messages, req.body.parentMessageId, results);
      if (unsupported === 'tool_result') {
        denyResults();
        return;
      }
      if (unsupported) {
        deny(res);
        return;
      }
      if (results) {
        request.governanceMCPHistory = results.reverse();
        if (results.length && request.body.addedConvo) {
          const models = [request.body.model, request.body.addedConvo.model];
          if (models.some((model) => typeof model !== 'string' || !model)) {
            denyResults();
            return;
          }
          const checked = await Promise.all(
            [...new Set(models as string[])].map(
              async (model) => [model, await checkMCPHistory(request, model)] as const,
            ),
          ).catch(() => undefined);
          const decisions = checked?.flatMap(([, history]) =>
            history.map(({ decision }) => decision),
          );
          const first = decisions?.[0];
          if (
            !checked ||
            first?.status !== 'AUTHORIZED' ||
            decisions?.some(
              (decision) =>
                decision.status !== 'AUTHORIZED' ||
                decision.policy.id !== first.policy.id ||
                decision.policy.version !== first.policy.version ||
                JSON.stringify(decision.groupIds) !== JSON.stringify(first.groupIds),
            )
          ) {
            denyResults();
            return;
          }
          request.governanceMCPComparedHistory = new Map(checked);
        }
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
