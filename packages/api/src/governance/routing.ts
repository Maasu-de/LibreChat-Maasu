const routingQueryParameters = ['tenant', 'api-version', 'toolset'];

export function isNonSecretRoutingParameter(name: string): boolean {
  if (!/^[a-z][a-z0-9_.-]*$/i.test(name)) return false;
  const normalized = name.toLowerCase().replace(/[_.-]/g, '');
  return (
    !/auth|token|secret|passw|credential|signature|session|cookie|apikey|bearer/.test(normalized) &&
    !/^(key|code|sig|pw|pwd)$/.test(normalized)
  );
}

function allowedRoutingQueryParameters(): Set<string> {
  const allowed = new Set(routingQueryParameters);
  for (const entry of (process.env.GOVERNANCE_MCP_ALLOWED_QUERY_PARAMETERS ?? '').split(',')) {
    const name = entry.trim();
    if (isNonSecretRoutingParameter(name)) allowed.add(name);
  }
  return allowed;
}

export function isGovernanceMCPUrl(
  value: string,
  acceptsQueryParameter?: (name: string) => boolean,
): boolean {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.href.includes('#')
    )
      return false;
    return (
      !url.search ||
      (acceptsQueryParameter != null &&
        Array.from(url.searchParams.keys()).every(acceptsQueryParameter))
    );
  } catch {
    return false;
  }
}

export function isGovernanceMCPRoutingUrl(value: string): boolean {
  const allowed = allowedRoutingQueryParameters();
  return isGovernanceMCPUrl(value, (name) => allowed.has(name));
}
