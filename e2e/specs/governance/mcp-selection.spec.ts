import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';
import { NEW_CHAT_PATH, selectModelSpec } from '../mock/helpers';
import { newGovernedChat } from './helpers';

const connectionId = '1'.repeat(24);
const toolId = 'a'.repeat(64);
const records = { title: 'Eligible records', dbId: connectionId };
const stockTool = {
  name: 'lookup_stock',
  pluginKey: `mcp:${connectionId}:${toolId}`,
  description: '',
};

test.beforeEach(async ({ page }) => {
  await page.route('**/api/mcp/tools?view=runtime', (route) =>
    route.fulfill({
      json: {
        servers: {
          records: { name: 'records', authenticated: true, tools: [stockTool] },
          personal: { name: 'personal', authenticated: false, tools: [] },
        },
      },
    }),
  );
});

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
        records,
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
  await page.route('**/api/mcp/oauth/status/synthetic-flow?view=runtime', (route) =>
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
    .getByRole('menuitem', { name: /Personal records/ })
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

for (const [action, transition] of [
  ['uncheck', 'available'],
  ['check', 'available'],
  ['revoke OAuth', 'available'],
  ['revoke custom variables', 'available'],
  ['initialize', 'available'],
  ['poll OAuth', 'available'],
  ['revoke OAuth', 'empty'],
  ['revoke custom variables', 'empty'],
  ['initialize', 'empty'],
  ['poll OAuth', 'empty'],
  ['initialize', 'hide before empty'],
  ['poll OAuth', 'hide before empty'],
] as const) {
  test(`ordinary chat drops hidden MCP connections on ${action} with catalog transition: ${transition}`, async ({
    page,
  }) => {
    const revoking = action === 'revoke OAuth' || action === 'revoke custom variables';
    const selected = action === 'uncheck' || revoking;
    const emptyCatalog = transition !== 'available';
    let catalog: 'available' | 'hidden' | 'empty' = 'available';
    if (emptyCatalog) await page.clock.install();
    await page.addInitScript(
      (mcp) => {
        localStorage.setItem('PIN_MCP_', 'true');
        localStorage.setItem('LAST_MCP_new', JSON.stringify(mcp));
        localStorage.setItem('LAST_MCP_new_TIMESTAMP', String(Date.now()));
      },
      ['hidden', 'consume-only', ...(selected ? ['records'] : [])],
    );
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), governancePilotEnabled: false },
      });
    });
    await page.route(/\/api\/roles\/(?:USER|ADMIN)$/, async (route) => {
      const response = await route.fetch();
      const role = await response.json();
      role.permissions.MCP_SERVERS.USE = true;
      await route.fulfill({ response, json: role });
    });
    await page.route('**/api/mcp/servers', (route) =>
      route.fulfill({
        json:
          catalog !== 'empty'
            ? {
                records: {
                  ...records,
                  chatMenu: catalog !== 'hidden',
                  requiresOAuth: true,
                  customUserVars: { API_KEY: { title: 'API key', description: 'Test key' } },
                },
                hidden: { title: 'Hidden', chatMenu: false },
                'consume-only': { title: 'Consume only', consumeOnly: true },
              }
            : {},
      }),
    );
    await page.route('**/api/mcp/tools', (route) =>
      route.fulfill({
        json: { servers: { records: { name: 'records', authenticated: true, tools: [] } } },
      }),
    );
    await page.route('**/api/mcp/connection/status', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: true } },
        },
      }),
    );
    const actionStarted = Promise.withResolvers<void>();
    const completeAction = Promise.withResolvers<void>();
    async function beforeActionResponse() {
      if (!emptyCatalog) return;
      actionStarted.resolve();
      await completeAction.promise;
    }
    await page.route('**/api/user/plugins', async (route) => {
      await beforeActionResponse();
      return route.fulfill({ json: { success: true } });
    });
    await page.route('**/api/mcp/records/reinitialize', async (route) => {
      await beforeActionResponse();
      return route.fulfill({
        json: {
          success: true,
          ...(action === 'poll OAuth' && {
            oauthRequired: true,
            oauthUrl: 'https://authorization.example.test/authorize',
          }),
        },
      });
    });

    await newGovernedChat(page);
    await page
      .getByRole('button', { name: /^(MCP Servers|Eligible records|[23] selected)$/ })
      .click();
    const item = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
    await expect(item).toHaveAttribute('aria-checked', String(selected));
    async function reloadCatalog(next: 'hidden' | 'empty') {
      catalog = next;
      await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + 31_000);
      const listing = page.waitForResponse((response) =>
        response.url().endsWith('/api/mcp/servers'),
      );
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      return (await listing).json();
    }
    async function emptyCatalogBeforeActionCompletes() {
      if (!emptyCatalog) return;
      try {
        await actionStarted.promise;
        if (transition === 'hide before empty') {
          expect(await reloadCatalog('hidden')).toMatchObject({ records: { chatMenu: false } });
          await expect(page.getByRole('dialog')).toBeHidden();
        }
        expect(await reloadCatalog('empty')).toEqual({});
        await expect(
          page.getByRole('button', { name: /^(MCP Servers|Eligible records)$/ }),
        ).toBeHidden();
      } finally {
        completeAction.resolve();
      }
    }
    if (action === 'uncheck' || action === 'check') {
      await item.click();
    } else {
      await item.getByRole('button').click();
      const dialog = page.getByRole('dialog');
      if (revoking) {
        const scope = action === 'revoke OAuth' ? 'button[aria-label]' : 'button:not([aria-label])';
        await dialog
          .getByRole('button', { name: 'Revoke', exact: true })
          .and(dialog.locator(scope))
          .click();
        await emptyCatalogBeforeActionCompletes();
        await expect(
          page.getByText('MCP server access revoked successfully.', { exact: true }),
        ).toBeVisible();
      } else {
        await dialog.getByRole('button', { name: 'Reinitialize', exact: true }).click();
        await emptyCatalogBeforeActionCompletes();
        const result = action === 'initialize' ? 'initialized' : 'authenticated';
        await expect(
          page.getByText(`MCP server 'records' ${result} successfully`, { exact: true }),
        ).toBeVisible();
      }
      if (!emptyCatalog) {
        await dialog.getByRole('button', { name: 'Close', exact: true }).click();
      }
      await expect(dialog).toBeHidden();
    }
    await page.keyboard.press('Escape');

    const expected = selected || transition === 'hide before empty' ? [] : ['records'];
    if (emptyCatalog) {
      await expect
        .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('LAST_MCP_new') ?? '[]')))
        .toEqual(expected);
    }
    await page.route('**/api/agents/chat/**', (route) =>
      route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
    );
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Use the current MCP selection');
    const [submitted] = await Promise.all([
      page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
      ),
      page.getByRole('button', { name: 'Send message' }).click(),
    ]);
    expect(submitted.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual(expected);
  });
}

for (const [pinned, includesVisibleServer] of [
  [true, false],
  [true, true],
  [false, false],
  [false, true],
] as const) {
  test(`ordinary MCP badge reflects menu-visible model spec assignments (pinned: ${pinned}, visible assignment: ${includesVisibleServer})`, async ({
    page,
  }) => {
    const hiddenAssignments = ['hidden', 'consume-only'];
    const assignments = [...hiddenAssignments, ...(includesVisibleServer ? ['records'] : [])];
    const specName = 'mcp-assigned';
    const specLabel = 'MCP Assigned';
    await page.addInitScript(
      (isPinned) => localStorage.setItem('PIN_MCP_', JSON.stringify(isPinned)),
      pinned,
    );
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          governancePilotEnabled: false,
          modelSpecs: {
            prioritize: true,
            list: [
              {
                name: specName,
                label: specLabel,
                preset: { endpoint: 'AI Governance Gateway', model: 'e2e-governed-model' },
                mcpServers: assignments,
              },
            ],
          },
        },
      });
    });
    await page.route(/\/api\/roles\/(?:USER|ADMIN)$/, async (route) => {
      const response = await route.fetch();
      const role = await response.json();
      role.permissions.MCP_SERVERS.USE = true;
      await route.fulfill({ response, json: role });
    });
    await page.route('**/api/mcp/servers', (route) =>
      route.fulfill({
        json: {
          records,
          hidden: { title: 'Hidden connection', chatMenu: false },
          'consume-only': { title: 'Consume-only connection', consumeOnly: true },
        },
      }),
    );
    await page.route('**/api/mcp/connection/status', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );
    await page.route('**/api/agents/chat/**', (route) =>
      route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
    );

    await page.goto(NEW_CHAT_PATH);
    await selectModelSpec(page, specLabel);

    const storedSelection = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem('LAST_MCP_new') ?? '[]'));
    await expect.poll(storedSelection).toEqual(assignments);

    const badge = page.getByRole('button', {
      name: /^(MCP Servers|Eligible records|\d+ selected|hidden|Hidden connection|consume-only|Consume-only connection)$/,
    });
    const uncheckVisible = !pinned && includesVisibleServer;
    if (pinned || includesVisibleServer) {
      await expect(badge).toHaveAccessibleName(
        includesVisibleServer ? 'Eligible records' : 'MCP Servers',
      );
      await badge.click();
      const connection = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
      await expect(connection).toHaveAttribute('aria-checked', String(includesVisibleServer));
      await expect(page.getByRole('menuitemcheckbox')).toHaveCount(1);
      if (uncheckVisible) {
        await connection.click();
        await expect.poll(storedSelection).toEqual(hiddenAssignments);
      }
      await page.keyboard.press('Escape');
    }
    if (!pinned) {
      await expect(badge).toBeHidden();
    }

    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.fill('Use the model spec assignment');
    const [submitted] = await Promise.all([
      page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
      ),
      page.getByRole('button', { name: 'Send message' }).click(),
    ]);
    expect(submitted.postDataJSON().ephemeralAgent?.mcp).toEqual(
      uncheckVisible ? hiddenAssignments : assignments,
    );
  });
}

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
            records,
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
    .getByRole('menuitem', { name: /Personal records/ })
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
  await expect(
    page.getByText('Sign in is no longer available for this MCP connection', { exact: true }),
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

test('the composer cancels only the OAuth attempt displayed after reload', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
    });
  });
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    route.fulfill({ json: { personal: { title: 'Personal records', requiresOAuth: true } } }),
  );
  const original = { flowId: 'same-flow', id: 'attempt-before-reload' };
  const replacement = { ...original, id: 'replacement-attempt' };
  let pending = original;
  let connectionState = 'connecting';
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: {
          personal: {
            connectionState,
            requiresOAuth: true,
            ...(connectionState === 'connecting' && { oauthAttempt: pending }),
          },
        },
      },
    }),
  );
  await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
    pending = replacement;
    const { flowId, attemptId } = route.request().postDataJSON();
    if (flowId !== pending.flowId || attemptId !== pending.id) {
      return route.fulfill({ status: 409, json: { error: 'OAuth attempt is no longer pending' } });
    }
    connectionState = 'disconnected';
    return route.fulfill({ json: { success: true } });
  });

  await newGovernedChat(page);
  await page.reload();
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  const server = page.getByRole('menuitem', { name: /Personal records/ });
  const cancel = server.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeVisible();
  const [first, refreshed] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
    page.waitForResponse((response) =>
      response.url().includes('/api/mcp/connection/status?view=runtime'),
    ),
    cancel.click(),
  ]);
  expect(first.status()).toBe(409);
  expect(first.request().postDataJSON()).toEqual({
    flowId: original.flowId,
    attemptId: original.id,
  });
  const status = await refreshed.json();
  expect(status.connectionStatus.personal.oauthAttempt).toEqual(replacement);
  const [second] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
    cancel.click(),
  ]);
  expect(second.status()).toBe(200);
  expect(second.request().postDataJSON()).toEqual({
    flowId: replacement.flowId,
    attemptId: replacement.id,
  });
  await expect(cancel).toHaveCount(0);
});

for (const transition of ['cancel', 'provider decline'] as const) {
  test(`a recovered OAuth attempt survives policy withdrawal until ${transition}`, async ({
    page,
  }) => {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
      });
    });
    const attempt = { flowId: 'recovered-flow', id: 'recovered-attempt' };
    let statusWithdrawn = false;
    let listWithdrawn = false;
    let failed = false;
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({
        json: listWithdrawn ? {} : { personal: { title: 'Personal records', requiresOAuth: true } },
      }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: statusWithdrawn
            ? {}
            : {
                personal: {
                  connectionState: 'connecting',
                  requiresOAuth: true,
                  oauthAttempt: attempt,
                },
              },
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/recovered-flow?view=runtime', (route) =>
      route.fulfill({ json: { attemptId: attempt.id, completed: false, failed } }),
    );
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) =>
      route.fulfill({ json: { success: true } }),
    );

    await newGovernedChat(page);
    await page.reload();
    const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
    await selector.click();
    const server = page.getByRole('menuitem', { name: /Personal records/ });
    await expect(server.getByRole('button', { name: 'Cancel' })).toBeVisible();
    statusWithdrawn = true;
    const status = await page.waitForResponse((response) =>
      response.url().includes('/api/mcp/connection/status?view=runtime'),
    );
    expect((await status.json()).connectionStatus).toEqual({});
    listWithdrawn = true;
    await Promise.all([
      page.waitForResponse((response) => response.url().includes('/api/mcp/servers?view=runtime')),
      page.evaluate(() => window.dispatchEvent(new Event('focus'))),
    ]);
    await expect(server).toHaveCount(0);
    const cancel = page.getByRole('menuitem', { name: /Cancel authorization.*personal/ });
    await expect(cancel).toBeVisible();

    if (transition === 'cancel') {
      const [cancelled] = await Promise.all([
        page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
        cancel.click(),
      ]);
      expect(cancelled.status()).toBe(200);
      expect(cancelled.request().postDataJSON()).toEqual({
        flowId: attempt.flowId,
        attemptId: attempt.id,
      });
    } else {
      failed = true;
    }
    await expect(selector).toHaveCount(0);
  });
}

