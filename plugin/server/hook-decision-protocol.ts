// Agent-neutral NDJSON v1 wire protocol types, constants, and envelope parsing/formatting
// for the local Unix domain socket hook decision server.
export const HOOK_PROTOCOL_VERSION = 1 as const;
export const MAX_HOOK_REQUEST_BYTES = 32 * 1024;
export const MAX_HOOK_RESPONSE_BYTES = 8 * 1024;

const MAX_NONCE_CHARS = 256;
const MAX_AGENT_CHARS = 64;
const MAX_EVENT_CHARS = 128;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface HookWirePaneHints {
  readonly tmux?: string;
  readonly hc?: string;
  readonly rex?: string;
}

export interface HookWireRequest {
  readonly v: 1;
  readonly nonce: string;
  readonly agent: string;
  readonly event: string;
  readonly pane?: HookWirePaneHints;
  readonly sessionId?: string;
  readonly ts?: number;
  readonly pid?: number;
  readonly ancestors?: readonly number[];
  readonly agentId?: string;
  readonly agentType?: string;
  readonly toolName?: string;
  readonly toolInput?: unknown;
  readonly toolInputTruncated?: boolean;
  readonly toolInputBytes?: number;
  readonly toolKind?: string;
  readonly maxWaitMs?: number;
  /** Raw parsed JSON object for downstream adapter validation. */
  readonly raw: Readonly<Record<string, unknown>>;
}

export type HookDecisionReply =
  | { readonly action: "allow"; readonly requestId: string }
  | {
      readonly action: "deny";
      readonly requestId: string;
      readonly message?: string;
      readonly interrupt?: boolean;
    }
  | { readonly action: "fallback"; readonly reason: string }
  | { readonly action: "cancelled"; readonly reason: string };

export type HookWireResponse =
  | { readonly v: 1; readonly nonce: string; readonly action: "allow"; readonly requestId: string }
  | {
      readonly v: 1;
      readonly nonce: string;
      readonly action: "deny";
      readonly requestId: string;
      readonly message?: string;
      readonly interrupt?: boolean;
    }
  | { readonly v: 1; readonly nonce: string; readonly action: "fallback"; readonly reason: string }
  | { readonly v: 1; readonly nonce: string; readonly action: "cancelled"; readonly reason: string };

export interface HookDecisionConnection {
  readonly nonce: string;
  readonly isOpen: boolean;
  readonly hasReplied: boolean;
  /**
   * Write at most one NDJSON response line (`<= 8 KiB`) and end the connection.
   * Rejects if already replied, response exceeds 8 KiB, socket is closed, or write fails mid-flight.
   */
  send(reply: HookDecisionReply): Promise<void>;
  /** Subscribe to socket close/disconnect events. Returns an unsubscribe function. */
  onClose(listener: () => void): () => void;
  /** Immediately destroy the underlying socket without writing. */
  destroy(): void;
}

export type ParseWireRequestResult =
  | { readonly ok: true; readonly request: HookWireRequest }
  | { readonly ok: false; readonly nonce: string; readonly reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeNonce(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_NONCE_CHARS) return null;
  if (value.trim().length === 0 || CONTROL_CHAR_RE.test(value)) return null;
  return value;
}

function nonEmptyBoundedString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parsePaneHints(raw: unknown): HookWirePaneHints | undefined {
  if (!isPlainObject(raw)) return undefined;
  const tmux = optionalString(raw.tmux);
  const hc = optionalString(raw.hc);
  const rex = optionalString(raw.rex);
  if (!tmux && !hc && !rex) return undefined;
  return {
    ...(tmux ? { tmux } : {}),
    ...(hc ? { hc } : {}),
    ...(rex ? { rex } : {}),
  };
}

function parseAncestors(raw: unknown): readonly number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item <= 0) return undefined;
    out.push(item);
  }
  return out;
}

export function parseHookWireRequest(lineText: string): ParseWireRequestResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lineText);
  } catch {
    return { ok: false, nonce: "", reason: "malformed_json" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, nonce: "", reason: "invalid_envelope" };
  }
  const validNonce = sanitizeNonce(parsed.nonce);
  if (parsed.v !== HOOK_PROTOCOL_VERSION) {
    return { ok: false, nonce: validNonce ?? "", reason: "unsupported_version" };
  }
  if (!validNonce) {
    return { ok: false, nonce: "", reason: "invalid_nonce" };
  }
  const agent = nonEmptyBoundedString(parsed.agent, MAX_AGENT_CHARS);
  const event = nonEmptyBoundedString(parsed.event, MAX_EVENT_CHARS);
  if (!agent || !event) {
    return { ok: false, nonce: validNonce, reason: "invalid_envelope" };
  }
  const pane = parsePaneHints(parsed.pane);
  const sessionId = optionalString(parsed.sessionId);
  const ts = optionalFiniteNumber(parsed.ts);
  const pid = optionalFiniteNumber(parsed.pid);
  const ancestors = parseAncestors(parsed.ancestors);
  const agentId = optionalString(parsed.agentId);
  const agentType = optionalString(parsed.agentType);
  const toolName = optionalString(parsed.toolName);
  const toolInputTruncated = typeof parsed.toolInputTruncated === "boolean" ? parsed.toolInputTruncated : undefined;
  const toolInputBytes = optionalFiniteNumber(parsed.toolInputBytes);
  const toolKind = optionalString(parsed.toolKind);
  const maxWaitMs = optionalFiniteNumber(parsed.maxWaitMs);
  return {
    ok: true,
    request: {
      v: 1,
      nonce: validNonce,
      agent,
      event,
      ...(pane ? { pane } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(ts !== undefined ? { ts } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(ancestors !== undefined ? { ancestors } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(agentType !== undefined ? { agentType } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(Object.hasOwn(parsed, "toolInput") ? { toolInput: parsed.toolInput } : {}),
      ...(toolInputTruncated !== undefined ? { toolInputTruncated } : {}),
      ...(toolInputBytes !== undefined ? { toolInputBytes } : {}),
      ...(toolKind !== undefined ? { toolKind } : {}),
      ...(maxWaitMs !== undefined ? { maxWaitMs } : {}),
      raw: parsed,
    },
  };
}

export function formatHookWireResponse(nonce: string, reply: HookDecisionReply): HookWireResponse {
  if (reply.action === "allow") {
    return { v: HOOK_PROTOCOL_VERSION, nonce, action: "allow", requestId: reply.requestId };
  }
  if (reply.action === "deny") {
    return {
      v: HOOK_PROTOCOL_VERSION,
      nonce,
      action: "deny",
      requestId: reply.requestId,
      ...(reply.message !== undefined ? { message: reply.message } : {}),
      ...(reply.interrupt === true ? { interrupt: true } : {}),
    };
  }
  return {
    v: HOOK_PROTOCOL_VERSION,
    nonce,
    action: reply.action,
    reason: reply.reason,
  };
}
