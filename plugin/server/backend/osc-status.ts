/**
 * OSC 7501 `working` whose whole message is `1 shell still running` / `2 shells still running`: the agent has ended its
 * turn and sits at its prompt while background commands run. During a turn the message names the current work instead.
 */
const SHELLS_ONLY_MSG_RE = /^(?:1 shell|(?:[2-9]|[1-9]\d+) shells) still running$/;

/** Whether a `working` report only means "background shells are running", so the agent itself is idle. */
export function isShellsOnlyWorkingMsg(msg: string | null | undefined): boolean {
  return SHELLS_ONLY_MSG_RE.test(msg?.trim() ?? "");
}
