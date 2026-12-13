import { isValidRexBlockId, isValidRexSessionId, isValidRexWindowId } from "./ids.js";
import { asNumber, asRecord, asString, parseRexFileUrl } from "./parse.js";

export type RexBlockRefreshScope =
  | "process"
  | "program_status"
  | "title"
  | "pwd"
  | "program_resume"
  | "all";

export interface RexBlockRefreshRequest {
  blockId: string;
  sessionId: string | null;
  scopes: Set<RexBlockRefreshScope>;
  /** Set for `block_created` when the parent session and window are already known. */
  created?: {
    windowId: string;
    label: string;
    focused: boolean;
  };
}

export type ParsedRexEvent =
  | { kind: "ignore" }
  | { kind: "resync"; reason: string }
  | { kind: "full_reconcile"; reason: string; sessionId?: string | null }
  | {
      kind: "block_process_changed";
      sessionId: string | null;
      blockId: string;
      generation: number | null;
      payload: Record<string, unknown>;
    }
  | {
      kind: "block_program_status_changed";
      sessionId: string | null;
      blockId: string;
      records?: unknown[];
      record?: Record<string, unknown> | null;
      cleared?: boolean;
    }
  | {
      kind: "block_title_changed";
      sessionId: string | null;
      blockId: string;
      title: string | null;
    }
  | {
      kind: "block_pwd_changed";
      sessionId: string | null;
      blockId: string;
      pwd: string | null;
    }
  | {
      kind: "block_child_exited";
      sessionId: string | null;
      blockId: string;
      exitCode: number | null;
    }
  | {
      kind: "block_label_changed";
      sessionId: string | null;
      blockId: string;
      label: string;
    }
  | {
      kind: "block_closed";
      sessionId: string | null;
      blockId: string;
    }
  | {
      kind: "block_created";
      sessionId: string | null;
      windowId: string | null;
      blockId: string;
      label: string;
      focused: boolean;
    }
  | {
      kind: "block_refresh";
      sessionId: string | null;
      blockId: string;
      reason: string;
      scope: RexBlockRefreshScope;
    };

const IGNORED_SESSION_INNER_EVENTS = new Set([
  "client_connected",
  "client_disconnected",
  "block_owner_changed",
  "client_changed",
]);

const IGNORED_SERVER_EVENTS = new Set([
  "client_joined",
  "client_left",
  "client_changed",
  "heartbeat",
  "hosts_changed",
  "keymap_changed",
  "tailscale_status_changed",
]);

const RESYNC_EVENT_TYPES = new Set([
  "missed",
  "events_missed",
  "events_lost",
  "overflow",
  "resync",
  "lagged",
  "gap",
]);

const IGNORED_TERMINAL_BLOCK_EVENTS = new Set([
  "ports_changed",
  "bell",
  "clipboard_written",
  "selection_copied",
  "size_changed",
  "theme_changed",
  "modes_changed",
]);

function normalizeSessionId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("session:") ? raw : `session:${raw}`;
  return isValidRexSessionId(id) ? id : null;
}

function normalizeWindowId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("window:") ? raw : `window:${raw}`;
  return isValidRexWindowId(id) ? id : null;
}

function normalizeBlockId(raw: string | undefined): string | null {
  if (!raw) return null;
  const id = raw.startsWith("block:") ? raw : `block:${raw}`;
  return isValidRexBlockId(id) ? id : null;
}

function hasOverflowMarker(rec: Record<string, unknown>, type: string): boolean {
  if (RESYNC_EVENT_TYPES.has(type)) return true;
  if (rec.events_lost === true || rec.eventsLost === true || rec.overflow === true) return true;
  if ((asNumber(rec.missed) ?? 0) > 0 || (asNumber(rec.dropped) ?? 0) > 0) return true;
  const payload = asRecord(rec.payload);
  if (payload) {
    if (payload.events_lost === true || payload.eventsLost === true || payload.overflow === true) return true;
    if ((asNumber(payload.missed) ?? 0) > 0 || (asNumber(payload.dropped) ?? 0) > 0) return true;
  }
  return false;
}

