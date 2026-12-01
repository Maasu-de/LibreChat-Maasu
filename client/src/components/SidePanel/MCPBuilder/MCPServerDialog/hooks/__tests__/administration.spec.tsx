import React from 'react';
import { FormProvider } from 'react-hook-form';
import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { MCPServerDefinition } from '~/hooks';
import { GovernedMCPSaveError } from '~/data-provider/MCP/saveError';
import { MCPAdministrationContext } from '../../../administration';
import AuthSection from '../../sections/AuthSection';
import { AuthTypeEnum, useMCPServerForm } from '../useMCPServerForm';

const mockCreate = jest.fn().mockResolvedValue({ serverName: 'remote' });
const mockUpdate = jest.fn().mockResolvedValue({ serverName: 'remote' });
const mockDelete = jest.fn();
const mockShowToast = jest.fn();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => false,
  useCopyToClipboard: () => jest.fn(),
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));
jest.mock('~/data-provider/MCP', () => ({
  useCreateMCPServerMutation: () => ({ mutateAsync: mockCreate }),
  useUpdateMCPServerMutation: () => ({ mutateAsync: mockUpdate }),
  useDeleteMCPServerMutation: () => ({ mutateAsync: mockDelete }),
}));

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <MCPAdministrationContext.Provider value={true}>{children}</MCPAdministrationContext.Provider>
  );
}

