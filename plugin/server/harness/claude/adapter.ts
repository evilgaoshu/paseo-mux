import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import {
  DEFAULT_MAX_JSONL_LINES,
  openJsonlTranscript,
  type IncrementalJsonlParser,
  type ParsedJsonlSnapshot,
} from "../jsonl-tail.js";
import { createProcessMatcher } from "../kit/process-match.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { createTuiPromptSupport } from "../tui-prompt.js";
import { createBlockedScreenClassifier } from "../tui-approval-dialog.js";
import { hasClaudeQuestionDialogOnScreen } from "./ask-user-question-parse.js";
import { createClaudeTuiDecisionSupport } from "./ask-user-question-support.js";
import { claudeHookApprovalDetailSource } from "./hook-approval-detail.js";
import { createClaudeHookApprovalRuntime } from "./hook-approval-decision.js";
import { claudeQuotaCachePath, readClaudeQuotaCache } from "./quota.js";
import { createClaudeWindowSettingsSource, type ClaudeWindowSettingsSource } from "./context-window.js";
import { createClaudeConfigureSupport } from "./configure.js";
import { claudeCatalogCacheKey, claudeLaunchArgs, readClaudeCatalog } from "./models.js";
import { parseClaudeModelVersion } from "./model-window.js";
import { createClaudeModeSwitchSupport } from "./mode-switch.js";
import { createClaudeSendNowSupport } from "./send-queued-now.js";
import { CLAUDE_PERMISSION_MODES } from "./modes.js";
import type {
  HarnessAdapter,
  TranscriptLocator,
  TranscriptReader,
} from "../types.js";
import { foldClaudeTranscriptLines } from "./activity.js";
import { classifyClaudeSlashInput, listClaudeCommands, type ClaudeCommand } from "./commands.js";
import { parseClaudeBackgroundShellCount, parseClaudeBackgroundTaskCount } from "./background-shells.js";
import { hasClaudePanelMarker } from "./panel-markers.js";
import { lstat } from "node:fs/promises";
import { ancestorConfinedToRoots, confinedRegularSessionPath } from "../../activity.js";
import {
  claudePlansDir,
  claudeSessionRoots,
  isValidClaudeSessionId,
  normalizeClaudeSessionPath,
  primaryClaudeSessionPath,
  readClaudePidSessionId,
  resolveClaudeSessionFile,
  type ClaudePathContext,
} from "./paths.js";
import { claudePastSessions } from "./past-sessions.js";
import {
  buildClaudePlanToolItem,
  readConfinedClaudePlanFile,
  type UnresolvedClaudePlanFile,
} from "./plan-tools.js";
import { unwrapClaudePrompt } from "./recorded-prompt.js";
import { commandRowNames } from "./skill-listing.js";
import {
  createClaudeTimelineState,
  foldClaudeTimeline,
  mapClaudeBranchToProviderItems,
  serializeSubagentSpawns,
  type ClaudeTimelineState,
} from "./to-provider-items.js";
import {
  createClaudeTranscriptState,
  foldClaudeTranscriptLinesIncremental,
  parseClaudeTranscript,
  type ClaudeTranscriptParseOptions,
  type ClaudeTranscriptState,
} from "./transcript.js";
import { createClaudeSubagentSupport, MAX_CLAUDE_SUBAGENT_FILE_BYTES } from "./subagents.js";
import {
  claudeObservationFromState,
  createClaudeObservationState,
  findTrailingUnansweredUser,
  foldClaudeObservation,
  isUnansweredTailUserReplacement,
  observeClaudeBranch,
  type ClaudeObservationState,
  type ClaudeUsageSummary,
  type TrailingUnansweredUser,
} from "./transcript-observation.js";

export interface ClaudeTranscriptLocator extends TranscriptLocator {
  readonly ref?: AgentSessionRef;
  readonly cwd?: string;
  readonly pathContext?: ClaudePathContext;
  /** True when the bound pane is on a remote host (local fallback file reads are forbidden). */
  readonly remote?: boolean;
  /** True when `path` was already confirmed on disk during `resolveTranscript`. */
  readonly resolved?: boolean;
}