function parseBlockEvent(eventRec: Record<string, unknown>, outerSessionId: string | null): ParsedRexEvent {
  const innerPayload = asRecord(eventRec.payload);
  // Live Rex wraps block metadata under `payload: { block_id, creator_name, name, payload }`;
  // flat test envelopes place `block_id`, `name`, `payload` directly on `eventRec`.
  const wrapped = Boolean(
    innerPayload &&
      !asString(eventRec.block_id) &&
      (asString(innerPayload.block_id) || asString(innerPayload.name) || asString(innerPayload.creator_name)),
  );
  const env = wrapped ? innerPayload! : eventRec;
  const data = wrapped ? innerPayload!.payload : eventRec.payload;

  const creator = asString(env.creator_name) ?? asString(env.creator);
  if (creator && creator !== "com.superlogical.terminal") {
    return { kind: "ignore" };
  }

  const sessionId = outerSessionId ?? normalizeSessionId(asString(env.session_id) ?? asString(eventRec.session_id));
  const blockId = normalizeBlockId(asString(env.block_id));
  if (!blockId) {
    return { kind: "full_reconcile", reason: "block_event_missing_id", sessionId };
  }

  const name = asString(env.name) ?? "";
  if (name && IGNORED_TERMINAL_BLOCK_EVENTS.has(name)) {
    return { kind: "ignore" };
  }

  if (name === "process_changed") {
    const dataRec = asRecord(data);
    if (
      dataRec &&
      ("foreground" in dataRec ||
        "foreground_process" in dataRec ||
        "child" in dataRec ||
        "foreground_processes" in dataRec)
    ) {
      return {
        kind: "block_process_changed",
        sessionId,
        blockId,
        generation: asNumber(dataRec.generation) ?? null,
        payload: dataRec,
      };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: "process_changed", scope: "process" };
  }

  if (name === "program_status_changed" || name === "program_status") {
    if (Array.isArray(data)) {
      return { kind: "block_program_status_changed", sessionId, blockId, records: data };
    }
    const dataRec = asRecord(data);
    if (dataRec) {
      if (Array.isArray(dataRec.records)) {
        return { kind: "block_program_status_changed", sessionId, blockId, records: dataRec.records };
      }
      if (dataRec.records === null) {
        return { kind: "block_program_status_changed", sessionId, blockId, cleared: true };
      }
      if (dataRec.cleared === true || dataRec.removed === true || dataRec.deleted === true) {
        return { kind: "block_program_status_changed", sessionId, blockId, record: dataRec, cleared: true };
      }
      if ("record" in dataRec) {
        const rec = asRecord(dataRec.record);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.record === null };
      }
      if ("status" in dataRec) {
        const rec = asRecord(dataRec.status);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.status === null };
      }
      if ("root" in dataRec) {
        const rec = asRecord(dataRec.root);
        return { kind: "block_program_status_changed", sessionId, blockId, record: rec, cleared: dataRec.root === null };
      }
      if ("state" in dataRec) {
        const stateStr = asString(dataRec.state)?.trim() ?? "";
        return {
          kind: "block_program_status_changed",
          sessionId,
          blockId,
          record: dataRec,
          cleared: !stateStr,
        };
      }
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "program_status" };
  }

  if (name === "title_changed" || name === "title") {
    if (typeof data === "string") {
      return { kind: "block_title_changed", sessionId, blockId, title: data.trim() || null };
    }
    const dataRec = asRecord(data);
    if (dataRec && "title" in dataRec) {
      return { kind: "block_title_changed", sessionId, blockId, title: asString(dataRec.title)?.trim() || null };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "title" };
  }

  if (name === "pwd_changed" || name === "pwd") {
    if (typeof data === "string") {
      return { kind: "block_pwd_changed", sessionId, blockId, pwd: parseRexFileUrl(data) };
    }
    const dataRec = asRecord(data);
    if (dataRec && ("pwd" in dataRec || "url" in dataRec || "path" in dataRec || Object.keys(dataRec).length === 0)) {
      const rawPwd = asString(dataRec.pwd) ?? asString(dataRec.url) ?? asString(dataRec.path);
      return { kind: "block_pwd_changed", sessionId, blockId, pwd: parseRexFileUrl(rawPwd) };
    }
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "pwd" };
  }

  if (name === "child_exited") {
    const dataRec = asRecord(data);
    return {
      kind: "block_child_exited",
      sessionId,
      blockId,
      exitCode: asNumber(dataRec?.exit_code) ?? null,
    };
  }

  if (name === "program_resume_changed") {
    return { kind: "block_refresh", sessionId, blockId, reason: name, scope: "program_resume" };
  }

  return { kind: "block_refresh", sessionId, blockId, reason: name || "block_event", scope: "all" };
}

