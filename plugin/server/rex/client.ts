import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { BackendError, type AgentPromptParams, type BackendSubscription, type RequestOptions, type SubscriptionDescriptor } from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentSessionInfo,
  AgentStatus,
  IntegrationListResult,
  PaneInfo,
  PaneListResult,
  PaneProcessInfo,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "../backend/protocol.js";
import { readAgyPidSessionId } from "../harness/agy/paths.js";
import { readClaudePidSessionId } from "../harness/claude/paths.js";
import { extractSessionRefFromArgv } from "../herdr-core/session-resolve.js";
import { mapHcAppToAgentKind } from "../herdr-core/client.js";
import { detectTmuxAgentKind, stripAnsi } from "../tmux/detect.js";
import { listTmuxHookIntegrations } from "../tmux/hooks.js";
import {
  clearRexSessionHook,
  readRexSessionHook,
  rexHookStateDir,
  rexSessionHookFilePath,
  writeRexSessionHook,
  type RexHookStoreOptions,
} from "./hooks.js";
import {
  isRexId,
  isValidRexBlockId,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexTabId,
  parseRexWorkspaceId,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
} from "./ids.js";
import {
  createRexObserver,
  DEFAULT_REX_DEBOUNCE_MS,
  type RexChildProcess,
  type RexObserverSnapshot,
  type RexSpawnFn,
} from "./observer.js";

export {
  clearRexSessionHook,
  isRexId,
  isValidRexBlockId,
  isValidRexSessionId,
  isValidRexUuid,
  isValidRexWindowId,
  parseRexPaneId,
  parseRexTabId,
  parseRexWorkspaceId,
  readRexSessionHook,
  REX_ID_PREFIX,
  rexFocusArgs,
  rexFocusCommand,
  rexHookStateDir,
  rexSessionHookFilePath,
  sanitizeRexBlockFilename,
  toRexPaneId,
  toRexTabId,
  toRexWorkspaceId,
  writeRexSessionHook,
  type RexChildProcess,
  type RexHookStoreOptions,
  type RexSpawnFn,
};

const DEFAULT_REX_TIMEOUT_MS = 5000;
const DEFAULT_PROMPT_ENTER_DELAY_MS = 80;
const CAPTURE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_CAPTURE_MAX_LINES = 2000;

export type RexExecFn = (
  args: readonly string[],
  options?: {
    stdin?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

export interface RexClientOptions {
  /** Path or name of the Superlogical `rex` CLI binary (default `"rex"`). */
  rexBin?: string;
  /** Injectable command runner for offline tests. */
  execRex?: RexExecFn;
  /** Injectable streaming event spawner for offline tests. */
  spawnRex?: RexSpawnFn;
  /** Override `~/.local/state/paseo4herdr/rex-sessions` for `$REX_BLOCK` hooks. */
  hookStateDir?: string;
  /** Override home directory for tests. */
  home?: string;
  /** Override environment variables for tests. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Event reconcile debounce in ms (default 80ms). */
  debounceMs?: number;
  /** Delay between paste event and Enter key on `agent.prompt` (default 80ms). */
  promptEnterDelayMs?: number;
  /** Optional `/proc/<pid>/cmdline` argv enricher (injectable for deterministic tests). */
  readProcArgv?: (pid: number) => Promise<string[] | null>;
}

export interface RexStatusInfo {
  installed: boolean;
  running: boolean;
  version: string | null;
  sessions: number;
  blocks: number;
  diagnostic?: string;
}

interface RawRexSession {
  id: string;
  label: string;
}

interface RawRexWindow {
  id: string;
  sessionId: string;
  label: string;
  index: number;
  active: boolean;
}

interface RawRexBlock {
  id: string;
  sessionId: string;
  windowId: string;
  label: string;
  index: number;
  focused: boolean;
}

interface RexProgramStatus {
  app?: string | null;
  state?: string | null;
  kind?: string | null;
  title?: string | null;
  msg?: string | null;
  progress?: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

function isEnoentBinaryError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  return Boolean(err && err.code === "ENOENT");
}

/** Exit code 4 is Rex's documented "server unreachable" status (`--autostart=false`). */
export function isRexServerUnreachable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  if (e.code === 4 || e.status === 4) return true;
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  return (
    msg.includes("server unreachable") ||
    msg.includes("not running") ||
    msg.includes("no server") ||
    msg.includes("connection refused")
  );
}

/**
 * Validate `rex version --json` output and reject Debian/Fedora's Perl `(R)?ex` binary collision.
 * Superlogical Rex emits JSON containing `rex_version`, `version`, or `api_version`.
 */
export function parseRexVersionJson(stdout: string): string | null {
  const parsed = asRecord(parseJsonSafe(stdout.trim()));
  if (!parsed) return null;
  const ver =
    asString(parsed.rex_version)?.trim() ||
    asString(parsed.version)?.trim() ||
    asString(parsed.cli_version)?.trim() ||
    asString(parsed.server_version)?.trim();
  if (ver) return ver;
  const apiVer = parsed.api_version;
  if (typeof apiVer === "string" && apiVer.trim()) return apiVer.trim();
  if (typeof apiVer === "number" && Number.isFinite(apiVer)) return `api-${apiVer}`;
  return null;
}

/** Convert Rex's OSC 7 `file://host/path` URL (or plain path) to a local POSIX path. */
export function parseRexFileUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.hostname && url.hostname !== "localhost") {
        // `file://devbox/home/alice/repo` -> `/home/alice/repo` (decode percent-encoded UTF-8).
        return decodeURIComponent(url.pathname) || null;
      }
      return fileURLToPath(url);
    } catch {
      const withoutScheme = trimmed.replace(/^file:\/\/[^/]*/i, "");
      try {
        return decodeURIComponent(withoutScheme) || null;
      } catch {
        return withoutScheme || null;
      }
    }
  }
  return null;
}

/** Map Rex OSC 7501 `program_status` record to Herdr `AgentStatus`. */
export function mapRexProgramStatus(status: RexProgramStatus | null | undefined): AgentStatus {
  const state = status?.state?.trim().toLowerCase();
  if (state === "blocked") return "blocked";
  if (state === "working") return "working";
  if (state === "done") return "done";
  if (state === "idle") return "idle";
  if (state === "error") return status?.kind ? "blocked" : "idle";
  return "unknown";
}

