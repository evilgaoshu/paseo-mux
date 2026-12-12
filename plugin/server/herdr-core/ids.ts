export const HC_ID_PREFIX = "hc:";
const HC_WORKSPACE_PREFIX = "hc:ws:";
const HC_TAB_PREFIX = "hc:tab:";
const HC_WS_PART_PREFIX = "ws:";
const HC_TAB_PART_PREFIX = "tab:";

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_LABEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface HcWorkspaceTarget {
  /** Remote machine name (e.g. `"homelab"` in `hc:homelab/ws:default`), or `null` for local workspaces. */
  machine: string | null;
  /** Raw `herdr.space` label ID (e.g. `"default"` or `"sp..."`). */
  spaceId: string;
}

export interface HcTabTarget {
  /** Remote machine name (e.g. `"homelab"` in `hc:homelab/tab:default:main`), or `null` for local tabs. */
  machine: string | null;
  /** Raw `herdr.space` label ID. */
  spaceId: string;
  /** Raw `herdr.tab` label ID. */
  tabId: string;
}

function isValidHcLabelId(raw: string): boolean {
  return typeof raw === "string" && SAFE_LABEL_ID_RE.test(raw) && !raw.includes("..");
}

/** Validate a `herdr-core` machine name (the `<machine>` segment in `machine/t7`). */
export function isValidHcMachine(raw: string): boolean {
  return typeof raw === "string" && !raw.includes("..") && SAFE_SEGMENT_RE.test(raw);
}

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

/** Extract the remote machine name from a validated `herdr-core` terminal address or pane ID (`hc:box/t7` -> `"box"`), or `null` for local/invalid IDs. */
export function hcMachineOfAddress(addressOrPaneId: string): string | null {
  const parsed = parseHcPaneId(addressOrPaneId);
  if (!parsed) return null;
  const slash = parsed.indexOf("/");
  return slash === -1 ? null : parsed.slice(0, slash);
}

/** True when a validated `herdr-core` terminal address or pane ID targets a remote machine (`machine/t7` or `hc:machine/t7`). */
export function isRemoteHcAddress(addressOrPaneId: string): boolean {
  return hcMachineOfAddress(addressOrPaneId) !== null;
}

/**
 * Convert a `mux-app` space ID (and optional remote machine) to a namespaced workspace ID:
 * - Local: `hc:ws:<spaceId>`
 * - Remote: `hc:<machine>/ws:<spaceId>`
 */
export function toHcWorkspaceId(spaceId: string, machine?: string | null): string {
  const existing = spaceId.startsWith(HC_ID_PREFIX) ? parseHcWorkspaceTarget(spaceId) : null;
  const rawSpaceId = existing ? existing.spaceId : spaceId;
  const effectiveMachine = machine !== undefined ? (machine || null) : (existing?.machine ?? null);
  if (effectiveMachine !== null && !isValidHcMachine(effectiveMachine)) {
    throw new Error(`Invalid herdr-core machine: ${effectiveMachine}`);
  }
  if (!existing && spaceId.startsWith(HC_WORKSPACE_PREFIX) && machine === undefined) return spaceId;
  return effectiveMachine
    ? `${HC_ID_PREFIX}${effectiveMachine}/${HC_WS_PART_PREFIX}${rawSpaceId}`
    : `${HC_WORKSPACE_PREFIX}${rawSpaceId}`;
}

/**
 * Extract `{ machine, spaceId }` from a `herdr-core` workspace ID:
 * - Local: `hc:ws:<spaceId>` (or bare `<spaceId>`) -> `{ machine: null, spaceId }`
 * - Remote: `hc:<machine>/ws:<spaceId>` -> `{ machine, spaceId }`
 */