for (const transition of ['policy withdrawal', 'runtime-list outage'] as const) {
  test(`an observed replacement OAuth attempt remains cancellable through ${transition}`, async ({
    page,
  }) => {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
      });
    });

    const original = { flowId: 'original-flow', id: 'original-attempt' };
    const replacement = {
      flowId: transition === 'policy withdrawal' ? original.flowId : 'replacement-flow',
      id: 'replacement-attempt',
    };
    let available = true;
    let pendingReplacement = false;
    const originalPollStarted = Promise.withResolvers<void>();
    const originalPoll = Promise.withResolvers<void>();
    let receivedOriginalPoll = false;
    let replacementPolls = 0;
    await page.route('**/api/mcp/servers?view=runtime', (route) => {
      if (!available && transition === 'runtime-list outage') return route.fulfill({ status: 503 });
      return route.fulfill({
        json: available ? { personal: { title: 'Personal records', requiresOAuth: true } } : {},
      });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', async (route) => {
      if (!available && transition === 'runtime-list outage') return route.fulfill({ status: 503 });
      if (pendingReplacement) await originalPollStarted.promise;
      return route.fulfill({
        json: {
          success: true,
          connectionStatus: available
            ? {
                personal: {
                  requiresOAuth: true,
                  connectionState: pendingReplacement ? 'connecting' : 'disconnected',
                  ...(pendingReplacement && { oauthAttempt: replacement }),
                },
              }
            : {},
        },
      });
    });
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/original',
          oauthAttempt: original,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/*', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (!receivedOriginalPoll && pathname.endsWith(`/${original.flowId}`)) {
        receivedOriginalPoll = true;
        originalPollStarted.resolve();
        await originalPoll.promise;
        return route.fulfill({ json: { attemptId: original.id, failed: true } });
      }
      if (pathname.endsWith(`/${replacement.flowId}`)) replacementPolls++;
      return route.fulfill({
        json: { attemptId: replacement.id, completed: false, failed: false },
      });
    });
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
      const { flowId, attemptId } = route.request().postDataJSON();
      if (flowId !== replacement.flowId || attemptId !== replacement.id) {
        return route.fulfill({ status: 409 });
      }
      return route.fulfill({ json: { success: true } });
    });

    await newGovernedChat(page);
    const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
    await selector.click();
    await page
      .getByRole('menuitem', { name: /Personal records/ })
      .getByRole('button')
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
    const continueButton = dialog.getByRole('button', { name: 'Continue with OAuth' });
    await expect(continueButton).toBeVisible();
    pendingReplacement = true;
    try {
      const status = await page.waitForResponse((response) =>
        response.url().includes('/api/mcp/connection/status?view=runtime'),
      );
      expect((await status.json()).connectionStatus.personal.oauthAttempt).toEqual(replacement);
      await expect(continueButton).toHaveCount(0);

      available = false;
      await Promise.all([
        page.waitForResponse((response) =>
          response.url().includes('/api/mcp/servers?view=runtime'),
        ),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ]);
      const oldResponse = page.waitForResponse((response) =>
        response.url().endsWith(`/api/mcp/oauth/status/${original.flowId}?view=runtime`),
      );
      originalPoll.resolve();
      expect((await (await oldResponse).json()).attemptId).toBe(original.id);
      await expect.poll(() => replacementPolls).toBeGreaterThan(0);

      const [cancelled] = await Promise.all([
        page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
        dialog.getByRole('button', { name: 'Cancel', exact: true }).click(),
      ]);
      expect(cancelled.status()).toBe(200);
      expect(cancelled.request().postDataJSON()).toEqual({
        flowId: replacement.flowId,
        attemptId: replacement.id,
      });
      await expect(selector).toHaveCount(0);
    } finally {
      originalPoll.resolve();
    }
  });
}

for (const ordering of ['replacement from polling', 'stale connection status'] as const) {
  test(`Cancel targets the current OAuth attempt after ${ordering}`, async ({ page }) => {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
      });
    });
    const original = { flowId: 'same-flow', id: 'original-attempt' };
    const replacement = { ...original, id: 'replacement-attempt' };
    const polling = ordering === 'replacement from polling';
    let available = true;
    let deferStatus = false;
    let replacementPolls = 0;
    const statusStarted = Promise.withResolvers<void>();
    const releaseStatus = Promise.withResolvers<void>();
    const reinitializeStarted = Promise.withResolvers<void>();
    const releaseReinitialize = Promise.withResolvers<void>();
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({
        json: available ? { personal: { title: 'Personal records', requiresOAuth: true } } : {},
      }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', async (route) => {
      const stale = deferStatus;
      if (stale) {
        statusStarted.resolve();
        await releaseStatus.promise;
      }
      await route
        .fulfill({
          json: {
            success: true,
            connectionStatus: available
              ? {
                  personal: {
                    requiresOAuth: true,
                    connectionState: stale ? 'connecting' : 'disconnected',
                    ...(stale && { oauthAttempt: original }),
                  },
                }
              : {},
          },
        })
        .catch((error) => {
          if (!stale) throw error;
        });
    });
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', async (route) => {
      if (!polling) {
        reinitializeStarted.resolve();
        await releaseReinitialize.promise;
      }
      return route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: polling ? original : replacement,
        },
      });
    });
    await page.route('**/api/mcp/oauth/status/same-flow?view=runtime', (route) => {
      const attempt = polling && available ? original : replacement;
      if (attempt === replacement) replacementPolls++;
      return route.fulfill({
        json: { status: 'PENDING', attemptId: attempt.id, completed: false, failed: false },
      });
    });
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
      const { flowId, attemptId } = route.request().postDataJSON();
      if (flowId !== replacement.flowId || attemptId !== replacement.id) {
        return route.fulfill({ status: 409 });
      }
      return route.fulfill({ json: { success: true } });
    });

    try {
      await newGovernedChat(page);
      await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
      const configure = page
        .getByRole('menuitem', { name: /Personal records/ })
        .getByRole('button');
      await expect(configure).toBeVisible();
      await configure.click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
      if (!polling) {
        await reinitializeStarted.promise;
        deferStatus = true;
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await statusStarted.promise;
        deferStatus = false;
        releaseReinitialize.resolve();
      }
      const continueButton = dialog.getByRole('button', { name: 'Continue with OAuth' });
      await expect(continueButton).toBeVisible();
      if (!polling) {
        releaseStatus.resolve();
        await expect.poll(() => replacementPolls).toBeGreaterThan(0);
        await expect(continueButton).toBeVisible();
      }
      available = false;
      await Promise.all([
        page.waitForResponse((response) =>
          response.url().includes('/api/mcp/servers?view=runtime'),
        ),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ]);
      await expect(continueButton).toHaveCount(0);
      if (polling) {
        await expect.poll(() => replacementPolls, { timeout: 15_000 }).toBeGreaterThan(1);
      }
      const [cancelled] = await Promise.all([
        page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
        dialog.getByRole('button', { name: 'Cancel', exact: true }).click(),
      ]);
      expect(cancelled.status()).toBe(200);
      expect(cancelled.request().postDataJSON()).toEqual({
        flowId: replacement.flowId,
        attemptId: replacement.id,
      });
    } finally {
      releaseReinitialize.resolve();
      releaseStatus.resolve();
    }
  });
}

for (const scenario of [
  { newestSource: 'per-flow status', outcome: 'PENDING' },
  { newestSource: 'connection status', outcome: 'PENDING' },
  { newestSource: 'per-flow status', outcome: 'COMPLETED' },
  { newestSource: 'per-flow status', outcome: 'FAILED' },
] as const) {
  const { newestSource, outcome } = scenario;
  test(`OAuth controls follow the newest ${outcome} attempt reported by ${newestSource}`, async ({
    page,
  }) => {
    await page.route('**/api/config', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
      });
    });
    const first = { flowId: 'same-flow', id: 'attempt-a', generation: 1 };
    const second = { ...first, id: 'attempt-b', generation: 2 };
    const newest = { ...first, id: 'attempt-c', generation: 3 };
    const fromPoll = newestSource === 'per-flow status' ? newest : second;
    const fromList = newestSource === 'connection status' ? newest : second;
    const listStarted = Promise.withResolvers<Request>();
    const pollStarted = Promise.withResolvers<Request>();
    const releaseList = Promise.withResolvers<void>();
    const releasePoll = Promise.withResolvers<void>();
    let available = true;
    let dialogOpening = false;
    let overlapping = false;
    let listReleased = false;
    let heldPoll = false;
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({
        json: available ? { personal: { title: 'Personal records', requiresOAuth: true } } : {},
      }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', async (route) => {
      const overlap = overlapping && !listReleased;
      if (overlap) {
        listStarted.resolve(route.request());
        await releaseList.promise;
      }
      return route.fulfill({
        json: {
          success: true,
          connectionStatus: available
            ? {
                personal: {
                  requiresOAuth: true,
                  connectionState: dialogOpening ? 'connecting' : 'disconnected',
                  ...(overlap && { oauthAttempt: fromList }),
                },
              }
            : {},
        },
      });
    });
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/original',
          oauthAttempt: first,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/same-flow?view=runtime', async (route) => {
      const overlap = overlapping && !heldPoll;
      if (overlap) {
        heldPoll = true;
        pollStarted.resolve(route.request());
        await releasePoll.promise;
      }
      let attempt = overlapping ? second : first;
      if (overlap) attempt = fromPoll;
      const status = attempt === newest ? outcome : 'PENDING';
      return route.fulfill({
        json: {
          status,
          completed: status === 'COMPLETED',
          failed: status === 'FAILED',
          attemptId: attempt.id,
          attemptGeneration: attempt.generation,
        },
      });
    });
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
      const { flowId, attemptId } = route.request().postDataJSON();
      return flowId === newest.flowId && attemptId === newest.id
        ? route.fulfill({ json: { success: true } })
        : route.fulfill({ status: 409 });
    });

    try {
      await newGovernedChat(page);
      await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
      const configure = page
        .getByRole('menuitem', { name: /Personal records/ })
        .getByRole('button');
      await expect(configure).toBeVisible();
      dialogOpening = true;
      await Promise.all([
        page.waitForResponse((response) =>
          response.url().endsWith('/api/mcp/connection/status?view=runtime'),
        ),
        configure.click(),
      ]);
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
      const continueButton = dialog.getByRole('button', { name: 'Continue with OAuth' });
      await expect(continueButton).toBeVisible();
      overlapping = true;
      const [heldListRequest, heldPollRequest] = await Promise.all([
        listStarted.promise,
        pollStarted.promise,
      ]);

      const listIsNewest = newestSource === 'connection status';
      if (outcome === 'PENDING') {
        listReleased = !listIsNewest;
        (listIsNewest ? releasePoll : releaseList).resolve();
        await expect(continueButton).toHaveCount(0);
      }
      const newestResponse = page.waitForResponse(
        (response) => response.request() === (listIsNewest ? heldListRequest : heldPollRequest),
      );
      listReleased = true;
      (listIsNewest ? releaseList : releasePoll).resolve();
      const body = await (await newestResponse).json();
      expect(listIsNewest ? body.connectionStatus.personal.oauthAttempt.id : body.attemptId).toBe(
        newest.id,
      );
      if (outcome !== 'PENDING') {
        releaseList.resolve();
        await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
      }

      available = false;
      await Promise.all([
        page.waitForResponse((response) =>
          response.url().includes('/api/mcp/servers?view=runtime'),
        ),
        page.evaluate(() => window.dispatchEvent(new Event('focus'))),
      ]);
      if (outcome !== 'PENDING') {
        await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
        await expect(continueButton).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'MCP Servers', exact: true })).toHaveCount(0);
        return;
      }
      await expect(dialog.getByRole('button', { name: 'Authenticate', exact: true })).toHaveCount(
        0,
      );
      const [cancelled] = await Promise.all([
        page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
        dialog.getByRole('button', { name: 'Cancel', exact: true }).click(),
      ]);
      expect(cancelled.request().postDataJSON()).toEqual({
        flowId: newest.flowId,
        attemptId: newest.id,
      });
      expect(cancelled.status()).toBe(200);
    } finally {
      releaseList.resolve();
      releasePoll.resolve();
    }
  });
}

