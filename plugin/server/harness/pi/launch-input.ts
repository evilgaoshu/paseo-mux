import { piCompanionInstallStatus } from "./companion-install.js";
import { piInputReachable } from "./input.js";

/** Upper bound for waiting on a freshly launched Pi's companion socket before binding falls back to degraded input. */
export const PI_LAUNCH_COMPANION_WAIT_MS = 15_000;
const PI_LAUNCH_COMPANION_POLL_MS = 200;

export interface PiLaunchInputDeps {
  companionState(): Promise<string>;
  reachable(pid: number): Promise<boolean>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  timeoutMs: number;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const defaultDeps = (): PiLaunchInputDeps => ({
  companionState: async () => (await piCompanionInstallStatus()).state,
  reachable: (pid) => piInputReachable(pid),
  now: () => Date.now(),
  sleep: abortableSleep,
  timeoutMs: PI_LAUNCH_COMPANION_WAIT_MS,
});

/**
 * After `+ New` launches Pi, its input companion extension starts listening a moment after the TUI is ready. Binding
 * in that window records a degraded `backend:` identity that the next validation freezes as `input_identity_changed`
 * once the socket appears. When the current companion is installed, wait (bounded) for its socket so the first binding
 * sees the live companion. Never throws and never decides anything: a timeout, abort, or failed probe just returns and
 * the normal validation runs as before.
 */
export async function awaitPiLaunchedInput(
  pid: number,
  signal: AbortSignal,
  deps: PiLaunchInputDeps = defaultDeps(),
): Promise<void> {
  try {
    if ((await deps.companionState()) !== "current") return;
    const deadline = deps.now() + deps.timeoutMs;
    while (!signal.aborted) {
      if (await deps.reachable(pid)) return;
      if (deps.now() >= deadline) return;
      await deps.sleep(PI_LAUNCH_COMPANION_POLL_MS, signal);
    }
  } catch {
    // A failed probe is unknown: validation decides with its own fresh reads.
  }
}
