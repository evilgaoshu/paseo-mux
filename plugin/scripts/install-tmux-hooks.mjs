#!/usr/bin/env node
// Optional installer for lightweight tmux session-reporting hooks (Claude Code, Codex, Antigravity CLI, Pi).
// Every installed hook exits immediately (no-op) when HERDR_ENV=1 or TMUX_PANE is unset, so it never
// interferes with Herdr sessions or plain non-tmux terminals.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

export const TMUX_HOOK_MARKER = "paseo4herdr tmux session hook";
export const HOOK_SCRIPT_NAME = "paseo4herdr-tmux-session.sh";
export const CLAUDE_STATUSLINE_MARKER = "paseo4herdr claude statusline hook";
export const CLAUDE_STATUSLINE_SCRIPT_NAME = "paseo4herdr-claude-statusline.sh";
export const PI_HOOK_EXT_NAME = "paseo4herdr-tmux-session.ts";

function expandTilde(value, home) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function resolveDir(configured, fallback, home) {
  const trimmed = typeof configured === "string" ? configured.trim() : "";
  return trimmed ? path.resolve(home, expandTilde(trimmed, home)) : fallback;
}

function existingMode(target, fallback) {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isFile()) return stat.mode & 0o777;
  } catch {
    // Target does not exist yet.
  }
  return fallback;
}

function writeAtomic(target, content, mode = 0o644) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: "wx", mode });
    fs.renameSync(tmp, target);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function tryRmdirIfEmpty(dirPath) {
  try {
    fs.rmdirSync(dirPath);
  } catch {
    // Ignore ENOENT, ENOTEMPTY, EACCES, etc.
  }
}

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

/** Build a POSIX shell hook script guarded by `HERDR_ENV != 1` and `TMUX_PANE` / `HC_TERMINAL_ID` / `REX_BLOCK` presence. */
export function buildShellHookScript({ agent, idFields, pathFields = [], emitEmptyJson = false }) {
  const exitHelper = emitEmptyJson ? "printf '{}\\n'\n  exit 0" : "exit 0";
  const idList = JSON.stringify(idFields);
  const pathList = JSON.stringify(pathFields);
  return `#!/bin/sh
# ${TMUX_HOOK_MARKER} (${agent})
# Managed by paseo4herdr. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
set -eu

noop() {
  ${exitHelper}
}

[ "\${HERDR_ENV:-}" != "1" ] || noop
PANE_ID="\${TMUX_PANE:-\${PASEO4HERDR_TMUX_PANE:-}}"
HC_ID="\${HC_TERMINAL_ID:-}"
REX_ID="\${REX_BLOCK:-}"
[ -n "$PANE_ID" ] || [ -n "$HC_ID" ] || [ -n "$REX_ID" ] || noop
command -v python3 >/dev/null 2>&1 || noop

python3 -c '
import datetime, json, os, re, sys, tempfile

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

# Ignore Claude Code subagents that carry agent_id.
if agent == "claude" and payload.get("agent_id"):
    raise SystemExit(0)

def pick(keys):
    for k in keys:
        v = payload.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return None

value = pick(id_fields)
kind = "id"
if not value:
    value = pick(path_fields)
    kind = "path"
if not value:
    raise SystemExit(0)

now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
xdg = os.environ.get("XDG_STATE_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".local", "state")

def write_record(state_dir, filename, record):
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    target = os.path.join(state_dir, filename)
    fd, tmp = tempfile.mkstemp(prefix=".rec-", suffix=".tmp", dir=state_dir)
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

if valid_tmux:
    state_override = os.environ.get("PASEO4HERDR_TMUX_STATE_DIR", "").strip()
    tmux_dir = os.path.expanduser(state_override) if state_override else os.path.join(os.path.expanduser(xdg), "paseo4herdr", "tmux-sessions")
    write_record(tmux_dir, f"pane-{pane_id[1:]}.json", {
        "paneId": pane_id,
        "agent": agent,
        "kind": kind,
        "value": value,
        "pid": os.getppid(),
        "updatedAt": now_iso,
    })

if valid_hc:
    hc_override = os.environ.get("PASEO4HERDR_HC_STATE_DIR", "").strip()
    hc_dir = os.path.expanduser(hc_override) if hc_override else os.path.join(os.path.expanduser(xdg), "paseo4herdr", "hc-sessions")
    safe_addr = hc_id.replace("/", "__")
    write_record(hc_dir, f"addr-{safe_addr}.json", {
        "address": hc_id,
        "agent": agent,
        "kind": kind,
        "value": value,
        "pid": os.getppid(),
        "updatedAt": now_iso,
    })

if valid_rex:
    rex_override = os.environ.get("PASEO4HERDR_REX_STATE_DIR", "").strip()
    rex_dir = os.path.expanduser(rex_override) if rex_override else os.path.join(os.path.expanduser(xdg), "paseo4herdr", "rex-sessions")
    safe_block = rex_id[len("block:"):]
    write_record(rex_dir, f"block-{safe_block}.json", {
        "blockId": rex_id,
        "agent": agent,
        "kind": kind,
        "value": value,
        "pid": os.getppid(),
        "updatedAt": now_iso,
    })
' "$PANE_ID" "$HC_ID" "$REX_ID" ${JSON.stringify(agent)} '${idList}' '${pathList}' 2>/dev/null || true

noop
`;
}

