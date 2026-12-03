import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/client/auth.js';
import * as hardenedFetch from './hardenedFetch';
import { MCPOAuthHandler } from './handler';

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

describe('MCPOAuthHandler.discoverAuthorizationScope', () => {
  it.each([[undefined], [[]]])(
    'treats resource scopes %j as unknown if the authorization server fallback was not discovered',
    async (scopes_supported) => {
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        scopes_supported,
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValue(undefined);
      await expect(MCPOAuthHandler.discoverAuthorizationScope(serverUrl)).resolves.toBeUndefined();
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
    await expect(
      MCPOAuthHandler.discoverAuthorizationScope(serverUrl, ['mcp.example']),
    ).resolves.toEqual(['resource:read']);
  });

  it.each([[[]], [undefined]])(
    'reports no scopes when resource scopes are %j and the authorization server advertises no fallback',
    async (scopes_supported) => {
      jest.mocked(discoverOAuthProtectedResourceMetadata).mockResolvedValueOnce({
        resource: serverUrl,
        scopes_supported,
      });
      jest.mocked(discoverAuthorizationServerMetadata).mockResolvedValueOnce(authorizationMetadata);
      await expect(
        MCPOAuthHandler.discoverAuthorizationScope(serverUrl, ['mcp.example']),
      ).resolves.toEqual([]);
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
      await expect(
        MCPOAuthHandler.discoverAuthorizationScope(serverUrl, ['mcp.example']),
      ).resolves.toEqual(expected);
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
      await expect(
        MCPOAuthHandler.discoverAuthorizationScope(serverUrl, ['mcp.example']),
      ).resolves.toEqual(scopes_supported);
    },
  );
});
