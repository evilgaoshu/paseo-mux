import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import { openJsonlTranscript, type IncrementalJsonlParser, type ParsedJsonlSnapshot } from "../jsonl-tail.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { createTuiApprovalSupport } from "../tui-approvals.js";
import { createTuiPromptSupport } from "../tui-prompt.js";
import { claudeQuotaCachePath, readClaudeQuotaCache } from "./quota.js";
import { claudeCatalogCacheKey, claudeLaunchArgs, readClaudeCatalog } from "./models.js";
import type {
  HarnessAdapter,
  HarnessHostContext,
  TranscriptLocator,
  TranscriptReader,
  TranscriptSnapshot,
} from "../types.js";
import { foldClaudeTranscriptLines } from "./activity.js";
import { listClaudeCommands, type ClaudeCommand } from "./commands.js";
import { lstat } from "node:fs/promises";
import { ancestorConfinedToRoots, confinedRegularSessionPath } from "../../activity.js";
import {
  claudeSessionRoots,
  isValidClaudeSessionId,
  normalizeClaudeSessionPath,
  primaryClaudeSessionPath,
  readClaudePidSessionId,
  resolveClaudeSessionFile,
  type ClaudePathContext,
} from "./paths.js";
import { unwrapClaudePrompt } from "./recorded-prompt.js";
import {
  createClaudeTimelineState,
  foldClaudeTimeline,
  mapClaudeBranchToProviderItems,
  type ClaudeTimelineState,
} from "./to-provider-items.js";
import {
  claudeObservationFromState,
  createClaudeObservationState,
  createClaudeTranscriptState,
  foldClaudeObservation,
  foldClaudeTranscriptLinesIncremental,
  observeClaudeBranch,
  parseClaudeTranscript,
  type ClaudeObservationState,
  type ClaudeTranscriptState,
  type ClaudeUsageSummary,
} from "./transcript.js";

export interface ClaudeTranscriptLocator extends TranscriptLocator {
  readonly ref?: AgentSessionRef;
  readonly cwd?: string;
  readonly pathContext?: ClaudePathContext;
  /** True when `path` was already confirmed on disk during `resolveTranscript`. */
  readonly resolved?: boolean;
}

export interface ClaudeTranscriptSnapshot extends TranscriptSnapshot {
  readonly usage?: ClaudeUsageSummary;
}

const NODE_NAMES = new Set(["node", "nodejs", "bun"]);
const CLAUDE_SCRIPT_PATTERN = /(?:^|[/\\])(?:claude|claude-code|@anthropic-ai[/\\]claude-code)(?:[/\\].*\.m?js)?$/;
const CLAUDE_VERSION_BIN = /(?:^|[/\\])claude[/\\]versions[/\\][^/\\]+$/;
const VERSION_ONLY_COMM = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

const baseName = (value: string | null | undefined): string => {
  if (!value) return "";
  const cleaned = value.replace(/^-/, "");
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
};

/**
 * Identify a live Claude Code foreground process leader in a backend pane.
 * Supports:
 * - Native binary (`claude` / `claude-code`), including Linux where `/proc/<pid>/comm` is the
 *   versioned binary name (e.g. `2.1.337`) under `~/.local/share/claude/versions/<ver>` with `argv0 === "claude"`.
 * - Node/Bun installs launching `@anthropic-ai/claude-code` or `claude` CLI scripts.
 */
