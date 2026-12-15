import React from 'react';
import axios from 'axios';
import * as RadixToast from '@radix-ui/react-toast';
import { Toast, ToastProvider } from '@librechat/client';
import { fireEvent, render, screen, waitFor, within } from 'test/layout-test-utils';
import { ClearChats } from '../ClearChats';

const mockNewConversation = jest.fn();
jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
}));

it('shows a deletion error and lets the user retry Clear all chats', async () => {
  const deleteConversations = jest
    .spyOn(axios, 'delete')
    .mockRejectedValueOnce(new Error('Deletion failed'))
    .mockResolvedValueOnce({ data: { deletedCount: 2 } });
  render(
    <RadixToast.Provider>
      <ToastProvider>
        <ClearChats />
        <Toast />
        <RadixToast.Viewport />
      </ToastProvider>
    </RadixToast.Provider>,
  );

  const confirmDeletion = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Clear all chats' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
  };

  confirmDeletion();
  expect(await screen.findByText('Failed to delete conversation')).toBeVisible();
  expect(mockNewConversation).not.toHaveBeenCalled();

  confirmDeletion();
  await waitFor(() => expect(mockNewConversation).toHaveBeenCalledTimes(1));
  expect(deleteConversations).toHaveBeenCalledTimes(2);
});
