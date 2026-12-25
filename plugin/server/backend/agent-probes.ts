import type { AgentSessionRef, BlockedOn, PaneProcessInfo } from "./protocol.js";

/**
 * Thrown by a PID session reader whose source exists but could not be read this time (a file caught half-written, a
 * timeout, a permission error). `null` means the source was read and names no session.
 */
export class SessionRefUnreadableError extends Error {
  constructor(source: string) {
    super(`Could not read the agent's session from its ${source}`);
    this.name = "SessionRefUnreadableError";
  }
}

/** Host path/env context passed to local Layer-3 PID session readers. */
export interface AgentPidSessionContext {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  procRoot?: string;
}

/**
 * Neutral process-detection & PID-session-probing descriptor for one coding agent kind.
 * Built by the harness registry from registered `HarnessAdapter`s and injected into backend drivers
 * so `server/{backend,herdr-core,rex,tmux}/**` never import `server/harness/**`.
 */
export interface AgentProcessProbe {
  /** Canonical backend agent kind (e.g. `"claude"`, `"codex"`, `"agy"`, `"pi"`). */
  readonly kind: string;
  /** Additional OSC/status app names normalized to `kind` (e.g. `"claude-code"`, `"antigravity-cli"`). */
  readonly appHints?: readonly string[];
  /** Identify whether this agent is currently the foreground occupant of a pane. */
  isProcess(proc: PaneProcessInfo): boolean;
  /** Optional local Layer-3 PID-to-session-ID reader (e.g. PID session file or open lock FD). May throw {@link SessionRefUnreadableError}. */
  readPidSessionId?(pid: number, ctx?: AgentPidSessionContext): Promise<string | null>;
  /** Optional local Layer-3 PID-to-session-ref reader when a harness can supply a typed ref (`path` or `id`). */
  readPidSessionRef?(pid: number, ctx?: AgentPidSessionContext): Promise<AgentSessionRef | null>;
  /** Which PID from `PaneProcessInfo` to pass to `readPidSessionId` / `readPidSessionRef` (`"pgrp-first"` default, or `"fg-first"`). */
  readonly pidStrategy?: "pgrp-first" | "fg-first";
  /** Optional screen-text detector for positively recognised non-blocking terminal panels (e.g. `/config`, `/status`, `/model`). */
  detectTerminalPanelMarker?(screenText: string): boolean;
  /** Optional screen-text check of what a blocked agent waits for; `null` unless its dialog is positively recognised. */
  classifyBlockedScreen?(screenText: string): BlockedOn | null;
}

/** Injected probe table used by backend drivers for process detection, app-hint mapping, and PID session lookup. */
export interface AgentProbeTable {
  readonly entries: readonly AgentProcessProbe[];
  /** Detect which registered agent kind occupies `proc`, or `null` if none match. */
  detectFromProcess(proc: PaneProcessInfo): string | null;
  /** Normalize an OSC/status `app` string to a registered canonical agent kind, or `null` if unknown. */
  mapAppHint(app: string | null | undefined): string | null;
  /** True when a probe entry for `kind` provides a local PID session reader. */
  hasPidSessionReader(kind: string): boolean;
  /** True when a probe entry for `kind` provides a live typed `readPidSessionRef` reader (distinct from `readPidSessionId`). */
  hasPidSessionRefReader?(kind: string): boolean;
  /** Choose the appropriate foreground PID from `proc` according to `kind`'s `pidStrategy`. */
  resolvePidForKind(kind: string, proc: PaneProcessInfo): number | null;
  /** Invoke `kind`'s local PID session reader, returning `null` if none is registered. */
  readPidSessionId(kind: string, pid: number, ctx?: AgentPidSessionContext): Promise<string | null>;
  /** Invoke `kind`'s local typed PID session ref reader (falling back to `readPidSessionId` as `kind: "id"`). */
  readPidSessionRef?(kind: string, pid: number, ctx?: AgentPidSessionContext): Promise<AgentSessionRef | null>;
  /** True when `kind`'s registered probe positively recognises a non-blocking terminal panel on `screenText`. */
  detectTerminalPanelMarker?(kind: string, screenText: string): boolean;
  /** What `kind`'s dialog on `screenText` waits for; `null` when it is not recognised. */
  classifyBlockedScreen?(kind: string, screenText: string): BlockedOn | null;
}