for (const observation of ['status poll', 'cancellation conflict'] as const) {
  test(`the composer retires a superseded OAuth attempt after a ${observation}`, async ({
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
        json: { personal: { title: 'Personal records', requiresOAuth: true } },
      }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: {
            personal: { connectionState: 'disconnected', requiresOAuth: true },
          },
        },
      }),
    );
    const runtime = { flowId: 'shared-flow', id: 'runtime-attempt', generation: 1 };
    const inspection = { ...runtime, id: 'inspection-attempt', generation: 2 };
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: runtime,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/shared-flow*', (route) =>
      route.fulfill({
        json:
          new URL(route.request().url()).searchParams.get('view') === 'runtime'
            ? {
                status: 'FAILED',
                completed: false,
                failed: true,
                superseded: true,
                attemptGeneration: inspection.generation,
              }
            : {
                status: 'PENDING',
                completed: false,
                failed: false,
                attemptId: inspection.id,
                attemptGeneration: inspection.generation,
              },
      }),
    );
    const cancelled: unknown[] = [];
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
      cancelled.push(route.request().postDataJSON());
      return route.fulfill({
        status: 409,
        json: { error: 'MCP OAuth authorization is no longer pending' },
      });
    });

    await newGovernedChat(page);
    const button = page.getByRole('button', { name: 'MCP Servers', exact: true });
    await button.click();
    await page
      .getByRole('menuitem', { name: /Personal records/ })
      .getByRole('button')
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeVisible();
    if (observation === 'cancellation conflict') {
      await cancel.click();
      await expect(
        page.getByText('Failed to initialize MCP server', { exact: true }),
      ).toBeVisible();
    }
    await expect(dialog.getByRole('button', { name: 'Authenticate', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toHaveCount(0);
    await expect(cancel).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Authenticate', exact: true }).focus();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    const menu = page.getByRole('menu', { name: 'MCP Servers' });
    await expect
      .poll(async () => (await menu.isVisible()) || (await button.isEnabled()))
      .toBe(true);
    if (!(await menu.isVisible())) await button.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: /Cancel authorization/ })).toHaveCount(0);
    await expect(page.getByText(/OAuth login cancelled/)).toHaveCount(0);
    expect(cancelled).toEqual(
      observation === 'cancellation conflict'
        ? [{ flowId: runtime.flowId, attemptId: runtime.id }]
        : [],
    );
  });
}

test('a known OAuth attempt remains cancellable during a runtime-list outage', async ({ page }) => {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
    });
  });
  let unavailable = false;
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    unavailable
      ? route.fulfill({ status: 503, json: { error: 'Synthetic outage' } })
      : route.fulfill({ json: { personal: { title: 'Personal records', requiresOAuth: true } } }),
  );
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    unavailable
      ? route.fulfill({ status: 503, json: { error: 'Synthetic outage' } })
      : route.fulfill({
          json: {
            success: true,
            connectionStatus: {
              personal: { connectionState: 'disconnected', requiresOAuth: true },
            },
          },
        }),
  );
  const attempt = { flowId: 'known-flow', id: 'known-attempt' };
  await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        oauthRequired: true,
        oauthUrl: 'https://authorization.example.test/authorize',
        oauthAttempt: attempt,
      },
    }),
  );
  await page.route('**/api/mcp/oauth/status/known-flow?view=runtime', (route) =>
    unavailable
      ? route.fulfill({ status: 503, json: { error: 'Synthetic outage' } })
      : route.fulfill({ json: { status: 'PENDING', attemptId: attempt.id } }),
  );
  await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) =>
    route.fulfill({ json: { success: true } }),
  );

  await newGovernedChat(page);
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  await page
    .getByRole('menuitem', { name: /Personal records/ })
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  unavailable = true;
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes('/api/mcp/servers?view=runtime') && response.status() === 503,
    ),
    page.waitForResponse(
      (response) =>
        response.url().includes('/api/mcp/oauth/status/known-flow?view=runtime') &&
        response.status() === 503,
    ),
    page.evaluate(() => window.dispatchEvent(new Event('focus'))),
  ]);
  await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();

  await page.keyboard.press('Escape');
  const menu = page.getByRole('menu', { name: 'MCP Servers' });
  if (!(await menu.isVisible())) {
    await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  }
  await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(0);
  const [cancelled] = await Promise.all([
    page.waitForResponse((response) => response.url().includes('/api/mcp/oauth/cancel/')),
    menu.getByRole('menuitem', { name: /Cancel authorization.*personal/ }).click(),
  ]);
  expect(cancelled.status()).toBe(200);
  expect(cancelled.request().postDataJSON()).toEqual({
    flowId: attempt.flowId,
    attemptId: attempt.id,
  });
  await expect(page.getByRole('button', { name: 'MCP Servers', exact: true })).toHaveCount(0);
});

for (const initiallySelected of [true, false]) {
  test(`the assigned conversation preserves ${initiallySelected ? 'clearing' : 'adding'} MCP while the first send is pending`, async ({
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
      route.fulfill({ json: { records } }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    const firstSendPending = Promise.withResolvers<void>();
    await page.route('**/api/agents/chat/**', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const body = route.request().postDataJSON();
      if (body.text !== 'Assign this conversation') {
        return route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } });
      }
      await firstSendPending.promise;
      // Exercise real conversation assignment with a text reply from the fixture.
      return route.continue({ postData: { ...body, ephemeralAgent: undefined } });
    });

    await newGovernedChat(page);
    const input = page.getByRole('textbox', { name: 'Message input' });
    const trigger = page.getByRole('button', { name: 'MCP Servers', exact: true });
    const recordOption = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
    if (initiallySelected) {
      await trigger.click();
      await recordOption.click();
      await page.keyboard.press('Escape');
    }
    const isSend = (request: Request) =>
      request.method() === 'POST' && request.url().includes('/api/agents/chat/');
    await input.fill('Assign this conversation');
    const [first] = await Promise.all([page.waitForRequest(isSend), input.press('Enter')]);
    try {
      expect(first.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual(
        initiallySelected ? ['records'] : [],
      );
      await page
        .getByRole('button', {
          name: initiallySelected ? 'Eligible records' : 'MCP Servers',
          exact: true,
        })
        .click();
      await recordOption.click();
      await expect(recordOption).toHaveAttribute(
        'aria-checked',
        initiallySelected ? 'false' : 'true',
      );
      await page.keyboard.press('Escape');
    } finally {
      firstSendPending.resolve();
    }

    await expect(page).toHaveURL(/\/c\/(?!new$)[^/]+$/);
    await expect(
      page.getByTestId('messages-view').getByText(/attachment=no iban=none email=no/),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
    await input.fill('Use the updated selection');
    const [next] = await Promise.all([page.waitForRequest(isSend), input.press('Enter')]);
    expect(next.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual(
      initiallySelected ? [] : ['records'],
    );
  });
}

async function enableRuntimeMCP(page: Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), governanceMCPExecutionEnabled: true },
    });
  });
}

function mcpHistory(withTools: boolean) {
  const conversationId = '84262b86-30fc-44d0-bc1f-5d86d10827a8';
  const conversation = {
    conversationId,
    endpoint: 'AI Governance Gateway',
    model: 'e2e-governed-model',
    title: withTools ? 'MCP history fixture' : 'Text-only history fixture',
    updatedAt: '2026-01-01T12:00:00.000Z',
  };
  const question = {
    conversationId,
    messageId: 'history-question',
    parentMessageId: '00000000-0000-0000-0000-000000000000',
    isCreatedByUser: true,
    sender: 'User',
    text: 'Check inventory',
  };
  const call = (id: string) => ({
    type: 'tool_call',
    tool_call: { id, type: 'tool_call', name: toolId, args: '{}', output: 'done', progress: 1 },
  });
  const messages = [
    question,
    {
      ...conversation,
      messageId: 'history-answer',
      parentMessageId: question.messageId,
      isCreatedByUser: false,
      sender: 'Assistant',
      text: '',
      content: withTools
        ? [
            call('one'),
            { type: 'text', text: 'Single and grouped calls' },
            call('two'),
            call('three'),
          ]
        : [{ type: 'text', text: 'Saved text reply' }],
    },
  ];
  return { conversation, messages, call };
}

async function mockMCPHistory(page: Page, withTools = true) {
  const { conversation, messages } = mcpHistory(withTools);
  const { conversationId } = conversation;
  await page.route(`**/api/convos/${conversationId}`, (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.route(`**/api/messages/${conversationId}`, (route) =>
    route.fulfill({ json: messages }),
  );
  return conversation;
}

async function mockMCPShare(page: Page, isPrivate: boolean, dialogOnly = false) {
  const shareId = '84262b86-30fc-44d0-bc1f-5d86d10827a8';
  const {
    conversation,
    messages: [question, answer],
    call,
  } = mcpHistory(true);
  const single = call('single');
  const messages = [
    question,
    {
      ...answer,
      content: [
        dialogOnly
          ? {
              ...single,
              tool_call: { ...single.tool_call, name: 'calculator' },
            }
          : {
              ...single,
              tool_call: {
                ...single.tool_call,
                governedMCP: {
                  operationId: 'single',
                  stage: 'MCP_ARGUMENTS',
                  status: 'SUCCEEDED',
                  arguments: '{}',
                },
              },
            },
        {
          type: 'tool_call',
          tool_call: {
            id: 'subagent',
            type: 'tool_call',
            name: 'subagent',
            args: '{}',
            output: 'Done',
            progress: 1,
            subagent_content: dialogOnly
              ? [
                  call('first'),
                  { type: 'text', text: 'Single and grouped calls' },
                  call('second'),
                  call('third'),
                ]
              : [call('first'), call('second')],
          },
        },
      ],
    },
  ];
  await enableRuntimeMCP(page);
  await page.route(`**/api/share/${shareId}/config`, (route) =>
    route.fulfill({ json: { appTitle: 'LibreChat' } }),
  );
  await page.route(`**/api/share/${shareId}`, async (route) => {
    if (isPrivate && !(await route.request().headerValue('authorization'))) {
      return route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
    }
    return route.fulfill({ json: { ...conversation, shareId, messages } });
  });
  return `/share/${shareId}`;
}

function sharedMCPLabels(page: Page, name: string) {
  return Promise.all([
    expect(page.locator('button').getByText(`Completed ${name}`, { exact: true })).toBeVisible(),
    expect(page.getByRole('button', { name: 'Used 2 tools', exact: true })).toContainText(name),
  ]);
}

for (const trigger of ['focus', 'reconnect'] as const) {
  for (const previous of ['settled', 'pending'] as const) {
    test(`reopened shared MCP history replaces a ${previous} check after ${trigger}`, async ({
      page,
    }) => {
      const sharePath = await mockMCPShare(page, true, true);
      const oldStarted = Promise.withResolvers<void>();
      const releaseOld = Promise.withResolvers<void>();
      const oldReleased = Promise.withResolvers<void>();
      const reopenStarted = Promise.withResolvers<void>();
      const releaseReopen = Promise.withResolvers<void>();
      let phase: 'eligible' | 'held' | 'withdrawn' = 'eligible';
      let reopenedChecks = 0;
      await page.route('**/api/mcp/servers?view=runtime', async (route) => {
        if (phase === 'held') {
          oldStarted.resolve();
          await releaseOld.promise;
          await route.fulfill({ json: { records } }).catch(() => {});
          oldReleased.resolve();
          return;
        }
        if (phase === 'withdrawn') {
          reopenedChecks++;
          reopenStarted.resolve();
          await releaseReopen.promise;
          return route.fulfill({ json: {} });
        }
        return route.fulfill({ json: { records } });
      });
      await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
        route.fulfill({
          json: {
            success: true,
            connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
          },
        }),
      );

      const open = page.getByRole('button', { name: 'Ran agent', exact: true });
      const dialog = page.getByRole('dialog');
      const single = (label: string) => dialog.getByRole('button', { name: `Ran ${label}` });
      const grouped = dialog.getByRole('button', { name: 'Used 2 tools', exact: true });
      try {
        await page.goto(sharePath);
        await open.click();
        await expect(single('lookup stock')).toBeVisible();
        await expect(grouped).toContainText('lookup stock');
        if (previous === 'pending') {
          phase = 'held';
          await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          await oldStarted.promise;
          await expect(single('MCP tool')).toBeVisible();
        }
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();

        phase = 'withdrawn';
        await page.evaluate((trigger) => {
          if (trigger === 'reconnect') {
            window.dispatchEvent(new Event('offline'));
            window.dispatchEvent(new Event('online'));
          } else {
            window.dispatchEvent(new Event('focus'));
          }
        }, trigger);
        if (previous === 'pending') {
          releaseOld.resolve();
          await oldReleased.promise;
        }

        await open.click();
        await expect(single('MCP tool')).toBeVisible();
        await expect(grouped).toContainText('MCP tool');
        await reopenStarted.promise;
        const denied = page.waitForResponse((response) =>
          response.url().endsWith('/api/mcp/servers?view=runtime'),
        );
        releaseReopen.resolve();
        expect(await (await denied).json()).toEqual({});
        await expect(single('MCP tool')).toBeVisible();
        await expect(grouped).toContainText('MCP tool');
        expect(reopenedChecks).toBe(1);

        phase = 'eligible';
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await expect(single('lookup stock')).toBeVisible();
        await expect(grouped).toContainText('lookup stock');
      } finally {
        releaseOld.resolve();
        releaseReopen.resolve();
      }
    });
  }
}

for (const trigger of ['focus', 'reconnect'] as const) {
  test(`private shared MCP history follows the latest eligibility after ${trigger}`, async ({
    page,
  }) => {
    const sharePath = await mockMCPShare(page, true);
    const oldStarted = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const oldReleased = Promise.withResolvers<void>();
    let phase: 'eligible' | 'held' | 'withdrawn' | 'failed' = 'eligible';
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      expect(await route.request().headerValue('authorization')).toMatch(/^Bearer /);
      if (phase === 'held') {
        oldStarted.resolve();
        await releaseOld.promise;
        await route.fulfill({ json: { records } }).catch(() => {});
        oldReleased.resolve();
        return;
      }
      if (phase === 'failed') {
        return route.fulfill({ status: 503, json: { message: 'Runtime listing unavailable' } });
      }
      return route.fulfill({ json: phase === 'withdrawn' ? {} : { records } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    try {
      const recovery = page.waitForResponse(
        (response) => response.url().endsWith('/api/auth/refresh') && response.ok(),
      );
      await page.goto(sharePath);
      await recovery;
      await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
      await sharedMCPLabels(page, 'lookup stock');
      phase = 'held';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await oldStarted.promise;
      await sharedMCPLabels(page, 'MCP tool');

      phase = 'withdrawn';
      const withdrawn = page.waitForResponse((response) =>
        response.url().endsWith('/api/mcp/servers?view=runtime'),
      );
      await page.evaluate((trigger) => {
        if (trigger === 'reconnect') {
          window.dispatchEvent(new Event('offline'));
          window.dispatchEvent(new Event('online'));
        } else {
          window.dispatchEvent(new Event('focus'));
        }
      }, trigger);
      expect(await (await withdrawn).json()).toEqual({});
      releaseOld.resolve();
      await oldReleased.promise;
      await sharedMCPLabels(page, 'MCP tool');

      phase = 'eligible';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sharedMCPLabels(page, 'lookup stock');

      phase = 'failed';
      const failed = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/mcp/servers?view=runtime') && response.status() === 503,
      );
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await failed;
      await sharedMCPLabels(page, 'MCP tool');
    } finally {
      releaseOld.resolve();
    }
  });
}

for (const authenticated of [true, false]) {
  test(`public shared MCP history uses ${authenticated ? 'the signed-in viewer' : 'generic labels for guests'}`, async ({
    page,
  }) => {
    if (!authenticated) await page.context().clearCookies();
    const sharePath = await mockMCPShare(page, false);
    const runtimeRequests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/mcp/') && request.url().endsWith('view=runtime')) {
        runtimeRequests.push(request.url());
      }
    });
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({ json: { records } }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    const recovery = page.waitForResponse((response) =>
      response.url().endsWith('/api/auth/refresh'),
    );
    await page.goto(sharePath);
    await recovery;
    await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
    await sharedMCPLabels(page, authenticated ? 'lookup stock' : 'MCP tool');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));
    if (!authenticated) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sharedMCPLabels(page, 'MCP tool');
      expect(runtimeRequests).toEqual([]);
    }
  });
}

