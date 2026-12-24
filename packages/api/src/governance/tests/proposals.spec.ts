import type { MCPCallRecord } from '../operation';
import { createMCPProposals } from '../proposals';

it.each([
  ['{"nested":[1e400]}', '{}', 'UNAVAILABLE'],
  ['{"nested":[-1e400]}', '{}', 'UNAVAILABLE'],
  ['{"nested":[9007199254740992]}', '{}', 'UNAVAILABLE'],
  [
    '{"nested":[null,0,-0.5,9007199254740991]}',
    '{"nested":[null,0,-0.5,9007199254740991]}',
    'PENDING',
  ],
])('preserves only inspectable non-streaming arguments (%s)', async (args, forwarded, status) => {
  const records: MCPCallRecord[] = [];
  const normalize = createMCPProposals(
    async (record) => {
      records.push(record);
    },
    () => true,
  );
  const response = await normalize(
    Response.json({
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: 'call_lookup',
                type: 'function',
                function: { name: 'lookup', arguments: args },
              },
            ],
          },
        },
      ],
    }),
  );

  expect(records).toEqual([expect.objectContaining({ status })]);
  expect(await response.json()).toMatchObject({
    choices: [
      {
        message: {
          tool_calls: [{ id: records[0].operationId, function: { arguments: forwarded } }],
        },
      },
    ],
  });
});
