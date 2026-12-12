import { expect, test } from '@playwright/test';
import { newGovernedChat } from './helpers';

test('a governed composer submits an eligible MCP selection and offers personal OAuth', async ({
  page,
}) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
    });
  });
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    route.fulfill({
      json: {
        records: { title: 'Eligible records' },
        personal: { title: 'Personal records', requiresOAuth: true },
      },
    }),
  );
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: {
          records: { connectionState: 'connected', requiresOAuth: false },
          personal: { connectionState: 'disconnected', requiresOAuth: true },
        },
      },
    }),
  );
  await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        oauthRequired: true,
        oauthUrl: 'https://authorization.example.test/authorize',
        oauthAttempt: { flowId: 'synthetic-flow', id: 'synthetic-attempt' },
      },
    }),
  );
  await page.route('**/api/mcp/oauth/status/synthetic-flow', (route) =>
    route.fulfill({ json: { status: 'PENDING', attemptId: 'synthetic-attempt' } }),
  );

  await newGovernedChat(page);
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: /Eligible records/ }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: /Eligible records/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page
    .getByRole('menuitemcheckbox', { name: /Personal records/ })
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  await page.route('**/api/agents/chat/**', (route) =>
    route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
  );
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.fill('Look up a record');
  const [submitted] = await Promise.all([
    page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
    ),
    input.press('Enter'),
  ]);
  expect(submitted.postDataJSON()).toMatchObject({
    text: 'Look up a record',
    ephemeralAgent: { mcp: ['records'] },
  });
});

test('a stale sign-in stops and users can clear a hidden selection without losing their draft', async ({
  page,
}) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
    });
  });
  let listingUnavailable = false;
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    listingUnavailable
      ? route.fulfill({ status: 503, json: { error: 'Synthetic outage' } })
      : route.fulfill({
          json: {
            records: { title: 'Eligible records' },
            personal: { title: 'Personal records', requiresOAuth: true },
          },
        }),
  );
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: {
          records: { connectionState: 'connected', requiresOAuth: false },
          personal: { connectionState: 'disconnected', requiresOAuth: true },
        },
      },
    }),
  );
  await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) => {
    listingUnavailable = true;
    return route.fulfill({ status: 403, json: { error: 'OAuth is unavailable' } });
  });
  await newGovernedChat(page);
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.fill('Keep this draft');
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: /Eligible records/ }).click();
  await page
    .getByRole('menuitemcheckbox', { name: /Personal records/ })
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
  await expect(
    page.getByText('Sign in is no longer available for this MCP connection'),
  ).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  await expect(page.getByRole('menuitemcheckbox')).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Clear MCP selection' }).click();
  await expect(input).toHaveValue('Keep this draft');
  await page.route('**/api/agents/chat/**', (route) =>
    route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
  );
  const [submitted] = await Promise.all([
    page.waitForRequest(
      (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
    ),
    input.press('Enter'),
  ]);
  expect(submitted.postDataJSON()).toMatchObject({ text: 'Keep this draft' });
  expect(submitted.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual([]);
});
