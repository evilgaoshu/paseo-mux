import type { BlockingSubprocess } from "../shared/rpc.js";
import type { FlatAgent } from "./view.js";
import { backgroundDetailLine, rowBackgroundText } from "./background-shells.js";
import { agentSpeech, isFinishedUnseen, statusLabel } from "./helpers.js";
import { paneText, plainState, shortPath, tabText, workspaceText } from "./helpers-place.js";
import { agoText, cacheColdAtMs, classifyCache, cacheText, clockText, clockTextMs, isCacheAlert, stateDurationText, TICK_SLOW_MS, TICK_SPEECH_MS, tickIntervalMs, type CacheState } from "./time.js";

/** Format a display-only longest-running descendant subprocess (e.g. `npm test · 42s`). */
export function formatBlockingSubprocess(proc: BlockingSubprocess | null | undefined): string | null {
  if (!proc?.command) return null;
  if (proc.elapsedSec === null || proc.elapsedSec === undefined) return proc.command;
  const sec = Math.max(0, Math.floor(proc.elapsedSec));
  if (sec < 60) return `${proc.command} · ${sec}s`;
  if (sec < 3600) {
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${proc.command} · ${rem === 0 ? `${mins}m` : `${mins}m ${rem}s`}`;
  }
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  return `${proc.command} · ${mins === 0 ? `${hours}h` : `${hours}h ${mins}m`}`;
}

/**
 * The strings one agent row shows, built from plain values for `PaneRowContent` (the row's leaf clock): only visible
 * rows with live visual or spoken time/cache facts tick, leaving `WorkspaceSection` and `PaneRow` memoised across ticks.
 */
export interface RowTexts {
  /** Line 2: where the agent is (and its folder when that adds something). */
  place: string;
  /** The pane's name, or `pane 2` when its tab holds several and it has no name; shown after the place and never cut; empty when not needed. */
  pin: string;
  /** The time and cache facts, joined; may be empty. */
  times: string;
  /** Duration suffix for a wide row's status head (e.g. `≥ 4m` -> `Blocked ≥ 4m`) when state duration is the fallback time fact; null on compact (folded into `place`) or when not applicable. */
  headSuffix: string | null;
  /** The cache fragment alone, so the row can colour it. */
  cache: string | null;
  /** Warning tone for the times line: blocked with a cooling cache, or read-only in compact view. */
  alert: boolean;
  speech: string;
}

/** Workspace and tab of the place line, without the pane (see `pin`). */
/**
 * A tab or pane name, unless it only repeats what the row already says: its title, harness, kind or program. Backends
 * name tabs after the program (a tmux window `pi`) and panes after their title, which would print the same word twice.
 */
export function addedName(name: string, item: FlatAgent, label: string): string {
  const key = name.trim().toLowerCase();
  if (!key) return "";
  const { agent } = item;
  const shown = [label, agent.harness, agent.kind, agent.program].map((value) => value?.trim().toLowerCase());
  return shown.includes(key) ? "" : name;
}

const grouped = (item: FlatAgent, isGrouped: boolean, tab: string): string => (isGrouped ? [] : [workspaceText(item.workspace)]).concat(tab).filter(Boolean).join(" › ");

const stripAgo = (text: string | null): string | null => (text ? text.replace(/ ago$/, "") : null);

/**
 * The single time fact shown in compact view. A degraded agent (`inputMode === "degraded"`) or read-only agent
 * (`inputReady === false`) shows that warning first in warning tone; else a blocked agent whose prompt cache is cooling
 * shows that countdown so the warning tone matches the text; otherwise last activity, then session start, then any
 * cache text (state duration is folded into the status head so the status word is never repeated). Plain terminals and
 * agents with no times return empty string.
 */
function compactTimeFact(
  agent: FlatAgent["agent"],
  state: CacheState,
  active: string | null,
  started: string | null,
  cache: string | null,
  narrow: boolean,
): string {
  if (agent.inputMode === "degraded") return narrow ? "degraded" : "degraded (fallback)";
  if (agent.inputReady === false) return "read-only";
  if (isCacheAlert(state, agent.status) && cache) return cache;
  if (active) return `active ${narrow ? stripAgo(active) : active}`;
  if (started) return `started ${narrow ? stripAgo(started) : started}`;
  if (cache) return cache;
  return "";
}

/**
 * Tick interval for one visible non-expanded row's leaf clock, or null when neither its visible line 2 nor its
 * screen-reader `accessibilityLabel` changes over time (e.g. plain terminals without timestamps, or agents with no
 * live timestamps/cache). Uses 1 Hz only while actively displaying a cache countdown under two minutes, 15 s for
 * visible relative times, and 60 s when line 2 is visually static (degraded/read-only/compact cold cache) while the
 * spoken accessibility label still carries a live time or cache fact.
 */
export function rowTickIntervalMs(agent: FlatAgent["agent"], nowMs: number, compact = false): number | null {
  const state = classifyCache(agent.cache, agent.status, nowMs);
  const hasLastActivity = agoText(agent.lastActivityAt, nowMs) !== null;
  const hasStateDur = !agent.plain && stateDurationText(agent.stateChangedAt, agent.stateChangedExact, nowMs) !== null;
  const hasLiveCacheSpeech = state.kind === "warm" || state.kind === "cooling" || state.kind === "cold";
  const speechInterval = hasLastActivity || hasStateDur || hasLiveCacheSpeech ? TICK_SPEECH_MS : null;

  const degraded = agent.inputMode === "degraded";
  const readOnly = !degraded && agent.inputReady === false;
  if (degraded || readOnly) return speechInterval;
  const cache = cacheText(state, compact);
  if (isCacheAlert(state, agent.status) && cache) return tickIntervalMs([state]);
  if (hasLastActivity) return TICK_SLOW_MS;
  if (hasStateDur) return TICK_SLOW_MS;
  if (agoText(agent.sessionStartedAt, nowMs, false) !== null) return TICK_SLOW_MS;
  if (cache !== null) {
    if (state.kind === "warm" || state.kind === "cooling") return tickIntervalMs([state]);
    if (state.kind === "cold" && !compact) return TICK_SLOW_MS;
  }
  return speechInterval;
}

export function rowTexts(
  item: FlatAgent,
  label: string,
  nowMs: number,
  opts: { compact: boolean; grouped: boolean; expanded?: boolean; extraContext?: string | null },
): RowTexts {
  const { agent } = item;
  const expanded = opts.expanded ?? false;
  const extraContext = opts.extraContext || null;
  const degraded = agent.inputMode === "degraded";
  const readOnly = !degraded && agent.inputReady === false;
  const inputAlert = degraded || readOnly;
  const state: CacheState = classifyCache(agent.cache, agent.status, nowMs);
  const cache = cacheText(state, opts.compact);
  // A pane with no agent has no agent state, so no "state since" either.
  const stateDur = agent.plain ? null : stateDurationText(agent.stateChangedAt, agent.stateChangedExact, nowMs);
  const active = agoText(agent.lastActivityAt, nowMs);
  const started = agoText(agent.sessionStartedAt, nowMs, false);
  const showCwd = agent.cwd && (!opts.grouped || agent.cwd !== item.workspace.cwd);
  const pane = addedName(paneText(agent, item.tabPanes), item, label);
  const tab = addedName(tabText(item.tab), item, label);
  const cacheAlert = isCacheAlert(state, agent.status);
  const statusWord = isFinishedUnseen(agent) ? "Finished" : statusLabel(agent.status);
  // Right after the status word, which wide rows put in front of `place`: `Idle · 2 shells`.
  const background = rowBackgroundText(agent);
  const blockingHint =
    !agent.plain && agent.status === "working" ? formatBlockingSubprocess(agent.blockingSubprocess) : null;
  let place: string;
  let times: string[];
  let headSuffix: string | null = null;
  if (!expanded) {
    // Both compact and wide rows already lead with the status word; when state duration is the fallback time fact,
    // keep it on the status head (folded into `place` on compact, exposed as `headSuffix` on wide) instead of
    // repeating the status word in `times`.
    const inlineStateDur = !inputAlert && !(cacheAlert && cache) && !blockingHint && !active && Boolean(stateDur);
    if (opts.compact) {
      const head = agent.plain ? plainState(agent) : `${statusWord}${inlineStateDur ? ` ${stateDur}` : ""}`;
      place = [head, background, extraContext, opts.grouped ? null : workspaceText(item.workspace), tab].filter(Boolean).join(" · ");
    } else {
      place = [background, extraContext, grouped(item, opts.grouped, tab)].filter(Boolean).join(" · ");
      headSuffix = inlineStateDur ? stateDur : null;
    }
    const one = inlineStateDur
      ? ""
      : inputAlert || (cacheAlert && cache)
        ? compactTimeFact(agent, state, active, started, cache, opts.compact)
        : (blockingHint ?? compactTimeFact(agent, state, active, started, cache, opts.compact));
    times = one ? [one] : [];
  } else if (opts.compact) {
    const head = agent.plain ? plainState(agent) : `${statusWord}${stateDur ? ` ${stateDur}` : ""}`;
    place = [head, background, extraContext, opts.grouped ? null : workspaceText(item.workspace), tab].filter(Boolean).join(" · ");
    times = [blockingHint, active ? `active ${stripAgo(active)}` : null, cache].filter((part): part is string => Boolean(part));
  } else {
    // The pane number is returned apart from the place, so a narrow row can shorten the place and still show it.
    place = [background, extraContext, grouped(item, opts.grouped, tab), showCwd ? shortPath(agent.cwd as string) : null].filter(Boolean).join(" · ");
    times = [
      blockingHint,
      active ? `active ${active}` : null,
      stateDur ? `${agent.status} ${stateDur}` : null,
      cache,
      started ? `started ${started}` : null,
      agent.model,
    ].filter((part): part is string => Boolean(part));
  }
  return {
    place,
    pin: pane,
    times: times.join(" · "),
    headSuffix,
    cache,
    alert: cacheAlert || (!expanded && inputAlert),
    // Every time fact inside `agentSpeech` is already bucketed to whole minutes (or "less than a minute"), so passing
    // real `state` and `nowMs` keeps spoken durations aligned with the visible text while changing at most once a minute.
    speech: agentSpeech(item, label, state, nowMs),
  };
}

export interface DetailLine { label: string; value: string }

const ACTIVITY_SOURCE = { transcript: "last message in the transcript", "session-file": "session file modified", chat: "Paseo chat updated" } as const;

/** The row's Details block: each fact with its absolute local time and where it came from. Facts we don't have are left out. */
export function detailLines(item: FlatAgent, nowMs: number): DetailLine[] {
  const { agent } = item;
  const lines: DetailLine[] = [];
  const last = clockText(agent.lastActivityAt, nowMs);
  if (last) lines.push({ label: "Last activity", value: `${last} (${agent.lastActivitySource ? ACTIVITY_SOURCE[agent.lastActivitySource] : "unknown source"})` });
  const changed = clockText(agent.stateChangedAt, nowMs);
  if (changed) lines.push({ label: "State changed", value: agent.stateChangedExact ? `${changed} (seen by the plugin; good to about the poll interval)` : `≥ ${changed} (watching since)` });
  const started = clockText(agent.sessionStartedAt, nowMs);
  if (started) lines.push({ label: "Session started", value: `${started} (session file header)` });
  const coldAt = cacheColdAtMs(agent.cache);
  const cold = coldAt === null ? null : clockTextMs(coldAt, nowMs);
  if (agent.cache && cold) {
    const lifetime = agent.cache.ttlSec >= 3600 ? "1-hour" : "5-min";
    lines.push({ label: "Cache cold", value: `≈ ${cold} (estimate: Anthropic ${lifetime} cache from the last request${agent.cache.ttlKnown ? "" : "; lifetime assumed"})` });
  }
  if (agent.model) lines.push({ label: "Model", value: agent.model });
  if (agent.inputMode === "companion") {
    lines.push({ label: "Input", value: "Companion connected (draft & dialog protection active)" });
  } else if (agent.inputMode === "degraded") {
    lines.push({ label: "Input", value: "Degraded (backend fallback — best-effort screen draft check only; no dialog protection, native abort, or live model switching)" });
  } else if (agent.inputMode === "readonly" || agent.inputReady === false) {
    lines.push({ label: "Input", value: "Read-only (no input companion)" });
  }
  if (agent.plain) lines.push({ label: "Running", value: agent.program ? `${agent.program}${agent.isShell ? " (shell)" : ""}` : "unknown program (no agent detected)" });
  else if (agent.status === "working" && agent.blockingSubprocess) {
    const formatted = formatBlockingSubprocess(agent.blockingSubprocess);
    if (formatted) lines.push({ label: "Running", value: formatted });
  }
  const shells = backgroundDetailLine(agent);
  if (shells) lines.push(shells);
  const pidTty = [agent.pid ? `PID ${agent.pid}` : null, agent.tty ?? null].filter(Boolean);
  if (pidTty.length > 0) lines.push({ label: "Process", value: pidTty.join(" · ") });
  if (agent.cwd) lines.push({ label: "Folder", value: agent.cwd });
  if (agent.paneId === agent.terminalId) {
    lines.push({ label: "Pane ID", value: agent.paneId });
  } else {
    lines.push({ label: "Pane ID", value: agent.paneId }, { label: "Terminal", value: agent.terminalId });
  }
  return lines;
}
