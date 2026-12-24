import { useCallback, useContext, useMemo } from 'react';
import { eligibleRuntimeMCPTools, useRuntimeMCPEligibility } from '~/data-provider/MCP/eligibility';
import { useSharedViewerQuery } from '~/data-provider/Auth/queries';
import { useGetStartupConfig } from '~/data-provider';
import { AuthContext } from '~/hooks/AuthContext';
import { useShareContext } from '~/Providers/ShareContext';
import { useLocalize } from '~/hooks';

export function isGovernedMCPToolId(name: string): boolean {
  return /^[a-f0-9]{64}$/.test(name);
}

export default function useGovernedMCPToolLabels(hasToolId: boolean) {
  const localize = useLocalize();
  const { isSharedConvo, shareId } = useShareContext();
  const authUser = useContext(AuthContext)?.user;
  const viewer = useSharedViewerQuery(shareId, isSharedConvo === true && hasToolId);
  const verifiedViewer =
    viewer.isSuccess && !viewer.isStale && viewer.fetchStatus === 'idle' ? viewer.data : undefined;
  const { data: chatConfig } = useGetStartupConfig({ enabled: !isSharedConvo });
  const startupConfig = isSharedConvo ? verifiedViewer : chatConfig;
  const isGoverned = startupConfig?.governancePilotEnabled;
  const enabled =
    hasToolId && isGoverned === true && startupConfig?.governanceMCPExecutionEnabled === true;
  const { current } = useRuntimeMCPEligibility({
    user: isSharedConvo ? verifiedViewer?.user : authUser,
    enabled,
    conversationId: shareId,
    optionalAuth: isSharedConvo === true,
  });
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
