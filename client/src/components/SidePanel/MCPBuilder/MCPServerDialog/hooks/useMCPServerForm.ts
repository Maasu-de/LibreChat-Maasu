import { useEffect, useMemo, useCallback, useState } from 'react';
import { useForm } from 'react-hook-form';
import type { MCPServerCreateParams, MCPServerUpdateParams } from 'librechat-data-provider';
import {
  useCreateMCPServerMutation,
  useUpdateMCPServerMutation,
  useDeleteMCPServerMutation,
} from '~/data-provider/MCP';
import { useToastContext } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { extractServerNameFromUrl, isValidUrl, normalizeUrl } from '../utils/urlUtils';
import type { MCPServerDefinition } from '~/hooks';
import { useMCPAdministration } from '../../administration';

// Auth type enum
export enum AuthTypeEnum {
  None = 'none',
  ServiceHttp = 'service_http',
  OAuth = 'oauth',
  OBO = 'obo',
}

// Authorization type enum
export enum AuthorizationTypeEnum {
  Basic = 'basic',
  Bearer = 'bearer',
  Custom = 'custom',
}

// Auth configuration interface
export interface AuthConfig {
  auth_type: AuthTypeEnum;
  api_key?: string;
  api_key_source?: 'admin' | 'user';
  api_key_authorization_type?: AuthorizationTypeEnum;
  api_key_custom_header?: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
  oauth_authorization_url?: string;
  oauth_token_url?: string;
  oauth_revocation_url?: string;
  oauth_scope?: string;
  obo_scopes?: string;
  server_id?: string;
}

// Form data interface
export interface MCPServerFormData {
  title: string;
  description?: string;
  icon?: string;
  url: string;
  type: 'streamable-http' | 'sse';
  auth: AuthConfig;
  trust: boolean;
}

interface UseMCPServerFormProps {
  server?: MCPServerDefinition | null;
  onSuccess?: (serverName: string, isOAuth: boolean) => void;
  onClose?: () => void;
}

type OAuthConfig = NonNullable<MCPServerDefinition['config']['oauth']>;

const uneditableOAuthFields = [
  'redirect_uri',
  'token_exchange_method',
  'grant_types_supported',
  'response_types_supported',
  'code_challenge_methods_supported',
  'skip_code_challenge_check',
] as const satisfies ReadonlyArray<keyof OAuthConfig>;

/** Carry forward only non-secret fields accepted by the governed update API. */
function retainedOAuthOptions(
  existing: OAuthConfig | undefined,
  tokenUrl: string | undefined,
  revocationUrl: string | undefined,
) {
  if (!existing) return {};
  const fields: ReadonlyArray<keyof OAuthConfig> = [
    ...uneditableOAuthFields,
    ...(existing.token_url === tokenUrl
      ? (['token_endpoint_auth_methods_supported'] as const)
      : []),
    ...(existing.revocation_endpoint === revocationUrl
      ? (['revocation_endpoint_auth_methods_supported'] as const)
      : []),
  ];
  return Object.fromEntries(
    fields
      .filter((field) => existing[field] !== undefined)
      .map((field) => [field, existing[field]]),
  );
}

