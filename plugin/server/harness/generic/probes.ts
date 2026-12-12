import type { AgentProcessProbe } from "../../backend/agent-probes.js";
import type { PaneProcessInfo, PaneProcessInfoProcess } from "../../backend/protocol.js";
import { extractProgramName, findForegroundLeader } from "../kit/process-match.js";

/** Common CLI flags that exit immediately or print metadata instead of starting an interactive TUI. */
const COMMON_NON_INTERACTIVE_FLAGS = new Set(["-h", "--help", "-v", "-V", "--version"]);

const JS_RUNTIME_NAMES = new Set(["node", "nodejs", "bun"]);
/** Node/Bun flags that execute inline code or exit instead of running a script entrypoint. */
const JS_RUNTIME_ABORT_FLAGS = new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--check",
  "-h",
  "--help",
  "-v",
  "-V",
  "--version",
]);
/** Bun/Node non-script subcommands that must never be mistaken for an agent script path. */
const JS_RUNTIME_NON_SCRIPT_SUBCOMMANDS = new Set([
  "run",
  "test",
  "build",
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "init",
  "upgrade",
  "pm",
  "link",
  "unlink",
  "audit",
  "outdated",
  "update",
  "repl",
  "x",
  "create",
]);
/** Node/Bun runtime options that consume the following argv token as their value. */
const JS_RUNTIME_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--preload",
  "--cwd",
  "--config",
  "-b",
  "--bunfile",
  "--inspect",
  "--inspect-brk",
  "--max-old-space-size",
]);

const PYTHON_RUNTIME_RE = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/;
const PYTHON_ABORT_FLAGS = new Set(["-c", "-h", "--help", "-V", "--version"]);
const PYTHON_VALUE_FLAGS = new Set(["-W", "-X", "--check-hash-based-pycs"]);

interface GenericAgentProbeSpec {
  readonly kind: string;
  readonly appHints: readonly string[];
  readonly binaryPattern: RegExp;
  readonly jsScriptPattern?: RegExp;
  readonly python?: {
    readonly moduleName: string;
    readonly scriptPattern: RegExp;
  };
  readonly excludedFlags?: readonly string[];
  readonly excludedSubcommands?: readonly string[];
  readonly valueFlags?: readonly string[];
}

function resolveJsRuntimeScript(
  args: readonly string[],
): { script: string; agentArgs: readonly string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      const script = args[i + 1];
      return script ? { script, agentArgs: args.slice(i + 2) } : null;
    }
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      const flagName = eq >= 0 ? token.slice(0, eq) : token;
      if (JS_RUNTIME_ABORT_FLAGS.has(flagName)) return null;
      if (eq < 0 && JS_RUNTIME_VALUE_FLAGS.has(flagName)) {
        i++;
      }
      continue;
    }
    if (JS_RUNTIME_NON_SCRIPT_SUBCOMMANDS.has(token)) return null;
    return { script: token, agentArgs: args.slice(i + 1) };
  }
  return null;
}

function resolvePythonRuntimeTarget(
  args: readonly string[],
  moduleName: string,
): { script: string | null; moduleMatched: boolean; agentArgs: readonly string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") return null;
    if (token === "-m") {
      const mod = args[i + 1];
      if (!mod) return null;
      return { script: null, moduleMatched: mod === moduleName, agentArgs: args.slice(i + 2) };
    }
    if (token.startsWith("-m") && token.length > 2) {
      return { script: null, moduleMatched: token.slice(2) === moduleName, agentArgs: args.slice(i + 1) };
    }
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      const flagName = eq >= 0 ? token.slice(0, eq) : token;
      if (PYTHON_ABORT_FLAGS.has(flagName) || (token.startsWith("-c") && !token.startsWith("--"))) {
        return null;
      }
      if (eq < 0 && PYTHON_VALUE_FLAGS.has(flagName)) {
        i++;
      }
      continue;
    }
    return { script: token, moduleMatched: false, agentArgs: args.slice(i + 1) };
  }
  return null;
}

