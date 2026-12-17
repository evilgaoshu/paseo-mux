/**
 * One way to name an agent everywhere it appears (the backend overview, Paseo's Import session sheet), so a
 * row in one can be matched to the other.
 */

/**
 * Typical shell PS1 terminal titles written via OSC 0/2 (e.g. `user@host: ~/project`, `root@box:/var/log`),
 * which remain stale when an agent does not overwrite the terminal title.
 */
export const SHELL_PS1_TITLE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\s*(?:~|\/)/;

/** True when `value` looks like a shell PS1 `user@host: path` title rather than an agent/session title. */
export function isShellPs1Title(value: string | null | undefined): boolean {
  return typeof value === "string" && SHELL_PS1_TITLE_RE.test(value.trim());
}

/** Terminal titles carry harness prompt or status glyphs ("π > Fix tests", "π - task", "✳ Fix bug", Braille spinners); drop them. */
export function cleanTitle(title: string | null | undefined): string | undefined {
  const cleaned = title
    ?.replace(/^(?:\S{1,2}\s*>\s*|[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s*(?:[-–—>]\s*)?|[π◎∞λ]\s*[-–—>]\s*)/, "")
    .trim();
  return cleaned || undefined;
}

/** Minimal title and name fields read from backend agent/pane snapshots. */
export interface DisplayTitleAgent {
  terminal_title_stripped?: string | null;
  title?: string | null;
  terminal_title?: string | null;
  name?: string | null;
}

function usableTerminalTitle(value: string | null | undefined, normalizedName: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const cleaned = cleanTitle(trimmed);
  if (!cleaned) return null;
  if (isShellPs1Title(trimmed) || isShellPs1Title(cleaned)) return null;
  if (normalizedName !== null && (trimmed === normalizedName || cleaned === normalizedName)) return null;
  return trimmed;
}

/**
 * Live terminal title after filtering out blank/glyph-only titles, shell PS1 `user@host: path` leftovers,
 * and copies of `agent.name` written by launch/rename helpers.
 */
export function terminalTitleOf(agent: DisplayTitleAgent | null | undefined): string | null {
  if (!agent) return null;
  const normalizedName = agent.name?.trim() || null;
  return (
    usableTerminalTitle(agent.terminal_title_stripped, normalizedName) ??
    usableTerminalTitle(agent.title, normalizedName) ??
    usableTerminalTitle(agent.terminal_title, normalizedName) ??
    null
  );
}

/**
 * Unified display title for overview rows, notifications, and state-poll signatures:
 * 1. Live terminal title after PS1 filtering (dynamic agent titles and backend OSC status titles win)
 * 2. Bound Paseo chat title (reflects chat title and renames when the agent does not set OSC 0/2)
 * 3. Backend `agent.name`
 * 4. `null` (callers fall back to harness/kind/program/terminalId)
 */
export function displayTitle(
  agent: DisplayTitleAgent | null | undefined,
  boundChatTitle?: string | null,
): string | null {
  const term = terminalTitleOf(agent);
  if (term) return term;
  const bound = boundChatTitle?.trim();
  if (bound && cleanTitle(bound)) return bound;
  const name = agent?.name?.trim();
  if (name) return name;
  return null;
}

/**
 * The name of one agent's chat: its terminal title (ignoring shell PS1), else its transcript title, else its backend name, else where it is.
 * Never blank, and always one line.
 */
export function chatTitle(source: {
  terminalTitle?: string | null;
  transcriptTitle?: string | null;
  agentName?: string | null;
  harnessLabel: string;
  paneId?: string | null;
}): string {
  const oneLine = (text: string | null | undefined) =>
    // eslint-disable-next-line no-control-regex
    cleanTitle(
      text
        ?.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, "")
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, " ")
        .trim(),
    );
  const terminal = oneLine(source.terminalTitle);
  const filteredTerminal = terminal && !isShellPs1Title(terminal) ? terminal : undefined;
  return filteredTerminal ?? oneLine(source.transcriptTitle) ?? oneLine(source.agentName)
    ?? (source.paneId ? agentPlace(source.harnessLabel, source.paneId) : `${source.harnessLabel} agent`);
}

/** "Pi · pane w2:p1": the harness and the backend pane, which identify an agent unambiguously. */
export function agentPlace(harnessLabel: string | null | undefined, paneId: string): string {
  return `${harnessLabel ? `${harnessLabel} · ` : ""}pane ${paneId}`;
}