/**
 * Parse a Rex `events --all --json` NDJSON object into a typed incremental/refresh/reconcile action.
 * Strictly ignores client join/connect churn and non-terminal block events so CLI probes never loop.
 */
export function parseRexEvent(raw: unknown): ParsedRexEvent {
  const rec = asRecord(raw);
  if (!rec) return { kind: "ignore" };
  const type = asString(rec.type) ?? asString(rec.event) ?? "";
  if (hasOverflowMarker(rec, type)) {
    return { kind: "resync", reason: type || "missed" };
  }
  if (IGNORED_SERVER_EVENTS.has(type)) {
    return { kind: "ignore" };
  }
  if (
    type === "session_created" ||
    type === "session_destroyed" ||
    type === "session_moved" ||
    type === "session_label_changed"
  ) {
    const payload = asRecord(rec.payload);
    const sessionId = normalizeSessionId(asString(rec.session_id) ?? asString(payload?.session_id));
    return { kind: "full_reconcile", reason: type, sessionId };
  }
  if (type === "block_event") {
    return parseBlockEvent(rec, null);
  }
  if (type === "session_event") {
    const payload = asRecord(rec.payload);
    const sessionId = normalizeSessionId(asString(payload?.session_id) ?? asString(rec.session_id));
    const inner = asRecord(payload?.event);
    if (!inner) {
      return { kind: "full_reconcile", reason: "session_event", sessionId };
    }
    const innerType = asString(inner.type) ?? "";
    if (hasOverflowMarker(inner, innerType)) {
      return { kind: "resync", reason: innerType || "missed" };
    }
    if (innerType && IGNORED_SESSION_INNER_EVENTS.has(innerType)) {
      return { kind: "ignore" };
    }
    if (innerType === "block_event") {
      return parseBlockEvent(inner, sessionId);
    }
    const innerPayload = asRecord(inner.payload) ?? inner;
    if (innerType === "block_closed" || innerType === "block_removed") {
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      if (blockId) {
        return { kind: "block_closed", sessionId, blockId };
      }
      return { kind: "full_reconcile", reason: innerType, sessionId };
    }
    if (innerType === "block_created") {
      const creator = asString(innerPayload.creator_name) ?? asString(innerPayload.creator);
      if (creator && creator !== "com.superlogical.terminal") {
        return { kind: "ignore" };
      }
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      const windowId = normalizeWindowId(asString(innerPayload.window_id) ?? asString(inner.window_id));
      if (blockId && windowId && sessionId) {
        return {
          kind: "block_created",
          sessionId,
          windowId,
          blockId,
          label: asString(innerPayload.label)?.trim() ?? "",
          focused: innerPayload.focused === true || innerPayload.active === true,
        };
      }
      return { kind: "full_reconcile", reason: "block_created", sessionId };
    }
    if (innerType === "block_renamed" || innerType === "block_label_changed") {
      const blockId = normalizeBlockId(asString(innerPayload.block_id) ?? asString(inner.block_id));
      const label = asString(innerPayload.label);
      if (blockId && label !== undefined) {
        return { kind: "block_label_changed", sessionId, blockId, label: label.trim() };
      }
      return { kind: "full_reconcile", reason: innerType, sessionId };
    }
    return { kind: "full_reconcile", reason: innerType || "session_event", sessionId };
  }
  return { kind: "ignore" };
}
