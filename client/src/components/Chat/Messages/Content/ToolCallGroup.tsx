import { useState, useRef, useMemo, useEffect, useCallback, useContext } from 'react';
import { useRecoilValue } from 'recoil';
import { ChevronDown, Users } from 'lucide-react';
import {
  Tools,
  Constants,
  ContentTypes,
  ToolCallTypes,
  isTerminalMCPCall,
  mergeMCPCallProjection,
} from 'librechat-data-provider';
import type {
  TAttachment,
  TMessageContentParts,
  Agents,
  FunctionToolCall,
  MCPCallProjection,
} from 'librechat-data-provider';
import type { PartWithIndex } from './ParallelContent';
import { useLocalize, useExpandCollapse, scheduleMessageContentLayoutReconcile } from '~/hooks';
import { useMCPOperations } from '~/data-provider/MCP/approvals';
import { AuthContext } from '~/hooks/AuthContext';
import { cn, getToolDisplayLabel } from '~/utils';
import { StackedToolIcons } from './ToolOutput';
import useGovernedMCPToolLabels, { isGovernedMCPToolId } from './useGovernedMCPToolLabels';
import { useMCPIconMap } from '~/hooks/MCP';
import { AttachmentGroup } from './Parts';
import store from '~/store';
import { isBashProgrammaticToolCall } from './routing';

interface ToolMeta {
  name: string;
  iconName: string;
  hasOutput: boolean;
  operation?: MCPCallProjection;
}

function getToolMeta(part: TMessageContentParts): ToolMeta | null {
  if (part.type !== ContentTypes.TOOL_CALL) {
    return null;
  }
  const toolCall = part[ContentTypes.TOOL_CALL];
  if (!toolCall) {
    return null;
  }

  const isStandard =
    'args' in toolCall && (!toolCall.type || toolCall.type === ToolCallTypes.TOOL_CALL);
  if (isStandard) {
    const tc = toolCall as Agents.ToolCall & { progress?: number };
    /** Subagents can finish with `progress === 1` and no final output
     *  text (the parent saw "" / undefined back). Fall back to progress
     *  so the group header flips from "Running N agents" to "Ran N
     *  agents" on completion even when the child returned no text. */
    const completed = !!tc.output || tc.progress === 1;
    const name = tc.name ?? '';
    const iconName = isBashProgrammaticToolCall(name, tc.args) ? Tools.bash_tool : name;
    return {
      name,
      iconName,
      hasOutput: completed,
      operation: tc.governedMCP,
    };
  }

  if (toolCall.type === ToolCallTypes.CODE_INTERPRETER) {
    const ci = (toolCall as { code_interpreter?: { outputs?: unknown[] } }).code_interpreter;
    return {
      name: 'code_interpreter',
      iconName: 'code_interpreter',
      hasOutput: (ci?.outputs?.length ?? 0) > 0,
    };
  }

  if (toolCall.type === ToolCallTypes.RETRIEVAL || toolCall.type === ToolCallTypes.FILE_SEARCH) {
    return {
      name: 'file_search',
      iconName: 'file_search',
      hasOutput: !!(toolCall as { output?: string }).output,
    };
  }

  if (toolCall.type === ToolCallTypes.FUNCTION && ToolCallTypes.FUNCTION in toolCall) {
    const fn = (toolCall as FunctionToolCall).function;
    return {
      name: fn.name,
      iconName: fn.name,
      hasOutput: !!fn.output,
    };
  }

  return null;
}

interface ToolCallGroupProps {
  parts: PartWithIndex[];
  isSubmitting: boolean;
  isLast: boolean;
  renderPart: (
    part: TMessageContentParts,
    idx: number,
    isLastPart: boolean,
    onToolExpand?: () => void,
  ) => React.ReactNode;
  lastContentIdx: number;
  groupAttachments?: TAttachment[];
  conversationId?: string | null;
  messageId?: string;
  initialExpansionState?: ToolCallGroupExpansionState;
  onExpansionChange?: (state: ToolCallGroupExpansionState) => void;
}

export type ToolCallGroupExpansionState = {
  isExpanded: boolean;
  userOverride: boolean;
};

