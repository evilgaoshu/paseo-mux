import type { BlockingSubprocess } from "../../shared/rpc.js";
import type { PaneProcessInfo } from "./protocol.js";
import type { PsProcessNode } from "./ps-table-cache.js";
import { stripAnsi } from "./shell-quote.js";

// ---------------------------------------------------------------------------
// Blocking-subprocess diagnostics (display-only; never used for control flow)
// ---------------------------------------------------------------------------

const MAX_SUBPROCESS_LABEL_LEN = 60;
const MAX_SUBCOMMAND_TOKEN_LEN = 24;
const MAX_MODULE_TOKEN_LEN = 32;
export const MAX_DESCENDANT_NODES = 512;

/** Interactive/wrapper shells skipped when they have at least one live non-zombie child. */
const SHELL_WRAPPER_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "ash",
  "csh",
  "tcsh",
]);

/** Extended command shell set used when distinguishing shell leaders from agent processes. */
const FOREGROUND_SHELL_NAMES = new Set([
  ...SHELL_WRAPPER_NAMES,
  "nu",
  "pwsh",
  "xonsh",
  "elvish",
]);

/** First-position subcommands that take a second safe sub-action/script token (e.g. `npm run build`, `docker compose up`). */
const TWO_TOKEN_SUBCOMMANDS = new Set([
  "run",
  "exec",
  "compose",
  "script",
  "task",
  "dlx",
]);

/** Executables whose first two non-flag tokens are safe command+subcommand pairs (e.g. `npx vitest run`). */
const TWO_TOKEN_RUNNERS = new Set([
  "npx",
  "pnpx",
  "bunx",
  "uvx",
]);

const MODULE_FLAG_EXECUTABLES_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*|uv|node|deno|bun)$/i;
const SAFE_SUBCOMMAND_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]*(?::[A-Za-z][A-Za-z0-9._-]*)?$/;
const SAFE_MODULE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;

function sanitizeDisplayToken(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return stripAnsi(raw).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
}

function executableBasename(raw: string): string {
  const cleaned = sanitizeDisplayToken(raw);
  if (!cleaned) return "";
  const segments = cleaned.split(/[/\\]/).filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  return last.replace(/^-+/, "").trim();
}

function isShellWrapperName(comm: string): boolean {
  return SHELL_WRAPPER_NAMES.has(executableBasename(comm).toLowerCase());
}

function isForegroundShellName(comm: string): boolean {
  return FOREGROUND_SHELL_NAMES.has(executableBasename(comm).toLowerCase());
}

export function isZombieStat(stat: string): boolean {
  return stat.trimStart().startsWith("Z");
}

function isUnsafeArgToken(token: string): boolean {
  if (!token || token.startsWith("-")) return true;
  if (
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("~") ||
    token.includes("=") ||
    token.includes("://")
  ) {
    return true;
  }
  return false;
}

function isSafeSubcommandToken(token: string): boolean {
  if (isUnsafeArgToken(token)) return false;
  if (token.length > MAX_SUBCOMMAND_TOKEN_LEN) return false;
  return SAFE_SUBCOMMAND_TOKEN_RE.test(token);
}

function isSafeModuleToken(token: string): boolean {
  if (isUnsafeArgToken(token)) return false;
  if (token.length > MAX_MODULE_TOKEN_LEN) return false;
  return SAFE_MODULE_TOKEN_RE.test(token);
}

/**
 * Format a privacy-safe, display-only short label (at most 60 chars, ANSI/control chars stripped) for a
 * blocking subprocess: executable basename plus at most 1-2 safe subcommand tokens (or `-m <module>` for
 * python/node-like module invocations). Never includes flags, paths, `KEY=VAL`, URLs, or arbitrary args.
 */
export function formatSubprocessCommand(comm: string, argv?: readonly string[] | null): string {
  const execName = executableBasename(comm) || executableBasename(argv?.[0] ?? "");
  if (!execName) return "subprocess";

  const parts: string[] = [execName];
  const lowerExec = execName.toLowerCase();
  const rawArgs = argv && argv.length > 1 ? argv.slice(1) : [];

  if (rawArgs.length > 0 && !SHELL_WRAPPER_NAMES.has(lowerExec)) {
    const first = sanitizeDisplayToken(rawArgs[0] ?? "");
    if (first === "-m" && MODULE_FLAG_EXECUTABLES_RE.test(execName)) {
      const mod = sanitizeDisplayToken(rawArgs[1] ?? "");
      if (isSafeModuleToken(mod)) {
        parts.push("-m", mod);
      }
    } else if (isSafeSubcommandToken(first)) {
      parts.push(first);
      const allowSecond = TWO_TOKEN_SUBCOMMANDS.has(first.toLowerCase()) || TWO_TOKEN_RUNNERS.has(lowerExec);
      if (allowSecond && rawArgs.length > 1) {
        const second = sanitizeDisplayToken(rawArgs[1] ?? "");
        if (isSafeSubcommandToken(second)) {
          parts.push(second);
        }
      }
    }
  }

  const label = parts.join(" ").trim();
  if (label.length <= MAX_SUBPROCESS_LABEL_LEN) return label;
  return label.slice(0, MAX_SUBPROCESS_LABEL_LEN).trimEnd();
}

