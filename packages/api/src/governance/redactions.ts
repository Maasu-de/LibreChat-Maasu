import { createHmac } from 'node:crypto';
import mongoose from 'mongoose';
import type {
  MCPGovernanceConnectionDefinition,
  MCPGovernanceToolDefinition,
} from 'librechat-data-provider';
import type { ClientSession } from 'mongoose';

type Projection =
  | MCPGovernanceToolDefinition[keyof MCPGovernanceToolDefinition]
  | MCPGovernanceConnectionDefinition['serverInstructions'];

export interface MCPRedactedField {
  projection: Exclude<Projection, undefined>;
  referenceDigest?: string;
  redactedConstraint?: true;
}

interface RedactionRecord {
  _id: string;
  verifier?: string;
  tag?: string;
  field?: MCPRedactedField;
}

const keyRecordId = 'comparison-key';

function redactions() {
  if (!mongoose.connection.db) throw new Error('MCP redaction history is unavailable');
  return mongoose.connection.db.collection<RedactionRecord>('governance_mcp_redactions');
}

export function configuredMCPComparisonKey(): string | undefined {
  const key = process.env.GOVERNANCE_MCP_COMPARISON_KEY;
  return key && /^[a-f0-9]{64}$/i.test(key) ? key : undefined;
}

async function verifyComparisonKey(session?: ClientSession): Promise<void> {
  const key = configuredMCPComparisonKey();
  if (!key || key.toLowerCase() === process.env.CREDS_KEY?.toLowerCase()) {
    throw new Error('Governed MCP requires an independent GOVERNANCE_MCP_COMPARISON_KEY');
  }
  const verifier = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('mcp-redaction-history-key-v1')
    .digest('hex');
  const collection = redactions();
  let record = await collection.findOne({ _id: keyRecordId }, { session });
  if (!record && session) {
    record = await collection.findOneAndUpdate(
      { _id: keyRecordId },
      { $setOnInsert: { verifier } },
      { upsert: true, returnDocument: 'after', session },
    );
  }
  if (record?.verifier !== verifier) {
    throw new Error('MCP redaction history requires its original comparison key');
  }
}

function redactionId(tenantId: string | null, tag: string) {
  return JSON.stringify([tenantId, tag]);
}

/** The tag binds a provider field to its resource. The lookup also scopes it to the tenant. */
export async function readMCPRedactions(
  tenantId: string | null,
  tags: readonly string[],
  session?: ClientSession,
): Promise<Map<string, MCPRedactedField>> {
  await verifyComparisonKey(session);
  if (!tags.length) return new Map();
  const records = await redactions()
    .find({ _id: { $in: tags.map((tag) => redactionId(tenantId, tag)) } }, { session })
    .toArray();
  return new Map(records.flatMap(({ tag, field }) => (tag && field ? [[tag, field]] : [])));
}

export async function retainMCPRedactions(
  tenantId: string | null,
  fields: ReadonlyMap<string, MCPRedactedField>,
  session: ClientSession,
): Promise<void> {
  if (!fields.size) return;
  await verifyComparisonKey(session);
  await redactions().bulkWrite(
    [...fields].map(([tag, field]) => ({
      updateOne: {
        filter: { _id: redactionId(tenantId, tag) },
        update: { $set: { tag, field } },
        upsert: true,
      },
    })),
    { session },
  );
}