describe('administrative MCP connection form', () => {
  it.each([
    ['create', 'MCP_INVALID_ADMIN_CONNECTION', 'com_ui_mcp_invalid_admin_connection'],
    ['update', 'MCP_INVALID_ADMIN_CONNECTION', 'com_ui_mcp_invalid_admin_connection'],
    ['create', 'MCP_INSPECTION_FAILED', 'com_ui_mcp_server_connection_failed'],
    ['update', 'MCP_DOMAIN_NOT_ALLOWED', 'com_ui_mcp_domain_not_allowed'],
    ['update', 'MCP_OAUTH_REVOCATION_REQUIRED', 'com_ui_mcp_oauth_revocation_required'],
    ['create', undefined, 'com_ui_error'],
  ] as const)(
    'keeps rejected %s input open and shows safe configuration guidance for %s',
    async (operation, code, message) => {
      const isEditMode = operation === 'update';
      const server: MCPServerDefinition | undefined = isEditMode
        ? {
            serverName: 'remote',
            effectivePermissions: 7,
            config: { type: 'sse', url: 'https://remote.example/mcp' },
          }
        : undefined;
      const onSuccess = jest.fn();
      const onClose = jest.fn();
      const mutation = isEditMode ? mockUpdate : mockCreate;
      mutation.mockRejectedValueOnce(new GovernedMCPSaveError(code));
      const { result } = renderHook(() => useMCPServerForm({ server, onSuccess, onClose }), {
        wrapper: Wrapper,
      });
      const url = 'https://remote.example/mcp?api_token=private-secret';
      act(() => result.current.methods.setValue('url', url));

      await act(async () => result.current.onSubmit());

      expect(mockShowToast).toHaveBeenCalledWith({
        message,
        status: 'error',
      });
      expect(JSON.stringify(mockShowToast.mock.calls)).not.toContain('private-secret');
      expect(result.current.methods.getValues('url')).toBe(url);
      expect(result.current.isSubmitting).toBe(false);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it('keeps the connection available to revoke OAuth access when deletion is blocked', async () => {
    const onClose = jest.fn();
    mockDelete.mockRejectedValueOnce({
      response: { data: { error: 'MCP_OAUTH_REVOCATION_REQUIRED' } },
    });
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: { type: 'sse', url: 'https://remote.example/mcp' },
    };
    const { result } = renderHook(() => useMCPServerForm({ server, onClose }), {
      wrapper: Wrapper,
    });

    await act(async () => result.current.handleDelete());

    expect(mockDelete).toHaveBeenCalledWith(server.serverName);
    expect(mockShowToast).toHaveBeenLastCalledWith({
      message: 'com_ui_mcp_oauth_revocation_required',
      status: 'error',
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(result.current.isDeleting).toBe(false);
  });

  it('creates an unauthenticated connection without adding credentials', async () => {
    const onSuccess = jest.fn();
    const { result } = renderHook(() => useMCPServerForm({ onSuccess }), { wrapper: Wrapper });
    act(() => result.current.methods.setValue('url', 'https://remote.example/mcp?tenant=acme'));

    await act(async () => result.current.onSubmit());

    expect(mockCreate).toHaveBeenCalledWith({
      config: {
        type: 'streamable-http',
        title: 'Remote',
        url: 'https://remote.example/mcp?tenant=acme',
      },
    });
    expect(onSuccess).toHaveBeenCalledWith('remote', false);
  });

  it('does not preload or submit a custom icon when editing a legacy connection', async () => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        title: 'Existing',
        url: 'https://remote.example/mcp',
        iconPath: 'https://icons.example/custom.png',
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    expect(result.current.methods.getValues('icon')).toBe('');
    act(() => result.current.methods.setValue('icon', server.config.iconPath));
    await act(async () => result.current.onSubmit());

    expect(mockUpdate).toHaveBeenCalledWith({
      serverName: 'remote',
      data: { config: { type: 'sse', title: 'Existing', url: 'https://remote.example/mcp' } },
    });
  });

  it('uses administrator-provided service credentials only', async () => {
    const { result } = renderHook(() => useMCPServerForm({}), { wrapper: Wrapper });
    act(() => {
      result.current.methods.setValue('url', 'https://remote.example/mcp');
      result.current.methods.setValue('auth.auth_type', AuthTypeEnum.ServiceHttp);
      result.current.methods.setValue('auth.api_key_source', 'user');
      result.current.methods.setValue('auth.api_key', 'service-secret');
    });
    await act(async () => result.current.onSubmit());
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          apiKey: {
            source: 'admin',
            authorization_type: 'bearer',
            key: 'service-secret',
          },
        }),
      }),
    );
  });

  it('keeps OAuth selected when using discovery without a supplied client registration', async () => {
    const { result } = renderHook(() => useMCPServerForm({}), { wrapper: Wrapper });
    act(() => result.current.methods.setValue('auth.auth_type', AuthTypeEnum.OAuth));
    await act(async () => result.current.onSubmit());
    expect(mockCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ oauth: {} }),
      }),
    );
  });

  it('saves the optional provider revocation URL from the administrator OAuth form', async () => {
    function Form() {
      const { methods, onSubmit } = useMCPServerForm({});
      return (
        <FormProvider {...methods}>
          <form onSubmit={onSubmit}>
            <AuthSection isEditMode={false} />
          </form>
        </FormProvider>
      );
    }
    render(<Form />, { wrapper: Wrapper });
    expect(screen.queryByLabelText(/com_ui_mcp_oauth_revocation_url/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'OAuth' }));
    fireEvent.change(screen.getByLabelText('com_ui_client_id'), { target: { value: 'client' } });
    fireEvent.change(screen.getByLabelText('com_ui_auth_url'), {
      target: { value: 'https://identity.example/authorize' },
    });
    fireEvent.change(screen.getByLabelText('com_ui_token_url'), {
      target: { value: 'https://identity.example/token' },
    });
    const revocationInput = screen.getByLabelText(/com_ui_mcp_oauth_revocation_url/);
    fireEvent.change(revocationInput, {
      target: { value: 'https://identity.example/oauth/revoke' },
    });
    fireEvent.submit(revocationInput.closest('form')!);

    await waitFor(() =>
      expect(mockCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            oauth: {
              client_id: 'client',
              authorization_url: 'https://identity.example/authorize',
              token_url: 'https://identity.example/token',
              revocation_endpoint: 'https://identity.example/oauth/revoke',
            },
          }),
        }),
      ),
    );
  });

  it('preserves the configured revocation URL when editing without resending the client secret', async () => {
    const revocationEndpoint = 'https://identity.example/oauth/revoke';
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        oauth: { client_id: 'client', revocation_endpoint: revocationEndpoint },
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });

    expect(result.current.methods.getValues('auth.oauth_revocation_url')).toBe(revocationEndpoint);
    await act(async () => result.current.onSubmit());
    expect(mockUpdate).toHaveBeenLastCalledWith({
      serverName: 'remote',
      data: {
        config: expect.objectContaining({
          oauth: { client_id: 'client', revocation_endpoint: revocationEndpoint },
        }),
      },
    });
  });

  it.each([undefined, 'stored-client-secret'])(
    'retains unmanaged OAuth settings on a rename without sending the stored secret (%s)',
    async (storedSecret) => {
      const oauth = {
        client_id: 'fixture-client',
        authorization_url: 'https://identity.example/oauth/authorize',
        token_url: 'https://identity.example/oauth/token',
        revocation_endpoint: 'https://identity.example/oauth/revoke',
        scope: 'read',
        redirect_uri: 'https://chat.example/oauth/callback',
        token_exchange_method: TokenExchangeMethodEnum.DefaultPost,
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['client_secret_post'],
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        skip_code_challenge_check: true,
        revocation_endpoint_auth_methods_supported: ['client_secret_post'],
      };
      const server: MCPServerDefinition = {
        serverName: 'remote',
        effectivePermissions: 7,
        config: {
          type: 'sse',
          url: 'https://remote.example/mcp',
          oauth: { ...oauth, client_secret: storedSecret },
        },
      };
      const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
      act(() => result.current.methods.setValue('title', 'Renamed'));

      await act(async () => result.current.onSubmit());

      expect(mockUpdate).toHaveBeenLastCalledWith({
        serverName: 'remote',
        data: {
          config: { type: 'sse', url: 'https://remote.example/mcp', title: 'Renamed', oauth },
        },
      });
      expect(mockUpdate.mock.lastCall?.[0].data.config.oauth).not.toHaveProperty('client_secret');
    },
  );

  it('does not carry an old endpoint authentication method to a replacement endpoint', async () => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        oauth: {
          token_url: 'https://identity.example/token',
          revocation_endpoint: 'https://identity.example/revoke',
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
          revocation_endpoint_auth_methods_supported: ['client_secret_post'],
          skip_code_challenge_check: false,
        },
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    act(() => {
      result.current.methods.setValue('auth.oauth_token_url', 'https://new.example/token');
      result.current.methods.setValue('auth.oauth_revocation_url', 'https://new.example/revoke');
    });
    await act(async () => result.current.onSubmit());
    expect(mockUpdate.mock.lastCall?.[0].data.config.oauth).toEqual({
      token_url: 'https://new.example/token',
      revocation_endpoint: 'https://new.example/revoke',
      skip_code_challenge_check: false,
    });
  });

  it('drops OAuth options when changing auth mode and does not replay a stored service key', async () => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        oauth: { client_secret: 'stored-oauth-secret', skip_code_challenge_check: true },
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    act(() => result.current.methods.setValue('auth.auth_type', AuthTypeEnum.None));
    await act(async () => result.current.onSubmit());
    expect(mockUpdate.mock.lastCall?.[0].data.config).not.toHaveProperty('oauth');

    const service: MCPServerDefinition = {
      ...server,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        apiKey: {
          source: 'admin',
          authorization_type: 'custom',
          custom_header: 'X-MCP-Key',
          key: 'stored-service-secret',
        },
      },
    };
    const serviceForm = renderHook(() => useMCPServerForm({ server: service }), {
      wrapper: Wrapper,
    });
    act(() => serviceForm.result.current.methods.setValue('title', 'Renamed'));
    await act(async () => serviceForm.result.current.onSubmit());
    expect(mockUpdate.mock.lastCall?.[0].data.config.apiKey).toEqual({
      source: 'admin',
      authorization_type: 'custom',
      custom_header: 'X-MCP-Key',
    });
  });

  it('never prefills service credentials or OAuth client secrets', () => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        apiKey: { source: 'admin', key: 'stored-service-secret', authorization_type: 'bearer' },
        oauth: { client_secret: 'stored-oauth-secret' },
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    expect(result.current.methods.getValues('auth.api_key')).toBe('');
    expect(result.current.methods.getValues('auth.oauth_client_secret')).toBe('');
  });

  it('sends an explicit clear when a governed edit removes the revocation override', async () => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      effectivePermissions: 7,
      config: {
        type: 'sse',
        url: 'https://remote.example/mcp',
        oauth: {
          client_id: 'client',
          revocation_endpoint: 'https://identity.example/revoke',
          revocation_endpoint_auth_methods_supported: ['client_secret_post'],
          skip_code_challenge_check: true,
        },
      },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    act(() => result.current.methods.setValue('auth.oauth_revocation_url', '   '));
    await act(async () => result.current.onSubmit());
    expect(mockUpdate).toHaveBeenLastCalledWith({
      serverName: 'remote',
      data: {
        config: expect.objectContaining({
          oauth: { client_id: 'client', skip_code_challenge_check: true },
        }),
        clearOAuthRevocationEndpoint: true,
      },
    });
  });
});

