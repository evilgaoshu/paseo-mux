import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { AgentSessionRef } from "../../herdr/schema.js";
import type { HarnessAdapter, PaneObservation, TranscriptLocator, TranscriptReader, TranscriptSnapshot } from "../types.js";
import { findPiForks, type PiForkContext } from "./forks.js";
import {
  MAX_PI_HEADER_BYTES,
  MAX_PI_TRANSCRIPT_BYTES,
  normalizePiSessionPath,
  openSafePiFile,
  resolvePiSession,
  safePathState,
  type PiPathContext,
  type PiSessionRef,
} from "./session-path.js";
import { mapPiBranchToProviderItems } from "./to-provider-items.js";
import { activePiBranch, MAX_PI_ENTRIES, observePiBranch, parsePiTranscript, piTitle, record, type PiUsageEstimate } from "./transcript.js";

export interface PiTranscriptLocator extends TranscriptLocator {
  expectedSessionId?: string;
  pathContext?: PiPathContext;
}

export interface PiTranscriptSnapshot extends TranscriptSnapshot {
  usage?: PiUsageEstimate;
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

function emptySnapshot(turnState: "idle" | "unknown", updatedAt?: string): PiTranscriptSnapshot {
  return {
    items: [], timestamps: {}, chainHead: null, chainIds: [], turnState, updatedAt,
    extendsPrevious: (previous) => previous.chainIds.length === 0,
  };
}

/** S2 can supply the identity-verified leaf, including null for an empty live branch. */
export function openPiTranscript(locator: PiTranscriptLocator, options: {
  liveLeaf?: () => string | null | undefined;
} = {}): PiTranscriptReader {
  const path = normalizePiSessionPath(locator.path);
  const listeners = new Set<() => void>();
  let closed = false;
  let watcher: FSWatcher | undefined;
  let timer: NodeJS.Timeout | undefined;
  let cached: { fileRevision: string; leaf: string | null | undefined; snapshot: PiTranscriptSnapshot } | undefined;

  function notify() {
    for (const listener of listeners) listener();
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
      signal?.throwIfAborted();
      return emptySnapshot(state === "missing" ? "idle" : "unknown");
    }
    const { file, size, identity, updatedAt, revision: fileRevision } = opened;
    try {
      signal?.throwIfAborted();
      if (closed) throw new Error("Pi transcript reader is closed");
      const leaf = options.liveLeaf?.();
      if (cached?.fileRevision === fileRevision && cached.leaf === leaf) return cached.snapshot;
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
      const branch = activePiBranch(transcript.entries, leaf);
      if (!branch) return emptySnapshot("unknown", updatedAt);
      const { items, timestamps } = mapPiBranchToProviderItems(branch, `pi:${locator.nativeSessionKey}`);
      const chainIds = branch.map((entry) => entry.id);
      const revision: SnapshotRevision = {
        identity,
        sessionId: transcript.header.id,
        entryDigests: branch.map((entry) => createHash("sha256").update(lines[entry.lineIndex]).digest("base64")),
      };
      const result: PiTranscriptSnapshot = {
        items,
        timestamps,
        title: piTitle(transcript.entries),
        updatedAt,
        chainHead: chainIds.at(-1) ?? null,
        chainIds,
        ...observePiBranch(branch),
        extendsPrevious(previous) {
          if (previous.chainIds.length === 0) return true;
          const earlier = revisions.get(previous);
          return earlier?.identity === revision.identity && earlier.sessionId === revision.sessionId &&
            earlier.entryDigests.every((digest, index) => revision.entryDigests[index] === digest);
        },
      };
      revisions.set(result, revision);
      cached = { fileRevision, leaf, snapshot: result };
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
          ensureWatcher();
          notify();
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
      if (ref.source === "herdr:pi" && ref.agent === "pi") {
        refs.push({ kind: "path", value: ref.value, source: ref.source, agent: ref.agent });
      }
    }
    return refs;
  } catch {
    return [];
  }
}

type PiAdapter = HarnessAdapter & {
  readonly capabilities: readonly string[];
  matches(agent: { agent?: string | null }): boolean;
  resolveTranscript(ref: PiSessionRef | null, context: PiPathContext & { pane?: PaneObservation }): Promise<PiTranscriptLocator | null>;
  openTranscript(locator: PiTranscriptLocator): PiTranscriptReader;
  findForks(locator: PiTranscriptLocator, signal?: AbortSignal): ReturnType<typeof findPiForks>;
  detectFork(locator: PiTranscriptLocator, signal?: AbortSignal, context?: PiForkContext): ReturnType<typeof findPiForks>;
};

const unavailable = "Pi companion input is unavailable in this observation-only slice.";

export const piAdapter: PiAdapter = {
  id: "herdr-pi",
  label: "Pi",
  nativeKinds: ["pi"],
  herdrIntegration: "pi",
  matches: (agent) => agent.agent === "pi",
  binding: "native-ref",
  turnEvidence: "transcript",
  capabilities: ["session.list", "session.persistence"],
  nativeSessionKey: (ref: AgentSessionRef) => ref.kind === "path" ? normalizePiSessionPath(ref.value) ?? ref.value : ref.value,
  async resolveTranscript(ref: PiSessionRef | null, context: PiPathContext & { pane?: PaneObservation }) {
    const { pane, ...pathContext } = context;
    const signal = pathContext.signal ?? pane?.signal;
    const located = await resolvePiSession(ref, { ...pathContext, signal });
    return located ? { ...located, pane, pathContext } : null;
  },
  openTranscript: openPiTranscript,
  detectFork: findPiForks,
  async findForks(locator: PiTranscriptLocator, signal?: AbortSignal) {
    const context = locator.pathContext;
    const effectiveSignal = signal ?? locator.pane?.signal;
    const officialRefs = context && locator.pane ? await officialForkRefs(locator.pane, effectiveSignal) : undefined;
    return findPiForks(locator, effectiveSignal, context ? { ...context, officialRefs } : undefined);
  },
  // S2 supplies verified occupant/companion input, config, Stop and restart.
  // Until then the optional config and restart hooks and all interrupt keys are absent.
  isOccupant: () => false,
  inspectInput: async () => { throw new Error(unavailable); },
  submitPrompt: async () => ({ type: "rejected", message: unavailable }),
  inputCompanionStatus: async () => ({ ok: false, diagnostic: unavailable }),
  interruptKeys: [],
  promptWhileWorking: "reject",
  blockedHint: "Pi needs attention in its terminal.",
};
