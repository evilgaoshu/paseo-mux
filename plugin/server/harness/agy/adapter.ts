import type { AgentSessionRef, PaneProcessInfo } from "../../backend/protocol.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { openJsonlTranscript, type IncrementalJsonlParser, type ParsedJsonlSnapshot } from "../jsonl-tail.js";
import { resolveProcessInputIdentity } from "../../backend/process-identity.js";
import { processInstanceId } from "../process-identity.js";
import { createTuiApprovalSupport } from "../tui-approvals.js";
import { agyQuotaCachePath, readAgyQuotaCache, refreshAgyQuotaManual } from "./quota.js";
import type { HarnessAdapter, PromptDelivery, TranscriptLocator, TranscriptReader } from "../types.js";
import { foldAgyTranscriptLines } from "./activity.js";
import { listAgyCommands } from "./commands.js";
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
import {
  createAgyTimelineState,
  foldAgyTimeline,
  mapAgyEntriesToProviderItems,
  type AgyTimelineState,
} from "./to-provider-items.js";
import {
  agyObservationFromState,
  createAgyObservationState,
  foldAgyObservation,
  observeAgyEntries,
  parseAgyEntries,
  type AgyObservationState,
} from "./transcript.js";

export interface AgyTranscriptLocator extends TranscriptLocator {
  readonly agyRef?: AgentSessionRef;
  readonly agyHost?: AgyPathContext;
}

const AGY_BINARY_NAMES = new Set(["agy", "antigravity", "antigravity-cli"]);
const programName = (value: string | null | undefined): string => (value ?? "").replace(/^.*\//, "").replace(/^-/, "");

/**
 * Identify a live Antigravity CLI TUI process as the pane's foreground group leader.
 * Rejects `agy acp` / non-interactive subcommands and rejects shells/multiplexers.
 */
export function isAgyProcess(proc: PaneProcessInfo): boolean {
  const leaderId = proc.foreground_process_group_id;
  if (!leaderId) return false;
  const leader = proc.foreground_processes.find((candidate) => candidate.pid === leaderId);
  if (!leader) return false;
  const names = [programName(leader.name), programName(leader.argv0), programName(leader.argv?.[0])];
  if (!names.some((name) => AGY_BINARY_NAMES.has(name))) return false;
  // Exclude headless ACP mode from being treated as an interactive backend TUI pane.
  const firstSubcommand = leader.argv?.slice(1).find((arg) => !arg.startsWith("-"));
  if (firstSubcommand === "acp") return false;
  return true;
}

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
}

export function parseAgySnapshot(
  lines: readonly string[],
  namespace: string,
  updatedAt?: string,
): ParsedJsonlSnapshot {
  const entries = parseAgyEntries(lines);
  const { items, timestamps } = mapAgyEntriesToProviderItems(entries, namespace);
  const observed = observeAgyEntries(entries);
  const chainIds = entries.map((entry) => `${entry.stepIndex}:${entry.type}`);
  return {
    items,
    timestamps,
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

export function createAgyIncrementalParser(namespace: string): IncrementalJsonlParser<AgyIncrementalState> {
  return {
    createState: () => ({
      timeline: createAgyTimelineState(namespace),
      observation: createAgyObservationState(),
      chainIds: [],
    }),
    fold(state, newLines, startLineIndex) {
      const entries = parseAgyEntries(newLines, startLineIndex);
      if (!entries.length) return;
      foldAgyTimeline(state.timeline, entries);
      foldAgyObservation(state.observation, entries);
      for (const entry of entries) {
        state.chainIds.push(`${entry.stepIndex}:${entry.type}`);
      }
    },
    chainGeneration: () => 0,
    toSnapshot(state, { updatedAt }) {
      const observed = agyObservationFromState(state.observation);
      const chainIds = [...state.chainIds];
      return {
        items: [...state.timeline.items],
        timestamps: { ...state.timeline.timestamps },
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

  return openJsonlTranscript({
    resolvePath: (signal) => resolveAgyTranscriptPath(ref, host, { requireExists: true, signal }),
    pollMs: options.pollMs,
    parseSnapshot: (lines, { updatedAt }) => parseAgySnapshot(lines, namespace, updatedAt),
    incremental: createAgyIncrementalParser(namespace),
  });
}

type AgyAdapter = HarnessAdapter & {
  resolveTranscript(
    ref: AgentSessionRef | null,
    ctx?: AgyPathContext & { cwd?: string },
  ): Promise<AgyTranscriptLocator | null>;
};

export const agyAdapter: AgyAdapter = {
  id: "agy",
  label: "Antigravity",
  settingKey: "enableAgy",
  nativeKinds: ["agy"],
  appHints: ["antigravity", "antigravity-cli"],
  readPidSessionId: (pid, ctx) => readAgyPidSessionId(pid, ctx),
  pidSessionStrategy: "fg-first",
  muxIntegration: "antigravity-cli",
  binding: "native-ref",
  sessionRefTiming: "lazy",
  turnEvidence: "transcript",
  launch: {
    kind: "agy",
    args: () => [],
  },
  cliVersion: { command: "agy", args: ["--version"] },
  resumeArgs: agyResumeArgs,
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
    ctx?: AgyPathContext & { cwd?: string },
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
    };
  },
  openTranscript: (locator: TranscriptLocator): TranscriptReader => openAgyTranscript(locator as AgyTranscriptLocator),
  inspectInput: async (target) => resolveProcessInputIdentity(target, processInstanceId),
  submitPrompt: async (target, text, { signal, request, delivery }): Promise<PromptDelivery> => {
    const expectation = {
      terminalId: target.terminalId,
      sessionRef: target.ref,
      accepts: (kind: string | null | undefined) => kind === "agy",
    };
    try {
      return classifyPromptDelivery(
        await request(
          "agent.prompt",
          { target: target.paneId, text, ...(delivery === "steer" ? { allowWorking: true } : {}) },
          { signal },
        ),
        undefined,
        expectation,
      );
    } catch (error) {
      return classifyPromptDelivery(undefined, error, expectation);
    }
  },
  interruptKeys: ["esc"],
  promptWhileWorking: "reject",
  supportsSteer: true,
  imagePasteMode: "bracketed-line",
  listCommands: listAgyCommands,
  quotaCache: {
    path: agyQuotaCachePath,
    read: readAgyQuotaCache,
  },
  readQuota: ({ host }) => readAgyQuotaCache(host),
  refreshQuota: (ctx) => refreshAgyQuotaManual({ host: ctx?.host, nowMs: ctx?.nowMs, signal: ctx?.signal }),
  quotaRefreshCooldownMs: 60_000,
  legacyQuotaRefreshRpc: "mux.quota.refresh-agy",
  quotaEmptyHint: "Refresh in Mux → Backends",
  ...createTuiApprovalSupport({ label: "Antigravity", harness: "agy" }),
  isOccupant: isAgyProcess,
  blockedHint: "Antigravity needs attention in its terminal — run: <attach command>",
};
