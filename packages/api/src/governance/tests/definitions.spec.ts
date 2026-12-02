import type { MCPOptions } from 'librechat-data-provider';
import { connectionDefinition, reconcileMCPDefinitions } from '../definitions';

it('normalizes authorization scopes and excludes OAuth credentials from the connection definition', () => {
  const config = {
    type: 'streamable-http',
    url: 'https://mcp.example/path',
    oauth: {
      scope: 'read write',
      client_id: 'test-client',
      client_secret: 'test-client-secret',
      authorization_url: 'https://auth.example/authorize',
      token_url: 'https://auth.example/token',
    },
  } satisfies MCPOptions;
  const first = reconcileMCPDefinitions(
    'connection',
    connectionDefinition(config),
    null,
  ).definitions;
  const reordered = {
    ...config,
    type: 'http',
    url: 'https://MCP.example:443/path',
    oauth: {
      ...config.oauth,
      scope: ' write   read read ',
      client_secret: 'rotated-client-secret',
    },
  } satisfies MCPOptions;
  expect(
    reconcileMCPDefinitions('connection', connectionDefinition(reordered), null, first),
  ).toEqual({
    definitions: first,
    changes: [],
  });
  expect(JSON.stringify(first)).not.toContain('test-client');
  const scoped = { ...config, oauth: { ...config.oauth, scope: 'read' } };
  const updated = reconcileMCPDefinitions('connection', connectionDefinition(scoped), null, first);
  expect(updated.definitions.connection.definition.authorizationScope).toEqual(['read']);
  expect(updated.changes).toEqual([
    {
      previous_fingerprint: first.connection.fingerprint,
      current_fingerprint: updated.definitions.connection.fingerprint,
      changed_fields: ['authorizationScope'],
    },
  ]);
  expect(
    reconcileMCPDefinitions(
      'connection',
      connectionDefinition({ ...config, oauth: undefined }),
      null,
      first,
    ).changes[0].changed_fields,
  ).toEqual(['authentication', 'authorizationScope', 'oauth']);
});
