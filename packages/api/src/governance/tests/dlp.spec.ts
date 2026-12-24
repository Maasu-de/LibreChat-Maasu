import { randomUUID } from 'crypto';
import { Providers, initializeModel } from '@librechat/agents';
import { HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  ContentTypes,
  ErrorTypes,
  ViolationTypes,
  GOVERNANCE_ENDPOINT,
  GOVERNANCE_DLP_TEXT_LOCATION,
} from 'librechat-data-provider';
import type { ValidateAgentModelParams } from '~/agents/validation';
import type {
  TConversation,
  TEditedContent,
  TEphemeralAgent,
  GovernanceDecision,
  GovernanceFinding,
} from 'librechat-data-provider';
import type {
  GovernanceFetch,
  GovernanceChatMessage,
  GovernanceSubmissionBody,
  GovernanceChatCompletionRequest,
} from '../dlp';
import type { ServerRequest } from '~/types/http';
import type { GovernedTool } from '../tools';
import {
  onDlpSent,
  isDlpUnsent,
  hasSelectedTools,
  getDlpSideCallFetch,
  isPlainTextSubmission,
  createRequestDlpFetch,
  createGovernanceAttributionFetch,
  isGovernanceGatewayUrl,
  getRetryableDlpReviewId,
  createGovernanceDlpFetch,
  prepareGovernanceAgentRun,
} from '../dlp';
import { getReviewStore } from '../review';
import { validateAgentModel } from '~/agents/validation';
import { getOpenAIConfig } from '~/endpoints/openai/config';

const environmentKeys = [
  'GOVERNANCE_API_BASE_URL',
  'LIBRECHAT_SERVICE_CREDENTIAL',
  'GOVERNANCE_DLP_ENABLED',
  'GOVERNANCE_PILOT_ENABLED',
  'GOVERNANCE_ATTACHMENTS_ENABLED',
] as const;

const originalEnvironment = new Map<string, string | undefined>(
  environmentKeys.map((key): [string, string | undefined] => [key, process.env[key]]),
);

beforeEach(() => {
  process.env.GOVERNANCE_API_BASE_URL = 'http://governance.test/v1';
  process.env.LIBRECHAT_SERVICE_CREDENTIAL = 'server-only-credential';
  delete process.env.GOVERNANCE_DLP_ENABLED;
  delete process.env.GOVERNANCE_PILOT_ENABLED;
  delete process.env.GOVERNANCE_ATTACHMENTS_ENABLED;
});

