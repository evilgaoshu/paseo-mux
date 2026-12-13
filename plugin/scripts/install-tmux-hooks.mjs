#!/usr/bin/env node
// Optional installer for lightweight tmux session-reporting hooks (Claude Code, Codex, Antigravity CLI, Pi).
// Every installed hook exits immediately (no-op) when HERDR_ENV=1 or TMUX_PANE is unset, so it never
// interferes with the backend sessions or plain non-tmux terminals.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_HOOK_EVENT_KEYS,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HC_EVENTS_SUBDIR,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  HOOK_SCRIPT_NAME,
  REX_EVENTS_SUBDIR,
  TMUX_EVENTS_SUBDIR,
  cleanupStateDirs,
  existingFileMode as existingMode,
  isManagedClaudeStatusLine,
  isManagedFile,
  removeAgyHookConfig,
  removeClaudeLikeHookConfig,
  removeClaudeStatusLineConfig,
  resolveDir,
  tryRmdirIfEmpty,
  writeAtomic,
} from "../server/uninstall-cleanup-core.mjs";

export const TMUX_HOOK_MARKER = "paseo-mux tmux session hook";
/** Marks hooks whose records carry `ancestors`; the plugin reports hooks without it as outdated. */
export const HOOK_PID_ANCESTRY_MARKER = "paseo-mux hook records pid ancestry";
/** Marks Claude Code hooks that also record async lifecycle events; older Claude hooks report as outdated. */
export const HOOK_EVENTS_MARKER = "paseo-mux hook records lifecycle events";
/** Marks Claude Code hooks that support synchronous permission decisions over the local Unix decision socket. */
export const HOOK_APPROVAL_DECISION_MARKER = "paseo-mux hook supports permission decisions";
export {
  CLAUDE_HOOK_EVENT_KEYS,
  CLAUDE_STATUSLINE_SCRIPT_NAME,
  HC_EVENTS_SUBDIR,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  HOOK_SCRIPT_NAME,
  REX_EVENTS_SUBDIR,
  TMUX_EVENTS_SUBDIR,
};
export const CLAUDE_STATUSLINE_MARKER = "paseo-mux claude statusline hook";
export const PI_HOOK_EXT_NAME = "paseo-mux-tmux-session.ts";
/** Minimum Claude Code version verified for synchronous PermissionRequest hook decisions. */
export const CLAUDE_PERMISSION_DECISION_MIN_VERSION = "2.1.332";
/** Per-hook timeout (seconds) registered on synchronous PermissionRequest entries (above max 120s wait). */
export const CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC = 150;
/** Per-hook timeout (seconds) registered on Antigravity CLI (`agy`) synchronous session hooks. */
export const AGY_HOOK_TIMEOUT_SEC = 5;

/**
 * Official Claude Code version floors for hook events & features (verified against anthropics/claude-code CHANGELOG.md):
 * - SessionStart:       1.0.62  (installed unconditionally, synchronous — existing behavior)
 * - async: true floor:  2.1.75  (async hooks added ~2.1.0; 2.1.72 fixed stdin delivery; 2.1.75 suppressed noisy completion
 *                                messages by default. All new lifecycle hooks require `async: true` -> gated on >= 2.1.75)
 * - UserPromptSubmit:   1.0.54  (async -> gated on >= 2.1.75)
 * - PermissionRequest:  2.0.45  (async display-only on 2.1.75–2.1.331; synchronous with timeout 150s on >= 2.1.332)
 * - PostToolUse:        1.0.x   (async -> gated on >= 2.1.75)
 * - PostToolUseFailure: ~2.1.0  (async -> gated on >= 2.1.75)
 * - Stop:               1.0.x   (async -> gated on >= 2.1.75)
 * - StopFailure:        2.1.78  (added in 2.1.78, async -> gated on >= 2.1.78)
 * - Interrupt:          2.1.335 (added in 2.1.335, async -> gated on >= 2.1.335)
 *
 * Unknown hook event names cause Claude Code to pause on a "Settings Warning" menu at startup.
 * Therefore when `claude --version` is unavailable or unparsable, ONLY `SessionStart` is registered (fail-closed).
 */
export const CLAUDE_LIFECYCLE_HOOK_SPECS = Object.freeze([
  Object.freeze({ eventKey: "UserPromptSubmit", minVersion: "2.1.75", async: true }),
  Object.freeze({
    eventKey: "PermissionRequest",
    minVersion: "2.1.75",
    async: true,
    syncMinVersion: CLAUDE_PERMISSION_DECISION_MIN_VERSION,
    syncTimeout: CLAUDE_PERMISSION_DECISION_TIMEOUT_SEC,
  }),
  Object.freeze({ eventKey: "PostToolUse", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "PostToolUseFailure", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "Stop", minVersion: "2.1.75", async: true }),
  Object.freeze({ eventKey: "StopFailure", minVersion: "2.1.78", async: true }),
  Object.freeze({ eventKey: "Interrupt", minVersion: "2.1.335", async: true }),
]);

/**
 * @typedef {{ major: number; minor: number; patch: number; prerelease?: boolean }} Semver
 * @typedef {{ eventKey: string; matcher?: string; async?: boolean; timeout?: number }} ClaudeLikeHookSpec
 */

/**
 * Parse the first `MAJOR.MINOR.PATCH` semver tuple from `claude --version` output (e.g. `"2.1.332 (Claude Code)"`).
 * Recognises SemVer `-prerelease` suffixes so e.g. `"2.1.335-rc.1"` sorts strictly below `"2.1.335"`.
 * @param {unknown} raw
 * @returns {Semver | null}
 */
export function parseClaudeSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = /\b(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: Boolean(match[4]) };
}

/**
 * Compare two semver tuples (SemVer 2.0 precedence: a prerelease sorts strictly below its matching release).
 * @param {Semver} a
 * @param {Semver} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = Boolean(a.prerelease);
  const bPre = Boolean(b.prerelease);
  if (aPre === bPre) return 0;
  return aPre ? -1 : 1;
}

/**
 * Detect installed Claude Code version via `claude --version`. Returns `null` (fail-closed) when `PATH` is empty,
 * `claude` is missing, times out, fails, or prints an unparsable version string.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {Semver | null}
 */