for (const endpoint of ['servers', 'connection/status', 'tools', 'config'] as const) {
  test(`public shared MCP history stays open after a 401 from ${endpoint}`, async ({ page }) => {
    const sharePath = await mockMCPShare(page, false);
    let sessionExpired = false;
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({ json: { records } }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );
    const authPath = endpoint === 'config' ? '/api/config' : `/api/mcp/${endpoint}?view=runtime`;
    await page.route(`**${authPath}`, (route) =>
      sessionExpired
        ? route.fulfill({ status: 401, json: { message: 'Unauthorized' } })
        : route.fallback(),
    );
    if (endpoint === 'connection/status') {
      await page.route('**/api/auth/refresh', (route) =>
        sessionExpired
          ? route.fulfill({ status: 401, json: { message: 'Session expired' } })
          : route.fallback(),
      );
    }

    await page.goto(sharePath);
    await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
    await sharedMCPLabels(page, 'lookup stock');

    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    sessionExpired = true;
    const unauthorized = page.waitForResponse(
      (response) => response.url().endsWith(authPath) && response.status() === 401,
    );
    const refresh = page.waitForResponse((response) =>
      response.url().endsWith('/api/auth/refresh'),
    );
    await page.evaluate(
      (trigger) =>
        new Promise<void>((resolve) => {
          const onRecovery = (event: Event) => {
            if (!(event instanceof CustomEvent) || event.detail.state !== 'finished') return;
            window.removeEventListener('authRecovery', onRecovery);
            resolve();
          };
          window.addEventListener('authRecovery', onRecovery);
          window.dispatchEvent(new Event(trigger));
        }),
      endpoint === 'config' ? 'tokenUpdated' : 'focus',
    );
    await unauthorized;
    await refresh;
    await sharedMCPLabels(page, 'MCP tool');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));

    await page.context().addCookies(cookies);
    sessionExpired = false;
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await sharedMCPLabels(page, 'lookup stock');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));
  });
}

for (const gatewayEnded of [false, true]) {
  test(`public shared history survives simultaneous viewer and icon 401s (${gatewayEnded ? 'gateway session ended' : 'no refresh cookie'})`, async ({
    page,
  }) => {
    const sharePath = await mockMCPShare(page, false);
    let sessionExpired = false;
    const expiredResponse = {
      status: 401,
      json: gatewayEnded ? { code: 'AUTHENTICATION_REQUIRED' } : { message: 'Unauthorized' },
    };
    await page.route('**/api/user', (route) =>
      sessionExpired ? route.fulfill(expiredResponse) : route.fallback(),
    );
    await page.route('**/api/mcp/servers', (route) =>
      route.fulfill(sessionExpired ? expiredResponse : { json: {} }),
    );
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      route.fulfill({ json: { records } }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    const initialIcons = page.waitForResponse((response) =>
      response.url().endsWith('/api/mcp/servers'),
    );
    await page.goto(sharePath);
    await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
    await sharedMCPLabels(page, 'lookup stock');
    expect((await initialIcons).ok()).toBe(true);

    let documentRequests = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests += 1;
      }
    });
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    // Advance past the ordinary icon catalog's stale time without expiring the bearer token.
    await page.clock.setFixedTime(new Date(Date.now() + 31_000));
    sessionExpired = true;
    const failures = ['/api/user', '/api/mcp/servers'].map((endpoint) =>
      page.waitForResponse(
        (response) => response.url().endsWith(endpoint) && response.status() === 401,
      ),
    );
    const renewal = gatewayEnded
      ? undefined
      : page.waitForResponse((response) => response.url().endsWith('/api/auth/refresh'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const responses = await Promise.all(failures);
    await Promise.all(responses.map((response) => response.finished()));
    if (renewal) expect(await (await renewal).text()).toBe('Refresh token not provided');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));
    await expect(page.getByRole('dialog')).toBeVisible();
    await sharedMCPLabels(page, 'MCP tool');
    expect(documentRequests).toBe(0);

    await page.context().addCookies(cookies);
    sessionExpired = false;
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await sharedMCPLabels(page, 'lookup stock');
    expect(documentRequests).toBe(0);
  });
}

test('an optional icon startup failure leaves verified shared history usable', async ({ page }) => {
  const sharePath = await mockMCPShare(page, false);
  const releaseIconConfig = Promise.withResolvers<void>();
  await page.route('**/api/config', async (route) => {
    if (await route.request().headerValue('authorization')) return route.fallback();
    await releaseIconConfig.promise;
    return route.fulfill({ status: 401, json: { code: 'AUTHENTICATION_REQUIRED' } });
  });
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    route.fulfill({ json: { records } }),
  );
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
      },
    }),
  );

  try {
    await page.goto(sharePath);
    await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
    await sharedMCPLabels(page, 'lookup stock');
    let documentRequests = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests += 1;
      }
    });
    const failure = page.waitForResponse(
      (response) => response.url().endsWith('/api/config') && response.status() === 401,
    );
    releaseIconConfig.resolve();
    await (await failure).finished();

    const rechecked = page.waitForResponse(
      (response) => response.url().endsWith('/api/mcp/servers?view=runtime') && response.ok(),
    );
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await rechecked;
    await sharedMCPLabels(page, 'lookup stock');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));
    expect(documentRequests).toBe(0);
  } finally {
    releaseIconConfig.resolve();
  }
});

for (const outcome of [
  'proactive gateway failure',
  'reactive gateway failure',
  'persistent listing 401',
  'successful renewal with a near-expiry token',
] as const) {
  test(`shared MCP verification settles after one renewal on ${outcome}`, async ({ page }) => {
    const sharePath = await mockMCPShare(page, false);
    let exercise = false;
    let renewals = 0;
    let viewerReads = 0;
    let listings = 0;
    const proactive = outcome === 'proactive gateway failure';
    const gatewayFailure = proactive || outcome === 'reactive gateway failure';
    const recoverWithShortToken = outcome === 'successful renewal with a near-expiry token';
    let initialToken = '';
    await page.route('**/api/auth/refresh', async (route) => {
      if (!exercise) {
        const response = await route.fetch();
        initialToken = (await response.json()).token;
        return route.fulfill({ response });
      }
      renewals += 1;
      if (gatewayFailure) {
        return route.fulfill({ status: 401, json: { code: 'AUTHENTICATION_REQUIRED' } });
      }
      if (recoverWithShortToken) {
        return route.fulfill({ json: { token: initialToken } });
      }
      return route.fallback();
    });
    await page.route('**/api/user', (route) => {
      if (exercise) viewerReads += 1;
      return route.fallback();
    });
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (exercise) {
        listings += 1;
        if (recoverWithShortToken && listings === 1) {
          // Enter the renewal window after the initial read has started.
          await page.clock.setFixedTime(nearExpiry);
        }
        if (!proactive && (!recoverWithShortToken || listings === 1)) {
          return route.fulfill({ status: 401, json: { message: 'Unauthorized' } });
        }
      }
      return route.fulfill({ json: { records } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    await page.goto(sharePath);
    await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
    await sharedMCPLabels(page, 'lookup stock');

    let documentRequests = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests += 1;
      }
    });
    const renewed = page.waitForResponse((response) =>
      response.url().endsWith('/api/auth/refresh'),
    );
    const finalListing = !gatewayFailure
      ? page.waitForResponse(
          (response) => response.url().endsWith('/api/mcp/servers?view=runtime') && listings === 2,
        )
      : undefined;
    const { exp } = JSON.parse(Buffer.from(initialToken.split('.')[1], 'base64url').toString());
    const nearExpiry = new Date(exp * 1000 - 90_000);
    if (proactive) {
      await page.clock.setFixedTime(nearExpiry);
    }
    exercise = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    expect((await renewed).status()).toBe(gatewayFailure ? 401 : 200);
    await finalListing;
    await sharedMCPLabels(page, recoverWithShortToken ? 'lookup stock' : 'MCP tool');
    await expect(page).toHaveURL(new RegExp(`${sharePath}$`));
    expect(documentRequests).toBe(0);
    expect(renewals).toBe(1);
    const startedChecks = proactive ? 0 : 1;
    const retriedChecks = gatewayFailure ? 0 : 1;
    expect(viewerReads).toBe(startedChecks + retriedChecks);
    expect(listings).toBe(startedChecks + retriedChecks);
  });
}

test('private shared messages still require authentication after failed session recovery', async ({
  page,
}) => {
  const sharePath = await mockMCPShare(page, true);
  await page.context().clearCookies();
  await page.goto(sharePath);
  await expect(page).toHaveURL((url) => {
    return url.pathname === '/login' && url.searchParams.get('redirect_to') === sharePath;
  });
});