const NODE_NAMES = new Set(["node", "nodejs", "bun"]);
const CLAUDE_BINARY_NAMES = new Set(["claude", "claude-code"]);
const CLAUDE_SCRIPT_PATTERN = /(?:^|[/\\])(?:claude|claude-code|@anthropic-ai[/\\]claude-code)(?:[/\\].*\.m?js)?$/;
const CLAUDE_VERSION_BIN = /(?:^|[/\\])claude[/\\]versions[/\\][^/\\]+$/;
const VERSION_ONLY_COMM = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

/**
 * Identify a live Claude Code foreground process leader in a backend pane.
 * Supports:
 * - Native binary (`claude` / `claude-code`), including Linux where `/proc/<pid>/comm` is the
 *   versioned binary name (e.g. `2.1.337`) under `~/.local/share/claude/versions/<ver>` with `argv0 === "claude"`.
 * - Node/Bun installs launching `@anthropic-ai/claude-code` or `claude` CLI scripts.
 */
export const isClaudeProcess: (info: PaneProcessInfo) => boolean = createProcessMatcher({
  basenameStyle: "dash-then-slash-or-backslash",
  binaryNames: CLAUDE_BINARY_NAMES,
  directNameMatch: "argv0-or-name",
  extraMatch: ({ proc, rawArgv0, name }) =>
    CLAUDE_VERSION_BIN.test(rawArgv0) ||
    // Linux comm can be the versioned binary target when argv0 is absent or versioned.
    (VERSION_ONLY_COMM.test(name) && Boolean(proc.argv?.some((arg) => CLAUDE_VERSION_BIN.test(arg)))),
  interpreter: {
    names: NODE_NAMES,
    scriptPattern: CLAUDE_SCRIPT_PATTERN,
  },
});

function resumeArgs(ref: AgentSessionRef): string[] {
  if (ref.kind !== "id" || !isValidClaudeSessionId(ref.value)) {
    throw new Error("Claude Code's saved session reference can't be resumed safely; nothing was changed.");
  }
  return ["--resume", ref.value];
}