function hasExcludedAgentArgs(
  args: readonly string[],
  excludedFlags: ReadonlySet<string>,
  excludedSubcommands: ReadonlySet<string>,
  valueFlags: ReadonlySet<string>,
): boolean {
  let sawPositional = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      const eq = token.indexOf("=");
      const flagName = eq >= 0 ? token.slice(0, eq) : token;
      if (COMMON_NON_INTERACTIVE_FLAGS.has(flagName) || excludedFlags.has(flagName)) {
        return true;
      }
      if (eq < 0 && valueFlags.has(flagName)) {
        i++;
      }
      continue;
    }
    if (!sawPositional) {
      sawPositional = true;
      if (excludedSubcommands.has(token)) {
        return true;
      }
    }
  }
  return false;
}

function createGenericAgentMatcher(spec: GenericAgentProbeSpec): (info: PaneProcessInfo) => boolean {
  const excludedFlags = new Set(spec.excludedFlags ?? []);
  const excludedSubcommands = new Set(spec.excludedSubcommands ?? []);
  const valueFlags = new Set(spec.valueFlags ?? []);

  const matchesLeader = (proc: PaneProcessInfoProcess): boolean => {
    const rawArgv0 = proc.argv0 || proc.argv?.[0] || "";
    const argv0 = extractProgramName(rawArgv0, "slash-or-backslash");
    const name = extractProgramName(proc.name, "slash-or-backslash");
    const args = proc.argv?.slice(1) ?? [];

    // Direct executable match (`argv0` authoritative when present, falling back to `name` only when `argv0` is empty).
    if (spec.binaryPattern.test(argv0) || (!argv0 && spec.binaryPattern.test(name))) {
      return !hasExcludedAgentArgs(args, excludedFlags, excludedSubcommands, valueFlags);
    }

    const runtime = argv0 || name;

    // Node/Bun interpreter launching the agent CLI script.
    if (spec.jsScriptPattern && JS_RUNTIME_NAMES.has(runtime)) {
      const resolved = resolveJsRuntimeScript(args);
      if (!resolved || !spec.jsScriptPattern.test(resolved.script)) return false;
      return !hasExcludedAgentArgs(resolved.agentArgs, excludedFlags, excludedSubcommands, valueFlags);
    }

    // Python interpreter launching `python -m <module>` or the agent CLI script.
    if (spec.python && PYTHON_RUNTIME_RE.test(runtime)) {
      const resolved = resolvePythonRuntimeTarget(args, spec.python.moduleName);
      if (!resolved) return false;
      const targetMatched =
        resolved.moduleMatched || (resolved.script !== null && spec.python.scriptPattern.test(resolved.script));
      if (!targetMatched) return false;
      return !hasExcludedAgentArgs(resolved.agentArgs, excludedFlags, excludedSubcommands, valueFlags);
    }

    return false;
  };

  return (info: PaneProcessInfo): boolean => {
    const leader = findForegroundLeader(info);
    return leader !== undefined && matchesLeader(leader);
  };
}

/**
 * Explicit allowlist of well-known generic interactive coding-agent CLIs discovered across
 * `herdr-core`, `Rex`, and `tmux` and routed to `genericAdapter` (attach-only screen samples).
 * Programs outside this allowlist (editors, REPLs, shells, build tools) are never recognized as agents.
 */
