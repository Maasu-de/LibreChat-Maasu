import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidateMCPTools } from 'librechat-data-provider/react-query';
import { dataService, QueryKeys, ResourceType } from 'librechat-data-provider';
import type { UseMutationOptions, UseMutationResult } from '@tanstack/react-query';
import type * as t from 'librechat-data-provider';
import { mcpServerDefinitionsKey, refreshMCPServerDefinitions } from './queries';
import { saveMCPServer } from './saveError';

/**
 * Hook for creating a new MCP server
 */
export const useCreateMCPServerMutation = (options?: {
  administration?: boolean;
  onMutate?: (variables: t.MCPServerCreateParams) => void;
  onSuccess?: (
    data: t.MCPServerDBObjectResponse,
    variables: t.MCPServerCreateParams,
    context: unknown,
  ) => void;
  onError?: (error: Error, variables: t.MCPServerCreateParams, context: unknown) => void;
}): UseMutationResult<t.MCPServerDBObjectResponse, Error, t.MCPServerCreateParams> => {
  const queryClient = useQueryClient();
  const save = (data: t.MCPServerCreateParams) =>
    saveMCPServer(() => dataService.createMCPServer(data), options?.administration);

  return useMutation(save, {
    onMutate: (variables) => options?.onMutate?.(variables),
    onError: (error, variables, context) => options?.onError?.(error, variables, context),
    onSuccess: (newServer, variables, context) => {
      const listRes = queryClient.getQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers]);
      if (listRes) {
        queryClient.setQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers], {
          ...listRes,
          [newServer.serverName!]: newServer,
        });
      }

      queryClient.invalidateQueries([QueryKeys.mcpServers]);
      void invalidateMCPTools(queryClient);
      queryClient.invalidateQueries([QueryKeys.mcpAuthValues]);
      queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
      queryClient.invalidateQueries([
        QueryKeys.effectivePermissions,
        'all',
        ResourceType.MCPSERVER,
      ]);

      return options?.onSuccess?.(newServer, variables, context);
    },
  });
};

/**
 * Hook for updating an existing MCP server
 */
export const useUpdateMCPServerMutation = (options?: {
  administration?: boolean;
  onMutate?: (variables: { serverName: string; data: t.MCPServerUpdateParams }) => void;
  onSuccess?: (
    data: t.MCPServerDBObjectResponse,
    variables: { serverName: string; data: t.MCPServerUpdateParams },
    context: unknown,
  ) => void;
  onError?: (
    error: Error,
    variables: { serverName: string; data: t.MCPServerUpdateParams },
    context: unknown,
  ) => void;
}): UseMutationResult<
  t.MCPServerDBObjectResponse,
  Error,
  { serverName: string; data: t.MCPServerUpdateParams }
> => {
  const queryClient = useQueryClient();

  return useMutation(
    ({ serverName, data }: { serverName: string; data: t.MCPServerUpdateParams }) =>
      saveMCPServer(() => dataService.updateMCPServer(serverName, data), options?.administration),
    {
      onMutate: (variables: { serverName: string; data: t.MCPServerUpdateParams }) =>
        options?.onMutate?.(variables),
      onError: (
        error: Error,
        variables: { serverName: string; data: t.MCPServerUpdateParams },
        context: unknown,
      ) => options?.onError?.(error, variables, context),
      onSuccess: (
        updatedServer: t.MCPServerDBObjectResponse,
        variables: { serverName: string; data: t.MCPServerUpdateParams },
        context: unknown,
      ) => {
        // Update list cache
        const listRes = queryClient.getQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers]);
        if (listRes) {
          const oldServer = listRes[variables.serverName];
          listRes[variables.serverName] = {
            ...updatedServer,
            dbId: updatedServer.dbId ?? oldServer?.dbId,
            consumeOnly: updatedServer.consumeOnly ?? oldServer?.consumeOnly,
          };

          queryClient.setQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers], {
            ...listRes,
          });
        }

        queryClient.setQueryData([QueryKeys.mcpServer, variables.serverName], updatedServer);
        queryClient.invalidateQueries([QueryKeys.mcpServers]);
        void invalidateMCPTools(queryClient);
        queryClient.invalidateQueries([QueryKeys.mcpAuthValues]);
        queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);

        if (options?.administration) {
          void refreshMCPServerDefinitions(queryClient, variables.serverName);
        }

        return options?.onSuccess?.(updatedServer, variables, context);
      },
    },
  );
};

