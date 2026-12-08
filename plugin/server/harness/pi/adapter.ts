import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { PaneProcessInfoResultSchema, PaneReadResultSchema, type AgentSessionRef, type PaneProcessInfo } from "../../backend/protocol.js";
import type { BackendRequestFn } from "../../backend/pane-backend.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { remoteHostOf } from "../../../shared/remote.js";
import { processInstanceId } from "../process-identity.js";
import type { HarnessAdapter, InputMode, PaneObservation, PromptDelivery, TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "../types.js";
import { installPiCompanion, piCompanionDiagnostic, piCompanionInstallStatus } from "./companion-install.js";
import { listPiCommands } from "./commands.js";
import { findPiForks, type PiForkContext } from "./forks.js";
import { abortPi, configurePi, inspectPiInput, piInputReachable, readPiConfig, steerPiInput, submitPiInput } from "./input.js";
import {
  MAX_PI_HEADER_BYTES,
  MAX_PI_TRANSCRIPT_BYTES,
  isOfficialPiRef,
  normalizePiSessionPath,
  openSafePiFile,
  piAgentDir,
  resolvePiSession,
  safePathState,
  type PiPathContext,
  type PiSessionRef,
} from "./session-path.js";
import { mapPiBranchToProviderItems } from "./to-provider-items.js";
import { activePiBranch, MAX_PI_ENTRIES, observePiBranch, parsePiTranscript, piTitle, record, type PiUsageEstimate } from "./transcript.js";

export interface PiTranscriptLocator extends TranscriptLocator {
  /** The bound native ref, for the live-leaf handshake. */
  ref?: AgentSessionRef;
  expectedSessionId?: string;
  pathContext?: PiPathContext;
}

export interface PiTranscriptSnapshot extends TranscriptSnapshot {
  piUsage?: PiUsageEstimate;
}

export interface PiTranscriptReader extends TranscriptReader {
  snapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot>;
}

interface SnapshotRevision {
  identity: string;
  sessionId: string;
  entryDigests: readonly string[];
}
const revisions = new WeakMap<TranscriptSnapshot, SnapshotRevision>();

/**
 * File times come from a coarse kernel clock, so a same-length rewrite in the same tick as our read leaves size, mtime and
 * ctime unchanged and the revision would match a stale cache entry. Like git's "racily clean" check, a file modified this
 * close to the read (or apparently in the future) is never served from cache; it is re-read until its mtime is older.
 */
const RACY_REVISION_MS = 2000;
function isRacy(mtimeIso: string): boolean {
  const mtime = Date.parse(mtimeIso);
  return !Number.isFinite(mtime) || Date.now() - mtime < RACY_REVISION_MS;
}

function emptySnapshot(turnState: "idle" | "unknown", updatedAt?: string): PiTranscriptSnapshot {
  return {
    items: [], timestamps: {}, chainHead: null, chainIds: [], turnState, updatedAt,
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

const EMPTY_IDLE_SNAPSHOT = emptySnapshot("idle");

/**
 * `liveLeaf` supplies the identity-verified in-memory leaf (null = an empty live branch). It is asked after the file
 * size is sampled; a leaf the file does not hold yet falls back to the last persisted entry.
 */
export function openPiTranscript(locator: PiTranscriptLocator, options: {
  liveLeaf?: () => string | null | undefined | Promise<string | null | undefined>;
} = {}): PiTranscriptReader {
  const path = normalizePiSessionPath(locator.path);
  const listeners = new Set<() => void>();
  let closed = false;
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  let observedStatKey: string | null = null;
  let polling = false;
  let cached: { fileRevision: string; leaf: string | null | undefined; snapshot: PiTranscriptSnapshot; racy: boolean } | undefined;

  function notify() {
    for (const listener of listeners) listener();
  }

  async function pollStatAndNotify(): Promise<void> {
    if (closed || !listeners.size || polling || !path) return;
    polling = true;
    try {
      const st = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        return undefined;
      });
      if (closed || !listeners.size || st === undefined) return;
      const key = st && st.isFile()
        ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
        : "missing";
      if (observedStatKey === null) {
        observedStatKey = key;
        if (key !== "missing") notify();
        return;
      }
      if (key !== observedStatKey) {
        observedStatKey = key;
        notify();
      }
    } finally {
      polling = false;
    }
  }

  function ensureWatcher() {
    if (!path || watcher || closed) return;
    try {
      const handle = watch(dirname(path), { persistent: false }, (_event, name) => {
        if (!name || name.toString() === basename(path)) notify();
      });
      handle.on("error", () => {
        handle.close();
        if (watcher === handle) watcher = undefined;
      });
      watcher = handle;
    } catch {
      // The interval also observes first creation and directory replacement.
    }
  }

  function stopWatching() {
    watcher?.close();
    watcher = undefined;
    clearInterval(timer);
    timer = undefined;
  }

  async function snapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot> {
    signal?.throwIfAborted();
    if (closed) throw new Error("Pi transcript reader is closed");
    if (!path) return emptySnapshot("unknown");
    const opened = await openSafePiFile(path, MAX_PI_TRANSCRIPT_BYTES).catch(() => undefined);
    if (!opened) {
      cached = undefined;
      const state = await safePathState(path, "file");
      // An unusable file that still exists (oversized, symlinked ancestor) keeps the poll's own stat key; marking it
      // "missing" would make every poll tick look like a change and re-notify forever.
      if (state === "missing") observedStatKey = "missing";
      signal?.throwIfAborted();
      return state === "missing" ? EMPTY_IDLE_SNAPSHOT : emptySnapshot("unknown");
    }
    const { file, size, identity, updatedAt, revision: fileRevision } = opened;
    observedStatKey = fileRevision;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error("Pi transcript reader is closed");
      const leaf = await options.liveLeaf?.();
      if (cached?.fileRevision === fileRevision && cached.leaf === leaf && !cached.racy) return cached.snapshot;
      // Read at most the size sampled at open. Concurrent appends are read on the next snapshot.
      const bytes = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      signal?.throwIfAborted();
      if (closed) throw new Error("Pi transcript reader is closed");
      if (offset !== size) return emptySnapshot("unknown", updatedAt);
      const headerEnd = bytes.indexOf(10);
      if (headerEnd >= MAX_PI_HEADER_BYTES || (headerEnd < 0 && size >= MAX_PI_HEADER_BYTES)) {
        return emptySnapshot("unknown", updatedAt);
      }
      if (headerEnd < 0) return emptySnapshot("idle", updatedAt);
      const lines: string[] = [];
      for (let start = 0, end = headerEnd; end >= 0; end = bytes.indexOf(10, start)) {
        if (lines.length >= MAX_PI_ENTRIES + 1) return emptySnapshot("unknown", updatedAt);
        lines.push(bytes.toString("utf8", start, end));
        start = end + 1;
      }
      const transcript = parsePiTranscript(lines);
      if (!transcript || (locator.expectedSessionId && transcript.header.id !== locator.expectedSessionId)) {
        return emptySnapshot("unknown", updatedAt);
      }
      const persisted = typeof leaf === "string" && !transcript.entries.some((entry) => entry.id === leaf) ? undefined : leaf;
      const branch = activePiBranch(transcript.entries, persisted);
      if (!branch) return emptySnapshot("unknown", updatedAt);
      const { items, timestamps } = mapPiBranchToProviderItems(branch, `pi:${locator.nativeSessionKey}`);
      const chainIds = branch.map((entry) => entry.id);
      const revision: SnapshotRevision = {
        identity,
        sessionId: transcript.header.id,
        entryDigests: branch.map((entry) => createHash("sha256").update(lines[entry.lineIndex]).digest("base64")),
      };
      const title = piTitle(transcript.entries);
      const earlier = cached && cached.fileRevision === fileRevision && cached.leaf === leaf
        ? revisions.get(cached.snapshot)
        : undefined;
      if (
        earlier &&
        earlier.identity === revision.identity &&
        earlier.sessionId === revision.sessionId &&
        cached!.snapshot.title === title &&
        earlier.entryDigests.length === revision.entryDigests.length &&
        earlier.entryDigests.every((digest, index) => revision.entryDigests[index] === digest)
      ) {
        cached = { fileRevision, leaf, snapshot: cached!.snapshot, racy: isRacy(updatedAt) };
        return cached.snapshot;
      }
      const observed = observePiBranch(branch);
      const result: PiTranscriptSnapshot = {
        items,
        timestamps,
        title,
        updatedAt,
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        model: observed.model,
        thinkingLevel: observed.thinkingLevel,
        turnState: observed.turnState,
        lastTurnEnd: observed.lastTurnEnd,
        lastTurnEndId: observed.lastTurnEndId,
        ...(observed.transcriptUsage ? { usage: observed.transcriptUsage } : {}),
        piUsage: observed.usage,
        extendsPrevious(previous) {
          if (previous.chainIds.length === 0) return true;
          const earlier = revisions.get(previous);
          return earlier?.identity === revision.identity && earlier.sessionId === revision.sessionId &&
            earlier.entryDigests.every((digest, index) => revision.entryDigests[index] === digest);
        },
      };
      revisions.set(result, revision);
      cached = { fileRevision, leaf, snapshot: result, racy: isRacy(updatedAt) };
      return result;
    } finally {
      await file.close();
    }
  }

  return {
    snapshot,
    subscribe(listener) {
      if (closed) throw new Error("Pi transcript reader is closed");
      listeners.add(listener);
      if (!timer) {
        ensureWatcher();
        timer = setInterval(() => {
          const hadWatcher = Boolean(watcher);
          ensureWatcher();
          if (!hadWatcher && watcher) {
            notify();
            return;
          }
          void pollStatAndNotify();
        }, 2000);
        timer.unref();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopWatching();
      };
    },
    close() {
      closed = true;
      cached = undefined;
      observedStatKey = null;
      listeners.clear();
      stopWatching();
    },
  };
}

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
/** An installed `pi` link, or the package's CLI entry point. */
const PI_ENTRY = /(?:^|\/)(?:pi|pi-coding-agent\/dist\/(?:bundle\/)?cli\.js)$/;
const baseName = (value: string) => value.slice(value.lastIndexOf("/") + 1);