export function useMCPServerForm({ server, onSuccess, onClose }: UseMCPServerFormProps) {
  const localize = useLocalize();
  const administration = useMCPAdministration();
  const { showToast } = useToastContext();

  // Mutations
  const createMutation = useCreateMCPServerMutation();
  const updateMutation = useUpdateMCPServerMutation();
  const deleteMutation = useDeleteMCPServerMutation();

  // State
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [updateBlocked, setUpdateBlocked] = useState(false);
  const [deleteBlocked, setDeleteBlocked] = useState(false);

  // Check if editing existing server
  const isEditMode = !!server;

  // Default form values
  const defaultValues = useMemo<MCPServerFormData>(() => {
    if (server) {
      let authType = AuthTypeEnum.None;
      if ('obo' in server.config && server.config.obo) {
        authType = AuthTypeEnum.OBO;
      } else if (server.config.oauth) {
        authType = AuthTypeEnum.OAuth;
      } else if ('apiKey' in server.config && server.config.apiKey) {
        authType = AuthTypeEnum.ServiceHttp;
      }

      const apiKeyConfig = 'apiKey' in server.config ? server.config.apiKey : undefined;

      return {
        title: server.config.title || '',
        description: server.config.description || '',
        url: 'url' in server.config ? server.config.url : '',
        type: (server.config.type as 'streamable-http' | 'sse') || 'streamable-http',
        icon: administration ? '' : server.config.iconPath || '',
        auth: {
          auth_type: authType,
          api_key: '', // Never pre-fill secrets
          api_key_source: administration
            ? 'admin'
            : (apiKeyConfig?.source as 'admin' | 'user') || 'admin',
          api_key_authorization_type:
            (apiKeyConfig?.authorization_type as AuthorizationTypeEnum) ||
            AuthorizationTypeEnum.Bearer,
          api_key_custom_header: apiKeyConfig?.custom_header || '',
          oauth_client_id: server.config.oauth?.client_id || '',
          oauth_client_secret: '', // Never pre-fill secrets
          oauth_authorization_url: server.config.oauth?.authorization_url || '',
          oauth_token_url: server.config.oauth?.token_url || '',
          oauth_revocation_url: administration
            ? server.config.oauth?.revocation_endpoint || ''
            : '',
          oauth_scope: server.config.oauth?.scope || '',
          obo_scopes: 'obo' in server.config && server.config.obo ? server.config.obo.scopes : '',
          server_id: server.serverName,
        },
        trust: true, // Pre-checked for existing servers
      };
    }

    return {
      title: '',
      description: '',
      url: '',
      type: 'streamable-http',
      icon: '',
      auth: {
        auth_type: AuthTypeEnum.None,
        api_key: '',
        api_key_source: 'admin',
        api_key_authorization_type: AuthorizationTypeEnum.Bearer,
        api_key_custom_header: '',
        oauth_client_id: '',
        oauth_client_secret: '',
        oauth_authorization_url: '',
        oauth_token_url: '',
        oauth_revocation_url: '',
        oauth_scope: '',
        obo_scopes: '',
      },
      trust: false,
    };
  }, [server, administration]);

  // Form instance
  const methods = useForm<MCPServerFormData>({
    defaultValues,
    mode: 'onChange',
  });

  const { reset, watch, setValue, getValues } = methods;

  // Watch URL for auto-fill
  const watchedUrl = watch('url');

  // Auto-fill title from URL when title is empty
  const handleUrlChange = useCallback(
    (url: string) => {
      const currentTitle = getValues('title');
      if (!currentTitle && url) {
        const normalizedUrl = normalizeUrl(url);
        if (isValidUrl(normalizedUrl)) {
          const suggestedName = extractServerNameFromUrl(normalizedUrl);
          if (suggestedName) {
            setValue('title', suggestedName, { shouldValidate: true });
          }
        }
      }
    },
    [getValues, setValue],
  );

  // Watch for URL changes
  useEffect(() => {
    handleUrlChange(watchedUrl);
  }, [watchedUrl, handleUrlChange]);

  // Reset form when dialog opens
  const resetForm = useCallback(() => {
    reset(defaultValues);
    setUpdateBlocked(false);
    setDeleteBlocked(false);
  }, [reset, defaultValues]);

  // Handle form submission
  const submit = async (formData: MCPServerFormData, disconnectOAuthLocallyFor?: string) => {
    setIsSubmitting(true);
    try {
      const config: Record<string, unknown> = {
        type: formData.type,
        url: formData.url,
        title: formData.title,
        ...(formData.description && { description: formData.description }),
        ...(!administration && formData.icon && { iconPath: formData.icon }),
      };

      // Add OAuth configuration
      if (
        formData.auth.auth_type === AuthTypeEnum.OAuth &&
        (administration ||
          formData.auth.oauth_client_id ||
          formData.auth.oauth_client_secret ||
          formData.auth.oauth_authorization_url ||
          formData.auth.oauth_token_url ||
          formData.auth.oauth_scope)
      ) {
        const revocationUrl = administration
          ? formData.auth.oauth_revocation_url?.trim() || undefined
          : undefined;
        config.oauth = {
          ...(administration &&
            retainedOAuthOptions(
              server?.config.oauth,
              formData.auth.oauth_token_url || undefined,
              revocationUrl,
            )),
          ...(formData.auth.oauth_client_id && { client_id: formData.auth.oauth_client_id }),
          ...(formData.auth.oauth_client_secret && {
            client_secret: formData.auth.oauth_client_secret,
          }),
          ...(formData.auth.oauth_authorization_url && {
            authorization_url: formData.auth.oauth_authorization_url,
          }),
          ...(formData.auth.oauth_token_url && { token_url: formData.auth.oauth_token_url }),
          ...(revocationUrl && { revocation_endpoint: revocationUrl }),
          ...(formData.auth.oauth_scope && { scope: formData.auth.oauth_scope }),
        };
      }

      // Add API Key configuration
      if (formData.auth.auth_type === AuthTypeEnum.ServiceHttp) {
        const source = administration ? 'admin' : formData.auth.api_key_source || 'admin';
        const authorizationType = formData.auth.api_key_authorization_type || 'bearer';

        config.apiKey = {
          source,
          authorization_type: authorizationType,
          ...(source === 'admin' && formData.auth.api_key && { key: formData.auth.api_key }),
          ...(authorizationType === 'custom' &&
            formData.auth.api_key_custom_header && {
              custom_header: formData.auth.api_key_custom_header,
            }),
        };
      }

      if (formData.auth.auth_type === AuthTypeEnum.OBO && formData.auth.obo_scopes) {
        config.obo = { scopes: formData.auth.obo_scopes };
      }

      const params: MCPServerCreateParams = { config };
      const clearOAuthRevocationEndpoint =
        administration &&
        Boolean(server?.config.oauth?.revocation_endpoint) &&
        formData.auth.auth_type === AuthTypeEnum.OAuth &&
        !formData.auth.oauth_revocation_url?.trim();
      const updateData: MCPServerUpdateParams = {
        ...params,
        ...(clearOAuthRevocationEndpoint && { clearOAuthRevocationEndpoint: true }),
        ...(disconnectOAuthLocallyFor && { disconnectOAuthLocallyFor }),
      };

      const result = server
        ? await updateMutation.mutateAsync({ serverName: server.serverName, data: updateData })
        : await createMutation.mutateAsync(params);

      showToast({
        message: server
          ? localize('com_ui_mcp_server_updated')
          : localize('com_ui_mcp_server_created'),
        status: 'success',
      });

      setUpdateBlocked(false);
      const isOAuth = formData.auth.auth_type === AuthTypeEnum.OAuth;
      onSuccess?.(result.serverName, isOAuth && !server);
    } catch (error: unknown) {
      let errorMessage = localize('com_ui_error');

      if (error && typeof error === 'object' && 'response' in error) {
        const axiosError = error as { response?: { data?: { error?: string } } };
        if (axiosError.response?.data?.error === 'MCP_API_KEY_REENTRY_REQUIRED') {
          errorMessage = localize('com_ui_mcp_api_key_reentry_required');
        } else if (axiosError.response?.data?.error === 'MCP_OAUTH_SECRET_REENTRY_REQUIRED') {
          errorMessage = localize('com_ui_mcp_oauth_secret_reentry_required');
        } else if (axiosError.response?.data?.error === 'MCP_OAUTH_REVOCATION_REQUIRED') {
          setUpdateBlocked(true);
          errorMessage = localize('com_ui_mcp_oauth_revocation_required');
        } else if (axiosError.response?.data?.error === 'MCP_INSPECTION_FAILED') {
          errorMessage = localize('com_ui_mcp_server_connection_failed');
        } else if (axiosError.response?.data?.error === 'MCP_DOMAIN_NOT_ALLOWED') {
          errorMessage = localize('com_ui_mcp_domain_not_allowed');
        } else if (axiosError.response?.data?.error === 'MCP_CUSTOM_ICON_NOT_ALLOWED') {
          errorMessage = localize('com_ui_mcp_custom_icon_not_allowed');
        } else if (axiosError.response?.data?.error === 'MCP_INVALID_ADMIN_CONNECTION') {
          errorMessage = localize('com_ui_mcp_invalid_admin_connection');
        } else if (axiosError.response?.data?.error) {
          errorMessage = axiosError.response.data.error;
        }
      } else if (error instanceof Error) {
        errorMessage = error.message;
      }

      showToast({
        message: errorMessage,
        status: 'error',
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle delete
  const deleteServer = useCallback(
    async (disconnectOAuthLocallyFor?: string) => {
      if (!server) {
        return;
      }

      setIsDeleting(true);
      try {
        await deleteMutation.mutateAsync(
          disconnectOAuthLocallyFor
            ? { serverName: server.serverName, disconnectOAuthLocallyFor }
            : server.serverName,
        );
        setDeleteBlocked(false);

        showToast({
          message: localize('com_ui_mcp_server_deleted'),
          status: 'success',
        });

        onClose?.();
      } catch (error: unknown) {
        let errorMessage = localize('com_ui_error');

        if (error && typeof error === 'object' && 'response' in error) {
          const axiosError = error as { response?: { data?: { error?: string } } };
          const code = axiosError.response?.data?.error;
          if (code === 'MCP_OAUTH_REVOCATION_REQUIRED') {
            setDeleteBlocked(true);
            errorMessage = localize('com_ui_mcp_oauth_revocation_required');
          } else if (code) {
            errorMessage = code;
          }
        } else if (error instanceof Error) {
          errorMessage = error.message;
        }

        showToast({
          message: errorMessage,
          status: 'error',
        });
      } finally {
        setIsDeleting(false);
      }
    },
    [server, deleteMutation, showToast, localize, onClose],
  );

  return {
    methods,
    isEditMode,
    isSubmitting,
    isDeleting,
    onSubmit: methods.handleSubmit((data) => submit(data)),
    handleDelete: () => deleteServer(),
    retryUpdateLocally:
      administration && updateBlocked && server?.dbId
        ? methods.handleSubmit((data) => submit(data, server.dbId))
        : undefined,
    retryDeleteLocally:
      administration && deleteBlocked && server?.dbId ? () => deleteServer(server.dbId) : undefined,
    clearDeleteConflict: () => setDeleteBlocked(false),
    resetForm,
    server,
  };
}