/**
 * Find the longest-running live descendant subprocess under `rootPid` via bounded BFS (max 512 nodes,
 * cycle-safe, never returning `rootPid` itself).
 *
 * - Skips zombie processes (`stat` starting with `"Z"`).
 * - Skips intermediate shell wrappers (`sh`/`bash`/`zsh`/etc.) when they have at least one live non-zombie child;
 *   a leaf shell with no live children remains a candidate.
 * - Selects the candidate with the largest `elapsedSec` (`null` treated as `-1`), tie-breaking by smaller depth
 *   (preferring e.g. `npm test` over its internal child `esbuild`), then smaller `pid`.
 */
export function findLongestRunningDescendant(
  childrenByPpid: ReadonlyMap<number, readonly PsProcessNode[]>,
  rootPid: number,
): BlockingSubprocess | null {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;

  const visited = new Set<number>([rootPid]);
  const queue: Array<{ node: PsProcessNode; depth: number }> = [];
  const enqueue = (node: PsProcessNode, depth: number) => {
    if (!Number.isSafeInteger(node.pid) || node.pid <= 0) return;
    if (visited.has(node.pid) || visited.size > MAX_DESCENDANT_NODES) return;
    visited.add(node.pid);
    queue.push({ node, depth });
  };

  for (const child of childrenByPpid.get(rootPid) ?? []) {
    enqueue(child, 1);
  }

  let best: { node: PsProcessNode; depth: number } | null = null;
  let cursor = 0;
  while (cursor < queue.length) {
    const { node, depth } = queue[cursor++]!;
    if (isZombieStat(node.stat)) continue;

    const children = childrenByPpid.get(node.pid) ?? [];
    let hasLiveChild = false;
    for (const child of children) {
      if (!Number.isSafeInteger(child.pid) || child.pid <= 0) continue;
      if (child.pid !== node.pid && child.pid !== rootPid && !isZombieStat(child.stat)) {
        hasLiveChild = true;
      }
      enqueue(child, depth + 1);
    }

    if (isShellWrapperName(node.comm) && hasLiveChild) {
      continue;
    }

    if (!best) {
      best = { node, depth };
      continue;
    }
    const score = node.elapsedSec ?? -1;
    const bestScore = best.node.elapsedSec ?? -1;
    if (
      score > bestScore ||
      (score === bestScore && (depth < best.depth || (depth === best.depth && node.pid < best.node.pid)))
    ) {
      best = { node, depth };
    }
  }

  if (!best) return null;
  return {
    command: formatSubprocessCommand(best.node.comm, best.node.argv),
    elapsedSec: best.node.elapsedSec,
  };
}

/**
 * Pick the agent process PID from a pane's foreground process snapshot.
 * If the foreground process group leader is a shell and a non-shell process exists in `foreground_processes`,
 * prefer the first non-shell process; otherwise use `foreground_process_group_id` (if > 0) or the first process PID.
 */
export function extractAgentRootPid(
  info: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes"> | null | undefined,
): number | null {
  if (!info) return null;
  const fgPgid =
    typeof info.foreground_process_group_id === "number" &&
    Number.isSafeInteger(info.foreground_process_group_id) &&
    info.foreground_process_group_id > 0
      ? info.foreground_process_group_id
      : null;
  const procs = info.foreground_processes ?? [];

  if (fgPgid !== null) {
    const leader = procs.find((p) => p.pid === fgPgid);
    if (leader && isForegroundShellName(leader.name)) {
      const nonShell = procs.find((p) => Number.isSafeInteger(p.pid) && p.pid > 0 && !isForegroundShellName(p.name));
      if (nonShell) return nonShell.pid;
    }
    return fgPgid;
  }

  const first = procs.find((p) => Number.isSafeInteger(p.pid) && p.pid > 0);
  return first ? first.pid : null;
}
