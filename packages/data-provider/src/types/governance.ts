export type GovernanceDecision = 'ALLOW' | 'WARN' | 'MASK' | 'BLOCK';
export const MCP_APPROVAL_HEADER = 'X-LibreChat-MCP-Approval';

export type MCPApprovalStage = 'MCP_ARGUMENTS' | 'MCP_RESULT';
export type MCPApprovalReason = 'TOOL_CONFIRMATION' | 'DATA_PROTECTION_WARN';
export type MCPApprovalDecision = 'APPROVE' | 'REJECT' | 'CANCEL';
export interface MCPApprovalConfirmation {
  required: true;
  reasons: MCPApprovalReason[];
}

export interface MCPApprovalResolutionRequest {
  approval_id: string;
  token: string;
  decision: MCPApprovalDecision;
}

export interface MCPUnsupportedApproval {
  status: 'UNSUPPORTED';
  stage: MCPApprovalStage;
  confirmation: MCPApprovalConfirmation;
}

export type MCPApprovalResolution =
  | { approval_id: string; status: 'INVALID' }
  | {
      approval_id: string;
      stage: MCPApprovalStage;
      status: 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'EXPIRED';
    };

export interface MCPPendingApproval {
  status: 'PENDING';
  approval_id: string;
  token: string;
  expires_at: number;
  stage: MCPApprovalStage;
  confirmation: MCPApprovalConfirmation;
}

export interface MCPApprovalView extends MCPPendingApproval {
  connection: { id: string; name: string };
  tool: { id: string; name: string };
  model?: { model_id: string; tier: string };
  /** One category per Warn finding. Locations and matched values are omitted. */
  warningCategories?: string[];
  payload: string;
}

export type MCPCallStatus =
  | MCPApprovalResolution['status']
  | MCPUnsupportedApproval['status']
  | 'PENDING'
  | 'DISPATCHED'
  | 'SUCCEEDED'
  | 'NOT_EXECUTED'
  | 'DENIED'
  | 'UNAVAILABLE'
  | 'FAILED'
  | 'OUTCOME_UNKNOWN';

export type MCPResultApprovalStatus = 'PENDING' | MCPApprovalResolution['status'];

export interface MCPResultSource {
  connectionId: string;
  toolId: string;
  connectionFingerprint: string;
  toolFingerprint: string;
  format: 'text' | 'json' | 'unsupported';
}

export interface MCPCallProjection {
  operationId: string;
  status: MCPCallStatus;
  arguments: string;
  stage?: MCPApprovalStage;
  resultApprovalStatus?: MCPResultApprovalStatus;
  resultSource?: MCPResultSource;
}

export function isTerminalMCPCall(status: MCPCallStatus): boolean {
  return status !== 'PENDING' && status !== 'APPROVED' && status !== 'DISPATCHED';
}

export function mergeMCPCallProjection(
  previous: MCPCallProjection | undefined,
  incoming: MCPCallProjection | undefined,
): MCPCallProjection | undefined {
  if (!previous || (incoming && incoming.operationId !== previous.operationId)) return incoming;
  if (!incoming) return previous;
  const execution =
    isTerminalMCPCall(previous.status) ||
    (previous.status === 'DISPATCHED' && !isTerminalMCPCall(incoming.status)) ||
    (previous.status === 'APPROVED' && incoming.status === 'PENDING')
      ? previous
      : incoming;
  const resultApprovalStatus =
    previous.resultApprovalStatus && previous.resultApprovalStatus !== 'PENDING'
      ? previous.resultApprovalStatus
      : (incoming.resultApprovalStatus ?? previous.resultApprovalStatus);
  return execution.resultApprovalStatus === resultApprovalStatus
    ? execution
    : { ...execution, resultApprovalStatus };
}

export interface MCPApprovalLookup {
  approval: MCPApprovalView | null;
  operation?: MCPCallProjection;
}

export interface GovernanceFinding {
  location: string;
  start: number;
  end: number;
  category: string;
  /** How a tenant-defined category is shown to the user; built-in categories have none. */
  label?: string;
  action: GovernanceDecision;
  replacement?: string;
}