export function parseHcWorkspaceTarget(workspaceId: string): HcWorkspaceTarget | null {
  if (typeof workspaceId !== "string") return null;
  if (workspaceId.startsWith(HC_WORKSPACE_PREFIX)) {
    const spaceId = workspaceId.slice(HC_WORKSPACE_PREFIX.length);
    return isValidHcLabelId(spaceId) ? { machine: null, spaceId } : null;
  }
  if (workspaceId.startsWith(HC_ID_PREFIX)) {
    const rest = workspaceId.slice(HC_ID_PREFIX.length);
    const slash = rest.indexOf("/");
    if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return null;
    const machine = rest.slice(0, slash);
    const tail = rest.slice(slash + 1);
    if (!isValidHcMachine(machine) || !tail.startsWith(HC_WS_PART_PREFIX)) return null;
    const spaceId = tail.slice(HC_WS_PART_PREFIX.length);
    return isValidHcLabelId(spaceId) ? { machine, spaceId } : null;
  }
  return isValidHcLabelId(workspaceId) ? { machine: null, spaceId: workspaceId } : null;
}

/** Extract a raw space ID from a local (`hc:ws:<spaceId>`) or remote (`hc:<machine>/ws:<spaceId>`) workspace ID. */
export function parseHcWorkspaceId(workspaceId: string): string | null {
  return parseHcWorkspaceTarget(workspaceId)?.spaceId ?? null;
}

/**
 * Convert `(spaceId, tabId)` (and optional remote machine) to a namespaced tab ID:
 * - Local: `hc:tab:<spaceId>:<tabId>`
 * - Remote: `hc:<machine>/tab:<spaceId>:<tabId>`
 */
export function toHcTabId(spaceId: string, tabId: string, machine?: string | null): string {
  const effectiveMachine = machine || null;
  if (effectiveMachine !== null && !isValidHcMachine(effectiveMachine)) {
    throw new Error(`Invalid herdr-core machine: ${effectiveMachine}`);
  }
  return effectiveMachine
    ? `${HC_ID_PREFIX}${effectiveMachine}/${HC_TAB_PART_PREFIX}${spaceId}:${tabId}`
    : `${HC_TAB_PREFIX}${spaceId}:${tabId}`;
}

/**
 * Extract `{ machine, spaceId, tabId }` from a local (`hc:tab:<spaceId>:<tabId>`)
 * or remote (`hc:<machine>/tab:<spaceId>:<tabId>`) tab ID.
 */
export function parseHcTabTarget(tabId: string): HcTabTarget | null {
  if (typeof tabId !== "string" || !tabId.startsWith(HC_ID_PREFIX)) return null;
  let machine: string | null = null;
  let rest: string;
  if (tabId.startsWith(HC_TAB_PREFIX)) {
    rest = tabId.slice(HC_TAB_PREFIX.length);
  } else {
    const afterPrefix = tabId.slice(HC_ID_PREFIX.length);
    const slash = afterPrefix.indexOf("/");
    if (slash <= 0 || afterPrefix.indexOf("/", slash + 1) !== -1) return null;
    machine = afterPrefix.slice(0, slash);
    const tail = afterPrefix.slice(slash + 1);
    if (!isValidHcMachine(machine) || !tail.startsWith(HC_TAB_PART_PREFIX)) return null;
    rest = tail.slice(HC_TAB_PART_PREFIX.length);
  }
  const colon = rest.indexOf(":");
  if (colon <= 0 || colon === rest.length - 1) return null;
  const spaceId = rest.slice(0, colon);
  const rawTabId = rest.slice(colon + 1);
  if (!isValidHcLabelId(spaceId) || !isValidHcLabelId(rawTabId)) return null;
  return { machine, spaceId, tabId: rawTabId };
}

/** Extract `{ spaceId, tabId }` from a local (`hc:tab:<spaceId>:<tabId>`) or remote (`hc:<machine>/tab:<spaceId>:<tabId>`) tab ID. */
export function parseHcTabId(tabId: string): { spaceId: string; tabId: string } | null {
  const parsed = parseHcTabTarget(tabId);
  return parsed ? { spaceId: parsed.spaceId, tabId: parsed.tabId } : null;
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
