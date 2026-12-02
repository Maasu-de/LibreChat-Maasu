import { renderHook } from '@testing-library/react';
import { useMCPIconMap } from '../useMCPIconMap';

const mockUseGetStartupConfig = jest.fn();
const mockUseMCPServersQuery = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockUseGetStartupConfig(),
  useMCPServersQuery: (options: { enabled: boolean }) => mockUseMCPServersQuery(options),
}));

it.each([
  [undefined, false],
  [{ governancePilotEnabled: true }, false],
  [{ governancePilotEnabled: false }, true],
])('only fetches and uses cached MCP icons in standalone chat for config %p', (config, enabled) => {
  mockUseGetStartupConfig.mockReturnValue({ data: config });
  mockUseMCPServersQuery.mockReturnValue({ data: { remote: { iconPath: '/remote.svg' } } });

  const { result } = renderHook(useMCPIconMap);

  expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled });
  expect(result.current.get('remote')).toBe(enabled ? '/remote.svg' : undefined);
});