afterAll(() => {
  for (const key of environmentKeys) {
    const value = originalEnvironment.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe('Governance DLP', () => {
  it.each([
    ['http://governance.test/v1', 'http://governance.test/v1/', true],
    ['http://governance.test/v1', 'http://other.test/v1', false],
    ['http://governance.test/v2', 'http://governance.test/v1', false],
  ])('matches completion base URL %s against configured %s', (baseURL, configured, expected) => {
    process.env.GOVERNANCE_API_BASE_URL = configured;
    expect(isGovernanceGatewayUrl(baseURL)).toBe(expected);
  });

  it('fails closed when DLP is enabled for the configured gateway without a service credential', () => {
    process.env.GOVERNANCE_DLP_ENABLED = 'true';
    delete process.env.LIBRECHAT_SERVICE_CREDENTIAL;

    expect(() => isGovernanceGatewayUrl('http://governance.test/v1')).toThrow(
      'The message could not be checked against the data loss prevention policy.',
    );
  });

  it('forwards the text-only request to the DLP completions API without consuming the stream', async () => {
    const upstreamResponse = new Response('stream remains intact');
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => upstreamResponse,
    );
    const governedFetch = createGovernanceDlpFetch({
      userId: 'user-123',
      fetch: upstreamFetch,
    });

    const result = await governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'sensitive text' }],
        stream: true,
        temperature: 0.4,
        user: 'user-123',
        stream_options: { include_usage: true },
        top_p: 0.8,
        frequency_penalty: 0.2,
        presence_penalty: -0.1,
        max_tokens: 512,
      }),
    });

    const headers = new Headers(upstreamFetch.mock.calls[0]?.[1]?.headers);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(headers.get('X-LibreChat-User-ID')).toBe('user-123');
    expect(upstreamFetch.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'sensitive text' }],
        stream: true,
        temperature: 0.4,
      }),
    );
    expect(result).toBe(upstreamResponse);
  });

  it.each(['company-assistant', 'gemini-3.6-flash', 'gemini-2.5-flash'])(
    'leaves routed-model parameter enforcement to the gateway for %s',
    async (model) => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'true';
      const upstreamFetch = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
          new Response('ok'),
      );
      const req = {
        body: { endpoint: 'agents', agent_id: 'agent_test' },
        user: { id: 'user-123' },
      } as ServerRequest;
      const governedFetch = createRequestDlpFetch(req, upstreamFetch, false);
      const request = {
        model,
        messages: [{ role: 'user', content: 'Hello' }],
        stream: true,
        temperature: 0.4,
        top_p: 0.8,
        frequency_penalty: 0.2,
        presence_penalty: -0.1,
        max_tokens: 512,
      };

      await governedFetch('http://governance.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(request),
      });

      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual(request);
    },
  );

  it.each([undefined, 'false', 'true'])(
    'preserves classic-chat filtering with pilot %s',
    async (enabled) => {
      if (enabled !== undefined) {
        process.env.GOVERNANCE_PILOT_ENABLED = enabled;
      }
      const upstreamFetch = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
          new Response('ok'),
      );
      const governedFetch = createGovernanceDlpFetch({ userId: 'user-123', fetch: upstreamFetch });
      const request = {
        model: 'gemini-3.6-flash',
        messages: [{ role: 'user', content: 'Hello' }],
        temperature: 0.4,
        top_p: 0.8,
        frequency_penalty: 0.2,
        presence_penalty: -0.1,
        max_tokens: 512,
      };

      await governedFetch('http://governance.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify(request),
      });

      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual({
        model: request.model,
        messages: request.messages,
        temperature: request.temperature,
      });
    },
  );

  it.each([
    { top_p: 1.1 },
    { frequency_penalty: -2.1 },
    { presence_penalty: 'secret text' },
    { max_tokens: 0 },
    { max_completion_tokens: 'secret text' },
  ])(
    'strips unsupported classic-chat parameters %j without validating them',
    async (parameters) => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'true';
      const upstreamFetch = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
          new Response('ok'),
      );
      const governedFetch = createGovernanceDlpFetch({ userId: 'user-123', fetch: upstreamFetch });
      const response = await governedFetch('http://governance.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'gemini-3.6-flash',
          messages: [{ role: 'user', content: 'Hello' }],
          ...parameters,
        }),
      });

      expect(response.status).toBe(200);
      expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual({
        model: 'gemini-3.6-flash',
        messages: [{ role: 'user', content: 'Hello' }],
      });
    },
  );

  it.each([
    ['AI Governance Gateway', undefined],
    ['AI Governance Gateway', Constants.EPHEMERAL_AGENT_ID],
    ['agents', Constants.EPHEMERAL_AGENT_ID],
  ])('keeps %s / %s requests classic despite agent headers', async (endpoint, agent_id) => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response('ok'),
    );
    const req = { body: { endpoint, agent_id }, user: { id: 'user-123' } } as ServerRequest;
    await createRequestDlpFetch(
      req,
      upstreamFetch,
      false,
    )('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'X-LibreChat-Agent-ID': 'agent_test' },
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'Hello' }],
        frequency_penalty: 0,
        max_completion_tokens: 512,
      }),
    });

    expect(req.governanceAgentRequest).toBeUndefined();
    expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'governed-model',
      messages: [{ role: 'user', content: 'Hello' }],
    });
  });

  it.each([undefined, 'false', 'true'])(
    'preserves classic-chat developer-role handling with pilot %s',
    async (enabled) => {
      if (enabled !== undefined) {
        process.env.GOVERNANCE_PILOT_ENABLED = enabled;
      }
      const upstream = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('ok'),
      );
      const messages = [
        { role: 'developer', content: 'Existing classic-chat instructions' },
        { role: 'user', content: 'Hello' },
      ];
      const response = await createGovernanceDlpFetch({ userId: 'user-123', fetch: upstream })(
        'http://governance.test/v1/chat/completions',
        { method: 'POST', body: JSON.stringify({ model: 'governed-model', messages }) },
      );

      if (enabled === 'true') {
        expect(response.status).toBe(400);
        expect(upstream).not.toHaveBeenCalled();
        return;
      }
      expect(response.ok).toBe(true);
      expect(JSON.parse(String(upstream.mock.calls[0]?.[1]?.body)).messages).toEqual(messages);
    },
  );

  it.each([
    { max_tokens: 512 },
    { max_completion_tokens: 512 },
    { max_tokens: 512, max_completion_tokens: 512 },
  ])('normalizes the agent output limit %j', async (parameters) => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response('ok'),
    );
    const req = {
      body: { endpoint: 'agents', agent_id: 'agent_test' },
      user: { id: 'user-123' },
    } as ServerRequest;
    const response = await createRequestDlpFetch(
      req,
      upstreamFetch,
      false,
    )('http://governance.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'Hello' }],
        ...parameters,
      }),
    });

    expect(response.ok).toBe(true);
    expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'governed-model',
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 512,
    });
  });

  it('still rejects an invalid classic-chat temperature', async () => {
    const upstreamFetch = jest.fn();
    const response = await createGovernanceDlpFetch({
      userId: 'user-123',
      fetch: upstreamFetch,
    })('http://governance.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'Hello' }],
        temperature: 'secret text',
      }),
    });

    expect(response.status).toBe(400);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it.each([
    { temperature: 'secret text' },
    { top_p: 'secret text' },
    { top_p: -0.1 },
    { top_p: 1.1 },
    { frequency_penalty: -2.1 },
    { presence_penalty: 2.1 },
    { max_tokens: 0 },
    { max_tokens: 1.5 },
    { max_completion_tokens: 0 },
    { max_completion_tokens: 1.5 },
    { max_completion_tokens: 'secret text' },
    { max_tokens: 512, max_completion_tokens: 1024 },
  ])('rejects invalid numeric model parameters %j before sending', async (parameters) => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    const upstreamFetch = jest.fn();
    const req = {
      body: { endpoint: 'agents', agent_id: 'agent_test' },
      user: { id: 'user-123' },
    } as ServerRequest;
    const governedFetch = createRequestDlpFetch(req, upstreamFetch, false);
    const response = await governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'Hello' }],
        ...parameters,
      }),
    });

    expect(response.status).toBe(400);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('sends the server-resolved group IDs with every governed request', async () => {
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response('ok'),
    );
    const req = {
      body: { text: 'normal text' },
      user: { id: 'user-123' },
      governanceGroupIds: ['group-1', 'group-2'],
    } as unknown as ServerRequest;
    const send = (governedFetch: GovernanceFetch) =>
      governedFetch('http://governance.test/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: 'governed-model',
          messages: [{ role: 'user', content: 'normal text' }],
          stream: true,
        }),
      });

    await send(createRequestDlpFetch(req, upstreamFetch));
    await send(createRequestDlpFetch(req, upstreamFetch, false));
    await send(createGovernanceDlpFetch({ userId: 'user-123', fetch: upstreamFetch }));

    const groupHeaders = upstreamFetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('X-LibreChat-Group-IDs'),
    );
    expect(groupHeaders).toEqual(['["group-1","group-2"]', '["group-1","group-2"]', '[]']);
  });

  it.each(['WARN', 'MASK'] as const)(
    'uses the existing %s text review when tools are available before execution',
    async (action) => {
      const reviewId = randomUUID();
      const email = 'fixture@example.com';
      const approved = action === 'MASK' ? '[EMAIL]' : email;
      const name = 'a'.repeat(64);
      const tool: GovernedTool = {
        name,
        policy: { id: randomUUID(), version: 1 },
        connectionId: 'b'.repeat(24),
        connectionFingerprint: 'c'.repeat(64),
        toolFingerprint: 'd'.repeat(64),
        requireConfirmation: true,
        serverName: 'records',
        definition: { name: 'lookup', inputSchema: { type: 'object' } },
      };
      const tools = new Map([[name, tool]]);
      const refreshMCPTools = async () => ({
        configs: {},
        tools,
        reauthorization: new Set<string>(),
        groupIds: [],
      });
      const onReview = jest.fn();
      const fetch = jest
        .fn<ReturnType<GovernanceFetch>, Parameters<GovernanceFetch>>()
        .mockResolvedValueOnce(
          Response.json({
            dlp: {
              review_id: reviewId,
              action,
              policy_schema: 'governance.policy/v2',
              findings: [
                {
                  location: '/messages/0/content',
                  start: 0,
                  end: email.length,
                  category: 'EMAIL_ADDRESS',
                  action,
                  ...(action === 'MASK' && { replacement: '[EMAIL]' }),
                },
              ],
              messages: [{ role: 'user', content: approved }],
              dlp_token: 'fixture-text-approval',
              expires_at: Math.floor(Date.now() / 1000) + 600,
            },
          }),
        )
        .mockResolvedValueOnce(new Response('model response'));
      const params = { userId: 'user-123', mcpTools: tools, refreshMCPTools, fetch, onReview };
      const send = (request: GovernanceFetch, text: string) =>
        request('http://governance.test/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'governed-model',
            messages: [{ role: 'user', content: text }],
            tools: [{ type: 'function', function: { name } }],
          }),
        });
      try {
        const initial = await send(createGovernanceDlpFetch({ ...params, text: email }), email);
        expect(initial.status).toBe(400);
        expect(onReview).toHaveBeenCalledWith(expect.objectContaining({ decision: action }));
        const sent = await send(
          createGovernanceDlpFetch({ ...params, text: approved, reviewId }),
          approved,
        );
        expect(sent.ok).toBe(true);
        const [reviewRequest, approvedRequest] = fetch.mock.calls.map(([, init]) =>
          JSON.parse(String(init?.body)),
        );
        expect(reviewRequest).toMatchObject({
          require_user_approval: true,
          mcp_access: { policy: tool.policy },
        });
        expect(approvedRequest).toMatchObject({
          require_user_approval: true,
          dlp_token: 'fixture-text-approval',
          messages: [{ role: 'user', content: approved }],
          tools: reviewRequest.tools,
          mcp_access: reviewRequest.mcp_access,
        });
      } finally {
        await getReviewStore().delete(reviewId);
      }
    },
  );

  it.each(['verified tool', 'removed tool', 'already text-only', 'title'])(
    'attributes model delivery to refreshed membership for a %s',
    async (path) => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'true';
      const name = 'a'.repeat(64);
      const tool: GovernedTool = {
        name,
        policy: { id: randomUUID(), version: 1 },
        connectionId: 'b'.repeat(24),
        connectionFingerprint: 'c'.repeat(64),
        toolFingerprint: 'd'.repeat(64),
        requireConfirmation: false,
        serverName: 'records',
        definition: { name: 'lookup', inputSchema: { type: 'object' } },
      };
      const withTools = path === 'verified tool' || path === 'removed tool';
      const transport = jest.fn<ReturnType<GovernanceFetch>, Parameters<GovernanceFetch>>(
        async () => new Response(null),
      );
      const req = {
        body: { text: 'normal text' },
        user: { id: 'user-123' },
        governanceGroupIds: ['revoked-group'],
        governanceMCPTools: withTools ? new Map([[name, tool]]) : undefined,
        refreshGovernanceMCPTools: async () => ({
          configs: {},
          tools: path === 'verified tool' ? new Map([[name, tool]]) : new Map(),
          reauthorization: new Set<string>(),
          groupIds: [],
        }),
      } as unknown as ServerRequest;
      const attributed = createGovernanceAttributionFetch(req, transport);
      const completion = createRequestDlpFetch(req, attributed);
      const send = path === 'title' ? getDlpSideCallFetch(completion)! : completion;
      const response = await send('http://governance.test/v1/chat/completions', {
        headers: { 'X-LibreChat-Group-IDs': '["untrusted-group"]' },
        method: 'POST',
        body: JSON.stringify({
          model: 'governed-model',
          messages: [{ role: 'user', content: req.body.text }],
          stream: path !== 'title',
          ...(withTools && { tools: [{ type: 'function', function: { name } }] }),
        }),
      });
      expect(response.status).toBe(200);
      expect(transport).toHaveBeenCalledTimes(1);
      const sent = transport.mock.calls[0][1];
      expect(new Headers(sent?.headers).get('X-LibreChat-Group-IDs')).toBe('[]');
      const payload = JSON.parse(String(sent?.body));
      expect(Boolean(payload.tools)).toBe(path === 'verified tool');
      expect(Boolean(payload.require_user_approval)).toBe(path !== 'title');
    },
  );

  it('adds group attribution without applying the DLP request-shape restrictions', async () => {
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response('ok'),
    );
    const req = {
      user: { id: 'user-123' },
      governanceGroupIds: ['group-1', 'group-2'],
    } as unknown as ServerRequest;

    await createGovernanceAttributionFetch(req, upstreamFetch)(
      'http://governance.test/v1/chat/completions',
      {
        method: 'POST',
        headers: { 'X-Existing-Header': 'kept', 'X-LibreChat-Group-IDs': '["untrusted-group"]' },
        body: JSON.stringify({ model: 'governed-model', tools: [{ type: 'function' }] }),
      },
    );

    const headers = new Headers(upstreamFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-LibreChat-User-ID')).toBe('user-123');
    expect(headers.get('X-LibreChat-Group-IDs')).toBe('["group-1","group-2"]');
    expect(headers.get('X-Existing-Header')).toBe('kept');
  });

  it("correlates each gateway call with the turn's conversation and user message", async () => {
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response('ok'),
    );
    const req = {
      body: { conversationId: 'conversation-1' },
      user: { id: 'user-123' },
      governanceMessageId: 'message-1',
    } as unknown as ServerRequest;

    await createGovernanceAttributionFetch(req, upstreamFetch)(
      'http://governance.test/v1/chat/completions',
      { method: 'POST' },
    );

    const headers = new Headers(upstreamFetch.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-LibreChat-Conversation-ID')).toBe('conversation-1');
    expect(headers.get('X-LibreChat-Message-ID')).toBe('message-1');
  });

  describe('a model the content does not allow', () => {
    const req = { user: { id: 'user-123' } } as unknown as ServerRequest;
    const send = (response: Response) =>
      createGovernanceAttributionFetch(req, async () => response)(
        'http://governance.test/api/v1/dlp/chat/completions',
        { method: 'POST' },
      );

    it('is restated as a typed error that names the allowed tiers', async () => {
      const error = {
        message: 'The selected model is not allowed for this content.',
        type: 'governance_policy_violation',
        code: 'governance_model_not_allowed',
        allowed_tiers: [{ code: 'S1', name: 'EU Sovereign', description: 'Hosted in the EU.' }],
      };

      const response = await send(new Response(JSON.stringify({ error }), { status: 403 }));

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: {
          ...error,
          message: '{"type":"governance_model_not_allowed","info":"EU Sovereign"}',
        },
      });
    });

    it('leaves any other rejection unchanged', async () => {
      const blocked = new Response('{"error":{"code":"governance_blocked"}}', { status: 403 });
      expect(await send(blocked)).toBe(blocked);
    });
  });

  it('rejects an unsupported request to the DLP completions API instead of forwarding it', async () => {
    const upstreamFetch = jest.fn();
    const governedFetch = createGovernanceDlpFetch({
      userId: 'user-123',
      fetch: upstreamFetch,
    });

    const response = await governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'normal text' }] }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'dlp_unsupported_request' } });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('rejects a Responses API completion instead of forwarding it without a scan', async () => {
    const upstreamFetch = jest.fn();
    const governedFetch = createGovernanceDlpFetch({
      userId: 'user-123',
      fetch: upstreamFetch,
    });

    const response = await governedFetch('http://governance.test/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'governed-model',
        input: [{ role: 'user', content: 'normal text' }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'dlp_unsupported_request',
        message: expect.stringContaining('Use Responses API'),
      },
    });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('passes a non-completion request through untouched', async () => {
    const url = 'http://governance.test/v1/models';
    const init: RequestInit = { method: 'GET' };
    const upstreamResponse = new Response('[]');
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => upstreamResponse,
    );
    const governedFetch = createGovernanceDlpFetch({
      userId: 'user-123',
      fetch: upstreamFetch,
    });

    const result = await governedFetch(url, init);

    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(upstreamFetch).toHaveBeenCalledWith(url, init);
    expect(result).toBe(upstreamResponse);
  });
});

