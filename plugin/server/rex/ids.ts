/**
 * Namespace and validation helpers for local `Rex` backend identifiers: `rex:session:<uuid>`, `rex:window:<uuid>`,
 * `rex:block:<uuid>`. All Rex identifiers are prefixed with `"rex:"` so `CompositeBackend` can route `herdr-core`
 * (`hc:`), `tmux` (`tmux:`), and `rex` (`rex:`) targets concurrently.
 *
 * Remote Rex hosts are not supported: a host-prefixed id from an older version (`rex:<host>/block:<uuid>`) parses as
 * `null`, so it is reported as not found and never routed to the local server.
 */

export const REX_ID_PREFIX = "rex:";
const SAFE_REX_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isRexId(id: string): boolean {
  return id.startsWith(REX_ID_PREFIX);
}

export function isValidRexUuid(raw: string): boolean {
  return typeof raw === "string" && !raw.includes("..") && SAFE_REX_PART.test(raw);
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

function normalizeTypedId(raw: string, prefix: "session:" | "window:" | "block:"): string {
  const stripped = raw.startsWith(REX_ID_PREFIX) ? raw.slice(REX_ID_PREFIX.length) : raw;
  const native = stripped.startsWith(prefix) ? stripped : `${prefix}${stripped}`;
  if (!isValidRexUuid(native.slice(prefix.length))) {
    throw new Error(`Invalid Rex ${prefix.slice(0, -1)} id: ${raw}`);
  }
  return `${REX_ID_PREFIX}${native}`;
}

function parseTyped(rawId: string, validator: (value: string) => boolean): string | null {
  if (!rawId.startsWith(REX_ID_PREFIX)) return null;
  const native = rawId.slice(REX_ID_PREFIX.length);
  return validator(native) ? native : null;
}

/** Normalize a native Rex session ID (`session:<uuid>` or `<uuid>`) into `"rex:session:<uuid>"`. */
export function toRexWorkspaceId(sessionId: string): string {
  return normalizeTypedId(sessionId, "session:");
}

/** Extract the native Rex session ID (`session:<uuid>`) from `"rex:session:<uuid>"`, else `null`. */
export function parseRexWorkspaceId(workspaceId: string): string | null {
  return parseTyped(workspaceId, isValidRexSessionId);
}

/** Normalize a native Rex window ID (`window:<uuid>` or `<uuid>`) into `"rex:window:<uuid>"`. */
export function toRexTabId(windowId: string): string {
  return normalizeTypedId(windowId, "window:");
}

/** Extract the native Rex window ID (`window:<uuid>`) from `"rex:window:<uuid>"`, else `null`. */
export function parseRexTabId(tabId: string): string | null {
  return parseTyped(tabId, isValidRexWindowId);
}

/** Normalize a native Rex block ID (`block:<uuid>` or `<uuid>`) into `"rex:block:<uuid>"`. */
export function toRexPaneId(blockId: string): string {
  return normalizeTypedId(blockId, "block:");
}

/** Extract the native Rex block ID (`block:<uuid>`) from `"rex:block:<uuid>"`, else `null`. */
export function parseRexPaneId(terminalId: string): string | null {
  return parseTyped(terminalId, isValidRexBlockId);
}

/** Sanitize a native Rex block ID (`block:<uuid>`) for hook filenames (`block-<uuid>`). */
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
  const blockId = parseRexPaneId(terminalId);
  if (!blockId) {
    throw new Error(`Invalid Rex terminal id: ${terminalId}`);
  }
  const args = ["--autostart=false", "block", "focus"];
  if (sessionId) {
    const sid = parseRexWorkspaceId(sessionId) ?? (isValidRexSessionId(sessionId) ? sessionId : null);
    if (!sid) throw new Error(`Invalid Rex session id: ${sessionId}`);
    args.push("-s", sid);
  }
  args.push(blockId);
  return args;
}

/** Human-readable focus command hint for a Rex block. */
export function rexFocusCommand(terminalId: string, sessionId?: string, bin = "rex"): string {
  return [bin, ...rexFocusArgs(terminalId, sessionId)].join(" ");
}
