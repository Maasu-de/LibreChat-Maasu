const governedSaveCodes = [
  'MCP_API_KEY_REENTRY_REQUIRED',
  'MCP_OAUTH_SECRET_REENTRY_REQUIRED',
  'MCP_OAUTH_REVOCATION_REQUIRED',
  'MCP_INSPECTION_FAILED',
  'MCP_DOMAIN_NOT_ALLOWED',
  'MCP_CUSTOM_ICON_NOT_ALLOWED',
  'MCP_INVALID_ADMIN_CONNECTION',
] as const;

type GovernedSaveCode = (typeof governedSaveCodes)[number];

export class GovernedMCPSaveError extends Error {
  constructor(public readonly code?: GovernedSaveCode) {
    super('MCP connection save failed');
    this.name = 'GovernedMCPSaveError';
  }
}

export function getMCPSaveResponseCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('response' in error)) return;
  const { response } = error;
  if (!response || typeof response !== 'object' || !('data' in response)) return;
  const { data } = response;
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
    return data.error;
  }
}

/** Drop the original error before React Query can log its request body or response. */
export async function saveMCPServer<T>(save: () => Promise<T>, administration = false): Promise<T> {
  if (!administration) return save();
  try {
    return await save();
  } catch (error: unknown) {
    const code = getMCPSaveResponseCode(error);
    throw new GovernedMCPSaveError(governedSaveCodes.find((allowed) => allowed === code));
  }
}
