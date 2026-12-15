import { expect, test } from '@playwright/test';
import type { Request } from '@playwright/test';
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
  const server = page.getByRole('menuitemcheckbox', { name: /Personal records/ });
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
    const server = page.getByRole('menuitemcheckbox', { name: /Personal records/ });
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
      .getByRole('menuitemcheckbox', { name: /Personal records/ })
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
      return route.fulfill({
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
      });
    });
    await page.route('**/api/mcp/personal/reinitialize?view=runtime', (route) =>
      route.fulfill({
        json: {
          success: true,
          oauthRequired: true,
          oauthUrl: 'https://authorization.example.test/authorize',
          oauthAttempt: polling ? original : replacement,
        },
      }),
    );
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
        .getByRole('menuitemcheckbox', { name: /Personal records/ })
        .getByRole('button');
      await expect(configure).toBeVisible();
      deferStatus = !polling;
      await configure.click();
      const dialog = page.getByRole('dialog');
      if (!polling) await statusStarted.promise;
      await dialog.getByRole('button', { name: 'Authenticate', exact: true }).click();
      const continueButton = dialog.getByRole('button', { name: 'Continue with OAuth' });
      await expect(continueButton).toBeVisible();
      if (!polling) {
        const staleResponse = page.waitForResponse((response) =>
          response.url().includes('/api/mcp/connection/status?view=runtime'),
        );
        deferStatus = false;
        releaseStatus.resolve();
        const status = await (await staleResponse).json();
        expect(status.connectionStatus.personal.oauthAttempt).toEqual(original);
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
        .getByRole('menuitemcheckbox', { name: /Personal records/ })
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
        const staleResponse = page.waitForResponse(
          (response) => response.request() === heldListRequest,
        );
        releaseList.resolve();
        expect((await (await staleResponse).json()).connectionStatus.personal.oauthAttempt.id).toBe(
          second.id,
        );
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
      .getByRole('menuitemcheckbox', { name: /Personal records/ })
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
    .getByRole('menuitemcheckbox', { name: /Personal records/ })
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
      route.fulfill({ json: { records: { title: 'Eligible records' } } }),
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
    const records = page.getByRole('menuitemcheckbox', { name: /Eligible records/ });
    if (initiallySelected) {
      await trigger.click();
      await records.click();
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
      await records.click();
      await expect(records).toHaveAttribute('aria-checked', initiallySelected ? 'false' : 'true');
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