export function detectClaudeVersion(env) {
  if (!env.PATH?.trim()) return null;
  try {
    const res = spawnSync("claude", ["--version"], {
      env: /** @type {NodeJS.ProcessEnv} */ ({ ...env }),
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.error || res.status !== 0) return null;
    return parseClaudeSemver(res.stdout);
  } catch {
    return null;
  }
}

/**
 * Select the Claude hook event specs safe to register for `version`.
 * `SessionStart` is always registered; lifecycle events are registered only when `version` is parsed and meets each
 * event's minimum floor.
 * @param {Semver | null} version
 * @returns {{ registered: ClaudeLikeHookSpec[]; skipped: Array<{ eventKey: string; minVersion: string }> }}
 */
export function selectClaudeHookEvents(version) {
  /** @type {ClaudeLikeHookSpec[]} */
  const registered = [{ eventKey: "SessionStart", matcher: "startup|resume|clear|compact|fork", async: false }];
  /** @type {Array<{ eventKey: string; minVersion: string }>} */
  const skipped = [];
  for (const spec of CLAUDE_LIFECYCLE_HOOK_SPECS) {
    const floor = parseClaudeSemver(spec.minVersion);
    if (version && floor && compareSemver(version, floor) >= 0) {
      if ("syncMinVersion" in spec && "syncTimeout" in spec) {
        const syncFloor = parseClaudeSemver(spec.syncMinVersion);
        if (syncFloor && compareSemver(version, syncFloor) >= 0) {
          registered.push({ eventKey: spec.eventKey, async: false, timeout: spec.syncTimeout });
          continue;
        }
      }
      registered.push({ eventKey: spec.eventKey, async: spec.async });
    } else {
      skipped.push({ eventKey: spec.eventKey, minVersion: spec.minVersion });
    }
  }
  return { registered, skipped };
}

/**
 * @typedef {{
 *   id: "claude";
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile: string;
 *   statusLineScript: string;
 *   configFile: string;
 *   kind: "claude-settings";
 *   eventKey: string;
 *   matcher: string;
 *   eventSpecs: readonly ClaudeLikeHookSpec[];
 *   uninstallEventKeys: readonly string[];
 *   claudeVersion: Semver | null;
 *   skippedEvents: ReadonlyArray<{ eventKey: string; minVersion: string }>;
 *   script: string;
 * }} ClaudeTarget
 *
 * @typedef {{
 *   id: "codex";
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: string;
 *   kind: "codex-hooks";
 *   eventKey: string;
 *   matcher: string | undefined;
 *   eventSpecs: readonly ClaudeLikeHookSpec[];
 *   uninstallEventKeys: readonly string[];
 *   script: string;
 * }} CodexTarget
 *
 * @typedef {{
 *   id: "antigravity-cli";
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: string;
 *   kind: "agy-hooks";
 *   script: string;
 * }} AgyTarget
 *
 * @typedef {{
 *   id: "pi";
 *   dir: string;
 *   hookFile: string;
 *   statusLineFile?: undefined;
 *   statusLineScript?: undefined;
 *   configFile: null;
 *   kind: "pi-extension";
 *   script: string;
 * }} PiTarget
 *
 * @typedef {ClaudeTarget | CodexTarget | AgyTarget | PiTarget} HookTarget
 */

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isNonRegularPath(filePath) {
  try {
    return !fs.lstatSync(filePath).isFile();
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/**
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
function readJsonSafe(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw error;
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to read/modify non-regular config file: ${filePath}`);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Build the pure POSIX `sh` fast-exit pre-filter for Antigravity (`agy`) hooks.
 * Runs before `command -v python3` and before spawning Python, capturing stdin verbatim
 * so uncertain/main-thread payloads are handed to `python3` byte-for-byte.
 * @returns {string}
 */
function buildAgyShFastExitBlock() {
  return `PAYLOAD=$(cat 2>/dev/null || true; printf .)
PAYLOAD=\${PAYLOAD%.}

agy_trim_ws() {
  _T=$1
  _N=0
  while :; do
    case "$_T" in
      " "*|"$TAB"*|"$CR"*|"$LF"*)
        _T=\${_T#?}
        _N=$((_N + 1))
        [ "$_N" -le 64 ] || return 1
        ;;
      *) break ;;
    esac
  done
  _N=0
  while :; do
    case "$_T" in
      *" "|*"$TAB"|*"$CR"|*"$LF")
        _T=\${_T%?}
        _N=$((_N + 1))
        [ "$_N" -le 64 ] || return 1
        ;;
      *) break ;;
    esac
  done
  return 0
}

agy_should_fast_exit() {
  # Fail-closed POSIX sh pre-filter for agy: fast-exit ONLY when provably a subagent
  # (non-empty rootConversationId != conversationId or absent/empty conversationId) or
  # PreInvocation with strictly positive canonical integer invocationNum > 0.
  # Any backslash, nested brace, duplicate/ambiguous key, padded value, or non-canonical
  # value falls through to python3 (return 1).
  _P=$1
  case "$_P" in
    *\\\\*) return 1 ;;
  esac
  TAB='\t'
  CR='\r'
  LF='\n'
  agy_trim_ws "$_P" || return 1
  _BODY=$_T
  case "$_BODY" in
    \\{*\\}) ;;
    *) return 1 ;;
  esac
  _BODY=\${_BODY#\\{}
  _BODY=\${_BODY%\\}}
  case "$_BODY" in
    *\\{*|*\\}*) return 1 ;;
  esac

  _OLD_IFS=$IFS
  set -f
  IFS='"'
  _S="X\${_BODY}X"
  set -- $_S
  IFS=$_OLD_IFS
  set +f

  [ "$#" -ge 3 ] && [ "$#" -le 513 ] && [ $(( $# % 2 )) -eq 1 ] || return 1

  _PREV=\${1#X}
  _FIRST=1
  shift

  _SEEN_ROOT=0
  _SEEN_CONV=0
  _SEEN_INV=0
  _SEEN_EVT=0
  _ROOT=""
  _CONV=""
  _EVT=""
  _INV_POS=0

  while [ "$#" -ge 2 ]; do
    _STR=$1
    if [ "$#" -eq 2 ]; then
      _NEXT=\${2%X}
      _LAST=1
    else
      _NEXT=$2
      _LAST=0
    fi

    case "$_STR" in
      rootConversationId|root_conversation_id|conversationId|conversation_id|hookEventName|hook_event_name)
        case "$_STR" in
          rootConversationId|root_conversation_id)
            [ "$_SEEN_ROOT" = "0" ] || return 1
            _SEEN_ROOT=1
            _KIND="root"
            ;;
          conversationId|conversation_id)
            [ "$_SEEN_CONV" = "0" ] || return 1
            _SEEN_CONV=1
            _KIND="conv"
            ;;
          hookEventName|hook_event_name)
            [ "$_SEEN_EVT" = "0" ] || return 1
            _SEEN_EVT=1
            _KIND="evt"
            ;;
        esac
        agy_trim_ws "$_PREV" || return 1
        if [ "$_FIRST" = "1" ]; then
          [ -z "$_T" ] || return 1
        else
          case "$_T" in
            *,) ;;
            *) return 1 ;;
          esac
        fi
        agy_trim_ws "$_NEXT" || return 1
        [ "$_T" = ":" ] || return 1
        [ "$#" -ge 4 ] || return 1
        _VAL=$3
        case "$_VAL" in
          rootConversationId|root_conversation_id|conversationId|conversation_id|invocationNum|invocation_num|hookEventName|hook_event_name)
            return 1
            ;;
          " "*|"$TAB"*|"$CR"*|"$LF"*|[[:space:]]*|*" "|*"$TAB"|*"$CR"|*"$LF"|*[[:space:]])
            return 1
            ;;
        esac
        if [ "$#" -eq 4 ]; then
          _AFTER=\${4%X}
          agy_trim_ws "$_AFTER" || return 1
          [ -z "$_T" ] || return 1
        else
          _AFTER=$4
          agy_trim_ws "$_AFTER" || return 1
          [ "$_T" = "," ] || return 1
        fi
        case "$_KIND" in
          root) _ROOT=$_VAL ;;
          conv) _CONV=$_VAL ;;
          evt) _EVT=$_VAL ;;
        esac
        _PREV=$_AFTER
        _FIRST=0
        shift 4
        continue
        ;;
      invocationNum|invocation_num)
        [ "$_SEEN_INV" = "0" ] || return 1
        _SEEN_INV=1
        agy_trim_ws "$_PREV" || return 1
        if [ "$_FIRST" = "1" ]; then
          [ -z "$_T" ] || return 1
        else
          case "$_T" in
            *,) ;;
            *) return 1 ;;
          esac
        fi
        agy_trim_ws "$_NEXT" || return 1
        case "$_T" in
          :*) _V=\${_T#:} ;;
          *) return 1 ;;
        esac
        if [ "$_LAST" = "1" ]; then
          case "$_V" in
            *,*) return 1 ;;
          esac
          agy_trim_ws "$_V" || return 1
          _INV_RAW=$_T
        else
          case "$_V" in
            *,*) ;;
            *) return 1 ;;
          esac
          _INV_RAW=\${_V%%,*}
          _AFTER_COMMA=\${_V#*,}
          agy_trim_ws "$_AFTER_COMMA" || return 1
          [ -z "$_T" ] || return 1
          agy_trim_ws "$_INV_RAW" || return 1
          _INV_RAW=$_T
        fi
        if [ "$_INV_RAW" = "0" ]; then
          _INV_POS=0
        else
          case "$_INV_RAW" in
            [1-9]*)
              case "$_INV_RAW" in
                *[!0-9]*) return 1 ;;
                *) _INV_POS=1 ;;
              esac
              ;;
            *) return 1 ;;
          esac
        fi
        ;;
    esac
    _PREV=$_NEXT
    _FIRST=0
    shift 2
  done

  if [ -n "$_ROOT" ] && { [ -z "$_CONV" ] || [ "$_ROOT" != "$_CONV" ]; }; then
    return 0
  fi
  if [ "$_INV_POS" = "1" ] && { [ "$_SEEN_EVT" = "0" ] || [ "$_EVT" = "PreInvocation" ]; }; then
    return 0
  fi
  return 1
}

if agy_should_fast_exit "$PAYLOAD"; then
  noop
fi`;
}

/**
 * Build a POSIX shell hook script guarded by `HERDR_ENV != 1` and `TMUX_PANE` / `HC_TERMINAL_ID` / `REX_BLOCK` presence.
 * @param {{ agent: string; idFields: readonly string[]; pathFields?: readonly string[]; emitEmptyJson?: boolean }} options
 * @returns {string}
 */
export function buildShellHookScript({ agent, idFields, pathFields = [], emitEmptyJson = false }) {
  const exitHelper = emitEmptyJson ? "printf '{}\\n'\n  exit 0" : "exit 0";
  const idList = JSON.stringify(idFields);
  const pathList = JSON.stringify(pathFields);
  const eventsMarkerLine =
    agent === "claude" ? `# ${HOOK_EVENTS_MARKER}\n# ${HOOK_APPROVAL_DECISION_MARKER}\n` : "";
  const agyPreFilterBlock = agent === "agy" ? `\n${buildAgyShFastExitBlock()}\n` : "";
  const pythonInvokePrefix = agent === "agy" ? "{ printf '%s' \"$PAYLOAD\" | python3 -c '" : "python3 -c '";
  const pythonInvokeSuffix =
    agent === "agy"
      ? `' "$PANE_ID" "$HC_ID" "$REX_ID" ${JSON.stringify(agent)} '${idList}' '${pathList}'; } 2>/dev/null || true`
      : `' "$PANE_ID" "$HC_ID" "$REX_ID" ${JSON.stringify(agent)} '${idList}' '${pathList}' 2>/dev/null || true`;
  return `#!/bin/sh
# ${TMUX_HOOK_MARKER} (${agent})
# ${HOOK_PID_ANCESTRY_MARKER}
${eventsMarkerLine}# Managed by paseo-mux. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
set -eu

noop() {
  ${exitHelper}
}

[ "\${HERDR_ENV:-}" != "1" ] || noop
PANE_ID="\${TMUX_PANE:-\${PASEO_MUX_TMUX_PANE:-}}"
HC_ID="\${HC_TERMINAL_ID:-}"
REX_ID="\${REX_BLOCK:-}"
[ -n "$PANE_ID" ] || [ -n "$HC_ID" ] || [ -n "$REX_ID" ] || noop${agyPreFilterBlock}
command -v python3 >/dev/null 2>&1 || noop

${pythonInvokePrefix}
import datetime, hashlib, json, os, re, secrets, socket, stat as stat_mod, sys, tempfile, time

# Capture hook start timestamp immediately before stdin read or process inspection.
ts_ms = int(time.time() * 1000)

pane_id, hc_id, rex_id, agent = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
id_fields = json.loads(sys.argv[5])
path_fields = json.loads(sys.argv[6])

valid_tmux = bool(re.fullmatch(r"%\\d+", pane_id))
valid_hc = bool(
    hc_id
    and ".." not in hc_id
    and not hc_id.startswith("-")
    and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?", hc_id)
)
valid_rex = bool(
    rex_id
    and rex_id.startswith("block:")
    and ".." not in rex_id
    and re.fullmatch(r"block:[A-Za-z0-9][A-Za-z0-9._-]{0,127}", rex_id)
)
if not valid_tmux and not valid_hc and not valid_rex:
    raise SystemExit(0)

try:
    payload = json.load(sys.stdin)
except Exception:
    raise SystemExit(0)
if not isinstance(payload, dict):
    raise SystemExit(0)

CLAUDE_LIFECYCLE_EVENTS = {
    "UserPromptSubmit",
    "PermissionRequest",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "StopFailure",
    "Interrupt",
}
event_name = payload.get("hook_event_name") if isinstance(payload.get("hook_event_name"), str) else None
is_claude_lifecycle = agent == "claude" and event_name in CLAUDE_LIFECYCLE_EVENTS

def pick(keys):
    for k in keys:
        v = payload.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None

# Ignore Claude Code and Codex subagents for SessionStart; NEVER ignore Claude PermissionRequest subagents (they appear in the same pane).
if agent in ("claude", "codex") and not is_claude_lifecycle and payload.get("agent_id"):
    raise SystemExit(0)

# Antigravity (agy) guards (run before parent_chain / ps / disk I/O):
# 1. Subagent guard: ignore subagent hooks (rootConversationId != conversationId) so they never overwrite the main pane session mapping.
# 2. PreInvocation fast-exit: skip invocationNum > 0 so multi-step turns do not incur ps + disk writes on every LLM step.
if agent == "agy":
    root_cid = pick(["rootConversationId", "root_conversation_id"])
    conv_id = pick(["conversationId", "conversation_id"])
    if root_cid and (not conv_id or root_cid != conv_id):
        raise SystemExit(0)
    inv_num = payload.get("invocationNum")
    if inv_num is None:
        inv_num = payload.get("invocation_num")
    if isinstance(inv_num, (int, float)) and not isinstance(inv_num, bool) and inv_num > 0:
        raise SystemExit(0)

if is_claude_lifecycle:
    session_id = pick(["session_id"])
    if not session_id or len(session_id) > 256:
        raise SystemExit(0)
    value = session_id
    kind = "id"
else:
    value = pick(id_fields)
    kind = "id"
    if not value:
        value = pick(path_fields)
        kind = "path"
    if not value:
        raise SystemExit(0)

now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()

# Parent pid chain of this hook (its shell, any shell the agent ran it through, the agent, ...). The plugin accepts
# records only while one of these is still the pane foreground job, so records left by an exited agent are ignored.
# On non-Linux (macOS), non-codex hooks walk per-pid \`ps -o ppid= -p <pid>\` (~5ms total) instead of full \`ps -A\` (~55ms).
def parent_chain(need_cmds):
    chain = []
    cmds = []
    table = None
    ps_bin = "/bin/ps" if os.path.exists("/bin/ps") else "ps"
    pid = os.getppid()
    while pid > 1 and pid not in chain and len(chain) < 32:
        chain.append(pid)
        ppid = None
        cmd = ""
        try:
            with open(f"/proc/{pid}/stat", "r") as fh:
                stat = fh.read()
            ppid = int(stat[stat.rindex(")") + 1:].split()[1])
            if need_cmds:
                try:
                    with open(f"/proc/{pid}/cmdline", "rb") as cfh:
                        cmd = " ".join(p.decode("utf-8", "replace") for p in cfh.read().split(b"\\x00") if p)
                except Exception:
                    cmd = ""
        except Exception:
            if not need_cmds and table is None and len(chain) <= 12:
                try:
                    import subprocess
                    out = subprocess.run([ps_bin, "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True, timeout=1).stdout.strip()
                    if out.isdigit():
                        ppid = int(out)
                except Exception:
                    ppid = None
            if ppid is None:
                if table is None:
                    table = {}
                    try:
                        import subprocess
                        fmt = "pid=,ppid=,command=" if need_cmds else "pid=,ppid="
                        out = subprocess.run([ps_bin, "-A", "-o", fmt], capture_output=True, text=True, timeout=2).stdout
                        for line in out.splitlines():
                            cols = line.split(None, 2) if need_cmds else line.split()
                            if len(cols) >= 2 and cols[0].isdigit() and cols[1].isdigit():
                                table[int(cols[0])] = (int(cols[1]), cols[2] if (need_cmds and len(cols) > 2) else "")
                    except Exception:
                        pass
                entry = table.get(pid)
                if entry is not None:
                    ppid, cmd = entry
        if need_cmds:
            cmds.append(cmd)
        if ppid is None:
            break
        pid = ppid
    return chain, cmds

ancestors, ancestor_cmds = parent_chain(agent == "codex")
# Codex shared background daemon (codex app-server --managed-daemon) runs SessionStart hooks for all connected TUIs
# under the daemon process rather than the foreground TUI; if the daemon was auto-started from pane A, its inherited
# TMUX_PANE / HC_TERMINAL_ID / REX_BLOCK would overwrite pane A with another pane session. Skip daemon-spawned hooks.
if agent == "codex":
    for cmd in ancestor_cmds:
        tokens = cmd.split()
        if "--managed-daemon" in tokens or ("app-server" in tokens and "codex" in cmd.lower()):
            raise SystemExit(0)
xdg = os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".local", "state")

def write_record(state_dir, filename, record, tmp_prefix=".rec-"):
    if os.path.islink(state_dir):
        return
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    target = os.path.join(state_dir, filename)
    if os.path.islink(target):
        return
    fd, tmp = tempfile.mkstemp(prefix=tmp_prefix, suffix=".tmp", dir=state_dir)
    try:
        os.chmod(tmp, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(record, separators=(",", ":")) + "\\n")
        os.replace(tmp, target)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass

if is_claude_lifecycle:
    MAX_TOOL_INPUT_BYTES = 8192
    EVENT_TTL_MS = 30 * 60 * 1000
    TMP_TTL_SEC = 5 * 60
    MAX_EVENTS_PER_PANE = 24
    MAX_EVENTS_PER_DIR = 256
    EVENT_FILE_RE = re.compile(r"^(.+)-(\\d+)-(ev|perm)-(\\d+)-[0-9a-f]{8}\\.json$")

    base_event = {
        "v": 1,
        "agent": "claude",
        "event": event_name,
        "sessionId": value,
        "ts": ts_ms,
        "pid": os.getppid(),
        "ancestors": ancestors,
    }
    raw_agent_id = payload.get("agent_id")
    if isinstance(raw_agent_id, str) and raw_agent_id.strip():
        base_event["agentId"] = raw_agent_id.strip()[:128]
    if event_name in ("PermissionRequest", "PostToolUse", "PostToolUseFailure"):
        tn = payload.get("tool_name")
        if isinstance(tn, str) and tn.strip():
            base_event["toolName"] = tn.strip()[:128]
    if event_name in ("PostToolUse", "PostToolUseFailure"):
        tid = payload.get("tool_use_id")
        if isinstance(tid, str) and tid.strip():
            base_event["toolUseId"] = tid.strip()[:128]
    # Data minimization: ONLY PermissionRequest may store tool_input; never store prompt, tool_response, error, or last_assistant_message.
    if event_name == "PermissionRequest" and "tool_input" in payload and payload["tool_input"] is not None:
        try:
            serialized_ti = json.dumps(payload["tool_input"], separators=(",", ":"))
            ti_bytes = len(serialized_ti.encode("utf-8"))
            if ti_bytes <= MAX_TOOL_INPUT_BYTES:
                base_event["toolInput"] = payload["tool_input"]
            else:
                # Never silently truncate: mark explicitly as truncated and omit partial toolInput.
                base_event["toolInputTruncated"] = True
                base_event["toolInputBytes"] = ti_bytes
        except Exception:
            base_event["toolInputTruncated"] = True

    HOOK_DECISION_ALLOWLIST = ("Bash", "Edit", "Write", "NotebookEdit")
    HOOK_DECISION_DENYLIST = ("AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "EnterWorktree", "ExitWorktree")
    MAX_SOCKET_PATH_BYTES = 100
    MAX_HOOK_REQUEST_BYTES = 32768
    MAX_HOOK_RESPONSE_BYTES = 8192

    def expand_tilde_home(val, home_dir):
        if val == "~":
            return home_dir
        if val.startswith("~/"):
            return os.path.join(home_dir, val[2:])
        return val

    def resolve_from_home(val, home_dir):
        expanded = expand_tilde_home(val, home_dir)
        return os.path.normpath(os.path.join(home_dir, expanded))

    def canonicalize_deepest_existing(target_path):
        normalized = os.path.normpath(os.path.abspath(target_path))
        trailing = []
        current = normalized
        while True:
            if os.path.exists(current):
                try:
                    real = os.path.realpath(current)
                    return os.path.join(real, *trailing) if trailing else real
                except OSError:
                    pass
            parent = os.path.dirname(current)
            if parent == current:
                return normalized
            trailing.insert(0, os.path.basename(current))
            current = parent

    def resolve_hook_socket_path():
        home_dir = os.path.abspath(os.path.expanduser("~"))
        override_raw = os.environ.get("PASEO_MUX_HOOK_SOCKET", "").strip()
        if override_raw:
            cand = resolve_from_home(override_raw, home_dir)
            return cand if len(cand.encode("utf-8")) <= MAX_SOCKET_PATH_BYTES else None
        xdg_raw = os.environ.get("XDG_STATE_HOME", "").strip()
        xdg_state = resolve_from_home(xdg_raw, home_dir) if xdg_raw else os.path.join(home_dir, ".local", "state")
        state_base = os.path.join(xdg_state, "paseo-mux")
        primary = os.path.join(state_base, "${HOOK_DECISION_SOCKET_SUBDIR}", "${HOOK_DECISION_SOCKET_NAME}")
        if len(primary.encode("utf-8")) <= MAX_SOCKET_PATH_BYTES:
            return primary
        canonical = canonicalize_deepest_existing(state_base)
        hash8 = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:8]
        fallback = f"/tmp/pmx-hk-{os.getuid()}-{hash8}/${HOOK_DECISION_SOCKET_NAME}"
        return fallback if len(fallback.encode("utf-8")) <= MAX_SOCKET_PATH_BYTES else None

    def check_socket_security(sock_path):
        parent_dir = os.path.dirname(sock_path)
        if not parent_dir:
            return False
        uid = os.getuid()
        try:
            dir_st = os.lstat(parent_dir)
        except OSError:
            return False
        if stat_mod.S_ISLNK(dir_st.st_mode) or not stat_mod.S_ISDIR(dir_st.st_mode):
            return False
        if dir_st.st_uid != uid or (dir_st.st_mode & 0o077) != 0:
            return False
        try:
            sock_st = os.lstat(sock_path)
        except OSError:
            return False
        if stat_mod.S_ISLNK(sock_st.st_mode) or not stat_mod.S_ISSOCK(sock_st.st_mode):
            return False
        if sock_st.st_uid != uid or (sock_st.st_mode & 0o077) != 0:
            return False
        return True

    def try_hook_decision():
        sock_path = resolve_hook_socket_path()
        if not sock_path or not check_socket_security(sock_path):
            return "fallback"

        max_wait_ms = 120000
        raw_wait = os.environ.get("PASEO_MUX_HOOK_WAIT_MS", "").strip()
        if raw_wait and re.fullmatch(r"\\d+", raw_wait):
            parsed_wait = int(raw_wait)
            if 100 <= parsed_wait <= 120000:
                max_wait_ms = parsed_wait

        pane_hints = {}
        if valid_tmux:
            pane_hints["tmux"] = pane_id
        if valid_hc:
            pane_hints["hc"] = hc_id
        if valid_rex:
            pane_hints["rex"] = rex_id

        nonce = secrets.token_hex(8)
        req = {
            "v": 1,
            "nonce": nonce,
            "agent": "claude",
            "event": "PermissionRequest",
            "pane": pane_hints,
            "sessionId": value,
            "ts": ts_ms,
            "pid": os.getppid(),
            "ancestors": ancestors,
            "toolName": base_event["toolName"],
            "toolInputTruncated": False,
            "maxWaitMs": max_wait_ms,
        }
        if "agentId" in base_event:
            req["agentId"] = base_event["agentId"]
        raw_agent_type = payload.get("agent_type")
        if isinstance(raw_agent_type, str) and raw_agent_type.strip():
            req["agentType"] = raw_agent_type.strip()[:128]
        if "toolInput" in base_event:
            req["toolInput"] = base_event["toolInput"]

        try:
            req_line = (json.dumps(req, separators=(",", ":")) + "\\n").encode("utf-8")
        except Exception:
            return "fallback"
        if len(req_line) > MAX_HOOK_REQUEST_BYTES:
            return "fallback"

        read_timeout_sec = min(max_wait_ms / 1000.0 + 5.0, 145.0)
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        line_bytes = None
        try:
            sock.settimeout(0.5)
            sock.connect(sock_path)
            sock.sendall(req_line)
            deadline = time.monotonic() + read_timeout_sec
            buf = bytearray()
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return "fallback"
                sock.settimeout(remaining)
                chunk = sock.recv(4096)
                if not chunk:
                    break
                buf.extend(chunk)
                nl = buf.find(b"\\n")
                if nl != -1:
                    if nl + 1 > MAX_HOOK_RESPONSE_BYTES:
                        return "fallback"
                    line_bytes = bytes(buf[:nl])
                    break
                if len(buf) > MAX_HOOK_RESPONSE_BYTES:
                    return "fallback"
        except Exception:
            return "fallback"
        finally:
            try:
                sock.close()
            except OSError:
                pass

        if line_bytes is None:
            return "fallback"

        try:
            resp = json.loads(line_bytes.decode("utf-8"))
        except Exception:
            return "fallback"
        if not isinstance(resp, dict):
            return "fallback"
        resp_v = resp.get("v")
        if isinstance(resp_v, bool) or resp_v != 1:
            return "fallback"
        if resp.get("nonce") != nonce:
            return "fallback"
        action = resp.get("action")
        if not isinstance(action, str):
            return "fallback"

        if action == "allow":
            req_id = resp.get("requestId")
            if not isinstance(req_id, str) or not req_id.strip():
                return "fallback"
            out = {
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": {"behavior": "allow"},
                }
            }
            sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\\n")
            sys.stdout.flush()
            return "decided"

        if action == "deny":
            req_id = resp.get("requestId")
            if not isinstance(req_id, str) or not req_id.strip():
                return "fallback"
            decision = {"behavior": "deny"}
            msg = resp.get("message")
            if isinstance(msg, str) and msg:
                decision["message"] = msg
            if resp.get("interrupt") is True:
                decision["interrupt"] = True
            out = {
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": decision,
                }
            }
            sys.stdout.write(json.dumps(out, separators=(",", ":")) + "\\n")
            sys.stdout.flush()
            return "decided"

        if action == "cancelled":
            return "cancelled"

        return "fallback"

    tool_name_val = base_event.get("toolName")
    tool_kind_val = payload.get("tool_kind")
    if (
        event_name == "PermissionRequest"
        and isinstance(tool_name_val, str)
        and tool_name_val in HOOK_DECISION_ALLOWLIST
        and tool_name_val not in HOOK_DECISION_DENYLIST
        and tool_kind_val != "mcp_skill"
        and not base_event.get("toolInputTruncated")
    ):
        try:
            decision_outcome = try_hook_decision()
        except Exception:
            decision_outcome = "fallback"
        if decision_outcome in ("decided", "cancelled"):
            raise SystemExit(0)

    tag = "perm" if event_name == "PermissionRequest" else "ev"
    rand_hex = secrets.token_hex(4)

    def safe_unlink(path):
        try:
            if not os.path.islink(path) and os.path.isfile(path):
                os.unlink(path)
                return True
        except OSError:
            pass
        return False

    def norm_str(val):
        return val.strip() if isinstance(val, str) and val.strip() else ""

    def read_perm_record(path):
        try:
            if not os.path.islink(path) and os.path.isfile(path):
                with open(path, "r", encoding="utf-8") as pfh:
                    prec = json.load(pfh)
                if isinstance(prec, dict):
                    return prec
        except Exception:
            pass
        return None

    def perm_record_ts(prec, fallback_ts):
        raw_ts = prec.get("ts")
        return raw_ts if (isinstance(raw_ts, int) and not isinstance(raw_ts, bool) and raw_ts > 0) else fallback_ts

    def record_event(events_dir, prefix, id_field, id_val):
        if os.path.islink(events_dir):
            return
        filename = f"{prefix}-{ts_ms}-{tag}-{os.getpid()}-{rand_hex}.json"
        rec = dict(base_event)
        rec[id_field] = id_val
        now_sec = ts_ms / 1000.0
        cutoff_ms = ts_ms - EVENT_TTL_MS
        cur_scope = norm_str(base_event.get("agentId"))
        cur_tool = norm_str(base_event.get("toolName"))
        cur_sid = base_event["sessionId"]
        is_main_turn_boundary = (not cur_scope) and event_name in ("UserPromptSubmit", "Stop", "StopFailure", "Interrupt")
        is_subagent_stop = bool(cur_scope) and event_name in ("Stop", "StopFailure", "Interrupt")
        is_post_tool = event_name in ("PostToolUse", "PostToolUseFailure")

        # For PostToolUse / PostToolUseFailure, prune at most ONE matching perm before writing the event record
        # so we can mark prunedPerm=True and prevent the server from double-consuming a remaining sibling perm.
        if is_post_tool:
            try:
                pre_entries = os.listdir(events_dir)
            except OSError:
                pre_entries = []
            scoped_perms = []
            for name in pre_entries:
                m = EVENT_FILE_RE.match(name)
                if not m:
                    continue
                f_prefix, f_ts_str, f_tag = m.group(1), m.group(2), m.group(3)
                if f_prefix != prefix or f_tag != "perm":
                    continue
                f_ts = int(f_ts_str)
                if f_ts < cutoff_ms or f_ts > ts_ms:
                    continue
                full = os.path.join(events_dir, name)
                prec = read_perm_record(full)
                if prec is None:
                    continue
                if norm_str(prec.get("agentId")) != cur_scope:
                    continue
                p_sid = norm_str(prec.get("sessionId"))
                if p_sid and p_sid != cur_sid:
                    continue
                p_ts = perm_record_ts(prec, f_ts)
                if p_ts < cutoff_ms or p_ts > ts_ms:
                    continue
                scoped_perms.append((p_ts, name, full, norm_str(prec.get("toolName"))))
            scoped_perms.sort(key=lambda item: (item[0], item[1]))
            for _, _, full, p_tool in scoped_perms:
                if (not cur_tool) or (not p_tool) or (p_tool == cur_tool):
                    if safe_unlink(full):
                        rec["prunedPerm"] = True
                        break

        write_record(events_dir, filename, rec, tmp_prefix=".ev-")
        # Prune handled PermissionRequest files (deleting toolInput), expired files, and enforce count caps.
        try:
            entries = os.listdir(events_dir)
        except OSError:
            return
        pane_files = []
        all_files = []
        for name in entries:
            full = os.path.join(events_dir, name)
            if name.startswith(".ev-") and name.endswith(".tmp"):
                try:
                    st = os.lstat(full)
                    if not os.path.islink(full) and (now_sec - st.st_mtime) > TMP_TTL_SEC:
                        os.unlink(full)
                except OSError:
                    pass
                continue
            m = EVENT_FILE_RE.match(name)
            if not m:
                continue
            f_prefix, f_ts_str, f_tag = m.group(1), m.group(2), m.group(3)
            f_ts = int(f_ts_str)
            if f_ts < cutoff_ms:
                safe_unlink(full)
                continue
            if tag != "perm" and f_prefix == prefix and f_tag == "perm" and f_ts <= ts_ms:
                if is_main_turn_boundary:
                    safe_unlink(full)
                    continue
                if is_subagent_stop:
                    prec = read_perm_record(full)
                    if prec is not None and norm_str(prec.get("agentId")) == cur_scope:
                        p_sid = norm_str(prec.get("sessionId"))
                        if (not p_sid or p_sid == cur_sid) and perm_record_ts(prec, f_ts) <= ts_ms:
                            safe_unlink(full)
                            continue
            all_files.append((f_ts, name, full))
            if f_prefix == prefix:
                pane_files.append((f_ts, name, full))
        if len(pane_files) > MAX_EVENTS_PER_PANE:
            pane_files.sort()
            for _, _, full in pane_files[:-MAX_EVENTS_PER_PANE]:
                safe_unlink(full)
        if len(all_files) > MAX_EVENTS_PER_DIR:
            all_files.sort()
            for _, _, full in all_files[:-MAX_EVENTS_PER_DIR]:
                safe_unlink(full)

    if valid_tmux:
        ev_override = os.environ.get("PASEO_MUX_TMUX_EVENTS_DIR", "").strip()
        tmux_ev_dir = os.path.expanduser(ev_override) if ev_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "${TMUX_EVENTS_SUBDIR}")
        record_event(tmux_ev_dir, f"pane-{pane_id[1:]}", "paneId", pane_id)

    if valid_hc:
        ev_override = os.environ.get("PASEO_MUX_HC_EVENTS_DIR", "").strip()
        hc_ev_dir = os.path.expanduser(ev_override) if ev_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "${HC_EVENTS_SUBDIR}")
        safe_addr = hc_id.replace("/", "__")
        record_event(hc_ev_dir, f"addr-{safe_addr}", "address", hc_id)

    if valid_rex:
        ev_override = os.environ.get("PASEO_MUX_REX_EVENTS_DIR", "").strip()
        rex_ev_dir = os.path.expanduser(ev_override) if ev_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "${REX_EVENTS_SUBDIR}")
        safe_block = rex_id[len("block:"):]
        record_event(rex_ev_dir, f"block-{safe_block}", "blockId", rex_id)
else:
    if valid_tmux:
        state_override = os.environ.get("PASEO_MUX_TMUX_STATE_DIR", "").strip()
        tmux_dir = os.path.expanduser(state_override) if state_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "tmux-sessions")
        write_record(tmux_dir, f"pane-{pane_id[1:]}.json", {
            "paneId": pane_id,
            "agent": agent,
            "kind": kind,
            "value": value,
            "pid": os.getppid(),
            "ancestors": ancestors,
            "updatedAt": now_iso,
        })

    if valid_hc:
        hc_override = os.environ.get("PASEO_MUX_HC_STATE_DIR", "").strip()
        hc_dir = os.path.expanduser(hc_override) if hc_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "hc-sessions")
        safe_addr = hc_id.replace("/", "__")
        write_record(hc_dir, f"addr-{safe_addr}.json", {
            "address": hc_id,
            "agent": agent,
            "kind": kind,
            "value": value,
            "pid": os.getppid(),
            "ancestors": ancestors,
            "updatedAt": now_iso,
        })

    if valid_rex:
        rex_override = os.environ.get("PASEO_MUX_REX_STATE_DIR", "").strip()
        rex_dir = os.path.expanduser(rex_override) if rex_override else os.path.join(os.path.expanduser(xdg), "paseo-mux", "rex-sessions")
        safe_block = rex_id[len("block:"):]
        write_record(rex_dir, f"block-{safe_block}.json", {
            "blockId": rex_id,
            "agent": agent,
            "kind": kind,
            "value": value,
            "pid": os.getppid(),
            "ancestors": ancestors,
            "updatedAt": now_iso,
        })
${pythonInvokeSuffix}

noop
`;
}

/** Build the Pi TypeScript extension hook guarded by `HERDR_ENV !== "1"` and `TMUX_PANE`. */
export function buildPiTmuxExtension() {
  return `// ${TMUX_HOOK_MARKER} (pi)
// ${HOOK_PID_ANCESTRY_MARKER}
// Managed by paseo-mux. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
// @ts-nocheck
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveStateDir(envKey, subDir) {
  const override = process.env[envKey]?.trim();
  if (override) return override.startsWith("~/") ? path.join(os.homedir(), override.slice(2)) : override;
  const xdg = process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "paseo-mux", subDir);
}

function writeAtomicJson(dir, filename, payload) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, filename);
  const tmp = \`\${target}.\${process.pid}.tmp\`;
  fs.writeFileSync(tmp, JSON.stringify(payload) + "\\n", { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function reportPiSession(ctx) {
  if (process.env.HERDR_ENV === "1") return;
  const paneId = process.env.TMUX_PANE || process.env.PASEO_MUX_TMUX_PANE || "";
  const hcId = process.env.HC_TERMINAL_ID || "";
  const rexId = process.env.REX_BLOCK || "";
  const validTmux = /^%\\d+$/.test(paneId);
  const validHc = Boolean(hcId && !hcId.includes("..") && !hcId.startsWith("-") && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:\\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/.test(hcId));
  const validRex = Boolean(rexId && rexId.startsWith("block:") && !rexId.includes("..") && /^block:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rexId));
  if (!validTmux && !validHc && !validRex) return;
  const sessionFile = ctx?.sessionManager?.getSessionFile?.();
  const sessionId = ctx?.sessionManager?.getSessionId?.();
  const kind = typeof sessionFile === "string" && path.isAbsolute(sessionFile) ? "path" : "id";
  const value = kind === "path" ? sessionFile : sessionId;
  if (typeof value !== "string" || !value) return;
  const updatedAt = new Date().toISOString();
  // Pi itself (and its parent, for a wrapper that leads the job): the plugin ignores the record once neither is in the foreground.
  const ancestors = [process.pid, process.ppid].filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  try {
    if (validTmux) {
      writeAtomicJson(resolveStateDir("PASEO_MUX_TMUX_STATE_DIR", "tmux-sessions"), \`pane-\${paneId.slice(1)}.json\`, {
        paneId, agent: "pi", kind, value, pid: process.pid, ancestors, updatedAt,
      });
    }
    if (validHc) {
      writeAtomicJson(resolveStateDir("PASEO_MUX_HC_STATE_DIR", "hc-sessions"), \`addr-\${hcId.replace(/\\//g, "__")}.json\`, {
        address: hcId, agent: "pi", kind, value, pid: process.pid, ancestors, updatedAt,
      });
    }
    if (validRex) {
      writeAtomicJson(resolveStateDir("PASEO_MUX_REX_STATE_DIR", "rex-sessions"), \`block-\${rexId.slice("block:".length)}.json\`, {
        blockId: rexId, agent: "pi", kind, value, pid: process.pid, ancestors, updatedAt,
      });
    }
  } catch {
    // Non-fatal: never interrupt Pi.
  }
}

export default function register(pi) {
  if (process.env.HERDR_ENV === "1") return;
  pi.on?.("session_start", (_event, ctx) => reportPiSession(ctx));
  pi.on?.("session_switch", (_event, ctx) => reportPiSession(ctx));
}
`;
}

/**
 * Build the optional Claude Code `statusLine` helper script that passively extracts
 * `rate_limits.{five_hour,seven_day}` from Claude Code's native stdin payload (zero network
 * calls, zero OAuth reads) and atomically caches it at `0600` under
 * `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/claude-quota.json`.
 */
export function buildClaudeStatusLineScript() {
  return `#!/bin/sh
# ${CLAUDE_STATUSLINE_MARKER}
# Managed by paseo-mux. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
set -eu

command -v python3 >/dev/null 2>&1 || exit 0

python3 -c '
import datetime, json, os, sys, tempfile

try:
    payload = json.load(sys.stdin)
except Exception:
    raise SystemExit(0)
if not isinstance(payload, dict):
    raise SystemExit(0)

rl = payload.get("rate_limits")
if not isinstance(rl, dict):
    raise SystemExit(0)

def to_epoch_ms(val):
    if isinstance(val, bool):
        return None
    if isinstance(val, (int, float)) and val > 0:
        return int(val * 1000) if val < 1_000_000_000_000 else int(val)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            n = float(s)
            if n > 0:
                return int(n * 1000) if n < 1_000_000_000_000 else int(n)
        except ValueError:
            pass
        try:
            dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
            ms = int(dt.timestamp() * 1000)
            return ms if ms > 0 else None
        except ValueError:
            return None
    return None

def parse_window(bucket):
    if not isinstance(bucket, dict):
        return None
    pct = bucket.get("used_percentage")
    if pct is None:
        pct = bucket.get("used_percent")
    if isinstance(pct, bool) or not isinstance(pct, (int, float)):
        return None
    clamped = max(0.0, min(100.0, float(pct)))
    used = int(clamped) if clamped.is_integer() else round(clamped, 2)
    out = {"usedPercent": used}
    resets = to_epoch_ms(bucket.get("resets_at"))
    if resets is not None:
        out["resetsAt"] = resets
    return out

five_hour = parse_window(rl.get("five_hour"))
weekly = parse_window(rl.get("seven_day"))
if five_hour is None and weekly is None:
    raise SystemExit(0)

record = {"updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat()}
if five_hour is not None:
    record["fiveHour"] = five_hour
if weekly is not None:
    record["weekly"] = weekly

xdg = os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".local", "state")
state_dir = os.path.join(os.path.expanduser(xdg), "paseo-mux")
if os.path.islink(state_dir):
    raise SystemExit(0)
os.makedirs(state_dir, mode=0o700, exist_ok=True)
target = os.path.join(state_dir, "claude-quota.json")
if os.path.islink(target):
    raise SystemExit(0)

fd, tmp = tempfile.mkstemp(prefix=".claude-quota-", suffix=".tmp", dir=state_dir)
try:
    os.chmod(tmp, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(record) + "\\n")
    os.replace(tmp, target)
except Exception:
    try:
        os.unlink(tmp)
    except OSError:
        pass
' 2>/dev/null || true

exit 0
`;
}

/**
 * @param {string} filePath
 * @param {string} [marker]
 * @returns {boolean}
 */
function isOurs(filePath, marker = TMUX_HOOK_MARKER) {
  return isManagedFile(filePath, marker);
}

/**
 * @param {string} configPath
 * @param {string} scriptPath
 * @returns {boolean}
 */
function hasForeignClaudeStatusLine(configPath, scriptPath) {
  if (isNonRegularPath(configPath)) return true;
  if (!fs.existsSync(configPath)) return false;
  const cfg = readJsonSafe(configPath);
  if (cfg.statusLine === undefined || cfg.statusLine === null) return false;
  return !isManagedClaudeStatusLine(cfg.statusLine, scriptPath);
}

/**
 * @param {string} configPath
 * @param {string} scriptPath
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "preserved-custom" | "unchanged" | "updated"}
 */
function upsertClaudeStatusLineConfig(configPath, scriptPath, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  if (cfg.statusLine !== undefined && cfg.statusLine !== null) {
    if (!isManagedClaudeStatusLine(cfg.statusLine, scriptPath)) return "preserved-custom";
    if (
      typeof cfg.statusLine === "object" &&
      "command" in cfg.statusLine &&
      cfg.statusLine.command === scriptPath
    ) {
      return "unchanged";
    }
  }
  const next = {
    ...cfg,
    statusLine: { type: "command", command: scriptPath },
  };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o600));
  return "updated";
}

/**
 * Upsert one or more hook event registrations for `hookCommand` into a Claude/Codex JSON config in a single atomic
 * write. Preserves all foreign user hooks on the same events and updates an existing managed entry in-place if its
 * `async` flag or `timeout` differs from the desired spec.
 * @param {string} configPath
 * @param {string} hookCommand
 * @param {readonly ClaudeLikeHookSpec[]} eventSpecs
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "unchanged" | "updated"}
 */
export function upsertClaudeLikeHookConfig(configPath, hookCommand, eventSpecs, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  /** @type {Record<string, unknown>} */
  const hooks =
    cfg.hooks && typeof cfg.hooks === "object" && !Array.isArray(cfg.hooks)
      ? { .../** @type {Record<string, unknown>} */ (cfg.hooks) }
      : {};

  let changed = false;
  for (const spec of eventSpecs) {
    const wantAsync = Boolean(spec.async);
    const wantTimeout =
      typeof spec.timeout === "number" && Number.isFinite(spec.timeout) && spec.timeout > 0 ? spec.timeout : undefined;
    /** @type {unknown[]} */
    const rawList = Array.isArray(hooks[spec.eventKey]) ? /** @type {unknown[]} */ (hooks[spec.eventKey]) : [];
    let found = false;
    const nextList = rawList.map((entry) => {
      if (!entry || typeof entry !== "object" || !Array.isArray(/** @type {{ hooks?: unknown }} */ (entry).hooks)) {
        return entry;
      }
      const entryObj = /** @type {Record<string, unknown> & { hooks: unknown[] }} */ (entry);
      let entryChanged = false;
      const nextEntryHooks = entryObj.hooks.map((/** @type {unknown} */ h) => {
        if (!h || typeof h !== "object" || /** @type {{ command?: unknown }} */ (h).command !== hookCommand) return h;
        found = true;
        const hObj = /** @type {Record<string, unknown>} */ (h);
        const asyncMatches = wantAsync ? hObj.async === true : !Object.hasOwn(hObj, "async");
        const timeoutMatches = wantTimeout !== undefined ? hObj.timeout === wantTimeout : !Object.hasOwn(hObj, "timeout");
        if (asyncMatches && timeoutMatches) return h;
        entryChanged = true;
        const copy = { ...hObj };
        if (wantAsync) copy.async = true;
        else delete copy.async;
        if (wantTimeout !== undefined) copy.timeout = wantTimeout;
        else delete copy.timeout;
        return copy;
      });
      if (!entryChanged) return entry;
      changed = true;
      return { ...entryObj, hooks: nextEntryHooks };
    });

    if (!found) {
      changed = true;
      const hookEntry = {
        type: "command",
        command: hookCommand,
        ...(wantAsync ? { async: true } : {}),
        ...(wantTimeout !== undefined ? { timeout: wantTimeout } : {}),
      };
      nextList.push({
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [hookEntry],
      });
    }
    hooks[spec.eventKey] = nextList;
  }

  if (!changed) return "unchanged";
  const next = { ...cfg, hooks };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

/**
 * Build the Antigravity CLI (`agy`) `hooks.json` entry under `LEGACY_HOOKS_ENTRY` (`"paseo-mux-tmux"`).
 * `SessionStart` and `PreInvocation` take flat handler arrays (never matcher groups).
 * @param {string} hookCommand
 */
function buildAgyHookEntry(hookCommand) {
  const handler = { type: "command", command: hookCommand, timeout: AGY_HOOK_TIMEOUT_SEC };
  return {
    SessionStart: [{ ...handler }],
    PreInvocation: [{ ...handler }],
  };
}

/**
 * @param {unknown} actual
 * @param {string} hookCommand
 * @returns {boolean}
 */
function isDesiredAgyHookEntry(actual, hookCommand) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) return false;
  const obj = /** @type {Record<string, unknown>} */ (actual);
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !Object.hasOwn(obj, "SessionStart") || !Object.hasOwn(obj, "PreInvocation")) return false;
  for (const key of ["SessionStart", "PreInvocation"]) {
    const list = obj[key];
    if (!Array.isArray(list) || list.length !== 1) return false;
    const item = list[0];
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const h = /** @type {Record<string, unknown>} */ (item);
    const hKeys = Object.keys(h);
    if (
      hKeys.length !== 3 ||
      h.type !== "command" ||
      h.command !== hookCommand ||
      h.timeout !== AGY_HOOK_TIMEOUT_SEC
    ) {
      return false;
    }
  }
  return true;
}

