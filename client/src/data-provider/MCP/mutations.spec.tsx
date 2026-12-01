import React from 'react';
import { dataService } from 'librechat-data-provider';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MCPServerCreateParams } from 'librechat-data-provider';
import { useCreateMCPServerMutation, useUpdateMCPServerMutation } from './mutations';
import { GovernedMCPSaveError } from './saveError';

jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: {
      ...original.dataService,
      createMCPServer: jest.fn(),
      updateMCPServer: jest.fn(),
    },
  };
});

describe('governed MCP save errors', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['create', 'MCP_API_KEY_REENTRY_REQUIRED', 'MCP_API_KEY_REENTRY_REQUIRED'],
    ['update', 'MCP_OAUTH_REVOCATION_REQUIRED', 'MCP_OAUTH_REVOCATION_REQUIRED'],
    ['create', 'untrusted-provider-error', undefined],
    ['update', 'untrusted-provider-error', undefined],
  ] as const)(
    'sanitizes %s errors before React Query logs %s',
    async (operation, code, allowed) => {
      const apiKey = 'fixture-service-key';
      const clientSecret = 'fixture-oauth-secret';
      const params: MCPServerCreateParams = {
        config: {
          type: 'streamable-http',
          url: 'https://remote.example/mcp',
          title: 'Remote',
          apiKey: { source: 'admin', authorization_type: 'bearer', key: apiKey },
          oauth: { client_secret: clientSecret },
        },
      };
      const rawError = Object.assign(new Error(clientSecret), {
        config: { data: JSON.stringify(params) },
        response: { data: { error: code, message: clientSecret } },
      });
      const serviceMethod = operation === 'create' ? 'createMCPServer' : 'updateMCPServer';
      const save = jest.mocked(dataService[serviceMethod]).mockRejectedValueOnce(rawError);
      const log = jest.spyOn(console, 'error').mockImplementation(() => {});
      const client = new QueryClient();
      const { result } = renderHook(
        () => ({
          create: useCreateMCPServerMutation({ administration: true }),
          update: useUpdateMCPServerMutation({ administration: true }),
        }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
          ),
        },
      );

      await act(async () => {
        const submission =
          operation === 'create'
            ? result.current.create.mutateAsync(params)
            : result.current.update.mutateAsync({ serverName: 'remote', data: params });
        await expect(submission).rejects.toMatchObject({
          name: 'GovernedMCPSaveError',
          message: 'MCP connection save failed',
          code: allowed,
        });
      });

      expect(save).toHaveBeenCalledWith(
        ...(operation === 'create' ? [params] : ['remote', params]),
      );
      const logged = log.mock.calls.flat().find((error) => error instanceof GovernedMCPSaveError);
      expect(logged).toBeInstanceOf(GovernedMCPSaveError);
      expect(logged).not.toHaveProperty('config');
      expect(logged).not.toHaveProperty('response');
      expect(logged).not.toHaveProperty('cause');
      expect(log).not.toHaveBeenCalledWith(rawError);
      expect(JSON.stringify(log.mock.calls)).not.toContain(apiKey);
      expect(JSON.stringify(log.mock.calls)).not.toContain(clientSecret);
    },
  );
});
