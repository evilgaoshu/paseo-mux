import {
  HC_EVENTS_SUBDIR,
  HOOK_DECISION_SOCKET_NAME,
  HOOK_DECISION_SOCKET_SUBDIR,
  REX_EVENTS_SUBDIR,
  TMUX_EVENTS_SUBDIR,
} from "./uninstall-cleanup-core.mjs";
import { buildAgyShFastExitBlock } from "./hooks-agy-fast-exit.mjs";

export const TMUX_HOOK_MARKER = "paseo-mux tmux session hook";
/** Marks hooks whose records carry `ancestors`; the plugin reports hooks without it as outdated. */
export const HOOK_PID_ANCESTRY_MARKER = "paseo-mux hook records pid ancestry";
/** Marks Claude Code hooks that also record async lifecycle events; older Claude hooks report as outdated. */
export const HOOK_EVENTS_MARKER = "paseo-mux hook records lifecycle events";
/** Marks Claude Code hooks that support synchronous permission decisions over the local Unix decision socket. */
export const HOOK_APPROVAL_DECISION_MARKER = "paseo-mux hook supports permission decisions";
export const CLAUDE_STATUSLINE_MARKER = "paseo-mux claude statusline hook";
export const PI_HOOK_EXT_NAME = "paseo-mux-tmux-session.ts";

/**
 * Build a POSIX shell hook script guarded by `HERDR_ENV != 1` and `TMUX_PANE` / `HC_TERMINAL_ID` / `REX_BLOCK` presence.
 * @param {{
 *   agent: string;
 *   idFields: readonly string[];
 *   pathFields?: readonly string[];
 *   emitEmptyJson?: boolean;
 *   permissionDecisions?: boolean;
 * }} options
 * @returns {string}
 */
export function buildShellHookScript({
  agent,
  idFields,
  pathFields = [],
  emitEmptyJson = false,
  permissionDecisions = false,
}) {
  const exitHelper = emitEmptyJson ? "printf '{}\\n'\n  exit 0" : "exit 0";
  const idList = JSON.stringify(idFields);
  const pathList = JSON.stringify(pathFields);
  const enablePermissionDecisions = agent === "claude" && Boolean(permissionDecisions);
  const eventsMarkerLine =
    agent === "claude"
      ? enablePermissionDecisions
        ? `# ${HOOK_EVENTS_MARKER}\n# ${HOOK_APPROVAL_DECISION_MARKER}\n`
        : `# ${HOOK_EVENTS_MARKER}\n`
      : "";
  const permissionDecisionCallBlock =
    agent === "claude" && !enablePermissionDecisions
      ? ""
      : `    tool_name_val = base_event.get("toolName")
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

`;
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
        if "toolName" in base_event and "tool_input" in payload and payload["tool_input"] is not None:
            def canonicalize_tool_input(obj):
                if isinstance(obj, bool) or obj is None or isinstance(obj, str):
                    return obj
                if isinstance(obj, float):
                    if obj != obj or abs(obj) == float("inf"):
                        return None
                    if obj == 0.0:
                        return 0
                    return int(obj) if (obj.is_integer() and abs(obj) < 1e21) else obj
                if isinstance(obj, int):
                    return obj
                if isinstance(obj, list):
                    return [canonicalize_tool_input(v) for v in obj]
                if isinstance(obj, dict):
                    return {str(k): canonicalize_tool_input(v) for k, v in sorted(obj.items(), key=lambda kv: str(kv[0]))}
                return str(obj)
            try:
                canon_ti = json.dumps(canonicalize_tool_input(payload["tool_input"]), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                digest_src = "\\x00".join(["v1", value, base_event["toolName"], canon_ti]).encode("utf-8")
                base_event["toolInputHash"] = hashlib.sha256(digest_src).hexdigest()[:32]
            except Exception:
                pass
    if event_name in ("PostToolUse", "PostToolUseFailure"):
        tid = payload.get("tool_use_id")
        if isinstance(tid, str) and tid.strip():
            base_event["toolUseId"] = tid.strip()[:128]
    # Data minimization: ONLY PermissionRequest may store tool_input; PostToolUse/PostToolUseFailure store at most a session-salted toolInputHash; never store prompt, tool_response, error, or last_assistant_message.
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

${permissionDecisionCallBlock}    tag = "perm" if event_name == "PermissionRequest" else "ev"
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

    TOOL_INPUT_HASH_RE = re.compile(r"^[0-9a-f]{32}$")

    def norm_hash(val):
        return val if isinstance(val, str) and TOOL_INPUT_HASH_RE.match(val) else ""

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
        cur_hash = norm_hash(base_event.get("toolInputHash"))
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
                scoped_perms.append((p_ts, name, full, norm_str(prec.get("toolName")), norm_hash(prec.get("toolInputHash"))))
            scoped_perms.sort(key=lambda item: (item[0], item[1]))
            pruned = False
            if cur_hash:
                for _, _, full, p_tool, p_hash in scoped_perms:
                    if ((not cur_tool) or (not p_tool) or (p_tool == cur_tool)) and p_hash == cur_hash:
                        if safe_unlink(full):
                            rec["prunedPerm"] = True
                            pruned = True
                            break
            if not pruned:
                for _, _, full, p_tool, p_hash in scoped_perms:
                    if (not cur_tool) or (not p_tool) or (p_tool == cur_tool):
                        if cur_hash and p_hash and p_hash != cur_hash:
                            continue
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