describe('governed turn sent state', () => {
  const governedRequest = (): ServerRequest =>
    ({
      body: { text: 'normal text' },
      user: { id: 'user-123' } as ServerRequest['user'],
    }) as ServerRequest;

  const completion = (): Response =>
    new Response('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });

  const send = (governedFetch: GovernanceFetch) =>
    governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'governed-model',
        messages: [{ role: 'user', content: 'normal text' }],
        stream: true,
      }),
    });

  it('runs a callback at once for a turn that is not governed', () => {
    const req = governedRequest();
    const callback = jest.fn();

    onDlpSent(req, callback);
    onDlpSent(undefined, callback);

    expect(isDlpUnsent(req)).toBe(false);
    expect(callback).toHaveBeenCalledTimes(2);
  });

  it('holds a callback until the gateway starts the completion, and runs it once', async () => {
    const req = governedRequest();
    const governedFetch = createRequestDlpFetch(req, async () => completion());
    const callback = jest.fn();

    onDlpSent(req, callback);
    expect(isDlpUnsent(req)).toBe(true);
    expect(callback).not.toHaveBeenCalled();

    await send(governedFetch);
    await send(governedFetch);

    expect(isDlpUnsent(req)).toBe(false);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('leaves the turn unsent when the gateway does not start a completion', async () => {
    const req = governedRequest();
    const governedFetch = createRequestDlpFetch(
      req,
      async () =>
        new Response('{"error":{"code":"governance_processing_failed"}}', { status: 503 }),
    );
    const callback = jest.fn();
    onDlpSent(req, callback);

    const response = await send(governedFetch);

    expect(response.status).toBe(503);
    expect(isDlpUnsent(req)).toBe(true);
    expect(callback).not.toHaveBeenCalled();
  });

  it('keeps a sent turn sent when its fetch is created again', async () => {
    const req = governedRequest();
    await send(createRequestDlpFetch(req, async () => completion()));

    createRequestDlpFetch(req, async () => completion());

    expect(isDlpUnsent(req)).toBe(false);
  });

  it.each([
    { remaining: ['other-model'], agentId: Constants.EPHEMERAL_AGENT_ID, model: 'governed-model' },
    { remaining: [], agentId: Constants.EPHEMERAL_AGENT_ID, model: 'governed-model' },
    { remaining: undefined, agentId: Constants.EPHEMERAL_AGENT_ID, model: 'governed-model' },
    { remaining: ['other-model'], agentId: 'agent_saved', model: 'governed-model' },
    { remaining: ['other-model'], agentId: Constants.EPHEMERAL_AGENT_ID, model: 'auto' },
  ])(
    'rejects a governed discovery miss without scoring it (%j)',
    async ({ remaining, agentId, model }) => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'true';
      const validation = {
        req: governedRequest(),
        res: {} as ValidateAgentModelParams['res'],
        agent: {
          id: agentId,
          provider: GOVERNANCE_ENDPOINT,
          model,
        } as ValidateAgentModelParams['agent'],
        modelsConfig: { [GOVERNANCE_ENDPOINT]: [model] },
        logViolation: jest.fn(),
      };
      expect(await validateAgentModel(validation)).toEqual({ isValid: true });
      const modelsConfig = remaining ? { [GOVERNANCE_ENDPOINT]: remaining } : {};
      const type = ErrorTypes.GOVERNANCE_MODEL_UNAVAILABLE;
      expect(await validateAgentModel({ ...validation, modelsConfig })).toEqual({
        isValid: false,
        error: { type, message: JSON.stringify({ type }) },
      });
      expect(validation.logViolation).not.toHaveBeenCalled();
    },
  );

  it.each([
    [GOVERNANCE_ENDPOINT, false],
    ['openai', true],
    ['openai', false],
  ])('preserves violation scoring for %s with pilot mode set to %s', async (provider, pilot) => {
    process.env.GOVERNANCE_PILOT_ENABLED = String(pilot);
    const model = 'unknown-model';
    const validation = {
      req: governedRequest(),
      res: {} as ValidateAgentModelParams['res'],
      agent: {
        id: Constants.EPHEMERAL_AGENT_ID,
        provider,
        model,
      } as ValidateAgentModelParams['agent'],
      modelsConfig: { [provider]: ['other-model'] },
      logViolation: jest.fn(),
    };
    const type = ViolationTypes.ILLEGAL_MODEL_REQUEST;
    expect(await validateAgentModel(validation)).toMatchObject({
      isValid: false,
      error: { message: expect.stringContaining(type) },
    });
    expect(validation.logViolation).toHaveBeenCalledWith(
      validation.req,
      validation.res,
      type,
      { type, model, endpoint: provider },
      process.env.ILLEGAL_MODEL_REQ_SCORE ?? 1,
    );
  });

  it('continues a bound approval after its model disappears from discovery', async () => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    process.env.GOVERNANCE_DLP_ENABLED = 'true';
    const req = governedRequest();
    const reviewId = randomUUID();
    const reviewedMessages = [{ role: 'user', content: 'Reviewed normal text' }];
    const review = {
      userId: req.user?.id ?? '',
      model: 'governed-model',
      text: req.body.text ?? '',
      messages: reviewedMessages,
      dlpToken: 'original-token',
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };
    await getReviewStore().set(reviewId, review, 60_000);
    const agent = {
      id: Constants.EPHEMERAL_AGENT_ID,
      provider: GOVERNANCE_ENDPOINT,
      model: 'governed-model',
    } as ValidateAgentModelParams['agent'];
    const validation = {
      req,
      res: {} as ValidateAgentModelParams['res'],
      agent,
      modelsConfig: { [GOVERNANCE_ENDPOINT]: ['other-model'] },
      logViolation: jest.fn(),
      allowDlpContinuation: true,
    };
    const unavailable = {
      isValid: false,
      error: { type: ErrorTypes.GOVERNANCE_MODEL_UNAVAILABLE },
    };
    expect(await validateAgentModel(validation)).toMatchObject(unavailable);
    req.body.dlpReviewId = randomUUID();
    expect(await validateAgentModel(validation)).toMatchObject(unavailable);
    req.body.dlpReviewId = reviewId;
    expect(
      await validateAgentModel({ ...validation, agent: { ...agent, model: 'unreviewed-model' } }),
    ).toMatchObject(unavailable);
    expect(await validateAgentModel({ ...validation, allowDlpContinuation: false })).toMatchObject(
      unavailable,
    );
    for (const invalidReview of [
      { userId: 'different-user' },
      { text: 'different text' },
      { expiresAt: Math.floor(Date.now() / 1000) - 1 },
    ]) {
      await getReviewStore().set(reviewId, { ...review, ...invalidReview }, 60_000);
      expect(await validateAgentModel(validation)).toMatchObject(unavailable);
    }
    expect(validation.logViolation).not.toHaveBeenCalled();
    await getReviewStore().set(reviewId, review, 60_000);
    expect(await validateAgentModel(validation)).toEqual({ isValid: true });

    const gateway = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => completion(),
    );
    expect((await send(createRequestDlpFetch(req, gateway))).ok).toBe(true);
    expect(JSON.parse(String(gateway.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'governed-model',
      messages: reviewedMessages,
      dlp_token: 'original-token',
    });
  });

  it('sends a call without approval as is, leaving the turn and its review alone', async () => {
    const req = governedRequest();
    req.body.dlpReviewId = 'approved-review';
    createRequestDlpFetch(req, async () => completion());
    const callback = jest.fn();
    onDlpSent(req, callback);
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => completion(),
    );

    const response = await send(createRequestDlpFetch(req, upstreamFetch, false));

    expect(response.ok).toBe(true);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'governed-model',
      messages: [{ role: 'user', content: 'normal text' }],
      stream: true,
    });
    expect(isDlpUnsent(req)).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(req.governanceDlpReview).toBeUndefined();
  });

  it('gives side calls a fetch whose completion does not mark the turn sent', async () => {
    const req = governedRequest();
    const governedFetch = createRequestDlpFetch(req, async () => completion());
    const callback = jest.fn();
    onDlpSent(req, callback);

    const sideCallFetch = getDlpSideCallFetch(governedFetch);
    expect(sideCallFetch).toBeDefined();
    const response = await send(sideCallFetch as GovernanceFetch);

    expect(response.ok).toBe(true);
    expect(isDlpUnsent(req)).toBe(true);
    expect(callback).not.toHaveBeenCalled();

    await send(governedFetch);

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('has no side-call fetch for any other fetch', () => {
    const upstreamFetch: GovernanceFetch = async () => completion();

    expect(getDlpSideCallFetch(undefined)).toBeUndefined();
    expect(getDlpSideCallFetch(upstreamFetch)).toBeUndefined();
    expect(
      getDlpSideCallFetch(createRequestDlpFetch(governedRequest(), upstreamFetch, false)),
    ).toBeUndefined();
  });
});

