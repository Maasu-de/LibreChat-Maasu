/**
 * @jest-environment @happy-dom/jest-environment
 */
import axios, { AxiosError } from 'axios';
import type { InternalAxiosRequestConfig } from 'axios';
import { setTokenHeader } from '../src/headers-helpers';
import * as frame from '../src/frame';

/**
 * The response interceptor in request.ts registers at import time when
 * `typeof window !== 'undefined'` (happy-dom provides window).
 *
 * We use axios's built-in request adapter mock to avoid real HTTP calls,
 * and verify the interceptor's behavior by observing whether a 401 triggers
 * a refresh POST or is immediately rejected.
 *
 * happy-dom is used instead of jsdom because it allows overriding
 * window.location via Object.defineProperty, which jsdom 26+ blocks.
 */

const mockAdapter = jest.fn();
let originalAdapter: typeof axios.defaults.adapter;
let savedLocation: Location;

type RetryableAdapterConfig = InternalAxiosRequestConfig & { _retry?: boolean };

function createAdapterResponse(config: InternalAxiosRequestConfig, data: unknown = {}) {
  return Promise.resolve({
    data,
    status: 200,
    headers: {},
    config,
  });
}

function create401Error(config: InternalAxiosRequestConfig) {
  return Promise.reject(
    new AxiosError('Unauthorized', undefined, config, undefined, {
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      data: {},
      config,
    }),
  );
}

function getCallsForUrl(urlPart: string) {
  return mockAdapter.mock.calls.filter(([config]) => config.url?.includes(urlPart) === true);
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForAdapterCall(urlPart: string) {
  for (let i = 0; i < 10; i++) {
    if (getCallsForUrl(urlPart).length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`Adapter was not called for ${urlPart}`);
}

function createJwt(expiresAtMs: number) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAtMs / 1000) })).toString(
    'base64url',
  );
  return `header.${payload}.signature`;
}

beforeAll(async () => {
  originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = mockAdapter;

  await import('../src/request');
});

beforeEach(() => {
  mockAdapter.mockReset();
  savedLocation = window.location;
});

afterAll(() => {
  axios.defaults.adapter = originalAdapter;
});

afterEach(() => {
  delete axios.defaults.headers.common['Authorization'];
  window.localStorage.clear();
  delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
  Object.defineProperty(window, 'location', {
    value: savedLocation,
    writable: true,
    configurable: true,
  });
});

function setWindowLocation(overrides: Partial<Location>) {
  Object.defineProperty(window, 'location', {
    value: { ...window.location, ...overrides },
    writable: true,
    configurable: true,
  });
}

function setTrackedWindowLocation(overrides: Partial<Location>) {
  let href = overrides.href ?? window.location.href;
  const hrefWrites: string[] = [];
  Object.defineProperty(window, 'location', {
    value: {
      ...window.location,
      ...overrides,
      get href() {
        return href;
      },
      set href(value: string) {
        hrefWrites.push(value);
        href = value;
      },
    },
    writable: true,
    configurable: true,
  });
  return hrefWrites;
}