/** Build the Pi TypeScript extension hook guarded by `HERDR_ENV !== "1"` and `TMUX_PANE`. */
export function buildPiTmuxExtension() {
  return `// ${TMUX_HOOK_MARKER} (pi)
// Managed by paseo4herdr. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
// @ts-nocheck
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveStateDir(envKey, subDir) {
  const override = process.env[envKey]?.trim();
  if (override) return override.startsWith("~/") ? path.join(os.homedir(), override.slice(2)) : override;
  const xdg = process.env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "paseo4herdr", subDir);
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
  const paneId = process.env.TMUX_PANE || process.env.PASEO4HERDR_TMUX_PANE || "";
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
  try {
    if (validTmux) {
      writeAtomicJson(resolveStateDir("PASEO4HERDR_TMUX_STATE_DIR", "tmux-sessions"), \`pane-\${paneId.slice(1)}.json\`, {
        paneId, agent: "pi", kind, value, pid: process.pid, updatedAt,
      });
    }
    if (validHc) {
      writeAtomicJson(resolveStateDir("PASEO4HERDR_HC_STATE_DIR", "hc-sessions"), \`addr-\${hcId.replace(/\\//g, "__")}.json\`, {
        address: hcId, agent: "pi", kind, value, pid: process.pid, updatedAt,
      });
    }
    if (validRex) {
      writeAtomicJson(resolveStateDir("PASEO4HERDR_REX_STATE_DIR", "rex-sessions"), \`block-\${rexId.slice("block:".length)}.json\`, {
        blockId: rexId, agent: "pi", kind, value, pid: process.pid, updatedAt,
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
 * `${XDG_STATE_HOME:-~/.local/state}/paseo4herdr/claude-quota.json`.
 */
export function buildClaudeStatusLineScript() {
  return `#!/bin/sh
# ${CLAUDE_STATUSLINE_MARKER}
# Managed by paseo4herdr. Safe to remove with: node scripts/install-tmux-hooks.mjs --uninstall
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
state_dir = os.path.join(os.path.expanduser(xdg), "paseo4herdr")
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

function isOurs(filePath, marker = TMUX_HOOK_MARKER) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return false;
    return fs.readFileSync(filePath, "utf8").includes(marker);
  } catch {
    return false;
  }
}

function isOurClaudeStatusLine(statusLine, scriptPath) {
  if (!statusLine || typeof statusLine !== "object" || Array.isArray(statusLine)) return false;
  if (statusLine.type !== "command" || typeof statusLine.command !== "string") return false;
  const cmd = statusLine.command.trim();
  return cmd === scriptPath || cmd.endsWith(`/${CLAUDE_STATUSLINE_SCRIPT_NAME}`);
}

function hasForeignClaudeStatusLine(configPath, scriptPath) {
  if (!fs.existsSync(configPath)) return false;
  const cfg = readJsonSafe(configPath);
  if (cfg.statusLine === undefined || cfg.statusLine === null) return false;
  return !isOurClaudeStatusLine(cfg.statusLine, scriptPath);
}

