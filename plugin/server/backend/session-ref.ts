import { isAbsolute, normalize } from "node:path";
import { createLogger } from "../log.js";
import { observability, type SessionRefLayer } from "../observability.js";
import { getDefaultAgentProbes, SessionRefUnreadableError, type AgentPidSessionContext, type AgentProbeTable } from "./agent-probes.js";
import { liveForegroundPids } from "./hook-store.js";
import type { AgentSessionInfo, AgentSessionRef, PaneProcessInfo } from "./protocol.js";
import { DISALLOWED_CONTROL_CHAR_RE } from "./shell-quote.js";

const log = createLogger("session-ref");
const SESSION_REF_LOG_RATE_LIMIT = { windowMs: 60_000, maxInWindow: 3 } as const;
const MAX_TRACKED_SESSION_REF_LAYERS = 512;

/** Bounded cache of the most recent resolved layer per paneId (for privacy-safe `mux.diagnostics`). */
const lastResolvedLayerByPane = new Map<string, SessionRefLayer | null>();

function recordLastSessionRefLayer(paneId: string, layer: SessionRefLayer | null): void {
  if (lastResolvedLayerByPane.has(paneId)) {
    lastResolvedLayerByPane.delete(paneId);
  } else if (lastResolvedLayerByPane.size >= MAX_TRACKED_SESSION_REF_LAYERS) {
    const oldest = lastResolvedLayerByPane.keys().next().value;
    if (oldest !== undefined) lastResolvedLayerByPane.delete(oldest);
  }
  lastResolvedLayerByPane.set(paneId, layer);
}

/** Evict stale per-pane attribution if `observability.reset()` cleared all sessionRef counters. */
function syncSessionRefLayerCacheWithObservability(): void {
  if (lastResolvedLayerByPane.size > 0 && observability.snapshot()?.sessionRef === undefined) {
    lastResolvedLayerByPane.clear();
  }
}

/** Infer a `SessionRefLayer` from `agent_session.source` when a pane was not resolved locally in-process. */
export function inferSessionRefLayerFromSource(
  session: AgentSessionInfo | null | undefined,
): SessionRefLayer | undefined {
  if (!session) return undefined;
  if (session.source.endsWith("-pid")) {
    return session.kind === "path" ? "pidRef" : "pidId";
  }
  if (session.source.includes(":resume:")) {
    return "liveResume";
  }
  return undefined;
}

/**
 * Look up the last recorded `SessionRefLayer` for `paneId` (falling back to source inference when unrecorded).
 * Returns `undefined` when neither a local resolution nor an unambiguous `source` hint exists.
 */
export function resolveDiagnosticsSessionRefLayer(
  paneId: string,
  session: AgentSessionInfo | null | undefined,
): SessionRefLayer | null | undefined {
  syncSessionRefLayerCacheWithObservability();
  if (lastResolvedLayerByPane.has(paneId)) {
    if (!session) return null;
    const tracked = lastResolvedLayerByPane.get(paneId) ?? null;
    return tracked ?? inferSessionRefLayerFromSource(session) ?? null;
  }
  return inferSessionRefLayerFromSource(session);
}

/** Tests: clear remembered per-pane session-ref layer attribution. */
export function clearSessionRefLayerCacheForTests(): void {
  lastResolvedLayerByPane.clear();
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,255}$/;
const NODE_ARGV0 = new Set(["node", "nodejs", "bun"]);
/** Codex CLI options that consume a following separate argv token (`codex --help` / `codex resume --help`). */
const CODEX_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "--enable",
  "--disable",
  "--remote",
  "--remote-auth-token-env",
  "--env",
  "-i",
  "--image",
  "-m",
  "--model",
  "--local-provider",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-C",
  "--cd",
  "--add-dir",
  "-a",
  "--ask-for-approval",
]);
const argvBaseName = (value: string) =>
  value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1).replace(/^-/, "");

