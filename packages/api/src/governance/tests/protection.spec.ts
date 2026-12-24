import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { validMCPArguments } from '../protection';

const draft07 = 'http://json-schema.org/draft-07/schema#';
const current = 'https://json-schema.org/draft/2020-12/schema';

it('preserves root reference targets when ignoring Draft-07 sibling assertions', () => {
  const schema: Tool['inputSchema'] = {
    $schema: draft07,
    type: 'object',
    $ref: '#/definitions/record',
    required: ['ignored'],
    definitions: { record: { required: ['accepted'] } },
  };
  expect(validMCPArguments(schema, { accepted: true })).toBe(true);
  expect(validMCPArguments(schema, { ignored: true })).toBe(false);
});

it('ignores nested Draft-07 sibling assertions even when the reference is in an array', () => {
  const schema: Tool['inputSchema'] = {
    $schema: draft07,
    type: 'object',
    definitions: { placeholder: { const: '[EMAIL]' } },
    properties: {
      values: {
        items: [{ allOf: [{ $ref: '#/definitions/placeholder', minLength: 10 }] }],
      },
    },
  };
  expect(validMCPArguments(schema, { values: ['[EMAIL]'] })).toBe(true);
  expect(validMCPArguments(schema, { values: ['private@example.com'] })).toBe(false);
});

it.each([
  { label: 'a sibling type check', rule: { $ref: '#/definitions/placeholder', type: 'integer' } },
  { label: 'a sibling ID', rule: { $ref: '#/definitions/placeholder', $id: 'other.json' } },
  {
    label: 'a type sibling in a nonstandard pointer target',
    rule: { $ref: '#/extension' },
    extension: { $ref: '#/definitions/placeholder', type: 'integer' },
  },
  { label: 'an unresolved reference', rule: { $ref: '#/definitions/missing' } },
  {
    label: 'an anchor from a newer dialect',
    rule: { $ref: '#anchor' },
    extension: { $anchor: 'anchor', const: 0 },
  },
  {
    label: 'a mixed dialect resource',
    rule: { $id: 'other.json', $schema: current, const: '[EMAIL]' },
  },
])('fails closed for $label inside a negated Draft-07 subschema', ({ rule, extension }) => {
  const schema: Tool['inputSchema'] = {
    $schema: draft07,
    type: 'object',
    definitions: { placeholder: { const: '[EMAIL]' } },
    ...(extension && { extension }),
    properties: { email: { not: rule } },
  };
  expect(validMCPArguments(schema, { email: '[EMAIL]' })).toBe(false);
});

it('fails closed when a Draft-07 reference to the root uses an empty URI', () => {
  const schema: Tool['inputSchema'] = {
    $schema: draft07,
    type: 'object',
    properties: { nested: { not: { $ref: '', minProperties: 2 } } },
  };
  expect(validMCPArguments(schema, { nested: {} })).toBe(false);
});

it('fails closed for an unrecognized declared dialect', () => {
  const schema: Tool['inputSchema'] = {
    $schema: 'https://example.net/draft-07/schema',
    type: 'object',
  };
  expect(validMCPArguments(schema, {})).toBe(false);
});