function upsertClaudeStatusLineConfig(configPath, scriptPath, dryRun) {
  const cfg = readJsonSafe(configPath);
  if (cfg.statusLine !== undefined && cfg.statusLine !== null) {
    if (!isOurClaudeStatusLine(cfg.statusLine, scriptPath)) return "preserved-custom";
    if (cfg.statusLine.command === scriptPath) return "unchanged";
  }
  const next = {
    ...cfg,
    statusLine: { type: "command", command: scriptPath },
  };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o600));
  return "updated";
}

function removeClaudeStatusLineConfig(configPath, scriptPath, dryRun) {
  if (!fs.existsSync(configPath)) return "absent";
  const cfg = readJsonSafe(configPath);
  if (!isOurClaudeStatusLine(cfg.statusLine, scriptPath)) return "unchanged";
  const next = { ...cfg };
  delete next.statusLine;
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o600));
  return "removed";
}

function upsertClaudeLikeHookConfig(configPath, hookCommand, eventKey, matcher, dryRun) {
  const cfg = readJsonSafe(configPath);
  const hooks = cfg.hooks && typeof cfg.hooks === "object" && !Array.isArray(cfg.hooks) ? { ...cfg.hooks } : {};
  const list = Array.isArray(hooks[eventKey]) ? [...hooks[eventKey]] : [];

  const alreadyPresent = list.some(
    (entry) =>
      entry &&
      typeof entry === "object" &&
      Array.isArray(entry.hooks) &&
      entry.hooks.some((h) => h && typeof h === "object" && h.command === hookCommand),
  );
  if (alreadyPresent) return "unchanged";

  list.push({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: "command", command: hookCommand }],
  });
  hooks[eventKey] = list;
  const next = { ...cfg, hooks };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

function removeClaudeLikeHookConfig(configPath, hookCommand, eventKey, dryRun, removeIfEmpty = false) {
  if (!fs.existsSync(configPath)) return "absent";
  const cfg = readJsonSafe(configPath);
  if (!cfg.hooks || typeof cfg.hooks !== "object" || !Array.isArray(cfg.hooks[eventKey])) return "unchanged";
  const before = cfg.hooks[eventKey];
  let changed = false;
  const after = [];
  for (const entry of before) {
    if (entry && typeof entry === "object" && Array.isArray(entry.hooks)) {
      const filteredHooks = entry.hooks.filter(
        (h) => !(h && typeof h === "object" && h.command === hookCommand),
      );
      if (filteredHooks.length !== entry.hooks.length) {
        changed = true;
        if (filteredHooks.length > 0) {
          after.push({ ...entry, hooks: filteredHooks });
        }
        continue;
      }
    }
    after.push(entry);
  }
  if (!changed) return "unchanged";
  const nextHooks = { ...cfg.hooks };
  if (after.length > 0) nextHooks[eventKey] = after;
  else delete nextHooks[eventKey];
  const next = { ...cfg };
  if (Object.keys(nextHooks).length > 0) next.hooks = nextHooks;
  else delete next.hooks;
  if (!dryRun) {
    if (removeIfEmpty && Object.keys(next).length === 0) {
      fs.rmSync(configPath, { force: true });
    } else {
      writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
    }
  }
  return "removed";
}

function upsertAgyHookConfig(configPath, hookCommand, dryRun) {
  const cfg = readJsonSafe(configPath);
  const existing = cfg["paseo4herdr-tmux"];
  const desired = {
    event: "PreInvocation",
    command: hookCommand,
  };
  if (existing && typeof existing === "object" && existing.command === desired.command && existing.event === desired.event) {
    return "unchanged";
  }
  const next = { ...cfg, "paseo4herdr-tmux": desired };
  if (!dryRun) writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
  return "updated";
}

function removeAgyHookConfig(configPath, dryRun) {
  if (!fs.existsSync(configPath)) return "absent";
  const cfg = readJsonSafe(configPath);
  if (!Object.hasOwn(cfg, "paseo4herdr-tmux")) return "unchanged";
  const next = { ...cfg };
  delete next["paseo4herdr-tmux"];
  if (!dryRun) {
    if (Object.keys(next).length === 0) {
      fs.rmSync(configPath, { force: true });
    } else {
      writeAtomic(configPath, JSON.stringify(next, null, 2) + "\n", existingMode(configPath, 0o644));
    }
  }
  return "removed";
}