for (const changedIdentity of ['viewer', 'tenant'] as const) {
  test(`shared MCP history verifies the replacement ${changedIdentity} after renewal`, async ({
    page,
  }) => {
    const sharePath = await mockMCPShare(page, true);
    const viewerStarted = Promise.withResolvers<void>();
    const releaseViewer = Promise.withResolvers<void>();
    const replacementStarted = Promise.withResolvers<void>();
    let failViewer = true;
    let requireRefresh = false;
    let identityChanged = false;
    let replacementVerified = false;
    await page.route('**/api/auth/refresh', async (route) => {
      const response = await route.fetch();
      if (!requireRefresh && !failViewer && response.ok()) identityChanged = true;
      return route.fulfill({ response });
    });
    await page.route('**/api/user', async (route) => {
      if (failViewer) {
        return route.fulfill({ status: 503, json: { message: 'Viewer unavailable' } });
      }
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const user = await response.json();
      if (identityChanged) {
        viewerStarted.resolve();
        await releaseViewer.promise;
        replacementVerified = true;
        if (changedIdentity === 'tenant') user.tenantId = 'replacement-tenant';
        if (changedIdentity === 'viewer') user.id = 'replacement-viewer';
      }
      return route.fulfill({ response, json: user });
    });
    await page.route('**/api/mcp/servers?view=runtime', (route) => {
      if (requireRefresh) {
        requireRefresh = false;
        return route.fulfill({ status: 401, json: { message: 'Refresh required' } });
      }
      if (replacementVerified) replacementStarted.resolve();
      return route.fulfill({ json: identityChanged ? {} : { records } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    try {
      const viewerFailed = page.waitForResponse(
        (response) => response.url().endsWith('/api/user') && response.status() === 503,
      );
      await page.goto(sharePath);
      await viewerFailed;
      await page.getByRole('button', { name: 'Ran agent', exact: true }).click();
      await sharedMCPLabels(page, 'MCP tool');
      failViewer = false;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await sharedMCPLabels(page, 'lookup stock');

      requireRefresh = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await viewerStarted.promise;
      await sharedMCPLabels(page, 'MCP tool');
      releaseViewer.resolve();
      await replacementStarted.promise;
      await sharedMCPLabels(page, 'MCP tool');
    } finally {
      releaseViewer.resolve();
    }
  });
}

async function openMCPHistory(page: Page) {
  await enableRuntimeMCP(page);
  const { conversationId } = await mockMCPHistory(page);
  await page.goto(`/c/${conversationId}`);
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
}

for (const navigation of ['text-only sidebar', 'tool sidebar', 'browser forward'] as const) {
  test(`opening saved history via ${navigation} supersedes an earlier eligibility read`, async ({
    page,
  }) => {
    const withTools = navigation === 'tool sidebar';
    await enableRuntimeMCP(page);
    const conversation = await mockMCPHistory(page, withTools);
    await page.route(/\/api\/convos(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { conversations: [conversation], nextCursor: null } }),
    );
    await page.route('**/api/agents/chat/**', (route) =>
      route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
    );

    const oldStarted = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const oldReleased = Promise.withResolvers<void>();
    const freshStarted = Promise.withResolvers<void>();
    const releaseFresh = Promise.withResolvers<void>();
    let phase: 'eligible' | 'held' | 'withdrawn' = 'eligible';
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (phase === 'held') {
        oldStarted.resolve();
        await releaseOld.promise;
        await route.fulfill({ json: { records } }).catch(() => {});
        oldReleased.resolve();
        return;
      }
      if (phase === 'withdrawn') {
        freshStarted.resolve();
        await releaseFresh.promise;
        return route.fulfill({ json: {} });
      }
      return route.fulfill({ json: { records } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );

    try {
      await newGovernedChat(page);
      const entry = page.getByRole('button', { name: `${conversation.title} conversation` });
      const savedURL = new RegExp(`/c/${conversation.conversationId}$`);
      if (navigation === 'browser forward') {
        await entry.click();
        await expect(page).toHaveURL(savedURL);
        await page.goBack();
        await expect(page).toHaveURL(/\/c\/new$/);
      }
      const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
      await expect(selector).toBeVisible();
      phase = 'held';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await oldStarted.promise;

      phase = 'withdrawn';
      if (navigation === 'browser forward') {
        await page.goForward();
      } else {
        await entry.click();
      }
      await expect(page).toHaveURL(savedURL);
      const reply = page.getByText(withTools ? 'Single and grouped calls' : 'Saved text reply');
      await expect(reply).toBeVisible();
      await freshStarted.promise;
      await expect(selector).toHaveCount(0);
      const freshResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/mcp/servers?view=runtime') && response.status() === 200,
      );
      releaseFresh.resolve();
      expect(await (await freshResponse).json()).toEqual({});
      releaseOld.resolve();
      await oldReleased.promise;
      await expect(selector).toHaveCount(0);
      if (withTools) {
        await expect(
          page.locator('button').getByText('Ran MCP tool', { exact: true }),
        ).toBeVisible();
        await expect(page.locator('button[aria-label="Used 2 tools"]')).toContainText('MCP tool');
      }
      const input = page.getByRole('textbox', { name: 'Message input' });
      await input.fill('Continue the saved conversation');
      if (withTools) {
        await input.press('Enter');
        await expect(page.getByText(/Saved tool results cannot be verified/)).toBeVisible();
        await expect(input).toHaveValue('Continue the saved conversation');
        return;
      }
      const [submitted] = await Promise.all([
        page.waitForRequest(
          (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
        ),
        input.press('Enter'),
      ]);
      expect(submitted.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual([]);
    } finally {
      releaseOld.resolve();
      releaseFresh.resolve();
    }
  });
}

for (const trigger of ['focus', 'reconnect'] as const) {
  test(`a newer ${trigger} refresh supersedes withdrawn MCP access in the selector and history`, async ({
    page,
  }) => {
    let withdrawn = false;
    const releaseOld = Promise.withResolvers<void>();
    const oldStarted = Promise.withResolvers<void>();
    const freshStarted = Promise.withResolvers<void>();
    const releaseFresh = Promise.withResolvers<void>();
    const oldReleased = Promise.withResolvers<void>();
    let verifiedAgain = false;
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (withdrawn) {
        freshStarted.resolve();
        await releaseFresh.promise;
        return route.fulfill({ json: {} });
      }
      if (!verifiedAgain) {
        oldStarted.resolve();
        await releaseOld.promise;
        // An aborted browser request may have no response channel left here.
        await route.fulfill({ json: { records } }).catch(() => {});
        oldReleased.resolve();
        return;
      }
      return route.fulfill({ json: { records } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: withdrawn
            ? {}
            : { records: { connectionState: 'connected', requiresOAuth: false } },
        },
      }),
    );
    // Keep the tool listing positive to verify that it cannot establish eligibility by itself.
    try {
      await openMCPHistory(page);
      await oldStarted.promise;
      await expect(page.locator('button').getByText('Ran MCP tool', { exact: true })).toBeVisible();
      const group = page.locator('button[aria-label="Used 2 tools"]');
      await expect(group).toContainText('MCP tool');
      withdrawn = true;
      if (trigger === 'focus') {
        await page.evaluate(() => {
          window.dispatchEvent(new Event('blur'));
          window.dispatchEvent(new Event('focus'));
        });
      } else {
        await page.evaluate(() => {
          window.dispatchEvent(new Event('offline'));
          window.dispatchEvent(new Event('online'));
        });
      }
      await freshStarted.promise;
      await expect(page.getByRole('button', { name: 'MCP Servers', exact: true })).toHaveCount(0);
      await expect(group).toContainText('MCP tool');

      const freshResponse = page.waitForResponse((response) =>
        response.url().endsWith('/api/mcp/servers?view=runtime'),
      );
      releaseFresh.resolve();
      expect(await (await freshResponse).json()).toEqual({});
      releaseOld.resolve();
      await oldReleased.promise;
      await expect(page.getByRole('button', { name: 'MCP Servers', exact: true })).toHaveCount(0);
      await expect(page.locator('button').getByText('Ran MCP tool', { exact: true })).toBeVisible();
      await expect(group).toContainText('MCP tool');

      withdrawn = false;
      verifiedAgain = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
      await selector.click();
      await expect(page.getByRole('menuitemcheckbox', { name: /Eligible records/ })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(
        page.locator('button').getByText('Ran lookup stock', { exact: true }),
      ).toBeVisible();
      await expect(group).toContainText('lookup stock');
    } finally {
      releaseOld.resolve();
      releaseFresh.resolve();
    }
  });
}

test('OAuth revocation and both reauthorization outcomes refresh the selector and history', async ({
  page,
}) => {
  let authorized = true;
  let attempt = 0;
  await page.route('**/api/mcp/servers?view=runtime', (route) =>
    route.fulfill({ json: { records: { ...records, requiresOAuth: true } } }),
  );
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: {
          records: {
            connectionState: authorized ? 'connected' : 'disconnected',
            requiresOAuth: true,
          },
        },
      },
    }),
  );
  await page.route('**/api/mcp/tools?view=runtime', (route) =>
    route.fulfill({
      json: {
        servers: {
          records: {
            name: 'records',
            authenticated: authorized,
            tools: authorized ? [stockTool] : [],
          },
        },
      },
    }),
  );
  await page.route('**/api/mcp/records/oauth/revoke?view=runtime', (route) => {
    authorized = false;
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/mcp/records/reinitialize?view=runtime', (route) => {
    attempt += 1;
    return route.fulfill({
      json: {
        success: true,
        oauthRequired: true,
        oauthUrl: 'https://authorization.example.test/authorize',
        oauthAttempt: { flowId: `test-flow-${attempt}`, id: `attempt-${attempt}` },
      },
    });
  });
  await page.route(/\/api\/mcp\/oauth\/status\/test-flow-\d+\?view=runtime$/, (route) => {
    authorized = attempt === 2;
    return route.fulfill({
      json: {
        status: 'COMPLETED',
        completed: true,
        failed: false,
        attemptId: `attempt-${attempt}`,
      },
    });
  });
  await openMCPHistory(page);
  const group = page.locator('button[aria-label="Used 2 tools"]');
  await expect(page.locator('button').getByText('Ran lookup stock', { exact: true })).toBeVisible();
  await expect(group).toContainText('lookup stock');
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  await page
    .getByRole('menuitemcheckbox', { name: /Eligible records/ })
    .getByRole('button')
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(
    page.getByText('MCP server access revoked successfully.', { exact: true }),
  ).toBeVisible();
  const authenticate = dialog.getByRole('button', { name: 'Authenticate', exact: true });
  await expect(authenticate).toBeVisible();
  await expect(page.locator('button').getByText('Ran MCP tool', { exact: true })).toBeVisible();
  await expect(group).toContainText('MCP tool');

  const firstCompletion = page.waitForResponse((r) =>
    r.url().includes('/oauth/status/test-flow-1'),
  );
  await authenticate.click();
  await firstCompletion;
  await expect(authenticate).toBeVisible();
  await expect(page.locator('button').getByText('Ran MCP tool', { exact: true })).toBeVisible();
  await expect(group).toContainText('MCP tool');

  const secondCompletion = page.waitForResponse((r) =>
    r.url().includes('/oauth/status/test-flow-2'),
  );
  await authenticate.click();
  await secondCompletion;
  await expect(page.locator('button').getByText('Ran lookup stock', { exact: true })).toBeVisible();
  await expect(group).toContainText('lookup stock');
  await page.keyboard.press('Escape');
  const menu = page.getByRole('menu', { name: 'MCP Servers' });
  if (!(await menu.isVisible())) {
    await page.getByRole('button', { name: 'Eligible records', exact: true }).click();
  }
  await expect(menu.getByRole('menuitemcheckbox', { name: /Eligible records/ })).toBeVisible();
});