export default function ToolCallGroup({
  parts,
  isSubmitting,
  isLast,
  renderPart,
  lastContentIdx,
  groupAttachments,
  conversationId,
  messageId,
  initialExpansionState,
  onExpansionChange,
}: ToolCallGroupProps) {
  const localize = useLocalize();
  const mcpIconMap = useMCPIconMap();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const cancelLayoutReconcileRef = useRef<(() => void) | null>(null);
  const count = parts.length;

  const user = useContext(AuthContext)?.user;
  const rawMetadata = useMemo(() => parts.map((p) => getToolMeta(p.part)), [parts]);
  const approvalCallIds = useMemo(
    () =>
      isSubmitting && conversationId && messageId
        ? rawMetadata.flatMap((meta) =>
            meta?.operation &&
            (meta.operation.status === 'SUCCEEDED' || !isTerminalMCPCall(meta.operation.status))
              ? [meta.operation.operationId]
              : [],
          )
        : [],
    [isSubmitting, conversationId, messageId, rawMetadata],
  );
  const outcomes = useMCPOperations(
    user?.id,
    conversationId ?? '',
    messageId ?? '',
    approvalCallIds,
  );
  const toolMetadata = rawMetadata.map((meta) => {
    if (!meta?.operation) return meta;
    const operation =
      mergeMCPCallProjection(meta.operation, outcomes.get(meta.operation.operationId)) ??
      meta.operation;
    return {
      ...meta,
      operation,
      hasOutput:
        isTerminalMCPCall(operation.status) && operation.resultApprovalStatus !== 'PENDING',
    };
  });
  const allCompleted = toolMetadata.every((m) => m?.hasOutput === true);
  const toolNames = useMemo(() => toolMetadata.map((m) => m?.name ?? ''), [toolMetadata]);
  const getGovernedMCPLabel = useGovernedMCPToolLabels(toolNames.some(isGovernedMCPToolId));
  const iconToolNames = useMemo(() => toolMetadata.map((m) => m?.iconName ?? ''), [toolMetadata]);

  /** Subagent tool calls get their own label verb ("Running/Ran N agents")
   *  since "Used N tools" reads oddly when the "tools" are actually child
   *  agents. `subagentCount === count` ⇒ the group is 100% subagents. */
  const subagentCount = useMemo(
    () => toolNames.filter((n) => n === Constants.SUBAGENT).length,
    [toolNames],
  );
  const allSubagents = subagentCount > 0 && subagentCount === count;
  /** Past-tense label once the parent stream is no longer live OR every
   *  child has a terminal signal (output / progress === 1). Without the
   *  `!isSubmitting` branch, a cancelled or errored subagent that never
   *  reached `progress === 1` would leave the header stuck on "Running
   *  N agents" forever — each individual card already renders its own
   *  terminal state ("Cancelled agent", "Agent errored"), so the group
   *  summary needs to match that tense. */
  const subagentsDone = allSubagents && (allCompleted || !isSubmitting);

  const toolNameSummary = useMemo(() => {
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const rawName of toolNames) {
      if (!rawName) continue;
      const label = getGovernedMCPLabel(rawName) ?? getToolDisplayLabel(rawName, localize);
      if (!seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
    if (labels.length <= 3) {
      return labels.join(', ');
    }
    return `${labels.slice(0, 3).join(', ')}, +${labels.length - 3}`;
  }, [getGovernedMCPLabel, toolNames, localize]);

  const autoExpand = useRecoilValue(store.autoExpandTools);
  const autoCollapse = !autoExpand && count >= 2 && allCompleted;
  const initialState = initialExpansionState?.userOverride === true ? initialExpansionState : null;
  const [isExpanded, setIsExpanded] = useState(
    initialState?.isExpanded ?? (autoExpand || !autoCollapse),
  );
  const [userOverride, setUserOverride] = useState(initialState != null);
  const [shouldRenderBody, setShouldRenderBody] = useState(isExpanded);
  const previousIsExpandedRef = useRef(isExpanded);
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(isExpanded);
  const notifyLayoutChange = useCallback(() => {
    cancelLayoutReconcileRef.current?.();
    cancelLayoutReconcileRef.current = scheduleMessageContentLayoutReconcile(rootRef.current);
  }, []);

  useEffect(
    () => () => {
      cancelLayoutReconcileRef.current?.();
    },
    [],
  );

  useEffect(() => {
    const wasExpanded = previousIsExpandedRef.current;
    previousIsExpandedRef.current = isExpanded;
    if (wasExpanded && !isExpanded) {
      notifyLayoutChange();
    }
  }, [isExpanded, notifyLayoutChange]);

  useEffect(() => {
    if (autoCollapse && !userOverride) {
      setIsExpanded(false);
    }
  }, [autoCollapse, userOverride]);

  const handleToggle = useCallback(() => {
    const nextExpanded = !isExpanded;
    setUserOverride(true);
    if (nextExpanded) {
      setShouldRenderBody(true);
    }
    setIsExpanded(nextExpanded);
    onExpansionChange?.({ isExpanded: nextExpanded, userOverride: true });
  }, [isExpanded, onExpansionChange]);

  const handleToolExpand = useCallback(() => {
    setUserOverride(true);
    setShouldRenderBody(true);
    setIsExpanded(true);
    onExpansionChange?.({ isExpanded: true, userOverride: true });
  }, [onExpansionChange]);

  const handleTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) {
        return;
      }
      if (isExpanded) {
        return;
      }
      setShouldRenderBody(false);
      notifyLayoutChange();
    },
    [isExpanded, notifyLayoutChange],
  );

  const getSubagentLabel = () =>
    subagentsDone
      ? localize('com_ui_ran_n_agents', { 0: String(count) })
      : localize('com_ui_running_n_agents', { 0: String(count) });
  const incompleteCount = toolMetadata.filter(
    (meta) =>
      meta?.operation &&
      isTerminalMCPCall(meta.operation.status) &&
      meta.operation.status !== 'SUCCEEDED',
  ).length;
  let groupLabel = localize('com_ui_used_n_tools', { 0: String(count) });
  if (allSubagents) {
    groupLabel = getSubagentLabel();
  } else if (!isSubmitting && toolMetadata.some((meta) => meta?.operation && !meta.hasOutput)) {
    groupLabel = localize('com_ui_mcp_tool_group_unknown');
  } else if (toolMetadata.some((meta) => meta?.operation?.resultApprovalStatus === 'PENDING')) {
    groupLabel = localize('com_ui_mcp_tool_group_pending', { 0: String(count) });
  } else if (incompleteCount > 0) {
    groupLabel = localize('com_ui_mcp_tool_group_incomplete', {
      0: String(count),
      1: String(incompleteCount),
    });
  } else if (!allCompleted && toolMetadata.some((meta) => meta?.operation)) {
    groupLabel = localize('com_ui_mcp_tool_group_pending', { 0: String(count) });
  }

  const hasActiveToolCall = isSubmitting && toolMetadata.some((m) => m && !m.hasOutput);

  useEffect(() => {
    if (hasActiveToolCall && !userOverride) {
      setShouldRenderBody(true);
      setIsExpanded(true);
    }
  }, [hasActiveToolCall, userOverride]);

  return (
    <div className="mb-2 mt-1" ref={rootRef}>
      <button
        type="button"
        className="inline-flex w-full items-center gap-2 py-1 text-text-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-heavy"
        onClick={handleToggle}
        aria-expanded={isExpanded}
        aria-label={groupLabel}
      >
        {allSubagents ? (
          /** Subagent groups don't have per-tool icons — StackedToolIcons
           *  falls back to a generic wrench that reads as "tools" rather
           *  than "agents". A single Users glyph matches the individual
           *  subagent card header and keeps the visual language consistent. */
          <div
            className={cn(
              'flex h-5 w-5 shrink-0 items-center justify-center text-text-secondary',
              !allCompleted && isSubmitting && 'animate-pulse text-primary',
            )}
            aria-hidden="true"
          >
            <Users size={14} />
          </div>
        ) : (
          <StackedToolIcons
            toolNames={iconToolNames}
            mcpIconMap={mcpIconMap}
            maxIcons={4}
            isAnimating={!allCompleted && isSubmitting}
          />
        )}
        <span className="tool-status-text font-medium">{groupLabel}</span>
        {/** Hide the tool-name summary for pure-subagent groups — every
         *   entry deduplicates to the same "subagent" token, which adds
         *   noise without info. Mixed groups keep the summary. */}
        {toolNameSummary && !allSubagents && (
          <span className="text-xs font-normal text-text-secondary">— {toolNameSummary}</span>
        )}
        <ChevronDown
          className={cn(
            'size-4 shrink-0 text-text-secondary transition-transform duration-200 ease-out',
            isExpanded && 'rotate-180',
          )}
          aria-hidden="true"
        />
      </button>
      <div style={expandStyle} onTransitionEnd={handleTransitionEnd} aria-hidden={!isExpanded}>
        {shouldRenderBody && (
          <div className="overflow-hidden" ref={expandRef}>
            <div className="py-0.5 pl-4">
              {parts.map(({ part, idx }) =>
                renderPart(part, idx, isLast && idx === lastContentIdx, handleToolExpand),
              )}
            </div>
          </div>
        )}
      </div>
      {groupAttachments && groupAttachments.length > 0 && (
        <AttachmentGroup attachments={groupAttachments} />
      )}
    </div>
  );
}
