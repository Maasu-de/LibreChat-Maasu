import { useCallback, useContext, useMemo } from 'react';
import { eligibleRuntimeMCPTools, useRuntimeMCPEligibility } from '~/data-provider/MCP/eligibility';
import { useShareContext } from '~/Providers/ShareContext';
import { useSharedMCPEligibility } from '~/data-provider/MCP/shared';
import { AuthContext } from '~/hooks/AuthContext';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';

export function isGovernedMCPToolId(name: string): boolean {
  return /^[a-f0-9]{64}$/.test(name);
}

export default function useGovernedMCPToolLabels(hasToolId: boolean) {
  const localize = useLocalize();
  const { isSharedConvo, shareId } = useShareContext();
  const authUser = useContext(AuthContext)?.user;
  const shared = useSharedMCPEligibility(shareId, isSharedConvo === true && hasToolId);
  const { data: chatConfig } = useGetStartupConfig({ enabled: !isSharedConvo });
  const { current: chatEligibility } = useRuntimeMCPEligibility({
    user: authUser,
    enabled:
      !isSharedConvo &&
      hasToolId &&
      chatConfig?.governancePilotEnabled === true &&
      chatConfig.governanceMCPExecutionEnabled === true,
  });
  const isGoverned = isSharedConvo
    ? shared?.governancePilotEnabled
    : chatConfig?.governancePilotEnabled;
  const current = isSharedConvo ? shared?.eligibility : chatEligibility;
  const labels = useMemo(() => {
    const byId = new Map<string, string>();
    if (!current) return byId;

    for (const serverName of Object.keys(current.servers)) {
      for (const { pluginKey, name } of eligibleRuntimeMCPTools(current, serverName)) {
        const toolId = /^mcp:[^:]+:([a-f0-9]{64})$/.exec(pluginKey)?.[1];
        if (toolId && name) byId.set(toolId, name.replaceAll('_', ' '));
      }
    }
    return byId;
  }, [current]);

  return useCallback(
    (name: string) =>
      isGoverned !== false && isGovernedMCPToolId(name)
        ? (labels.get(name) ?? localize('com_ui_tool_name_mcp'))
        : undefined,
    [isGoverned, labels, localize],
  );
}
