/**
 * One way to name an agent everywhere it appears (the backend overview, Paseo's Import session sheet), so a
 * row in one can be matched to the other.
 */

/** Terminal titles carry harness prompt or status glyphs ("π > Fix tests", "π - task", "✳ Fix bug", Braille spinners); drop them. */
export function cleanTitle(title: string | null | undefined): string | undefined {
  const cleaned = title
    ?.replace(/^(?:\S{1,2}\s*>\s*|[\u2800-\u28FF◐◓◑◒✢✳✶✻✽]\s*(?:[-–—>]\s*)?|[π◎∞λ]\s*[-–—>]\s*)/, "")
    .trim();
  return cleaned || undefined;
}

/**
 * The name of one agent's chat: its terminal title, else its transcript title, else its backend name, else where it is.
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
  return oneLine(source.terminalTitle) ?? oneLine(source.transcriptTitle) ?? oneLine(source.agentName)
    ?? (source.paneId ? agentPlace(source.harnessLabel, source.paneId) : `${source.harnessLabel} agent`);
}

/** "Pi · pane w2:p1": the harness and the backend pane, which identify an agent unambiguously. */
export function agentPlace(harnessLabel: string | null | undefined, paneId: string): string {
  return `${harnessLabel ? `${harnessLabel} · ` : ""}pane ${paneId}`;
}
