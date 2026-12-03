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

/**
 * Mongoose document interface for MCP Server
 * Extends API interface with Mongoose-specific database fields
 */
export interface MCPServerDocument
  extends Omit<MCPServerDB, 'author' | '_id'>,
    Document<Types.ObjectId> {
  author: Types.ObjectId; // ObjectId reference in DB (vs string in API)
  managedByGovernance?: boolean;
  governanceDefinitions?: MCPGovernanceDefinitions;
  governanceDefinitionComparisonTags?: MCPDefinitionComparisonTags;
  governanceInspectionSeq?: number;
  governanceAppliedInspectionSeq?: number;
  tenantId?: string;
}