/** Validate a session ID token (no path traversal, no leading flags, 4..256 safe characters). */
export function sanitizeSessionId(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!SAFE_SESSION_ID_RE.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

/** Validate and normalize an absolute session file path (rejecting NUL bytes, >4096 chars, or `..` segments). */
export function sanitizeSessionPath(value: string | undefined): string | null {
  if (!value || value.length > 4096 || value.includes("\0")) return null;
  const trimmed = value.trim();
  if (!isAbsolute(trimmed) || trimmed.split(/[\\/]/).includes("..")) return null;
  return normalize(trimmed);
}

function flagValue(argv: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    for (const name of names) {
      if (token === name && i + 1 < argv.length) {
        return argv[i + 1];
      }
      if (name.startsWith("--") && token.startsWith(`${name}=`)) {
        return token.slice(name.length + 1);
      }
    }
  }
  return undefined;
}

/**
 * Extract a sanitized `AgentSessionRef` from a running agent's CLI `argv` (e.g. `agy --conversation <id>`,
 * `claude --resume <id>`, `codex resume <id>`, `pi --session <path|id>`).
 */
export function extractSessionRefFromArgv(
  agentKind: string,
  argv: readonly string[] | null | undefined,
): AgentSessionRef | null {
  if (!argv || argv.length < 2) return null;

  switch (agentKind) {
    case "agy": {
      const val = sanitizeSessionId(flagValue(argv, ["--conversation", "--resume", "-r"]));
      return val ? { kind: "id", value: val } : null;
    }
    case "claude": {
      const val = sanitizeSessionId(flagValue(argv, ["--resume", "-r", "--session-id"]));
      return val ? { kind: "id", value: val } : null;
    }
    case "codex": {
      const flagVal = sanitizeSessionId(flagValue(argv, ["--resume", "--session"]));
      if (flagVal) return { kind: "id", value: flagVal };
      // `node .../codex.js resume <id>` (npm install): the first positional is the script, not the subcommand.
      let skipScript = NODE_ARGV0.has(argvBaseName(argv[0] ?? ""));
      for (let i = 1; i < argv.length - 1; i++) {
        const token = argv[i]!;
        if (token === "--") break;
        if (skipScript) {
          if (token.startsWith("-")) continue;
          skipScript = false;
          continue;
        }
        if (token.startsWith("-")) {
          if (CODEX_VALUE_FLAGS.has(token)) i++;
          continue;
        }
        if (token === "resume") {
          // `codex resume --last [PROMPT]` resumes the most recent session; any positional is a prompt, not a session ID.
          for (let k = i + 1; k < argv.length; k++) {
            const opt = argv[k]!;
            if (opt === "--") break;
            if (opt === "--last") return null;
            if (CODEX_VALUE_FLAGS.has(opt)) k++;
          }
          for (let j = i + 1; j < argv.length; j++) {
            const arg = argv[j]!;
            if (arg === "--") {
              const id = sanitizeSessionId(argv[j + 1]);
              return id ? { kind: "id", value: id } : null;
            }
            if (arg.startsWith("-")) {
              if (CODEX_VALUE_FLAGS.has(arg)) j++;
              continue;
            }
            const id = sanitizeSessionId(arg);
            return id ? { kind: "id", value: id } : null;
          }
          return null;
        }
        break;
      }
      return null;
    }
    case "pi": {
      const raw = flagValue(argv, ["--session", "-s"]);
      if (!raw) return null;
      const abs = sanitizeSessionPath(raw);
      if (abs) return { kind: "path", value: abs };
      const id = sanitizeSessionId(raw);
      return id ? { kind: "id", value: id } : null;
    }
    default:
      return null;
  }
}

/**
 * Strip session/resume/continue CLI flags from a running agent's `argv` while preserving other user-supplied
 * launch flags (e.g. `--dangerously-skip-permissions`, `--full-auto`, `--no-tools`), then append `configArgs`.
 * Model and thinking/effort flags are dropped when `configArgs` overrides them, or when `clear` says the new
 * launch goes back to the CLI default for that setting.
 */
