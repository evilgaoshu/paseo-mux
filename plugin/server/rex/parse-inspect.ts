import { basename } from "node:path";
import { isBackgroundOnlyWorkingMsg } from "../backend/osc-status.js";
import type { AgentStatus, PaneProcessInfo } from "../backend/protocol.js";
import { canonicalTtyDevicePath } from "../backend/ps-table-cache.js";
import { asNumber, asRecord, asString, parseRexFileUrl } from "./parse.js";

export interface RexProgramStatus {
  app?: string | null;
  state?: string | null;
  kind?: string | null;
  title?: string | null;
  msg?: string | null;
  progress?: number | null;
  ownerPid?: number | null;
  ownerName?: string | null;
}

export interface RexStatusClassification {
  status: AgentStatus;
  rule:
    | "osc_blocked"
    | "osc_working"
    | "osc_working_background_only"
    | "osc_done"
    | "osc_idle"
    | "osc_error_with_kind_blocked"
    | "osc_error_idle"
    | "osc_unknown"
    | "osc_absent";
}

/** Classify Rex OSC 7501 `program_status` record to `AgentStatus` with a static rule ID. */
export function classifyRexProgramStatus(status: RexProgramStatus | null | undefined): RexStatusClassification {
  const state = status?.state?.trim().toLowerCase();
  if (!state) return { status: "unknown", rule: "osc_absent" };
  if (state === "blocked") return { status: "blocked", rule: "osc_blocked" };
  if (state === "working") {
    return isBackgroundOnlyWorkingMsg(status?.msg)
      ? { status: "idle", rule: "osc_working_background_only" }
      : { status: "working", rule: "osc_working" };
  }
  if (state === "done") return { status: "done", rule: "osc_done" };
  if (state === "idle") return { status: "idle", rule: "osc_idle" };
  if (state === "error") {
    return status?.kind
      ? { status: "blocked", rule: "osc_error_with_kind_blocked" }
      : { status: "idle", rule: "osc_error_idle" };
  }
  return { status: "unknown", rule: "osc_unknown" };
}

/** Map Rex OSC 7501 `program_status` record to the backend `AgentStatus`. */
export function mapRexProgramStatus(status: RexProgramStatus | null | undefined): AgentStatus {
  return classifyRexProgramStatus(status).status;
}

export function parseProgramStatusPayload(raw: unknown): RexProgramStatus | null {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const records = raw.map(asRecord).filter((r): r is Record<string, unknown> => r !== null && Boolean(asString(r.state)));
    // Records with an `id` are the agent's background commands: they stay `working` after its own report says `done`.
    const own = records.filter((r) => !asString(r.id));
    const candidates = own.length > 0 ? own : records;
    const chosen =
      records.find((r) => asString(r.state) === "blocked") ??
      candidates.find((r) => asString(r.state) === "working") ??
      candidates[0];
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

export function extractProgramStatusRecordsMap(raw: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const visit = (node: unknown) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        const rec = asRecord(item);
        if (rec && asString(rec.state)) {
          out.set(asString(rec.id) ?? "", rec);
        }
      }
      return;
    }
    const obj = asRecord(node);
    if (!obj) return;
    if (asString(obj.state)) {
      out.set(asString(obj.id) ?? "", obj);
      return;
    }
    if (obj.root) visit(obj.root);
    if (obj.status) visit(obj.status);
    if (obj.records) visit(obj.records);
    if (obj.record) visit(obj.record);
  };
  visit(raw);
  return out;
}

/** Every status record in the payload, also several without an `id`. */
export function listProgramStatuses(raw: unknown): RexProgramStatus[] {
  if (Array.isArray(raw)) return raw.flatMap(listProgramStatuses);
  const obj = asRecord(raw);
  if (!obj) return [];
  if (asString(obj.state)) return [extractProgramStatusRecord(obj)];
  return [obj.root, obj.status, obj.records, obj.record].flatMap(listProgramStatuses);
}