describe('two-model comparison', () => {
  const text = 'Please email max@example.com today';
  let reviewCount = 0;

  const comparisonRequest = (
    body: Record<string, string> = {},
    addedModel = 'second-model',
  ): ServerRequest =>
    ({
      body: { text, addedConvo: { model: addedModel }, ...body },
      user: { id: 'user-123' } as ServerRequest['user'],
    }) as ServerRequest;

  const sse = (data: object): Response =>
    new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    });

  const completion = (): Response => sse({ choices: [{ delta: { content: 'Hi' } }] });

  const review = (
    action: 'WARN' | 'MASK' | 'BLOCK',
    token = 'approval-token',
    category = 'EMAIL_ADDRESS',
  ): Response =>
    sse({
      choices: [],
      dlp: {
        review_id: `comparison-review-${++reviewCount}`,
        action,
        policy_schema: 'governance.policy/v2',
        findings: [
          {
            location: '/messages/0/content',
            start: 13,
            end: 28,
            category,
            action,
            ...(action === 'MASK' ? { replacement: '[EMAIL]' } : {}),
          },
        ],
        ...(action === 'BLOCK'
          ? {}
          : {
              messages: [
                {
                  role: 'user',
                  content: action === 'MASK' ? 'Please email [EMAIL] today' : text,
                },
              ],
              dlp_token: token,
            }),
      },
    });

  /** A block because the findings do not allow the requested model. */
  const restricted = (): Response =>
    sse({
      choices: [],
      dlp: {
        review_id: `comparison-review-${++reviewCount}`,
        action: 'BLOCK',
        restricted_categories: ['EMAIL_ADDRESS'],
        findings: [
          {
            location: '/messages/0/content',
            start: 13,
            end: 28,
            category: 'EMAIL_ADDRESS',
            action: 'WARN',
          },
        ],
      },
    });

  const send = (governedFetch: GovernanceFetch, signal?: AbortSignal, model = 'governed-model') =>
    governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: text }],
        stream: true,
      }),
      signal,
    });

  const responseText = async (response: Response): Promise<string> =>
    JSON.parse((await response.text()).split('\n\n')[0].replace('data: ', '')).choices[0].delta
      .content;

  const streamEvents = async (response: Response): Promise<string[]> =>
    (await response.text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length));

  /** A completion that streams its first answer, then breaks partway through the next event. */
  const broken = (error: Error = new TypeError('terminated'), onBreak = () => {}): Response => {
    const encoder = new TextEncoder();
    let pulls = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choi'),
            );
            return;
          }
          onBreak();
          controller.error(error);
        },
      }),
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  };

  it('streams an allowed call and marks the turn sent', async () => {
    const req = comparisonRequest();
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => completion(),
    );

    const response = await send(createRequestDlpFetch(req, upstreamFetch));

    expect(await responseText(response)).toBe('Hi');
    expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      require_user_approval: true,
    });
    expect(isDlpUnsent(req)).toBe(false);
    expect(req.governanceDlpReview).toBeUndefined();
  });

  it('ends the turn with the block review when both models are blocked', async () => {
    const req = comparisonRequest();

    const responses = await Promise.all([
      send(createRequestDlpFetch(req, async () => review('BLOCK'))),
      send(createRequestDlpFetch(req, async () => review('BLOCK'))),
    ]);

    for (const response of responses) {
      expect(await responseText(response)).toContain('AI governance policy blocks this message');
    }
    expect(isDlpUnsent(req)).toBe(true);
    expect(req.governanceDlpReview?.decision).toBe('BLOCK');
  });

  it.each<[string, () => Promise<Response>, string]>([
    [
      'failed at the gateway',
      async () => new Response('{"error":{}}', { status: 503 }),
      'could not respond',
    ],
    [
      'unreachable',
      async () => {
        throw new TypeError('fetch failed');
      },
      'could not respond',
    ],
    [
      'denied by the gateway',
      async () => new Response('{"error":{"code":"governance_blocked"}}', { status: 403 }),
      'AI governance policy blocks this message',
    ],
  ])(
    'answers for both models whose calls were %s and keeps the turn',
    async (_label, gateway, expected) => {
      const req = comparisonRequest();

      const responses = await Promise.all([
        send(createRequestDlpFetch(req, jest.fn(gateway))),
        send(createRequestDlpFetch(req, jest.fn(gateway))),
      ]);

      for (const response of responses) {
        expect(response.ok).toBe(true);
        expect(await responseText(response)).toContain(expected);
      }
      expect(isDlpUnsent(req)).toBe(false);
    },
  );

  it('keeps a pending model call when the review stops waiting for it', async () => {
    jest.useFakeTimers();
    try {
      const req = comparisonRequest();
      let answer = (_response: Response) => {};
      const pending = new Promise<Response>((resolve) => {
        answer = resolve;
      });

      const reviewed = send(createRequestDlpFetch(req, async () => review('WARN')));
      const delayed = send(createRequestDlpFetch(req, () => pending));
      await jest.advanceTimersByTimeAsync(30_000);
      const notice = await reviewed;
      answer(completion());

      expect(notice.ok).toBe(true);
      expect(await responseText(notice)).toContain('needs your review first');
      expect(await responseText(await delayed)).toBe('Hi');
      expect(isDlpUnsent(req)).toBe(false);
      expect(req.governanceDlpReview).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['timeout', 'abort'])(
    'holds saved results when the other comparison slot never arrives (%s)',
    async (reason) => {
      jest.useFakeTimers();
      try {
        const req = comparisonRequest({ model: 'first-model' });
        req.governanceMCPHistory = [
          {
            operationId: 'saved-result',
            source: {
              format: 'text',
              connectionId: 'connection',
              toolId: 'tool',
              connectionFingerprint: 'connection-fingerprint',
              toolFingerprint: 'tool-fingerprint',
            },
            output: 'retained result',
          },
        ];
        req.governanceMCPComparedHistory = new Map([
          ['first-model', []],
          ['second-model', []],
        ]);
        const upstream = jest.fn(async () => completion());
        const primary = createRequestDlpFetch(req, upstream);
        const controller = new AbortController();
        const result = send(primary, controller.signal, 'first-model').catch(
          (error: Error) => error,
        );
        await jest.advanceTimersByTimeAsync(0);
        expect(upstream).not.toHaveBeenCalled();

        if (reason === 'abort') {
          controller.abort();
          expect(await result).toMatchObject({ name: 'AbortError' });
        } else {
          await jest.advanceTimersByTimeAsync(30_000);
          expect(await result).toMatchObject({ status: 400 });
        }
        const retry = await send(primary, undefined, 'first-model');
        expect(retry.status).toBe(400);
        expect(req.governanceMCPHistoryUnavailable).toBe(true);
        expect(isDlpUnsent(req)).toBe(true);
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it('asks the user to review a masked message, ahead of the other model being blocked', async () => {
    const req = comparisonRequest();

    const [masked, blocked] = await Promise.all([
      send(createRequestDlpFetch(req, async () => review('MASK'))),
      send(createRequestDlpFetch(req, async () => review('BLOCK'))),
    ]);

    expect(masked.status).toBe(400);
    expect(await responseText(blocked)).toContain('blocks this message');
    expect(req.governanceDlpReview?.decision).toBe('MASK');
    expect(isDlpUnsent(req)).toBe(true);
    expect(await getReviewStore().get(req.governanceDlpReview?.reviewId ?? '')).toMatchObject({
      userId: 'user-123',
      text: 'Please email [EMAIL] today',
    });
  });

  it.each(['second-model', 'first-model'])(
    'continues only the reviewed slot with its original token and exact messages (peer: %s)',
    async (addedModel) => {
      const req = comparisonRequest({}, addedModel);
      await Promise.all([
        send(
          createRequestDlpFetch(req, async () => review('WARN', 'first-token')),
          undefined,
          'first-model',
        ),
        send(
          createRequestDlpFetch(
            req,
            async () => review('WARN', 'second-token', 'PHONE_NUMBER'),
            true,
            'added',
          ),
          undefined,
          addedModel,
        ),
      ]);

      const displayed = req.governanceDlpReview;
      expect(displayed?.decision).toBe('WARN');
      const model = displayed?.reviewedModel ?? '';
      const addedReviewed = displayed?.findings[0]?.category === 'PHONE_NUMBER';
      expect(model).toBe(addedReviewed ? addedModel : 'first-model');
      const token = addedReviewed ? 'second-token' : 'first-token';
      const continuation = comparisonRequest(
        { dlpReviewId: displayed?.reviewId ?? '' },
        addedModel,
      );
      const upstreamFetch = jest.fn(
        async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
          JSON.parse(String(init?.body)).dlp_token === token ? completion() : review('BLOCK'),
      );

      const [primary, added] = await Promise.all([
        send(createRequestDlpFetch(continuation, upstreamFetch), undefined, 'first-model'),
        send(
          createRequestDlpFetch(continuation, upstreamFetch, true, 'added'),
          undefined,
          addedModel,
        ),
      ]);

      const [continued, other] = addedReviewed ? [added, primary] : [primary, added];
      expect(await responseText(continued)).toBe('Hi');
      expect(await responseText(other)).toContain('the confirmation applies to the other model');
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
        model,
        messages: [{ role: 'user', content: text }],
        dlp_token: token,
      });
      expect(await getReviewStore().get(displayed?.reviewId ?? '')).toBeUndefined();
      expect(isDlpUnsent(continuation)).toBe(false);
    },
  );

  it('resumes one slot of a same-model legacy review and keeps the masks before streaming', async () => {
    const masks = [{ start: 13, end: 20, category: 'EMAIL_ADDRESS' }];
    await getReviewStore().set(
      'approved-review',
      {
        userId: 'user-123',
        model: 'first-model',
        text,
        messages: [{ role: 'user', content: text }],
        dlpToken: 'earlier-token',
        masks,
        maskedFileIds: [],
      },
      60_000,
    );
    const req = comparisonRequest({ dlpReviewId: 'approved-review' }, 'first-model');
    let maskedWhenSent: unknown;
    const upstreamFetch = jest.fn(async (): Promise<Response> => {
      maskedWhenSent ??= req.governanceDlpMasked;
      return completion();
    });

    const responses = await Promise.all([
      send(createRequestDlpFetch(req, upstreamFetch), undefined, 'first-model'),
      send(createRequestDlpFetch(req, upstreamFetch, true, 'added'), undefined, 'first-model'),
    ]);

    expect(await Promise.all(responses.map(responseText))).toEqual(
      expect.arrayContaining([
        'Hi',
        expect.stringContaining('the confirmation applies to the other model'),
      ]),
    );
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(isDlpUnsent(req)).toBe(false);
    expect(maskedWhenSent).toEqual({ masks, maskedFileIds: [] });
    expect(req.governanceDlpMasked).toEqual({ masks, maskedFileIds: [] });
  });

  it('keeps no masks from an approved review of another text', async () => {
    await getReviewStore().set(
      'other-review',
      {
        userId: 'user-123',
        model: 'first-model',
        text: 'A different message',
        messages: [{ role: 'user', content: 'A different message' }],
        dlpToken: 'earlier-token',
        masks: [{ start: 0, end: 3, category: 'EMAIL_ADDRESS' }],
      },
      60_000,
    );
    const req = comparisonRequest({ dlpReviewId: 'other-review' });

    const gateway = jest.fn(async () => completion());
    const responses = await Promise.all([
      send(createRequestDlpFetch(req, gateway), undefined, 'first-model'),
      send(createRequestDlpFetch(req, gateway), undefined, 'second-model'),
    ]);

    expect(responses.every((response) => !response.ok)).toBe(true);
    expect(gateway).not.toHaveBeenCalled();
    expect(req.governanceDlpMasked).toBeUndefined();
  });

  it('does not send the approved preview when the review has expired', async () => {
    const req = comparisonRequest({ dlpReviewId: 'expired-review' });
    await getReviewStore().set(
      'expired-review',
      {
        userId: 'user-123',
        model: 'first-model',
        text,
        messages: [{ role: 'user', content: text }],
        dlpToken: 'expired-token',
        expiresAt: Math.floor(Date.now() / 1000),
      },
      60_000,
    );
    const gateway = jest.fn(async () => completion());
    const responses = await Promise.all([
      send(createRequestDlpFetch(req, gateway), undefined, 'first-model'),
      send(createRequestDlpFetch(req, gateway), undefined, 'second-model'),
    ]);

    expect(responses.map((response) => response.status)).toEqual([400, 400]);
    expect(gateway).not.toHaveBeenCalled();
    expect(isDlpUnsent(req)).toBe(true);
  });

  it('names a model the findings do not allow, even after the other model asked for a review', async () => {
    const req = comparisonRequest();
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const restrictedGateway = jest.fn(async (): Promise<Response> => {
      await released;
      return restricted();
    });
    let reviewedSettled = false;

    const reviewed = send(createRequestDlpFetch(req, async () => review('MASK'))).finally(() => {
      reviewedSettled = true;
    });
    const blocked = send(createRequestDlpFetch(req, restrictedGateway), undefined, 'public-s2');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(req.governanceDlpReview?.decision).toBe('MASK');
    expect(reviewedSettled).toBe(false);

    release();
    const responses = await Promise.all([reviewed, blocked]);

    expect(responses.map((response) => response.ok)).toEqual([false, false]);
    expect(req.governanceDlpReview).toMatchObject({
      decision: 'BLOCK',
      modelRestriction: { models: ['public-s2'], categories: ['EMAIL_ADDRESS'] },
    });
    expect(isDlpUnsent(req)).toBe(true);
  });

  it('names both models when the findings allow neither', async () => {
    const req = comparisonRequest();

    await Promise.all([
      send(
        createRequestDlpFetch(req, async () => restricted()),
        undefined,
        'public-s2',
      ),
      send(
        createRequestDlpFetch(req, async () => restricted()),
        undefined,
        'public-s3',
      ),
    ]);

    expect(req.governanceDlpReview?.modelRestriction?.models.sort()).toEqual([
      'public-s2',
      'public-s3',
    ]);
    expect(req.governanceDlpReview?.modelRestriction?.categories).toEqual(['EMAIL_ADDRESS']);
  });

  it.each<[string, () => Response, string]>([
    ['not allowed', restricted, "can't receive prompts that contain email address"],
    ['held for review', () => review('WARN'), 'needs your review first'],
  ])(
    'answers with a notice for a model %s once the other model already answered',
    async (_label, gateway, expected) => {
      const req = comparisonRequest();

      const [answered, notified] = await Promise.all([
        send(createRequestDlpFetch(req, async () => completion())),
        send(
          createRequestDlpFetch(req, async () => gateway()),
          undefined,
          'public-s2',
        ),
      ]);

      expect(await responseText(answered)).toBe('Hi');
      expect(await responseText(notified)).toContain(expected);
      expect(req.governanceDlpReview).toBeUndefined();
    },
  );

  it("keeps a model's partial answer when its stream breaks, so the other model can finish", async () => {
    const req = comparisonRequest();

    const [answered, interrupted] = await Promise.all([
      send(createRequestDlpFetch(req, async () => completion())),
      send(
        createRequestDlpFetch(req, async () => broken()),
        undefined,
        'public-s2',
      ),
    ]);

    expect(await responseText(answered)).toBe('Hi');
    const events = await streamEvents(interrupted);
    expect(events).toHaveLength(3);
    expect(JSON.parse(events[0]).choices[0].delta.content).toBe('Hel');
    expect(JSON.parse(events[1]).choices[0]).toMatchObject({
      delta: { content: expect.stringContaining('stopped responding') },
      finish_reason: 'stop',
    });
    expect(events[2]).toBe('[DONE]');
  });

  it('still ends a broken stream when the user stops the turn', async () => {
    const controller = new AbortController();
    const stopped = () =>
      broken(new DOMException('aborted', 'AbortError'), () => controller.abort());

    const response = await send(
      createRequestDlpFetch(comparisonRequest(), async () => stopped()),
      controller.signal,
    );

    await expect(response.text()).rejects.toThrow('aborted');
  });

  it('keeps a single-model block as it was', async () => {
    const req = { ...comparisonRequest(), body: { text } } as ServerRequest;

    const response = await send(createRequestDlpFetch(req, async () => restricted()));

    expect(response.status).toBe(400);
    expect(req.governanceDlpReview?.decision).toBe('BLOCK');
    expect(req.governanceDlpReview?.modelRestriction).toBeUndefined();
  });

  it('still ends the call when the user stops the turn', async () => {
    const controller = new AbortController();
    controller.abort();
    const aborted = jest.fn(async (): Promise<Response> => {
      throw new DOMException('aborted', 'AbortError');
    });

    await expect(
      send(createRequestDlpFetch(comparisonRequest(), aborted), controller.signal),
    ).rejects.toThrow('aborted');
  });
});

const plainTextBody = (overrides: GovernanceSubmissionBody = {}): GovernanceSubmissionBody => ({
  text: 'a normal question',
  ...overrides,
});

describe('hasSelectedTools', () => {
  it('is false for a missing or empty ephemeral agent', () => {
    expect(hasSelectedTools()).toBe(false);
    expect(hasSelectedTools(null)).toBe(false);
    expect(hasSelectedTools({ mcp: [] })).toBe(false);
  });

  it.each<[string, TEphemeralAgent]>([
    ['mcp servers', { mcp: ['server-a'] }],
    ['web search', { web_search: true }],
    ['file search', { file_search: true }],
    ['code execution', { execute_code: true }],
  ])('is true when %s is selected', (_label, agent) => {
    expect(hasSelectedTools(agent)).toBe(true);
  });
});

describe('isPlainTextSubmission', () => {
  it('governs enabled documents with accompanying text', () => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    process.env.GOVERNANCE_ATTACHMENTS_ENABLED = 'true';
    expect(
      isPlainTextSubmission(
        plainTextBody({ text: 'Read this document', files: [{ file_id: 'uploaded' }] }),
      ),
    ).toBe(true);
  });

  it.each(['', '   '])('rejects document-only submissions: %j', (text) => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    process.env.GOVERNANCE_ATTACHMENTS_ENABLED = 'true';
    expect(isPlainTextSubmission(plainTextBody({ text, files: [{ file_id: 'uploaded' }] }))).toBe(
      false,
    );
  });

  it('accepts a first-turn plain-text message', () => {
    expect(isPlainTextSubmission(plainTextBody())).toBe(true);
  });

  it.each([
    'AI Governance Gateway__gemini-3.6-flash',
    'AI Governance Gateway__gemini-3.6-flash___Assistant',
    'AI Governance Gateway__gemini-3.6-flash___Assistant____1',
  ])('checks plain-text follow-ups with ephemeral agent ID %s', (agent_id) => {
    expect(isPlainTextSubmission(plainTextBody({ agent_id }))).toBe(true);
    expect(
      isPlainTextSubmission(plainTextBody({ agent_id, ephemeralAgent: { web_search: true } })),
    ).toBe(false);
    expect(isPlainTextSubmission(plainTextBody({ agent_id, files: [{ file_id: 'f1' }] }))).toBe(
      false,
    );
  });

  const editedContent: TEditedContent = {
    index: 0,
    type: ContentTypes.TEXT,
    [ContentTypes.TEXT]: 'edited',
  };

  it.each<[string, GovernanceSubmissionBody]>([
    ['blank text', { text: '   ' }],
    ['missing text', { text: undefined }],
    ['an edit', { editedContent }],
    ['a continuation', { isContinued: true }],
    ['a regeneration', { isRegenerate: true }],
    ['an added conversation', { addedConvo: { conversationId: 'c1' } as TConversation }],
    ['a saved agent target', { agent_id: 'agent_1' }],
    ['a saved agent with a conversation index', { agent_id: 'agent_1____1' }],
    ['an assistant target', { assistant_id: 'asst-1' }],
    ['attached files', { files: [{ file_id: 'f1' }] }],
    ['selected tools list', { tools: ['web-browser'] }],
    ['an ephemeral tool', { ephemeralAgent: { web_search: true } }],
  ])('rejects a submission with %s', (_label, overrides) => {
    expect(isPlainTextSubmission(plainTextBody(overrides))).toBe(false);
  });

  it('ignores empty file and tool arrays', () => {
    expect(isPlainTextSubmission(plainTextBody({ files: [], tools: [] }))).toBe(true);
  });
});

