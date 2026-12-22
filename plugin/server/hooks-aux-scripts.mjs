import {
  CLAUDE_STATUSLINE_MARKER,
  HOOK_PID_ANCESTRY_MARKER,
  TMUX_HOOK_MARKER,
} from "./hooks-shell-script.mjs";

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
 *
 * With `--chain <command>` (a user's own statusLine, see `statusline-chain.mjs`) it then runs that
 * command through `/bin/sh -c` with the same stdin; its output and exit code are the statusLine's.
 */
export function buildClaudeStatusLineScript() {
  return `#!/bin/sh
# ${CLAUDE_STATUSLINE_MARKER}
# Managed by paseo-mux. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
# Usage: paseo-mux-claude-statusline.sh [--chain <your statusLine command>]
set -u

# Keep stdin byte for byte: the sentinel stops command substitution from dropping trailing newlines.
payload=$(cat; printf x)
payload=\${payload%x}

if command -v python3 >/dev/null 2>&1; then
printf '%s' "$payload" | python3 -c '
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
' >/dev/null 2>&1 || true
fi

if [ "\${1-}" = "--chain" ] && [ -n "\${2-}" ]; then
  printf '%s' "$payload" | /bin/sh -c "$2"
  exit $?
fi
exit 0
`;
}