function extractProgramStatusRecord(obj: Record<string, unknown>): RexProgramStatus {
  const owner = asRecord(obj.owner);
  return {
    app: asString(obj.app) ?? asString(obj.effective_app) ?? null,
    state: asString(obj.state) ?? null,
    kind: asString(obj.kind) ?? null,
    title: asString(obj.title) ?? null,
    msg: asString(obj.msg) ?? asString(obj.message) ?? null,
    progress: asNumber(obj.progress) ?? null,
    ownerPid: asNumber(owner?.pid) ?? null,
    ownerName: asString(owner?.name) ?? null,
  };
}

function shellPidBelowLogin(
  childRaw: Record<string, unknown> | null,
  ancestorsRaw: unknown[],
  fgPid: number | null,
): number | null {
  if (!childRaw) return null;
  const childPath = asString(childRaw.path);
  if (asString(childRaw.name) !== "login" && (childPath === undefined || basename(childPath) !== "login")) return null;
  const childPid = asNumber(childRaw.pid);
  if (childPid === undefined || ancestorsRaw.length === 0) return null;
  if (asNumber(asRecord(ancestorsRaw[ancestorsRaw.length - 1])?.pid) !== childPid) return null;
  if (ancestorsRaw.length === 1) return fgPid !== null && fgPid !== childPid ? fgPid : null;
  return asNumber(asRecord(ancestorsRaw[ancestorsRaw.length - 2])?.pid) ?? null;
}

export function parseProcessPayload(paneId: string, raw: unknown, fallbackCwd: string | null): PaneProcessInfo {
  const obj = asRecord(raw) ?? {};
  const childRaw = asRecord(obj.child);
  const ancestorsRaw = Array.isArray(obj.ancestors) ? obj.ancestors : [];
  const lastAncestor = ancestorsRaw.length > 0 ? asRecord(ancestorsRaw[ancestorsRaw.length - 1]) : null;
  const fgRaw = asRecord(obj.foreground) ?? asRecord(obj.foreground_process);
  const fgPid = asNumber(fgRaw?.pid) ?? asNumber(obj.foreground_pid) ?? null;
  const shellPid =
    shellPidBelowLogin(childRaw, ancestorsRaw, fgPid) ??
    asNumber(childRaw?.pid) ??
    asNumber(lastAncestor?.pid) ??
    asNumber(obj.shell_pid) ??
    asNumber(obj.pid) ??
    null;
  const tty = canonicalTtyDevicePath(asString(obj.tty) ?? asString(fgRaw?.tty));

  const fgProcesses: PaneProcessInfo["foreground_processes"] = [];
  const pushProc = (p: Record<string, unknown>) => {
    const pid = asNumber(p.pid);
    if (pid === undefined) return;
    const explicitArgv = Array.isArray(p.argv) ? p.argv.map(String) : [];
    const argv0 = asString(p.argv0) ?? asString(p.invoked_path) ?? asString(p.path) ?? explicitArgv[0] ?? null;
    const name = asString(p.name) ?? asString(p.comm) ?? (argv0 ? basename(argv0) : "");
    const script = asString(p.script)?.trim() || null;
    const baseArgv = explicitArgv.length > 0 ? explicitArgv : argv0 ? [argv0] : name ? [name] : [];
    const argv = script && baseArgv.length <= 1 && baseArgv[0] !== script ? [...baseArgv, script] : baseArgv;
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

  const resolvedFgPid = fgPid ?? fgProcesses[0]?.pid ?? null;
  const foregroundUnknown = resolvedFgPid === null && fgProcesses.length === 0 && obj.last_exit == null;
  return {
    pane_id: paneId,
    shell_pid: shellPid,
    foreground_process_group_id: resolvedFgPid,
    tty,
    foreground_processes: fgProcesses,
    ...(foregroundUnknown ? { foreground_unknown: true } : {}),
  };
}