const GENERIC_AGENT_SPECS: readonly GenericAgentProbeSpec[] = [
  {
    kind: "omp",
    appHints: ["omp", "oh-my-pi"],
    binaryPattern: /^omp(?:\.exe)?$/,
    jsScriptPattern:
      /(?:^|[/\\])(?:omp(?:\.[cm]?js)?|@oh-my-pi[/\\]pi-coding-agent[/\\](?:dist|bin)[/\\](?:.*[/\\])?(?:cli|omp)\.[cm]?[jt]s|oh-my-pi[/\\](?:dist|bin)[/\\](?:.*[/\\])?(?:cli|omp)\.[cm]?[jt]s)$/,
    excludedFlags: ["-p", "--print", "--mode"],
    excludedSubcommands: [
      "auth",
      "completion",
      "config",
      "doctor",
      "grep",
      "help",
      "install",
      "login",
      "logout",
      "mcp",
      "plugin",
      "plugins",
      "search",
      "setup",
      "ssh",
      "stats",
      "uninstall",
      "update",
      "version",
    ],
    valueFlags: [
      "-m",
      "--model",
      "--provider",
      "--thinking",
      "-s",
      "--session",
      "--session-dir",
      "--cwd",
      "--dir",
      "--config",
      "--append-system-prompt",
      "--system-prompt",
      "-e",
      "--extension",
      "--tools",
      "--api-key",
    ],
  },
  {
    kind: "opencode",
    appHints: ["opencode", "open-code"],
    binaryPattern: /^opencode(?:\.exe)?$/,
    jsScriptPattern:
      /(?:^|[/\\])(?:opencode(?:\.[cm]?js)?|(?:@opencode-ai[/\\][^/\\]+|opencode-ai)[/\\](?:dist|bin)[/\\](?:.*[/\\])?(?:cli|index|opencode)\.[cm]?js)$/,
    excludedSubcommands: [
      "acp",
      "agent",
      "auth",
      "completion",
      "db",
      "debug",
      "export",
      "github",
      "help",
      "import",
      "mcp",
      "models",
      "pr",
      "run",
      "serve",
      "session",
      "stats",
      "uninstall",
      "upgrade",
      "version",
      "web",
    ],
    valueFlags: [
      "-m",
      "--model",
      "-s",
      "--session",
      "--agent",
      "--port",
      "--hostname",
      "--log-level",
      "--prompt",
      "--dir",
    ],
  },
  {
    kind: "gemini",
    appHints: ["gemini", "gemini-cli"],
    binaryPattern: /^gemini(?:\.exe)?$/,
    jsScriptPattern:
      /(?:^|[/\\])(?:gemini(?:\.[cm]?js)?|@google[/\\]gemini-cli[/\\](?:dist|bundle|bin)[/\\](?:.*[/\\])?(?:index|gemini|cli)\.[cm]?js)$/,
    excludedFlags: ["-p", "--prompt", "--output-format"],
    excludedSubcommands: ["extensions", "help", "hooks", "mcp", "version"],
    valueFlags: [
      "-m",
      "--model",
      "-r",
      "--resume",
      "--approval-mode",
      "--include-directories",
      "--sandbox",
      "--policy",
    ],
  },
  {
    kind: "aider",
    appHints: ["aider"],
    binaryPattern: /^aider(?:\.exe)?$/,
    python: {
      moduleName: "aider",
      scriptPattern: /(?:^|[/\\])(?:aider(?:\.py)?|aider[/\\]__main__\.py)$/,
    },
    excludedFlags: [
      "-m",
      "--message",
      "--message-file",
      "--exit",
      "--list-models",
      "--check-update",
      "--just-check-update",
      "--show-repo-map",
      "--show-prompts",
      "--lint",
      "--test",
    ],
    excludedSubcommands: ["help", "version"],
    valueFlags: [
      "--model",
      "--weak-model",
      "--editor-model",
      "--edit-format",
      "--chat-mode",
      "--config",
      "--env-file",
      "--read",
      "--file",
      "--encoding",
    ],
  },
];

/** Canonical backend agent kinds explicitly allowlisted for generic discovery. */
export const GENERIC_AGENT_KINDS: readonly string[] = GENERIC_AGENT_SPECS.map((spec) => spec.kind);

/** Neutral process & app-hint probes for allowlisted generic CLI agents, injected via `buildAgentProbeTable`. */
export const GENERIC_AGENT_PROBES: readonly AgentProcessProbe[] = GENERIC_AGENT_SPECS.map((spec) => ({
  kind: spec.kind,
  appHints: spec.appHints,
  isProcess: createGenericAgentMatcher(spec),
}));