describe('approved review to send again', () => {
  const reviewId = 'approved-review';
  const text = 'Please email [EMAIL] today';
  const messages = [{ role: 'user', content: text }];

  const approvedRequest = (): ServerRequest =>
    ({
      body: { text, dlpReviewId: reviewId },
      user: { id: 'user-123' } as ServerRequest['user'],
    }) as ServerRequest;

  const gateway = (...statuses: number[]) =>
    jest.fn(async (): Promise<Response> => {
      const status = statuses.shift() ?? 200;
      return status === 200
        ? new Response('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        : new Response('{"error":{}}', { status });
    });

  const send = (governedFetch: GovernanceFetch) =>
    governedFetch('http://governance.test/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'governed-model', messages, stream: true }),
    });

  beforeEach(async () => {
    await getReviewStore().set(
      reviewId,
      {
        userId: 'user-123',
        model: 'governed-model',
        text,
        messages,
        dlpToken: 'approval-token',
      },
      60_000,
    );
  });

  afterEach(async () => {
    await getReviewStore().delete(reviewId);
  });

  it('names the review when its send fails and puts it back', async () => {
    const req = approvedRequest();

    await send(createRequestDlpFetch(req, gateway(503)));

    expect(isDlpUnsent(req)).toBe(true);
    expect(getRetryableDlpReviewId(req)).toBe(reviewId);
  });

  it.each([403, 409])('names no review the gateway rejected with a %s', async (status) => {
    const req = approvedRequest();

    await send(createRequestDlpFetch(req, gateway(status)));

    expect(getRetryableDlpReviewId(req)).toBeUndefined();
  });

  it('names no review once a retry of its send starts the completion', async () => {
    const req = approvedRequest();
    const governedFetch = createRequestDlpFetch(req, gateway(503, 200));

    await send(governedFetch);
    await send(governedFetch);

    expect(isDlpUnsent(req)).toBe(false);
    expect(getRetryableDlpReviewId(req)).toBeUndefined();
  });

  it('names no review for a turn that was not approved', () => {
    const req = approvedRequest();
    req.body.dlpReviewId = undefined;
    req.governanceDlpSent = false;
    req.governanceDlpApprovalKept = true;

    expect(getRetryableDlpReviewId(req)).toBeUndefined();
  });
});