describe('axios 401 interceptor — Authorization header guard', () => {
  it('skips refresh and rejects when Authorization header is cleared', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('attempts refresh on shared link page even without Authorization header', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: 'new-token' },
      status: 200,
      headers: {},
      config: {},
    });

    mockAdapter.mockResolvedValueOnce({
      data: { sharedLink: {} },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // may reject depending on exact flow
    }

    expect(mockAdapter.mock.calls.length).toBe(3);

    const refreshCall = mockAdapter.mock.calls[1];
    expect(refreshCall[0].url).toContain('api/auth/refresh');
  });

  it('does not refresh or redirect for unrelated 401s on public shared link pages', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/mcp/servers', headers: {} },
    });

    try {
      await axios.get('/api/mcp/servers');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBe('http://localhost/share/abc123');
  });

  it('keeps a public share open when optional viewer recovery returns no token', async () => {
    const { default: request } = await import('../src/request');
    const { getUser } = await import('../src/data-service');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
    });
    mockAdapter
      .mockImplementationOnce(create401Error)
      .mockImplementationOnce((config) => createAdapterResponse(config, {}));

    await expect(request.withOptionalShareAuth(getUser)).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toEqual([]);
  });

  it('retains the optional request when session recovery itself returns 401', async () => {
    const { default: request } = await import('../src/request');
    const { getUser } = await import('../src/data-service');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
    });
    mockAdapter.mockImplementationOnce(create401Error).mockImplementationOnce(create401Error);

    await expect(request.withOptionalShareAuth(getUser)).rejects.toMatchObject({
      config: { url: '/api/user', optionalAuth: true },
      response: { status: 401 },
    });
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toEqual([]);
  });

  it('uses the same optional recovery budget for proactive and reactive renewal', async () => {
    const { default: request } = await import('../src/request');
    const { getUser } = await import('../src/data-service');
    const reload = jest.fn();
    setWindowLocation({ pathname: '/share/abc123', reload });
    setTokenHeader(createJwt(Date.now() + 60_000));
    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
      config.url?.includes('/api/auth/refresh')
        ? createAdapterResponse(config, { token: createJwt(Date.now() + 90_000) })
        : create401Error(config),
    );

    await expect(request.withOptionalShareAuth(getUser)).rejects.toMatchObject({
      response: { status: 401 },
    });
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(getCallsForUrl('/api/user')).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('forwards the existing MCP tool listing cancellation signal', async () => {
    const { getMCPTools } = await import('../src/data-service');
    const { signal } = new AbortController();
    mockAdapter.mockImplementationOnce((config) => createAdapterResponse(config, { servers: {} }));

    await getMCPTools(true, signal);

    expect(getCallsForUrl('/api/mcp/tools?view=runtime')[0]?.[0].signal).toBe(signal);
  });

  it.each([
    [
      'viewer',
      (service: typeof import('../src/data-service')) => service.getUser({ optionalAuth: true }),
    ],
    [
      'startup config',
      (service: typeof import('../src/data-service')) =>
        service.getStartupConfig({ optionalAuth: true }),
    ],
    [
      'MCP servers',
      (service: typeof import('../src/data-service')) =>
        service.getMCPServers(true, { optionalAuth: true }),
    ],
    [
      'MCP connection status',
      (service: typeof import('../src/data-service')) =>
        service.getMCPConnectionStatus(true, { optionalAuth: true }),
    ],
    [
      'MCP tools',
      (service: typeof import('../src/data-service')) =>
        service.getMCPTools(true, { optionalAuth: true }),
    ],
  ] as const)(
    'keeps the share open when the gateway ends a session during %s',
    async (_name, read) => {
      const service = await import('../src/data-service');
      const reload = jest.fn();
      setWindowLocation({ pathname: '/share/abc123', reload });
      setTokenHeader('old-token');
      mockAdapter.mockImplementationOnce((config) =>
        Promise.reject({
          config,
          response: { status: 401, data: { code: 'AUTHENTICATION_REQUIRED' } },
        }),
      );

      await expect(read(service)).rejects.toMatchObject({
        response: { status: 401 },
      });
      expect(mockAdapter).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it('does not treat nested share routes as public shared link pages', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/foo/share/abc123',
      pathname: '/foo/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('does not treat nested API share paths as shared message requests', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/foo/api/share/abc123', method: 'get', headers: {} },
    });

    try {
      await axios.get('/foo/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('does not bypass guard when share/ appears only in query params', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/c/chat?ref=share/token',
      pathname: '/c/chat',
      search: '?ref=share/token',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(mockAdapter).toHaveBeenCalledTimes(1);
  });

  it('redirects to login with redirect_to when unauthenticated on share page and refresh fails', async () => {
    expect.assertions(1);
    setTokenHeader(undefined);

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
  });

  it('redirects to login with redirect_to when authenticated and refresh returns no token on share page', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/share/abc123',
      pathname: '/share/abc123',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/share/abc123', method: 'get', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/share/abc123');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fshare%2Fabc123');
  });

  it('redirects to login with redirect_to when refresh returns no token on regular page', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/c/some-conversation',
      pathname: '/c/some-conversation',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login?redirect_to=%2Fc%2Fsome-conversation');
  });

  it('redirects to plain /login without redirect_to when already on a login path', async () => {
    expect.assertions(1);
    setTokenHeader('some-token');

    setWindowLocation({
      href: 'http://localhost/login/2fa',
      pathname: '/login/2fa',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {} },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: '' },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // expected rejection
    }

    expect(window.location.href).toBe('/login');
  });

  it('attempts refresh when Authorization header is present', async () => {
    expect.assertions(2);
    setTokenHeader('valid-token');

    mockAdapter.mockRejectedValueOnce({
      response: { status: 401 },
      config: { url: '/api/messages', headers: {}, _retry: false },
    });

    mockAdapter.mockResolvedValueOnce({
      data: { token: 'new-token' },
      status: 200,
      headers: {},
      config: {},
    });

    mockAdapter.mockResolvedValueOnce({
      data: { messages: [] },
      status: 200,
      headers: {},
      config: {},
    });

    try {
      await axios.get('/api/messages');
    } catch {
      // may reject depending on exact flow
    }

    expect(mockAdapter.mock.calls.length).toBe(3);

    const refreshCall = mockAdapter.mock.calls[1];
    expect(refreshCall[0].url).toContain('api/auth/refresh');
  });

  it('coalesces concurrent 401 responses into one refresh and retries with the new token', async () => {
    expect.assertions(3);
    setTokenHeader('expired-token');

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'new-token' });
      }
      if (config._retry === true) {
        return createAdapterResponse(config, { ok: true });
      }
      return create401Error(config);
    });

    const responses = await Promise.all([
      axios.get('/api/messages'),
      axios.get('/api/convos'),
      axios.get('/api/files'),
    ]);

    expect(responses.map((response) => response.data)).toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(
      mockAdapter.mock.calls
        .filter(([config]) => (config as RetryableAdapterConfig)._retry === true)
        .every(([config]) => config.headers?.Authorization === 'Bearer new-token'),
    ).toBe(true);
  });

  it('holds new requests behind an in-flight auth recovery', async () => {
    expect.assertions(4);
    setTokenHeader('expired-token');
    const refresh = createDeferred<string>();

    mockAdapter.mockImplementation((config: RetryableAdapterConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return refresh.promise.then((token) => createAdapterResponse(config, { token }));
      }
      if (config.url === '/api/messages' && config._retry !== true) {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });

    const firstRequest = axios.get('/api/messages');
    await waitForAdapterCall('/api/auth/refresh');

    const secondRequest = axios.get('/api/projects');
    await Promise.resolve();

    expect(getCallsForUrl('/api/projects')).toHaveLength(0);

    refresh.resolve('new-token');
    const responses = await Promise.all([firstRequest, secondRequest]);
    expect(responses.map((response) => response.data)).toEqual([{ ok: true }, { ok: true }]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(getCallsForUrl('/api/projects')[0][0].headers?.Authorization).toBe('Bearer new-token');
  });

  it('redirects once when a burst of 401s cannot refresh a token', async () => {
    expect.assertions(3);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: '' });
      }
      return create401Error(config);
    });

    await Promise.allSettled([
      axios.get('/api/messages'),
      axios.get('/api/convos'),
      axios.get('/api/files'),
    ]);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toHaveLength(1);
    expect(hrefWrites[0]).toBe('/login?redirect_to=%2Fc%2Frace');
  });

  it('keeps redirect deduping when the storage timestamp is corrupted', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');
    const hrefWrites = setTrackedWindowLocation({
      href: 'http://localhost/c/race',
      pathname: '/c/race',
      search: '',
      hash: '',
    } as Partial<Location>);

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: '' });
      }
      return create401Error(config);
    });

    await axios.get('/api/messages').catch(() => undefined);
    window.localStorage.setItem('librechat.auth.redirect.startedAt', 'not-a-number');
    await axios.get('/api/convos').catch(() => undefined);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(hrefWrites).toEqual(['/login?redirect_to=%2Fc%2Frace']);
  });

  it('refreshes a near-expiry bearer token before sending a request', async () => {
    expect.assertions(4);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'fresh-token' });
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/messages');

    expect(response.data).toEqual({ ok: true });

    expect(mockAdapter.mock.calls[0][0].url).toContain('/api/auth/refresh');
    expect(mockAdapter.mock.calls[1][0].url).toBe('/api/messages');
    expect(mockAdapter.mock.calls[1][0].headers?.Authorization).toBe('Bearer fresh-token');
  });

  it('does not wait on the in-flight recovery when the refresh request itself fails', async () => {
    expect.assertions(3);
    setTokenHeader(createJwt(Date.now() + 60_000));

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });

    const response = await axios.get('/api/messages');

    expect(response.data).toEqual({ ok: true });
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(getCallsForUrl('/api/messages')).toHaveLength(1);
  });
});