/**
 * Hook for deleting an MCP server
 */
type MCPServerDelete = string | ({ serverName: string } & t.MCPLocalDisconnectParams);

const getDeleteServerName = (variables: MCPServerDelete): string =>
  typeof variables === 'string' ? variables : variables.serverName;

export const useDeleteMCPServerMutation = (options?: {
  onMutate?: (variables: string) => void;
  onSuccess?: (_data: { success: boolean }, variables: string, context: unknown) => void;
  onError?: (error: Error, variables: string, context: unknown) => void;
}): UseMutationResult<{ success: boolean }, Error, MCPServerDelete> => {
  const queryClient = useQueryClient();

  return useMutation(
    (variables: MCPServerDelete) => {
      if (typeof variables === 'string') return dataService.deleteMCPServer(variables);
      const { serverName, ...data } = variables;
      return dataService.deleteMCPServer(serverName, data);
    },
    {
      onMutate: (variables) => options?.onMutate?.(getDeleteServerName(variables)),
      onError: (error, variables, context) =>
        options?.onError?.(error, getDeleteServerName(variables), context),
      onSuccess: (_data, variables, context) => {
        const serverName = getDeleteServerName(variables);
        // Update list cache by removing the deleted server (immutable update)
        const listRes = queryClient.getQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers]);
        if (listRes) {
          const { [serverName]: _removed, ...remaining } = listRes;
          queryClient.setQueryData<t.MCPServersListResponse>([QueryKeys.mcpServers], remaining);
        }

        // Remove from specific server query cache
        queryClient.removeQueries([QueryKeys.mcpServer, serverName]);
        queryClient.removeQueries(mcpServerDefinitionsKey(serverName));

        // Invalidate list query to ensure consistency
        queryClient.invalidateQueries([QueryKeys.mcpServers]);
        void invalidateMCPTools(queryClient);
        queryClient.invalidateQueries([QueryKeys.mcpAuthValues]);
        queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);

        return options?.onSuccess?.(_data, serverName, context);
      },
    },
  );
};

export const useInspectMCPServerMutation = (): UseMutationResult<
  t.MCPInspectionResponse,
  Error,
  string
> => {
  const queryClient = useQueryClient();
  return useMutation(
    async (serverName: string) => {
      try {
        return await dataService.inspectMCPServer(serverName);
      } catch (error) {
        const governance = await dataService
          .getMCPServerDefinitions(serverName)
          .catch(() => undefined);
        if (!governance) throw error;
        return { success: false, tools: [], governance };
      }
    },
    {
      onSuccess: (result, serverName) => {
        queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]);
        if (result.governance) {
          void refreshMCPServerDefinitions(queryClient, serverName);
        }
      },
    },
  );
};

type MCPRevocationTarget = {
  serverName: string;
  pendingProviderRevocation?: 'retry' | 'discard';
};

export const useRevokeMCPAuthorizationMutation = (
  runtime = false,
  options?: Pick<
    UseMutationOptions<t.MCPRevocationResponse, Error, MCPRevocationTarget>,
    'onSuccess' | 'onError'
  >,
): UseMutationResult<t.MCPRevocationResponse, Error, MCPRevocationTarget> => {
  const queryClient = useQueryClient();
  return useMutation(
    ({ serverName, pendingProviderRevocation }) => {
      if (pendingProviderRevocation === 'retry') {
        return dataService.retryMCPOAuthRevocation(serverName);
      }
      if (pendingProviderRevocation === 'discard') {
        return dataService.revokeMCPOAuth(serverName, true);
      }
      return runtime
        ? dataService.revokeMCPOAuth(serverName, false, true)
        : dataService.revokeMCPOAuth(serverName);
    },
    {
      ...options,
      onSettled: async (_result, _error, { pendingProviderRevocation }) => {
        await Promise.all([
          queryClient.invalidateQueries([QueryKeys.mcpConnectionStatus]),
          ...(pendingProviderRevocation ? [] : [invalidateMCPTools(queryClient)]),
        ]);
      },
    },
  );
};