/**
 * @param {string} configPath
 * @param {string} hookCommand
 * @param {boolean} dryRun
 * @returns {"skipped-symlink" | "unchanged" | "updated"}
 */
export function upsertAgyHookConfig(configPath, hookCommand, dryRun) {
  if (isNonRegularPath(configPath)) return "skipped-symlink";
  const cfg = readJsonSafe(configPath);
  const existing = cfg["paseo-mux-tmux"];
  if (isDesiredAgyHookEntry(existing, hookCommand)) {
    return "unchanged";
  }
  const desired = buildAgyHookEntry(hookCommand);
  const next = { ...cfg, "paseo-mux-tmux": desired };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

/**
 * @param {Readonly<Record<string, string | undefined>>} env
 * @param {string} home
 * @param {{ claudeVersion?: string | Semver | null; skipVersionDetect?: boolean }} [options]
 * @returns {HookTarget[]}
 */
export function planTargets(env, home, options = {}) {
  const claudeDir = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"), home);
  const codexDir = resolveDir(env.CODEX_HOME, path.join(home, ".codex"), home);
  const agyDir = resolveDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, path.join(home, ".gemini", "config"), home);
  const piDir = resolveDir(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent"), home);
  const claudeVersion =
    options.claudeVersion !== undefined
      ? typeof options.claudeVersion === "string"
        ? parseClaudeSemver(options.claudeVersion)
        : options.claudeVersion
      : options.skipVersionDetect
        ? null
        : detectClaudeVersion(env);
  const claudeSelection = selectClaudeHookEvents(claudeVersion);
  return [
    {
      id: "claude",
      dir: claudeDir,
      hookFile: path.join(claudeDir, "hooks", HOOK_SCRIPT_NAME),
      statusLineFile: path.join(claudeDir, "hooks", CLAUDE_STATUSLINE_SCRIPT_NAME),
      statusLineScript: buildClaudeStatusLineScript(),
      configFile: path.join(claudeDir, "settings.json"),
      kind: "claude-settings",
      eventKey: "SessionStart",
      matcher: "startup|resume|clear|compact|fork",
      eventSpecs: claudeSelection.registered,
      uninstallEventKeys: CLAUDE_HOOK_EVENT_KEYS,
      claudeVersion,
      skippedEvents: claudeSelection.skipped,
      script: buildShellHookScript({ agent: "claude", idFields: ["session_id"], pathFields: ["transcript_path"] }),
    },
    {
      id: "codex",
      dir: codexDir,
      hookFile: path.join(codexDir, "hooks", HOOK_SCRIPT_NAME),
      configFile: path.join(codexDir, "hooks.json"),
      kind: "codex-hooks",
      eventKey: "SessionStart",
      matcher: undefined,
      eventSpecs: [{ eventKey: "SessionStart" }],
      uninstallEventKeys: ["SessionStart"],
      script: buildShellHookScript({ agent: "codex", idFields: ["session_id"], pathFields: ["transcript_path"] }),
    },
    {
      id: "antigravity-cli",
      dir: agyDir,
      hookFile: path.join(agyDir, "hooks", HOOK_SCRIPT_NAME),
      configFile: path.join(agyDir, "hooks.json"),
      kind: "agy-hooks",
      script: buildShellHookScript({
        agent: "agy",
        idFields: ["conversationId", "conversation_id"],
        pathFields: ["transcriptPath", "transcript_path"],
        emitEmptyJson: true,
      }),
    },
    {
      id: "pi",
      dir: piDir,
      hookFile: path.join(piDir, "extensions", PI_HOOK_EXT_NAME),
      configFile: null,
      kind: "pi-extension",
      script: buildPiTmuxExtension(),
    },
  ];
}

/**
 * @param {readonly string[]} argv
 * @param {Readonly<Record<string, string | undefined>>} [env]
 * @param {string} [home]
 * @param {{ stateCleanupScope?: "hooks" | "all"; claudeVersion?: string | Semver | null }} [options]
 * @returns {number}
 */
export function main(argv, env = process.env, home = os.homedir(), options = {}) {
  const stateCleanupScope = options.stateCleanupScope ?? "hooks";
  if (stateCleanupScope !== "hooks" && stateCleanupScope !== "all") {
    throw new RangeError(`Unknown stateCleanupScope: ${String(stateCleanupScope)}`);
  }
  const known = new Set(["--optional", "--dry-run", "--uninstall", "--status", "--force"]);
  const unknown = argv.find((arg) => !known.has(arg));
  if (unknown !== undefined) {
    console.error(`Unknown argument: ${unknown}. Usage: install-tmux-hooks [--optional] [--dry-run] [--uninstall] [--status] [--force]`);
    return 1;
  }

  const dryRun = argv.includes("--dry-run");
  const uninstall = argv.includes("--uninstall");
  const statusOnly = argv.includes("--status");
  const force = argv.includes("--force");
  const optional = argv.includes("--optional");
  const targets = planTargets(env, home, {
    ...(options.claudeVersion !== undefined ? { claudeVersion: options.claudeVersion } : {}),
    ...(uninstall || statusOnly ? { skipVersionDetect: true } : {}),
  });

  if (statusOnly) {
    const summary = targets.map((t) => ({
      target: t.id,
      dirExists: fs.existsSync(t.dir),
      installed: isOurs(t.hookFile),
      hookFile: t.hookFile,
      ...(t.statusLineFile
        ? {
            statusLineInstalled: isOurs(t.statusLineFile, CLAUDE_STATUSLINE_MARKER),
            statusLineFile: t.statusLineFile,
          }
        : {}),
    }));
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  }

  for (const target of targets) {
    try {
      if (uninstall) {
        if (target.configFile) {
          if (target.kind === "agy-hooks") {
            const res = removeAgyHookConfig(target.configFile, { dryRun });
            if (res === "skipped-symlink") console.log(`skipped symlinked config: ${target.configFile}`);
          } else {
            const hookRes = removeClaudeLikeHookConfig(target.configFile, target.hookFile, target.uninstallEventKeys, {
              dryRun,
              removeIfEmpty: target.kind === "codex-hooks",
            });
            if (hookRes === "skipped-symlink") {
              console.log(`skipped symlinked config: ${target.configFile}`);
            } else if (target.statusLineFile) {
              removeClaudeStatusLineConfig(target.configFile, target.statusLineFile, { dryRun });
            }
          }
        }
        /**
         * @param {string} filePath
         * @param {string} marker
         * @returns {void}
         */
        const removeHookArtifact = (filePath, marker) => {
          let stat;
          try {
            stat = fs.lstatSync(filePath);
          } catch {
            return;
          }
          if (!stat.isFile()) {
            console.log(`skipped non-regular file: ${filePath}`);
            return;
          }
          if (!isOurs(filePath, marker) && !force) {
            console.log(`skipped foreign file: ${filePath}`);
            return;
          }
          if (!dryRun) {
            fs.rmSync(filePath);
            tryRmdirIfEmpty(path.dirname(filePath));
          }
          console.log(`${dryRun ? "[dry-run] would remove" : "removed"}: ${filePath}`);
        };
        removeHookArtifact(target.hookFile, TMUX_HOOK_MARKER);
        if (target.statusLineFile) {
          removeHookArtifact(target.statusLineFile, CLAUDE_STATUSLINE_MARKER);
        }
        continue;
      }

      if (!fs.existsSync(target.dir)) {
        console.log(`skipped ${target.id}: profile dir absent (${target.dir})`);
        continue;
      }
      if (fs.existsSync(target.hookFile) && !isOurs(target.hookFile) && !force) {
        console.log(`skipped ${target.id}: foreign file occupies ${target.hookFile}`);
        continue;
      }

      const mode = target.kind === "pi-extension" ? 0o644 : 0o755;
      if (!dryRun) writeAtomic(target.hookFile, target.script, mode);
      let configNote = "";
      if (target.configFile) {
        const res =
          target.kind === "agy-hooks"
            ? upsertAgyHookConfig(target.configFile, target.hookFile, dryRun)
            : upsertClaudeLikeHookConfig(target.configFile, target.hookFile, target.eventSpecs, dryRun);
        configNote = ` (${path.basename(target.configFile)}: ${res})`;
      }
      console.log(`${dryRun ? "[dry-run] would install" : "installed"} ${target.id}: ${target.hookFile}${configNote}`);
      if (target.kind === "claude-settings" && target.skippedEvents.length > 0) {
        const verLabel = target.claudeVersion
          ? `${target.claudeVersion.major}.${target.claudeVersion.minor}.${target.claudeVersion.patch}`
          : "unknown";
        const skippedSummary = target.skippedEvents.map((s) => `${s.eventKey} (>=${s.minVersion})`).join(", ");
        console.log(`note ${target.id} (version ${verLabel}): skipped unsupported hook events: ${skippedSummary}`);
      }

      if (target.statusLineFile && target.statusLineScript && target.configFile) {
        if (hasForeignClaudeStatusLine(target.configFile, target.statusLineFile)) {
          console.log(`skipped ${target.id} statusLine: custom user statusLine already configured`);
        } else if (
          fs.existsSync(target.statusLineFile) &&
          !isOurs(target.statusLineFile, CLAUDE_STATUSLINE_MARKER) &&
          !force
        ) {
          console.log(`skipped ${target.id} statusLine: foreign file occupies ${target.statusLineFile}`);
        } else {
          if (!dryRun) writeAtomic(target.statusLineFile, target.statusLineScript, 0o755);
          const slRes = upsertClaudeStatusLineConfig(target.configFile, target.statusLineFile, dryRun);
          console.log(
            `${dryRun ? "[dry-run] would install" : "installed"} ${target.id} statusLine: ${target.statusLineFile} (${path.basename(target.configFile)}: ${slRes})`,
          );
        }
      }
    } catch (error) {
      if (optional) {
        console.error(`skipped ${target.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      throw error;
    }
  }
  if (uninstall) {
    cleanupStateDirs({ env, home, dryRun, scope: stateCleanupScope, log: (msg) => console.log(msg) });
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2), process.env, os.homedir()));
}
