import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import { openJsonlTranscript, type IncrementalJsonlParser, type ParsedJsonlSnapshot } from "../jsonl-tail.js";
import { createProcessMatcher } from "../kit/process-match.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { createAgyTuiDecisionSupport } from "./question-support.js";
import { createTuiPromptSupport } from "../tui-prompt.js";
import { createBlockedScreenClassifier } from "../tui-approval-dialog.js";
import { hasAgyQuestionDialogOnScreen } from "./question-parse.js";
import { agyQuotaCachePath, readAgyQuotaCache, refreshAgyQuotaManual } from "./quota.js";
import { agyCatalogCacheKey, agyLaunchArgs, normalizeAgyModelConfig, readAgyCatalog } from "./models.js";
import { AGY_PERMISSION_MODES } from "./modes.js";
import { createAgyModeDisplaySupport } from "./mode-display.js";
import type { HarnessAdapter, TranscriptLocator, TranscriptReader } from "../types.js";
import { foldAgyTranscriptLines } from "./activity.js";
import { classifyAgySlashInput, listAgyCommands } from "./commands.js";
import { describeAgyInterruptStillWorking } from "./interrupt-hint.js";
import { hasAgyPanelMarker } from "./panel-markers.js";
import {
  agySessionRoots,
  agyTranscriptCandidates,
  extractAgyConversationIdFromPath,
  normalizeAgyTranscriptPath,
  readAgyPidSessionId,
  resolveAgyTranscriptPath,
  sanitizeAgySessionId,
  type AgyPathContext,
} from "./paths.js";
import { agyPastSessions } from "./past-sessions.js";
import {
  createAgyTimelineState,
  foldAgyTimeline,
  mapAgyEntriesToProviderItems,
  serializeAgySubagentSpawns,
  type AgyTimelineState,
} from "./to-provider-items.js";
import {
  createAgySubagentSupport,
  MAX_AGY_SUBAGENT_FILE_BYTES,
  type AgySubagentLocator,
} from "./subagents.js";
import {
  agyObservationFromState,
  createAgyObservationState,
  foldAgyObservation,
  observeAgyEntries,
  parseAgyEntries,
  type AgyEntry,
  type AgyObservationOptions,
  type AgyObservationState,
  type AgyParseOptions,
} from "./transcript.js";

export interface AgyTranscriptLocator extends TranscriptLocator {
  readonly agyRef?: AgentSessionRef;
  readonly agyHost?: AgyPathContext;
  /** True when the bound pane is on a remote host (local host env overrides must not apply). */
  readonly remote?: boolean;
}

const AGY_BINARY_NAMES = new Set(["agy", "antigravity", "antigravity-cli"]);
const AGY_EXCLUDED_SUBCOMMANDS = new Set(["acp"]);

/**
 * Identify a live Antigravity CLI TUI process as the pane's foreground group leader.
 * Rejects `agy acp` / non-interactive subcommands and rejects shells/multiplexers.
 */
export const isAgyProcess: (proc: PaneProcessInfo) => boolean = createProcessMatcher({
  basenameStyle: "slash-then-dash",
  binaryNames: AGY_BINARY_NAMES,
  directNameMatch: "any-of-name-argv0-argv",
  excludedSubcommands: AGY_EXCLUDED_SUBCOMMANDS,
  leaderLookup: "find",
});

/** Build `agy` resume arguments from a native session ref; refuses unsafe/malformed IDs. */
export function agyResumeArgs(ref: AgentSessionRef): string[] {
  const id =
    ref.kind === "id"
      ? sanitizeAgySessionId(ref.value)
      : extractAgyConversationIdFromPath(ref.value);
  if (!id) {
    throw new Error("Antigravity's saved session reference can't be resumed safely; nothing was changed.");
  }
  return ["--conversation", id];
}

export interface AgyIncrementalState {
  readonly timeline: AgyTimelineState;
  readonly observation: AgyObservationState;
  readonly chainIds: string[];
  readonly chainKeyOccurrences: Map<string, number>;
}

function appendAgyChainIds(
  chainIds: string[],
  occurrences: Map<string, number>,
  entries: readonly AgyEntry[],
): void {
  for (const entry of entries) {
    const base = `${entry.stepIndex}:${entry.type}`;
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    chainIds.push(count === 0 ? base : `${base}#${count}`);
  }
}

export type AgySnapshotOptions = AgyParseOptions & AgyObservationOptions;

export function parseAgySnapshot(
  lines: readonly string[],
  namespace: string,
  updatedAt?: string,
  options?: AgySnapshotOptions,
): ParsedJsonlSnapshot {
  const entries = parseAgyEntries(lines, 0, options);
  const { items, timestamps, subagentSpawns } = mapAgyEntriesToProviderItems(entries, namespace);
  const observed = observeAgyEntries(entries, options);
  const chainIds: string[] = [];
  appendAgyChainIds(chainIds, new Map(), entries);
  return {
    items,
    timestamps,
    ...(subagentSpawns ? { subagentSpawns } : {}),
    updatedAt,
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: observed.turnState,
    lastTurnEnd: observed.lastTurnEnd,
    lastTurnEndId: observed.lastTurnEndId,
    ...(observed.model ? { model: observed.model } : {}),
    ...(observed.thinkingLevel !== undefined ? { thinkingLevel: observed.thinkingLevel } : {}),
    ...(observed.transcriptUsage ? { usage: observed.transcriptUsage } : {}),
  };
}