/**
 * Pi 1.7.0 is a Node script that titles itself `pi`: macOS then reports name `node` with argv0 `pi`, Linux name `pi`.
 * Before the title is set it is `node <pi entry point>`. Only the foreground group leader counts, and the companion
 * handshake still has to prove the session before anything is sent.
 */
export function isPiProcess(info: PaneProcessInfo): boolean {
  const leader = info.foreground_process_group_id;
  if (!leader) return false;
  return info.foreground_processes.some((process) => {
    if (process.pid !== leader) return false;
    const argv0 = baseName(process.argv0 || process.argv?.[0] || "");
    if (argv0 === "pi" || (process.name === "pi" && !argv0)) return true;
    if (!NODE_NAMES.has(argv0 || process.name)) return false;
    // The script is the first argument that is not a Node option; RPC mode is never a pane's TUI.
    const script = process.argv?.slice(1).find((arg) => !arg.startsWith("-"));
    return script !== undefined && PI_ENTRY.test(script) && !process.argv?.includes("--mode");
  });
}

const BACKEND_INSTANCE_PREFIX = "backend:";

/**
 * `herdr-core` (`hc:`), `tmux` (`tmux:`), and `rex` (`rex:`) panes can fall back to degraded backend prompt
 * delivery when the Pi input companion is not active (without companion draft/dialog guards or live configure).
 */