export interface GovernanceMaskedContent {
  location: string;
  text: string;
}

/** A code-point range of the submitted text that the gateway replaces. */
export interface GovernanceMaskedRange {
  start: number;
  end: number;
  /** Index in the review's `findings` of the finding whose replacement takes the range. */
  finding: number;
}

/**
 * Findings in an attached file, counted by category and action. Only the matched values are
 * sent, never the rest of the file's text.
 */
export interface GovernanceFileFinding {
  filename: string;
  /** Set for a file attached to the submitted message, which the user can still withdraw. */
  fileId?: string;
  /** The file's MIME type. */
  type?: string;
  category: string;
  label?: string;
  action: GovernanceDecision;
  count: number;
  /**
   * The matched values, in the order they first appear in the file. A value that differs from an
   * earlier one only in case or spacing is left out.
   */
  terms?: string[];
  /** What the gateway puts in place of the matched values when it masks them. */
  replacement?: string;
}

/** A replacement in a sent message's text, which took the place of a value the gateway masked. */
export interface GovernanceMask {
  /** Code-point range of the replacement in the message's text. */
  start: number;
  end: number;
  category: string;
  label?: string;
}

export interface GovernanceInstructionReview {
  text: string;
  context?: true;
  /** Findings use `GOVERNANCE_DLP_TEXT_LOCATION` within this instruction's text. */
  findings: GovernanceFinding[];
  maskedRanges?: GovernanceMaskedRange[];
}

/** Compared models that findings of these categories may not be sent to. */
export interface GovernanceModelRestriction {
  models: string[];
  categories: string[];
}

export interface GovernanceDlpResult {
  decision: GovernanceDecision;
  policyVersion?: number;
  findings: GovernanceFinding[];
  /** The ranges the gateway replaces, in text order, for every decision. */
  maskedRanges?: GovernanceMaskedRange[];
  maskedPreview?: GovernanceMaskedContent[];
  fileFindings?: GovernanceFileFinding[];
  instructions?: GovernanceInstructionReview[];
  /** The single model authorized by confirmation of a comparison review. */
  reviewedModel?: string;
  /** Set on a blocked comparison when the findings do not allow some of the compared models. */
  modelRestriction?: GovernanceModelRestriction;
  /** Set when the content does not allow the selected model, which blocks the prompt. */
  modelNotAllowed?: { model: string; allowedTiers: GovernanceTier[] };
}

/** Location that the findings and masked preview of a DLP review give for the submitted text. */
export const GOVERNANCE_DLP_TEXT_LOCATION = '/messages/0/content';

/**
 * A DLP review the Governance Backend returned instead of a completion. Findings and the masked
 * preview refer to the submitted text at `GOVERNANCE_DLP_TEXT_LOCATION`; findings in attached
 * files are listed per file in `fileFindings`, and agent instructions are reviewed separately
 * in `instructions`. Sending the submitted text again with `dlpReviewId` sends the approved
 * request to the model.
 */
export interface GovernanceDlpReview extends GovernanceDlpResult {
  reviewId: string;
  expiresAt?: number;
}

export interface GovernanceTier {
  code: string;
  name: string;
  description: string;
}

export interface GovernanceModel {
  id: string;
  governance_tier?: GovernanceTier | null;
  supported_parameters?: string[] | null;
}

export type GovernanceModelsConfig = Record<string, GovernanceModel[]>;

export const GOVERNANCE_ENDPOINT: string = 'AI Governance Gateway';

export const GOVERNANCE_AGENT_MODEL_PARAMETERS = [
  'maxContextTokens',
  'max_tokens',
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
] as const;

/** Gateway capabilities describe the routed model; its logical ID can be any alias. */
export function getGovernanceAgentModelParameters(model?: GovernanceModel) {
  const supported = new Set(model?.supported_parameters ?? ['max_tokens']);
  return GOVERNANCE_AGENT_MODEL_PARAMETERS.filter(
    (key) => key === 'maxContextTokens' || supported.has(key),
  );
}