export function parseClaudeSnapshot(
  lines: readonly string[],
  namespace: string,
  updatedAt?: string,
  options?: ClaudeTranscriptParseOptions,
): ParsedJsonlSnapshot & { usage?: ClaudeUsageSummary } {
  const parsed = parseClaudeTranscript(lines, options);
  const { items, timestamps, uncutUserText, userCommands, subagentSpawns, childAgentOutcomes, goal } = mapClaudeBranchToProviderItems(
    parsed.branch,
    namespace,
    { isSubagent: options?.includeSidechain === true },
  );
  const observation = observeClaudeBranch(parsed.branch, {
    fallbackModel: parsed.fallbackModel,
    totalCostUsd: parsed.totalCostUsd,
    modelContextWindows: parsed.modelContextWindows,
  });
  const chainIds = parsed.branch.map((entry) => entry.id);

  return {
    items,
    timestamps,
    ...(uncutUserText ? { uncutUserText } : {}),
    ...(userCommands ? { userCommandNames: commandRowNames(userCommands, parsed.skills) } : {}),
    ...(subagentSpawns ? { subagentSpawns } : {}),
    ...(childAgentOutcomes ? { childAgentOutcomes } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(parsed.title ? { title: parsed.title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: observation.turnState,
    ...(observation.lastTurnEnd ? { lastTurnEnd: observation.lastTurnEnd } : {}),
    ...(observation.lastTurnEndId ? { lastTurnEndId: observation.lastTurnEndId } : {}),
    ...(observation.lastSystemTurnStartId ? { lastSystemTurnStartId: observation.lastSystemTurnStartId } : {}),
    ...(observation.model ? { model: observation.model } : {}),
    ...(observation.thinkingLevel !== undefined ? { thinkingLevel: observation.thinkingLevel } : {}),
    ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
    ...(parsed.modeRecords !== undefined ? { modeRecords: parsed.modeRecords } : {}),
    ...(observation.usage ? { usage: observation.usage } : {}),
  };
}

export interface ClaudeIncrementalState {
  readonly stateToken: symbol;
  readonly namespace: string;
  readonly transcript: ClaudeTranscriptState;
  timeline: ClaudeTimelineState;
  observation: ClaudeObservationState;
  chainIds: string[];
  chainGeneration: number;
}

interface ClaudeSnapshotRevision {
  readonly path: string;
  readonly stateToken: symbol;
  readonly chainIds: readonly string[];
  readonly chainGeneration: number;
  readonly trailingUnanswered: TrailingUnansweredUser | null;
  readonly syntheticCompactUuids: ReadonlySet<string>;
}

export interface ClaudeIncrementalParserOptions extends ClaudeTranscriptParseOptions {
  readonly unresolvedPlanFilesByChain?: WeakMap<readonly string[], readonly UnresolvedClaudePlanFile[]>;
  readonly windowSettings?: Pick<ClaudeWindowSettingsSource, "current">;
}

export function createClaudeIncrementalParser(
  namespace: string,
  options?: ClaudeIncrementalParserOptions,
): IncrementalJsonlParser<ClaudeIncrementalState> {
  // Keyed on each snapshot's fresh `chainIds` array reference (preserved by `openJsonlTranscript`'s finalizeSnapshot).
  const revisions = new WeakMap<readonly string[], ClaudeSnapshotRevision>();
  return {
    createState: () => ({
      stateToken: Symbol("claude-transcript-state"),
      namespace,
      transcript: createClaudeTranscriptState(),
      timeline: createClaudeTimelineState(namespace, { isSubagent: options?.includeSidechain === true }),
      observation: createClaudeObservationState(),
      chainIds: [],
      chainGeneration: 0,
    }),
    fold(state, newLines, startLineIndex) {
      const result = foldClaudeTranscriptLinesIncremental(state.transcript, newLines, startLineIndex, options);
      if (result.kind === "noop" || result.kind === "metadata") return;
      if (result.kind === "append") {
        foldClaudeTimeline(state.timeline, result.entries);
        foldClaudeObservation(state.observation, result.entries);
        for (const entry of result.entries) {
          state.chainIds.push(entry.id);
        }
        return;
      }
      // Tree branch changed (e.g. first tree link, `/rewind`, or parallel tool DAG):
      // re-fold the active branch from in-memory nodes without re-running JSON.parse.
      state.timeline = createClaudeTimelineState(state.namespace, { isSubagent: state.timeline.isSubagent });
      state.observation = createClaudeObservationState();
      state.chainIds = [];
      foldClaudeTimeline(state.timeline, result.branch);
      foldClaudeObservation(state.observation, result.branch);
      for (const entry of result.branch) {
        state.chainIds.push(entry.id);
      }
      state.chainGeneration++;
    },
    chainGeneration: (state) => state.chainGeneration,
    toSnapshot(state, { path, updatedAt }) {
      const observation = claudeObservationFromState(state.observation, {
        fallbackModel: state.transcript.fallbackModel,
        totalCostUsd: state.transcript.totalCostUsd,
        modelContextWindows: state.transcript.modelContextWindows,
        windowSettings: options?.windowSettings?.current,
      });
      const chainIds = [...state.chainIds];
      const branchSnapshot = [...state.transcript.branch];
      const allNodes = state.transcript.allNodes;
      const allNodesLength = allNodes.length;
      const chainGeneration = state.chainGeneration;
      const stateToken = state.stateToken;
      const syntheticCompactUuids = new Set(state.transcript.syntheticCompactUuids);
      const trailingUnanswered = findTrailingUnansweredUser(branchSnapshot, observation.turnState);
      revisions.set(chainIds, {
        path,
        stateToken,
        chainIds,
        chainGeneration,
        trailingUnanswered,
        syntheticCompactUuids,
      });
      if (options?.unresolvedPlanFilesByChain && state.timeline.unresolvedPlanFiles?.size) {
        options.unresolvedPlanFilesByChain.set(chainIds, [...state.timeline.unresolvedPlanFiles.values()]);
      }

      const subagentSpawns = serializeSubagentSpawns(state.timeline.subagentSpawns);
      return {
        items: [...state.timeline.items],
        timestamps: { ...state.timeline.timestamps },
        ...(state.timeline.uncutUserText ? { uncutUserText: { ...state.timeline.uncutUserText } } : {}),
        // Resolved here, not while folding: the listing can be written after the command it names.
        ...(state.timeline.userCommands
          ? { userCommandNames: commandRowNames(state.timeline.userCommands, state.transcript.skills) }
          : {}),
        ...(subagentSpawns ? { subagentSpawns } : {}),
        ...(state.timeline.childAgentOutcomes.size > 0 ? { childAgentOutcomes: new Map(state.timeline.childAgentOutcomes) } : {}),
        ...(state.timeline.goal !== undefined ? { goal: state.timeline.goal } : {}),
        ...(state.transcript.title ? { title: state.transcript.title } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        turnState: observation.turnState,
        ...(observation.lastTurnEnd ? { lastTurnEnd: observation.lastTurnEnd } : {}),
        ...(observation.lastTurnEndId ? { lastTurnEndId: observation.lastTurnEndId } : {}),
        ...(observation.lastSystemTurnStartId ? { lastSystemTurnStartId: observation.lastSystemTurnStartId } : {}),
        ...(observation.model ? { model: observation.model } : {}),
        ...(observation.thinkingLevel !== undefined ? { thinkingLevel: observation.thinkingLevel } : {}),
        ...(state.transcript.mode !== undefined ? { mode: state.transcript.mode } : {}),
        ...(state.transcript.modeRecords !== undefined ? { modeRecords: state.transcript.modeRecords } : {}),
        ...(observation.usage ? { usage: observation.usage } : {}),
        ...(state.transcript.skills ? { commands: state.transcript.skills } : {}),
        ...(state.transcript.queuedInput ? { queuedInput: state.transcript.queuedInput } : {}),
        extendsPrevious(previous) {
          if (previous.chainIds.length === 0) return true;
          const earlier = revisions.get(previous.chainIds);
          if (!earlier) return previous.chainIds.every((id, index) => chainIds[index] === id);
          if (earlier.path !== path) return false;
          // Linking a missing manual compact logicalParentUuid is only trusted on an append-only file
          // (never across a truncation/rewrite that introduces a new synthetic compact boundary link).
          const hasNewSyntheticCompactLink =
            earlier.stateToken !== stateToken &&
            syntheticCompactUuids.size > 0 &&
            [...syntheticCompactUuids].some((id) => !earlier.syntheticCompactUuids.has(id));
          if (!hasNewSyntheticCompactLink && chainIds.length >= earlier.chainIds.length) {
            if (earlier.stateToken === stateToken && earlier.chainGeneration === chainGeneration) return true;
            if (earlier.chainIds.every((id, index) => chainIds[index] === id)) return true;
          }
          // Relaxed unanswered-tail replacement is only valid on an append-only file (never after truncation/rewrite).
          if (earlier.stateToken !== stateToken) return false;
          return isUnansweredTailUserReplacement(earlier, {
            chainIds,
            branch: branchSnapshot,
            allNodes,
            allNodesLength,
          });
        },
      };
    },
  };
}

function wrapClaudePlanFileFallback(
  inner: TranscriptReader,
  unresolvedPlanFilesByChain: WeakMap<readonly string[], readonly UnresolvedClaudePlanFile[]>,
  pathContext?: ClaudePathContext,
): TranscriptReader {
  const planRoots = [claudePlansDir(pathContext)];
  let cachedInner: Awaited<ReturnType<TranscriptReader["snapshot"]>> | undefined;
  let cachedEnriched: Awaited<ReturnType<TranscriptReader["snapshot"]>> | undefined;
  return {
    async snapshot(signal) {
      const snap = await inner.snapshot(signal);
      if (snap === cachedInner && cachedEnriched !== undefined) return cachedEnriched;
      const unresolved = unresolvedPlanFilesByChain.get(snap.chainIds);
      if (!unresolved || unresolved.length === 0) {
        cachedInner = undefined;
        cachedEnriched = undefined;
        return snap;
      }

      let nextItems: typeof snap.items | undefined;
      let hasRunningUnreadable = false;
      for (const entry of unresolved) {
        const current = snap.items[entry.position];
        if (!current || current.id !== entry.itemId) continue;
        const planText = await readConfinedClaudePlanFile(entry.planFilePath, planRoots, { signal });
        if (!planText) {
          if (entry.status === "running") hasRunningUnreadable = true;
          continue;
        }
        nextItems ??= [...snap.items];
        nextItems[entry.position] = buildClaudePlanToolItem({
          id: entry.itemId,
          callId: entry.callId,
          text: planText,
          status: entry.status,
          ...(entry.approved !== undefined ? { approved: entry.approved } : {}),
        });
      }
      const result = nextItems ? { ...snap, items: nextItems } : snap;
      if (hasRunningUnreadable) {
        cachedInner = undefined;
        cachedEnriched = undefined;
      } else {
        cachedInner = snap;
        cachedEnriched = result;
      }
      return result;
    },
    subscribe: (listener) => inner.subscribe(listener),
    close() {
      cachedInner = undefined;
      cachedEnriched = undefined;
      inner.close();
    },
  };
}

export function openClaudeTranscript(locator: ClaudeTranscriptLocator, options: { pollMs?: number } = {}): TranscriptReader {
  const namespace = `claude:${locator.nativeSessionKey}`;
  const unresolvedPlanFilesByChain = locator.remote === true
    ? undefined
    : new WeakMap<readonly string[], readonly UnresolvedClaudePlanFile[]>();
  // A remote pane runs on another host's settings; only the defaults apply there.
  const windowSettings = locator.remote === true ? undefined : createClaudeWindowSettingsSource(locator.pathContext);
  const incremental = createClaudeIncrementalParser(namespace, { unresolvedPlanFilesByChain, windowSettings });

  const opened =
    locator.ref?.kind === "id" && !locator.resolved
      ? (() => {
          const ref = locator.ref;
          const cwd = locator.cwd ?? "";
          const pathContext = locator.pathContext;
          return openJsonlTranscript({
            resolvePath: (signal) => resolveClaudeSessionFile(ref, { ...pathContext, cwd, signal }),
            incremental,
            pollMs: options.pollMs,
          });
        })()
      : openJsonlTranscript({
          path: locator.path,
          incremental,
          pollMs: options.pollMs,
        });

  const inner: TranscriptReader = windowSettings
    ? {
        ...opened,
        async snapshot(signal) {
          await windowSettings.refresh();
          return opened.snapshot(signal);
        },
      }
    : opened;
  return unresolvedPlanFilesByChain
    ? wrapClaudePlanFileFallback(inner, unresolvedPlanFilesByChain, locator.pathContext)
    : inner;
}

function openClaudeSubagentTranscript(
  locator: TranscriptLocator,
  options: { pollMs?: number } = {},
): TranscriptReader {
  const claudeLocator = locator as ClaudeTranscriptLocator;
  const unresolvedPlanFilesByChain = claudeLocator.remote === true
    ? undefined
    : new WeakMap<readonly string[], readonly UnresolvedClaudePlanFile[]>();
  const inner = openJsonlTranscript({
    path: locator.path,
    incremental: createClaudeIncrementalParser(`claude:${locator.nativeSessionKey}`, {
      includeSidechain: true,
      unresolvedPlanFilesByChain,
    }),
    pollMs: options.pollMs,
    maxBytes: MAX_CLAUDE_SUBAGENT_FILE_BYTES,
    maxLines: DEFAULT_MAX_JSONL_LINES,
  });
  return unresolvedPlanFilesByChain
    ? wrapClaudePlanFileFallback(inner, unresolvedPlanFilesByChain, claudeLocator.pathContext)
    : inner;
}

type ClaudeAdapter = HarnessAdapter & {
  resolveTranscript(
    ref: AgentSessionRef | null,
    ctx: ClaudePathContext & { cwd: string; remote?: boolean },
  ): Promise<ClaudeTranscriptLocator | null>;
  openTranscript(locator: ClaudeTranscriptLocator): TranscriptReader;
  listCommands(ctx: Parameters<NonNullable<HarnessAdapter["listCommands"]>>[0]): Promise<readonly ClaudeCommand[]>;
};

const claudePromptSupport = createTuiPromptSupport({
  harness: "claude",
  label: "Claude Code",
  nativeKind: "claude",
  detectPanelMarker: hasClaudePanelMarker,
  drawnCursor: true,
  // Claude Code keeps a paste of up to 800 characters inline.
  pasteTextOver: 800,
});

export const claudeAdapter: ClaudeAdapter = {
  id: "claude",
  label: "Claude Code",
  settingKey: "enableClaude",
  icon: "assets/claude-mux.svg",
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  installation: { installUrl: "https://docs.anthropic.com/en/docs/claude-code/setup" },
  nativeKinds: ["claude"],
  appHints: ["claude-code"],
  readPidSessionId: (pid, ctx) => readClaudePidSessionId(pid, ctx),
  pidSessionStrategy: "pgrp-first",
  muxIntegration: "claude",
  sessionRefTiming: "lazy",
  unresolvedSessionNotice: {
    title: "Claude Code history and replies are hidden in this chat",
    description:
      "Paseo can't find this Claude Code session, so prior history and replies will not appear here (messages still run in Claude Code in the terminal). Mux reads the session ID from CLAUDE_CONFIG_DIR/sessions (default ~/.claude/sessions) on the Paseo host, which does not work for remote panes or when Claude Code runs with a different CLAUDE_CONFIG_DIR than the Paseo daemon. Restart Claude Code with `claude --resume <session-id>` (the ID shown by /status) or start a new session with `claude --session-id <uuid>`, or, on a local pane, start the Paseo daemon with the same CLAUDE_CONFIG_DIR, then reopen this chat from the Mux screen.",
  },
  turnEvidence: "transcript",
  // Heads are entry UUIDs from an append-only transcript.
  durableChainHead: true,
  launch: {
    kind: "claude",
    args: (config: ProviderSessionConfig): string[] => claudeLaunchArgs(config),
  },
  permissionModes: CLAUDE_PERMISSION_MODES,
  ...createClaudeModeSwitchSupport({ isOccupant: isClaudeProcess, detectPanelMarker: hasClaudePanelMarker }),
  ...createClaudeSendNowSupport({ isOccupant: isClaudeProcess, detectPanelMarker: hasClaudePanelMarker }),
  readCatalog: (ctx) => readClaudeCatalog({ cwd: ctx?.cwd, host: ctx?.host }),
  getCatalogCacheKey: (options) => claudeCatalogCacheKey(options),
  inProcessResetCommand: "/clear",
  cliVersion: { command: "claude", args: ["--version"], verifiedBaseline: "2.1.332" },
  resumeArgs,
  canRequestModel: (model) => parseClaudeModelVersion(model) !== null,
  pastSessions: claudePastSessions,
  sessionRoots: (ctx) => claudeSessionRoots(ctx),
  resolveSessionFile: (ref, ctx) => resolveClaudeSessionFile(ref, ctx),
  foldTranscriptLines: foldClaudeTranscriptLines,
  nativeSessionKey: (ref: AgentSessionRef) =>
    ref.kind === "path" ? normalizeClaudeSessionPath(ref.value) ?? ref.value : ref.value,
  async resolveTranscript(ref, ctx) {
    if (!ref) return null;
    if (ref.kind === "path") {
      const normalized = normalizeClaudeSessionPath(ref.value);
      if (!normalized) return null;
      const roots = claudeSessionRoots(ctx);
      const confined = await confinedRegularSessionPath(normalized, roots);
      if (confined) {
        return {
          path: confined,
          nativeSessionKey: normalized,
          ref,
          cwd: ctx.cwd,
          pathContext: ctx,
          ...(ctx.remote ? { remote: true } : {}),
          resolved: true,
        };
      }
      const isMissing = await lstat(normalized).then(
        () => false,
        (err: NodeJS.ErrnoException) => err.code === "ENOENT",
      );
      if (isMissing && (await ancestorConfinedToRoots(normalized, roots))) {
        return {
          path: normalized,
          nativeSessionKey: normalized,
          ref,
          cwd: ctx.cwd,
          pathContext: ctx,
          ...(ctx.remote ? { remote: true } : {}),
          resolved: false,
        };
      }
      return null;
    }
    if (!isValidClaudeSessionId(ref.value)) return null;
    const found = await resolveClaudeSessionFile(ref, ctx);
    if (found) {
      return {
        path: found,
        nativeSessionKey: ref.value,
        ref,
        cwd: ctx.cwd,
        pathContext: ctx,
        ...(ctx.remote ? { remote: true } : {}),
        resolved: true,
      };
    }
    // Transcript may not exist on disk yet before turn 1; return a lazy locator so
    // `openJsonlTranscript` discovers it via `resolvePath` as soon as Claude writes it.
    const primary = primaryClaudeSessionPath(ref.value, ctx.cwd, ctx) ?? `${ref.value}.jsonl`;
    return {
      path: primary,
      nativeSessionKey: ref.value,
      ref,
      cwd: ctx.cwd,
      pathContext: ctx,
      ...(ctx.remote ? { remote: true } : {}),
      resolved: false,
    };
  },
  openTranscript: (locator) => openClaudeTranscript(locator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  ...claudePromptSupport,
  ...createClaudeConfigureSupport(claudePromptSupport.submitPrompt),
  classifyBlockedScreen: createBlockedScreenClassifier(hasClaudeQuestionDialogOnScreen),
  parseBackgroundShellCount: parseClaudeBackgroundShellCount,
  parseBackgroundTaskCount: parseClaudeBackgroundTaskCount,
  unwrapRecordedPrompt: unwrapClaudePrompt,
  interruptKeys: ["esc"],
  promptWhileWorking: "reject",
  supportsSteer: true,
  goal: { clearCommand: "/goal clear", staysActiveAfterStop: true },
  imagePasteMode: "bracketed-each",
  listCommands: ({ cwd, host, session, remote }) =>
    listClaudeCommands({ cwd, home: host?.home, env: host?.env, session, remote }),
  classifySlashInput: classifyClaudeSlashInput,
  quotaCache: {
    path: claudeQuotaCachePath,
    read: readClaudeQuotaCache,
  },
  readQuota: ({ host }) => readClaudeQuotaCache(host),
  quotaEmptyHint: "Needs Hooks and a Pro/Max/Ultra plan",
  ...createClaudeTuiDecisionSupport({
    hookDetailSource: claudeHookApprovalDetailSource,
    // Cards bind session/persistent actions 1:1 (`approvals-actions.ts`), so explicit targets may use them.
    allowNonOnceOptionTargets: true,
  }),
  createHookApprovalRuntime: (deps) => createClaudeHookApprovalRuntime(deps),
  subagents: createClaudeSubagentSupport(openClaudeSubagentTranscript),
  isOccupant: isClaudeProcess,
  blockedHint: "Claude Code needs approval in the terminal — run: <attach command>",
};