export function createAgyIncrementalParser(
  namespace: string,
  options?: AgySnapshotOptions,
): IncrementalJsonlParser<AgyIncrementalState> {
  return {
    createState: () => ({
      timeline: createAgyTimelineState(namespace),
      observation: createAgyObservationState(),
      chainIds: [],
      chainKeyOccurrences: new Map(),
    }),
    fold(state, newLines, startLineIndex) {
      const entries = parseAgyEntries(newLines, startLineIndex, options);
      if (!entries.length) return;
      foldAgyTimeline(state.timeline, entries);
      foldAgyObservation(state.observation, entries);
      appendAgyChainIds(state.chainIds, state.chainKeyOccurrences, entries);
    },
    chainGeneration: () => 0,
    toSnapshot(state, { updatedAt }) {
      const observed = agyObservationFromState(state.observation, options);
      const chainIds = [...state.chainIds];
      const subagentSpawns = serializeAgySubagentSpawns(state.timeline.subagentSpawns);
      return {
        items: [...state.timeline.items],
        timestamps: { ...state.timeline.timestamps },
        ...(subagentSpawns ? { subagentSpawns } : {}),
        updatedAt,
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        turnState: observed.turnState,
        lastTurnEnd: observed.lastTurnEnd,
        lastTurnEndId: observed.lastTurnEndId,
        ...(observed.model ? { model: observed.model } : {}),
        ...(observed.thinkingLevel !== undefined ? { thinkingLevel: observed.thinkingLevel } : {}),
        ...(observed.transcriptUsage ? { usage: observed.transcriptUsage } : {}),
      };
    },
  };
}

/** Open a live JSONL transcript reader for an Antigravity conversation (supports lazy creation & full/compact fallback). */
export function openAgyTranscript(
  locator: AgyTranscriptLocator,
  options: { pollMs?: number } = {},
): TranscriptReader {
  const namespace = `agy:${locator.nativeSessionKey}`;
  const ref: AgentSessionRef = locator.agyRef ?? { kind: "path", value: locator.path };
  const host = locator.agyHost;
  // A remote pane runs on another host's environment; only the server default applies there.
  const autoCompactOverride =
    locator.remote === true ? undefined : (host?.env ?? process.env).AGY_CLI_AUTO_COMPACT_OVERRIDE;

  return openJsonlTranscript({
    resolvePath: (signal) => resolveAgyTranscriptPath(ref, host, { requireExists: true, signal }),
    pollMs: options.pollMs,
    incremental: createAgyIncrementalParser(namespace, { autoCompactOverride }),
  });
}

function openAgySubagentTranscript(
  locator: TranscriptLocator,
  options: { pollMs?: number } = {},
): TranscriptReader {
  const sub = locator as AgySubagentLocator;
  const ancestorIds = sub.ancestorIds?.length ? new Set(sub.ancestorIds) : undefined;
  return openJsonlTranscript({
    path: locator.path,
    pollMs: options.pollMs,
    maxBytes: MAX_AGY_SUBAGENT_FILE_BYTES,
    incremental: createAgyIncrementalParser(`agy:${locator.nativeSessionKey}`, {
      isSubagent: true,
      ...(ancestorIds ? { ancestorIds } : {}),
    }),
  });
}

type AgyAdapter = HarnessAdapter & {
  resolveTranscript(
    ref: AgentSessionRef | null,
    ctx?: AgyPathContext & { cwd?: string; remote?: boolean },
  ): Promise<AgyTranscriptLocator | null>;
};