it.each(['update', 'delete'] as const)(
  'only requests shared OAuth cleanup after an explicit %s retry',
  async (operation) => {
    const server: MCPServerDefinition = {
      serverName: 'remote',
      dbId: '64b000000000000000000001',
      effectivePermissions: 7,
      config: { type: 'sse', title: 'Remote', url: 'https://remote.example/mcp' },
    };
    const { result } = renderHook(() => useMCPServerForm({ server }), { wrapper: Wrapper });
    const mutation = operation === 'update' ? mockUpdate : mockDelete;
    mutation
      .mockRejectedValueOnce(
        operation === 'update'
          ? new GovernedMCPSaveError('MCP_OAUTH_REVOCATION_REQUIRED')
          : { response: { data: { error: 'MCP_OAUTH_REVOCATION_REQUIRED' } } },
      )
      .mockResolvedValueOnce({ serverName: server.serverName });
    expect(result.current.retryUpdateLocally).toBeUndefined();
    expect(result.current.retryDeleteLocally).toBeUndefined();

    if (operation === 'update') {
      const url = 'https://replacement.example/mcp';
      act(() => result.current.methods.setValue('url', url));
      await act(async () => result.current.onSubmit());
      expect(mutation.mock.calls[0][0].data).not.toHaveProperty('disconnectOAuthLocallyFor');
      expect(result.current.retryDeleteLocally).toBeUndefined();
      expect(result.current.retryUpdateLocally).toBeDefined();
      await act(async () => result.current.retryUpdateLocally?.());
      expect(mutation).toHaveBeenLastCalledWith({
        serverName: server.serverName,
        data: { config: expect.objectContaining({ url }), disconnectOAuthLocallyFor: server.dbId },
      });
    } else {
      await act(async () => result.current.handleDelete());
      expect(mutation.mock.calls[0][0]).toBe(server.serverName);
      expect(result.current.retryUpdateLocally).toBeUndefined();
      expect(result.current.retryDeleteLocally).toBeDefined();
      await act(async () => result.current.retryDeleteLocally?.());
      expect(mutation).toHaveBeenLastCalledWith({
        serverName: server.serverName,
        disconnectOAuthLocallyFor: server.dbId,
      });
    }
  },
);
