import { hcAttachCommand, parseHcPaneId } from "../herdr-core/ids.js";
import { parseRexPaneTarget, rexFocusCommand } from "../rex/ids.js";
import { parseTmuxPaneId, tmuxAttachCommand } from "../tmux/ids.js";
import { posixSingleQuote } from "./shell-quote.js";

/**
 * Copy-paste commands for notices and error messages, built from the backends' validated argv builders so a pasted
 * hint is always one shell-safe command. Null when no current backend owns the id (or it is malformed).
 */

/** Reach a pane from the user's own terminal (Rex has no TTY attach: this focuses the block in the Rex GUI). */
export function attachHint(terminalId: string): string | null {
  try {
    if (terminalId.startsWith("hc:")) return hcAttachCommand(terminalId);
    if (terminalId.startsWith("tmux:")) return tmuxAttachCommand(terminalId);
    if (terminalId.startsWith("rex:")) return rexFocusCommand(terminalId);
  } catch {
    // Malformed id: no command is better than a wrong one.
  }
  return null;
}

/** Print a pane's current screen, for a pane whose agent has exited. */
export function readHint(paneId: string): string | null {
  const hc = paneId.startsWith("hc:") ? parseHcPaneId(paneId) : null;
  if (hc) return `herdr-core read ${posixSingleQuote(hc)}`;
  const tmux = paneId.startsWith("tmux:") ? parseTmuxPaneId(paneId) : null;
  if (tmux) return `tmux capture-pane -p -t ${posixSingleQuote(tmux)}`;
  const rex = paneId.startsWith("rex:") ? parseRexPaneTarget(paneId) : null;
  if (rex) {
    const serverFlag = rex.host ? ` -S ${posixSingleQuote(rex.host)}` : "";
    return `rex --autostart=false${serverFlag} capture -b ${posixSingleQuote(rex.id)}`;
  }
  return null;
}

/** Placeholder in an adapter's `blockedHint` (`… — run: <attach command>`), replaced with the pane's `attachHint`, or dropped with its lead-in. */
export const ATTACH_PLACEHOLDER = "<attach command>";

export function fillAttachPlaceholder(hint: string, terminalId: string): string {
  if (!hint.includes(ATTACH_PLACEHOLDER)) return hint;
  const command = attachHint(terminalId);
  return command ? hint.replace(ATTACH_PLACEHOLDER, command) : hint.replace(` — run: ${ATTACH_PLACEHOLDER}`, "");
}

/** Which backend (and remote host, when the pane lives on one) a connectivity notice is about. */
export function connectivityTargetLabel(terminalId: string): string {
  if (terminalId.startsWith("hc:")) {
    const raw = parseHcPaneId(terminalId);
    const slash = raw?.indexOf("/") ?? -1;
    return raw && slash > 0 ? `herdr-core (${raw.slice(0, slash)})` : "herdr-core";
  }
  if (terminalId.startsWith("rex:")) {
    const host = parseRexPaneTarget(terminalId)?.host;
    return host ? `Rex (${host})` : "Rex";
  }
  if (terminalId.startsWith("tmux:")) return "tmux";
  return "terminal backend";
}
