import { useCallback, useMemo } from 'react';
import { useGetStartupConfig, useMCPToolsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export function isGovernedMCPToolId(name: string): boolean {
  return /^[a-f0-9]{64}$/.test(name);
}

export default function useGovernedMCPToolLabels(hasToolId: boolean) {
  const localize = useLocalize();
  const { data: startupConfig } = useGetStartupConfig();
  const isGoverned = startupConfig == null || startupConfig.governancePilotEnabled === true;
  const enabled = hasToolId && isGoverned && startupConfig?.governanceMCPExecutionEnabled === true;
  const { data } = useMCPToolsQuery({ runtime: true, enabled, retry: false });
  const labels = useMemo(() => {
    const byId = new Map<string, string>();
    if (!enabled || !data) return byId;

    for (const server of Object.values(data.servers)) {
      for (const { pluginKey, name } of server.tools) {
        const toolId = pluginKey.split(':').at(-1);
        if (toolId && name) byId.set(toolId, name.replaceAll('_', ' '));
      }
    }
    return byId;
  }, [data, enabled]);

  return useCallback(
    (name: string) =>
      isGoverned && isGovernedMCPToolId(name)
        ? (labels.get(name) ?? localize('com_ui_tool_name_mcp'))
        : undefined,
    [isGoverned, labels, localize],
  );
}
