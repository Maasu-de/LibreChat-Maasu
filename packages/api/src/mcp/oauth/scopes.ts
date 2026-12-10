/** A nonempty protected-resource scope list takes precedence over authorization-server metadata. */
export function advertisedAuthorizationScopes(
  resource?: string[],
  server?: string[],
): string[] | undefined {
  return resource?.length ? resource : server;
}

export function selectAuthorizationScopes(
  configured?: string,
  advertised?: string[],
): string[] | undefined {
  const scope = configured?.trim();
  return scope ? scope.split(/\s+/) : advertised;
}