for (const [outcome, result, notification] of [
  [
    'no provider endpoint',
    {
      json: { success: true, provider_revocation: { outcome: 'failure', reason: 'not_attempted' } },
    },
    'Disconnected locally. No provider revocation endpoint is available. Revoke access from your provider account if needed.',
  ],
  [
    'provider rejection',
    {
      json: {
        success: true,
        provider_revocation: { outcome: 'failure', reason: 'provider_rejected' },
      },
    },
    'Disconnected locally. The provider could not revoke access. Select Retry provider revocation to retry.',
  ],
  [
    'unavailable provider tokens',
    {
      json: {
        success: true,
        provider_revocation: { outcome: 'failure', reason: 'tokens_unavailable' },
      },
    },
    'Disconnected locally. Provider revocation failed; the provider tokens may still be valid.',
  ],
  [
    'local failure',
    { status: 503, json: { success: false } },
    'Error updating MCP custom user variables',
  ],
] as const) {
  test(`revocation reports ${outcome} while eligibility refreshes`, async ({ page }) => {
    const refreshing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = { ...records, requiresOAuth: true };
    let revoked = false;
    let authorized = true;
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (revoked) {
        refreshing.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { records: server } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: {
            records: {
              requiresOAuth: true,
              connectionState: authorized ? 'connected' : 'disconnected',
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/tools?view=runtime', (route) =>
      route.fulfill({
        json: {
          servers: {
            records: { authenticated: authorized, tools: authorized ? [stockTool] : [] },
          },
        },
      }),
    );
    await page.route('**/api/mcp/records/oauth/revoke?view=runtime', (route) => {
      revoked = true;
      authorized = outcome === 'local failure';
      return route.fulfill(result);
    });

    try {
      await openMCPHistory(page);
      await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
      await page
        .getByRole('menuitemcheckbox', { name: /Eligible records/ })
        .getByRole('button')
        .click();
      const dialog = page.getByRole('dialog');
      const revoke = dialog.getByRole('button', { name: 'Revoke', exact: true });
      await revoke.click();
      await refreshing.promise;
      await expect(dialog).toBeVisible();
      await expect(revoke).toHaveCount(0);
      await expect(page.getByText(notification, { exact: true })).toBeVisible();
      release.resolve();
      await expect(
        dialog.getByRole('button', {
          name: outcome === 'local failure' ? 'Reinitialize' : 'Authenticate',
          exact: true,
        }),
      ).toBeVisible();
    } finally {
      release.resolve();
    }
  });
}

for (const [completion, change] of [
  ['OAuth polling', 'clear another selection'],
  ['OAuth polling', 'add another selection'],
  ['OAuth polling', 'clear the reauthorizing connection'],
  ['OAuth polling', 'uncheck the reauthorizing connection'],
  ['initialization', 'clear another selection'],
  ['initialization', 'add another selection'],
  ['initialization', 'clear the reauthorizing connection'],
  ['initialization', 'uncheck the reauthorizing connection'],
] as const) {
  test(`${completion} preserves the choice to ${change} after settings close`, async ({ page }) => {
    const personalId = '2'.repeat(24);
    const personal = { title: 'Personal records', requiresOAuth: true, dbId: personalId };
    const attempt = { flowId: 'selection-flow', id: 'selection-attempt', generation: 1 };
    const finish = Promise.withResolvers<void>();
    const initializing = Promise.withResolvers<void>();
    const reauthorizing = change.endsWith('the reauthorizing connection');
    const uncheck = change.startsWith('uncheck');
    const adding = change.startsWith('add');
    const expectedSelection = adding ? ['records', 'personal'] : ['personal'];
    let authorized = reauthorizing;
    let listingUnavailable = false;
    await page.route('**/api/mcp/servers?view=runtime', (route) =>
      listingUnavailable
        ? route.fulfill({ status: 503, json: {} })
        : route.fulfill({ json: { records, personal } }),
    );
    await page.route('**/api/mcp/tools?view=runtime', (route) =>
      route.fulfill({
        json: {
          servers: {
            records: { authenticated: true, tools: [stockTool] },
            personal: {
              authenticated: authorized,
              tools: authorized ? [{ ...stockTool, pluginKey: `mcp:${personalId}:${toolId}` }] : [],
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: {
            records: { connectionState: 'connected', requiresOAuth: false },
            personal: {
              connectionState: authorized ? 'connected' : 'disconnected',
              requiresOAuth: true,
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', async (route) => {
      initializing.resolve();
      if (completion === 'OAuth polling') {
        return route.fulfill({
          json: {
            success: true,
            oauthRequired: true,
            oauthUrl: 'https://authorization.example.test/authorize',
            oauthAttempt: attempt,
          },
        });
      }
      await finish.promise;
      authorized = true;
      return route.fulfill({ json: { success: true, oauthRequired: false } });
    });
    await page.route('**/api/mcp/oauth/status/selection-flow?view=runtime', async (route) => {
      await finish.promise;
      authorized = true;
      return route.fulfill({
        json: {
          status: 'COMPLETED',
          completed: true,
          attemptId: attempt.id,
          attemptGeneration: attempt.generation,
        },
      });
    });
    await page.route('**/api/agents/chat/**', (route) =>
      route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
    );

    const selector = (name: string) => page.getByRole('button', { name, exact: true });
    const menu = page.getByRole('menu', { name: 'MCP Servers' });
    const recordsOption = menu.getByRole('menuitemcheckbox', { name: /Eligible records/ });
    const personalOption = menu.getByRole('menuitemcheckbox', { name: /Personal records/ });
    const dialog = page.getByRole('dialog');
    try {
      await enableRuntimeMCP(page);
      await newGovernedChat(page);
      await selector('MCP Servers').click();
      if (change === 'clear another selection') {
        await recordsOption.click();
        await expect(recordsOption).toHaveAttribute('aria-checked', 'true');
      }
      if (reauthorizing) {
        await personalOption.click();
        await expect(personalOption).toHaveAttribute('aria-checked', 'true');
      }
      await menu
        .getByRole(reauthorizing ? 'menuitemcheckbox' : 'menuitem', { name: /Personal records/ })
        .getByRole('button')
        .click();
      await dialog
        .getByRole('button', { name: reauthorizing ? 'Reinitialize' : 'Authenticate', exact: true })
        .click();
      await initializing.promise;
      if (completion === 'OAuth polling') {
        await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toBeVisible();
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      if (change.startsWith('clear')) {
        listingUnavailable = true;
        const outage = page.waitForResponse(
          (r) => r.url().endsWith('/api/mcp/servers?view=runtime') && r.status() === 503,
        );
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await outage;
        if (!(await menu.isVisible())) await selector('MCP Servers').click();
        await menu.getByRole('menuitem', { name: 'Clear MCP selection' }).click();
        await expect
          .poll(() => page.evaluate(() => localStorage.getItem('LAST_MCP_new')))
          .toBe('[]');
        listingUnavailable = false;
      } else if (uncheck) {
        if (!(await menu.isVisible())) await selector('Personal records').click();
        await personalOption.click();
        await expect(personalOption).toHaveAttribute('aria-checked', 'false');
        await page.keyboard.press('Escape');
      } else {
        if (!(await menu.isVisible())) await selector('MCP Servers').click();
        await recordsOption.click();
        await expect(recordsOption).toHaveAttribute('aria-checked', 'true');
        await page.keyboard.press('Escape');
      }
      finish.resolve();
      await expect(
        page.getByText(
          completion === 'OAuth polling'
            ? "MCP server 'personal' authenticated successfully"
            : "MCP server 'personal' initialized successfully",
          { exact: true },
        ),
      ).toBeVisible();
      const authorizedLabel = adding ? '2 selected' : 'Personal records';
      await selector(reauthorizing ? 'MCP Servers' : authorizedLabel).click();
      await expect(recordsOption).toHaveAttribute('aria-checked', adding ? 'true' : 'false');
      await expect(personalOption).toHaveAttribute(
        'aria-checked',
        reauthorizing ? 'false' : 'true',
      );
      await page.keyboard.press('Escape');
      const input = page.getByRole('textbox', { name: 'Message input' });
      await input.fill('Use the updated MCP selection');
      const [submitted] = await Promise.all([
        page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/api/agents/chat/')),
        input.press('Enter'),
      ]);
      expect(submitted.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual(
        reauthorizing ? [] : expectedSelection,
      );
    } finally {
      finish.resolve();
    }
  });
}

for (const completion of [
  'OAuth polling',
  'unversioned OAuth polling',
  'initialization',
] as const) {
  for (const [trigger, outcome] of [
    ['focus', 'eligible'],
    ['reconnect', 'eligible'],
    ['focus', 'withdrawn'],
    ['reconnect', 'failed'],
    ['focus', 'cleared'],
    ['reconnect', 'replaced'],
    ['focus', 'hidden'],
  ] as const) {
    test(`${completion} follows a superseding ${trigger} refresh when the connection is ${outcome}`, async ({
      page,
    }) => {
      const polling = completion !== 'initialization';
      const attempt = {
        flowId: 'completion-flow',
        id: 'completion-attempt',
        ...(completion === 'OAuth polling' && { generation: 1 }),
      };
      const replacement = { flowId: 'new-flow', id: 'new-attempt', generation: 2 };
      const server = { ...records, requiresOAuth: true };
      const finish = Promise.withResolvers<void>();
      const preCompletionListing = Promise.withResolvers<void>();
      const pollStarted = Promise.withResolvers<void>();
      const oldStarted = Promise.withResolvers<void>();
      const releaseOld = Promise.withResolvers<void>();
      const oldReleased = Promise.withResolvers<void>();
      const freshStarted = Promise.withResolvers<void>();
      const releaseFresh = Promise.withResolvers<void>();
      let phase: 'initial' | 'completion' | 'replacement' | 'restored' = 'initial';
      let initializing = false;

      await page.route('**/api/mcp/servers?view=runtime', async (route) => {
        if (phase === 'completion') {
          oldStarted.resolve();
          await releaseOld.promise;
          await route.fulfill({ json: { records: server } }).catch(() => {});
          oldReleased.resolve();
          return;
        }
        if (phase === 'replacement') {
          freshStarted.resolve();
          await releaseFresh.promise;
          if (outcome === 'withdrawn') return route.fulfill({ json: {} });
          if (outcome === 'failed') return route.fulfill({ status: 503, json: {} });
          if (outcome === 'hidden') {
            return route.fulfill({ json: { records: { ...server, chatMenu: false } } });
          }
        }
        await route.fulfill({ json: { records: server } });
        if (initializing) preCompletionListing.resolve();
      });
      await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
        route.fulfill({
          json: {
            success: true,
            connectionStatus: {
              records: {
                connectionState:
                  phase !== 'initial' || outcome === 'cleared' ? 'connected' : 'disconnected',
                requiresOAuth: true,
                ...(phase === 'replacement' &&
                  outcome === 'replaced' && { oauthAttempt: replacement }),
              },
            },
          },
        }),
      );
      await page.route('**/api/mcp/records/reinitialize?view=runtime', async (route) => {
        initializing = true;
        if (polling) {
          return route.fulfill({
            json: {
              success: true,
              oauthRequired: true,
              oauthUrl: 'https://authorization.example.test/authorize',
              oauthAttempt: attempt,
            },
          });
        }
        await finish.promise;
        return route.fulfill({ json: { success: true, oauthRequired: false } });
      });
      await page.route('**/api/mcp/oauth/status/completion-flow?view=runtime', async (route) => {
        pollStarted.resolve();
        await finish.promise;
        return route.fulfill({
          json: {
            status: 'COMPLETED',
            completed: true,
            attemptId: attempt.id,
            attemptGeneration: attempt.generation,
          },
        });
      });
      await page.route('**/api/mcp/oauth/status/new-flow?view=runtime', (route) =>
        route.fulfill({ json: { status: 'PENDING', attemptId: replacement.id } }),
      );
      await page.route('**/api/mcp/oauth/cancel/records?view=runtime', (route) => {
        phase = 'restored';
        return route.fulfill({ json: { success: true } });
      });
      await page.route('**/api/agents/chat/**', (route) =>
        route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
      );

      const selector = (name: string) => page.getByRole('button', { name, exact: true });
      const menu = page.getByRole('menu', { name: 'MCP Servers' });
      const option = menu.getByRole('menuitemcheckbox', { name: /Eligible records/ });
      const dialog = page.getByRole('dialog');
      const success = page.getByText(
        polling
          ? "MCP server 'records' authenticated successfully"
          : "MCP server 'records' initialized successfully",
        { exact: true },
      );
      const failed = page.getByText('Failed to initialize MCP server', { exact: true });
      const listingResponse = () =>
        page.waitForResponse((response) =>
          response.url().endsWith('/api/mcp/servers?view=runtime'),
        );
      try {
        await enableRuntimeMCP(page);
        await newGovernedChat(page);
        await selector('MCP Servers').click();
        if (outcome === 'cleared') {
          await option.click();
          await expect(option).toHaveAttribute('aria-checked', 'true');
          await option.getByRole('button').click();
        } else {
          await menu
            .getByRole('menuitem', { name: /Eligible records/ })
            .getByRole('button')
            .click();
        }
        await dialog
          .getByRole('button', {
            name: outcome === 'cleared' ? 'Reinitialize' : 'Authenticate',
            exact: true,
          })
          .click();
        if (polling) {
          await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toBeVisible();
          await Promise.all([pollStarted.promise, preCompletionListing.promise]);
        }
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        phase = 'completion';
        finish.resolve();
        await oldStarted.promise;
        await expect(success).toHaveCount(0);

        phase = 'replacement';
        await page.evaluate((event) => {
          if (event === 'focus') {
            window.dispatchEvent(new Event('blur'));
            window.dispatchEvent(new Event('focus'));
          } else {
            window.dispatchEvent(new Event('offline'));
            window.dispatchEvent(new Event('online'));
          }
        }, trigger);
        await freshStarted.promise;
        await expect(success).toHaveCount(0);
        if (outcome === 'cleared') {
          await selector('MCP Servers').click();
          await menu.getByRole('menuitem', { name: 'Clear MCP selection' }).click();
          await expect
            .poll(() => page.evaluate(() => localStorage.getItem('LAST_MCP_new')))
            .toBe('[]');
          await page.keyboard.press('Escape');
        }

        const freshResponse = listingResponse();
        releaseFresh.resolve();
        await freshResponse;
        releaseOld.resolve();
        await oldReleased.promise;

        const selected = outcome === 'eligible';
        if (outcome === 'withdrawn' || outcome === 'failed') {
          await expect(failed).toBeVisible();
          await expect(selector('MCP Servers')).toHaveCount(0);
        } else if (outcome !== 'replaced') {
          await expect(success).toHaveCount(1);
        }
        if (outcome === 'withdrawn' || outcome === 'failed' || outcome === 'hidden') {
          phase = 'restored';
          await Promise.all([
            listingResponse(),
            page.evaluate(() => window.dispatchEvent(new Event('focus'))),
          ]);
        }

        await selector(selected ? 'Eligible records' : 'MCP Servers').click();
        await expect(option).toHaveAttribute('aria-checked', String(selected));
        if (outcome === 'replaced') {
          const [cancelled] = await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/mcp/oauth/cancel/records')),
            option.getByRole('button', { name: 'Cancel', exact: true }).click(),
          ]);
          expect(cancelled.request().postDataJSON()).toEqual({
            flowId: replacement.flowId,
            attemptId: replacement.id,
          });
        }
        await page.keyboard.press('Escape');
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Use the latest MCP selection');
        const [submitted] = await Promise.all([
          page.waitForRequest(
            (r) => r.method() === 'POST' && r.url().includes('/api/agents/chat/'),
          ),
          input.press('Enter'),
        ]);
        expect(submitted.postDataJSON().ephemeralAgent?.mcp ?? []).toEqual(
          selected ? ['records'] : [],
        );
        if (outcome === 'replaced' || outcome === 'withdrawn' || outcome === 'failed') {
          await expect(success).toHaveCount(0);
        }
      } finally {
        finish.resolve();
        releaseOld.resolve();
        releaseFresh.resolve();
      }
    });
  }
}

for (const generation of [1, undefined]) {
  for (const firstCompletion of ['recovery', 'dialog', 'before reinitialize returns'] as const) {
    test(`${generation == null ? 'Unversioned' : 'Versioned'} local OAuth completes once when ${firstCompletion === 'before reinitialize returns' ? 'recovery finishes before reinitialize returns' : `${firstCompletion} polling finishes first`}`, async ({
      page,
    }) => {
      const attempt = { flowId: 'overlap-flow', id: 'overlap-attempt', generation };
      const oauthStatusURL = '/api/mcp/oauth/status/overlap-flow?view=runtime';
      const initializing = Promise.withResolvers<void>();
      const returnInitialization = Promise.withResolvers<void>();
      const recoveryPoll = Promise.withResolvers<Request>();
      const dialogPoll = Promise.withResolvers<Request>();
      const finishRecoveryPoll = Promise.withResolvers<void>();
      const finishDialogPoll = Promise.withResolvers<void>();
      let connectionState: 'disconnected' | 'connecting' | 'connected' = 'disconnected';
      let pollCount = 0;

      await enableRuntimeMCP(page);
      await page.route('**/api/mcp/servers?view=runtime', (route) =>
        route.fulfill({ json: { records: { ...records, requiresOAuth: true } } }),
      );
      await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
        route.fulfill({
          headers: { 'x-test-connection-state': connectionState },
          json: {
            success: true,
            connectionStatus: {
              records: {
                requiresOAuth: true,
                connectionState,
                ...(connectionState === 'connecting' && { oauthAttempt: attempt }),
              },
            },
          },
        }),
      );
      await page.route('**/api/mcp/records/reinitialize?view=runtime', async (route) => {
        initializing.resolve();
        await returnInitialization.promise;
        return route.fulfill({
          json: {
            success: true,
            oauthRequired: true,
            oauthUrl: 'https://authorization.example.test/authorize',
            oauthAttempt: attempt,
          },
        });
      });
      await page.route(`**${oauthStatusURL}`, async (route) => {
        if (++pollCount === 1) {
          recoveryPoll.resolve(route.request());
          await finishRecoveryPoll.promise;
        } else {
          dialogPoll.resolve(route.request());
          await finishDialogPoll.promise;
        }
        return route.fulfill({
          json: {
            status: 'COMPLETED',
            completed: true,
            attemptId: attempt.id,
            attemptGeneration: generation,
          },
        });
      });
      await page.route('**/api/agents/chat/**', (route) =>
        route.fulfill({ status: 403, json: { message: 'Synthetic browser test response' } }),
      );

      const dialog = page.getByRole('dialog');
      const success = page.getByText("MCP server 'records' authenticated successfully", {
        exact: true,
      });
      try {
        await newGovernedChat(page);
        await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
        await page
          .getByRole('menuitem', { name: /Eligible records/ })
          .getByRole('button')
          .click();
        await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
        await initializing.promise;
        connectionState = 'connecting';
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        const recoveryRequest = await recoveryPoll.promise;

        if (firstCompletion === 'before reinitialize returns') {
          const refreshedStatus = page.waitForResponse(
            (r) =>
              r.url().endsWith('/api/mcp/connection/status?view=runtime') &&
              r.headers()['x-test-connection-state'] === 'connected',
            { timeout: 4000 },
          );
          connectionState = 'connected';
          finishRecoveryPoll.resolve();
          expect((await (await refreshedStatus).json()).connectionStatus.records).toEqual({
            requiresOAuth: true,
            connectionState: 'connected',
          });
          await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toHaveCount(0);
          await expect(success).toHaveCount(0);
          returnInitialization.resolve();
        } else {
          returnInitialization.resolve();
          await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toBeVisible();
          const dialogRequest = await dialogPoll.promise;
          connectionState = 'connected';
          const recoveryFirst = firstCompletion === 'recovery';
          if (recoveryFirst) finishRecoveryPoll.resolve();
          else finishDialogPoll.resolve();
          await expect(success).toHaveCount(1);
          const laterRequest = recoveryFirst ? dialogRequest : recoveryRequest;
          const laterResponse = page.waitForResponse((r) => r.request() === laterRequest);
          finishRecoveryPoll.resolve();
          finishDialogPoll.resolve();
          await laterResponse;
        }

        await expect(success).toHaveCount(1);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await page.getByRole('button', { name: 'Eligible records', exact: true }).click();
        await expect(
          page.getByRole('menuitemcheckbox', { name: /Eligible records/ }),
        ).toHaveAttribute('aria-checked', 'true');
        await page.keyboard.press('Escape');
        const input = page.getByRole('textbox', { name: 'Message input' });
        await input.fill('Use the authenticated connection');
        const [submitted] = await Promise.all([
          page.waitForRequest(
            (request) => request.method() === 'POST' && request.url().includes('/api/agents/chat/'),
          ),
          input.press('Enter'),
        ]);
        expect(submitted.postDataJSON().ephemeralAgent?.mcp).toEqual(['records']);
      } finally {
        returnInitialization.resolve();
        finishRecoveryPoll.resolve();
        finishDialogPoll.resolve();
      }
    });
  }
}

for (const [trigger, generation] of [
  ['focus', 1],
  ['reconnect', undefined],
] as const) {
  test(`terminal OAuth recovery on ${trigger} refreshes withdrawn eligibility before reinitialize returns`, async ({
    page,
  }) => {
    const attempt = { flowId: 'early-terminal-flow', id: 'early-terminal-attempt', generation };
    const reportId = '2'.repeat(24);
    const servers = {
      records: { ...records, requiresOAuth: true },
      reports: { title: 'Eligible reports', dbId: reportId },
    };
    const startingInitialization = Promise.withResolvers<void>();
    const returnInitialization = Promise.withResolvers<void>();
    const earlierStarted = Promise.withResolvers<void>();
    const releaseEarlier = Promise.withResolvers<void>();
    const earlierReleased = Promise.withResolvers<void>();
    const releaseFresh = Promise.withResolvers<void>();
    const polling = Promise.withResolvers<void>();
    const finishPoll = Promise.withResolvers<void>();
    let phase: 'eligible' | 'earlier' | 'withdrawn' = 'eligible';

    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (phase === 'withdrawn') {
        await releaseFresh.promise;
        return route.fulfill({ json: {} });
      }
      if (phase === 'earlier') {
        earlierStarted.resolve();
        await releaseEarlier.promise;
        await route.fulfill({ json: servers }).catch(() => {});
        earlierReleased.resolve();
        return;
      }
      return route.fulfill({ json: servers });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus:
            phase === 'withdrawn'
              ? {}
              : {
                  records: {
                    requiresOAuth: true,
                    connectionState: 'connected',
                    ...(phase === 'earlier' && { oauthAttempt: attempt }),
                  },
                  reports: { requiresOAuth: false, connectionState: 'connected' },
                },
        },
      }),
    );
    await page.route('**/api/mcp/tools?view=runtime', (route) =>
      route.fulfill({
        json: {
          servers: {
            records: { authenticated: true, tools: [stockTool] },
            reports: {
              authenticated: true,
              tools: [
                { ...stockTool, name: 'report', pluginKey: `mcp:${reportId}:${'b'.repeat(64)}` },
              ],
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/records/reinitialize?view=runtime', async (route) => {
      startingInitialization.resolve();
      await returnInitialization.promise;
      return route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: attempt,
        },
      });
    });
    await page.route(`**/api/mcp/oauth/status/${attempt.flowId}?view=runtime`, async (route) => {
      polling.resolve();
      await finishPoll.promise;
      return route.fulfill({
        json: {
          status: 'COMPLETED',
          completed: true,
          attemptId: attempt.id,
          attemptGeneration: generation,
        },
      });
    });

    const single = (label: string) => page.locator('button').getByText(label, { exact: true });
    const group = page.locator('button[aria-label="Used 2 tools"]');
    const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
    const menu = page.getByRole('menu', { name: 'MCP Servers' });
    const dialog = page.getByRole('dialog');
    const success = page.getByText("MCP server 'records' authenticated successfully", {
      exact: true,
    });
    try {
      await openMCPHistory(page);
      await expect(single('Ran lookup stock')).toBeVisible();
      await expect(group).toContainText('lookup stock');
      await selector.click();
      await expect(menu.getByRole('menuitemcheckbox', { name: /Eligible reports/ })).toBeVisible();
      await menu
        .getByRole('menuitemcheckbox', { name: /Eligible records/ })
        .getByRole('button')
        .click();
      await dialog.getByRole('button', { name: 'Reinitialize', exact: true }).click();
      await startingInitialization.promise;

      phase = 'earlier';
      await page.evaluate((event) => {
        if (event === 'focus') {
          window.dispatchEvent(new Event('blur'));
          window.dispatchEvent(new Event('focus'));
        } else {
          window.dispatchEvent(new Event('offline'));
          window.dispatchEvent(new Event('online'));
        }
      }, trigger);
      await earlierStarted.promise;
      await polling.promise;
      const freshListing = page.waitForRequest(
        (request) => request.url().endsWith('/api/mcp/servers?view=runtime'),
        { timeout: 4000 },
      );
      phase = 'withdrawn';
      finishPoll.resolve();
      const freshRequest = await freshListing;

      releaseEarlier.resolve();
      await earlierReleased.promise;
      await expect(single('Ran MCP tool')).toBeVisible();
      await expect(group).toContainText('MCP tool');
      await expect(selector).toHaveCount(0);
      await expect(success).toHaveCount(0);
      const freshResponse = page.waitForResponse((r) => r.request() === freshRequest);
      releaseFresh.resolve();
      expect(await (await freshResponse).json()).toEqual({});

      const confirmation = page.waitForResponse((r) =>
        r.url().endsWith('/api/mcp/records/reinitialize?view=runtime'),
      );
      returnInitialization.resolve();
      await confirmation;
      await expect(
        page.getByText('Failed to initialize MCP server', { exact: true }),
      ).toBeVisible();
      await expect(single('Ran MCP tool')).toBeVisible();
      await expect(group).toContainText('MCP tool');
      await expect(selector).toHaveCount(0);
      await expect(success).toHaveCount(0);
    } finally {
      returnInitialization.resolve();
      releaseEarlier.resolve();
      releaseFresh.resolve();
      finishPoll.resolve();
    }
  });
}

for (const expiry of [
  'before polling',
  'during a failed poll',
  'during a poll HTTP error',
] as const) {
  test(`reauthorization timeout ${expiry} supersedes an earlier positive listing`, async ({
    page,
  }) => {
    const startedEarlierRead = Promise.withResolvers<void>();
    const releaseEarlierRead = Promise.withResolvers<void>();
    const earlierReadReleased = Promise.withResolvers<void>();
    const startedPoll = Promise.withResolvers<void>();
    const releasePoll = Promise.withResolvers<void>();
    const server = { ...records, requiresOAuth: true };
    const attempt = { flowId: 'expiring-flow', id: 'expiring-attempt', generation: 1 };
    const replacement = { flowId: 'replacement-flow', id: 'replacement-attempt', generation: 2 };
    const attemptTimeout = expiry === 'before polling' ? 1000 : 8000;
    let phase: 'eligible' | 'earlier' | 'withdrawn' = 'eligible';
    let cancelled = false;
    let didPoll = false;

    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (phase === 'earlier') {
        startedEarlierRead.resolve();
        await releaseEarlierRead.promise;
        await route.fulfill({ json: { records: server } }).catch(() => {});
        earlierReadReleased.resolve();
        return;
      }
      await route.fulfill({ json: phase === 'withdrawn' ? {} : { records: server } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthTimeout: phase === 'withdrawn' ? 600000 : attemptTimeout,
          connectionStatus: {
            records: {
              requiresOAuth: true,
              connectionState: phase === 'withdrawn' ? 'disconnected' : 'connected',
              ...(phase === 'withdrawn' && !cancelled && { oauthAttempt: replacement }),
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/records/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: attempt,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/expiring-flow?view=runtime', async (route) => {
      didPoll = true;
      startedPoll.resolve();
      await releasePoll.promise;
      await route.fulfill(
        expiry === 'during a poll HTTP error'
          ? { status: 503, json: { message: 'Synthetic poll error' } }
          : {
              json: {
                status: 'FAILED',
                failed: true,
                attemptId: attempt.id,
                attemptGeneration: attempt.generation,
              },
            },
      );
    });
    await page.route('**/api/mcp/oauth/status/replacement-flow?view=runtime', (route) =>
      route.fulfill({
        json: {
          status: 'PENDING',
          attemptId: replacement.id,
          attemptGeneration: replacement.generation,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/cancel/records?view=runtime', (route) => {
      cancelled = true;
      return route.fulfill({ json: { success: true } });
    });

    try {
      await openMCPHistory(page);
      const group = page.locator('button[aria-label="Used 2 tools"]');
      const single = (label: string) => page.locator('button').getByText(label, { exact: true });
      await expect(single('Ran lookup stock')).toBeVisible();
      await expect(group).toContainText('lookup stock');
      const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
      await selector.click();
      const available = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
      await available.getByRole('button').click();
      const dialog = page.getByRole('dialog');
      await page.clock.install();
      await dialog.getByRole('button', { name: 'Reinitialize', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'Continue with OAuth' })).toBeVisible();
      await expect(single('Ran lookup stock')).toBeVisible();

      phase = 'earlier';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await startedEarlierRead.promise;
      const freshListing = page.waitForResponse(
        (response) => response.url().endsWith('/api/mcp/servers?view=runtime'),
        { timeout: 4000 },
      );
      if (expiry === 'before polling') {
        phase = 'withdrawn';
        await page.clock.fastForward(5000);
      } else {
        await page.clock.fastForward(5000);
        await startedPoll.promise;
        await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + 4000);
        phase = 'withdrawn';
        releasePoll.resolve();
      }

      await expect(
        page.getByText('OAuth login timed out for records', { exact: true }),
      ).toBeVisible();
      expect(await (await freshListing).json()).toEqual({});
      expect(didPoll).toBe(expiry !== 'before polling');
      releaseEarlierRead.resolve();
      await earlierReadReleased.promise;
      await expect(single('Ran MCP tool')).toBeVisible();
      await expect(group).toContainText('MCP tool');
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      const menu = page.getByRole('menu', { name: 'MCP Servers' });
      await expect(menu).toBeHidden();
      await selector.click();
      await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(0);
      const cancel = menu.getByRole('menuitem', { name: /Cancel authorization.*records/ });
      const [cancelRequest] = await Promise.all([
        page.waitForRequest((request) => request.url().includes('/api/mcp/oauth/cancel/records')),
        cancel.click(),
      ]);
      expect(cancelRequest.postDataJSON()).toEqual({
        flowId: replacement.flowId,
        attemptId: replacement.id,
      });
    } finally {
      releaseEarlierRead.resolve();
      releasePoll.resolve();
    }
  });
}

for (const [outcome, failure] of [
  ['HTTP rejection', { status: 403, json: { success: false } }],
  ['unsuccessful response', { json: { success: false } }],
  ['incomplete OAuth response', { json: { success: true, oauthRequired: true } }],
] as const) {
  test(`reauthorization ${outcome} supersedes an earlier listing and preserves a recovered attempt`, async ({
    page,
  }) => {
    const replacement = { flowId: 'reauth-flow', id: 'replacement-attempt', generation: 2 };
    const initializationStarted = Promise.withResolvers<void>();
    const releaseFailure = Promise.withResolvers<void>();
    const earlierReadStarted = Promise.withResolvers<void>();
    const releaseEarlierRead = Promise.withResolvers<void>();
    const earlierReadReleased = Promise.withResolvers<void>();
    const server = { ...records, requiresOAuth: true };
    let phase: 'initial' | 'earlierRead' | 'withdrawn' = 'initial';
    let cancelled = false;

    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (phase === 'earlierRead') {
        earlierReadStarted.resolve();
        await releaseEarlierRead.promise;
        await route.fulfill({ json: { records: server } }).catch(() => {});
        earlierReadReleased.resolve();
        return;
      }
      await route.fulfill({ json: phase === 'withdrawn' ? {} : { records: server } });
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: {
            records: {
              requiresOAuth: true,
              connectionState: phase === 'withdrawn' ? 'disconnected' : 'connected',
              ...(phase !== 'initial' && !cancelled && { oauthAttempt: replacement }),
            },
          },
        },
      }),
    );
    await page.route('**/api/mcp/records/reinitialize?view=runtime', async (route) => {
      initializationStarted.resolve();
      await releaseFailure.promise;
      await route.fulfill(failure);
    });
    await page.route('**/api/mcp/oauth/status/reauth-flow?view=runtime', (route) =>
      route.fulfill({
        json: {
          status: 'PENDING',
          attemptId: replacement.id,
          attemptGeneration: replacement.generation,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/cancel/records?view=runtime', (route) => {
      cancelled = true;
      return route.fulfill({ json: { success: true } });
    });

    try {
      await openMCPHistory(page);
      const group = page.locator('button[aria-label="Used 2 tools"]');
      const single = (label: string) => page.locator('button').getByText(label, { exact: true });
      await expect(single('Ran lookup stock')).toBeVisible();
      await expect(group).toContainText('lookup stock');
      const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
      await selector.click();
      const available = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
      await available.getByRole('button').click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Reinitialize', exact: true }).click();
      await initializationStarted.promise;

      phase = 'earlierRead';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await earlierReadStarted.promise;
      const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
      await expect(cancel).toBeVisible();
      await expect(single('Ran MCP tool')).toBeVisible();
      await expect(group).toContainText('MCP tool');

      phase = 'withdrawn';
      const freshListing = page.waitForResponse(
        (response) => response.url().endsWith('/api/mcp/servers?view=runtime'),
        { timeout: 3000 },
      );
      releaseFailure.resolve();
      expect(await (await freshListing).json()).toEqual({});
      releaseEarlierRead.resolve();
      await earlierReadReleased.promise;
      await expect(cancel).toBeVisible();
      await expect(single('Ran MCP tool')).toBeVisible();
      await expect(group).toContainText('MCP tool');
      await expect(available).toHaveCount(0);

      const [cancelRequest] = await Promise.all([
        page.waitForRequest((request) => request.url().includes('/api/mcp/oauth/cancel/records')),
        cancel.click(),
      ]);
      expect(cancelRequest.postDataJSON()).toEqual({
        flowId: replacement.flowId,
        attemptId: replacement.id,
      });
      await expect(selector).toHaveCount(0);
    } finally {
      releaseFailure.resolve();
      releaseEarlierRead.resolve();
    }
  });
}

for (const unavailableListing of ['servers', 'tools'] as const) {
  test(`recovers and replaces the cancellable OAuth attempt while ${unavailableListing} is unavailable`, async ({
    page,
  }) => {
    const first = { flowId: 'outage-flow', id: 'outage-first', generation: 1 };
    const second = { ...first, id: 'outage-second', generation: 2 };
    const releaseListing = Promise.withResolvers<void>();
    let attempt = first;
    let cancelled = false;
    const lists = {
      servers: { records, personal: { title: 'Personal records', requiresOAuth: true } },
      tools: { servers: { records: { authenticated: true, tools: [stockTool] } } },
    };
    for (const listing of ['servers', 'tools'] as const) {
      await page.route(`**/api/mcp/${listing}?view=runtime`, async (route) => {
        if (listing === unavailableListing) return route.fulfill({ status: 503, json: {} });
        if (attempt === second) await releaseListing.promise;
        await route.fulfill({ json: lists[listing] }).catch(() => {});
      });
    }
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: cancelled
            ? {}
            : {
                records: { connectionState: 'connected', requiresOAuth: false },
                personal: {
                  connectionState: 'connecting',
                  requiresOAuth: true,
                  oauthAttempt: attempt,
                },
              },
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/outage-flow?view=runtime', (route) =>
      route.fulfill({ status: 503, json: {} }),
    );
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', (route) => {
      cancelled = true;
      return route.fulfill({ json: { success: true } });
    });
    try {
      await openMCPHistory(page);
      const selector = page.getByRole('button', { name: 'MCP Servers', exact: true });
      const menu = page.getByRole('menu', { name: 'MCP Servers' });
      const cancel = menu.getByRole('menuitem', { name: /Cancel authorization.*personal/ });
      await selector.click();
      await expect(cancel).toBeVisible();
      await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.locator('button').getByText('Ran MCP tool', { exact: true })).toBeVisible();
      await expect(page.locator('button[aria-label="Used 2 tools"]')).toContainText('MCP tool');

      attempt = second;
      const status = page.waitForResponse((r) =>
        r.url().endsWith('/api/mcp/connection/status?view=runtime'),
      );
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      expect((await (await status).json()).connectionStatus.personal.oauthAttempt).toEqual(second);
      await selector.click();
      await expect(menu.getByRole('menuitemcheckbox')).toHaveCount(0);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/mcp/oauth/cancel/')),
        cancel.click(),
      ]);
      expect(response.request().postDataJSON()).toEqual({
        flowId: second.flowId,
        attemptId: second.id,
      });
      releaseListing.resolve();
      await expect(selector).toHaveCount(0);
    } finally {
      releaseListing.resolve();
    }
  });
}

