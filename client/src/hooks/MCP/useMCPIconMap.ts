import { useMemo } from 'react';
import { useGetStartupConfig, useMCPServersQuery } from '~/data-provider';
import { useSharedMCPServersForIcons } from '~/data-provider/MCP/shared';
import { useShareContext } from '~/Providers/ShareContext';

export function useMCPIconMap(): Map<string, string> {
  const { isSharedConvo, shareId } = useShareContext();
  const { data: startupConfig } = useGetStartupConfig({ enabled: !isSharedConvo });
  const chatEnabled =
    !isSharedConvo && startupConfig != null && !startupConfig.governancePilotEnabled;
  const { data: chatServers } = useMCPServersQuery({ enabled: chatEnabled });
  const sharedServers = useSharedMCPServersForIcons(isSharedConvo ? shareId : undefined);
  const servers = chatEnabled ? chatServers : sharedServers;

  return useMemo(() => {
    const map = new Map<string, string>();
    if (!servers) {
      return map;
    }
    for (const [serverName, config] of Object.entries(servers)) {
      if (config.iconPath) {
        map.set(serverName, config.iconPath);
      }
    }
    return map;
  }, [servers]);
}
