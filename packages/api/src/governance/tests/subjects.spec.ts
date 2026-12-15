import { canonicalTenantId, pseudonymizeUserId } from '../subjects';

const canonical = 'abcdefab-1234-4567-89ab-abcdefabcdef';
const spellings = [
  canonical,
  canonical.toUpperCase(),
  'ABCDEFAB1234456789ABABCDEFABCDEF',
  '{ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF}',
  '{abcdefab1234456789ababcdefabcdef}',
  'urn:uuid:ABCDEFAB-1234-4567-89AB-ABCDEFABCDEF',
];

it.each(spellings)('canonicalizes tenant UUID %s to the Gateway reference', (tenant) => {
  expect(canonicalTenantId(tenant)).toBe(canonical);
  expect(pseudonymizeUserId('audit-test-secret', tenant, 'member')).toBe(
    'sha256:5a50950938c9fb4dcb20daf972388944bb49cffd082ce37a6977d5ed4e88dd58',
  );
});

it('supports nil and non-RFC-variant UUIDs accepted by the Gateway', () => {
  expect(canonicalTenantId('00000000000000000000000000000000')).toBe(
    '00000000-0000-0000-0000-000000000000',
  );
  expect(
    pseudonymizeUserId('audit-test-secret', '00000000000000000000000000000001', 'member'),
  ).toBe('sha256:72959ee6469da7bba8061983cef89d0aa6c049f5de5b2cefb143290cfa78fd80');
});

it.each([
  undefined,
  '',
  'tenant-a',
  ' abcdefab-1234-4567-89ab-abcdefabcdef',
  'abcdefab-1234-4567-89ab-abcdefabcdef\n',
  '{abcdefab-1234-4567-89ab-abcdefabcdef}\n',
  '{abcdefab-1234-4567-89ab-abcdefabcdef',
  'abcdefab1234456789ababcdefabcdef0',
  'abcdefab-1234-4567-89ab-abcdefabcdeg',
  'urn:other:abcdefab-1234-4567-89ab-abcdefabcdef',
])('rejects unsupported tenant UUID %s without hashing it', (tenant) => {
  expect(canonicalTenantId(tenant)).toBeUndefined();
  if (tenant !== undefined) {
    expect(() => pseudonymizeUserId('audit-test-secret', tenant, 'member')).toThrow(
      'Invalid governance tenant UUID',
    );
  }
});

it('preserves case-sensitive member identifiers', () => {
  expect(pseudonymizeUserId('audit-test-secret', canonical, 'ABCDEF1234567890ABCDEF12')).not.toBe(
    pseudonymizeUserId('audit-test-secret', canonical, 'abcdef1234567890abcdef12'),
  );
});
