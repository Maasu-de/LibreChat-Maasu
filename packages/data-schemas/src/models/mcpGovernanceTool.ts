import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import type { MCPGovernanceToolRecord } from '~/types';

// Only governance metadata code accesses this model, after scoping the parent MCPServer.
const schema = new Schema<MCPGovernanceToolRecord>(
  {
    _id: { type: String, required: true },
    connectionId: { type: Schema.Types.ObjectId, required: true },
    position: { type: Number, required: true },
    tool: { type: Schema.Types.Mixed, required: true },
    fingerprintParts: { type: Schema.Types.Mixed, select: false },
    comparisonTags: { type: Schema.Types.Mixed, select: false },
    oauthDiscoveryGrants: { type: Schema.Types.Mixed, select: false },
    observedAtSeq: { type: Number, select: false },
  },
  { minimize: false },
);
schema.index({ connectionId: 1, position: 1 });

export function createMCPGovernanceToolModel(
  mongoose: typeof import('mongoose'),
): Model<MCPGovernanceToolRecord> {
  return (
    mongoose.models.MCPGovernanceTool ??
    mongoose.model<MCPGovernanceToolRecord>('MCPGovernanceTool', schema)
  );
}
