import type { PaneProcessInfo } from "../../backend/protocol.js";
import { extractProgramName, findForegroundLeader } from "../kit/process-match.js";
import { HORIZONTAL_RULE_RE } from "../prompt-guard-box.js";
import type { ScreenMode } from "../config-types.js";
import { createTuiModeCycleSupport } from "../tui-mode-cycle.js";
import type { HarnessAdapter } from "../types.js";
import { CLAUDE_PERMISSION_MODES } from "./modes.js";

/** Mode line under the input box (verified on 2.1.332–2.1.353): `⏸ manual mode on`, `⏵⏵ accept edits on (shift+tab to cycle)`. */
const MODE_LINE_RE = /^\s*(?:⏸|⏵⏵)\s+(manual mode|accept edits|plan mode|auto mode|bypass permissions|don't ask) on(?=\s|$)(.*)$/;
const SCREEN_MODES: Readonly<Record<string, string>> = {
  "manual mode": "default",
  "accept edits": "acceptEdits",
  "plan mode": "plan",
  "auto mode": "auto",
  "bypass permissions": "bypassPermissions",
};
/** The mode line follows the input box; a custom status line may add a few rows. */
const MAX_FOOTER_LINES = 8;

/** Permission mode shown under the input box. Two mode lines, or one Mux has no name for, are `unknown`. */
export function parseClaudeScreenMode(plainScreen: string): ScreenMode {
  const lines = plainScreen.replace(/\r\n?/g, "\n").split("\n");
  const footer = lines.slice(lines.findLastIndex((line) => HORIZONTAL_RULE_RE.test(line)) + 1).filter((line) => line.trim() !== "");
  if (footer.length === lines.length || footer.length > MAX_FOOTER_LINES) return { kind: "unknown" };
  if (footer.some((line) => /\besc to interrupt\b/i.test(line))) return { kind: "working" };
  const matches = footer.flatMap((line) => MODE_LINE_RE.exec(line) ?? []);
  const mode = SCREEN_MODES[matches[1] ?? ""];
  return mode !== undefined && matches.length === 3 ? { kind: "mode", mode } : { kind: "unknown" };
}

const SAFE_LAUNCH_MODES: ReadonlySet<string> = new Set(["default", "manual", "acceptEdits", "plan", "auto", "dontAsk"]);
const SHELL_NAMES = new Set(["sh", "bash", "dash", "zsh", "fish", "ksh", "ash", "busybox"]);
/** `--dangerously-skip-permissions`, `--allow-dangerously-skip-permissions`, and `bypassPermissions` in any argument. */
const BYPASS_ARG_RE = /dangerously|bypass-?permissions/i;

export const CLAUDE_CYCLE_UNPROVEN_MESSAGE =
  "This session's Shift+Tab cycle may include Bypass, which skips approvals, so Mux does not switch its mode. Switch it in the terminal, or start Claude Code with an explicit --permission-mode (as + New does)";

/**
 * Claude Code puts Bypass into the Shift+Tab cycle when the session started in it, or was started with
 * `--allow-dangerously-skip-permissions`. Settings files can also set the start mode and may have changed since the
 * launch, but an explicit `--permission-mode` outranks all of them, managed settings included, and neither a later
 * settings edit, `--resume` nor `/resume` adds Bypass (checked on 2.1.353). So that flag is the only proof accepted.
 */
export function refuseClaudeModeCycle(info: PaneProcessInfo, isOccupant: (info: PaneProcessInfo) => boolean): string | null {
  if (!findForegroundLeader(info)) return CLAUDE_CYCLE_UNPROVEN_MESSAGE;
  if (info.foreground_processes.some((proc) => proc.argv?.some((arg) => BYPASS_ARG_RE.test(arg)))) return CLAUDE_CYCLE_UNPROVEN_MESSAGE;
  // A wrapper script may start Claude Code with other flags than its own, so only the agent's own process counts.
  const agents = info.foreground_processes.filter(
    (proc) =>
      isOccupant({ ...info, foreground_process_group_id: proc.pid }) &&
      !SHELL_NAMES.has(extractProgramName(proc.argv?.[0], "dash-then-slash-or-backslash")),
  );
  const proven = agents.length > 0 && agents.every((proc) => hasSafeLaunchMode(proc.argv ?? []));
  return proven ? null : CLAUDE_CYCLE_UNPROVEN_MESSAGE;
}

function hasSafeLaunchMode(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  const args = end < 0 ? argv : argv.slice(0, end);
  const modes = args.flatMap((arg, index) =>
    arg === "--permission-mode" ? [args[index + 1] ?? ""] : arg.startsWith("--permission-mode=") ? [arg.slice("--permission-mode=".length)] : [],
  );
  return modes.length > 0 && modes.every((mode) => SAFE_LAUNCH_MODES.has(mode));
}

export function createClaudeModeSwitchSupport(deps: {
  readonly isOccupant: (info: PaneProcessInfo) => boolean;
  readonly detectPanelMarker: (screenText: string) => boolean;
}): Required<Pick<HarnessAdapter, "switchMode" | "parseScreenMode">> {
  const cycle = createTuiModeCycleSupport({
    harness: "claude",
    label: "Claude Code",
    modes: CLAUDE_PERMISSION_MODES,
    cycleKey: "shift+tab",
    readScreenMode: parseClaudeScreenMode,
    detectPanelMarker: deps.detectPanelMarker,
    drawnCursor: true,
    refuseCycle: (info) => refuseClaudeModeCycle(info, deps.isOccupant),
  });
  return { ...cycle, parseScreenMode: parseClaudeScreenMode };
}
