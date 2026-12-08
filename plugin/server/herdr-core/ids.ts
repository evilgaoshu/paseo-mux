export const HC_ID_PREFIX = "hc:";
const HC_WORKSPACE_PREFIX = "hc:ws:";
const HC_TAB_PREFIX = "hc:tab:";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_LABEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** True when `id` belongs to the `herdr-core` (`hc`) backend (`hc:...`). */
export function isHerdrCoreId(id: string): boolean {
  return typeof id === "string" && id.startsWith(HC_ID_PREFIX);
}

/** Validate a raw `herdr-core` terminal address (`t6` or `machine/t7`), rejecting traversal, whitespace, flags, and control chars. */
export function isValidHcAddress(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 130) return false;
  if (raw.includes("..") || raw.includes("\0") || /\s/.test(raw) || raw.startsWith("-")) return false;
  const parts = raw.split("/");
  if (parts.length === 1) return SAFE_SEGMENT_RE.test(parts[0]!);
  if (parts.length === 2) return SAFE_SEGMENT_RE.test(parts[0]!) && SAFE_SEGMENT_RE.test(parts[1]!);
  return false;
}

/** Convert a raw `herdr-core` terminal address (`t6` or `box/t7`) to its namespaced ID (`hc:t6`). */
export function toHcPaneId(address: string): string {
  if (address.startsWith(HC_ID_PREFIX)) return address;
  return `${HC_ID_PREFIX}${address}`;
}

/** Extract and validate a raw `herdr-core` terminal address from a namespaced (`hc:t6`) or raw ID. */
export function parseHcPaneId(terminalId: string): string | null {
  if (typeof terminalId !== "string") return null;
  if (terminalId.startsWith(HC_WORKSPACE_PREFIX) || terminalId.startsWith(HC_TAB_PREFIX)) return null;
  const raw = terminalId.startsWith(HC_ID_PREFIX) ? terminalId.slice(HC_ID_PREFIX.length) : terminalId;
  return isValidHcAddress(raw) ? raw : null;
}

/** True when a validated `herdr-core` terminal address or pane ID targets a remote machine (`machine/t7` or `hc:machine/t7`). */
export function isRemoteHcAddress(addressOrPaneId: string): boolean {
  const parsed = parseHcPaneId(addressOrPaneId);
  return parsed !== null && parsed.includes("/");
}

/** Convert a `mux-app` space ID to a namespaced workspace ID (`hc:ws:<spaceId>`). */
export function toHcWorkspaceId(spaceId: string): string {
  if (spaceId.startsWith(HC_WORKSPACE_PREFIX)) return spaceId;
  return `${HC_WORKSPACE_PREFIX}${spaceId}`;
}

/** Extract a raw space ID from a namespaced workspace ID (`hc:ws:<spaceId>`). */
export function parseHcWorkspaceId(workspaceId: string): string | null {
  if (typeof workspaceId !== "string") return null;
  const raw = workspaceId.startsWith(HC_WORKSPACE_PREFIX)
    ? workspaceId.slice(HC_WORKSPACE_PREFIX.length)
    : workspaceId;
  return SAFE_LABEL_ID_RE.test(raw) && !raw.includes("..") ? raw : null;
}

/** Convert `(spaceId, tabId)` to a namespaced tab ID (`hc:tab:<spaceId>:<tabId>`). */
export function toHcTabId(spaceId: string, tabId: string): string {
  return `${HC_TAB_PREFIX}${spaceId}:${tabId}`;
}

/** Extract `{ spaceId, tabId }` from a namespaced tab ID (`hc:tab:<spaceId>:<tabId>`). */
export function parseHcTabId(tabId: string): { spaceId: string; tabId: string } | null {
  if (typeof tabId !== "string" || !tabId.startsWith(HC_TAB_PREFIX)) return null;
  const rest = tabId.slice(HC_TAB_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return null;
  const spaceId = rest.slice(0, colon);
  const rawTabId = rest.slice(colon + 1);
  if (!SAFE_LABEL_ID_RE.test(spaceId) || !SAFE_LABEL_ID_RE.test(rawTabId)) return null;
  if (spaceId.includes("..") || rawTabId.includes("..")) return null;
  return { spaceId, tabId: rawTabId };
}

/** Map a validated `herdr-core` address (`t6`, `box/t7`) to a filesystem-safe filename stem (`addr-t6`, `addr-box__t7`). */
export function sanitizeHcAddrFilename(address: string): string | null {
  const parsed = parseHcPaneId(address);
  if (!parsed) return null;
  return `addr-${parsed.replace(/\//g, "__")}`;
}

/** Build safe argv (`["attach", addr]`) for `herdr-core attach <addr>` without shell interpolation. */
export function hcAttachArgs(terminalId: string): string[] {
  const addr = parseHcPaneId(terminalId);
  if (!addr) throw new Error(`Invalid herdr-core terminal id: ${terminalId}`);
  return ["attach", addr];
}

/** Human-readable attach command string for notices and UI copy actions. */
export function hcAttachCommand(terminalId: string, bin = "herdr-core"): string {
  const [sub, addr] = hcAttachArgs(terminalId);
  return `${bin} ${sub} ${addr}`;
}
