import type { PaneProcessInfo } from "../../backend/protocol.js";
import { looksLikeShell } from "../../shell.js";
import type { ProcessMode, ScreenMode } from "../config-types.js";
import { HORIZONTAL_RULE_RE } from "../prompt-guard-box.js";
import type { HarnessAdapter } from "../types.js";

/**
 * What `mux-agy` shows as the permission mode of a running session (verified on agy 1.5.28–1.6.7). agy's transcript
 * records none, so it comes from the live arguments and the footer. Read-only: nothing here switches a mode.
 */

/** Go flag forms: `-flag`, `--flag`, `--flag=value`. */
const SKIP_PERMISSIONS_RE = /^--?dangerously-skip-permissions(?:=(.*))?$/;
const GO_TRUE: ReadonlySet<string> = new Set(["1", "t", "T", "true", "TRUE", "True"]);

function skipsPermissions(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  let skips = false;
  for (const arg of end < 0 ? argv : argv.slice(0, end)) {
    const match = SKIP_PERMISSIONS_RE.exec(arg);
    if (match) skips = match[1] === undefined || GO_TRUE.has(match[1]); // the last one wins
  }
  return skips;
}

/** The footer a composer has when nothing else is on screen: a hint, or nothing next to a draft, then the right part. */
const FOOTER_RE = /^(?:\? for shortcuts)?\s{2,}(\S.*?)\s*$/;
const NEEDS_YOU_RE = /\s*·\s*⚑\s*\d+\s.*$/;
const PROMPT_ROW_RE = /^\s*[>!](?:\s|$)/;
const LABELLED_MODES: ReadonlySet<string> = new Set(["plan", "accept-edits", "auto"]);
const MODEL_RE = /^(?:Gemini|Claude|GPT)\b[-\w .()]*$/;
const EFFORT_RE = /^(?:none|minimal|low|medium|high|xhigh|max)$/;

/**
 * The label before the model in the footer, right under the input box. agy drops the whole right part when it does not
 * fit, and shows no label for a session that skips permissions or asks for review.
 */
export function parseAgyScreenMode(plainScreen: string): ScreenMode {
  const lines = plainScreen.replace(/\r\n?/g, "\n").trimEnd().split("\n");
  const bottom = lines.length - 2;
  const top = lines.slice(0, Math.max(bottom, 0)).findLastIndex((line) => HORIZONTAL_RULE_RE.test(line));
  if (top < 0 || !HORIZONTAL_RULE_RE.test(lines[bottom]!) || !PROMPT_ROW_RE.test(lines[top + 1]!)) return { kind: "unknown" };
  const right = FOOTER_RE.exec(lines.at(-1)!.replace(NEEDS_YOU_RE, ""))?.[1];
  const parts = right?.split(" · ") ?? [];
  const [first = "", second] = parts;
  if (LABELLED_MODES.has(first) && second !== undefined && parts.length <= 3) return { kind: "mode", mode: first };
  const unlabelled = parts.length <= 2 && MODEL_RE.test(first) && (second === undefined || EFFORT_RE.test(second));
  return unlabelled ? { kind: "unknown", unlabelled: true } : { kind: "unknown" };
}

export function createAgyModeDisplaySupport(deps: {
  readonly isOccupant: (info: PaneProcessInfo) => boolean;
}): Required<Pick<HarnessAdapter, "parseScreenMode" | "processPermissionMode" | "transcriptRecordsMode">> {
  return {
    transcriptRecordsMode: false,
    parseScreenMode: parseAgyScreenMode,
    // A session started with the flag skips approvals whatever label Shift+Tab puts in the footer.
    processPermissionMode(info: PaneProcessInfo): ProcessMode {
      // A wrapper script may start agy with other flags than its own, so only agy's own process counts.
      const agents = info.foreground_processes.filter(
        (proc) =>
          deps.isOccupant({ ...info, foreground_process_group_id: proc.pid }) &&
          !looksLikeShell({ name: proc.name, argv0: proc.argv?.[0] ?? proc.argv0 }),
      );
      if (agents.some((proc) => skipsPermissions(proc.argv ?? []))) return { kind: "mode", mode: "full-access" };
      return agents.length > 0 && agents.every((proc) => proc.argv?.length) ? { kind: "none" } : { kind: "unknown" };
    },
  };
}
