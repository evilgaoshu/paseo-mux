/**
 * The machine a remote `herdr-core` pane runs on (`hc:<machine>/<addr>` -> `<machine>`), or null for a local pane or another
 * backend. herdr-core addresses its own terminals bare (`t6`) and only a peer's with a machine prefix (`box/t7`); see
 * `server/herdr-core/ids.ts`. Shared so the screen and the daemon agree on which panes are remote.
 */
export function herdrCoreMachine(terminalId: string): string | null {
  if (!terminalId.startsWith("hc:")) return null;
  const raw = terminalId.slice(3);
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
  return raw.slice(0, slash);
}
