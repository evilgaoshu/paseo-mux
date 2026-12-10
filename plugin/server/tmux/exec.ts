import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BackendError, type RequestOptions } from "../backend/types.js";

const execFileAsync = promisify(execFile);
const DEFAULT_TMUX_TIMEOUT_MS = 5000;
/** Tab delimiter used in `tmux -F` format strings (`tmux` octal-escapes non-tab C0 control chars like `\x1f`). */
export const TMUX_FIELD_SEP = "\t";

export type TmuxExecFn = (
  args: readonly string[],
  options?: { signal?: AbortSignal; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * The tmux command runner every client operation goes through: `execTmux` (tests) or `execFile(tmuxBin)`, with each
 * call's signal combined by `effectiveSignal` (the client's dispose signal) so a disposed client runs nothing.
 */
export function createTmuxExec({
  tmuxBin,
  execTmux,
  effectiveSignal,
}: {
  tmuxBin: string;
  execTmux?: TmuxExecFn;
  effectiveSignal: (signal?: AbortSignal) => AbortSignal;
}): TmuxExecFn {
  const baseExec: TmuxExecFn =
    execTmux ??
    (async (args, execOpts) => {
      if (execOpts?.signal?.aborted) {
        throw new BackendError("aborted", "tmux request aborted");
      }
      try {
        const { stdout, stderr } = await execFileAsync(tmuxBin, [...args], {
          encoding: "utf8",
          timeout: execOpts?.timeoutMs ?? DEFAULT_TMUX_TIMEOUT_MS,
          signal: execOpts?.signal,
          maxBuffer: 4 * 1024 * 1024,
        });
        return { stdout: stdout ?? "", stderr: stderr ?? "" };
      } catch (error) {
        if (isAbortError(error)) throw new BackendError("aborted", "tmux request aborted");
        throw error;
      }
    });
  return (args, execOpts) => {
    const signal = effectiveSignal(execOpts?.signal);
    if (signal.aborted) {
      return Promise.reject(new BackendError("aborted", "tmux request aborted"));
    }
    return baseExec(args, { ...execOpts, signal });
  };
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR");
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new BackendError("aborted", "tmux request aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new BackendError("aborted", "tmux request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export function isNoServerError(error: unknown): boolean {
  const err = error as { stderr?: string; message?: string; code?: unknown } | null;
  const text = `${err?.stderr ?? ""} ${err?.message ?? ""}`.toLowerCase();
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
  title: string;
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
    "#{pane_title}",
  ].join(TMUX_FIELD_SEP);
  try {
    const { stdout } = await execTmux(["list-panes", "-a", "-F", fmt], { signal: options.signal });
    const out: RawTmuxPane[] = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split(TMUX_FIELD_SEP);
      if (parts.length < 12) continue;
      const [id, sessionId, sessionName, windowId, windowName, index, active, cwd, pid, tty, command, ...titleParts] = parts;
      const title = titleParts.join(TMUX_FIELD_SEP);
      if (!id || !sessionId || !windowId) continue;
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
        title,
      });
    }
    return out;
  } catch (error) {
    if (isNoServerError(error)) return [];
    throw error;
  }
}