function isBackendFallbackPane(id: string | undefined): boolean {
  return Boolean(id && (id.startsWith("hc:") || id.startsWith("tmux:") || id.startsWith("rex:")));
}

/**
 * A pane on another machine (`hc:<machine>/…`, `rex:<host>/…`). Its Pi companion socket, if any, lives on that machine, so a
 * local socket probe with its pid is meaningless (and could hit an unrelated local Pi); input always goes through the backend.
 */
function isRemotePane(pane: { paneId?: string; terminalId?: string } | undefined): boolean {
  return [pane?.terminalId, pane?.paneId].some((id) => id !== undefined && remoteHostOf(id) !== null);
}

function isBackendInstance(instanceId: string | undefined): boolean {
  return Boolean(instanceId && instanceId.startsWith(BACKEND_INSTANCE_PREFIX));
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

const PI_EDITOR_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const CURSOR_ONLY_RE = /^[█▏▎▍▌▋▊▉\s]*$/;
const EMPTY_PROMPT_RE = /^(?:pi>|[❯›>])\s*[█▏▎▍▌▋▊▉\s]*$/;
const DRAFT_PROMPT_RE = /^(?:pi>|[❯›])\s+\S/;

/**
 * Best-effort draft check over a visible Pi TUI screen when running in degraded backend fallback
 * (without the Pi input companion). Returns `"draft"` when unsent text is visible in Pi's editor
 * box or prompt line, `"empty"` when the editor box is clearly empty, or `"unknown"` otherwise.
 */
export function detectPiScreenDraft(screenText: string): "draft" | "empty" | "unknown" {
  const rawLines = stripAnsi(screenText).split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return "unknown";

  const tailStart = Math.max(0, rawLines.length - 25);
  const ruleIndices: number[] = [];
  for (let i = tailStart; i < rawLines.length; i++) {
    if (PI_EDITOR_RULE_RE.test(rawLines[i]!.trim())) {
      ruleIndices.push(i);
    }
  }
  if (ruleIndices.length >= 2) {
    const bottomIdx = ruleIndices[ruleIndices.length - 1]!;
    const topIdx = ruleIndices[ruleIndices.length - 2]!;
    // No limit on lines below the box: Pi draws slash/@file autocomplete under the editor, above the footer.
    if (bottomIdx - topIdx >= 2 && bottomIdx - topIdx <= 16) {
      const interior = rawLines.slice(topIdx + 1, bottomIdx);
      const hasDraft = interior.some((line) => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !CURSOR_ONLY_RE.test(trimmed) && !EMPTY_PROMPT_RE.test(trimmed);
      });
      return hasDraft ? "draft" : "empty";
    }
  }

  const lastLine = rawLines[rawLines.length - 1]!.trim();
  if (DRAFT_PROMPT_RE.test(lastLine)) return "draft";
  if (EMPTY_PROMPT_RE.test(lastLine)) return "empty";
  return "unknown";
}

