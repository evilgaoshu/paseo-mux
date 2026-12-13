import { clockSkewMs } from "../time.js";
import { parseTimestampMs, type FlatAgent } from "../view.js";
import type { PaneSection } from "../view-sections.js";

/**
 * Dead band for daemon clock-skew updates (1 second).
 *
 * Every UI consumer of `skewMs` has at most 1-second display resolution:
 * - `PaneRowContent` (`rowTexts`): Anthropic prompt-cache countdowns (`< 60s`) and `lastActivityAt` (`< 60s`) format
 *   to whole seconds (`45s`, `40s ago`); `stateDurationText`, `sessionStartedAt`, and `agentSpeech` are 1-minute
 *   resolution.
 * - `PaneSheetBody` (`detailLines`): uses `nowMs` only for the same-day calendar check (`clockText` / `clockTextMs`).
 *
 * Per-poll network and event-loop jitter shifts raw `clockSkewMs(serverNow, dataUpdatedAt)` by ±1–50 ms every 10 s.
 * Holding the last committed skew whenever `|raw - prev| <= 1000 ms` prevents jitter from defeating `React.memo` on
 * `WorkspaceSection` and `PaneRow`, while still tracking real NTP/clock steps larger than 1 second and avoiding
 * boundary chatter through hysteresis around the committed value.
 */
export const SKEW_DEADBAND_MS = 1_000;

/**
 * Measures raw daemon clock skew in milliseconds, or returns `null` when `serverNow` is absent/invalid or
 * `receivedAtMs` is not a valid positive timestamp (e.g., before the first query response).
 */
export function rawClockSkewMs(serverNow: string | undefined, receivedAtMs: number): number | null {
  if (!Number.isFinite(receivedAtMs) || receivedAtMs <= 0) return null;
  if (parseTimestampMs(serverNow) === null) return null;
  const skew = clockSkewMs(serverNow, receivedAtMs);
  return skew === 0 ? 0 : skew;
}

/**
 * Dead-band hysteresis filter for daemon clock skew. Adopts the first valid measurement, ignores subsequent changes
 * within `±deadbandMs` of the committed skew, and commits any larger drift as the new baseline.
 */
export function stabilizeSkewMs(
  prev: number | null,
  raw: number | null,
  deadbandMs: number = SKEW_DEADBAND_MS,
): number | null {
  if (raw === null || !Number.isFinite(raw)) return prev;
  const normalized = raw === 0 ? 0 : raw;
  if (prev === null) return normalized;
  return Math.abs(normalized - prev) > deadbandMs ? normalized : prev;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function sameWorkspace(a: FlatAgent["workspace"], b: FlatAgent["workspace"]): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.number === b.number &&
      a.label === b.label &&
      a.cwd === b.cwd &&
      a.backend === b.backend)
  );
}

function sameTab(a: FlatAgent["tab"], b: FlatAgent["tab"]): boolean {
  return a === b || (a.id === b.id && a.number === b.number && a.label === b.label);
}

function sameFlatAgent(a: FlatAgent, b: FlatAgent): boolean {
  if (a === b) return true;
  return (
    a.tabPanes === b.tabPanes &&
    sameWorkspace(a.workspace, b.workspace) &&
    sameTab(a.tab, b.tab) &&
    deepEqual(a.agent, b.agent)
  );
}

function sameOptionalStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSection(a: PaneSection, b: PaneSection, nextItems: readonly FlatAgent[]): boolean {
  if (a.items.length !== nextItems.length) return false;
  for (let i = 0; i < nextItems.length; i++) {
    if (a.items[i] !== nextItems[i]) return false;
  }
  return (
    a.key === b.key &&
    a.groupBy === b.groupBy &&
    a.title === b.title &&
    a.newWorkspaceId === b.newWorkspaceId &&
    a.backendKind === b.backendKind &&
    a.statusBucket === b.statusBucket &&
    sameWorkspace(a.workspace, b.workspace) &&
    sameOptionalStringArray(a.backends, b.backends) &&
    sameOptionalStringArray(a.remoteMachines, b.remoteMachines) &&
    sameOptionalStringArray(a.hosts, b.hosts) &&
    deepEqual(a.agentBadge, b.agentBadge) &&
    deepEqual(a.newTarget, b.newTarget)
  );
}

export const EMPTY_SECTIONS: readonly PaneSection[] = [];

/**
 * Reuses previous `FlatAgent`, `PaneSection`, and outer array references whenever their underlying data is unchanged.
 * Keeps `React.memo` effective on `WorkspaceSection` and `PaneRow` across refetches where only `serverNow` /
 * `referenceNowMs` advanced, or where only a subset of workspaces or panes changed.
 */
export function stabilizeSections(
  prev: readonly PaneSection[],
  next: readonly PaneSection[],
): readonly PaneSection[] {
  if (next.length === 0) return prev.length === 0 ? prev : EMPTY_SECTIONS;
  if (prev.length === 0) return next;

  const prevByKey = new Map<string, PaneSection>();
  const prevItemsByTerminalId = new Map<string, FlatAgent>();
  for (const section of prev) {
    prevByKey.set(section.key ?? section.workspace.id, section);
    for (const item of section.items) {
      prevItemsByTerminalId.set(item.agent.terminalId, item);
    }
  }

  let allSectionsSame = prev.length === next.length;
  const out: PaneSection[] = [];

  for (let i = 0; i < next.length; i++) {
    const section = next[i];
    if (!section) continue;
    const prevSection = prevByKey.get(section.key ?? section.workspace.id);

    let anyItemReused = false;
    const stabilizedItems: FlatAgent[] = [];
    for (const item of section.items) {
      const prevItem = prevItemsByTerminalId.get(item.agent.terminalId);
      if (prevItem && sameFlatAgent(prevItem, item)) {
        stabilizedItems.push(prevItem);
        anyItemReused = true;
      } else {
        stabilizedItems.push(item);
      }
    }

    const chosen =
      prevSection && sameSection(prevSection, section, stabilizedItems)
        ? prevSection
        : anyItemReused
          ? { ...section, items: stabilizedItems }
          : section;
    out.push(chosen);
    if (allSectionsSame && prev[i] !== chosen) {
      allSectionsSame = false;
    }
  }

  return allSectionsSame ? prev : out;
}
