import { useCallback, useMemo } from 'react';
import { useGetStartupConfig, useMCPToolsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export function isGovernedMCPToolId(name: string): boolean {
  return /^[a-f0-9]{64}$/.test(name);
}

export default function useGovernedMCPToolLabels(hasToolId: boolean) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const isGoverned = startupConfig?.governancePilotEnabled;
  const enabled =
    hasToolId && isGoverned === true && startupConfig?.governanceMCPExecutionEnabled === true;
  const { data, fetchStatus, isFetchedAfterMount, isSuccess } = useMCPToolsQuery({
    runtime: enabled,
    enabled,
    staleTime: 0,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
  });
  const currentListing =
    enabled && isFetchedAfterMount && isSuccess && fetchStatus === 'idle' ? data : undefined;
  const labels = useMemo(() => {
    const byId = new Map<string, string>();
    if (!currentListing?.servers) return byId;

    for (const server of Object.values(currentListing.servers)) {
      for (const { pluginKey, name } of server.tools) {
        const toolId = /^mcp:[^:]+:([a-f0-9]{64})$/.exec(pluginKey)?.[1];
        if (toolId && name) byId.set(toolId, name.replaceAll('_', ' '));
      }
    }
    return byId;
  }, [currentListing]);

  return useCallback(
    (name: string) =>
      isGoverned !== false && isGovernedMCPToolId(name)
        ? (labels.get(name) ?? localize('com_ui_tool_name_mcp'))
        : undefined,
    [isGoverned, labels, localize],
  );
}
