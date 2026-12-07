/**
 * Namespace and validation helpers for `Rex` backend identifiers:
 * - Local: `rex:session:<uuid>`, `rex:window:<uuid>`, `rex:block:<uuid>`
 * - Remote host (`rex -S <host>`): `rex:<host>/session:<uuid>`, `rex:<host>/window:<uuid>`, `rex:<host>/block:<uuid>`
 *
 * All Rex identifiers are prefixed with `"rex:"` so `CompositeBackend` can route
 * `herdr-core` (`hc:`), `tmux` (`tmux:`), and `rex` (`rex:`) targets concurrently.
 */

export const REX_ID_PREFIX = "rex:";
const SAFE_REX_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_REX_HOST = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,127}$/;

export interface RexTarget {
  /** Remote Rex host label (`rex -S <host>`), or `null` for the local Rex server. */
  host: string | null;
  /** Native Rex identifier (`session:<uuid>`, `window:<uuid>`, or `block:<uuid>`). */
  id: string;
}

export function isRexId(id: string): boolean {
  return id.startsWith(REX_ID_PREFIX);
}

export function isValidRexHost(raw: string): boolean {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 128 &&
    !raw.includes("..") &&
    !raw.startsWith("-") &&
    SAFE_REX_HOST.test(raw)
  );
}

export function isValidRexUuid(raw: string): boolean {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 128 &&
    !raw.includes("..") &&
    !raw.startsWith("-") &&
    SAFE_REX_PART.test(raw)
  );
}

export function isValidRexSessionId(raw: string): boolean {
  return raw.startsWith("session:") && isValidRexUuid(raw.slice("session:".length));
}

export function isValidRexWindowId(raw: string): boolean {
  return raw.startsWith("window:") && isValidRexUuid(raw.slice("window:".length));
}

export function isValidRexBlockId(raw: string): boolean {
  return raw.startsWith("block:") && isValidRexUuid(raw.slice("block:".length));
}

function splitHostPrefix(raw: string): { host: string | null; rest: string } | null {
  const slash = raw.indexOf("/");
  if (slash === -1) return { host: null, rest: raw };
  if (raw.indexOf("/", slash + 1) !== -1) return null;
  const host = raw.slice(0, slash);
  const rest = raw.slice(slash + 1);
  if (!isValidRexHost(host) || !rest) return null;
  return { host, rest };
}

function normalizeTypedId(raw: string, prefix: "session:" | "window:" | "block:", host?: string | null): string {
  const stripped = raw.startsWith(REX_ID_PREFIX) ? raw.slice(REX_ID_PREFIX.length) : raw;
  const split = splitHostPrefix(stripped);
  if (!split) {
    throw new Error(`Invalid Rex ${prefix.slice(0, -1)} id: ${raw}`);
  }
  const effectiveHost = host !== undefined ? (host || null) : split.host;
  if (effectiveHost !== null && !isValidRexHost(effectiveHost)) {
    throw new Error(`Invalid Rex host: ${effectiveHost}`);
  }
  const native = split.rest.startsWith(prefix) ? split.rest : `${prefix}${split.rest}`;
  const uuid = native.slice(prefix.length);
  if (!isValidRexUuid(uuid)) {
    throw new Error(`Invalid Rex ${prefix.slice(0, -1)} id: ${raw}`);
  }
  return effectiveHost ? `${effectiveHost}/${native}` : native;
}

function parseTypedTarget(rawId: string, validator: (value: string) => boolean): RexTarget | null {
  if (!rawId.startsWith(REX_ID_PREFIX)) return null;
  const split = splitHostPrefix(rawId.slice(REX_ID_PREFIX.length));
  if (!split || !validator(split.rest)) return null;
  return { host: split.host, id: split.rest };
}

