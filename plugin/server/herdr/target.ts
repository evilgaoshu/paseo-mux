import type { HerdrTarget, TargetSource } from "../../shared/rpc.js";
import { herdrSessionName, resolveSocketPath } from "./socket-path.js";

/**
 * One place that turns host settings + environment into the effective target scope shared by the
 * provider and the management RPCs (pane claims and diagnostics are keyed by it).
 *
 * Priority: `herdrSocketPath` setting > `HERDR_SOCKET_PATH` > `herdrSession` setting > `HERDR_SESSION`
 * > default session. Only an explicitly configured, non-default `herdrSession` setting (with no socket
 * setting and no `HERDR_SOCKET_PATH`) may auto-start Herdr; every other target is connect-only.
 */

export interface TargetSettings {
  herdrSocketPath: string;
  herdrSession: string;
}

/** Pure: resolve the effective target. `env` defaults to `process.env` at the call site, never here. */
export function resolveTarget(settings: TargetSettings, env: Readonly<Record<string, string | undefined>>): HerdrTarget {
  const path = settings.herdrSocketPath.trim();
  const session = settings.herdrSession.trim();
  const source: TargetSource = path ? "settingPath" : env.HERDR_SOCKET_PATH ? "envPath" : session ? "settingSession"
    : env.HERDR_SESSION ? "envSession" : "default";
  const socketPath = resolveSocketPath({ path: path || undefined, session: session || undefined, env });
  const herdrSession = source === "settingPath" || source === "envPath" ? herdrSessionName({ socketPath })
    : source === "settingSession" ? herdrSessionName({ setting: session }) : source === "envSession" ? herdrSessionName({ env }) : null;
  const autoStart = source === "settingSession" && herdrSession !== null;
  const reasons: Record<TargetSource, string> = {
    settingPath: "A socket path is set in settings; Paseo only connects to it",
    envPath: "HERDR_SOCKET_PATH is set in the daemon environment; Paseo only connects to it",
    settingSession: "The default Herdr session is never started automatically",
    envSession: "HERDR_SESSION comes from the environment; only a session named in these settings is started automatically",
    default: "The default Herdr session is never started automatically",
  };
  return { socketPath, herdrSession, source, autoStart, autoStartDisabledReason: autoStart ? null : reasons[source] };
}

export interface ReadyTarget {
  target: HerdrTarget;
  version: string;
  /** True when this process started the Herdr server for this socket path. */
  autoStarted: boolean;
}
