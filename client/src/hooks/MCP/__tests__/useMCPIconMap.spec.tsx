import { renderHook } from '@testing-library/react';
import { ShareContext } from '~/Providers/ShareContext';
import { useMCPIconMap } from '../useMCPIconMap';

const mockUseGetStartupConfig = jest.fn();
const mockUseMCPServersQuery = jest.fn();
const mockUseSharedMCPServersForIcons = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: (options: { enabled: boolean }) => mockUseGetStartupConfig(options),
  useMCPServersQuery: (options: { enabled: boolean }) => mockUseMCPServersQuery(options),
}));

jest.mock('~/data-provider/MCP/shared', () => ({
  useSharedMCPServersForIcons: (shareId?: string) => mockUseSharedMCPServersForIcons(shareId),
}));

it.each([
  [undefined, false],
  [{ governancePilotEnabled: true }, false],
  [{ governancePilotEnabled: false }, true],
])('only fetches and uses cached MCP icons in standalone chat for config %p', (config, enabled) => {
  mockUseGetStartupConfig.mockReturnValue({ data: config });
  mockUseMCPServersQuery.mockReturnValue({ data: { remote: { iconPath: '/remote.svg' } } });

  const { result } = renderHook(useMCPIconMap);

  expect(mockUseSharedMCPServersForIcons).toHaveBeenCalledWith(undefined);
  expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled });
  expect(result.current.get('remote')).toBe(enabled ? '/remote.svg' : undefined);
});

it('uses share-scoped icons and falls back without reading cached chat icons', () => {
  mockUseGetStartupConfig.mockReturnValue({ data: { governancePilotEnabled: false } });
  mockUseMCPServersQuery.mockReturnValue({ data: { remote: { iconPath: '/chat.svg' } } });
  mockUseSharedMCPServersForIcons.mockReturnValue({ remote: { iconPath: '/shared.svg' } });

  const { result, rerender } = renderHook(useMCPIconMap, {
    wrapper: ({ children }) => (
      <ShareContext.Provider value={{ isSharedConvo: true, shareId: 'shared-chat' }}>
        {children}
      </ShareContext.Provider>
    ),
  });

  expect(mockUseGetStartupConfig).toHaveBeenCalledWith({ enabled: false });
  expect(mockUseMCPServersQuery).toHaveBeenCalledWith({ enabled: false });
  expect(mockUseSharedMCPServersForIcons).toHaveBeenCalledWith('shared-chat');
  expect(result.current.get('remote')).toBe('/shared.svg');

  mockUseSharedMCPServersForIcons.mockReturnValue(undefined);
  rerender();
  expect(result.current.size).toBe(0);
});
