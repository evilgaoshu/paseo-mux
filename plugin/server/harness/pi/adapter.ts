import { join } from "node:path";
import type { AgentPidSessionContext } from "../../backend/agent-probes.js";
import type { BackendCapabilities, BackendRequestFn } from "../../backend/pane-backend.js";
import { PaneProcessInfoResultSchema, PaneReadResultSchema, type AgentSessionRef, type PaneProcessInfo } from "../../backend/protocol.js";
import { remoteHostOf } from "../../../shared/remote.js";
import { processInstanceId } from "../process-identity.js";
import { createProcessMatcher } from "../kit/process-match.js";
import { createBlockedScreenClassifier } from "../tui-approval-dialog.js";
import type { HarnessAdapter, PaneObservation, TerminalOverlayState } from "../types.js";
import { installPiCompanion, piCompanionDiagnostic, piCompanionInstallStatus } from "./companion-install.js";
import { awaitPiLaunchedInput } from "./launch-input.js";
import { classifyPiSlashInput, listPiCommands } from "./commands.js";
import { hasPiPanelMarker } from "./panel-markers.js";
import { piCatalogCacheKey, piLaunchArgs, readPiCatalog } from "./models.js";
import { findPiForks, type PiForkContext } from "./forks.js";
import { defaultSocketBases, discoverPiSessionRef, inspectPiInput, probePiCompanion, procEnvironSocketBases, type PiInputDeps } from "./input.js";
import {
  checkPiResetInput,
  configurePiPane,
  detectPiScreenDraft,
  inspectPiPaneInput,
  interruptPi,
  isPiOccupantInputModeCompatible,
  piInputMode,
  readPiPaneConfig,
  reloadPiCompanion,
  submitPiInProcessReset,
  submitPiPrompt,
} from "./input-routing.js";
import { createPiPastSessions } from "./past-sessions.js";
import { rewritePiSkillPrompt } from "./skill-expansion.js";
import {
  isOfficialPiRef,
  isSamePiSessionRef,
  normalizePiSessionPath,
  piAgentDir,
  resolvePiSession,
  type PiPathContext,
  type PiSessionRef,
} from "./session-path.js";
import { PI_UNRESOLVED_SESSION_NOTICE, predictPiUnresolvableSessionRef } from "./session-prediction.js";
import { record } from "./transcript.js";
import { openPiTranscript, type PiTranscriptLocator, type PiTranscriptReader } from "./transcript-reader.js";

async function officialForkRefs(pane: PaneObservation, signal?: AbortSignal): Promise<PiSessionRef[]> {
  try {
    const timeout = AbortSignal.timeout(1500);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = record(await pane.request("agent.list", {}, { signal: requestSignal }));
    if (response?.type !== "agent_list" || !Array.isArray(response.agents) || response.agents.length > 4096) return [];
    const refs: PiSessionRef[] = [];
    for (const agent of response.agents) {
      const entry = record(agent);
      const ref = record(entry?.agent_session);
      if (entry?.agent !== "pi" || ref?.kind !== "path" || typeof ref.value !== "string") continue;
      const candidate: PiSessionRef = { kind: "path", value: ref.value, source: String(ref.source), agent: String(ref.agent) };
      if (isOfficialPiRef(candidate)) refs.push(candidate);
    }
    return refs;
  } catch {
    return [];
  }
}

const NODE_NAMES = new Set(["node", "nodejs"]);
const PI_BINARY_NAMES = new Set(["pi"]);
/** An installed `pi` link, or the package's CLI entry point (excluding `@oh-my-pi/pi-coding-agent`, which is `omp`). */
const PI_ENTRY = /(?:^|\/)(?:pi|(?<!@oh-my-pi\/)pi-coding-agent\/dist\/(?:bundle\/)?cli\.js)$/;
const PI_EXCLUDED_ARGV_TOKENS = new Set(["--mode"]);

/**
 * Pi 1.7.0 is a Node script that titles itself `pi`: macOS then reports name `node` with argv0 `pi`, Linux name `pi`.
 * Before the title is set it is `node <pi entry point>`. Only the foreground group leader counts, and the companion
 * handshake still has to prove the session before anything is sent.
 */
export const isPiProcess: (info: PaneProcessInfo) => boolean = createProcessMatcher({
  basenameStyle: "slash-only",
  binaryNames: PI_BINARY_NAMES,
  directNameMatch: "argv0-or-fallback-name",
  normalizeProcName: false,
  interpreter: {
    names: NODE_NAMES,
    scriptPattern: PI_ENTRY,
    excludedArgvTokens: PI_EXCLUDED_ARGV_TOKENS,
  },
});

/** The backend reports a path first; an id is passed whole. Anything Pi could read as a flag or a short prefix is refused. */
function resumeArgs(ref: AgentSessionRef): string[] {
  const value = ref.kind === "path" ? normalizePiSessionPath(ref.value) : /^[A-Za-z0-9][A-Za-z0-9._-]{7,}$/.test(ref.value) ? ref.value : undefined;
  if (!value) throw new Error("Pi's saved session reference can't be resumed safely; nothing was changed.");
  return ["--session", value];
}

