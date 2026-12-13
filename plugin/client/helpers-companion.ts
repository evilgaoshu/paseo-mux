import { remoteHostOf } from "../shared/remote.js";
import type { CompanionStatus, InputMode } from "../shared/rpc.js";

/** Pure helpers for the Pi input companion notice and row/banner visibility rules. */

export type CompanionAction = "install" | "replace";
export interface CompanionNotice {
  state?: CompanionStatus["state"];
  path?: string;
  title: string;
  text: string;
  action: CompanionAction | null;
  actionLabel: string | null;
}

/**
 * What the screen says about the Pi input companion, and the one button that fixes it. Nothing installs the companion
 * by itself, so a missing one is reported, but only while Pi agents are on screen (they run in degraded backend fallback
 * without it), so someone who doesn't use Pi is never nagged. The text names the file written, so pressing the button is informed consent.
 */
export function companionNotice(companion: CompanionStatus | undefined, piEnabled: boolean, hasPiAgents: boolean): CompanionNotice | null {
  if (!companion || !piEnabled || companion.state === "current") return null;
  const where = companion.path ? ` at ${companion.path}` : "";
  const after = "Afterwards, run /reload in Pi agents (or restart them from ⋯).";
  const meta = { state: companion.state, ...(companion.path ? { path: companion.path } : {}) };
  switch (companion.state) {
    case "missing":
      return hasPiAgents
        ? { ...meta, title: "Pi input companion not installed", text: `Without the Pi input companion, Pi panes fall back to degraded backend input (best-effort screen draft check only; no dialog protection, native abort, or live model switching). Install copies it from this plugin to Pi's extensions folder${where}. ${after}`, action: "install", actionLabel: "Install companion" }
        : null;
    case "outdated":
      return { ...meta, title: "The Pi input companion is outdated", text: `Update replaces the file${where} with this plugin's version. ${after}`, action: "install", actionLabel: "Update companion" };
    case "foreign":
      return { ...meta, title: "Another file is in the companion's place", text: `A file that isn't this plugin's companion is${where}. Inspect it first: Replace overwrites it. ${after}`, action: "replace", actionLabel: "Replace file" };
    case "unknown":
      return { ...meta, title: "Couldn't check the Pi input companion", text: "See Troubleshooting for help.", action: null, actionLabel: null };
  }
}

/** A Pi agent on this machine: the only kind the local Pi input companion can serve. */
export function isLocalPiAgent(agent: { terminalId: string; provider?: string | null; kind?: string | null }): boolean {
  return !remoteHostOf(agent.terminalId) && (agent.provider === "mux-pi" || agent.kind === "pi");
}

/** Whether a row offers "Enable input", which opens the pane's sheet where the companion notice and its action live. */
export function offersPiInputEnable(agent: { terminalId: string; provider?: string | null; kind?: string | null; inputReady?: boolean | null; inputMode?: InputMode | null }, notice: CompanionNotice | null): boolean {
  return Boolean(notice?.action) && (agent.inputMode === "degraded" || agent.inputReady === false) && isLocalPiAgent(agent);
}

/**
 * Whether the overview shows the companion notice as a banner. The "missing" notice is left to rows and pane sheets
 * (Pi panes without the companion still take prompts through the backend). Any other notice (outdated, foreign file,
 * or a failed check) stays on the overview unless a row offers "Enable input", or nothing would show it.
 */
export function showCompanionBanner(companion: CompanionStatus | undefined, notice: CompanionNotice | null, rowOffersEnable: boolean): boolean {
  return notice !== null && companion?.state !== "missing" && !rowOffersEnable;
}
