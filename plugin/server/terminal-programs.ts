import type { PaneProcessInfo, PaneProcessInfoProcess } from "./backend/protocol.js";
import { programName } from "./shell.js";

/**
 * Coding-agent CLIs Mux has no chat adapter for. Their panes are ordinary terminals: this module only names them for
 * display and keeps a stale or misleading OSC `status.app` from turning them into an agent Mux would type into.
 */
const TERMINAL_PROGRAMS = new Set(["omp", "opencode", "gemini", "aider"]);
/** npm / Python package paths whose entry script does not carry the program's name. */
const PACKAGE_PATHS: readonly (readonly [RegExp, string])[] = [
  [/(?:^|\/)@oh-my-pi\/pi-coding-agent\//, "omp"],
  [/(?:^|\/)opencode-ai\//, "opencode"],
  [/(?:^|\/)@google\/gemini-cli\//, "gemini"],
  [/(?:^|\/)aider\/__main__\.py$/, "aider"],
];
const SCRIPT_RUNTIME_RE = /^(?:node|nodejs|bun|python[\d.]*)$/;

function knownProgram(value: string | null | undefined): string | null {
  const path = (value ?? "").replaceAll("\\", "/");
  const base = programName(path).replace(/\.(?:exe|[cm]?js|py)$/, "");
  if (TERMINAL_PROGRAMS.has(base)) return base;
  return PACKAGE_PATHS.find(([pattern]) => pattern.test(path))?.[1] ?? null;
}

/** The chat-less CLI this process runs, seen through `node <script>` / `python -m <module>`, or `null` for anything else. */
export function terminalProgramOf(process: Pick<PaneProcessInfoProcess, "name" | "argv0" | "argv">): string | null {
  const argv0 = process.argv0 || process.argv?.[0] || process.name;
  const direct = knownProgram(argv0) ?? knownProgram(process.name);
  if (direct || !SCRIPT_RUNTIME_RE.test(programName(argv0))) return direct;
  return knownProgram(process.argv?.slice(1).find((arg) => !arg.startsWith("-")));
}

/** True when the pane's foreground leader is one of these CLIs, so no app hint may name another agent for it. */
export function isTerminalProgramForeground(
  proc: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes">,
): boolean {
  const leader =
    proc.foreground_processes.find((candidate) => candidate.pid === proc.foreground_process_group_id) ?? proc.foreground_processes[0];
  return leader !== undefined && terminalProgramOf(leader) !== null;
}
