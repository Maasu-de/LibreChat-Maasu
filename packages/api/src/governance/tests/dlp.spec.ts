import { randomUUID } from 'crypto';
import { Providers, initializeModel } from '@librechat/agents';
import { HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import {
  Constants,
  ContentTypes,
  GOVERNANCE_ENDPOINT,
  GOVERNANCE_DLP_TEXT_LOCATION,
} from 'librechat-data-provider';
import type {
  Agent,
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
  prepareComparisonApproval,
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

const comparisonBranch = (model: string, fetch: GovernanceFetch) => ({
  id: 'ephemeral',
  model,
  model_parameters: { configuration: { fetch } },
});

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
        headers: { 'X-Existing-Header': 'kept' },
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

it('displays conversation warnings alongside a single masked send', async () => {
  const text = 'Email me at max@example.com';
  const messages = [
    { role: 'user', content: 'Earlier context' },
    { role: 'user', content: text },
  ];
  const approved = [messages[0], { role: 'user', content: 'Email me at [EMAIL]' }];
  const fetch = jest.fn(
    async () =>
      new Response(
        JSON.stringify({
          dlp: {
            policy_schema: 'governance.policy/v2',
            review_id: 'scoped-context-review',
            action: 'MASK',
            messages: approved,
            dlp_token: 'bound',
            findings: [
              {
                location: '/messages/0/content',
                category: 'PHONE_NUMBER',
                action: 'WARN',
                start: 0,
                end: 7,
              },
              {
                location: '/messages/1/content',
                category: 'EMAIL_ADDRESS',
                action: 'MASK',
                start: 12,
                end: 27,
                replacement: '[EMAIL]',
              },
            ],
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
  );
  const onReview = jest.fn();
  const governed = createGovernanceDlpFetch({
    userId: 'user-123',
    text,
    fetch,
    onReview,
    reviews: getReviewStore(),
  });
  const response = await governed('http://governance.test/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'governed-model', messages }),
  });
  expect(response.status).toBe(400);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onReview).toHaveBeenCalledWith(
    expect.objectContaining({
      decision: 'MASK',
      contextFindings: [{ category: 'PHONE_NUMBER', action: 'WARN', count: 1 }],
    }),
  );
  expect(await getReviewStore().get('scoped-context-review')).toMatchObject({ messages: approved });
});

describe('two-model comparison', () => {
  const text = 'Please email max@example.com today';
  let reviewCount = 0;

  const comparisonRequest = (body: Record<string, string> = {}): ServerRequest =>
    ({
      body: { text, addedConvo: { model: 'second-model' }, ...body },
      user: { id: 'user-123' } as ServerRequest['user'],
    }) as ServerRequest;

  const sse = (data: object): Response =>
    new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    });

  const completion = (): Response => sse({ choices: [{ delta: { content: 'Hi' } }] });

  const review = (action: 'WARN' | 'MASK' | 'BLOCK'): Response =>
    sse({
      choices: [],
      dlp: {
        review_id: `comparison-review-${++reviewCount}`,
        action,
        findings: [
          {
            location: '/messages/0/content',
            start: 13,
            end: 28,
            category: 'EMAIL_ADDRESS',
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
              dlp_token: 'approval-token',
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

  it('sends the approved text to both models with one approval', async () => {
    await getReviewStore().set(
      'approved-review',
      {
        userId: 'user-123',
        model: 'first-model',
        text,
        messages: [{ role: 'user', content: text }],
        dlpToken: 'earlier-token',
        masks: [{ start: 13, end: 20, category: 'EMAIL_ADDRESS' }],
        maskedFileIds: ['file-report'],
      },
      60_000,
    );
    const req = comparisonRequest({ dlpReviewId: 'approved-review' });
    const upstreamFetch = jest.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
        String(init?.body).includes('dlp_token') ? completion() : review('WARN'),
    );

    const responses = await Promise.all([
      send(createRequestDlpFetch(req, upstreamFetch)),
      send(createRequestDlpFetch(req, upstreamFetch)),
    ]);

    expect(await Promise.all(responses.map(responseText))).toEqual(['Hi', 'Hi']);
    const approvals = upstreamFetch.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)))
      .filter((body) => body.dlp_token != null);
    expect(approvals).toHaveLength(2);
    expect(approvals.every((body) => body.dlp_token === 'approval-token')).toBe(true);
    expect(await getReviewStore().get('approved-review')).toBeUndefined();
    expect(isDlpUnsent(req)).toBe(false);
    expect(req.governanceDlpReview).toBeUndefined();
    expect(req.governanceDlpMasked).toEqual({
      masks: [{ start: 13, end: 20, category: 'EMAIL_ADDRESS' }],
      maskedFileIds: ['file-report'],
    });
  });

  it('keeps the approved masks when both models answer the approved text directly', async () => {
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
    const req = comparisonRequest({ dlpReviewId: 'approved-review' });
    let maskedWhenSent: unknown;
    const upstreamFetch = jest.fn(async (): Promise<Response> => {
      maskedWhenSent ??= req.governanceDlpMasked;
      return completion();
    });

    const responses = await Promise.all([
      send(createRequestDlpFetch(req, upstreamFetch)),
      send(createRequestDlpFetch(req, upstreamFetch)),
    ]);

    expect(await Promise.all(responses.map(responseText))).toEqual(['Hi', 'Hi']);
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

    await Promise.all([
      send(createRequestDlpFetch(req, async () => completion())),
      send(createRequestDlpFetch(req, async () => completion())),
    ]);

    expect(req.governanceDlpMasked).toBeUndefined();
  });

  it('sends only the receiver and stored messages bound to a scoped comparison approval', async () => {
    const messages = [{ role: 'user', content: 'This is the exact reviewed context.' }];
    await getReviewStore().set(
      'scoped-review',
      {
        policySchema: 'governance.policy/v2',
        userId: 'user-123',
        model: 'second-model',
        text,
        messages,
        dlpToken: 'receiver-bound-token',
      },
      60_000,
    );
    const req = comparisonRequest({ dlpReviewId: 'scoped-review' });
    const upstreamFetch = jest.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      completion(),
    );
    const primary = createRequestDlpFetch(req, upstreamFetch);
    const added = createRequestDlpFetch(req, upstreamFetch);
    await prepareComparisonApproval(
      req,
      comparisonBranch('first-model', primary),
      comparisonBranch('second-model', added),
    );

    const [peer, reviewed] = await Promise.all([
      send(primary, undefined, 'first-model'),
      send(added, undefined, 'second-model'),
    ]);

    expect(await responseText(reviewed)).toBe('Hi');
    expect(await responseText(peer)).not.toBe('Hi');
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(upstreamFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: 'second-model',
      messages,
      dlp_token: 'receiver-bound-token',
    });
  });

  it.each(['first-model', 'second-model'])(
    'assigns a single owner when both branches request %s and headers are delayed',
    async (model) => {
      jest.useFakeTimers();
      const reviewId = randomUUID();
      try {
        await getReviewStore().set(
          reviewId,
          {
            policySchema: 'governance.policy/v2',
            userId: 'user-123',
            model,
            text,
            messages: [{ role: 'user', content: text }],
            expiresAt: Math.floor(Date.now() / 1000) + 60,
            dlpToken: 'receiver-bound-token',
          },
          60_000,
        );
        const req = comparisonRequest({ dlpReviewId: reviewId });
        let answer = (_response: Response) => {};
        const pending = new Promise<Response>((resolve) => {
          answer = resolve;
        });
        const upstream = jest.fn(() => pending);
        const owner = createRequestDlpFetch(req, upstream);
        const peerFetch = createRequestDlpFetch(req, upstream);
        await prepareComparisonApproval(
          req,
          comparisonBranch(model, owner),
          comparisonBranch(model, peerFetch),
        );
        const peer = send(peerFetch, undefined, model);
        const reviewed = send(owner, undefined, model);
        await jest.advanceTimersByTimeAsync(0);
        expect(upstream).toHaveBeenCalledTimes(1);

        const overlap = send(owner, undefined, model);
        await jest.advanceTimersByTimeAsync(31_000);
        for (const notice of await Promise.all([peer, overlap])) {
          expect(notice.status).toBe(200);
          expect(await responseText(notice)).toContain('needs your review first');
        }
        expect(isDlpUnsent(req)).toBe(true);
        answer(completion());
        expect(await responseText(await reviewed)).toBe('Hi');
        expect(isDlpUnsent(req)).toBe(false);
        expect(upstream).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
        await getReviewStore().delete(reviewId);
      }
    },
  );

  it.each(['primary', 'added'])(
    'releases the peer before a delayed %s branch starts',
    async (ownerBranch) => {
      jest.useFakeTimers();
      const reviewId = randomUUID();
      try {
        await getReviewStore().set(
          reviewId,
          {
            policySchema: 'governance.policy/v2',
            userId: 'user-123',
            model: 'second-model',
            text,
            messages: [{ role: 'user', content: text }],
            expiresAt: Math.floor(Date.now() / 1000) + 120,
            dlpToken: 'receiver-bound-token',
          },
          120_000,
        );
        const req = comparisonRequest({ dlpReviewId: reviewId });
        let answer = (_response: Response) => {};
        const pending = new Promise<Response>((resolve) => {
          answer = resolve;
        });
        const upstream = jest.fn(() => pending);
        const owner = createRequestDlpFetch(req, upstream);
        const peerFetch = createRequestDlpFetch(req, upstream);
        const reviewedBranch = comparisonBranch('second-model', owner);
        const otherBranch = comparisonBranch('first-model', peerFetch);
        const [primary, added] =
          ownerBranch === 'primary' ? [reviewedBranch, otherBranch] : [otherBranch, reviewedBranch];
        await prepareComparisonApproval(req, primary, added);
        const peer = send(peerFetch, undefined, 'first-model');
        const overlap = send(peerFetch, undefined, 'first-model');
        await jest.advanceTimersByTimeAsync(31_000);
        expect(upstream).not.toHaveBeenCalled();
        expect((await Promise.all([peer, overlap])).map((response) => response.status)).toEqual([
          200, 200,
        ]);
        expect(isDlpUnsent(req)).toBe(true);
        const reviewed = send(owner, undefined, 'second-model');
        await jest.advanceTimersByTimeAsync(31_000);
        expect(upstream).toHaveBeenCalledTimes(1);
        answer(completion());
        expect(await responseText(await reviewed)).toBe('Hi');
        expect(upstream).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
        await getReviewStore().delete(reviewId);
      }
    },
  );

  it('keeps the comparison unsent when the scoped receiver rejects its approval', async () => {
    await getReviewStore().set(
      'rejected-scoped-review',
      {
        policySchema: 'governance.policy/v2',
        userId: 'user-123',
        model: 'second-model',
        text,
        messages: [{ role: 'user', content: text }],
        dlpToken: 'expired-gateway-token',
      },
      60_000,
    );
    const req = comparisonRequest({ dlpReviewId: 'rejected-scoped-review' });
    const upstream = jest.fn(async () => new Response(null, { status: 409 }));
    const primary = createRequestDlpFetch(req, upstream);
    const added = createRequestDlpFetch(req, upstream);
    await prepareComparisonApproval(
      req,
      comparisonBranch('first-model', primary),
      comparisonBranch('second-model', added),
    );

    const [peer, reviewed] = await Promise.all([
      send(primary, undefined, 'first-model'),
      send(added, undefined, 'second-model'),
    ]);

    expect(peer.status).toBe(200);
    expect(reviewed.status).toBe(409);
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(isDlpUnsent(req)).toBe(true);
    expect(getRetryableDlpReviewId(req)).toBeUndefined();
  });

  it('declines an approval when neither branch requests its receiver', async () => {
    const reviewId = randomUUID();
    const stored = {
      policySchema: 'governance.policy/v2' as const,
      userId: 'user-123',
      model: 'reviewed-model',
      text,
      messages: [{ role: 'user', content: text }],
      dlpToken: 'receiver-bound-token',
    };
    await getReviewStore().set(reviewId, stored, 60_000);
    try {
      const req = comparisonRequest({ dlpReviewId: reviewId, model: 'reviewed-model' });
      const upstream = jest.fn(async () => completion());
      const primary = createRequestDlpFetch(req, upstream);
      const added = createRequestDlpFetch(req, upstream);
      await prepareComparisonApproval(
        req,
        comparisonBranch('first-model', primary),
        comparisonBranch('second-model', added),
      );
      const responses = await Promise.all([
        send(primary, undefined, 'first-model'),
        send(added, undefined, 'second-model'),
      ]);
      expect(responses.map((response) => response.status)).toEqual([400, 400]);
      expect(upstream).not.toHaveBeenCalled();
      expect(isDlpUnsent(req)).toBe(true);
      expect(await getReviewStore().get(reviewId)).toEqual(stored);
    } finally {
      await getReviewStore().delete(reviewId);
    }
  });

  it.each([
    ['503', 'first-model'],
    ['503', 'second-model'],
    ['network error', 'first-model'],
    ['network error', 'second-model'],
  ])('surfaces retry after a comparison %s with peer %s', async (failure, peerModel) => {
    const reviewId = randomUUID();
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    const messages = [{ role: 'user', content: text }];
    const stored = {
      policySchema: 'governance.policy/v2' as const,
      userId: 'user-123',
      model: 'second-model',
      text,
      messages,
      dlpToken: 'receiver-bound-token',
      expiresAt,
    };
    await getReviewStore().set(reviewId, stored, 60_000);
    try {
      const req = comparisonRequest({ dlpReviewId: reviewId });
      const upstream = jest.fn<Promise<Response>, Parameters<GovernanceFetch>>();
      if (failure === '503') {
        upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
      } else {
        upstream.mockRejectedValueOnce(new Error('Connection interrupted'));
      }
      upstream.mockImplementation(async () => completion());

      const owner = createRequestDlpFetch(req, upstream);
      const peerFetch = createRequestDlpFetch(req, upstream);
      await prepareComparisonApproval(
        req,
        comparisonBranch('second-model', owner),
        comparisonBranch(peerModel, peerFetch),
      );
      const [reviewed, peer] = await Promise.allSettled([
        send(owner, undefined, 'second-model'),
        send(peerFetch, undefined, peerModel),
      ]);

      expect(peer).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
      if (failure === '503') {
        expect(reviewed).toMatchObject({ status: 'fulfilled', value: { status: 503 } });
      } else {
        expect(reviewed).toMatchObject({
          status: 'rejected',
          reason: new Error('Connection interrupted'),
        });
      }
      expect(getRetryableDlpReviewId(req)).toBe(reviewId);
      expect(await getReviewStore().get(reviewId)).toEqual(stored);

      const retry = failure === '503' ? req : comparisonRequest({ dlpReviewId: reviewId });
      const retryFetch = failure === '503' ? owner : createRequestDlpFetch(retry, upstream);
      if (retry !== req) {
        await prepareComparisonApproval(retry, comparisonBranch('second-model', retryFetch));
      }
      const retried = await send(retryFetch, undefined, 'second-model');
      expect(await responseText(retried)).toBe('Hi');
      expect(getRetryableDlpReviewId(retry)).toBeUndefined();
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(JSON.parse(String(upstream.mock.calls[1][1]?.body))).toMatchObject({
        model: 'second-model',
        messages,
        dlp_token: stored.dlpToken,
      });
    } finally {
      await getReviewStore().delete(reviewId);
    }
  });

  it('stops an expired approval before sending the previously approved text', async () => {
    const req = comparisonRequest({ dlpReviewId: 'expired-review' });
    const upstream = jest.fn(async () => review('WARN'));

    const responses = await Promise.all([
      send(createRequestDlpFetch(req, upstream)),
      send(createRequestDlpFetch(req, upstream)),
    ]);

    expect(responses.map((response) => response.status)).toEqual([400, 400]);
    expect(upstream).not.toHaveBeenCalled();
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

  describe('approval after model discovery changes', () => {
    const agent: Agent = {
      id: 'ephemeral',
      provider: GOVERNANCE_ENDPOINT,
      model: 'governed-model',
      name: null,
      description: null,
      avatar: null,
      created_at: 0,
      model_parameters: {} as Agent['model_parameters'],
    };
    const validate = (req: ServerRequest, selected = agent) =>
      validateAgentModel({
        req,
        res: {} as Parameters<typeof validateAgentModel>[0]['res'],
        agent: selected,
        modelsConfig: { [selected.provider]: ['another-model'] },
        logViolation: jest.fn(),
        allowGovernedApproval: true,
      });

    beforeEach(async () => {
      process.env.GOVERNANCE_PILOT_ENABLED = 'true';
      process.env.GOVERNANCE_DLP_ENABLED = 'true';
      await getReviewStore().set(
        reviewId,
        {
          userId: 'user-123',
          policySchema: 'governance.policy/v2',
          model: 'governed-model',
          text,
          messages,
          dlpToken: 'approval-token',
          expiresAt: Math.floor(Date.now() / 1000) + 60,
        },
        60_000,
      );
    });

    it('forwards the original token when the reviewed model is absent from discovery', async () => {
      const req = approvedRequest();
      expect(await validate(req)).toEqual({ isValid: true });

      const upstream = jest.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(null, { status: 403 }),
      );
      const response = await send(createRequestDlpFetch(req, upstream));
      expect(response.status).toBe(403);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toMatchObject({
        model: agent.model,
        messages,
        dlp_token: 'approval-token',
      });
    });

    it('admits both comparison branches when the reviewed model and its peer are absent', async () => {
      const req = approvedRequest();
      req.body.endpoint = GOVERNANCE_ENDPOINT;
      req.body.model = 'peer-model';
      req.body.addedConvo = {
        endpoint: GOVERNANCE_ENDPOINT as TConversation['endpoint'],
        model: 'governed-model',
      };
      expect(await validate(req, { ...agent, model: 'peer-model' })).toEqual({ isValid: true });
      expect(await validate(req)).toEqual({ isValid: true });
    });

    it('still enforces discovery for new selections and approvals with mismatched bindings', async () => {
      const req = approvedRequest();
      expect(await validate(req, { ...agent, model: 'unreviewed-model' })).toMatchObject({
        isValid: false,
      });
      expect(await validate(req, { ...agent, provider: 'another-endpoint' })).toMatchObject({
        isValid: false,
      });
      req.body.text = 'Edited text';
      expect(await validate(req)).toMatchObject({ isValid: false });
      req.body.text = text;
      req.user = { id: 'another-user' } as ServerRequest['user'];
      expect(await validate(req)).toMatchObject({ isValid: false });
      req.user = approvedRequest().user;
      req.body.dlpReviewId = undefined;
      expect(await validate(req)).toMatchObject({ isValid: false });
    });

    it('does not admit an expired approval when its cache entry is still present', async () => {
      const stored = await getReviewStore().get(reviewId);
      if (!stored) {
        throw new Error('Expected a stored review');
      }
      await getReviewStore().set(reviewId, { ...stored, expiresAt: 1 }, 60_000);
      expect(await validate(approvedRequest())).toMatchObject({ isValid: false });
    });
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

  it('does not restore a comparison approval that expires while the send is pending', async () => {
    const stored = await getReviewStore().get(reviewId);
    if (!stored) {
      throw new Error('Expected a stored review');
    }
    const expiresAt = Math.floor(Date.now() / 1000) + 60;
    await getReviewStore().set(
      reviewId,
      { ...stored, policySchema: 'governance.policy/v2', expiresAt },
      60_000,
    );
    const req = approvedRequest();
    req.body.addedConvo = { model: 'peer-model' };
    const clock = jest.spyOn(Date, 'now');
    try {
      const governedFetch = createRequestDlpFetch(req, async () => {
        clock.mockReturnValue(expiresAt * 1000);
        return new Response(null, { status: 503 });
      });
      await prepareComparisonApproval(req, comparisonBranch('governed-model', governedFetch));
      expect((await send(governedFetch)).status).toBe(503);
      expect(getRetryableDlpReviewId(req)).toBeUndefined();
      expect(await getReviewStore().get(reviewId)).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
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
