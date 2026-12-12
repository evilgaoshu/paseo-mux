import { createHash } from "node:crypto";
import { lstat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { PaneProcessInfoResultSchema, PaneReadResultSchema, type AgentSessionRef, type PaneProcessInfo } from "../../backend/protocol.js";
import type { BackendRequestFn } from "../../backend/pane-backend.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { COMPANION_INSTALL_STEP } from "../../../shared/companion.js";
import { remoteHostOf } from "../../../shared/remote.js";
import { processInstanceId } from "../process-identity.js";
import { createProcessMatcher } from "../kit/process-match.js";
import { StatWatch, type StatPollResult, type StatWatchOptions } from "../../stat-watch.js";
import {
  InputValidationFreezeError,
  type HarnessAdapter,
  type InputMode,
  type PaneObservation,
  type PromptDelivery,
  type TranscriptLocator,
  type TranscriptReader,
  type TranscriptSnapshot,
  type TranscriptUnreadableReason,
} from "../types.js";
import { installPiCompanion, piCompanionDiagnostic, piCompanionInstallStatus } from "./companion-install.js";
import { listPiCommands } from "./commands.js";
import { findPiForks, type PiForkContext } from "./forks.js";
import { abortPi, configurePi, defaultSocketBases, discoverPiSessionRef, inspectPiInput, piInputReachable, probePiCompanion, procEnvironSocketBases, readPiConfig, steerPiInput, submitPiInput, type PiCompanionProbe } from "./input.js";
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
import { createPiTimelineState, foldPiTimeline, type PiTimelineState } from "./to-provider-items.js";
import {
  activePiBranchFromMap,
  MAX_PI_ENTRIES,
  observePiBranch,
  parsePiEntryLine,
  parsePiHeader,
  piEntryTitleUpdate,
  record,
  type PiEntry,
  type PiSessionHeader,
  type PiUsageEstimate,
} from "./transcript.js";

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

function emptySnapshot(
  turnState: "idle" | "unknown",
  updatedAt?: string,
  unreadable?: TranscriptUnreadableReason,
): PiTranscriptSnapshot {
  return {
    items: [], timestamps: {}, chainHead: null, chainIds: [], turnState, updatedAt,
    ...(unreadable ? { unreadable } : {}),
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

/** A chunk read that failed because the file is past the reader's caps (not a transient or corrupt read). */
function oversizedStatus(status: PiChunkReadResult["status"]): TranscriptUnreadableReason | undefined {
  return status === "too_many_lines" || status === "header_too_large" ? "oversized" : undefined;
}

/** Why an existing transcript could not be opened: unsafe path, past the byte cap, or (undefined) a transient failure. */
async function unopenableReason(path: string, state: "present" | "unsafe"): Promise<TranscriptUnreadableReason | undefined> {
  if (state === "unsafe") return "unsafe";
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isFile() && stat.size > MAX_PI_TRANSCRIPT_BYTES ? "oversized" : undefined;
}

const EMPTY_IDLE_SNAPSHOT = emptySnapshot("idle");
const PI_READ_CHUNK_BYTES = 64 * 1024;
const PI_TAIL_VERIFY_BYTES = 64;
const NEWLINE_BUF = Buffer.from([10]);

interface PiIncrementalReadState {
  identity: string;
  offset: number;
  headerBytes: Buffer;
  tailBytes: Buffer;
  partial: Buffer;
  lineCount: number;
  header: PiSessionHeader;
  entries: PiEntry[];
  byId: Map<string, PiEntry>;
  lineDigests: Map<number, string>;
  title: string | undefined;
  invalid: boolean;
  /** Set with `invalid` when the file grew past the entry cap, so every later poll reports it as oversized. */
  invalidReason?: TranscriptUnreadableReason;
  branchCache?: {
    branchIds: string[];
    timeline: PiTimelineState;
  };
}

type PiChunkReadResult =
  | { status: "short_read" }
  | { status: "header_too_large" }
  | { status: "header_incomplete" }
  | { status: "too_many_lines" }
  | {
      status: "ok";
      offset: number;
      headerBytes?: Buffer;
      headerLine?: string;
      newLines: string[];
      startLineIndex: number;
      lineCount: number;
      partial: Buffer;
      tailBytes: Buffer;
    };

function appendTailWindow(previous: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= PI_TAIL_VERIFY_BYTES) {
    return Buffer.from(chunk.subarray(chunk.length - PI_TAIL_VERIFY_BYTES));
  }
  const combined = previous.length ? Buffer.concat([previous, chunk]) : chunk;
  return combined.length > PI_TAIL_VERIFY_BYTES
    ? Buffer.from(combined.subarray(combined.length - PI_TAIL_VERIFY_BYTES))
    : Buffer.from(combined);
}

async function readPiChunks(
  file: FileHandle,
  startOffset: number,
  endOffset: number,
  initialPartial: Buffer,
  initialLineCount: number,
  initialTailBytes: Buffer,
  signal?: AbortSignal,
): Promise<PiChunkReadResult> {
  const maxTotalLines = MAX_PI_ENTRIES + 1;
  let pos = startOffset;
  let partial = initialPartial;
  let lineCount = initialLineCount;
  let tailBytes = initialTailBytes;
  let headerBytes: Buffer | undefined;
  let headerLine: string | undefined;
  const startLineIndex = initialLineCount;
  const newLines: string[] = [];

  if (endOffset > startOffset) {
    const buffer = Buffer.alloc(Math.min(PI_READ_CHUNK_BYTES, endOffset - startOffset));
    while (pos < endOffset) {
      signal?.throwIfAborted();
      const toRead = Math.min(buffer.length, endOffset - pos);
      const { bytesRead } = await file.read(buffer, 0, toRead, pos);
      if (!bytesRead) return { status: "short_read" };
      pos += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      tailBytes = appendTailWindow(tailBytes, chunk);

      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(10, cursor);
        if (nl === -1) {
          const piece = chunk.subarray(cursor);
          if (lineCount === 0 && partial.length + piece.length >= MAX_PI_HEADER_BYTES) {
            return { status: "header_too_large" };
          }
          partial = partial.length ? Buffer.concat([partial, piece]) : Buffer.from(piece);
          break;
        }
        const segment = chunk.subarray(cursor, nl);
        const lineBuf = partial.length ? Buffer.concat([partial, segment]) : segment;
        partial = Buffer.alloc(0);

        if (lineCount === 0) {
          if (lineBuf.length >= MAX_PI_HEADER_BYTES) return { status: "header_too_large" };
          headerBytes = Buffer.concat([lineBuf, NEWLINE_BUF]);
          headerLine = lineBuf.toString("utf8");
          lineCount = 1;
        } else {
          if (lineCount >= maxTotalLines) return { status: "too_many_lines" };
          newLines.push(lineBuf.toString("utf8"));
          lineCount++;
        }
        cursor = nl + 1;
      }
    }
  }

  if (pos !== endOffset) return { status: "short_read" };
  if (lineCount === 0) {
    if (endOffset >= MAX_PI_HEADER_BYTES) return { status: "header_too_large" };
    return { status: "header_incomplete" };
  }
  return {
    status: "ok",
    offset: pos,
    headerBytes,
    headerLine,
    newLines,
    startLineIndex,
    lineCount,
    partial,
    tailBytes,
  };
}

async function matchesFileRange(file: FileHandle, expected: Buffer, position: number, signal?: AbortSignal): Promise<boolean> {
  if (!expected.length) return true;
  signal?.throwIfAborted();
  const actual = Buffer.alloc(expected.length);
  let readTotal = 0;
  while (readTotal < expected.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(actual, readTotal, expected.length - readTotal, position + readTotal);
    if (!bytesRead) return false;
    readTotal += bytesRead;
  }
  return actual.equals(expected);
}

/**
 * `liveLeaf` supplies the identity-verified in-memory leaf (null = an empty live branch). It is asked after the file
 * size is sampled; a leaf the file does not hold yet falls back to the last persisted entry.
 */
export function openPiTranscript(locator: PiTranscriptLocator, options: {
  liveLeaf?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Tests: watcher-health tuning and seams for the fallback stat poll (see {@link StatWatch}). */
  watch?: Pick<StatWatchOptions, "fastMs" | "idleMs" | "hotMs" | "warmupMs" | "deps">;
} = {}): PiTranscriptReader {
  const path = normalizePiSessionPath(locator.path);
  const listeners = new Set<() => void>();
  let closed = false;
  let observedStatKey: string | null = null;
  let polling = false;
  let cached: { fileRevision: string; leaf: string | null | undefined; snapshot: PiTranscriptSnapshot; racy: boolean } | undefined;
  let readState: PiIncrementalReadState | undefined;

  function notify() {
    for (const listener of listeners) listener();
  }

  async function pollStatAndNotify(): Promise<StatPollResult | undefined> {
    if (closed || !listeners.size || polling || !path) return undefined;
    polling = true;
    try {
      const st = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        return undefined;
      });
      if (closed || !listeners.size || st === undefined) return undefined;
      const key = st?.isFile()
        ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
        : "missing";
      const missing = key === "missing";
      if (observedStatKey === null) {
        observedStatKey = key;
        if (!missing) notify();
        return { changed: false, missing };
      }
      if (key !== observedStatKey) {
        observedStatKey = key;
        notify();
        return { changed: true, missing };
      }
      return { changed: false, missing };
    } finally {
      polling = false;
    }
  }

  // Watches the parent directory; the fallback poll also observes first creation and directory replacement.
  const statWatch = path
    ? new StatWatch({ ...options.watch, path, notify, poll: pollStatAndNotify })
    : undefined;

  // `readState` is mutated across awaits, so overlapping snapshots must run one at a time: two concurrent appends
  // from the same offset would otherwise stage the same entries twice and poison the state as duplicate ids.
  let reads: Promise<unknown> = Promise.resolve();
  function snapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot> {
    const read = reads.then(() => readSnapshot(signal));
    reads = read.catch(() => {});
    return read;
  }

  async function readSnapshot(signal?: AbortSignal): Promise<PiTranscriptSnapshot> {
    signal?.throwIfAborted();
    if (closed) throw new Error("Pi transcript reader is closed");
    if (!path) return emptySnapshot("unknown");
    const opened = await openSafePiFile(path, MAX_PI_TRANSCRIPT_BYTES).catch(() => undefined);
    if (!opened) {
      cached = undefined;
      readState = undefined;
      const state = await safePathState(path, "file");
      // An unusable file that still exists (oversized, symlinked ancestor) keeps the poll's own stat key; marking it
      // "missing" would make every poll tick look like a change and re-notify forever.
      if (state === "missing") observedStatKey = "missing";
      if (state === "missing") return EMPTY_IDLE_SNAPSHOT;
      const reason = await unopenableReason(path, state);
      signal?.throwIfAborted();
      return emptySnapshot("unknown", undefined, reason);
    }
    const { file, size, identity, updatedAt, revision: fileRevision } = opened;
    observedStatKey = fileRevision;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error("Pi transcript reader is closed");
      const leaf = await options.liveLeaf?.();
      if (cached?.fileRevision === fileRevision && cached.leaf === leaf && !cached.racy) return cached.snapshot;

      const fileUnchangedForLeafSwitch =
        cached !== undefined &&
        cached.fileRevision === fileRevision &&
        !cached.racy &&
        readState !== undefined &&
        readState.identity === identity &&
        !readState.invalid;

      if (!fileUnchangedForLeafSwitch) {
        let didIncrementalAppend = false;

        if (
          readState !== undefined &&
          readState.identity === identity &&
          size > readState.offset &&
          readState.headerBytes.length > 0
        ) {
          const headerMatches = await matchesFileRange(file, readState.headerBytes, 0, signal);
          const tailMatches =
            headerMatches &&
            (await matchesFileRange(
              file,
              readState.tailBytes,
              readState.offset - readState.tailBytes.length,
              signal,
            ));
          signal?.throwIfAborted();
          if (closed) throw new Error("Pi transcript reader is closed");
          if (headerMatches && tailMatches) {
            if (readState.invalid) {
              return emptySnapshot("unknown", updatedAt, readState.invalidReason);
            }
            const appended = await readPiChunks(
              file,
              readState.offset,
              size,
              readState.partial,
              readState.lineCount,
              readState.tailBytes,
              signal,
            );
            signal?.throwIfAborted();
            if (closed) throw new Error("Pi transcript reader is closed");
            if (appended.status === "short_read") {
              readState = undefined;
              return emptySnapshot("unknown", updatedAt);
            }
            if (appended.status === "too_many_lines") {
              readState.invalid = true;
              readState.invalidReason = "oversized";
              return emptySnapshot("unknown", updatedAt, "oversized");
            }
            if (appended.status !== "ok") {
              readState = undefined;
              return emptySnapshot("unknown", updatedAt);
            }

            // Stage newly appended entries and compute SHA-256 ONLY for newly appended entries.
            const stagedEntries: PiEntry[] = [];
            const stagedDigests: string[] = [];
            const stagedIds = new Set<string>();
            for (let i = 0; i < appended.newLines.length; i++) {
              const line = appended.newLines[i]!;
              const lineIndex = appended.startLineIndex + i;
              const entry = parsePiEntryLine(line, lineIndex);
              if (!entry) continue;
              if (readState.byId.has(entry.id) || stagedIds.has(entry.id)) {
                readState.invalid = true;
                return emptySnapshot("unknown", updatedAt);
              }
              stagedIds.add(entry.id);
              stagedEntries.push(entry);
              stagedDigests.push(createHash("sha256").update(line).digest("base64"));
            }

            readState.offset = appended.offset;
            readState.partial = appended.partial;
            readState.tailBytes = appended.tailBytes;
            readState.lineCount = appended.lineCount;
            for (let i = 0; i < stagedEntries.length; i++) {
              const entry = stagedEntries[i]!;
              readState.entries.push(entry);
              readState.byId.set(entry.id, entry);
              readState.lineDigests.set(entry.lineIndex, stagedDigests[i]!);
              const titleUpdate = piEntryTitleUpdate(entry);
              if (titleUpdate.hasUpdate) readState.title = titleUpdate.title;
            }
            didIncrementalAppend = true;
          }
        }

        if (!didIncrementalAppend) {
          // Full bounded chunked re-read (initial load, truncation, rotation, inode/header mismatch, or racy same-size check).
          const full = await readPiChunks(file, 0, size, Buffer.alloc(0), 0, Buffer.alloc(0), signal);
          signal?.throwIfAborted();
          if (closed) throw new Error("Pi transcript reader is closed");
          if (full.status === "header_incomplete") {
            readState = undefined;
            return emptySnapshot("idle", updatedAt);
          }
          if (full.status !== "ok" || !full.headerBytes || full.headerLine === undefined) {
            readState = undefined;
            return emptySnapshot("unknown", updatedAt, oversizedStatus(full.status));
          }
          const header = parsePiHeader(full.headerLine);
          if (!header || (locator.expectedSessionId && header.id !== locator.expectedSessionId)) {
            readState = undefined;
            return emptySnapshot("unknown", updatedAt);
          }

          const entries: PiEntry[] = [];
          const byId = new Map<string, PiEntry>();
          const lineDigests = new Map<number, string>();
          let title: string | undefined;

          for (let i = 0; i < full.newLines.length; i++) {
            const line = full.newLines[i]!;
            const lineIndex = i + 1;
            const entry = parsePiEntryLine(line, lineIndex);
            if (!entry) continue;
            if (byId.has(entry.id)) {
              readState = undefined;
              return emptySnapshot("unknown", updatedAt);
            }
            entries.push(entry);
            byId.set(entry.id, entry);
            lineDigests.set(entry.lineIndex, createHash("sha256").update(line).digest("base64"));
            const titleUpdate = piEntryTitleUpdate(entry);
            if (titleUpdate.hasUpdate) title = titleUpdate.title;
          }

          readState = {
            identity,
            offset: full.offset,
            headerBytes: full.headerBytes,
            tailBytes: full.tailBytes,
            partial: full.partial,
            lineCount: full.lineCount,
            header,
            entries,
            byId,
            lineDigests,
            title,
            invalid: false,
          };
        }
      }

      const activeState = readState!;
      const persisted = typeof leaf === "string" && !activeState.byId.has(leaf) ? undefined : leaf;
      const effectiveLeaf = persisted === undefined ? (activeState.entries.at(-1)?.id ?? null) : persisted;
      const branch = activePiBranchFromMap(activeState.byId, activeState.entries.length, effectiveLeaf);
      if (!branch) return emptySnapshot("unknown", updatedAt);

      const namespace = `pi:${locator.nativeSessionKey}`;
      const prevBranchCache = activeState.branchCache;
      let canExtendBranch =
        prevBranchCache !== undefined &&
        branch.length >= prevBranchCache.branchIds.length;
      if (canExtendBranch) {
        for (let i = 0; i < prevBranchCache!.branchIds.length; i++) {
          if (branch[i]!.id !== prevBranchCache!.branchIds[i]) {
            canExtendBranch = false;
            break;
          }
        }
      }
      let timelineState: PiTimelineState;
      if (canExtendBranch) {
        timelineState = prevBranchCache!.timeline;
        const delta = branch.slice(prevBranchCache!.branchIds.length);
        if (delta.length > 0) {
          foldPiTimeline(timelineState, delta);
          for (const entry of delta) prevBranchCache!.branchIds.push(entry.id);
        }
      } else {
        timelineState = createPiTimelineState(namespace);
        foldPiTimeline(timelineState, branch);
        activeState.branchCache = {
          branchIds: branch.map((entry) => entry.id),
          timeline: timelineState,
        };
      }
      const items = [...timelineState.items];
      const timestamps = { ...timelineState.timestamps };
      const chainIds = branch.map((entry) => entry.id);
      const revision: SnapshotRevision = {
        identity,
        sessionId: activeState.header.id,
        entryDigests: branch.map((entry) => activeState.lineDigests.get(entry.lineIndex)!),
      };
      const title = activeState.title;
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
      statWatch?.start();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) statWatch?.stop();
      };
    },
    close() {
      closed = true;
      cached = undefined;
      readState = undefined;
      observedStatKey = null;
      listeners.clear();
      statWatch?.stop();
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
  return Boolean(instanceId?.startsWith(BACKEND_INSTANCE_PREFIX));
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

const PI_RELOAD_POLL_MS = 150;
const PI_RELOAD_TIMEOUT_MS = 4000;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function reloadPiCompanion(
  target: { terminalId: string; paneId: string; pid: number; ref: AgentSessionRef | null },
  ctx: { request: BackendRequestFn; signal: AbortSignal },
  opts?: {
    probe?: (pid: number, ref: AgentSessionRef | null, signal?: AbortSignal) => Promise<PiCompanionProbe>;
    pollMs?: number;
    timeoutMs?: number;
  },
): Promise<{ status: "reloaded" | "skipped" | "failed"; reason?: string }> {
  if (isRemotePane(target)) {
    return { status: "skipped", reason: "Remote panes cannot be reloaded locally." };
  }
  if (!isBackendFallbackPane(target.paneId)) {
    return { status: "skipped", reason: "This terminal backend cannot deliver /reload." };
  }
  const probeFn = opts?.probe ?? probePiCompanion;
  const initial = await probeFn(target.pid, target.ref, ctx.signal);
  if (initial.reachable) {
    if (initial.current) return { status: "reloaded" };
    if (initial.hasDraft === true) return { status: "skipped", reason: "Pi has an unsent draft in its terminal." };
    if (initial.dialogActive === true) return { status: "skipped", reason: "Pi is showing a dialog in its terminal." };
    if (initial.idle === false || initial.hasPendingMessages === true) return { status: "skipped", reason: "Pi is busy." };
  } else {
    const draftCheck = await checkFallbackScreenDraft(ctx.request, target.paneId, ctx.signal);
    if (draftCheck === "draft") {
      return { status: "skipped", reason: "Pi has an unsent draft in its terminal." };
    }
  }

  const expectation = {
    terminalId: target.terminalId,
    sessionRef: null,
    accepts: (kind: string | null | undefined) => kind === "pi",
  };
  let delivery: PromptDelivery;
  try {
    delivery = classifyPromptDelivery(
      await ctx.request(
        "agent.prompt",
        {
          target: target.paneId,
          text: "/reload",
          ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
        },
        { signal: ctx.signal },
      ),
      undefined,
      expectation,
    );
  } catch (error) {
    delivery = classifyPromptDelivery(undefined, error, expectation);
  }
  if (delivery.type === "rejected") {
    return { status: "skipped", reason: delivery.message };
  }
  if (delivery.type === "written_not_submitted") {
    return { status: "failed", reason: delivery.message };
  }

  const pollMs = opts?.pollMs ?? PI_RELOAD_POLL_MS;
  const deadline = Date.now() + (opts?.timeoutMs ?? PI_RELOAD_TIMEOUT_MS);
  while (!ctx.signal.aborted) {
    const live = await probeFn(target.pid, target.ref, ctx.signal);
    if (live.current) return { status: "reloaded" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepWithSignal(Math.min(pollMs, remaining), ctx.signal);
  }
  return { status: "failed", reason: "Sent /reload, but the companion did not connect yet." };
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
  docsUrl: "https://github.com/evilgaoshu/paseo-mux/blob/main/docs/USAGE.md",
  installation: { installUrl: "https://github.com/earendil-works/pi" },
  nativeKinds: ["pi"],
  readPidSessionRef: (pid, ctx) =>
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
    ),
  muxIntegration: "pi",
  matches: (agent) => agent.agent === "pi",
  binding: "native-ref",
  sessionRefTiming: "lazy",
  turnEvidence: "transcript",
  sessionRoots: ({ home, env }) => [join(piAgentDir({ cwd: home, env, home }), "sessions")],
  resolveSessionFile: async (ref, ctx) =>
    ref.kind === "path" ? ref.value : (await resolvePiSession(ref, ctx))?.path ?? null,
  launch: {
    kind: "pi",
    args: (config: ProviderSessionConfig): string[] => {
      const args: string[] = [];
      if (config.model) args.push("--model", config.model);
      if (config.thinkingOption) args.push("--thinking", config.thinkingOption);
      return args;
    },
  },
  inProcessResetCommand: "/new",
  checkResetInput: async (target, { signal, request }) => {
    if (!isRemotePane(target) && target.ref && (await piInputReachable(target.pid))) {
      const live = await inspectPiInput(target.pid, target.ref, signal).catch(() => null);
      if (live) {
        if (live.hasDraft === true) {
          return {
            type: "rejected",
            message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
          };
        }
        if (live.dialogActive === true) {
          return {
            type: "rejected",
            message: "Pi is showing a dialog; answer it in the terminal first.",
          };
        }
        if (!live.idle || live.hasPendingMessages === true) {
          return {
            type: "rejected",
            message: "Pi is working; wait until it is idle.",
          };
        }
        return null;
      }
    }
    const draftCheck = await checkFallbackScreenDraft(request, target.paneId, signal);
    if (draftCheck === "draft") {
      return {
        type: "rejected",
        message: "Pi appears to have an unsent draft in its terminal editor. Send or clear the draft in the terminal first.",
      };
    }
    return null;
  },
  submitInProcessReset: async (target, ctx): Promise<PromptDelivery> => {
    const expectation = {
      terminalId: target.terminalId,
      sessionRef: null,
      accepts: (kind: string | null | undefined) => kind === "pi",
    };
    try {
      return classifyPromptDelivery(
        await ctx.request(
          "agent.prompt",
          {
            target: target.paneId,
            text: "/new",
            ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
          },
          { signal: ctx.signal },
        ),
        undefined,
        expectation,
      );
    } catch (error) {
      return classifyPromptDelivery(undefined, error, expectation);
    }
  },
  cliVersion: { command: "pi", args: ["--version"], verifiedBaseline: "1.8.0" },
  getCatalogCacheKey: () => undefined,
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
          throw new InputValidationFreezeError(
            "remote_unsupported",
            "Remote pane cannot be validated locally",
            processIdentity.reason ?? "Remote Pi pane cannot be validated without remote process identity",
          );
        }
        if (!isBackendFallbackPane(paneId)) {
          throw new InputValidationFreezeError(
            "remote_unsupported",
            "Input companion unavailable",
            "Remote Pi pane requires a local input companion, which is unavailable on remote hosts",
          );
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
        throw new InputValidationFreezeError(
          "remote_unsupported",
          "Input companion unavailable",
          "Remote Pi pane requires a local input companion, which is unavailable on remote hosts",
        );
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
    const localDegradedIdentity = async () => {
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
    };
    if (isBackendFallbackPane(paneId) && !(await piInputReachable(pid))) {
      return localDegradedIdentity();
    }
    if (!ref) {
      const probe = await probePiCompanion(pid, null, signal);
      if (probe.transientFailure) {
        throw new Error(probe.errorMessage ?? "Pi input companion probe failed transiently.");
      }
      if (!probe.reachable && isBackendFallbackPane(paneId)) {
        // Stale unlistening socket left on disk: no live companion is listening, so degrade instead of freezing.
        return localDegradedIdentity();
      }
      if (probe.reachable && !probe.current) {
        throw new InputValidationFreezeError(
          "companion_incompatible",
          "Input companion unavailable",
          `The running Pi input companion differs from this plugin's version; this session is read-only. To update it, ${COMPANION_INSTALL_STEP}, then run /reload in Pi and reopen it from the Mux screen.`,
        );
      }
      throw new InputValidationFreezeError(
        probe.reachable ? "session_mismatch" : "companion_unavailable",
        "Input companion unavailable",
        "Pi requires a native session ref.",
      );
    }
    const { instanceId } = await inspectPiInput(pid, ref, signal);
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
            {
              target: target.paneId,
              text,
              ...(delivery === "steer" ? { allowWorking: true } : {}),
              ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
            },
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
  reloadCompanion: (target, ctx) => reloadPiCompanion(target, ctx),
  // Stop goes through `interrupt`; companion uses Pi's abort(), degraded backend fallback sends Esc.
  interruptKeys: [],
  promptWhileWorking: "reject",
  supportsSteer: true,
  steerEditHint: "Option+Up in terminal to edit queued messages",
  blockedHint: "Pi needs attention in its terminal.",
};