export function stripSessionArgsFromArgv(
  agentKind: string,
  argv: readonly string[] | null | undefined,
  configArgs: readonly string[] = [],
  clear: { readonly model?: boolean; readonly thinking?: boolean; readonly mode?: boolean } = {},
): string[] {
  const cleanConfig = configArgs.filter((arg) => !DISALLOWED_CONTROL_CHAR_RE.test(arg) && !/[\r\n\t]/.test(arg));
  if (!argv || argv.length < 2) return [...cleanConfig];

  const overrideModel = clear.model === true || cleanConfig.includes("--model") || cleanConfig.includes("-m");
  const overrideThinking = clear.thinking === true || cleanConfig.includes("--thinking");
  const overrideEffort = clear.thinking === true || cleanConfig.includes("--effort");
  const overrideCodexEffort =
    clear.thinking === true || cleanConfig.some((arg) => arg.startsWith("model_reasoning_effort="));
  const overrideClaudeMode =
    clear.mode === true ||
    cleanConfig.includes("--permission-mode") ||
    cleanConfig.some((arg) => arg.startsWith("--permission-mode=")) ||
    cleanConfig.includes("--dangerously-skip-permissions");
  const overrideCodexMode =
    clear.mode === true ||
    cleanConfig.includes("-a") ||
    cleanConfig.includes("--ask-for-approval") ||
    cleanConfig.some((arg) => arg.startsWith("--ask-for-approval=")) ||
    cleanConfig.includes("-s") ||
    cleanConfig.includes("--sandbox") ||
    cleanConfig.some((arg) => arg.startsWith("--sandbox=")) ||
    cleanConfig.includes("--approve-for-me") ||
    cleanConfig.includes("--full-auto") ||
    cleanConfig.includes("--dangerously-bypass-approvals-and-sandbox") ||
    cleanConfig.includes("--yolo");
  const overrideAgyMode =
    clear.mode === true ||
    cleanConfig.includes("--mode") ||
    cleanConfig.some((arg) => arg.startsWith("--mode=")) ||
    cleanConfig.includes("--dangerously-skip-permissions");

  const valueFlags = new Set<string>();
  const boolFlags = new Set<string>(["--continue"]);

  switch (agentKind) {
    case "claude":
      valueFlags.add("--resume");
      valueFlags.add("-r");
      valueFlags.add("--session-id");
      boolFlags.add("-c");
      if (overrideModel) valueFlags.add("--model");
      if (overrideEffort) valueFlags.add("--effort");
      if (overrideClaudeMode) {
        valueFlags.add("--permission-mode");
        boolFlags.add("--dangerously-skip-permissions");
        boolFlags.add("--allow-dangerously-skip-permissions");
      }
      break;
    case "codex":
      valueFlags.add("--resume");
      valueFlags.add("--session");
      if (overrideModel) {
        valueFlags.add("--model");
        valueFlags.add("-m");
      }
      if (overrideCodexMode) {
        valueFlags.add("-a");
        valueFlags.add("--ask-for-approval");
        valueFlags.add("-s");
        valueFlags.add("--sandbox");
        boolFlags.add("--approve-for-me");
        boolFlags.add("--full-auto");
        boolFlags.add("--dangerously-bypass-approvals-and-sandbox");
        boolFlags.add("--yolo");
      }
      break;
    case "pi":
      valueFlags.add("--session");
      valueFlags.add("-s");
      boolFlags.add("--resume");
      boolFlags.add("-r");
      boolFlags.add("-c");
      if (overrideModel) {
        valueFlags.add("--model");
        valueFlags.add("-m");
      }
      if (overrideThinking) {
        valueFlags.add("--thinking");
      }
      break;
    case "agy":
      valueFlags.add("--conversation");
      valueFlags.add("--resume");
      valueFlags.add("-r");
      boolFlags.add("-c");
      if (overrideModel) valueFlags.add("--model");
      if (overrideEffort) valueFlags.add("--effort");
      if (overrideAgyMode) {
        valueFlags.add("--mode");
        boolFlags.add("--dangerously-skip-permissions");
      }
      break;
    default:
      boolFlags.add("-c");
      break;
  }

  let startIdx = 1;
  if (NODE_ARGV0.has(argvBaseName(argv[0] ?? ""))) {
    while (startIdx < argv.length && argv[startIdx]!.startsWith("-")) {
      startIdx++;
    }
    if (startIdx < argv.length) startIdx++;
  }

  const preserved: string[] = [];
  let sawPositional = false;
  for (let i = startIdx; i < argv.length; i++) {
    const token = argv[i]!;
    if (DISALLOWED_CONTROL_CHAR_RE.test(token) || /[\r\n\t]/.test(token)) continue;
    if (token === "--") {
      for (let j = i; j < argv.length; j++) {
        const rest = argv[j]!;
        if (!DISALLOWED_CONTROL_CHAR_RE.test(rest) && !/[\r\n\t]/.test(rest)) preserved.push(rest);
      }
      break;
    }

    if (agentKind === "codex" && overrideCodexEffort) {
      if ((token === "-c" || token === "--config") && i + 1 < argv.length && argv[i + 1]!.startsWith("model_reasoning_effort=")) {
        i++;
        continue;
      }
      if (token.startsWith("--config=model_reasoning_effort=")) continue;
    }
    if (agentKind === "codex" && overrideCodexMode) {
      if (
        (token === "-c" || token === "--config") &&
        i + 1 < argv.length &&
        /^(?:approval_policy|sandbox_mode|approvals_reviewer)=/.test(argv[i + 1]!)
      ) {
        i++;
        continue;
      }
      if (/^--config=(?:approval_policy|sandbox_mode|approvals_reviewer)=/.test(token)) continue;
    }

    if (valueFlags.has(token)) {
      if (i + 1 < argv.length) i++;
      continue;
    }
    let matchedPrefix = false;
    for (const flag of valueFlags) {
      if (flag.startsWith("--") && token.startsWith(`${flag}=`)) {
        matchedPrefix = true;
        break;
      }
    }
    if (matchedPrefix) continue;
    if (boolFlags.has(token)) continue;

    if (agentKind === "codex" && !sawPositional && !token.startsWith("-")) {
      sawPositional = true;
      if (token === "resume") {
        while (i + 1 < argv.length && (argv[i + 1] === "--last" || !argv[i + 1]!.startsWith("-"))) {
          i++;
        }
        continue;
      }
    }

    preserved.push(token);
  }

  for (const arg of cleanConfig) {
    preserved.push(arg);
  }
  return preserved;
}

