import type { JSONSchema7 } from 'json-schema';
import type { MCPOptions, MCPServerUserInput } from '../mcp';

/**
 * Base MCP Server interface
 * Core structure shared between API and database layers
 */
export interface IMCPServerDB {
  _id?: string; // MongoDB ObjectId (used for ACL/permissions)
  serverName: string;
  config: MCPOptions;
  author?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * User-managed MCP Server (standalone, not attached to agent)
 * API type for frontend/backend communication
 * Similar to Agent type - includes populated author fields
 */
export type MCPServerDB = IMCPServerDB;

/**
 * Parameters for creating a new user-managed MCP server
 * Note: Only UI-editable fields are allowed (excludes server-managed fields)
 */
export type MCPServerCreateParams = {
  config: MCPServerUserInput; // UI fields only (title, description, url, oauth, iconPath)
};

export interface MCPLocalDisconnectParams {
  /** Governed MCP only. Confirm local-only OAuth cleanup for this exact connection ID. */
  disconnectOAuthLocallyFor?: string;
}

/**
 * Parameters for updating an existing user-managed MCP server
 * Note: Only UI-editable fields are allowed (excludes server-managed fields)
 */
export type MCPServerUpdateParams = MCPLocalDisconnectParams & {
  config?: MCPServerUserInput; // UI fields only (title, description, url, oauth, iconPath)
  /** Governed MCP only. Explicitly remove an OAuth revocation endpoint override. */
  clearOAuthRevocationEndpoint?: true;
};

/**
 * Response for MCP server list endpoint
 */
export type MCPServerDBObjectResponse = {
  dbId?: string;
  serverName: string;
  /** True if access is only via agent (not directly shared with user) */
  consumeOnly?: boolean;
} & MCPOptions;

export type MCPServersListResponse = Record<string, MCPServerDBObjectResponse>;

export interface MCPGovernanceConnectionDefinition {
  endpoint: string;
  transport: 'streamable-http' | 'sse';
  authentication: {
    mode: 'none' | 'oauth' | 'api-key';
    scheme?: 'basic' | 'bearer' | 'custom';
    header?: string;
  };
  authorizationScope?: string[];
  authorizationServer?: string;
  oauth?: Omit<
    NonNullable<MCPOptions['oauth']>,
    'client_id' | 'client_secret' | 'scope' | 'audience' | 'forward_audience_on_refresh'
  > & {
    clientIdFingerprint?: string;
    tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post';
  };
  serverInstructions?: string | true;
}

export interface MCPGovernanceToolDefinition {
  name: string;
  description?: string;
  inputSchema: JSONSchema7;
  outputSchema?: JSONSchema7;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  execution?: { taskSupport?: 'optional' | 'required' | 'forbidden' };
}

export interface MCPGovernanceDefinition<T> {
  id: string;
  definition: T;
  fingerprint: string;
  available: boolean;
  changedFields: (keyof T)[];
}

export type MCPGovernanceToolSchemaField = 'inputSchema' | 'outputSchema';
export type MCPGovernanceToolSchemaReason =
  | 'redacted-reference'
  | 'redacted-constraint'
  | 'unsupported-dialect'
  | 'legacy-inventory';

export interface MCPGovernanceTool extends MCPGovernanceDefinition<MCPGovernanceToolDefinition> {
  /** Redacted URL parameters may select a different schema at the same public URL. */
  hasUnverifiedSchemaReferences?: true;
  unverifiedSchemaFields?: MCPGovernanceToolSchemaField[];
  unverifiedSchemaReasons?: Partial<
    Record<MCPGovernanceToolSchemaField, MCPGovernanceToolSchemaReason[]>
  >;
}

export interface MCPGovernanceDefinitions {
  connection: MCPGovernanceDefinition<MCPGovernanceConnectionDefinition>;
  tools: MCPGovernanceTool[];
}

export interface MCPInspectionResponse {
  adminObservationId?: string;
  success: boolean;
  oauthRequired?: boolean;
  incomplete?: boolean;
  superseded?: boolean;
  governance?: MCPGovernanceDefinitions;
  toolInventoryScope?: 'oauth-grant';
  tools: { name: string; description?: string; inputSchema: JSONSchema7 }[];
}
