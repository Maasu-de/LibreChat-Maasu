import { expect, test } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  replyPrompt,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

const deletionError = 'Failed to delete conversation';

function uniqueLabel(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function firstConversation(page: Page): Locator {
  return page.getByTestId('convo-item').first();
}

function conversationByTitle(page: Page, title: string): Locator {
  return page.getByTestId('convo-item').filter({ hasText: title });
}

async function createConversation(page: Page, label: string) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  await sendMessage(page, replyPrompt(label));
  await expect(firstConversation(page)).toBeVisible();
}

async function openConversationMenu(conversation: Locator) {
  await conversation.hover();
  await conversation.getByRole('button', { name: 'Conversation Menu Options' }).click();
}

async function renameConversation(page: Page, conversation: Locator, title: string) {
  await openConversationMenu(conversation);
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const titleInput = conversation.getByRole('textbox', { name: 'New Conversation Title' });
  await titleInput.fill(title);
  await conversation.getByRole('button', { name: 'Save' }).click();
  await expect(conversation).toContainText(title);
}

async function rejectFirstConversationDeletion(page: Page) {
  let deleteRequests = 0;

  await page.route('**/api/convos', async (route: Route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }

    deleteRequests += 1;
    if (deleteRequests === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Deletion failed' }),
      });
      return;
    }

    await route.continue();
  });

  return () => deleteRequests;
}

test.describe('single conversation deletion failures', () => {
  test('shows one error and permits a retry from the confirmation dialog', async ({ page }) => {
    const title = uniqueLabel('confirmation-delete');
    await createConversation(page, title);
    const conversation = firstConversation(page);
    await renameConversation(page, conversation, title);
    const titledConversation = conversationByTitle(page, title);
    const deleteRequests = await rejectFirstConversationDeletion(page);

    await openConversationMenu(titledConversation);
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete chat?' });

    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText(deletionError)).toHaveCount(1);
    await expect(titledConversation).toContainText(title);

    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(titledConversation).toHaveCount(0);
    await expect(page.getByText(deletionError)).toHaveCount(1);
    expect(deleteRequests()).toBe(2);
  });

  test('shows one error and permits a retry from Shift-delete', async ({ page }) => {
    const title = uniqueLabel('shift-delete');
    await createConversation(page, title);
    const conversation = firstConversation(page);
    await renameConversation(page, conversation, title);
    const titledConversation = conversationByTitle(page, title);
    const deleteRequests = await rejectFirstConversationDeletion(page);

    await page.keyboard.down('Shift');
    await titledConversation.hover();
    const deleteButton = titledConversation.getByRole('button', { name: 'Delete' });

    await deleteButton.click();
    await expect(page.getByText(deletionError)).toHaveCount(1);
    await expect(titledConversation).toContainText(title);

    await deleteButton.click();
    await expect(titledConversation).toHaveCount(0);
    await expect(page.getByText(deletionError)).toHaveCount(1);
    expect(deleteRequests()).toBe(2);
    await page.keyboard.up('Shift');
  });

  test('shows one error and permits a retry from archived chats', async ({ page }) => {
    const title = uniqueLabel('archived-delete');
    await createConversation(page, title);
    const conversation = firstConversation(page);
    await renameConversation(page, conversation, title);
    const titledConversation = conversationByTitle(page, title);

    await openConversationMenu(titledConversation);
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    await expect(titledConversation).toHaveCount(0);

    await page.getByTestId('nav-user').click();
    await page.getByRole('menuitem', { name: 'Archived Chats' }).click();
    const archivedChats = page.getByRole('dialog', { name: 'Archived Chats' });
    await expect(archivedChats.getByText(title)).toBeVisible();

    const deleteRequests = await rejectFirstConversationDeletion(page);
    await archivedChats.getByRole('button', { name: 'Delete chat' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete chat?' });

    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Failed to delete archived conversation')).toHaveCount(1);
    await expect(archivedChats.getByText(title)).toBeVisible();

    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(archivedChats.getByText(title)).toHaveCount(0);
    await expect(page.getByText('Failed to delete archived conversation')).toHaveCount(1);
    expect(deleteRequests()).toBe(2);
  });
});