describe('axios 401 interceptor — governance SSO gateway', () => {
  function createGatewaySessionEndedError(config: InternalAxiosRequestConfig) {
    return Promise.reject({
      response: { status: 401, data: { code: 'AUTHENTICATION_REQUIRED' } },
      config,
    });
  }

  function trackReloads() {
    const reload = jest.fn();
    setWindowLocation({ reload } as Partial<Location>);
    return reload;
  }

  it('reloads once without refreshing when concurrent requests find the session ended', async () => {
    expect.assertions(3);
    setTokenHeader('valid-token');
    const reload = trackReloads();

    mockAdapter.mockImplementation(createGatewaySessionEndedError);

    const results = await Promise.allSettled([
      axios.get('/api/messages'),
      axios.get('/api/convos'),
      axios.get('/api/files'),
    ]);

    expect(results.every(({ status }) => status === 'rejected')).toBe(true);
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads when the gateway rejects a token refresh from a stream', async () => {
    expect.assertions(2);
    setTokenHeader('valid-token');
    const reload = trackReloads();
    const { default: request } = await import('../src/request');

    mockAdapter.mockImplementation(createGatewaySessionEndedError);

    await expect(request.refreshToken()).rejects.toBeDefined();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(['proactive', 'reactive'])(
    'keeps optional %s gateway renewal failures local to the shared view',
    async (mode) => {
      const { getUser } = await import('../src/data-service');
      const { default: request } = await import('../src/request');
      const reload = jest.fn();
      setWindowLocation({ pathname: '/share/abc123', reload });
      setTokenHeader(mode === 'proactive' ? createJwt(Date.now() + 60_000) : 'old-token');
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        config.url?.includes('/api/auth/refresh')
          ? createGatewaySessionEndedError(config)
          : create401Error(config),
      );

      await expect(request.withOptionalShareAuth(getUser)).rejects.toBeDefined();
      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
      expect(getCallsForUrl('/api/user')).toHaveLength(mode === 'proactive' ? 0 : 1);
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it.each(['proactive', 'reactive'])(
    'retains required gateway navigation during %s renewal of protected share data',
    async (mode) => {
      const reload = jest.fn();
      setWindowLocation({ pathname: '/share/abc123', reload });
      setTokenHeader(mode === 'proactive' ? createJwt(Date.now() + 60_000) : 'old-token');
      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        config.url?.includes('/api/auth/refresh')
          ? createGatewaySessionEndedError(config)
          : create401Error(config),
      );

      await expect(axios.get('/api/share/abc123')).rejects.toBeDefined();
      expect(reload).toHaveBeenCalledTimes(1);
    },
  );

  it('does not reload while logout is navigating away', async () => {
    expect.assertions(2);
    setTokenHeader(undefined);
    const reload = trackReloads();

    mockAdapter.mockImplementation(createGatewaySessionEndedError);

    await axios.get('/api/messages').catch(() => undefined);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
  });

  it.each([['/health'], ['/_sso/session']])(
    'does not refresh a near-expiry token before the automatic %s check',
    async (url) => {
      expect.assertions(2);
      setTokenHeader(createJwt(Date.now() + 60_000));

      mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) =>
        createAdapterResponse(config, 'OK'),
      );

      await axios.get(url);

      expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
      expect(mockAdapter.mock.calls[0][0].url).toBe(url);
    },
  );

  it('uses top-level sign-in when the embedded MCP session watcher expires', async () => {
    setTokenHeader('valid-token');
    const reload = trackReloads();
    const redirect = jest.spyOn(frame, 'redirectMCPFrameToLogin').mockReturnValue(true);
    mockAdapter.mockImplementation(createGatewaySessionEndedError);

    await axios.get('/_sso/session').catch(() => undefined);

    expect(redirect).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
  });

  it('reloads when the session watcher finds the session ended', async () => {
    expect.assertions(2);
    setTokenHeader('valid-token');
    const reload = trackReloads();

    mockAdapter.mockImplementation(createGatewaySessionEndedError);

    await axios.get('/_sso/session').catch(() => undefined);

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('keeps refreshing for LibreChat 401s without the gateway code', async () => {
    expect.assertions(2);
    setTokenHeader('expired-token');
    const reload = trackReloads();

    mockAdapter.mockImplementation((config: InternalAxiosRequestConfig) => {
      if (config.url?.includes('/api/auth/refresh') === true) {
        return createAdapterResponse(config, { token: 'new-token' });
      }
      if (getCallsForUrl('/api/messages').length === 1) {
        return create401Error(config);
      }
      return createAdapterResponse(config, { ok: true });
    });

    await axios.get('/api/messages');

    expect(getCallsForUrl('/api/auth/refresh')).toHaveLength(1);
    expect(reload).not.toHaveBeenCalled();
  });
});
