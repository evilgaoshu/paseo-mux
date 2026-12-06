/**
 * Namespace and validation helpers for `Rex` backend identifiers (`rex:session:<uuid>`,
 * `rex:window:<uuid>`, `rex:block:<uuid>`).
 *
 * All Rex identifiers are prefixed with `"rex:"` so `CompositeBackend` can route
 * `herdr-core` (`hc:`), `tmux` (`tmux:`), and `rex` (`rex:`) targets concurrently.
 */

export const REX_ID_PREFIX = "rex:";
const SAFE_REX_PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isRexId(id: string): boolean {
  return id.startsWith(REX_ID_PREFIX);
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

function normalizeTypedId(raw: string, prefix: "session:" | "window:" | "block:"): string {
  const stripped = raw.startsWith(REX_ID_PREFIX) ? raw.slice(REX_ID_PREFIX.length) : raw;
  const native = stripped.startsWith(prefix) ? stripped : `${prefix}${stripped}`;
  const uuid = native.slice(prefix.length);
  if (!isValidRexUuid(uuid)) {
    throw new Error(`Invalid Rex ${prefix.slice(0, -1)} id: ${raw}`);
  }
  return native;
}

/** Normalize a native Rex session ID (`session:<uuid>` or `<uuid>`) into `"rex:session:<uuid>"`. */
export function toRexWorkspaceId(sessionId: string): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(sessionId, "session:")}`;
}

/** Extract the native Rex session ID (`session:<uuid>`) from `"rex:session:<uuid>"`, else `null`. */
export function parseRexWorkspaceId(workspaceId: string): string | null {
  if (!workspaceId.startsWith(REX_ID_PREFIX)) return null;
  const raw = workspaceId.slice(REX_ID_PREFIX.length);
  return isValidRexSessionId(raw) ? raw : null;
}

/** Normalize a native Rex window ID (`window:<uuid>` or `<uuid>`) into `"rex:window:<uuid>"`. */
export function toRexTabId(windowId: string): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(windowId, "window:")}`;
}

/** Extract the native Rex window ID (`window:<uuid>`) from `"rex:window:<uuid>"`, else `null`. */
export function parseRexTabId(tabId: string): string | null {
  if (!tabId.startsWith(REX_ID_PREFIX)) return null;
  const raw = tabId.slice(REX_ID_PREFIX.length);
  return isValidRexWindowId(raw) ? raw : null;
}

/** Normalize a native Rex block ID (`block:<uuid>` or `<uuid>`) into `"rex:block:<uuid>"`. */
export function toRexPaneId(blockId: string): string {
  return `${REX_ID_PREFIX}${normalizeTypedId(blockId, "block:")}`;
}

/** Extract the native Rex block ID (`block:<uuid>`) from `"rex:block:<uuid>"`, else `null`. */
export function parseRexPaneId(terminalId: string): string | null {
  if (!terminalId.startsWith(REX_ID_PREFIX)) return null;
  const raw = terminalId.slice(REX_ID_PREFIX.length);
  return isValidRexBlockId(raw) ? raw : null;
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
    if (!sid) {
      throw new Error(`Invalid Rex session id: ${sessionId}`);
    }
    args.push("-s", sid);
  }
  args.push(blockId);
  return args;
}

/** Human-readable focus command hint for a Rex block. */
export function rexFocusCommand(terminalId: string, sessionId?: string, bin = "rex"): string {
  const args = rexFocusArgs(terminalId, sessionId);
  return [bin, ...args].join(" ");
}