for (const cancelStatus of [200, 409]) {
  test(`a dialog cancellation with status ${cancelStatus} retires the attempt during refresh`, async ({
    page,
  }) => {
    const attempt = { flowId: 'cancel-refresh-flow', id: 'cancel-refresh-attempt', generation: 1 };
    const cancelStarted = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    const listingStarted = Promise.withResolvers<void>();
    const releaseListing = Promise.withResolvers<void>();
    let holdListing = false;
    await page.route('**/api/mcp/servers?view=runtime', async (route) => {
      if (holdListing) {
        listingStarted.resolve();
        await releaseListing.promise;
      }
      await route
        .fulfill({ json: { personal: { title: 'Personal records', requiresOAuth: true } } })
        .catch(() => {});
    });
    await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          connectionStatus: { personal: { connectionState: 'disconnected', requiresOAuth: true } },
        },
      }),
    );
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: attempt,
        },
      }),
    );
    await page.route('**/api/mcp/oauth/status/cancel-refresh-flow?view=runtime', (route) =>
      route.fulfill({ status: 503, json: {} }),
    );
    await page.route('**/api/mcp/oauth/cancel/personal?view=runtime', async (route) => {
      cancelStarted.resolve();
      await releaseCancel.promise;
      await route.fulfill({ status: cancelStatus, json: { success: cancelStatus === 200 } });
    });

    const dialog = page.getByRole('dialog');
    const authenticate = dialog.getByRole('button', { name: 'Authenticate', exact: true });
    const continueOAuth = dialog.getByRole('button', { name: 'Continue with OAuth' });
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
    try {
      await openMCPHistory(page);
      await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
      await page
        .getByRole('menuitem', { name: /Personal records/ })
        .getByRole('button')
        .click();
      await authenticate.click();
      await expect(continueOAuth).toBeVisible();
      await cancel.click();
      await cancelStarted.promise;
      holdListing = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await listingStarted.promise;
      await expect(continueOAuth).toHaveCount(0);
      const response = page.waitForResponse((r) => r.url().includes('/api/mcp/oauth/cancel/'));
      releaseCancel.resolve();
      expect((await response).request().postDataJSON()).toEqual({
        flowId: attempt.flowId,
        attemptId: attempt.id,
      });
      holdListing = false;
      releaseListing.resolve();
      await expect(authenticate).toBeVisible();
      await expect(cancel).toHaveCount(0);
      await expect(continueOAuth).toHaveCount(0);
    } finally {
      releaseCancel.resolve();
      releaseListing.resolve();
    }
  });
}

