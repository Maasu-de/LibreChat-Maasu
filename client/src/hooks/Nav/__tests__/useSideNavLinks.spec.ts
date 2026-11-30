import { renderHook } from '@testing-library/react';
import useSideNavLinks from '../useSideNavLinks';

jest.mock('~/hooks', () => ({
  useHasAccess: () => true,
  useMCPServerManager: () => ({ availableMCPServers: [] }),
  useGetAgentsConfig: () => ({ agentsConfig: {} }),
  useAgentCapabilities: () => ({ skillsEnabled: false }),
}));
jest.mock('~/components/SidePanel/MCPBuilder/MCPBuilderPanel', () => () => null);
jest.mock('~/components/SidePanel/Agents/AgentPanelSwitch', () => () => null);
jest.mock('~/components/SidePanel/Bookmarks/BookmarkPanel', () => () => null);
jest.mock('~/components/SidePanel/Builder/PanelSwitch', () => () => null);
jest.mock('~/components/SidePanel/Parameters/Panel', () => () => null);
jest.mock('~/components/SidePanel/Memories', () => ({ MemoryPanel: () => null }));
jest.mock('~/components/SidePanel/Files/Panel', () => () => null);
jest.mock('~/components/Prompts', () => ({ PromptsAccordion: () => null }));
jest.mock('~/components/Skills', () => ({ SkillsAccordion: () => null }));

it.each([
  { governancePilotEnabled: false, use: false, visible: true },
  { governancePilotEnabled: false, use: undefined, visible: true },
  { governancePilotEnabled: true, use: false, visible: false },
  { governancePilotEnabled: true, use: true, visible: false },
])('preserves standalone creation and hides chat MCP in governed mode (%j)', (settings) => {
  const { result } = renderHook(() =>
    useSideNavLinks({
      keyProvided: false,
      governancePilotEnabled: settings.governancePilotEnabled,
      interfaceConfig: { mcpServers: { use: settings.use, create: true } },
      endpointsConfig: {},
    }),
  );
  expect(result.current.some((link) => link.id === 'mcp-builder')).toBe(settings.visible);
});