/** Translate Herdr key names to Superlogical Rex `send-key` syntax. */
export function mapRexKeyName(key: string): string {
  const raw = key.trim();
  if (!raw) return raw;
  const lower = raw.toLowerCase();
  const parts = lower.split("+");
  const mapped = parts.map((part, idx) => {
    const isModifier = idx < parts.length - 1;
    if (isModifier) {
      if (part === "control" || part === "ctl") return "ctrl";
      if (part === "option" || part === "meta") return "alt";
      return part;
    }
    switch (part) {
      case "esc":
        return "escape";
      case "return":
      case "cr":
        return "enter";
      case "pgup":
      case "page_up":
        return "pageup";
      case "pgdn":
      case "page_down":
        return "pagedown";
      case "del":
        return "delete";
      case "bs":
        return "backspace";
      case "btab":
        return "shift+tab";
      default:
        return part;
    }
  });
  return mapped.join("+");
}

function rollupStatus(statuses: readonly AgentStatus[]): AgentStatus {
  if (statuses.includes("blocked")) return "blocked";
  if (statuses.includes("working")) return "working";
  if (statuses.includes("done")) return "done";
  if (statuses.includes("idle")) return "idle";
  return "unknown";
}

function mapAgentExecutable(kind: string, extraArgs: readonly string[]): string[] {
  const k = kind.trim().toLowerCase();
  switch (k) {
    case "claude":
    case "claude-code":
      return ["claude", ...extraArgs];
    case "codex":
      return ["codex", ...extraArgs];
    case "agy":
    case "antigravity":
    case "antigravity-cli":
      return ["agy", ...extraArgs];
    case "pi":
      return ["pi", ...extraArgs];
    default:
      throw new BackendError("unsupported_agent_kind", `Unsupported Rex agent kind: ${kind}`);
  }
}

function parseProgramStatusPayload(raw: unknown): RexProgramStatus | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const chosen =
      raw.map(asRecord).find((r) => r && asString(r.state) === "blocked") ??
      raw.map(asRecord).find((r) => r && asString(r.state) === "working") ??
      raw.map(asRecord).find((r) => r && asString(r.state));
    return chosen ? extractProgramStatusRecord(chosen) : null;
  }
  const obj = asRecord(raw);
  if (!obj) return null;
  if (asString(obj.state)) return extractProgramStatusRecord(obj);
  if (obj.root) return parseProgramStatusPayload(obj.root);
  if (obj.status) return parseProgramStatusPayload(obj.status);
  if (obj.records) return parseProgramStatusPayload(obj.records);
  if (obj.record) return parseProgramStatusPayload(obj.record);
  return null;
}

function extractProgramStatusRecord(obj: Record<string, unknown>): RexProgramStatus {
  return {
    app: asString(obj.app) ?? null,
    state: asString(obj.state) ?? null,
    kind: asString(obj.kind) ?? null,
    title: asString(obj.title) ?? null,
    msg: asString(obj.msg) ?? asString(obj.message) ?? null,
    progress: asNumber(obj.progress) ?? null,
  };
}

function extractResumeArgvs(raw: unknown): string[][] {
  const out: string[][] = [];
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      if (node.length > 0 && node.every((item) => typeof item === "string")) {
        out.push(node as string[]);
      } else {
        for (const item of node) visit(item);
      }
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    if (Array.isArray(rec.argv) && rec.argv.every((item) => typeof item === "string")) {
      out.push(rec.argv as string[]);
    }
    if (rec.record) visit(rec.record);
    if (rec.records) visit(rec.records);
    if (rec.words && typeof rec.words === "object") {
      for (const val of Object.values(rec.words as Record<string, unknown>)) visit(val);
    }
  };
  visit(raw);
  return out;
}

function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
  const obj = asRecord(raw) ?? {};
  const childRaw = asRecord(obj.child);
  const fgRaw = asRecord(obj.foreground) ?? asRecord(obj.foreground_process);
  const fgPid = asNumber(fgRaw?.pid) ?? asNumber(obj.foreground_pid) ?? null;
  const shellPid = asNumber(childRaw?.pid) ?? asNumber(obj.shell_pid) ?? asNumber(obj.pid) ?? fgPid ?? null;
  const tty = asString(obj.tty) ?? null;

  const fgProcesses: PaneProcessInfo["foreground_processes"] = [];
  const pushProc = (p: Record<string, unknown>) => {
    const pid = asNumber(p.pid);
    if (pid === undefined) return;
    const explicitArgv = Array.isArray(p.argv) ? p.argv.map(String) : [];
    const argv0 = asString(p.argv0) ?? asString(p.invoked_path) ?? asString(p.path) ?? explicitArgv[0] ?? null;
    const name = asString(p.name) ?? asString(p.comm) ?? (argv0 ? basename(argv0) : "");
    const argv = explicitArgv.length > 0 ? explicitArgv : argv0 ? [argv0] : name ? [name] : [];
    fgProcesses.push({
      pid,
      name,
      argv0: argv0 ?? (name || null),
      argv,
      cmdline: asString(p.cmdline) ?? (argv.length > 0 ? argv.join(" ") : null),
      cwd: parseRexFileUrl(asString(p.cwd)) ?? asString(p.cwd) ?? fallbackCwd,
    });
  };

  if (fgRaw) pushProc(fgRaw);
  const listRaw = Array.isArray(obj.foreground_processes)
    ? obj.foreground_processes
    : Array.isArray(obj.processes)
      ? obj.processes
      : Array.isArray(obj.children)
        ? obj.children
        : [];
  for (const item of listRaw) {
    const rec = asRecord(item);
    if (rec && !fgProcesses.some((p) => p.pid === asNumber(rec.pid))) {
      pushProc(rec);
    }
  }

  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: fgPid ?? fgProcesses[0]?.pid ?? shellPid,
    tty,
    foreground_processes: fgProcesses,
  };
}