test('withdrawn OAuth settings stay closed while the draft is focused during another refresh', async ({
  page,
}) => {
  let withdrawn = false;
  let holdListing = false;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/mcp/servers?view=runtime', async (route) => {
    if (holdListing) {
      started.resolve();
      await release.promise;
    }
    await route.fulfill({
      json: withdrawn ? {} : { personal: { title: 'Personal records', requiresOAuth: true } },
    });
  });
  await page.route('**/api/mcp/connection/status?view=runtime', (route) =>
    route.fulfill({
      json: {
        success: true,
        connectionStatus: withdrawn
          ? {}
          : { personal: { connectionState: 'disconnected', requiresOAuth: true } },
      },
    }),
  );

  try {
    await openMCPHistory(page);
    await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
    await page
      .getByRole('menuitem', { name: /Personal records/ })
      .getByRole('button')
      .click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('button', { name: 'Authenticate', exact: true })).toBeVisible();
    withdrawn = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(dialog).toHaveCount(0);

    const draft = page.getByRole('textbox', { name: 'Message input' });
    await draft.fill('Keep this draft');
    await expect(draft).toBeFocused();
    holdListing = true;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await started.promise;
    await page.keyboard.type(' intact');
    await expect(dialog).toHaveCount(0);
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue('Keep this draft intact');
  } finally {
    release.resolve();
  }
});
