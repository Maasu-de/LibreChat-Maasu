import { Keyv } from 'keyv';
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { MCPOAuthTokens } from './types';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthDestinationRejectedError } from '~/mcp/errors';
import * as hardenedFetch from './hardenedFetch';
import { MCPOAuthHandler } from './handler';
import { probeResourceMetadataHint } from './resourceHint';

jest.mock('@modelcontextprotocol/sdk/client/auth.js', () => ({
  ...jest.requireActual('@modelcontextprotocol/sdk/client/auth.js'),
  discoverAuthorizationServerMetadata: jest.fn(),
  discoverOAuthProtectedResourceMetadata: jest.fn(),
}));
jest.mock('./resourceHint', () => ({ probeResourceMetadataHint: jest.fn() }));

const serverUrl = 'https://mcp.example/mcp';
const authorizationMetadata = {
  issuer: 'https://mcp.example',
  authorization_endpoint: 'https://mcp.example/authorize',
  token_endpoint: 'https://mcp.example/token',
  response_types_supported: ['code'],
};

const discoverScope = async (url: string, allowedDomains?: string[]) =>
  (await MCPOAuthHandler.discoverAuthorizationDefinition(url, allowedDomains))?.authorizationScope;

describe('MCPOAuthHandler.discoverAuthorizationDefinition', () => {
  const noHint = { bearerChallenge: false, headAuthChallenge: false };

  beforeEach(() => jest.mocked(probeResourceMetadataHint).mockResolvedValue(noHint));
  afterEach(() => jest.restoreAllMocks());

  it.each([[undefined], [[]]])(
    'treats resource scopes %j as unknown if the authorization server fallback was not discovered',
    async (scopes_supported) => {
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        scopes_supported,
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValue(undefined);
      await expect(discoverScope(serverUrl)).resolves.toBeUndefined();
    },
  );

  it('prefers advertised resource scopes over authorization server scopes', async () => {
    jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
      resource: serverUrl,
      scopes_supported: ['resource:read'],
    });
    jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
      ...authorizationMetadata,
      scopes_supported: ['server:read'],
    });
    await expect(discoverScope(serverUrl, ['mcp.example'])).resolves.toEqual(['resource:read']);
  });

  it.each([[[]], [undefined]])(
    'reports no scopes when resource scopes are %j and the authorization server advertises no fallback',
    async (scopes_supported) => {
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        scopes_supported,
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce(authorizationMetadata);
      await expect(discoverScope(serverUrl, ['mcp.example'])).resolves.toEqual([]);
    },
  );

  it.each([
    [404, undefined, []],
    [404, ['server:read'], ['server:read']],
    [503, undefined, undefined],
    [503, ['server:read'], undefined],
  ])(
    'distinguishes resource metadata HTTP %i from a confirmed absence with fallback scopes %j',
    async (status, scopes, expected) => {
      const sdk = jest.requireActual<typeof import('@modelcontextprotocol/sdk/client/auth.js')>(
        '@modelcontextprotocol/sdk/client/auth.js',
      );
      jest
        .mocked(discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata);
      jest
        .spyOn(hardenedFetch, 'createHardenedOAuthFetch')
        .mockReturnValue(async () => new Response(null, { status }));
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
        ...authorizationMetadata,
        scopes_supported: scopes,
      });
      await expect(discoverScope(serverUrl, ['mcp.example'])).resolves.toEqual(expected);
    },
  );

  it.each([[['server:read']], [[]]])(
    'uses authorization server scopes %j when the resource scopes are empty',
    async (scopes_supported) => {
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        scopes_supported: [],
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
        ...authorizationMetadata,
        scopes_supported,
      });
      await expect(discoverScope(serverUrl, ['mcp.example'])).resolves.toEqual(scopes_supported);
    },
  );

  it('observes the selected authorization server and token endpoint', async () => {
    for (const host of ['first.example', 'second.example']) {
      const issuer = `https://${host}/tenant`;
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        authorization_servers: [issuer, 'https://unused.example/'],
        scopes_supported: ['read'],
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
        ...authorizationMetadata,
        issuer,
        token_endpoint: `${issuer}/token`,
      });
      await expect(
        MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example', host]),
      ).resolves.toEqual({
        authorizationServer: issuer,
        issuer,
        authorizationScope: ['read'],
        tokenEndpoint: `${issuer}/token`,
        authorizationEndpoint: authorizationMetadata.authorization_endpoint,
      });
    }
  });

  it.each([undefined, 'read', ''])(
    'keeps the scope from the authorization request when the exchange reports %j',
    async (returnedScope) => {
      const flowManager = new FlowStateManager<MCPOAuthTokens>(new Keyv());
      const { authorizationUrl, flowId, flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
        'scope-fixture',
        serverUrl,
        'fixture-user',
        {},
        {
          client_id: 'public-fixture',
          authorization_url: 'https://mcp.example/authorize',
          token_url: 'https://mcp.example/token',
          scope: 'read export',
        },
        ['mcp.example'],
      );
      expect(new URL(authorizationUrl).searchParams.get('scope')).toBe('read export');
      await flowManager.initFlow(flowId, 'mcp_oauth', flowMetadata);
      jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(async () =>
        Response.json({
          access_token: 'fixture-access',
          token_type: 'Bearer',
          scope: returnedScope,
        }),
      );
      const tokens = await MCPOAuthHandler.completeOAuthFlow(
        flowId,
        'fixture-code',
        flowManager,
        {},
        false,
      );
      expect(tokens.scope).toBe(returnedScope ?? 'read export');
    },
  );

  it('distinguishes a rejected token endpoint from absent OAuth metadata', async () => {
    jest
      .mocked(discoverOAuthProtectedResourceMetadata)
      .mockResolvedValueOnce({ resource: serverUrl });
    jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
      ...authorizationMetadata,
      token_endpoint: 'http://127.0.0.1/token',
    });
    await expect(
      MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example']),
    ).rejects.toBeInstanceOf(MCPOAuthDestinationRejectedError);
  });

  it.each(['authorization server', 'token endpoint'] as const)(
    'rejects a raw fragment in the discovered %s',
    async (destination) => {
      const issuer = 'https://mcp.example';
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        authorization_servers: [
          destination === 'authorization server' ? issuer + '#fixture' : issuer,
        ],
      });
      if (destination === 'token endpoint') {
        jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce({
          ...authorizationMetadata,
          token_endpoint: issuer + '/token#fixture',
        });
      }
      await expect(
        MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example']),
      ).rejects.toBeInstanceOf(MCPOAuthDestinationRejectedError);
    },
  );

  it('aborts a metadata probe that has its own timeout signal', async () => {
    const controller = new AbortController();
    const probeController = new AbortController();
    jest.mocked(probeResourceMetadataHint).mockImplementationOnce(async (url, fetchFn) => {
      await fetchFn!(url, { signal: probeController.signal });
      return noHint;
    });
    let start!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => {
      start = resolve;
    });
    jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          const signal = init!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          start(signal);
        }),
    );
    const observation = MCPOAuthHandler.discoverAuthorizationDefinition(
      serverUrl,
      ['mcp.example'],
      undefined,
      controller.signal,
    );
    const signal = await started;
    try {
      controller.abort(new Error('Cancelled by caller'));
      expect(signal.aborted).toBe(true);
      expect(probeController.signal.aborted).toBe(false);
      await expect(observation).rejects.toThrow('Cancelled by caller');
    } finally {
      probeController.abort();
      await observation.catch(() => undefined);
    }
  });

  it('does not accept fallback metadata after rejecting the advertised resource hint', async () => {
    jest.mocked(probeResourceMetadataHint).mockResolvedValueOnce({
      bearerChallenge: true,
      headAuthChallenge: true,
      resourceMetadataUrl: new URL('http://127.0.0.1/metadata'),
    });
    await expect(
      MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example']),
    ).rejects.toBeInstanceOf(MCPOAuthDestinationRejectedError);
  });

  it.each([404, 403])(
    'observes the flow fallback only after confirmed absence of authorization metadata (HTTP %i)',
    async (status) => {
      const sdk = jest.requireActual<typeof import('@modelcontextprotocol/sdk/client/auth.js')>(
        '@modelcontextprotocol/sdk/client/auth.js',
      );
      jest
        .mocked(discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata);
      const discoverAuthorization = jest.mocked(discoverAuthorizationServerMetadata);
      for (let lookup = 0; lookup < 4; lookup++) {
        discoverAuthorization.mockImplementationOnce(sdk.discoverAuthorizationServerMetadata);
      }
      jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(async (input) => {
        const { pathname } = new URL(input.toString());
        const response = pathname.includes('oauth-protected-resource') ? 404 : status;
        return new Response(null, { status: response });
      });

      const { flowMetadata } = await MCPOAuthHandler.initiateOAuthFlow(
        'fixture',
        serverUrl,
        'fixture-user',
        {},
        { client_id: 'public-fixture-client' },
        ['mcp.example'],
      );
      expect(flowMetadata.metadata?.token_endpoint).toBe('https://mcp.example/token');
      const observation = await MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, [
        'mcp.example',
      ]);
      expect(observation?.tokenEndpoint).toBe(
        status === 404 ? flowMetadata.metadata?.token_endpoint : undefined,
      );
      expect(observation?.authorizationScope).toEqual(status === 404 ? [] : undefined);
    },
  );

  it.each([403, 503])(
    'uses bound OAuth metadata after an HTTP %i challenge probe',
    async (status) => {
      const alternativeIssuer = 'https://default.example';
      const sdk = jest.requireActual<typeof import('@modelcontextprotocol/sdk/client/auth.js')>(
        '@modelcontextprotocol/sdk/client/auth.js',
      );
      jest
        .mocked(discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata);
      jest
        .mocked(discoverAuthorizationServerMetadata)
        .mockImplementationOnce(sdk.discoverAuthorizationServerMetadata);
      jest.mocked(probeResourceMetadataHint).mockImplementationOnce(async (url, fetchFn) => {
        await fetchFn!(url);
        return noHint;
      });
      jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(async (input) => {
        const { pathname } = new URL(input.toString());
        if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
          return Response.json({
            resource: serverUrl,
            authorization_servers: [alternativeIssuer],
            scopes_supported: ['default:read'],
          });
        }
        if (pathname === '/.well-known/oauth-authorization-server') {
          return Response.json({
            issuer: alternativeIssuer,
            authorization_endpoint: `${alternativeIssuer}/authorize`,
            token_endpoint: `${alternativeIssuer}/token`,
            response_types_supported: ['code'],
          });
        }
        return new Response(null, { status });
      });

      await expect(
        MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, [
          'mcp.example',
          'default.example',
        ]),
      ).resolves.toEqual({
        authorizationServer: `${alternativeIssuer}/`,
        issuer: alternativeIssuer,
        authorizationScope: ['default:read'],
        tokenEndpoint: `${alternativeIssuer}/token`,
        authorizationEndpoint: `${alternativeIssuer}/authorize`,
      });
    },
  );

  it.each([404, 503])(
    'only reports the fallback authorization server when resource metadata is known absent (HTTP %i)',
    async (status) => {
      const sdk = jest.requireActual<typeof import('@modelcontextprotocol/sdk/client/auth.js')>(
        '@modelcontextprotocol/sdk/client/auth.js',
      );
      jest
        .mocked(discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata);
      jest
        .spyOn(hardenedFetch, 'createHardenedOAuthFetch')
        .mockReturnValue(async () => new Response(null, { status }));
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValue(undefined);
      const result = await MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, [
        'mcp.example',
      ]);
      expect(result?.authorizationServer).toBe(status === 404 ? serverUrl : undefined);
      expect(result?.authorizationScope).toBeUndefined();
      expect(result?.tokenEndpoint).toBeUndefined();
    },
  );

  it('keeps the authorization server unknown when a failed metadata lookup falls back to 404', async () => {
    const fetchMetadata = jest
      .fn<Promise<Response>, []>()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(fetchMetadata);
    jest
      .mocked(discoverOAuthProtectedResourceMetadata)
      .mockImplementationOnce(async (_serverUrl, _options, fetchFn) => {
        await fetchFn!('https://mcp.example/.well-known/oauth-protected-resource/mcp');
        await fetchFn!('https://mcp.example/.well-known/oauth-protected-resource');
        throw new Error('Protected resource metadata unavailable');
      });
    jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce(authorizationMetadata);

    await expect(
      MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example']),
    ).resolves.toBeUndefined();
    expect(fetchMetadata).toHaveBeenCalledTimes(2);
  });

  it.each(['unreachable', 'unavailable'] as const)(
    'keeps the authorization server unknown after an %s challenge probe and default 404s',
    async (probe) => {
      const sdk = jest.requireActual<typeof import('@modelcontextprotocol/sdk/client/auth.js')>(
        '@modelcontextprotocol/sdk/client/auth.js',
      );
      jest
        .mocked(discoverOAuthProtectedResourceMetadata)
        .mockImplementationOnce(sdk.discoverOAuthProtectedResourceMetadata);
      const fetchMetadata = jest.fn(async () => new Response(null, { status: 404 }));
      if (probe === 'unreachable') {
        jest.mocked(probeResourceMetadataHint).mockResolvedValueOnce(null);
      } else {
        fetchMetadata.mockResolvedValueOnce(new Response(null, { status: 503 }));
        jest.mocked(probeResourceMetadataHint).mockImplementationOnce(async (url, fetchFn) => {
          await fetchFn!(url);
          return noHint;
        });
      }
      jest.spyOn(hardenedFetch, 'createHardenedOAuthFetch').mockReturnValue(fetchMetadata);
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce(authorizationMetadata);

      await expect(
        MCPOAuthHandler.discoverAuthorizationDefinition(serverUrl, ['mcp.example']),
      ).resolves.toBeUndefined();
    },
  );
});