async function defaultReadProcArgv(pid: number): Promise<string[] | null> {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`);
    const parts = raw.toString("utf8").split("\0").filter((s) => s.length > 0);
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener("abort", done, { once: true });
  });
}

function defaultExecRex(rexBin: string, baseEnv: NodeJS.ProcessEnv): RexExecFn {
  return (args, options) =>
    new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new BackendError("aborted", "rex request aborted"));
        return;
      }
      const child = execFile(
        rexBin,
        [...args],
        {
          encoding: "utf8",
          timeout: options?.timeoutMs ?? DEFAULT_REX_TIMEOUT_MS,
          maxBuffer: options?.maxBuffer ?? 4 * 1024 * 1024,
          signal: options?.signal,
          env: { ...baseEnv, ...(options?.env ?? {}), REX_AUTOSTART: "0" },
        },
        (error, stdout, stderr) => {
          if (error) {
            if (isAbortError(error)) {
              reject(new BackendError("aborted", "rex request aborted"));
              return;
            }
            const enriched = error as NodeJS.ErrnoException & { stderr?: string };
            enriched.stderr = stderr ?? "";
            reject(enriched);
            return;
          }
          resolve({ stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
      if (options?.stdin !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.stdin);
      } else {
        child.stdin?.end();
      }
    });
}

function sanitizeBracketedText(text: string): string {
  return text.replace(/\x1b\[20[01]~|\0/g, "");
}

function posixQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Superlogical `Rex` CLI backend implementing `PaneBackendClient`.
 * Enforces `--autostart=false` + `REX_AUTOSTART=0` on every call and validates `rex version --json`
 * so Debian/Fedora Perl `(R)?ex` is never misidentified as Superlogical Rex.
 */
export class RexClient {
  private readonly rexBin: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly execRex: RexExecFn;
  private readonly spawnRex?: RexSpawnFn;
  private readonly hookOpts: RexHookStoreOptions;
  private readonly debounceMs: number;
  private readonly promptEnterDelayMs: number;
  private readonly readProcArgv: (pid: number) => Promise<string[] | null>;
  private readonly customNames = new Map<string, string | null>();
  private readonly revisionByBlock = new Map<string, number>();
  private readonly pendingLaunches = new Map<string, { name: string; kind: string; startedAt: number }>();

  constructor(options: RexClientOptions = {}) {
    this.rexBin = options.rexBin ?? "rex";
    this.baseEnv = { ...(options.env ?? process.env), REX_AUTOSTART: "0" };
    this.execRex = options.execRex ?? defaultExecRex(this.rexBin, this.baseEnv);
    this.spawnRex = options.spawnRex;
    this.hookOpts = {
      hookStateDir: options.hookStateDir,
      home: options.home,
      env: options.env,
    };
    this.debounceMs = options.debounceMs ?? DEFAULT_REX_DEBOUNCE_MS;
    this.promptEnterDelayMs = options.promptEnterDelayMs ?? DEFAULT_PROMPT_ENTER_DELAY_MS;
    this.readProcArgv = options.readProcArgv ?? (options.execRex ? async () => null : defaultReadProcArgv);
  }

  private nextRevision(blockId: string): number {
    const next = (this.revisionByBlock.get(blockId) ?? 0) + 1;
    this.revisionByBlock.set(blockId, next);
    return next;
  }

  private runServer(
    args: readonly string[],
    options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number; maxBuffer?: number },
  ): Promise<{ stdout: string; stderr: string }> {
    return this.execRex(["--autostart=false", ...args], {
      ...options,
      env: this.baseEnv,
    });
  }

  /** Probe Rex installation (rejecting Perl `(R)?ex`) and live server status without autostarting. */
  async rexStatus(options: RequestOptions = {}): Promise<RexStatusInfo> {
    let version: string | null = null;
    try {
      const { stdout } = await this.execRex(["version", "--json"], {
        signal: options.signal,
        env: this.baseEnv,
      });
      version = parseRexVersionJson(stdout);
      if (!version) {
        return {
          installed: false,
          running: false,
          version: null,
          sessions: 0,
          blocks: 0,
          diagnostic: "Found non-Superlogical rex binary (expected JSON from 'rex version --json')",
        };
      }
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return {
        installed: false,
        running: false,
        version: null,
        sessions: 0,
        blocks: 0,
        diagnostic: isEnoentBinaryError(error)
          ? "rex binary not found on PATH"
          : `rex version check failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    try {
      const { stdout } = await this.runServer(["server", "status", "--json"], { signal: options.signal });
      const statusObj = asRecord(parseJsonSafe(stdout));
      const sessionsList = await this.rawListSessions(options).catch(() => []);
      const blocksList = await this.rawListBlocks(options).catch(() => []);
      const reportedSessions = asNumber(statusObj?.sessions) ?? asNumber(statusObj?.session_count);
      const reportedBlocks = asNumber(statusObj?.blocks) ?? asNumber(statusObj?.block_count);
      return {
        installed: true,
        running: true,
        version: asString(statusObj?.rex_version)?.trim() || asString(statusObj?.version)?.trim() || version,
        sessions: reportedSessions ?? sessionsList.length,
        blocks: reportedBlocks ?? blocksList.length,
      };
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      if (isRexServerUnreachable(error)) {
        return {
          installed: true,
          running: false,
          version,
          sessions: 0,
          blocks: 0,
          diagnostic: "Rex installed (no active Rex server running)",
        };
      }
      return {
        installed: true,
        running: false,
        version,
        sessions: 0,
        blocks: 0,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Herdr-compatible version/health probe. Throws `rex_unavailable` if Rex is not installed or stopped. */
  async ping(options: RequestOptions = {}): Promise<PingResult> {
    const status = await this.rexStatus(options);
    if (!status.installed || !status.running) {
      throw new BackendError("rex_unavailable", status.diagnostic ?? "Rex server is unavailable");
    }
    const cleanVer = (status.version ?? "unknown").replace(/[^A-Za-z0-9._-]/g, "");
    return {
      type: "pong",
      version: `0.9.5+rex.${cleanVer}`,
      protocol: 1,
      capabilities: {
        backend: "rex",
        rexVersion: status.version,
        running: status.running,
        sessions: status.sessions,
        blocks: status.blocks,
      },
    };
  }

  /** Report status of installed lightweight session hooks (Rex natively supports OSC 7501/7577 too). */
  async integrationList(_options: RequestOptions = {}): Promise<IntegrationListResult> {
    const integrations = await listTmuxHookIntegrations({
      home: this.hookOpts.home,
      env: this.hookOpts.env,
    });
    return {
      type: "integration_list",
      integrations: integrations.map((item) => ({
        ...item,
        label: item.label.replace("(tmux hook)", "(rex)"),
      })),
    };
  }

  /** Unified `PaneBackendClient.request` dispatch. */
  async request(method: string, params: Record<string, unknown> = {}, options: RequestOptions = {}): Promise<unknown> {
    switch (method) {
      case "ping":
        return this.ping(options);
      case "integration.list":
        return this.integrationList(options);
      case "workspace.list":
        return this.listWorkspaces(options);
      case "workspace.create":
        return this.createWorkspace(
          {
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            label: typeof params.label === "string" ? params.label : undefined,
          },
          options,
        );
      case "workspace.close":
        return this.closeWorkspace(String(params.workspace_id ?? ""), options);
      case "tab.list":
        return this.listTabs(options);
      case "tab.create":
        return this.createTab(
          {
            workspaceId: typeof params.workspace_id === "string" ? params.workspace_id : undefined,
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            label: typeof params.label === "string" ? params.label : undefined,
          },
          options,
        );
      case "tab.close":
        return this.closeTab(String(params.tab_id ?? ""), options);
      case "pane.list":
        return this.listPanes(options);
      case "pane.close":
        return this.closePane(String(params.pane_id ?? ""), options);
      case "pane.process_info":
        return this.paneProcessInfo(String(params.pane_id ?? ""), options);
      case "pane.read":
        return this.readPane(
          String(params.pane_id ?? ""),
          {
            source: typeof params.source === "string" ? params.source : undefined,
            lines: typeof params.lines === "number" ? params.lines : undefined,
            stripAnsi: typeof params.strip_ansi === "boolean" ? params.strip_ansi : true,
          },
          options,
        );
      case "pane.send_keys":
        return this.paneSendKeys(
          String(params.pane_id ?? ""),
          Array.isArray(params.keys) ? params.keys.map(String) : [],
          options,
        );
      case "pane.send_text":
        return this.sendText(
          String(params.pane_id ?? ""),
          String(params.text ?? ""),
          options,
          params.bracketed === true,
        );
      case "agent.list":
        return this.agentList(options);
      case "agent.get":
        return this.agentGet(String(params.target ?? ""), options);
      case "agent.rename":
        return this.renameAgent(
          String(params.target ?? ""),
          typeof params.name === "string" ? params.name : null,
          options,
        );
      case "agent.start":
        return this.startAgent(
          {
            name: typeof params.name === "string" ? params.name : undefined,
            kind: String(params.kind ?? ""),
            paneId: typeof params.pane_id === "string" ? params.pane_id : undefined,
            workspaceId: typeof params.workspace_id === "string" ? params.workspace_id : undefined,
            tabId: typeof params.tab_id === "string" ? params.tab_id : undefined,
            cwd: typeof params.cwd === "string" ? params.cwd : undefined,
            args: Array.isArray(params.args) ? params.args.map(String) : [],
          },
          options,
        );
      case "agent.prompt":
        return this.agentPrompt(
          {
            target: String(params.target ?? ""),
            text: String(params.text ?? ""),
          },
          options,
          params.allowWorking === true,
        );
      default:
        throw new BackendError("unknown_method", `Rex backend does not implement method: ${method}`);
    }
  }

  /** Push-based subscription backed by `rex --autostart=false events --all --json`. */
  subscribe(
    subscriptions: SubscriptionDescriptor[],
    options: { signal?: AbortSignal } = {},
  ): BackendSubscription {
    return createRexObserver({
      rexBin: this.rexBin,
      env: this.baseEnv,
      spawnRex: this.spawnRex,
      snapshot: (signal) => this.snapshotState({ signal }),
      subscriptions,
      signal: options.signal,
      debounceMs: this.debounceMs,
    });
  }

  async listWorkspaces(options: RequestOptions = {}): Promise<WorkspaceListResult> {
    const [sessions, windows, { panes }] = await Promise.all([
      this.rawListSessions(options),
      this.rawListWindows(options),
      this.snapshotState(options),
    ]);

    const workspaces = sessions.map((session, idx) => {
      const wsId = toRexWorkspaceId(session.id);
      const wsPanes = panes.filter((p) => p.workspace_id === wsId);
      const wsWindows = windows.filter((w) => w.sessionId === session.id);
      const activeWin = wsWindows.find((w) => w.active) ?? wsWindows[0];
      return {
        workspace_id: wsId,
        number: idx + 1,
        label: session.label || session.id.slice("session:".length),
        focused: wsPanes.some((p) => p.focused),
        pane_count: wsPanes.length,
        tab_count: wsWindows.length || 1,
        active_tab_id: activeWin ? toRexTabId(activeWin.id) : (wsPanes[0]?.tab_id ?? null),
        agent_status: rollupStatus(wsPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "workspace_list", workspaces };
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const args = ["new"];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--json");

    const { stdout } = await this.runServer(args, { signal: options.signal });
    const created = asRecord(parseJsonSafe(stdout));
    const rawSessionId = asString(created?.session_id) ?? asString(created?.id);
    if (!rawSessionId) {
      throw new BackendError("rex_error", `Unexpected 'rex new --json' output: ${stdout.trim()}`);
    }
    const sessionId = rawSessionId.startsWith("session:") ? rawSessionId : `session:${rawSessionId}`;

    const initialWindows = Array.isArray(created?.initial_windows) ? created.initial_windows : [];
    const firstInitWin = asRecord(initialWindows[0]);
    let windowId = asString(created?.window_id) ?? asString(firstInitWin?.window_id);
    let blockId =
      asString(created?.block_id) ??
      (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined) ??
      (Array.isArray(firstInitWin?.block_ids) ? asString(firstInitWin.block_ids[0]) : undefined);

    if (!windowId || !blockId) {
      const [windows, blocks] = await Promise.all([
        this.rawListWindows(options),
        this.rawListBlocks(options),
      ]);
      windowId = windowId ?? windows.find((w) => w.sessionId === sessionId)?.id;
      blockId = blockId ?? blocks.find((b) => b.sessionId === sessionId)?.id;
    }
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Created Rex session ${sessionId} without initial window/block`);
    }

    const wsId = toRexWorkspaceId(sessionId);
    const tabId = toRexTabId(windowId);
    const paneId = toRexPaneId(blockId);
    return {
      type: "workspace_created",
      workspace: { workspace_id: wsId },
      tab: { tab_id: tabId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const sessionId = parseRexWorkspaceId(workspaceId);
    if (!sessionId) throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${workspaceId}`);
    await this.runServer(["kill", sessionId], { signal: options.signal });
    return { type: "ok" };
  }

  async listTabs(options: RequestOptions = {}): Promise<TabListResult> {
    const [windows, { panes }] = await Promise.all([
      this.rawListWindows(options),
      this.snapshotState(options),
    ]);
    const tabs = windows.map((win) => {
      const wsId = toRexWorkspaceId(win.sessionId);
      const tabId = toRexTabId(win.id);
      const tabPanes = panes.filter((p) => p.tab_id === tabId);
      return {
        tab_id: tabId,
        workspace_id: wsId,
        number: win.index + 1,
        label: win.label || `Window ${win.index + 1}`,
        focused: win.active || tabPanes.some((p) => p.focused),
        pane_count: tabPanes.length,
        agent_status: rollupStatus(tabPanes.map((p) => p.agent_status)),
      };
    });
    return { type: "tab_list", tabs };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    let sessionId = params.workspaceId ? parseRexWorkspaceId(params.workspaceId) : null;
    if (params.workspaceId && !sessionId) {
      throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${params.workspaceId}`);
    }
    if (!sessionId) {
      const sessions = await this.rawListSessions(options);
      if (sessions.length === 0) {
        const created = await this.createWorkspace({ cwd: params.cwd, label: params.label ?? "paseo" }, options);
        return {
          type: "tab_created",
          tab: { tab_id: created.tab.tab_id, workspace_id: created.workspace.workspace_id },
          root_pane: created.root_pane,
        };
      }
      sessionId = sessions[0]!.id;
    }

    const args = ["window", "new", "-s", sessionId];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--focus=false", "--json");

    const { stdout } = await this.runServer(args, { signal: options.signal });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id) ?? asString(created?.id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex window new --json' output: ${stdout.trim()}`);
    }
    const wsId = toRexWorkspaceId(sessionId);
    const tabId = toRexTabId(windowId);
    const paneId = toRexPaneId(blockId);
    return {
      type: "tab_created",
      tab: { tab_id: tabId, workspace_id: wsId },
      root_pane: {
        pane_id: paneId,
        terminal_id: paneId,
        workspace_id: wsId,
        tab_id: tabId,
        cwd: params.cwd ?? null,
        foreground_cwd: params.cwd ?? null,
      },
    };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const windowId = parseRexTabId(tabId);
    if (!windowId) throw new BackendError("invalid_params", `Invalid Rex tab_id: ${tabId}`);
    const windows = await this.rawListWindows(options);
    const match = windows.find((w) => w.id === windowId);
    if (!match) throw new BackendError("tab_not_found", `Rex window not found: ${tabId}`);
    await this.runServer(["window", "close", "-s", match.sessionId, windowId], { signal: options.signal });
    return { type: "ok" };
  }

  async closePane(paneId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    await this.runServer(["block", "close", "-s", block.sessionId, block.id], { signal: options.signal });
    await clearRexSessionHook(block.id, this.hookOpts);
    return { type: "ok" };
  }

  async listPanes(options: RequestOptions = {}): Promise<PaneListResult> {
    const { panes } = await this.snapshotState(options);
    return { type: "pane_list", panes };
  }

  async paneProcessInfo(paneId: string, options: RequestOptions = {}): Promise<PaneProcessInfoResult> {
    const block = await this.resolveBlockTarget(paneId, options);
    const [procRaw, pwd] = await Promise.all([
      this.blockCallJson(block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.sessionId, block.id, options),
    ]);
    const proc = parseProcessPayload(toRexPaneId(block.id), procRaw, pwd);
    await this.enrichProcessArgv(proc);
    return {
      type: "pane_process_info",
      process_info: proc,
    };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const block = await this.resolveBlockTarget(paneId, options);
    const format = params.stripAnsi === false ? "vt" : "text";
    const { stdout } = await this.runServer(
      ["capture", "-s", block.sessionId, "-b", block.id, `--format=${format}`, "--trim"],
      { signal: options.signal, maxBuffer: CAPTURE_MAX_BUFFER_BYTES },
    );
    const cleaned = params.stripAnsi === false ? stdout : stripAnsi(stdout);
    const requestedLines = params.lines && params.lines > 0
      ? Math.min(params.lines, DEFAULT_CAPTURE_MAX_LINES)
      : DEFAULT_CAPTURE_MAX_LINES;
    const allLines = cleaned.split("\n");
    const sliced = allLines.length > requestedLines ? allLines.slice(-requestedLines).join("\n") : cleaned;
    return {
      type: "pane_read",
      read: {
        pane_id: toRexPaneId(block.id),
        text: sliced,
      },
    };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapRexKeyName).filter(Boolean);
    if (!mapped.length) return { type: "ok" };
    await this.runServer(["send-key", "-s", block.sessionId, "-b", block.id, ...mapped], {
      signal: options.signal,
    });
    return { type: "ok" };
  }

  async sendText(
    paneId: string,
    text: string,
    options: RequestOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const block = await this.resolveBlockTarget(paneId, options);
    if (!text) return { type: "ok" };
    const payload = bracketed ? sanitizeBracketedText(text) : text;
    if (!payload) return { type: "ok" };
    if (bracketed) {
      // `block.event` with `type: "paste"` delivers a genuine bracketed paste (without Enter) when the TUI enables mode 2004.
      const eventJson = JSON.stringify({
        block_id: block.id,
        event: { type: "paste", payload: { text: payload } },
      });
      await this.runServer(["api", "call", "-s", block.sessionId, "block.event", eventJson], {
        signal: options.signal,
      });
      return { type: "ok" };
    }
    // `rex send` sends exact UTF-8 text from stdin without adding a newline.
    await this.runServer(["send", "-s", block.sessionId, "-b", block.id], {
      stdin: payload,
      signal: options.signal,
    });
    return { type: "ok" };
  }

  async agentList(options: RequestOptions = {}): Promise<AgentListResult> {
    const { agents } = await this.snapshotState(options);
    return { type: "agent_list", agents };
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agents } = await this.snapshotState(options);
    const blockId = parseRexPaneId(target);
    const nsTarget = blockId ? toRexPaneId(blockId) : target;
    const found = agents.find(
      (a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target,
    );
    if (!found) throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const blockId = parseRexPaneId(agent.pane_id)!;
    const trimmed = name?.trim() || null;
    this.customNames.set(blockId, trimmed);
    return { type: "agent_info", agent: { ...agent, name: trimmed, revision: this.nextRevision(blockId) } };
  }

  async startAgent(
    params: {
      name?: string;
      kind: string;
      paneId?: string;
      workspaceId?: string;
      tabId?: string;
      cwd?: string;
      args?: readonly string[];
    },
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    const extraArgs = params.args ?? [];
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs);

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell block so the shell inherits login PATH and no duplicate orphan block is created.
    if (params.paneId) {
      const block = await this.resolveBlockTarget(params.paneId, options);
      const { pane } = await this.inspectBlock(block, options);
      if (pane.agent !== null) {
        throw new BackendError("agent_pane_busy", `Rex block ${params.paneId} is already running an agent`);
      }
      const agentName = params.name?.trim() || `${params.kind}-${block.id}`;
      this.customNames.set(block.id, agentName);
      const commandLine = argv.map(posixQuote).join(" ");
      await this.runServer(["send", "-s", block.sessionId, "-b", block.id], {
        stdin: commandLine,
        signal: options.signal,
      });
      await this.runServer(["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
        signal: options.signal,
      });
      this.pendingLaunches.set(block.id, { name: agentName, kind: params.kind, startedAt: Date.now() });
      const paneId = toRexPaneId(block.id);
      const wsId = toRexWorkspaceId(block.sessionId);
      const tabId = toRexTabId(block.windowId);
      const agent: AgentInfo = {
        terminal_id: paneId,
        name: agentName,
        agent: null,
        title: agentName,
        terminal_title: pane.terminal_title ?? null,
        terminal_title_stripped: pane.terminal_title_stripped ?? null,
        display_agent: params.kind,
        agent_status: "unknown",
        screen_detection_skipped: false,
        state_labels: {},
        tokens: {},
        agent_session: null,
        workspace_id: wsId,
        tab_id: tabId,
        pane_id: paneId,
        focused: block.focused,
        launch_pending: true,
        interactive_ready: false,
        state_change_seq: 0,
        completion_seq: null,
        cwd: pane.cwd ?? params.cwd ?? null,
        foreground_cwd: pane.foreground_cwd ?? pane.cwd ?? params.cwd ?? null,
        revision: this.nextRevision(block.id),
      };
      return { type: "agent_started", agent };
    }

    let sessionId = params.workspaceId ? parseRexWorkspaceId(params.workspaceId) : null;
    if (!sessionId && params.tabId) {
      const winId = parseRexTabId(params.tabId);
      if (winId) {
        const wins = await this.rawListWindows(options);
        sessionId = wins.find((w) => w.id === winId)?.sessionId ?? null;
      }
    }
    if (!sessionId) {
      const sessions = await this.rawListSessions(options);
      if (sessions.length > 0) {
        sessionId = sessions[0]!.id;
      } else {
        const ws = await this.createWorkspace({ cwd: params.cwd, label: "paseo" }, options);
        sessionId = parseRexWorkspaceId(ws.workspace.workspace_id)!;
      }
    }

    const args = ["run", "-s", sessionId];
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--keep-open", "--focus=false", "--json", "--", ...argv);

    const { stdout } = await this.runServer(args, { signal: options.signal });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex run --json' output: ${stdout.trim()}`);
    }
    if (params.name?.trim()) {
      this.customNames.set(blockId, params.name.trim());
    }

    const wsId = toRexWorkspaceId(sessionId);
    const tabId = toRexTabId(windowId);
    const paneId = toRexPaneId(blockId);
    const agent: AgentInfo = {
      terminal_id: paneId,
      name: params.name?.trim() || null,
      agent: null,
      title: params.name?.trim() || params.kind,
      terminal_title: null,
      terminal_title_stripped: null,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: wsId,
      tab_id: tabId,
      pane_id: paneId,
      focused: false,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: 0,
      completion_seq: null,
      cwd: params.cwd ?? null,
      foreground_cwd: params.cwd ?? null,
      revision: this.nextRevision(blockId),
    };
    return { type: "agent_started", agent };
  }

  async agentPrompt(
    params: AgentPromptParams,
    options: RequestOptions = {},
    allowWorking = false,
  ): Promise<AgentPromptedResult> {
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    const { agent } = await this.agentGet(params.target, options);
    if (!agent.agent) {
      throw new BackendError("agent_not_found", `No active coding agent in Rex pane: ${params.target}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (agent.agent_status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    const block = await this.resolveBlockTarget(agent.pane_id, options);
    const eventJson = JSON.stringify({
      block_id: block.id,
      event: { type: "paste", payload: { text: sanitizeBracketedText(params.text) } },
    });
    await this.runServer(["api", "call", "-s", block.sessionId, "block.event", eventJson], {
      signal: options.signal,
    });
    await sleepMs(this.promptEnterDelayMs, options.signal);
    await this.runServer(["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
      signal: options.signal,
    });
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        state_change_seq: agent.state_change_seq + 1,
        revision: this.nextRevision(block.id),
      },
    };
  }

  /** Capture full pane + agent snapshot across all live Rex sessions/blocks. */
  async snapshotState(options: RequestOptions = {}): Promise<RexObserverSnapshot> {
    const blocks = await this.rawListBlocks(options);
    const panes: PaneInfo[] = [];
    const agents: AgentInfo[] = [];

    for (const block of blocks) {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      const mapped = await this.inspectBlock(block, options);
      panes.push(mapped.pane);
      if (mapped.agent) agents.push(mapped.agent);
    }
    return { panes, agents };
  }

  private async inspectBlock(
    block: RawRexBlock,
    options: RequestOptions,
  ): Promise<{ pane: PaneInfo; agent: AgentInfo | null }> {
    const paneId = toRexPaneId(block.id);
    const workspaceId = toRexWorkspaceId(block.sessionId);
    const tabId = toRexTabId(block.windowId);

    const [procRaw, pwd, titleRaw, progStatusRaw] = await Promise.all([
      this.blockCallJson(block.sessionId, block.id, "process", options),
      this.blockCallPwd(block.sessionId, block.id, options),
      this.blockCallTitle(block.sessionId, block.id, options),
      this.blockCallJson(block.sessionId, block.id, "program_status", options),
    ]);

    const proc = parseProcessPayload(paneId, procRaw, pwd);
    await this.enrichProcessArgv(proc);
    const progStatus = parseProgramStatusPayload(progStatusRaw);
    const agentFromStatus = mapHcAppToAgentKind(progStatus?.app);
    const agentKind = agentFromStatus ?? detectTmuxAgentKind(proc);
    const status = mapRexProgramStatus(progStatus);

    let agentSession: AgentSessionInfo | null = null;
    if (agentKind) {
      agentSession = await this.resolveBlockSessionRef(block, agentKind, proc, options);
    }

    const customName = this.customNames.get(block.id) ?? null;
    const rawTitle = progStatus?.title?.trim() || progStatus?.msg?.trim() || titleRaw || block.label || null;
    const cwd = pwd ?? proc.foreground_processes[0]?.cwd ?? null;
    const fgCwd = proc.foreground_processes[0]?.cwd ?? cwd;
    const revision = this.revisionByBlock.get(block.id) ?? 1;

    const pane: PaneInfo = {
      pane_id: paneId,
      terminal_id: paneId,
      workspace_id: workspaceId,
      tab_id: tabId,
      focused: block.focused,
      number: block.index + 1,
      cwd,
      foreground_cwd: fgCwd,
      restore_error: null,
      label: customName ?? rawTitle,
      agent: agentKind,
      title: rawTitle,
      terminal_title: titleRaw,
      terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
      display_agent: agentKind,
      agent_status: status,
      state_labels: {},
      tokens: {},
      agent_session: agentSession,
      scroll: null,
      revision,
    };

    if (agentKind !== null) {
      this.pendingLaunches.delete(block.id);
    }
    const rawPending = this.pendingLaunches.get(block.id);
    const pendingLaunch =
      rawPending && Date.now() - rawPending.startedAt < 60_000
        ? rawPending
        : (rawPending ? (this.pendingLaunches.delete(block.id), undefined) : undefined);

    const agent: AgentInfo | null = agentKind
      ? {
          terminal_id: paneId,
          name: customName,
          agent: agentKind,
          title: rawTitle,
          terminal_title: titleRaw,
          terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
          display_agent: agentKind,
          agent_status: status,
          screen_detection_skipped: Boolean(progStatus?.state),
          state_labels: {},
          tokens: {},
          agent_session: agentSession,
          workspace_id: workspaceId,
          tab_id: tabId,
          pane_id: paneId,
          focused: block.focused,
          launch_pending: false,
          interactive_ready: status === "idle" || status === "done",
          state_change_seq: 0,
          completion_seq: null,
          cwd,
          foreground_cwd: fgCwd,
          revision,
        }
      : pendingLaunch
        ? {
            terminal_id: paneId,
            name: customName ?? pendingLaunch.name,
            agent: null,
            title: rawTitle ?? pendingLaunch.name,
            terminal_title: titleRaw,
            terminal_title_stripped: titleRaw ? stripAnsi(titleRaw) : null,
            display_agent: pendingLaunch.kind,
            agent_status: "unknown",
            screen_detection_skipped: false,
            state_labels: {},
            tokens: {},
            agent_session: null,
            workspace_id: workspaceId,
            tab_id: tabId,
            pane_id: paneId,
            focused: block.focused,
            launch_pending: true,
            interactive_ready: false,
            state_change_seq: 0,
            completion_seq: null,
            cwd,
            foreground_cwd: fgCwd,
            revision,
          }
        : null;

    return { pane, agent };
  }

  private async resolveBlockSessionRef(
    block: RawRexBlock,
    agentKind: string,
    proc: PaneProcessInfo,
    options: RequestOptions,
  ): Promise<AgentSessionInfo | null> {
    // Layer 1: Lightweight `$REX_BLOCK` hook file
    const fromHook = await readRexSessionHook(block.id, agentKind, this.hookOpts);
    if (fromHook) return fromHook;

    // Layer 2: Foreground process argv resume flags
    const fgProc = proc.foreground_processes[0];
    const fromArgv = extractSessionRefFromArgv(agentKind, fgProc?.argv);
    if (fromArgv) return { source: `rex:${agentKind}`, agent: agentKind, ...fromArgv };

    // Layer 3: Native PID session records (Claude `~/.claude/sessions/<fgPid>.json`, Antigravity `/proc/<fgPid>/fd/*` lock)
    if (agentKind === "claude") {
      const fgPid = proc.foreground_process_group_id ?? fgProc?.pid ?? null;
      if (fgPid !== null) {
        const pidSessionId = await readClaudePidSessionId(fgPid, {
          home: this.hookOpts.home,
          env: this.hookOpts.env,
        });
        if (pidSessionId) {
          return { source: "rex:claude-pid", agent: "claude", kind: "id", value: pidSessionId };
        }
      }
    }
    if (agentKind === "agy") {
      const fgPid = fgProc?.pid ?? proc.foreground_process_group_id ?? null;
      if (fgPid !== null) {
        const pidSessionId = await readAgyPidSessionId(fgPid, {
          home: this.hookOpts.home,
          env: this.hookOpts.env,
        });
        if (pidSessionId) {
          return { source: "rex:agy-pid", agent: "agy", kind: "id", value: pidSessionId };
        }
      }
    }

    // Layer 4: Native OSC 7577 `program_resume_records`
    const resumeRaw = await this.blockCallJson(block.sessionId, block.id, "program_resume_records", options);
    for (const argv of extractResumeArgvs(resumeRaw)) {
      const ref = extractSessionRefFromArgv(agentKind, argv);
      if (ref) return { source: `rex:resume:${agentKind}`, agent: agentKind, ...ref };
    }
    return null;
  }

  private async resolveBlockTarget(paneId: string, options: RequestOptions): Promise<RawRexBlock> {
    const blockId = parseRexPaneId(paneId);
    if (!blockId) throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    const blocks = await this.rawListBlocks(options);
    const match = blocks.find((b) => b.id === blockId);
    if (!match) throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
    return match;
  }

  private async blockCallJson(
    sessionId: string,
    blockId: string,
    method: string,
    options: RequestOptions,
  ): Promise<unknown> {
    try {
      const { stdout } = await this.runServer(["block", "call", "-s", sessionId, "-b", blockId, method], {
        signal: options.signal,
      });
      return parseJsonSafe(stdout);
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallPwd(
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.runServer(["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parseRexFileUrl(parsed);
      const obj = asRecord(parsed);
      if (obj) return parseRexFileUrl(asString(obj.pwd) ?? asString(obj.url) ?? asString(obj.path));
      return parseRexFileUrl(trimmed);
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async blockCallTitle(
    sessionId: string,
    blockId: string,
    options: RequestOptions,
  ): Promise<string | null> {
    try {
      const { stdout } = await this.runServer(["block", "call", "-s", sessionId, "-b", blockId, "title"], {
        signal: options.signal,
      });
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      const parsed = parseJsonSafe(trimmed);
      if (typeof parsed === "string") return parsed.trim() || null;
      const obj = asRecord(parsed);
      if (obj) return asString(obj.title)?.trim() || null;
      return trimmed;
    } catch (error) {
      if (error instanceof BackendError && error.code === "aborted") throw error;
      return null;
    }
  }

  private async rawListSessions(options: RequestOptions): Promise<RawRexSession[]> {
    try {
      const { stdout } = await this.runServer(["ls", "--json"], { signal: options.signal });
      const parsed = parseJsonSafe(stdout);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.sessions)
          ? (asRecord(parsed)!.sessions as unknown[])
          : [];
      const out: RawRexSession[] = [];
      for (const item of list) {
        const rec = asRecord(item);
        if (!rec) continue;
        const rawId = asString(rec.session_id) ?? asString(rec.id);
        if (!rawId) continue;
        const id = rawId.startsWith("session:") ? rawId : `session:${rawId}`;
        if (!isValidRexSessionId(id)) continue;
        out.push({ id, label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "" });
      }
      return out;
    } catch (error) {
      if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      throw error;
    }
  }

  private async enrichProcessArgv(proc: PaneProcessInfo): Promise<void> {
    const fg = proc.foreground_processes[0];
    if (!fg || (fg.argv?.length ?? 0) > 1) return;
    const fullArgv = await this.readProcArgv(fg.pid);
    if (fullArgv && fullArgv.length > 0) {
      fg.argv = fullArgv;
      fg.argv0 = fullArgv[0] ?? fg.argv0;
      fg.cmdline = fullArgv.join(" ");
    }
  }

  private async rawListWindows(options: RequestOptions): Promise<RawRexWindow[]> {
    const sessions = await this.rawListSessions(options);
    const out: RawRexWindow[] = [];
    for (const session of sessions) {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      try {
        const { stdout } = await this.runServer(["window", "ls", "-s", session.id, "--json"], {
          signal: options.signal,
        });
        const parsed = parseJsonSafe(stdout);
        const root = asRecord(parsed);
        const activeWindowId = asString(root?.active_window_id) ?? null;
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(root?.windows)
            ? (root.windows as unknown[])
            : [];
        for (let i = 0; i < list.length; i++) {
          const rec = asRecord(list[i]);
          if (!rec) continue;
          const rawId = asString(rec.window_id) ?? asString(rec.id);
          if (!rawId) continue;
          const id = rawId.startsWith("window:") ? rawId : `window:${rawId}`;
          if (!isValidRexWindowId(id)) continue;
          out.push({
            id,
            sessionId: session.id,
            label: asString(rec.label)?.trim() ?? asString(rec.name)?.trim() ?? "",
            index: asNumber(rec.index) ?? i,
            active: activeWindowId ? id === activeWindowId : (rec.active === true || rec.focused === true),
          });
        }
      } catch (error) {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      }
    }
    return out;
  }

  private async rawListBlocks(options: RequestOptions): Promise<RawRexBlock[]> {
    const sessions = await this.rawListSessions(options);
    const out: RawRexBlock[] = [];
    for (const session of sessions) {
      if (options.signal?.aborted) throw new BackendError("aborted", "rex request aborted");
      try {
        const [winRes, blkRes] = await Promise.all([
          this.runServer(["window", "ls", "-s", session.id, "--json"], { signal: options.signal }).catch(() => ({ stdout: "", stderr: "" })),
          this.runServer(["block", "ls", "-s", session.id, "--json"], { signal: options.signal }),
        ]);
        const winRoot = asRecord(parseJsonSafe(winRes.stdout));
        const activeWindowId = asString(winRoot?.active_window_id) ?? null;
        const focusedBlockIds = new Set<string>();
        const winList = Array.isArray(winRoot?.windows) ? (winRoot.windows as unknown[]) : [];
        for (const w of winList) {
          const wRec = asRecord(w);
          const wId = asString(wRec?.window_id);
          const fb = asString(wRec?.focused_block_id);
          if (fb && (!activeWindowId || wId === activeWindowId)) focusedBlockIds.add(fb);
        }

        const parsed = parseJsonSafe(blkRes.stdout);
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray(asRecord(parsed)?.blocks)
            ? (asRecord(parsed)!.blocks as unknown[])
            : [];
        for (let i = 0; i < list.length; i++) {
          const rec = asRecord(list[i]);
          if (!rec) continue;
          const creator = asString(rec.creator_name) ?? asString(rec.creator);
          if (creator && creator !== "com.superlogical.terminal") continue;
          const rawId = asString(rec.block_id) ?? asString(rec.id);
          const rawWid = asString(rec.window_id) ?? asString(rec.windowId);
          if (!rawId || !rawWid) continue;
          const id = rawId.startsWith("block:") ? rawId : `block:${rawId}`;
          const windowId = rawWid.startsWith("window:") ? rawWid : `window:${rawWid}`;
          if (!isValidRexBlockId(id) || !isValidRexWindowId(windowId)) continue;
          out.push({
            id,
            sessionId: session.id,
            windowId,
            label: asString(rec.label)?.trim() ?? asString(rec.title)?.trim() ?? "",
            index: asNumber(rec.index) ?? i,
            focused: focusedBlockIds.size > 0 ? focusedBlockIds.has(id) : (rec.focused === true || rec.active === true),
          });
        }
      } catch (error) {
        if (error instanceof BackendError && error.code === "aborted") throw error;
        if (isRexServerUnreachable(error) || isEnoentBinaryError(error)) return [];
      }
    }
    return out;
  }
}

/** Factory creating a `RexClient` implementing `PaneBackendClient` over Superlogical `rex`. */
export function createRexClient(options: RexClientOptions = {}): RexClient {
  return new RexClient(options);
}
