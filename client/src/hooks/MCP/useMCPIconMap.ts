import { useMemo } from 'react';
import { useGetStartupConfig, useMCPServersQuery } from '~/data-provider';

export function useMCPIconMap(): Map<string, string> {
  const { data: startupConfig } = useGetStartupConfig();
  const enabled = startupConfig != null && !startupConfig.governancePilotEnabled;
  const { data: servers } = useMCPServersQuery({ enabled });

  return useMemo(() => {
    const map = new Map<string, string>();
    if (!enabled || !servers) {
      return map;
    }
    for (const [serverName, config] of Object.entries(servers)) {
      if (config.iconPath) {
        map.set(serverName, config.iconPath);
      }
    }
    return map;
  }, [enabled, servers]);
}