/** Build a neutral `AgentProbeTable` from an ordered list of `AgentProcessProbe` entries. */
export function createAgentProbeTable(entries: readonly AgentProcessProbe[]): AgentProbeTable {
  const list = [...entries];
  const byKind = new Map<string, AgentProcessProbe>();
  const hintToKind = new Map<string, string>();

  for (const entry of list) {
    if (!byKind.has(entry.kind)) byKind.set(entry.kind, entry);
    const kindKey = entry.kind.trim().toLowerCase();
    if (kindKey && !hintToKind.has(kindKey)) hintToKind.set(kindKey, entry.kind);
    for (const hint of entry.appHints ?? []) {
      const key = hint.trim().toLowerCase();
      if (key && !hintToKind.has(key)) hintToKind.set(key, entry.kind);
    }
  }

  return {
    entries: list,
    detectFromProcess(proc: PaneProcessInfo): string | null {
      for (const entry of list) {
        if (entry.isProcess(proc)) return entry.kind;
      }
      return null;
    },
    mapAppHint(app: string | null | undefined): string | null {
      const normalized = app?.trim().toLowerCase();
      if (!normalized) return null;
      return hintToKind.get(normalized) ?? null;
    },
    hasPidSessionReader(kind: string): boolean {
      const entry = byKind.get(kind);
      return typeof entry?.readPidSessionRef === "function" || typeof entry?.readPidSessionId === "function";
    },
    hasPidSessionRefReader(kind: string): boolean {
      return typeof byKind.get(kind)?.readPidSessionRef === "function";
    },
    resolvePidForKind(kind: string, proc: PaneProcessInfo): number | null {
      const entry = byKind.get(kind);
      const fgPid = proc.foreground_processes[0]?.pid ?? null;
      const pgrpPid = proc.foreground_process_group_id ?? null;
      return entry?.pidStrategy === "fg-first" ? (fgPid ?? pgrpPid) : (pgrpPid ?? fgPid);
    },
    async readPidSessionId(kind: string, pid: number, ctx?: AgentPidSessionContext): Promise<string | null> {
      const reader = byKind.get(kind)?.readPidSessionId;
      if (!reader) return null;
      return reader(pid, ctx);
    },
    async readPidSessionRef(kind: string, pid: number, ctx?: AgentPidSessionContext): Promise<AgentSessionRef | null> {
      const entry = byKind.get(kind);
      if (entry?.readPidSessionRef) return entry.readPidSessionRef(pid, ctx);
      if (entry?.readPidSessionId) {
        const id = await entry.readPidSessionId(pid, ctx);
        return id ? { kind: "id", value: id } : null;
      }
      return null;
    },
    detectTerminalPanelMarker(kind: string, screenText: string): boolean {
      return byKind.get(kind)?.detectTerminalPanelMarker?.(screenText) === true;
    },
    classifyBlockedScreen(kind: string, screenText: string): BlockedOn | null {
      return byKind.get(kind)?.classifyBlockedScreen?.(screenText) ?? null;
    },
  };
}

let defaultAgentProbes: AgentProbeTable = createAgentProbeTable([]);

/**
 * Register the process-wide default `AgentProbeTable`.
 * Called by the harness registry during initialization so backend drivers can fall back to the registered
 * probes when callers omit an explicit `probes` option, without any backend importing `server/harness/**`.
 */
export function registerDefaultAgentProbes(table: AgentProbeTable): void {
  defaultAgentProbes = table;
}

/** Return the process-wide default `AgentProbeTable` registered by the harness layer. */
export function getDefaultAgentProbes(): AgentProbeTable {
  return defaultAgentProbes;
}