const LIVE_LEAF_TTL_MS = 1500;

/** The live leaf of the pane's Pi, only after process, session and companion identity all check out. */
async function paneLeaf(pane: PaneObservation, ref: AgentSessionRef): Promise<string | null | undefined> {
  try {
    const paneId = pane.paneId();
    if (!paneId) return undefined;
    const signal = AbortSignal.any([pane.signal, AbortSignal.timeout(1500)]);
    const info = PaneProcessInfoResultSchema.parse(await pane.request("pane.process_info", { pane_id: paneId }, { signal })).process_info;
    if (!info.foreground_process_group_id || !isPiProcess(info)) return undefined;
    return (await inspectPiInput(info.foreground_process_group_id, ref, signal)).leafId;
  } catch {
    return undefined;
  }
}

/** Bounds live-leaf handshakes to at most once per TTL and coalesces concurrent snapshot reads. */
function cachedPaneLeaf(pane: PaneObservation, ref: AgentSessionRef, ttlMs: number = LIVE_LEAF_TTL_MS): () => Promise<string | null | undefined> {
  let cachedAt = -Infinity;
  let cachedValue: string | null | undefined;
  let inflight: Promise<string | null | undefined> | null = null;
  return () => {
    if (Date.now() - cachedAt < ttlMs) return Promise.resolve(cachedValue);
    if (inflight) return inflight;
    inflight = paneLeaf(pane, ref).then((value) => {
      cachedValue = value;
      cachedAt = Date.now();
      return value;
    }).finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

/**
 * Inspect whether Pi is currently showing an interactive terminal overlay/panel.
 *
 * When a local Pi companion is reachable:
 * - `dialogActive: true` is authoritative for extension-created dialogs -> `"open"`.
 * - `dialogActive: false` does not cover Pi's built-in `showSelector` panels (`/settings`, `/model`,
 *   `/thinking`, `/resume`, etc.), because Pi's extension API does not emit `ui_prompt_start` or
 *   expose `activeSelectorToken` for built-in selectors. Read the visible screen and return `"open"`
 *   when `hasPiPanelMarker` matches; any failed or unparseable read keeps the companion's `"closed"`.
 *
 * When no companion is reachable (remote panes or degraded fallback), fall back to `pane.read` +
 * `hasPiPanelMarker` / `detectPiScreenDraft`.
 */
export async function inspectPiTerminalOverlay(
  target: { paneId: string; terminalId: string; pid?: number },
  ctx: {
    request: BackendRequestFn;
    signal: AbortSignal;
    capabilities?: (paneId?: string) => BackendCapabilities;
  },
  opts?: { inputDeps?: PiInputDeps },
): Promise<TerminalOverlayState> {
  if (ctx.signal.aborted) return "unknown";
  const isRemote = [target.terminalId, target.paneId].some((id) => remoteHostOf(id) !== null);
  let companionClosed = false;
  if (!isRemote && typeof target.pid === "number" && Number.isSafeInteger(target.pid) && target.pid > 0) {
    const probe = await probePiCompanion(target.pid, null, ctx.signal, opts?.inputDeps);
    if (ctx.signal.aborted) return "unknown";
    if (probe.reachable && typeof probe.dialogActive === "boolean") {
      if (probe.dialogActive) return "open";
      companionClosed = true;
    }
  }
  try {
    const raw = await ctx.request(
      "pane.read",
      { pane_id: target.paneId, source: "visible", lines: 25, strip_ansi: true },
      { signal: ctx.signal },
    );
    if (ctx.signal.aborted) return "unknown";
    const parsed = PaneReadResultSchema.safeParse(raw);
    if (!parsed.success) return companionClosed ? "closed" : "unknown";
    if (hasPiPanelMarker(parsed.data.read.text)) return "open";
    if (companionClosed) return "closed";
    const screenState = detectPiScreenDraft(parsed.data.read.text);
    return screenState === "empty" || screenState === "draft" ? "closed" : "unknown";
  } catch {
    if (ctx.signal.aborted) return "unknown";
    return companionClosed ? "closed" : "unknown";
  }
}

type PiAdapter = HarnessAdapter & {
  matches(agent: { agent?: string | null }): boolean;
  resolveTranscript(ref: PiSessionRef | null, context: PiPathContext & { pane?: PaneObservation }): Promise<PiTranscriptLocator | null>;
  openTranscript(locator: PiTranscriptLocator): PiTranscriptReader;
  findForks(locator: PiTranscriptLocator, signal?: AbortSignal): ReturnType<typeof findPiForks>;
  detectFork(locator: PiTranscriptLocator, signal?: AbortSignal, context?: PiForkContext): ReturnType<typeof findPiForks>;
};

const readPiPidSessionRef = (pid: number, ctx?: AgentPidSessionContext): Promise<AgentSessionRef | null> =>
  discoverPiSessionRef(
    pid,
    undefined,
    ctx?.env
      ? {
          socketBases: [...new Set([...defaultSocketBases(ctx.env), ...defaultSocketBases()])],
          ...(process.platform === "linux" ? { processSocketBases: (targetPid: number) => procEnvironSocketBases(targetPid) } : {}),
          processIdentity: processInstanceId,
        }
      : undefined,
  );

export const piAdapter: PiAdapter = {
  id: "pi",
  label: "Pi",
  settingKey: "enablePi",
  icon: "assets/pi-mux.svg",
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  installation: { installUrl: "https://github.com/earendil-works/pi" },
  nativeKinds: ["pi"],
  readPidSessionRef: readPiPidSessionRef,
  muxIntegration: "pi",
  matches: (agent) => agent.agent === "pi",
  sessionRefTiming: "lazy",
  sameSessionRef: isSamePiSessionRef,
  // `/new` always names another session; no name means neither the companion nor the backend could tell.
  unreportedSessionRefIsUnknown: true,
  unresolvedSessionNotice: PI_UNRESOLVED_SESSION_NOTICE,
  predictUnresolvableSessionRef: predictPiUnresolvableSessionRef,
  turnEvidence: "transcript",
  // Heads are entry ids from an append-only session file, checked for collisions when issued.
  durableChainHead: true,
  sessionRoots: ({ home, env }) => [join(piAgentDir({ cwd: home, env, home }), "sessions")],
  resolveSessionFile: async (ref, ctx) =>
    ref.kind === "path" ? ref.value : (await resolvePiSession(ref, ctx))?.path ?? null,
  launch: { kind: "pi", args: piLaunchArgs },
  readCatalog: (ctx) => readPiCatalog({ cwd: ctx?.cwd, host: ctx?.host }),
  inProcessResetCommand: "/new",
  checkResetInput: checkPiResetInput,
  submitInProcessReset: submitPiInProcessReset,
  cliVersion: { command: "pi", args: ["--version"], verifiedBaseline: "1.8.0" },
  getCatalogCacheKey: (options) => piCatalogCacheKey(options),
  nativeSessionKey: (ref: AgentSessionRef) => ref.kind === "path" ? normalizePiSessionPath(ref.value) ?? ref.value : ref.value,
  async resolveTranscript(ref: PiSessionRef | null, context: PiPathContext & { pane?: PaneObservation }) {
    const { pane, ...pathContext } = context;
    const signal = pathContext.signal ?? pane?.signal;
    const located = await resolvePiSession(ref, { ...pathContext, signal });
    return located ? { ...located, pane, pathContext, ...(pane && ref ? { ref: { kind: ref.kind, value: ref.value } } : {}) } : null;
  },
  openTranscript(locator: PiTranscriptLocator): PiTranscriptReader {
    const { pane, ref } = locator;
    return openPiTranscript(locator, pane && ref ? { liveLeaf: cachedPaneLeaf(pane, ref) } : {});
  },
  detectFork: findPiForks,
  async findForks(locator: PiTranscriptLocator, signal?: AbortSignal) {
    const context = locator.pathContext;
    const effectiveSignal = signal ?? locator.pane?.signal;
    const officialRefs = context && locator.pane ? await officialForkRefs(locator.pane, effectiveSignal) : undefined;
    return findPiForks(locator, effectiveSignal, context ? { ...context, officialRefs } : undefined);
  },
  isOccupant: isPiProcess,
  inspectInput: inspectPiPaneInput,
  submitPrompt: submitPiPrompt,
  interrupt: interruptPi,
  readConfig: readPiPaneConfig,
  configure: configurePiPane,
  listCommands: listPiCommands,
  classifySlashInput: classifyPiSlashInput,
  rewritePrompt: rewritePiSkillPrompt,
  detectTerminalPanelMarker: hasPiPanelMarker,
  classifyBlockedScreen: createBlockedScreenClassifier(),
  inspectTerminalOverlay: inspectPiTerminalOverlay,
  resumeArgs,
  pastSessions: createPiPastSessions(readPiPidSessionRef),
  inputReachable: piInputMode,
  isOccupantInputModeCompatible: isPiOccupantInputModeCompatible,
  inputCompanionStatus: () => piCompanionDiagnostic(),
  awaitLaunchedInput: (pid, signal) => awaitPiLaunchedInput(pid, signal),
  companionStatus: (ctx) => piCompanionInstallStatus(ctx?.env, ctx?.home),
  installCompanion: (ctx, { replace }) => installPiCompanion({ replace, env: ctx?.env, home: ctx?.home }),
  reloadCompanion: (target, ctx) => reloadPiCompanion(target, ctx),
  // Stop goes through `interrupt`; companion uses Pi's abort(), degraded backend fallback sends Esc.
  interruptKeys: [],
  promptWhileWorking: "reject",
  supportsSteer: true,
  steerEditHint: "Option+Up in terminal to edit queued messages",
  blockedHint: "Pi needs attention in its terminal.",
};