/**
 * Outcome of reading a live, process-bound OSC 7577 resume record (e.g. `herdr-core` `terminals.json` or
 * Rex `program_resume_records`):
 * - `ref`: live record for the current foreground job — fresher than launch-time `argv` (which stays frozen across `/new`).
 * - `cleared`: the current foreground job explicitly cleared its resume record (e.g. Codex `/new` emitting `argv=[]`),
 *   so launch-time `argv` is known to be stale and must be suppressed.
 * - `ambiguous`: multiple conflicting live records exist for the current job — refuse to guess and return `null`.
 * - `unreadable`: the state exists but could not be read; like `absent`, but a missing or different ref proves nothing.
 * - `absent`: no live OSC 7577 state for this job yet (e.g. cold `codex resume <id>` before turn 1); fall back to `argv`.
 */
export type LiveResumeOutcome =
  | { readonly kind: "ref"; readonly info: AgentSessionInfo }
  | { readonly kind: "cleared" }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "absent" };

export interface LayeredSessionRefOptions {
  /** Optional namespaced pane ID for structured observability logs and diagnostics attribution. */
  paneId?: string;
  agentKind: string;
  /** Backend prefix for argv-extracted refs (e.g. `"hc"`, `"rex"`, `"tmux"`). */
  argvSourcePrefix: string;
  /** Backend prefix for PID-resolved refs (e.g. `"herdr-core"`, `"rex"`, `"tmux"`). Defaults to `argvSourcePrefix`. */
  pidSourcePrefix?: string;
  /** True when the pane runs on the local host (enables Layer 1 hook + Layer 3 PID probes). */
  isLocal: boolean;
  /**
   * Layer 1 (local only): hook reader callback. Receives the pids of the pane's live foreground job (from `proc`, else
   * `pid`), which the reader passes on as `livePids` so a record left by an exited process is ignored.
   */
  readHook?: (livePids: ReadonlySet<number> | null) => Promise<AgentSessionInfo | null>;
  /**
   * Live process-bound OSC 7577 resume reader. Runs after Layer 1 hooks and BEFORE static launch-time `foregroundArgv`
   * so an in-process session switch (`/new`, `/resume`) overrides stale launch flags while cold `resume <id>` before
   * turn 1 (`absent`) still falls through to `foregroundArgv`.
   */
  readLiveResume?: (livePids: ReadonlySet<number> | null) => Promise<LiveResumeOutcome>;
  /** When true, skip `readLiveResume` on remote panes (`!isLocal`). Default: `false`. */
  liveResumeLocalOnly?: boolean;
  /** Layer 2: foreground argv inspected for resume/session flags. */
  foregroundArgv?: readonly string[] | null;
  /** Layer 3 (local only): explicit foreground PID (takes precedence over `proc` PID strategy). */
  pid?: number | null;
  /** Layer 3 (local only): pane process info used with `probes.resolvePidForKind` when `pid` is omitted. */
  proc?: PaneProcessInfo;
  /** Host context forwarded to injected PID session readers. */
  pidContext?: AgentPidSessionContext;
  /** Probe table supplying PID session readers; defaults to `getDefaultAgentProbes()`. */
  probes?: AgentProbeTable;
  /** Layer 4: optional backend-specific fallback (when not using `readLiveResume`). */
  readFallback?: () => Promise<AgentSessionInfo | null>;
  /** When true, skip `readFallback` on remote panes (`!isLocal`). Default: `false`. */
  fallbackLocalOnly?: boolean;
  /** Called when a layer could not be read before the result was found, so the result may be missing or outdated. */
  onUnreadable?: () => void;
}

