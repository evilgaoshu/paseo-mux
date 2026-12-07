/**
 * The remote host/machine a pane or workspace runs on, or null for a local pane or another backend:
 * - `herdr-core`: `hc:<machine>/<addr>` -> `<machine>` (local terminals are bare `hc:<addr>`).
 * - `rex`: `rex:<host>/<typed-id>` (e.g. `rex:yue@100.112.26.64/block:<uuid>`) -> `<host>` (local blocks are `rex:block:<uuid>`).
 *
 * Shared so the screen and the daemon agree on which panes are remote.
 */
export function herdrCoreMachine(terminalId: string): string | null {
  let raw: string;
  if (terminalId.startsWith("hc:")) {
    raw = terminalId.slice(3);
  } else if (terminalId.startsWith("rex:")) {
    raw = terminalId.slice(4);
  } else {
    return null;
  }
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1 || raw.indexOf("/", slash + 1) !== -1) return null;
  return raw.slice(0, slash);
}
