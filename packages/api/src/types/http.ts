import type {
  TConversation,
  GovernanceMask,
  TEndpointOption,
  GovernanceDlpReview,
} from 'librechat-data-provider';
import type { IUser, AppConfig } from '@librechat/data-schemas';
import type { Request } from 'express';
import type { GovernanceAgentRun, GovernanceAgentRequest } from '~/governance/agents';
import type { GovernedMCPConnections, GovernedTool } from '~/governance/tools';
import type { DlpFileContext } from '~/governance/review';
import type { CheckedMCPHistory, MCPHistoryResult } from '~/governance/results';

/**
 * LibreChat-specific request body type that extends Express Request body
 * (have to use type alias because you can't extend indexed access types like Request['body'])
 */
export type RequestBody = {
  messageId?: string;
  fileTokenLimit?: number;
  conversationId?: string;
  parentMessageId?: string;
  endpoint?: string;
  agent_id?: string;
  endpointType?: string;
  model?: string;
  key?: string;
  endpointOption?: Partial<TEndpointOption>;
  /** Browser IANA timezone used to resolve local-time prompt variables (e.g. `{{current_datetime}}`). */
  timezone?: string;
  text?: string;
  /** Governance DLP review the user approved for this message. */
  dlpReviewId?: string;
  /** The second conversation of a two-model comparison. */
  addedConvo?: Partial<TConversation>;
};

export type ServerRequest = Request<unknown, unknown, RequestBody> & {
  user?: IUser;
  config?: AppConfig;
  /** Server-captured conversation creation time used to anchor dynamic prompt variables. */
  conversationCreatedAt?: string;
  /** Conversation loaded while resolving the prompt timestamp anchor, reused by save logic. */
  resolvedConversation?: Partial<TConversation> | null;
  /** Passport strategy that populated req.user for this request. */
  authStrategy?: string;
  /** Set for plain-text sends, whose completion goes through the governed DLP approval flow. */
  governanceDlpEligible?: boolean;
  governanceAgentRun?: GovernanceAgentRun;
  governanceAgentRequest?: GovernanceAgentRequest;
  governanceDlpReviewedInstructions?: Set<string>;
  /** Server-resolved LibreChat group IDs used by the governed completion. */
  governanceGroupIds?: string[];
  projectMCPProposals?: (response: Response) => Promise<Response>;
  governanceMCPTools?: Map<string, GovernedTool>;
  governanceMCPRunId?: string;
  governanceMCPResponseId?: string;
  governanceGeneration?: { streamId: string; generationId: string };
  isGovernanceGenerationCurrent?: () => Promise<boolean>;
  governanceMCPHistory?: MCPHistoryResult[];
  governanceMCPHistoryUnavailable?: boolean;
  governanceMCPComparedHistory?: Map<string, CheckedMCPHistory>;
  refreshGovernanceMCPTools?: (signal?: AbortSignal) => Promise<GovernedMCPConnections>;
  /** The user message this turn's gateway calls are correlated with. */
  governanceMessageId?: string;
  /** The attached-document blocks this turn added to messages, for naming files in DLP findings. */
  governanceDlpFileContexts?: DlpFileContext[];
  /** A DLP review of this request that the user has to decide on before the model is called. */
  governanceDlpReview?: GovernanceDlpReview;
  /** Set when the approved review's last send failed and put it back, so it can be sent again. */
  governanceDlpApprovalKept?: boolean;
  /** Where the approved review masks the submitted message, stored with the sent message. */
  governanceDlpMasked?: { masks: GovernanceMask[]; maskedFileIds: string[] };
  /** Resolves once both compared models' first gateway calls came back. */
  governanceComparisonSettled?: { remaining: number; settled: Promise<void>; settle: () => void };
  /**
   * `false` until the gateway starts this turn's governed completion, `true` from then on, and
   * unset for a turn that is not governed. An unsent turn stores nothing.
   */
  governanceDlpSent?: boolean;
  /** `false` for a comparison turn until the gateway starts a compared model's completion. */
  governanceComparisonAnswered?: boolean;
  /** Run once when `governanceDlpSent` turns `true`. */
  governanceDlpSentCallbacks?: Array<() => void>;
};
