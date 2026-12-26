import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import type { PaneProcessInfo } from "../backend/protocol.js";
import { isAbortedOrRetiredError, type RequestOptions } from "../backend/types.js";
import type { RexCoreConfig, RexTransport } from "./core.js";
import { asRecord, asString, parseJsonSafe, parseRexFileUrl } from "./parse.js";

export type BlockCallResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported" }
  | { status: "not_found"; error: unknown }
  | { status: "failed"; error: unknown };

export function isRexMethodNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { stderr?: unknown; message?: unknown };
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  return (
    msg.includes("method_not_found") ||
    msg.includes("no handler for method") ||
    msg.includes("unknown block method") ||
    msg.includes("unknown api method") ||
    // Rex 1.0.1 words a missing method as `has no method "<name>"; methods: …`.
    /has no method\s+"[^"]+"/.test(msg) ||
    // Windows Rex reports unsupported terminal-mode calls as `<method> not supported ... (code=not_found)`.
    /\b(?:input_mode|modes)\s+not supported\b/.test(msg)
  );
}

export function isRexBlockNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (isRexMethodNotFoundError(error)) return false;
  const e = error as { code?: unknown; status?: unknown; stderr?: unknown; message?: unknown };
  const msg = `${typeof e.stderr === "string" ? e.stderr : ""} ${typeof e.message === "string" ? e.message : ""}`.toLowerCase();
  if (e.code === 3 || e.status === 3) return true;
  return msg.includes("not found") || msg.includes("invalid block id");
}

export async function blockCallJsonResult(
  transport: RexTransport,
  sessionId: string,
  blockId: string,
  method: string,
  options: RequestOptions,
): Promise<BlockCallResult<unknown>> {
  try {
    const { stdout } = await transport.run(["block", "call", "-s", sessionId, "-b", blockId, method], {
      signal: options.signal,
    });
    return { status: "ok", value: parseJsonSafe(stdout) };
  } catch (error) {
    if (isAbortedOrRetiredError(error)) throw error;
    if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
    if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
    return { status: "failed", error };
  }
}

export async function blockCallJson(
  transport: RexTransport,
  sessionId: string,
  blockId: string,
  method: string,
  options: RequestOptions,
): Promise<unknown> {
  const res = await blockCallJsonResult(transport, sessionId, blockId, method, options);
  return res.status === "ok" ? res.value : null;
}

export async function blockCallPwdResult(
  transport: RexTransport,
  sessionId: string,
  blockId: string,
  options: RequestOptions,
): Promise<BlockCallResult<string | null>> {
  try {
    const { stdout } = await transport.run(["block", "call", "-s", sessionId, "-b", blockId, "pwd"], {
      signal: options.signal,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { status: "ok", value: null };
    const parsed = parseJsonSafe(trimmed);
    if (typeof parsed === "string") return { status: "ok", value: parseRexFileUrl(parsed) };
    const obj = asRecord(parsed);
    if (obj) return { status: "ok", value: parseRexFileUrl(asString(obj.pwd) ?? asString(obj.url) ?? asString(obj.path)) };
    return { status: "ok", value: parseRexFileUrl(trimmed) };
  } catch (error) {
    if (isAbortedOrRetiredError(error)) throw error;
    if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
    if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
    return { status: "failed", error };
  }
}

export async function blockCallTitleResult(
  transport: RexTransport,
  sessionId: string,
  blockId: string,
  options: RequestOptions,
): Promise<BlockCallResult<string | null>> {
  try {
    const { stdout } = await transport.run(["block", "call", "-s", sessionId, "-b", blockId, "title"], {
      signal: options.signal,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { status: "ok", value: null };
    const parsed = parseJsonSafe(trimmed);
    if (typeof parsed === "string") return { status: "ok", value: parsed.trim() || null };
    const obj = asRecord(parsed);
    if (obj) return { status: "ok", value: asString(obj.title)?.trim() || null };
    return { status: "ok", value: trimmed };
  } catch (error) {
    if (isAbortedOrRetiredError(error)) throw error;
    if (isRexMethodNotFoundError(error)) return { status: "unsupported" };
    if (isRexBlockNotFoundError(error)) return { status: "not_found", error };
    return { status: "failed", error };
  }
}

export async function enrichLocalProcess(
  config: Pick<RexCoreConfig, "readProcArgv" | "readProcTty">,
  proc: PaneProcessInfo,
  procRaw: unknown,
  options: { skipTty?: boolean; skipArgv?: boolean } = {},
): Promise<void> {
  const fg = proc.foreground_processes[0];
  const rawObj = asRecord(procRaw);
  const fgRaw = asRecord(rawObj?.foreground) ?? asRecord(rawObj?.foreground_process);
  const hasExplicitMultiArgv = Array.isArray(fgRaw?.argv) && fgRaw.argv.length > 1;
  const needArgv = !options.skipArgv && Boolean(fg && !hasExplicitMultiArgv);
  const needTty = !options.skipTty && !proc.tty;
  if (!needArgv && !needTty) return;

  const ttyCandidates: number[] = [];
  if (needTty) {
    for (const candidate of [fg?.pid, proc.foreground_process_group_id, proc.shell_pid]) {
      if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0 && !ttyCandidates.includes(candidate)) {
        ttyCandidates.push(candidate);
      }
    }
  }

  const [fullArgv, primaryTty] = await Promise.all([
    needArgv && fg ? config.readProcArgv(fg.pid).catch(() => null) : Promise.resolve(null),
    ttyCandidates[0] !== undefined ? config.readProcTty(ttyCandidates[0]).catch(() => null) : Promise.resolve(null),
  ]);

  if (fg && fullArgv && fullArgv.length > 0) {
    const currentLen = fg.argv?.length ?? 0;
    if (currentLen <= 1 || fullArgv.length > currentLen) {
      fg.argv = fullArgv;
      fg.argv0 = fullArgv[0] ?? fg.argv0;
      fg.cmdline = fullArgv.join(" ");
    }
  }

  if (needTty) {
    let resolvedTty = canonicalTtyDevicePath(primaryTty);
    if (!resolvedTty) {
      for (let i = 1; i < ttyCandidates.length; i++) {
        const fallback = await config.readProcTty(ttyCandidates[i]!).catch(() => null);
        resolvedTty = canonicalTtyDevicePath(fallback);
        if (resolvedTty) break;
      }
    }
    if (resolvedTty) {
      proc.tty = resolvedTty;
    }
  }
}