/**
 * Resolve `AgentSessionInfo | null` via the standard ordered chain:
 *  1. Hook file (local only)
 *  2. Live typed PID session ref reader (`readPidSessionRef`, e.g. in-process companion; local only)
 *  3. Live process-bound OSC 7577 resume state (`readLiveResume`), when present/cleared/ambiguous
 *  4. Foreground CLI argv resume/session flags (skipped if `readLiveResume` reported an explicit `cleared`)
 *  5. Injected native PID session-ID reader (`readPidSessionId`) from `AgentProbeTable` (local only)
 *  6. Optional legacy backend-specific fallback (`readFallback`)
 */
export async function resolveLayeredSessionRef(opts: LayeredSessionRefOptions): Promise<AgentSessionInfo | null> {
  const paneId = opts.paneId;
  const rateScope = paneId ?? `${opts.argvSourcePrefix}:${opts.agentKind}`;
  const recordHit = (layer: SessionRefLayer, info: AgentSessionInfo): AgentSessionInfo => {
    syncSessionRefLayerCacheWithObservability();
    observability.recordSessionRefHit(layer);
    if (paneId) recordLastSessionRefLayer(paneId, layer);
    log.debug(
      "session_ref_resolved",
      {
        ...(paneId ? { paneId } : {}),
        agent: opts.agentKind,
        layer,
        refKind: info.kind,
      },
      {
        key: `resolved:${rateScope}:${layer}:${info.kind}`,
        ...SESSION_REF_LOG_RATE_LIMIT,
      },
    );
    return info;
  };

  const readPidSource = async <T>(read: Promise<T | null>): Promise<T | null> => {
    try {
      return await read;
    } catch (error) {
      if (!(error instanceof SessionRefUnreadableError)) throw error;
      opts.onUnreadable?.();
      return null;
    }
  };

  if (opts.isLocal && opts.proc?.foreground_unknown) {
    opts.onUnreadable?.();
  }

  const livePids =
    liveForegroundPids(opts.proc) ??
    (typeof opts.pid === "number" && Number.isSafeInteger(opts.pid) && opts.pid > 1 ? new Set([opts.pid]) : null);

  if (opts.isLocal && opts.readHook) {
    const fromHook = await opts.readHook(livePids);
    if (fromHook) return recordHit("hook", fromHook);
  }

  const probes = opts.isLocal ? (opts.probes ?? getDefaultAgentProbes()) : null;
  const targetPid =
    probes !== null
      ? typeof opts.pid === "number"
        ? opts.pid
        : opts.proc
          ? probes.resolvePidForKind(opts.agentKind, opts.proc)
          : null
      : null;

  // Live typed PID ref reader runs ahead of OSC 7577 `readLiveResume` and launch `foregroundArgv` so
  // a live in-process ref discovered at Turn 0 (e.g. `path`) stays stable once OSC 7577 starts
  // reporting on Turn 1 (which may report `id`) and immediately reflects in-process `/new` switches.
  if (probes && targetPid !== null && probes.hasPidSessionRefReader?.(opts.agentKind) && probes.readPidSessionRef) {
    const pidRef = await readPidSource(probes.readPidSessionRef(opts.agentKind, targetPid, opts.pidContext));
    if (pidRef) {
      const pidPrefix = opts.pidSourcePrefix ?? opts.argvSourcePrefix;
      return recordHit("pidRef", {
        source: `${pidPrefix}:${opts.agentKind}-pid`,
        agent: opts.agentKind,
        kind: pidRef.kind,
        value: pidRef.value,
      });
    }
  }

  let suppressArgv = false;
  if (opts.readLiveResume && (opts.isLocal || !opts.liveResumeLocalOnly)) {
    const liveResume = await opts.readLiveResume(livePids);
    if (liveResume.kind === "ref") return recordHit("liveResume", liveResume.info);
    if (liveResume.kind === "unreadable") opts.onUnreadable?.();
    if (liveResume.kind === "ambiguous") {
      syncSessionRefLayerCacheWithObservability();
      observability.recordSessionRefMiss("osc_ambiguous");
      if (paneId) recordLastSessionRefLayer(paneId, null);
      log.info(
        "session_ref_live_resume_suppressed",
        {
          ...(paneId ? { paneId } : {}),
          agent: opts.agentKind,
          reason: "osc_ambiguous",
        },
        {
          key: `suppressed:${rateScope}:osc_ambiguous`,
          ...SESSION_REF_LOG_RATE_LIMIT,
        },
      );
      return null;
    }
    if (liveResume.kind === "cleared") {
      suppressArgv = true;
      observability.recordSessionRefMiss("osc_cleared");
      log.info(
        "session_ref_live_resume_suppressed",
        {
          ...(paneId ? { paneId } : {}),
          agent: opts.agentKind,
          reason: "osc_cleared",
        },
        {
          key: `suppressed:${rateScope}:osc_cleared`,
          ...SESSION_REF_LOG_RATE_LIMIT,
        },
      );
    }
  }

  if (!suppressArgv) {
    const fromArgv = extractSessionRefFromArgv(opts.agentKind, opts.foregroundArgv);
    if (fromArgv) {
      return recordHit("argv", { source: `${opts.argvSourcePrefix}:${opts.agentKind}`, agent: opts.agentKind, ...fromArgv });
    }
  }

  if (
    probes &&
    targetPid !== null &&
    !probes.hasPidSessionRefReader?.(opts.agentKind) &&
    probes.hasPidSessionReader(opts.agentKind)
  ) {
    const pidSessionId = await readPidSource(probes.readPidSessionId(opts.agentKind, targetPid, opts.pidContext));
    if (pidSessionId) {
      const pidPrefix = opts.pidSourcePrefix ?? opts.argvSourcePrefix;
      return recordHit("pidId", {
        source: `${pidPrefix}:${opts.agentKind}-pid`,
        agent: opts.agentKind,
        kind: "id",
        value: pidSessionId,
      });
    }
  }

  if (opts.readFallback && (opts.isLocal || !opts.fallbackLocalOnly)) {
    const fromFallback = await opts.readFallback();
    if (fromFallback) return recordHit("fallback", fromFallback);
  }

  syncSessionRefLayerCacheWithObservability();
  observability.recordSessionRefMiss("unresolved");
  if (paneId) recordLastSessionRefLayer(paneId, null);
  const resolvedPid = targetPid ?? (typeof opts.pid === "number" ? opts.pid : null);
  log.debug(
    "session_ref_unresolved",
    {
      ...(paneId ? { paneId } : {}),
      agent: opts.agentKind,
      ...(resolvedPid !== null ? { pid: resolvedPid } : {}),
    },
    {
      key: `unresolved:${rateScope}`,
      ...SESSION_REF_LOG_RATE_LIMIT,
    },
  );
  return null;
}
