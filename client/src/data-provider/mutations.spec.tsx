import React from 'react';
import axios from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useDeleteConversationMutation } from './mutations';

describe('useDeleteConversationMutation', () => {
  it('forwards a failed deletion to the caller and permits a successful retry', async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
      },
    });
    const onError = jest.fn();
    const onSuccess = jest.fn();
    const deleteConversation = jest
      .spyOn(axios, 'delete')
      .mockRejectedValueOnce(new Error('Deletion failed'))
      .mockResolvedValueOnce({ data: {} });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => useDeleteConversationMutation({ onError, onSuccess }),
      { wrapper },
    );

    act(() => {
      result.current.mutate({ conversationId: 'conversation-1' });
    });

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onSuccess).not.toHaveBeenCalled();

    act(() => {
      result.current.mutate({ conversationId: 'conversation-1' });
    });

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(deleteConversation).toHaveBeenCalledTimes(2);
  });
});