async function checkFallbackScreenDraft(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<"draft" | "empty" | "unknown"> {
  if (signal.aborted) return "unknown";
  try {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    const parsed = PaneReadResultSchema.safeParse(
      await request("pane.read", { pane_id: paneId, source: "visible", lines: 25, strip_ansi: true }, { signal: readSignal }),
    );
    if (!parsed.success) return "unknown";
    return detectPiScreenDraft(parsed.data.read.text);
  } catch {
    return "unknown";
  }
}

function requireRef(ref: AgentSessionRef | null): AgentSessionRef {
  if (!ref) throw new Error("Pi requires a native session ref.");
  return ref;
}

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

type PiAdapter = HarnessAdapter & {
  matches(agent: { agent?: string | null }): boolean;
  resolveTranscript(ref: PiSessionRef | null, context: PiPathContext & { pane?: PaneObservation }): Promise<PiTranscriptLocator | null>;
  openTranscript(locator: PiTranscriptLocator): PiTranscriptReader;
  findForks(locator: PiTranscriptLocator, signal?: AbortSignal): ReturnType<typeof findPiForks>;
  detectFork(locator: PiTranscriptLocator, signal?: AbortSignal, context?: PiForkContext): ReturnType<typeof findPiForks>;
};

export const piAdapter: PiAdapter = {
  id: "pi",
  label: "Pi",
  settingKey: "enablePi",
  icon: "assets/pi-mux.svg",
  nativeKinds: ["pi"],
  muxIntegration: "pi",
  matches: (agent) => agent.agent === "pi",
  binding: "native-ref",
  turnEvidence: "transcript",
  sessionRoots: ({ home, env }) => [join(piAgentDir({ cwd: home, env, home }), "sessions")],
  launch: {
    kind: "pi",
    args: (config: ProviderSessionConfig): string[] => {
      const args: string[] = [];
      if (config.model) args.push("--model", config.model);
      if (config.thinkingOption) args.push("--thinking", config.thinkingOption);
      return args;
    },
  },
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
  inspectInput: async ({ pid, ref, pane, processIdentity }, signal) => {
    const paneId = pane?.paneId ?? pane?.terminalId;
    const isRemote = processIdentity?.remote === true || isRemotePane(pane);
    if (isRemote) {
      // Never read local /proc, ps, or local companion socket with a remote pid (#16).
      if (processIdentity) {
        if (!processIdentity.supported || !processIdentity.instanceId || processIdentity.pid !== pid) {
          throw new Error(processIdentity.reason ?? "Remote Pi pane cannot be validated without remote process identity");
        }
        if (!isBackendFallbackPane(paneId)) {
          throw new Error("Remote Pi pane requires a local input companion, which is unavailable on remote hosts");
        }
        return {
          pid,
          instanceId: `${BACKEND_INSTANCE_PREFIX}${processIdentity.instanceId}`,
          degraded: {
            title: "Remote Pi uses backend input",
            description:
              "This Pi runs on another machine, so Paseo delivers prompts through the backend instead of the Pi input companion. " +
              "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo.",
          },
        };
      }
      if (!isBackendFallbackPane(paneId)) {
        throw new Error("Remote Pi pane requires a local input companion, which is unavailable on remote hosts");
      }
      const host = remoteHostOf(pane?.terminalId ?? "") ?? remoteHostOf(pane?.paneId ?? "");
      return {
        pid,
        instanceId: `${BACKEND_INSTANCE_PREFIX}remote:${host}:${pid}`,
        degraded: {
          title: "Remote Pi uses backend input",
          description:
            "This Pi runs on another machine, so Paseo delivers prompts through the backend instead of the Pi input companion. " +
            "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo.",
        },
      };
    }
    if (isBackendFallbackPane(paneId) && !(await piInputReachable(pid))) {
      const localInstanceId =
        processIdentity?.supported && !processIdentity.remote && processIdentity.instanceId && processIdentity.pid === pid
          ? processIdentity.instanceId
          : await processInstanceId(pid);
      return {
        pid,
        instanceId: `${BACKEND_INSTANCE_PREFIX}${localInstanceId}`,
        degraded: {
          title: "Pi input companion is not active (degraded fallback)",
          description:
            "This Pi process is using degraded backend keystroke delivery because the Pi input companion is not connected. " +
            "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo. " +
            "Ensure the companion is installed, run /reload in a Pi TUI inside herdr-core, Rex, or tmux (or restart it), and reopen this chat from the Mux screen.",
        },
      };
    }
    const { instanceId } = await inspectPiInput(pid, requireRef(ref), signal);
    return { pid, instanceId };
  },
  submitPrompt: async (target, text, { signal, request, delivery }): Promise<PromptDelivery> => {
    if (
      isBackendInstance(target.instanceId) ||
      (isBackendFallbackPane(target.paneId) && (isRemotePane(target) || !(await piInputReachable(target.pid))))
    ) {
      const draftCheck = await checkFallbackScreenDraft(request, target.paneId, signal);
      if (draftCheck === "draft") {
        return {
          type: "rejected",
          message:
            "Pi appears to have an unsent draft in its terminal editor (degraded backend fallback without the Pi input companion). " +
            "Send or clear the draft in the terminal, or reload Pi with the input companion so Paseo can protect drafts automatically.",
        };
      }
      const expectation = {
        terminalId: target.terminalId,
        sessionRef: target.ref,
        accepts: (kind: string | null | undefined) => kind === "pi",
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
    }
    if (delivery === "steer") {
      return steerPiInput(target.pid, requireRef(target.ref), target.instanceId, text, signal);
    }
    return submitPiInput(target.pid, requireRef(target.ref), target.instanceId, text, signal);
  },
  interrupt: async ({ pid, ref, instanceId }, signal) => {
    if (isBackendInstance(instanceId)) {
      return { type: "fallback", keys: ["esc"] };
    }
    return abortPi(pid, requireRef(ref), instanceId, signal);
  },
  readConfig: ({ pid, ref, instanceId }, signal) => {
    if (isBackendInstance(instanceId)) {
      return Promise.reject(new Error("Pi input companion is not active for this process (degraded backend fallback)."));
    }
    return readPiConfig(pid, ref, instanceId, signal);
  },
  configure: async ({ pid, ref, instanceId }, changes, signal) => {
    if (isBackendInstance(instanceId)) {
      const installed = await piCompanionInstallStatus().then((status) => status.state === "current", () => false);
      return {
        type: "rejected",
        code: "companion_unavailable",
        message: installed
          ? "The Pi input companion is installed but not active for this Pi process (degraded backend fallback). Run /reload in Pi (or restart Pi in a herdr-core, Rex, or tmux pane with HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE set), then reopen this chat from the Mux screen to change model or thinking level."
          : "Changing model or thinking level requires the Pi input companion (currently in degraded backend fallback). Install or update it via the Mux screen or Settings → Plugins → Mux, run /reload in a Pi TUI started inside herdr-core, Rex, or tmux (HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE), then reopen this chat from the Mux screen.",
      };
    }
    return configurePi(pid, ref, instanceId, changes, signal);
  },
  listCommands: listPiCommands,
  resumeArgs,
  inputReachable: async (pid: number, pane?: { paneId: string; terminalId: string }): Promise<InputMode | null> => {
    // Remote: the local daemon can't see the remote companion, and local remedies (install, /reload) can't change it.
    if (isRemotePane(pane)) return null;
    if (await piInputReachable(pid)) return "companion";
    if (isBackendFallbackPane(pane?.paneId ?? pane?.terminalId)) return "degraded";
    return "readonly";
  },
  inputCompanionStatus: () => piCompanionDiagnostic(),
  companionStatus: (ctx) => piCompanionInstallStatus(ctx?.env, ctx?.home),
  installCompanion: (ctx, { replace }) => installPiCompanion({ replace, env: ctx?.env, home: ctx?.home }),
  // Stop goes through `interrupt`; companion uses Pi's abort(), degraded backend fallback sends Esc.
  interruptKeys: [],
  promptWhileWorking: "reject",
  supportsSteer: true,
  blockedHint: "Pi needs attention in its terminal.",
};