function cleanupStateDirs(env, home, dryRun) {
  const xdg = resolveDir(env.XDG_STATE_HOME, path.join(home, ".local", "state"), home);
  const baseDir = path.join(xdg, "paseo4herdr");
  const candidates = new Set([
    path.join(baseDir, "hc-sessions"),
    path.join(baseDir, "tmux-sessions"),
    path.join(baseDir, "rex-sessions"),
    path.join(baseDir, "hooks"),
  ]);
  for (const key of ["PASEO4HERDR_HC_STATE_DIR", "PASEO4HERDR_TMUX_STATE_DIR", "PASEO4HERDR_REX_STATE_DIR"]) {
    const configured = env[key];
    if (typeof configured === "string" && configured.trim()) {
      candidates.add(path.resolve(home, expandTilde(configured.trim(), home)));
    }
  }
  for (const dirPath of candidates) {
    let stat;
    try {
      stat = fs.lstatSync(dirPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) {
      console.log(`skipped non-directory state path: ${dirPath}`);
      continue;
    }
    if (!dryRun) fs.rmSync(dirPath, { recursive: true, force: true });
    console.log(`${dryRun ? "[dry-run] would remove state dir" : "removed state dir"}: ${dirPath}`);
  }
  for (const stateFile of [path.join(baseDir, "claude-quota.json")]) {
    let stat;
    try {
      stat = fs.lstatSync(stateFile);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      console.log(`skipped non-file state path: ${stateFile}`);
      continue;
    }
    if (!dryRun) fs.rmSync(stateFile, { force: true });
    console.log(`${dryRun ? "[dry-run] would remove state file" : "removed state file"}: ${stateFile}`);
  }
  if (!dryRun) tryRmdirIfEmpty(baseDir);
}

export function planTargets(env, home) {
  const claudeDir = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"), home);
  const codexDir = resolveDir(env.CODEX_HOME, path.join(home, ".codex"), home);
  const agyDir = resolveDir(env.ANTIGRAVITY_CLI_CONFIG_DIR, path.join(home, ".gemini", "config"), home);
  const piDir = resolveDir(env.PI_CODING_AGENT_DIR, path.join(home, ".pi", "agent"), home);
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

export function main(argv, env = process.env, home = os.homedir()) {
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
  const targets = planTargets(env, home);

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
          if (target.kind === "agy-hooks") removeAgyHookConfig(target.configFile, dryRun);
          else {
            removeClaudeLikeHookConfig(
              target.configFile,
              target.hookFile,
              target.eventKey,
              dryRun,
              target.kind === "codex-hooks",
            );
            if (target.statusLineFile) {
              removeClaudeStatusLineConfig(target.configFile, target.statusLineFile, dryRun);
            }
          }
        }
        if (fs.existsSync(target.hookFile)) {
          if (!isOurs(target.hookFile) && !force) {
            console.log(`skipped foreign file: ${target.hookFile}`);
          } else {
            if (!dryRun) {
              fs.rmSync(target.hookFile);
              tryRmdirIfEmpty(path.dirname(target.hookFile));
            }
            console.log(`${dryRun ? "[dry-run] would remove" : "removed"}: ${target.hookFile}`);
          }
        }
        if (target.statusLineFile && fs.existsSync(target.statusLineFile)) {
          if (!isOurs(target.statusLineFile, CLAUDE_STATUSLINE_MARKER) && !force) {
            console.log(`skipped foreign file: ${target.statusLineFile}`);
          } else {
            if (!dryRun) {
              fs.rmSync(target.statusLineFile);
              tryRmdirIfEmpty(path.dirname(target.statusLineFile));
            }
            console.log(`${dryRun ? "[dry-run] would remove" : "removed"}: ${target.statusLineFile}`);
          }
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
            : upsertClaudeLikeHookConfig(target.configFile, target.hookFile, target.eventKey, target.matcher, dryRun);
        configNote = ` (${path.basename(target.configFile)}: ${res})`;
      }
      console.log(`${dryRun ? "[dry-run] would install" : "installed"} ${target.id}: ${target.hookFile}${configNote}`);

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
    cleanupStateDirs(env, home, dryRun);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exit(main(process.argv.slice(2), process.env, os.homedir()));
}
