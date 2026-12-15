import { createHash, randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import { matchesOAuthCsrfCookie, setOAuthCsrfCookie } from '~/oauth/csrf';

const cookiePath = '/api/mcp';

export function getGovernanceMCPOAuthCookieName(flowId: string): string {
  return 'governed_mcp_' + createHash('sha256').update(flowId).digest('hex').slice(0, 24);
}

function sessionBinding(req: Request, flowId: string): string | undefined {
  const { session, sessionID } = req as Request & { session?: unknown; sessionID?: string };
  if (!sessionID || !session) return;
  return JSON.stringify(['governed-mcp', flowId, sessionID]);
}

export function bindGovernanceMCPOAuthBrowser(req: Request, res: Response, flowId: string): void {
  const binding = sessionBinding(req, flowId);
  if (!binding) throw new Error('MCP authorization requires an active LibreChat session');
  setOAuthCsrfCookie(res, binding, cookiePath, getGovernanceMCPOAuthCookieName(flowId));
}

export function validateGovernanceMCPOAuthBrowser(req: Request, flowId: string): boolean {
  const binding = sessionBinding(req, flowId);
  // Retries share this session-bound cookie. The durable OAuth attempt enforces single use.
  return (
    binding != null && matchesOAuthCsrfCookie(req, binding, getGovernanceMCPOAuthCookieName(flowId))
  );
}

/** Start a same-origin request so Strict session cookies are available after the provider redirect. */
export function showGovernanceMCPOAuthCallback(_req: Request, res: Response): void {
  const nonce = randomBytes(18).toString('base64url');
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  });
  res.type('html').send(`<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Completing MCP authorization</title>
<p role="status">Completing MCP authorization…</p>
<script nonce="${nonce}">
(async () => {
  const callback = location.pathname;
  const base = callback.slice(0, callback.lastIndexOf('/api/mcp/'));
  const parameters = new URLSearchParams(location.search);
  history.replaceState(null, '', callback);
  try {
    const refresh = await fetch(base + '/api/auth/refresh', { method: 'POST', cache: 'no-store' });
    if (!refresh.ok) throw new Error();
    const { token } = await refresh.json();
    if (typeof token !== 'string' || !token) throw new Error();
    const result = await fetch(callback, {
      method: 'POST',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.fromEntries(['code', 'state', 'error'].map((name) => {
        const values = parameters.getAll(name);
        return [name, values.length === 1 ? values[0] : null];
      }))),
    });
    const next = new URL(result.url);
    if (next.origin !== location.origin ||
        ![base + '/oauth/success', base + '/oauth/error'].includes(next.pathname)) throw new Error();
    location.replace(next.href);
  } catch {
    location.replace(base + '/oauth/error?error=callback_failed');
  }
})();
</script><noscript>JavaScript is required to complete MCP authorization.</noscript>
</html>`);
}
