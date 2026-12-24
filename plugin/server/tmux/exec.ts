import { execFile } from "node:child_process";
import { BackendError, type RequestOptions } from "../backend/types.js";

const DEFAULT_TMUX_TIMEOUT_MS = 5000;
/** Message of tmux's `BackendError("aborted", ...)`, passed to the shared `raceAbort`. */
export const TMUX_ABORT_MESSAGE = "tmux request aborted";
/** Tab delimiter used in `tmux -F` format strings (`tmux` octal-escapes non-tab C0 control chars like `\x1f`). */
export const TMUX_FIELD_SEP = "\t";
/**
 * Global flags for every spawned tmux client. `-u`: without a UTF-8 `LC_ALL` / `LC_CTYPE` / `LANG` (a launchd or
 * systemd service), tmux prints each tab and non-ASCII character of its output as `_`. A flag rather than an env
 * override, because the client that starts the server passes its environment on to every pane.
 */
const TMUX_GLOBAL_ARGS = ["-u"] as const;

export type TmuxExecFn = (
  args: readonly string[],
  options?: { stdin?: string; signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

function abortErrorForSignal(signal: AbortSignal | undefined): BackendError {
  return signal?.reason instanceof BackendError ? signal.reason : new BackendError("aborted", TMUX_ABORT_MESSAGE);
}

/**
 * Build the unscoped tmux command runner (`execTmux` in tests, or `execFile(tmuxBin)`) without attaching a
 * client lifecycle signal. Normal client traffic must go through `createTmuxExec`; this exists solely so
 * `createTmuxExec` can wrap it and `pasteViaNamedBuffer` can run its bounded `delete-buffer` cleanup after
 * `dispose()`.
 */
export function createRawTmuxExec({
  tmuxBin,
  execTmux,
  abortError,
}: {
  tmuxBin: string;
  execTmux?: TmuxExecFn;
  abortError?: (fallbackMessage: string, signal?: AbortSignal) => BackendError;
}): TmuxExecFn {
  const toAbortError = (signal?: AbortSignal): BackendError =>
    abortError ? abortError(TMUX_ABORT_MESSAGE, signal) : abortErrorForSignal(signal);
  return (
    execTmux ??
    ((args, execOpts) => {
      if (execOpts?.signal?.aborted) {
        return Promise.reject(toAbortError(execOpts.signal));
      }
      return new Promise((resolvePromise, reject) => {
        if (execOpts?.signal?.aborted) {
          reject(toAbortError(execOpts.signal));
          return;
        }
        const child = execFile(
          tmuxBin,
          [...TMUX_GLOBAL_ARGS, ...args],
          {
            encoding: "utf8",
            timeout: execOpts?.timeoutMs ?? DEFAULT_TMUX_TIMEOUT_MS,
            signal: execOpts?.signal,
            maxBuffer: 4 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            if (error) {
              if (isAbortError(error)) {
                reject(toAbortError(execOpts?.signal));
                return;
              }
              const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
              if (enriched.stdout === undefined) enriched.stdout = stdout ?? "";
              if (enriched.stderr === undefined) enriched.stderr = stderr ?? "";
              reject(enriched);
              return;
            }
            resolvePromise({ stdout: stdout ?? "", stderr: stderr ?? "" });
          },
        );
        child.stdin?.on("error", () => {});
        if (execOpts?.stdin !== undefined) {
          child.stdin?.end(execOpts.stdin, "utf8");
        } else {
          child.stdin?.end();
        }
      });
    })
  );
}

/**
 * The tmux command runner every client operation goes through: `execTmux` (tests) or `execFile(tmuxBin)`, with each
 * call's signal combined by `effectiveSignal` (the client's dispose signal) so a disposed client runs nothing.
 */
export function createTmuxExec({
  tmuxBin,
  execTmux,
  effectiveSignal,
  abortError,
}: {
  tmuxBin: string;
  execTmux?: TmuxExecFn;
  effectiveSignal: (signal?: AbortSignal) => AbortSignal;
  abortError?: (fallbackMessage: string, signal?: AbortSignal) => BackendError;
}): TmuxExecFn {
  const toAbortError = (signal?: AbortSignal): BackendError =>
    abortError ? abortError(TMUX_ABORT_MESSAGE, signal) : abortErrorForSignal(signal);
  const baseExec = createRawTmuxExec({ tmuxBin, execTmux, abortError });
  return (args, execOpts) => {
    const signal = effectiveSignal(execOpts?.signal);
    if (signal.aborted) {
      return Promise.reject(toAbortError(signal));
    }
    return baseExec(args, { ...execOpts, signal }).catch((error) => {
      if (
        signal.aborted &&
        ((error instanceof BackendError && error.code === "aborted") || isAbortError(error))
      ) {
        throw toAbortError(signal);
      }
      throw error;
    });
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

export function isNoServerError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { stderr?: unknown; message?: unknown; code?: unknown; killed?: unknown; cause?: unknown };
  const causeCode =
    err.cause && typeof err.cause === "object" ? (err.cause as { code?: unknown }).code : undefined;
  const code = err.code ?? causeCode;
  if (
    err.killed === true ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ETIMEDOUT" ||
    code === "ENOENT"
  ) {
    return false;
  }
  const text = `${typeof err.stderr === "string" ? err.stderr : ""} ${typeof err.message === "string" ? err.message : ""}`.toLowerCase();
  if (
    text.includes("permission denied") ||
    text.includes("operation not permitted") ||
    text.includes("timed out")
  ) {
    return false;
  }
  return (
    text.includes("no server running") ||
    text.includes("failed to connect to server") ||
    text.includes("error connecting to") ||
    text.includes("no such file or directory") ||
    text.includes("no sessions")
  );
}

export function isEnoentBinaryError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  return err?.code === "ENOENT";
}

export interface RawTmuxSession {
  id: string;
  name: string;
  attached: boolean;
  windows: number;
}

export interface RawTmuxWindow {
  id: string;
  sessionId: string;
  index: number;
  name: string;
  active: boolean;
  panes: number;
}

export interface RawTmuxPane {
  id: string;
  sessionId: string;
  sessionName: string;
  windowId: string;
  windowName: string;
  index: number;
  active: boolean;
  cwd: string;
  pid: number;
  tty: string;
  command: string;
  paneInMode: boolean;
  alternateOn: boolean;
  paneDead: boolean;
  width: number;
  height: number;
  title: string;
}

/** Reason a tmux pane cannot currently accept automated writes, or `null` when writable. */
export function tmuxPaneWriteBlockReason(
  paneId: string,
  state: Pick<RawTmuxPane, "paneInMode" | "paneDead">,
): string | null {
  if (state.paneDead) {
    return `tmux pane ${paneId} is dead and cannot accept input`;
  }
  if (state.paneInMode) {
    return `tmux pane ${paneId} is in copy-mode (exit copy-mode before sending input)`;
  }
  return null;
}

export async function rawListSessions(execTmux: TmuxExecFn, options: RequestOptions): Promise<RawTmuxSession[]> {
  const fmt = ["#{session_id}", "#{session_name}", "#{session_attached}", "#{session_windows}"].join(TMUX_FIELD_SEP);
  const { stdout } = await execTmux(["list-sessions", "-F", fmt], { signal: options.signal });
  const out: RawTmuxSession[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const [id, name, attached, windows] = line.split(TMUX_FIELD_SEP);
    if (!id || !name) continue;
    out.push({
      id,
      name,
      attached: attached === "1" || Number(attached) > 0,
      windows: Number.parseInt(windows ?? "0", 10) || 0,
    });
  }
  return out;
}

export async function safeRawListSessions(execTmux: TmuxExecFn, options: RequestOptions): Promise<RawTmuxSession[]> {
  try {
    return await rawListSessions(execTmux, options);
  } catch (error) {
    if (isNoServerError(error)) return [];
    throw error;
  }
}

export async function safeRawListWindows(execTmux: TmuxExecFn, options: RequestOptions): Promise<RawTmuxWindow[]> {
  const fmt = [
    "#{window_id}",
    "#{session_id}",
    "#{window_index}",
    "#{window_name}",
    "#{window_active}",
    "#{window_panes}",
  ].join(TMUX_FIELD_SEP);
  try {
    const { stdout } = await execTmux(["list-windows", "-a", "-F", fmt], { signal: options.signal });
    const out: RawTmuxWindow[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const [id, sessionId, index, name, active, panes] = line.split(TMUX_FIELD_SEP);
      if (!id || !sessionId) continue;
      out.push({
        id,
        sessionId,
        index: Number.parseInt(index ?? "0", 10) || 0,
        name: name ?? "",
        active: active === "1",
        panes: Number.parseInt(panes ?? "0", 10) || 0,
      });
    }
    return out;
  } catch (error) {
    if (isNoServerError(error)) return [];
    throw error;
  }
}

export async function safeRawListPanes(execTmux: TmuxExecFn, options: RequestOptions): Promise<RawTmuxPane[]> {
  const fmt = [
    "#{pane_id}",
    "#{session_id}",
    "#{session_name}",
    "#{window_id}",
    "#{window_name}",
    "#{pane_index}",
    "#{pane_active}",
    "#{pane_current_path}",
    "#{pane_pid}",
    "#{pane_tty}",
    "#{pane_current_command}",
    "#{pane_in_mode}",
    "#{alternate_on}",
    "#{pane_dead}",
    "#{pane_width}",
    "#{pane_height}",
    "#{pane_title}",
  ].join(TMUX_FIELD_SEP);
  try {
    const { stdout } = await execTmux(["list-panes", "-a", "-F", fmt], { signal: options.signal });
    const out: RawTmuxPane[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split(TMUX_FIELD_SEP);
      if (parts.length < 12) continue;
      const [id, sessionId, sessionName, windowId, windowName, index, active, cwd, pid, tty, command] = parts;
      if (!id || !sessionId || !windowId) continue;
      // Extended 17-field format inserts 5 fixed numeric fields (`pane_in_mode`, `alternate_on`, `pane_dead`,
      // `pane_width`, `pane_height`) before `pane_title`. Keep parsing legacy 12-field rows (including titles
      // containing tabs) cleanly by validating those 5 slots before treating a row as extended.
      const isExtended =
        parts.length >= 17 &&
        (parts[11] === "0" || parts[11] === "1") &&
        (parts[12] === "0" || parts[12] === "1") &&
        (parts[13] === "0" || parts[13] === "1") &&
        /^\d+$/.test(parts[14]!) &&
        /^\d+$/.test(parts[15]!);
      const paneInMode = isExtended ? parts[11] === "1" : false;
      const alternateOn = isExtended ? parts[12] === "1" : false;
      const paneDead = isExtended ? parts[13] === "1" : false;
      const width = isExtended ? Number.parseInt(parts[14] ?? "0", 10) || 0 : 0;
      const height = isExtended ? Number.parseInt(parts[15] ?? "0", 10) || 0 : 0;
      const title = (isExtended ? parts.slice(16) : parts.slice(11)).join(TMUX_FIELD_SEP);
      out.push({
        id,
        sessionId,
        sessionName: sessionName ?? "",
        windowId,
        windowName: windowName ?? "",
        index: Number.parseInt(index ?? "0", 10) || 0,
        active: active === "1",
        cwd: cwd ?? "",
        pid: Number.parseInt(pid ?? "0", 10) || 0,
        tty: tty ?? "",
        command: command ?? "",
        paneInMode,
        alternateOn,
        paneDead,
        width,
        height,
        title,
      });
    }
    return out;
  } catch (error) {
    if (isNoServerError(error)) return [];
    throw error;
  }
}
