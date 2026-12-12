import React from 'react';
import { RecoilRoot, useRecoilState, useRecoilValue } from 'recoil';
import { Constants } from 'librechat-data-provider';
import type { TEphemeralAgent } from 'librechat-data-provider';
import { renderHook, act, waitFor } from '@testing-library/react';

import { ephemeralAgentByConvoId, useApplyNewAgentTemplate } from '../agents';

jest.mock('~/utils', () => ({
  logger: {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <RecoilRoot>{children}</RecoilRoot>
);

const useAgentTemplateHarness = (conversationId: string) => {
  const applyTemplate = useApplyNewAgentTemplate();
  const ephemeralAgent = useRecoilValue(ephemeralAgentByConvoId(conversationId));
  return { applyTemplate, ephemeralAgent };
};

describe('useApplyNewAgentTemplate', () => {
  it('applies an explicit ephemeral agent when optimistic hydration makes source and target match', async () => {
    const conversationId = 'convo-123';
    const agent = {
      mcp: ['chrome-devtools'],
      skills: true,
      artifacts: 'default',
      web_search: true,
      file_search: true,
      execute_code: true,
    };
    const { result } = renderHook(() => useAgentTemplateHarness(conversationId), {
      wrapper: Wrapper,
    });

    await act(async () => {
      await result.current.applyTemplate(conversationId, conversationId, agent);
    });

    await waitFor(() => {
      expect(result.current.ephemeralAgent).toEqual(agent);
    });
  });

  it.each([[[]], [['new-selection']]])(
    'assigns the current governed composer selection %j to an unset conversation',
    async (mcp: string[]) => {
      const conversationId = 'assigned-conversation';
      const { result } = renderHook(
        () => {
          const [, setSource] = useRecoilState(ephemeralAgentByConvoId(Constants.NEW_CONVO));
          return { ...useAgentTemplateHarness(conversationId), setSource };
        },
        { wrapper: Wrapper },
      );
      const submitted = { mcp: ['at-submission'], web_search: true };

      await act(async () => {
        result.current.setSource({ mcp });
        await result.current.applyTemplate(conversationId, Constants.NEW_CONVO, submitted, true);
      });
      expect(result.current.ephemeralAgent).toEqual({ mcp, web_search: true });
    },
  );

  it.each([[[]], [['target-selection']]])(
    'preserves the assigned conversation selection %j when the completion arrives late',
    async (mcp: string[]) => {
      const conversationId = 'completed-conversation';
      const { result } = renderHook(
        () => {
          const [, setTarget] = useRecoilState(ephemeralAgentByConvoId(conversationId));
          const [, setSource] = useRecoilState(ephemeralAgentByConvoId(Constants.NEW_CONVO));
          return { ...useAgentTemplateHarness(conversationId), setSource, setTarget };
        },
        { wrapper: Wrapper },
      );
      const submitted = { mcp: ['at-submission'], web_search: true };
      await act(async () => {
        result.current.setTarget({ mcp });
        result.current.setSource({ mcp: ['different-new-draft'] });
        await result.current.applyTemplate(conversationId, Constants.NEW_CONVO, submitted, true);
      });
      expect(result.current.ephemeralAgent).toEqual({ ...submitted, mcp });
    },
  );

  it.each([
    { submitted: { mcp: ['at-submission'], web_search: true }, expected: ['at-submission'] },
    { submitted: undefined, expected: ['added-while-waiting'] },
  ])(
    'retains the available selection when source or submission state is missing',
    async ({ submitted, expected }: { submitted?: TEphemeralAgent; expected: string[] }) => {
      const conversationId = 'first-completion';
      const { result } = renderHook(
        () => {
          const [, setSource] = useRecoilState(ephemeralAgentByConvoId(Constants.NEW_CONVO));
          return { ...useAgentTemplateHarness(conversationId), setSource };
        },
        { wrapper: Wrapper },
      );
      await act(async () => {
        if (!submitted) result.current.setSource({ mcp: expected });
        await result.current.applyTemplate(conversationId, null, submitted, true);
      });
      expect(result.current.ephemeralAgent?.mcp).toEqual(expected);
    },
  );

  it('keeps a text-only assigned chat separate from a later new draft selection', async () => {
    const conversationId = 'text-only';
    const { result } = renderHook(
      () => {
        const [, setSource] = useRecoilState(ephemeralAgentByConvoId(Constants.NEW_CONVO));
        return { ...useAgentTemplateHarness(conversationId), setSource };
      },
      { wrapper: Wrapper },
    );
    await act(async () => {
      await result.current.applyTemplate(conversationId, Constants.NEW_CONVO, undefined, true);
      result.current.setSource({ mcp: ['next-draft'] });
      await result.current.applyTemplate(conversationId, Constants.NEW_CONVO, undefined, true);
    });
    expect(result.current.ephemeralAgent?.mcp).toEqual([]);
  });
});
