import { Document, Types } from 'mongoose';
import type {
  MCPGovernanceDefinitions,
  MCPGovernanceToolDefinition,
  MCPServerDB,
} from 'librechat-data-provider';

export interface MCPDefinitionComparisonTags {
  serverInstructions?: string;
  tools?: Record<string, Partial<Record<keyof MCPGovernanceToolDefinition, string>>>;
}

export type MCPDefinitionFingerprintParts = Record<string, string>;

/**
 * Mongoose document interface for MCP Server
 * Extends API interface with Mongoose-specific database fields
 */
export interface MCPServerDocument
  extends Omit<MCPServerDB, 'author' | '_id'>,
    Document<Types.ObjectId> {
  author: Types.ObjectId; // ObjectId reference in DB (vs string in API)
  managedByGovernance?: boolean;
  governanceConnectionDefinition?: MCPGovernanceDefinitions['connection'];
  governanceConnectionFingerprintParts?: MCPDefinitionFingerprintParts;
  governanceInstructionComparisonTag?: string;
  governanceInspectionSeq?: number;
  governanceAppliedInspectionSeq?: number;
  governanceAdminReviewSeqs?: Record<string, number>;
  governanceAdminObservationId?: string;
  governanceOAuthInspectionSeqs?: Record<string, number>;
  tenantId?: string;
}

/** Tool definitions are scoped by their owning MCPServer ID. */
export interface MCPGovernanceToolRecord {
  _id: string;
  connectionId: Types.ObjectId;
  position: number;
  tool: MCPGovernanceDefinitions['tools'][number];
  fingerprintParts?: MCPDefinitionFingerprintParts;
  comparisonTags?: NonNullable<MCPDefinitionComparisonTags['tools']>[string];
  observedAtSeq?: number;
}
