import { processInstanceId } from "./process-instance.js";
import type { PaneProcessIdentityResult } from "./protocol.js";

/** Injectable local process instance ID reader (defaults to `/proc/<pid>/stat` or `/bin/ps`). */
export type LocalProcessIdentityReader = (pid: number) => Promise<string>;

/**
 * Extract an explicit remote process start/instance token from a backend's foreground process payload,
 * when the remote backend exposes one. Returns null when only a raw PID is available.
 */
export function extractRemoteProcessToken(raw: Record<string, unknown> | null | undefined): string | null {
  if (!raw) return null;
  for (const key of ["instance_id", "instanceId", "start_time", "started_at", "starttime", "lstart"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(value);
  }
  return null;
}

/**
 * Build a local {@link PaneProcessIdentityResult} by reading the local OS process start-time token.
 * Live checks (`cached !== true`) propagate reader failures so callers reject transiently rather than
 * misclassifying errors as process replacement. Cached overview/dedup probes never read the start time
 * (`instanceId` is null): a pid+tty seen at the same instant already names one local process, and reading
 * it would cost a `/proc` read (or a `/bin/ps` spawn on macOS) per pane on every composite list.
 */
export async function buildLocalProcessIdentity(params: {
  pid: number | null;
  tty: string | null;
  cached?: boolean;
  readProcessInstanceId?: LocalProcessIdentityReader;
}): Promise<PaneProcessIdentityResult> {
  const pid = typeof params.pid === "number" && Number.isSafeInteger(params.pid) && params.pid > 0 ? params.pid : null;
  const tty = params.tty?.trim() || null;
  if (pid === null) {
    return {
      type: "pane_process_identity",
      supported: true,
      remote: false,
      host: null,
      pid: null,
      instanceId: null,
      tty,
      reason: "Pane has no foreground process",
    };
  }
  if (params.cached) {
    return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId: null, tty };
  }
  const reader = params.readProcessInstanceId ?? processInstanceId;
  const instanceId = await reader(pid);
  return { type: "pane_process_identity", supported: true, remote: false, host: null, pid, instanceId, tty };
}

/**
 * Build a remote {@link PaneProcessIdentityResult} without ever touching local `/proc` or local `ps`.
 * Only marks `supported: true` when the remote backend supplies a genuine remote start/instance token,
 * scoping `instanceId` by remote host so it can never collide with a local PID.
 */
export function buildRemoteProcessIdentity(params: {
  host: string;
  pid: number | null;
  tty: string | null;
  remoteToken: string | null;
  unsupportedReason?: string;
}): PaneProcessIdentityResult {
  const pid = typeof params.pid === "number" && Number.isSafeInteger(params.pid) && params.pid > 0 ? params.pid : null;
  const tty = params.tty?.trim() || null;
  const token = params.remoteToken?.trim() || null;
  if (pid !== null && token !== null) {
    return {
      type: "pane_process_identity",
      supported: true,
      remote: true,
      host: params.host,
      pid,
      instanceId: `remote:${params.host}:${pid}@${token}`,
      tty,
    };
  }
  return {
    type: "pane_process_identity",
    supported: false,
    remote: true,
    host: params.host,
    pid,
    instanceId: null,
    tty,
    reason:
      params.unsupportedReason ??
      "Remote backend does not expose a stable process start-time or instance identity",
  };
}

/**
 * Resolve harness input identity using a backend-supplied {@link PaneProcessIdentityResult} when present,
 * falling back to `readLocal` (default {@link processInstanceId}) ONLY for local panes. Never touches
 * local `/proc` or local `ps` for remote panes.
 */
export async function resolveProcessInputIdentity(
  target: {
    pid: number;
    processIdentity?: {
      supported: boolean;
      remote: boolean;
      pid: number | null;
      instanceId: string | null;
      reason?: string;
    };
  },
  readLocal: LocalProcessIdentityReader = processInstanceId,
): Promise<{ pid: number; instanceId: string }> {
  const provided = target.processIdentity;
  if (provided) {
    if (provided.remote) {
      if (!provided.supported || !provided.instanceId || provided.pid !== target.pid) {
        throw new Error(provided.reason ?? "Remote process identity is unavailable");
      }
      return { pid: target.pid, instanceId: provided.instanceId };
    }
    if (provided.supported && provided.instanceId && provided.pid === target.pid) {
      return { pid: target.pid, instanceId: provided.instanceId };
    }
  }
  return { pid: target.pid, instanceId: await readLocal(target.pid) };
}
