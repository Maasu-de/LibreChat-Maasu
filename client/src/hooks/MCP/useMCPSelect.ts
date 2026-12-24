import { useCallback, useEffect, useMemo, useRef } from 'react';
import isEqual from 'lodash/isEqual';
import { useRecoilState } from 'recoil';
import { useAtom, useStore } from 'jotai';
import { Constants, LocalStorageKeys } from 'librechat-data-provider';
import {
  ephemeralAgentByConvoId,
  mcpSelectionRemovalsAtomFamily,
  useGetEphemeralAgent,
  mcpValuesAtomFamily,
  mcpPinnedAtom,
} from '~/store';
import type { MCPServerDefinition } from './useMCPServerManager';
import { useGetStartupConfig } from '~/data-provider';
import { setTimestamp } from '~/utils/timestamps';
import { getModelSpec } from '~/utils/endpoints';

/** Sentinel in `interface.defaultPinnedTools` that pins the MCP dropdown to the prompt bar. */
const MCP_PIN_KEYWORD = 'mcp';

export function useMCPSelect({
  conversationId,
  storageContextKey,
  servers,
  allServers = servers,
  specName,
  ownsChatSelection = true,
  governedRuntime = false,
  enabled = true,
  discardUnavailable = false,
  filterChatSelection,
}: {
  conversationId?: string | null;
  storageContextKey?: string;
  servers: MCPServerDefinition[];
  allServers?: MCPServerDefinition[];
  specName?: string | null;
  ownsChatSelection?: boolean;
  governedRuntime?: boolean;
  enabled?: boolean;
  discardUnavailable?: boolean;
  filterChatSelection?: (selection: string[], current: string[]) => string[];
}) {
  const key = conversationId ?? Constants.NEW_CONVO;
  const configuredServers = useMemo(() => {
    return new Set(servers?.map((s) => s.serverName));
  }, [servers]);

  /**
   * For new conversations, key the MCP atom by environment (spec or defaults)
   * so switching between spec ↔ non-spec gives each its own atom.
   * For existing conversations, key by conversation ID for per-conversation isolation.
   */
  const isNewConvo = key === Constants.NEW_CONVO;
  const mcpAtomKey = isNewConvo && storageContextKey ? storageContextKey : key;

  const { data: startupConfig } = useGetStartupConfig();
  // An empty ordinary catalog provides no evidence that a connection was removed.
  const canPrune =
    discardUnavailable || (ownsChatSelection && !governedRuntime && allServers.length > 0);
  const retainedServers = useMemo(() => {
    const assignedServers = governedRuntime
      ? undefined
      : getModelSpec({ specName, startupConfig })?.mcpServers;
    return assignedServers?.length
      ? new Set([...configuredServers, ...assignedServers])
      : configuredServers;
  }, [configuredServers, governedRuntime, specName, startupConfig]);
  const [isPinned, setIsPinned] = useAtom(mcpPinnedAtom);
  const selectionAtom = mcpValuesAtomFamily(mcpAtomKey);
  const removalsAtom = mcpSelectionRemovalsAtomFamily(mcpAtomKey);
  const store = useStore();
  const [mcpValues, setMCPValuesRaw] = useAtom(selectionAtom);
  const [ephemeralAgent, setEphemeralAgent] = useRecoilState(ephemeralAgentByConvoId(key));
  const getEphemeralAgent = useGetEphemeralAgent();
  const hasAppliedDefaultPin = useRef(false);

  /**
   * Seed the MCP dropdown's pinned state from the admin-configured `defaultPinnedTools`:
   * pin when the array includes the `'mcp'` keyword or any configured server name.
   * Only applies on first load when the user has no stored preference; when the option
   * is absent entirely, the legacy default (pinned) is kept.
   */
  useEffect(() => {
    if (!enabled || hasAppliedDefaultPin.current || !startupConfig) {
      return;
    }
    const defaultPinnedTools = startupConfig.interface?.defaultPinnedTools;
    if (!Array.isArray(defaultPinnedTools)) {
      hasAppliedDefaultPin.current = true;
      return;
    }
    if (localStorage.getItem(LocalStorageKeys.PIN_MCP_) != null) {
      hasAppliedDefaultPin.current = true;
      return;
    }
    const pinnedByKeyword = defaultPinnedTools.includes(MCP_PIN_KEYWORD);
    /** Wait for servers before deciding so a configured server name isn't missed. */
    if (!pinnedByKeyword && servers.length === 0) {
      return;
    }
    hasAppliedDefaultPin.current = true;
    const shouldPin =
      pinnedByKeyword || servers.some((server) => defaultPinnedTools.includes(server.serverName));
    if (shouldPin !== isPinned) {
      setIsPinned(shouldPin);
    }
  }, [enabled, startupConfig, servers, isPinned, setIsPinned]);

  useEffect(() => {
    if (!enabled || (!ownsChatSelection && !governedRuntime)) {
      return;
    }
    const current = getEphemeralAgent(key)?.mcp;
    if (!canPrune && current?.length !== 0) {
      return;
    }
    const stored = store.get(selectionAtom);
    const retained = (current ?? stored).filter((name) => retainedServers.has(name));
    if (current && retained.length !== current.length) {
      setEphemeralAgent((previous) => {
        if (!previous?.mcp) return previous;
        const mcp = previous.mcp.filter((name) => retainedServers.has(name));
        return mcp.length === previous.mcp.length ? previous : { ...previous, mcp };
      });
    }
    if (!isEqual(retained, stored)) {
      setMCPValuesRaw(retained);
    }
  }, [
    enabled,
    ownsChatSelection,
    governedRuntime,
    canPrune,
    ephemeralAgent?.mcp,
    getEphemeralAgent,
    key,
    selectionAtom,
    store,
    setMCPValuesRaw,
    setEphemeralAgent,
    retainedServers,
    mcpValues,
  ]);

  // Write timestamp when MCP values change
  useEffect(() => {
    const mcpStorageKey = `${LocalStorageKeys.LAST_MCP_}${mcpAtomKey}`;
    if (enabled && mcpValues.length > 0) {
      setTimestamp(mcpStorageKey);
    }
  }, [enabled, mcpValues, mcpAtomKey]);

  /** Stable memoized setter with dual-write to environment key */
  const setMCPValues = useCallback(
    (selection: string[] | ((current: string[]) => string[])) => {
      if (!enabled) {
        return;
      }
      const current = getEphemeralAgent(key)?.mcp ?? store.get(selectionAtom);
      const next = typeof selection === 'function' ? selection(current) : selection;
      if (!Array.isArray(next)) return;
      const value = filterChatSelection?.(next, current) ?? next;
      if (typeof selection === 'function' && isEqual(value, current)) return;
      const removed = current.filter((name) => !value.includes(name));
      if (removed.length > 0) {
        store.set(removalsAtom, (previous) => {
          const next = new Map(previous);
          for (const name of removed) next.set(name, (previous.get(name) ?? 0) + 1);
          return next;
        });
      }
      setMCPValuesRaw(value);
      setEphemeralAgent((prev) => {
        if (!isEqual(prev?.mcp, value)) {
          return { ...(prev ?? {}), mcp: value };
        }
        return prev;
      });
      // Dual-write to environment key for new conversation defaults
      if (storageContextKey) {
        const envKey = `${LocalStorageKeys.LAST_MCP_}${storageContextKey}`;
        localStorage.setItem(envKey, JSON.stringify(value));
        setTimestamp(envKey);
      }
    },
    [
      enabled,
      getEphemeralAgent,
      key,
      selectionAtom,
      removalsAtom,
      filterChatSelection,
      store,
      setMCPValuesRaw,
      setEphemeralAgent,
      storageContextKey,
    ],
  );

  const prepareMCPAutoSelection = useCallback(
    (serverName: string) => {
      const removal = store.get(removalsAtom).get(serverName);
      return () => {
        if (store.get(removalsAtom).get(serverName) !== removal) return;
        setMCPValues((current) =>
          current.includes(serverName) ? current : [...current, serverName],
        );
      };
    },
    [removalsAtom, setMCPValues, store],
  );

  return {
    isPinned,
    mcpValues,
    hasUnavailableSelection:
      enabled && (ephemeralAgent?.mcp?.some((name) => !configuredServers.has(name)) ?? false),
    setIsPinned,
    setMCPValues,
    prepareMCPAutoSelection,
  };
}
