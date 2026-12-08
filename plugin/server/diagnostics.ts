import { homedir } from "node:os";
import { diagnosticsSchema, type BackendsHealth, type CompanionStatus, type Diagnostics, type InputMode, type PaseoUsageGuard } from "../shared/rpc.js";

const MAX_ERROR_CHARS = 300;

export interface DiagnosticsInput {
  pluginVersion: string;
  piEnabled: boolean;
  enabledHarnesses?: Readonly<Record<string, boolean>>;
  backend: { connected: boolean; version: string | null; error: string | null };
  companion: CompanionStatus;
  companions?: Readonly<Record<string, CompanionStatus>>;
  paseoUsageGuard?: PaseoUsageGuard;
  backends?: BackendsHealth;
  agents: readonly { paneId: string; inputReady: boolean | null; inputMode?: InputMode | null }[];
  /** The home directory to abbreviate to `~`; defaults to the real one. Injected by tests. */
  home?: string;
}

/**
 * Replace each occurrence of the home directory with `~`, so a pasted report shows the home directory as `~`.
 * Only whole path segments match: `/Users/bobby` is not under `/Users/bob`, and `/mnt/Users/bob` isn't either.
 * A path segment ends at `/`, whitespace, a quote, a closing bracket or one of `:;,|>`; a `.` ends it only at the
 * end of the text or before whitespace (a sentence full stop), so `/Users/bob.old` stays a different directory.
 * The match is case-sensitive (a case-insensitive one would redact a different directory on a case-sensitive
 * volume), and it does not rewrite `file://` URLs or `/System/Volumes/Data/...` firmlink paths.
 */
export function abbreviateHome(text: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  if (root === "") return text;
  const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w.\\-/])${escaped}(?=$|[/\\s'"\`:;,|>)\\]}]|\\.(?:$|\\s))`, "g"), "~");
}

/**
 * The bug-report object. Every field is copied by name, so nothing else on the inputs (prompts, titles,
 * working folders, environment values, file contents) can reach the output, whatever the inputs carry.
 */
export function buildDiagnostics(input: DiagnosticsInput): Diagnostics {
  const home = input.home ?? homedir();
  const short = (text: string) => abbreviateHome(text, home);
  const agents = input.agents.map((agent) => {
    const mode: InputMode | null =
      agent.inputMode !== undefined
        ? agent.inputMode
        : agent.inputReady === true
          ? "companion"
          : agent.inputReady === false
            ? "readonly"
            : null;
    return {
      paneId: agent.paneId,
      inputReady: mode === null ? null : mode === "companion",
      inputMode: mode,
    };
  });
  const shortCompanion = (entry: CompanionStatus): CompanionStatus =>
    entry.path === undefined ? { state: entry.state } : { state: entry.state, path: short(entry.path) };
  const companions = input.companions
    ? Object.fromEntries(Object.entries(input.companions).map(([id, entry]) => [id, shortCompanion(entry)]))
    : undefined;
  const enabledHarnesses = input.enabledHarnesses
    ? Object.fromEntries(Object.entries(input.enabledHarnesses).filter(([, v]) => typeof v === "boolean"))
    : undefined;
  const paseoUsageGuard = input.paseoUsageGuard
    ? {
        configPath: short(input.paseoUsageGuard.configPath),
        usageEnabled: input.paseoUsageGuard.usageEnabled,
        safe: input.paseoUsageGuard.safe,
        warning: input.paseoUsageGuard.warning,
      }
    : undefined;
  const backends = input.backends
    ? {
        mode: input.backends.mode,
        ...(input.backends.herdrCore
          ? {
              herdrCore: {
                enabled: input.backends.herdrCore.enabled,
                available: input.backends.herdrCore.available,
                version: input.backends.herdrCore.version,
                terminals: input.backends.herdrCore.terminals,
                error: input.backends.herdrCore.error === null ? null : short(input.backends.herdrCore.error).slice(0, MAX_ERROR_CHARS),
              },
            }
          : {}),
        tmux: {
          enabled: input.backends.tmux.enabled,
          available: input.backends.tmux.available,
          version: input.backends.tmux.version,
          sessions: input.backends.tmux.sessions,
          error: input.backends.tmux.error === null ? null : short(input.backends.tmux.error).slice(0, MAX_ERROR_CHARS),
        },
        ...(input.backends.rex
          ? {
              rex: {
                enabled: input.backends.rex.enabled,
                available: input.backends.rex.available,
                version: input.backends.rex.version,
                sessions: input.backends.rex.sessions,
                error: input.backends.rex.error === null ? null : short(input.backends.rex.error).slice(0, MAX_ERROR_CHARS),
              },
            }
          : {}),
      }
    : undefined;
  return diagnosticsSchema.parse({
    pluginVersion: input.pluginVersion,
    piEnabled: input.piEnabled,
    ...(enabledHarnesses ? { enabledHarnesses } : {}),
    backend: {
      connected: input.backend.connected,
      version: input.backend.version,
      error: input.backend.error === null ? null : short(input.backend.error).slice(0, MAX_ERROR_CHARS),
    },
    companion: shortCompanion(input.companion),
    ...(companions ? { companions } : {}),
    ...(paseoUsageGuard ? { paseoUsageGuard } : {}),
    ...(backends ? { backends } : {}),
    agents,
    counts: {
      agents: agents.length,
      inputReady: agents.filter((agent) => agent.inputMode === "companion").length,
      degraded: agents.filter((agent) => agent.inputMode === "degraded").length,
      readOnly: agents.filter((agent) => agent.inputMode === "readonly").length,
      unknown: agents.filter((agent) => agent.inputMode === null).length,
    },
  });
}
