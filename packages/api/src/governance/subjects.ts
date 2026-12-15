import { createHmac } from 'node:crypto';

/** Normalize supported UUID spellings without imposing a UUID version or variant. */
export function canonicalTenantId(value: string | undefined): string | undefined {
  if (!value) return;
  const uuid = value.replace(/^urn:uuid:/, '').replace(/^\{([^{}]+)\}$/, '$1');
  if (
    !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(uuid)
  )
    return;
  const hex = uuid.replace(/-/g, '').toLowerCase();
  if (hex.length !== 32) return;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Match the Gateway's canonical tenant UUID in usage and request audit references. */
export function pseudonymizeUserId(secret: string, tenantId: string, userId: string): string {
  const tenant = canonicalTenantId(tenantId);
  if (!tenant) throw new Error('Invalid governance tenant UUID');
  const digest = createHmac('sha256', secret).update(`${tenant}:${userId}`).digest('hex');
  return `sha256:${digest}`;
}