export function isClaudeProcess(info: PaneProcessInfo): boolean {
  const leader = info.foreground_process_group_id;
  if (!leader) return false;
  return info.foreground_processes.some((proc) => {
    if (proc.pid !== leader) return false;
    const rawArgv0 = proc.argv0 || proc.argv?.[0] || "";
    const argv0 = baseName(rawArgv0);
    const name = baseName(proc.name);
    if (argv0 === "claude" || argv0 === "claude-code" || name === "claude" || name === "claude-code") {
      return true;
    }
    if (CLAUDE_VERSION_BIN.test(rawArgv0)) return true;
    // Linux comm can be the versioned binary target when argv0 is absent or versioned.
    if (VERSION_ONLY_COMM.test(name) && proc.argv?.some((arg) => CLAUDE_VERSION_BIN.test(arg))) {
      return true;
    }
    if (!NODE_NAMES.has(argv0 || name)) return false;
    const script = proc.argv?.slice(1).find((arg) => !arg.startsWith("-"));
    return script !== undefined && CLAUDE_SCRIPT_PATTERN.test(script);
  });
}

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
): ParsedJsonlSnapshot & { usage?: ClaudeUsageSummary } {
  const parsed = parseClaudeTranscript(lines);
  const { items, timestamps, uncutUserText } = mapClaudeBranchToProviderItems(parsed.branch, namespace);
  const observation = observeClaudeBranch(parsed.branch, {
    fallbackModel: parsed.fallbackModel,
    totalCostUsd: parsed.totalCostUsd,
  });
  const chainIds = parsed.branch.map((entry) => entry.id);

  return {
    items,
    timestamps,
    ...(uncutUserText ? { uncutUserText } : {}),
    ...(parsed.title ? { title: parsed.title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    chainHead: chainIds.at(-1) ?? null,
    chainIds,
    turnState: observation.turnState,
    ...(observation.lastTurnEnd ? { lastTurnEnd: observation.lastTurnEnd } : {}),
    ...(observation.lastTurnEndId ? { lastTurnEndId: observation.lastTurnEndId } : {}),
    ...(observation.model ? { model: observation.model } : {}),
    ...(observation.thinkingLevel !== undefined ? { thinkingLevel: observation.thinkingLevel } : {}),
    ...(observation.usage ? { usage: observation.usage } : {}),
  };
}

export interface ClaudeIncrementalState {
  readonly namespace: string;
  readonly transcript: ClaudeTranscriptState;
  timeline: ClaudeTimelineState;
  observation: ClaudeObservationState;
  chainIds: string[];
  chainGeneration: number;
}

export function createClaudeIncrementalParser(namespace: string): IncrementalJsonlParser<ClaudeIncrementalState> {
  return {
    createState: () => ({
      namespace,
      transcript: createClaudeTranscriptState(),
      timeline: createClaudeTimelineState(namespace),
      observation: createClaudeObservationState(),
      chainIds: [],
      chainGeneration: 0,
    }),
    fold(state, newLines, startLineIndex) {
      const result = foldClaudeTranscriptLinesIncremental(state.transcript, newLines, startLineIndex);
      if (result.kind === "noop") return;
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
      state.timeline = createClaudeTimelineState(state.namespace);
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
    toSnapshot(state, { updatedAt }) {
      const observation = claudeObservationFromState(state.observation, {
        fallbackModel: state.transcript.fallbackModel,
        totalCostUsd: state.transcript.totalCostUsd,
      });
      const chainIds = [...state.chainIds];
      return {
        items: [...state.timeline.items],
        timestamps: { ...state.timeline.timestamps },
        ...(state.timeline.uncutUserText ? { uncutUserText: { ...state.timeline.uncutUserText } } : {}),
        ...(state.transcript.title ? { title: state.transcript.title } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        turnState: observation.turnState,
        ...(observation.lastTurnEnd ? { lastTurnEnd: observation.lastTurnEnd } : {}),
        ...(observation.lastTurnEndId ? { lastTurnEndId: observation.lastTurnEndId } : {}),
        ...(observation.model ? { model: observation.model } : {}),
        ...(observation.thinkingLevel !== undefined ? { thinkingLevel: observation.thinkingLevel } : {}),
        ...(observation.usage ? { usage: observation.usage } : {}),
      };
    },
  };
}

export function openClaudeTranscript(locator: ClaudeTranscriptLocator, options: { pollMs?: number } = {}): TranscriptReader {
  const namespace = `claude:${locator.nativeSessionKey}`;
  const incremental = createClaudeIncrementalParser(namespace);

  if (locator.ref?.kind === "id" && !locator.resolved) {
    const ref = locator.ref;
    const cwd = locator.cwd ?? "";
    const pathContext = locator.pathContext;
    return openJsonlTranscript({
      resolvePath: (signal) => resolveClaudeSessionFile(ref, { ...pathContext, cwd, signal }),
      incremental,
      pollMs: options.pollMs,
    });
  }

  return openJsonlTranscript({
    path: locator.path,
    incremental,
    pollMs: options.pollMs,
  });
}

type ClaudeAdapter = HarnessAdapter & {
  resolveTranscript(
    ref: AgentSessionRef | null,
    ctx: ClaudePathContext & { cwd: string },
  ): Promise<ClaudeTranscriptLocator | null>;
  openTranscript(locator: ClaudeTranscriptLocator): TranscriptReader;
  listCommands(ctx: { cwd: string; host?: HarnessHostContext }): Promise<readonly ClaudeCommand[]>;
};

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
  binding: "native-ref",
  sessionRefTiming: "lazy",
  turnEvidence: "transcript",
  launch: {
    kind: "claude",
    args: (config: ProviderSessionConfig): string[] => claudeLaunchArgs(config),
  },
  readCatalog: (ctx) => readClaudeCatalog({ cwd: ctx?.cwd, host: ctx?.host }),
  getCatalogCacheKey: (options) => claudeCatalogCacheKey(options),
  inProcessResetCommand: "/clear",
  cliVersion: { command: "claude", args: ["--version"], verifiedBaseline: "2.1.332" },
  resumeArgs,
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
      resolved: false,
    };
  },
  openTranscript: (locator) => openClaudeTranscript(locator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  ...createTuiPromptSupport({ harness: "claude", label: "Claude Code", nativeKind: "claude" }),
  unwrapRecordedPrompt: unwrapClaudePrompt,
  interruptKeys: ["esc"],
  promptWhileWorking: "reject",
  supportsSteer: true,
  imagePasteMode: "bracketed-each",
  listCommands: ({ cwd, host }) => listClaudeCommands({ cwd, home: host?.home, env: host?.env }),
  quotaCache: {
    path: claudeQuotaCachePath,
    read: readClaudeQuotaCache,
  },
  readQuota: ({ host }) => readClaudeQuotaCache(host),
  ...createTuiApprovalSupport({ label: "Claude Code", harness: "claude" }),
  isOccupant: isClaudeProcess,
  blockedHint: "Claude Code needs approval in the terminal — run: <attach command>",
};