/** Normalize a native Rex session ID (`session:<uuid>` or `<uuid>`) into `"rex:session:<uuid>"` or `"rex:<host>/session:<uuid>"`. */
export function toRexWorkspaceId(sessionId: string, host?: string | null): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(sessionId, "session:", host)}`;
}

/** Extract `{ host, id }` from `"rex:session:<uuid>"` or `"rex:<host>/session:<uuid>"`, else `null`. */
export function parseRexWorkspaceTarget(workspaceId: string): RexTarget | null {
  return parseTypedTarget(workspaceId, isValidRexSessionId);
}

/** Extract the native Rex session ID (`session:<uuid>`) from `"rex:session:<uuid>"` or `"rex:<host>/session:<uuid>"`, else `null`. */
export function parseRexWorkspaceId(workspaceId: string): string | null {
  return parseRexWorkspaceTarget(workspaceId)?.id ?? null;
}

/** Normalize a native Rex window ID (`window:<uuid>` or `<uuid>`) into `"rex:window:<uuid>"` or `"rex:<host>/window:<uuid>"`. */
export function toRexTabId(windowId: string, host?: string | null): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(windowId, "window:", host)}`;
}

/** Extract `{ host, id }` from `"rex:window:<uuid>"` or `"rex:<host>/window:<uuid>"`, else `null`. */
export function parseRexTabTarget(tabId: string): RexTarget | null {
  return parseTypedTarget(tabId, isValidRexWindowId);
}

/** Extract the native Rex window ID (`window:<uuid>`) from `"rex:window:<uuid>"` or `"rex:<host>/window:<uuid>"`, else `null`. */
export function parseRexTabId(tabId: string): string | null {
  return parseRexTabTarget(tabId)?.id ?? null;
}

/** Normalize a native Rex block ID (`block:<uuid>` or `<uuid>`) into `"rex:block:<uuid>"` or `"rex:<host>/block:<uuid>"`. */
export function toRexPaneId(blockId: string, host?: string | null): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(blockId, "block:", host)}`;
}

/** Extract `{ host, id }` from `"rex:block:<uuid>"` or `"rex:<host>/block:<uuid>"`, else `null`. */
export function parseRexPaneTarget(terminalId: string): RexTarget | null {
  return parseTypedTarget(terminalId, isValidRexBlockId);
}

/** Extract the native Rex block ID (`block:<uuid>`) from `"rex:block:<uuid>"` or `"rex:<host>/block:<uuid>"`, else `null`. */
export function parseRexPaneId(terminalId: string): string | null {
  return parseRexPaneTarget(terminalId)?.id ?? null;
}

/** Sanitize a local native Rex block ID (`block:<uuid>`) for hook filenames (`block-<uuid>`). Rejects remote host IDs. */
export function sanitizeRexBlockFilename(blockId: string): string | null {
  const native = blockId.startsWith(REX_ID_PREFIX) ? blockId.slice(REX_ID_PREFIX.length) : blockId;
  if (!isValidRexBlockId(native)) return null;
  return `block-${native.slice("block:".length)}`;
}

/**
 * Build safe argv to focus a Rex block in an attached Rex GUI client (`rex block focus`).
 * Note: Rex has no interactive CLI TTY attach command (`rex attach` does not exist).
 */
export function rexFocusArgs(terminalId: string, sessionId?: string): string[] {
  const paneTarget = parseRexPaneTarget(terminalId);
  if (!paneTarget) {
    throw new Error(`Invalid Rex terminal id: ${terminalId}`);
  }
  const args = ["--autostart=false"];
  if (paneTarget.host) {
    args.push("-S", paneTarget.host);
  }
  args.push("block", "focus");
  if (sessionId) {
    const wsTarget = parseRexWorkspaceTarget(sessionId);
    const sid = wsTarget?.id ?? (isValidRexSessionId(sessionId) ? sessionId : null);
    if (!sid || (wsTarget?.host && paneTarget.host && wsTarget.host !== paneTarget.host)) {
      throw new Error(`Invalid Rex session id: ${sessionId}`);
    }
    args.push("-s", sid);
  }
  args.push(paneTarget.id);
  return args;
}

/** Human-readable focus command hint for a Rex block. */
export function rexFocusCommand(terminalId: string, sessionId?: string, bin = "rex"): string {
  const args = rexFocusArgs(terminalId, sessionId);
  return [bin, ...args].join(" ");
}