export const agyAdapter: AgyAdapter = {
  id: "agy",
  label: "Antigravity",
  settingKey: "enableAgy",
  icon: "assets/agy-mux.svg",
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  installation: { installUrl: "https://antigravity.google/docs" },
  nativeKinds: ["agy"],
  appHints: ["antigravity", "antigravity-cli"],
  readPidSessionId: (pid, ctx) => readAgyPidSessionId(pid, ctx),
  pidSessionStrategy: "fg-first",
  muxIntegration: "antigravity-cli",
  sessionRefTiming: "lazy",
  unresolvedSessionNotice: {
    title: "Antigravity history and replies are hidden in this chat",
    description:
      "Paseo can't find this Antigravity conversation, so prior history and replies will not appear here (messages still run in agy in the terminal). Mux reads the conversation ID from the open presence lock under AGY_DATA_DIR (default ~/.gemini/antigravity-cli) on the Paseo host, which does not work for remote panes, when agy runs with a different AGY_DATA_DIR than the Paseo daemon, or when /usr/sbin/lsof fails on macOS. Restart agy with `agy --conversation <id>` (a folder name under brain/ in agy's data directory on the pane's host), or, on a local pane, start the Paseo daemon with the same AGY_DATA_DIR or install the session hooks (Hooks on the Mux screen; agy 1.5.22 or newer) and restart agy, then reopen this chat from the Mux screen.",
  },
  turnEvidence: "transcript",
  launch: {
    kind: "agy",
    args: agyLaunchArgs,
  },
  permissionModes: AGY_PERMISSION_MODES,
  ...createAgyModeDisplaySupport({ isOccupant: isAgyProcess }),
  catalogRefresh: "on_demand",
  normalizeModelConfig: normalizeAgyModelConfig,
  readCatalog: (ctx) => readAgyCatalog({ host: ctx?.host, signal: ctx?.signal }),
  getCatalogCacheKey: (options) => agyCatalogCacheKey(options),
  cliVersion: { command: "agy", args: ["--version"], verifiedBaseline: "1.5.25" },
  resumeArgs: agyResumeArgs,
  pastSessions: agyPastSessions,
  sessionRoots: (ctx) => agySessionRoots(ctx),
  resolveSessionFile: (ref, ctx) =>
    resolveAgyTranscriptPath(ref, { home: ctx.home, env: ctx.env }, { requireExists: true, signal: ctx.signal }),
  foldTranscriptLines: foldAgyTranscriptLines,
  nativeSessionKey: (ref: AgentSessionRef) => {
    if (ref.kind === "path") return normalizeAgyTranscriptPath(ref.value) ?? ref.value;
    return sanitizeAgySessionId(ref.value) ?? ref.value;
  },
  async resolveTranscript(
    ref: AgentSessionRef | null,
    ctx?: AgyPathContext & { cwd?: string; remote?: boolean },
  ): Promise<AgyTranscriptLocator | null> {
    if (!ref) return null;
    const hostCtx: AgyPathContext | undefined =
      ctx && (ctx.home !== undefined || ctx.env !== undefined) ? { home: ctx.home, env: ctx.env } : undefined;
    if (ref.kind === "path") {
      const normalized = normalizeAgyTranscriptPath(ref.value);
      if (!normalized) return null;
      const resolved = await resolveAgyTranscriptPath(ref, hostCtx, { requireExists: true });
      if (!resolved) return null;
      return {
        path: resolved,
        // Keep the reported path as the key and re-resolution ref: `resolved` may be a real path outside the
        // (unresolved) roots, or the full sibling of a compact transcript, which would change item ids.
        nativeSessionKey: normalized,
        agyRef: { kind: "path", value: normalized },
        ...(hostCtx ? { agyHost: hostCtx } : {}),
        ...(ctx?.remote ? { remote: true } : {}),
      };
    }
    const candidates = agyTranscriptCandidates(ref.value, hostCtx);
    if (!candidates) return null;
    const resolved = (await resolveAgyTranscriptPath(ref, hostCtx, { requireExists: false })) ?? candidates.full;
    return {
      path: resolved,
      nativeSessionKey: candidates.id,
      agyRef: { kind: "id", value: candidates.id },
      ...(hostCtx ? { agyHost: hostCtx } : {}),
      ...(ctx?.remote ? { remote: true } : {}),
    };
  },
  openTranscript: (locator: TranscriptLocator): TranscriptReader => openAgyTranscript(locator as AgyTranscriptLocator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  ...createTuiPromptSupport({
    harness: "agy",
    label: "Antigravity",
    nativeKind: "agy",
    detectPanelMarker: hasAgyPanelMarker,
    reportsBlockedForReview: true,
  }),
  classifyBlockedScreen: createBlockedScreenClassifier(hasAgyQuestionDialogOnScreen),
  interruptKeys: ["esc"],
  describeInterruptStillWorking: describeAgyInterruptStillWorking,
  promptWhileWorking: "reject",
  supportsSteer: true,
  imagePasteMode: "bracketed-line",
  listCommands: listAgyCommands,
  classifySlashInput: classifyAgySlashInput,
  quotaCache: {
    path: agyQuotaCachePath,
    read: readAgyQuotaCache,
  },
  readQuota: ({ host }) => readAgyQuotaCache(host),
  refreshQuota: (ctx) => refreshAgyQuotaManual({ host: ctx?.host, nowMs: ctx?.nowMs, signal: ctx?.signal }),
  quotaRefreshCooldownMs: 60_000,
  legacyQuotaRefreshRpc: "mux.quota.refresh-agy",
  quotaEmptyHint: "Run /refresh-quota",
  quotaRefreshHint: "Run /refresh-quota",
  ...createAgyTuiDecisionSupport({ allowNonOnceOptionTargets: true }),
  isOccupant: isAgyProcess,
  blockedHint: "Antigravity needs attention in its terminal — run: <attach command>",
  subagents: createAgySubagentSupport(openAgySubagentTranscript),
};
