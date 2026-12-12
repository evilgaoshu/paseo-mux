import type { PaneProcessInfo, PaneProcessInfoProcess } from "../../backend/protocol.js";

/** How to extract a program basename from `name`, `argv0`, or `argv[0]`. */
export type BasenameStyle =
  /** Strip a single leading `-` first, then take text after the last `/` or `\`. */
  | "dash-then-slash-or-backslash"
  /** Take text after the last `/` or `\` (keep any leading `-`). */
  | "slash-or-backslash"
  /** Take text after the last `/` only (keep any leading `-`). */
  | "slash-only"
  /** Take text after the last `/` only, then strip a single leading `-`. */
  | "slash-then-dash";

export type NameMatcher = ReadonlySet<string> | readonly string[] | RegExp;

/** Extract a normalized executable basename according to `style`. */
export function extractProgramName(
  value: string | null | undefined,
  style: BasenameStyle = "slash-or-backslash",
): string {
  if (!value) return "";
  switch (style) {
    case "dash-then-slash-or-backslash": {
      const cleaned = value.replace(/^-/, "");
      const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
      return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
    }
    case "slash-or-backslash":
      return value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
    case "slash-only":
      return value.slice(value.lastIndexOf("/") + 1);
    case "slash-then-dash":
      return value.replace(/^.*\//, "").replace(/^-/, "");
  }
}

/** Test a normalized name against a `Set`, string list, or `RegExp`. */
export function matchesName(value: string, matcher: NameMatcher): boolean {
  if (!value) return false;
  if (matcher instanceof RegExp) return matcher.test(value);
  if (matcher instanceof Set) return matcher.has(value);
  return (matcher as readonly string[]).includes(value);
}

/** Find the index of the first non-option argument (`!arg.startsWith("-")`) from `startIndex`. */
export function firstPositionalArgIndex(args: readonly string[], startIndex = 0): number {
  for (let i = startIndex; i < args.length; i++) {
    if (!args[i]!.startsWith("-")) return i;
  }
  return -1;
}

/** Return the foreground process group leader entry from `PaneProcessInfo`, or `undefined`. */
export function findForegroundLeader(
  info: Pick<PaneProcessInfo, "foreground_process_group_id" | "foreground_processes">,
): PaneProcessInfoProcess | undefined {
  const leaderId = info.foreground_process_group_id;
  if (!leaderId) return undefined;
  return info.foreground_processes.find((proc) => proc.pid === leaderId);
}

export interface ProcessMatcherSpec {
  /** How `argv0` / `name` / `argv[0]` basenames are normalized. */
  readonly basenameStyle: BasenameStyle;
  /** Direct binary name matcher (matched against normalized basename). */
  readonly binaryNames: NameMatcher;
  /**
   * Which process fields are checked against `binaryNames`:
   * - `"argv0-or-fallback-name"`: `argv0 = base(proc.argv0 || proc.argv?.[0] || "")`; match `argv0` or (`!argv0 && name`)
   * - `"argv0-or-name"`: match `argv0` or `name`
   * - `"any-of-name-argv0-argv"`: match any of `[base(name), base(argv0), base(argv?.[0])]`
   */
  readonly directNameMatch: "argv0-or-fallback-name" | "argv0-or-name" | "any-of-name-argv0-argv";
  /** Whether to apply `basenameStyle` to `proc.name` before matching (default `true`). */
  readonly normalizeProcName?: boolean;
  /** Disallowed first positional argument after the direct binary or after an interpreter script. */
  readonly excludedSubcommands?: ReadonlySet<string> | readonly string[];
  /** Extra predicate run after direct binary matching fails and before interpreter matching. */
  readonly extraMatch?: (ctx: {
    readonly proc: PaneProcessInfoProcess;
    readonly rawArgv0: string;
    readonly argv0: string;
    readonly name: string;
  }) => boolean;
  /** Optional runtime interpreter + script entrypoint matcher. */
  readonly interpreter?: {
    readonly names: ReadonlySet<string> | readonly string[];
    readonly scriptPattern: RegExp;
    /** Exact tokens anywhere in `proc.argv` that disqualify an interpreter match. */
    readonly excludedArgvTokens?: ReadonlySet<string> | readonly string[];
  };
  /** Whether to test every matching foreground entry (`"some"`, default) or only the first (`"find"`). */
  readonly leaderLookup?: "some" | "find";
}

function toSet(values: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (!values) return undefined;
  return values instanceof Set ? values : new Set(values as readonly string[]);
}

/** Build a foreground-leader occupant predicate from a declarative `ProcessMatcherSpec`. */
export function createProcessMatcher(spec: ProcessMatcherSpec): (info: PaneProcessInfo) => boolean {
  const {
    basenameStyle,
    binaryNames,
    directNameMatch,
    normalizeProcName = true,
    extraMatch,
    leaderLookup = "some",
  } = spec;
  const excludedSubcommands = toSet(spec.excludedSubcommands);
  const interpreter = spec.interpreter
    ? {
        names: toSet(spec.interpreter.names)!,
        scriptPattern: spec.interpreter.scriptPattern,
        excludedArgvTokens: toSet(spec.interpreter.excludedArgvTokens),
      }
    : undefined;

  const isExcludedSubcommand = (args: readonly string[], startIndex = 0): boolean => {
    if (!excludedSubcommands || excludedSubcommands.size === 0) return false;
    const subIdx = firstPositionalArgIndex(args, startIndex);
    return subIdx >= 0 && excludedSubcommands.has(args[subIdx]!);
  };

  const matchesLeader = (proc: PaneProcessInfoProcess): boolean => {
    const rawArgv0 = proc.argv0 || proc.argv?.[0] || "";
    const argv0 = extractProgramName(rawArgv0, basenameStyle);
    const name = normalizeProcName ? extractProgramName(proc.name, basenameStyle) : proc.name;
    const args = proc.argv?.slice(1) ?? [];

    let directMatched = false;
    switch (directNameMatch) {
      case "argv0-or-fallback-name":
        directMatched = matchesName(argv0, binaryNames) || (!argv0 && matchesName(name, binaryNames));
        break;
      case "argv0-or-name":
        directMatched = matchesName(argv0, binaryNames) || matchesName(name, binaryNames);
        break;
      case "any-of-name-argv0-argv": {
        const candidates = [
          name,
          extractProgramName(proc.argv0, basenameStyle),
          extractProgramName(proc.argv?.[0], basenameStyle),
        ];
        directMatched = candidates.some((candidate) => matchesName(candidate, binaryNames));
        break;
      }
    }

    if (directMatched) {
      return !isExcludedSubcommand(args);
    }

    if (extraMatch?.({ proc, rawArgv0, argv0, name })) {
      return true;
    }

    if (!interpreter) return false;
    if (!interpreter.names.has(argv0 || name)) return false;

    const scriptIndex = firstPositionalArgIndex(args);
    if (scriptIndex < 0) return false;
    if (!interpreter.scriptPattern.test(args[scriptIndex]!)) return false;

    if (interpreter.excludedArgvTokens && interpreter.excludedArgvTokens.size > 0) {
      if (proc.argv?.some((token) => interpreter.excludedArgvTokens!.has(token))) {
        return false;
      }
    }

    return !isExcludedSubcommand(args, scriptIndex + 1);
  };

  return (info: PaneProcessInfo): boolean => {
    const leaderId = info.foreground_process_group_id;
    if (!leaderId) return false;
    if (leaderLookup === "find") {
      const leader = findForegroundLeader(info);
      return leader !== undefined && matchesLeader(leader);
    }
    return info.foreground_processes.some((proc) => proc.pid === leaderId && matchesLeader(proc));
  };
}