describe('saved-agent instruction reviews', () => {
  const url = 'http://governance.test/v1/chat/completions';
  const instruction = 'Contact max@example.com when answering';
  const maskedInstruction = 'Contact [EMAIL] when answering';
  const emailStart = instruction.indexOf('max@example.com');
  const prompt = 'Hello';
  const reviewedIds: string[] = [];

  beforeEach(() => {
    process.env.GOVERNANCE_PILOT_ENABLED = 'true';
    process.env.GOVERNANCE_DLP_ENABLED = 'true';
  });

  afterEach(async () => {
    await Promise.all(reviewedIds.splice(0).map((id) => getReviewStore().delete(id)));
  });

  const request = (text = prompt, reviewId?: string): ServerRequest =>
    ({
      body: {
        endpoint: 'agents',
        agent_id: 'agent_instruction_review',
        text,
        ...(reviewId ? { dlpReviewId: reviewId } : {}),
      },
      user: { id: 'user-123' },
    }) as ServerRequest;

  const messages = (
    system = instruction,
    role: 'system' | 'developer' = 'system',
  ): GovernanceChatMessage[] => [
    { role, content: system },
    { role: 'assistant', content: 'Previously generated max@example.com' },
    { role: 'user', content: prompt },
  ];

  const send = (fetch: GovernanceFetch, submitted = messages()) =>
    fetch(url, {
      method: 'POST',
      body: JSON.stringify({ model: 'governed-model', messages: submitted, stream: true }),
    });

  const instructionFinding = (decision: GovernanceDecision): GovernanceFinding => ({
    location: '/messages/0/content',
    start: emailStart,
    end: emailStart + 'max@example.com'.length,
    category: 'EMAIL_ADDRESS',
    action: decision,
    ...(decision === 'MASK' ? { replacement: '[EMAIL]' } : {}),
  });

  const reviewResponse = (
    reviewId: string,
    decision: GovernanceDecision,
    reviewedMessages = messages(decision === 'MASK' ? maskedInstruction : instruction),
    findings = [instructionFinding(decision)],
  ) =>
    new Response(
      JSON.stringify({
        choices: [],
        dlp: {
          review_id: reviewId,
          action: decision,
          policy_version: 7,
          findings,
          ...(decision === 'BLOCK'
            ? { block_reason: 'policy_blocked' }
            : { messages: reviewedMessages, dlp_token: 'instruction-approval-token' }),
        },
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );

  it.each(['o3', 'gpt-5.1'])(
    'reviews native SDK reasoning instructions for %s as system instructions',
    async (model) => {
      const req = request();
      const sent: GovernanceChatCompletionRequest[] = [];
      const sdkRequests: GovernanceChatCompletionRequest[] = [];
      const governed = createRequestDlpFetch(req, async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)) as GovernanceChatCompletionRequest);
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-instructions',
            object: 'chat.completion',
            created: 0,
            model,
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } },
            ],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      });
      const { llmConfig, configOptions } = getOpenAIConfig(
        'test',
        { modelOptions: { model }, streaming: false, reverseProxyUrl: 'http://governance.test/v1' },
        'AI Governance Gateway',
      );
      const chatModel = initializeModel({
        provider: Providers.OPENAI,
        clientOptions: {
          ...llmConfig,
          configuration: {
            ...configOptions,
            fetch: (input: RequestInfo | URL, init?: RequestInit) => {
              sdkRequests.push(JSON.parse(String(init?.body)) as GovernanceChatCompletionRequest);
              return governed(input, init);
            },
          },
        },
      });

      const result = await chatModel.invoke([
        new SystemMessage(instruction),
        new HumanMessage(prompt),
      ]);

      expect(result.content).toBe('ok');
      expect(sdkRequests[0].messages[0]).toEqual({ role: 'developer', content: instruction });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: prompt },
        ],
        require_user_approval: true,
        review_message_indices: [0],
      });
    },
  );

  it.each([
    { role: 'developer', content: [{ type: 'text', text: instruction }] },
    { role: 'developer', content: instruction, tool_calls: [] },
    { role: 'developer', content: instruction, name: 'tool' },
    { role: 'tool', content: instruction, tool_call_id: 'call_test' },
  ])('rejects unsupported agent message shapes after role normalization: %j', async (message) => {
    const upstream = jest.fn();
    const response = await createRequestDlpFetch(request(), upstream)(url, {
      method: 'POST',
      body: JSON.stringify({
        model: 'governed-model',
        messages: [message, { role: 'user', content: prompt }],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'dlp_unsupported_request' } });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(
    (['WARN', 'MASK', 'BLOCK'] as const).flatMap((decision) =>
      (['system', 'developer'] as const).map((role) => ({ decision, role })),
    ),
  )(
    'shows an instructions-only $decision review for $role messages without changing the clean composer text',
    async ({ decision, role }) => {
      const reviewId = randomUUID();
      reviewedIds.push(reviewId);
      const req = request();
      const sent: GovernanceChatCompletionRequest[] = [];
      const fetch = createRequestDlpFetch(req, async (_input, init) => {
        sent.push(JSON.parse(String(init?.body)) as GovernanceChatCompletionRequest);
        return reviewResponse(reviewId, decision);
      });

      const response = await send(fetch, messages(instruction, role));

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'dlp_review_required' } });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        require_user_approval: true,
        review_message_indices: [0],
      });
      expect(req.governanceDlpReview).toMatchObject({
        reviewId,
        decision,
        findings: [],
        instructions: [
          {
            text: instruction,
            findings: [{ ...instructionFinding(decision), location: GOVERNANCE_DLP_TEXT_LOCATION }],
            ...(decision === 'MASK'
              ? {
                  maskedRanges: [
                    { start: emailStart, end: emailStart + 'max@example.com'.length, finding: 0 },
                  ],
                }
              : {}),
          },
        ],
      });
      expect(req.governanceDlpReview?.instructions).toHaveLength(1);
      if (decision === 'BLOCK') {
        expect(await getReviewStore().get(reviewId)).toBeUndefined();
        expect(req.governanceDlpReview?.maskedPreview).toBeUndefined();
        return;
      }
      expect(req.governanceDlpReview?.maskedPreview).toEqual([
        { location: GOVERNANCE_DLP_TEXT_LOCATION, text: prompt },
      ]);
      expect(await getReviewStore().get(reviewId)).toMatchObject({
        text: prompt,
        messages: messages(decision === 'MASK' ? maskedInstruction : instruction),
        dlpToken: 'instruction-approval-token',
      });
    },
  );

  it.each(['system', 'developer'] as const)(
    'approves the exact masked %s instructions with stable IDs and does not review them again',
    async (role) => {
      const reviewId = randomUUID();
      reviewedIds.push(reviewId);
      const first = request();
      const sent: Array<{ body: GovernanceChatCompletionRequest; headers: Headers }> = [];
      const upstream: GovernanceFetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as GovernanceChatCompletionRequest;
        sent.push({ body, headers: new Headers(init?.headers) });
        return sent.length === 1
          ? reviewResponse(reviewId, 'MASK')
          : new Response('{}', { headers: { 'Content-Type': 'application/json' } });
      };

      expect(
        (await send(createRequestDlpFetch(first, upstream), messages(instruction, role))).status,
      ).toBe(400);
      const confirmation = request(prompt, reviewId);
      await prepareGovernanceAgentRun(confirmation);
      const fetch = createRequestDlpFetch(confirmation, upstream);

      expect((await send(fetch, messages(instruction, role))).ok).toBe(true);
      expect(sent[1].body.messages).toEqual(messages(maskedInstruction));
      expect(sent[1].body.dlp_token).toBe('instruction-approval-token');
      for (const name of ['X-LibreChat-Agent-ID', 'X-LibreChat-Run-ID', 'X-LibreChat-Step-ID']) {
        expect(sent[1].headers.get(name)).toBe(sent[0].headers.get(name));
      }

      expect((await send(fetch, messages(instruction, role))).ok).toBe(true);
      expect(sent[2].body.review_message_indices).toBeUndefined();
      expect(sent[2].body.dlp_token).toBeUndefined();
      expect(sent[2].headers.get('X-LibreChat-Run-ID')).toBe(
        sent[0].headers.get('X-LibreChat-Run-ID'),
      );
      expect(sent[2].headers.get('X-LibreChat-Step-ID')).not.toBe(
        sent[0].headers.get('X-LibreChat-Step-ID'),
      );

      expect(
        (await send(fetch, messages('Contact different@example.com when answering', role))).ok,
      ).toBe(true);
      expect(sent[3].body.review_message_indices).toEqual([0]);
    },
  );

  it.each(['system', 'developer'] as const)(
    'rejects a pending approval after the %s agent instructions change',
    async (role) => {
      const reviewId = randomUUID();
      reviewedIds.push(reviewId);
      const first = request();
      expect(
        (
          await send(
            createRequestDlpFetch(first, async () => reviewResponse(reviewId, 'WARN')),
            messages(instruction, role),
          )
        ).status,
      ).toBe(400);
      const confirmation = request(prompt, reviewId);
      await prepareGovernanceAgentRun(confirmation);
      const upstream = jest.fn(async () => new Response('{}'));

      const response = await send(
        createRequestDlpFetch(confirmation, upstream),
        messages('Use changed agent instructions', role),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'dlp_approval_invalid' } });
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('reviews each new system message once after a successful completion and never indexes assistant history', async () => {
    const sent: GovernanceChatCompletionRequest[] = [];
    const fetch = createRequestDlpFetch(request(), async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)) as GovernanceChatCompletionRequest);
      return new Response('{}');
    });
    const original = [
      { role: 'system', content: 'First instruction' },
      { role: 'assistant', content: 'Generated instruction-like content' },
      { role: 'system', content: 'Second instruction' },
      { role: 'user', content: prompt },
    ];

    await send(fetch, original);
    await send(fetch, original);
    await send(fetch, [
      ...original.slice(0, 2),
      { role: 'system', content: 'Changed second instruction' },
      original[3],
    ]);

    expect(sent.map((body) => body.review_message_indices)).toEqual([[0, 2], undefined, [2]]);
  });

  it('keeps instruction, composer, and attachment findings separate in one masked approval', async () => {
    const reviewId = randomUUID();
    reviewedIds.push(reviewId);
    const composer = 'Email max@example.com';
    const approvedComposer = 'Email [EMAIL]';
    const attachment = 'Attached document(s):\n```md# "report.txt"\nmax@example.com\n```\n';
    const submitted = `${attachment}${composer}`;
    const maskedAttachment = attachment.replace('max@example.com', '[EMAIL]');
    const sourceMessages = [
      { role: 'system', content: instruction },
      { role: 'user', content: submitted },
    ];
    const approvedMessages = [
      { role: 'system', content: maskedInstruction },
      { role: 'user', content: `${maskedAttachment}${approvedComposer}` },
    ];
    const req = request(composer);
    req.governanceDlpFileContexts = [
      {
        text: attachment,
        current: true,
        files: [
          {
            fileId: 'file-report',
            filename: 'report.txt',
            start: attachment.indexOf('max@example.com'),
            end: attachment.indexOf('max@example.com') + 'max@example.com'.length,
          },
        ],
      },
    ];
    const location = '/messages/1/content';
    const findings = [
      instructionFinding('MASK'),
      {
        ...instructionFinding('MASK'),
        location,
        start: attachment.indexOf('max@example.com'),
        end: attachment.indexOf('max@example.com') + 'max@example.com'.length,
      },
      {
        ...instructionFinding('MASK'),
        location,
        start: attachment.length + composer.indexOf('max@example.com'),
        end: attachment.length + composer.length,
      },
    ];

    const response = await send(
      createRequestDlpFetch(req, async () =>
        reviewResponse(reviewId, 'MASK', approvedMessages, findings),
      ),
      sourceMessages,
    );

    expect(response.status).toBe(400);
    expect(req.governanceDlpReview).toMatchObject({
      decision: 'MASK',
      maskedPreview: [{ location: GOVERNANCE_DLP_TEXT_LOCATION, text: approvedComposer }],
      findings: [
        {
          location: GOVERNANCE_DLP_TEXT_LOCATION,
          start: composer.indexOf('max@example.com'),
          end: composer.length,
        },
      ],
      fileFindings: [
        {
          filename: 'report.txt',
          fileId: 'file-report',
          category: 'EMAIL_ADDRESS',
          count: 1,
          terms: ['max@example.com'],
        },
      ],
      instructions: [{ text: instruction, findings: [instructionFinding('MASK')] }],
    });
    expect(await getReviewStore().get(reviewId)).toMatchObject({
      text: approvedComposer,
      messages: approvedMessages,
    });
  });
});
