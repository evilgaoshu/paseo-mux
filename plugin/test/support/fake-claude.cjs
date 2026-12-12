const { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join, resolve } = require("node:path");

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write("2.1.999-fake-e2e (Claude Code)\n");
  process.exit(0);
}

/**
 * Deterministic fake Claude Code CLI for isolated `test:e2e:daemon` lifecycle tests.
 *
 * - Makes ZERO network / LLM calls.
 * - Writes genuine Claude PID session records (`<claudeConfigDir>/sessions/<pid>.json`) and JSONL
 *   transcripts (`<claudeConfigDir>/projects/<encodedCwd>/<sessionId>.jsonl`) compatible with
 *   `claudeAdapter` (`plugin/server/harness/claude/*`).
 * - Renders Claude's framed input box (`───` / `❯ <draft>` / `───` / `? for shortcuts`) so tmux
 *   screen-status detection and guarded split-paste prompt verification work end-to-end.
 * - Emits OSC 7501 (`\x1b]7501;app=claude:state=<idle|working>\x1b\\`) so `herdr-core` natively
 *   tracks agent kind and status transitions.
 * - Supports deterministic file-gated turns (`HOLD:<gateName> ...` waits for `<gateDir>/<gateName>.release`),
 *   mid-turn steer queueing, `/clear` and `/new` in-process session rotation, and `EXIT_NOW` exit.
 */

const BRACKET_START = "\x1b[200~";
const BRACKET_END = "\x1b[201~";
const RULE = "─".repeat(60);

const cwd = process.cwd();
const home = process.env.HOME || homedir();
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude");
const sessionsDir = join(claudeConfigDir, "sessions");
const encodedCwd = resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
const projectDir = join(claudeConfigDir, "projects", encodedCwd);
const eventLogPath = process.env.FAKE_CLAUDE_EVENT_LOG || join(home, ".fake-claude-events.jsonl");
const gateDir = process.env.FAKE_CLAUDE_GATE_DIR || join(home, ".fake-claude-gates");
const quickTurnMs = Number(process.env.FAKE_CLAUDE_TURN_MS ?? "250");
const steerDrainDelayMs = Number(process.env.FAKE_CLAUDE_STEER_DRAIN_MS ?? "600");

mkdirSync(sessionsDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });
mkdirSync(gateDir, { recursive: true });

let sessionSeq = 0;
let entrySeq = 0;
let currentSessionId = "";
let transcriptPath = "";
let lastUuid = null;
let working = false;
let draft = "";
let inBracketedPaste = false;
let rawCarry = "";
const queuedSteers = [];
let activeTimer = null;

function logEvent(event) {
  const payload = {
    ts: new Date().toISOString(),
    pid: process.pid,
    sessionId: currentSessionId,
    ...event,
  };
  appendFileSync(eventLogPath, `${JSON.stringify(payload)}\n`, "utf8");
}

function writePidSession(sessionId) {
  const target = join(sessionsDir, `${process.pid}.json`);
  const tmp = `${target}.${process.pid}.${sessionSeq}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, sessionId, cwd })}\n`, "utf8");
  renameSync(tmp, target);
}

function parseResumeSessionId(argv) {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--resume" && typeof argv[i + 1] === "string" && argv[i + 1].trim()) {
      return argv[i + 1].trim();
    }
    if (typeof arg === "string" && arg.startsWith("--resume=")) {
      const val = arg.slice("--resume=".length).trim();
      if (val) return val;
    }
  }
  return null;
}

function readLastUuid(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const lines = readFileSync(filePath, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.uuid === "string" && parsed.uuid) {
          return parsed.uuid;
        }
      } catch {
        // Skip malformed trailing line.
      }
    }
  } catch {
    // Ignore unreadable transcript.
  }
  return null;
}

function initSession(reason, resumeSessionId = null) {
  sessionSeq += 1;
  const oldSessionId = currentSessionId || null;
  currentSessionId = resumeSessionId || `fake-claude-${process.pid}-s${sessionSeq}`;
  transcriptPath = join(projectDir, `${currentSessionId}.jsonl`);
  if (resumeSessionId && existsSync(transcriptPath)) {
    lastUuid = readLastUuid(transcriptPath);
  } else {
    lastUuid = null;
    writeFileSync(transcriptPath, "", "utf8");
  }
  writePidSession(currentSessionId);
  logEvent({ event: "session_init", reason, oldSessionId, newSessionId: currentSessionId });
}

function appendJsonl(entry) {
  entrySeq += 1;
  const uuid = `fc-${process.pid}-${sessionSeq}-${entrySeq}`;
  const full = {
    uuid,
    parentUuid: lastUuid,
    sessionId: currentSessionId,
    timestamp: new Date().toISOString(),
    ...entry,
  };
  lastUuid = uuid;
  appendFileSync(transcriptPath, `${JSON.stringify(full)}\n`, "utf8");
  return uuid;
}

function appendUserMessage(text) {
  appendJsonl({
    type: "user",
    message: {
      role: "user",
      content: text,
    },
  });
}

function appendAssistantTurnEnd(replyText) {
  const msgId = `msg-${process.pid}-${sessionSeq}-${entrySeq + 1}`;
  appendJsonl({
    type: "assistant",
    message: {
      id: msgId,
      role: "assistant",
      model: "claude-sonnet-4-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: replyText }],
      usage: { input_tokens: 10, output_tokens: 10 },
    },
  });
  appendJsonl({
    type: "system",
    subtype: "turn_duration",
    durationMs: 50,
  });
}

function emitOscStatus(state) {
  process.stdout.write(`\x1b]7501;app=claude:state=${state}\x1b\\`);
}

function render() {
  emitOscStatus(working ? "working" : "idle");
  const lines = [];
  if (working) {
    lines.push("⠋ Working...");
  } else {
    lines.push(`Fake Claude ready (${currentSessionId})`);
  }
  lines.push(RULE);
  lines.push(`❯ ${draft}`);
  lines.push(RULE);
  lines.push(working ? "esc to interrupt" : "? for shortcuts");
  process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

function finishTurn(promptText) {
  appendAssistantTurnEnd(`echo: ${promptText}`);
  working = false;
  render();
  logEvent({ event: "turn_completed", text: promptText, queuedCount: queuedSteers.length });

  if (queuedSteers.length > 0) {
    const nextSteer = queuedSteers.shift();
    activeTimer = setTimeout(() => {
      activeTimer = null;
      logEvent({ event: "steer_drained", text: nextSteer });
      startTurn(nextSteer);
    }, steerDrainDelayMs);
  }
}

function startTurn(promptText) {
  working = true;
  appendUserMessage(promptText);
  render();
  logEvent({ event: "turn_started", text: promptText });

  const holdMatch = /\bHOLD:([A-Za-z0-9._-]+)\b/.exec(promptText);
  if (holdMatch) {
    const gateName = holdMatch[1];
    const releaseFile = join(gateDir, `${gateName}.release`);
    const startedFile = join(gateDir, `${gateName}.started`);
    writeFileSync(startedFile, `${JSON.stringify({ pid: process.pid, sessionId: currentSessionId, text: promptText })}\n`, "utf8");
    const poll = setInterval(() => {
      if (existsSync(releaseFile)) {
        clearInterval(poll);
        if (activeTimer === poll) activeTimer = null;
        finishTurn(promptText);
      }
    }, 50);
    activeTimer = poll;
    return;
  }

  activeTimer = setTimeout(() => {
    activeTimer = null;
    finishTurn(promptText);
  }, quickTurnMs);
}

function handleSubmittedLine(rawLine) {
  const text = rawLine.trim();
  draft = "";
  if (!text) {
    render();
    return;
  }
  logEvent({ event: "prompt_received", text, whileWorking: working });

  if (text === "EXIT_NOW") {
    logEvent({ event: "exiting", reason: "EXIT_NOW" });
    cleanupAndExit(0);
    return;
  }

  if (!working && (text === "/clear" || text === "/new")) {
    const oldSessionId = currentSessionId;
    initSession(text);
    render();
    logEvent({ event: "reset_completed", command: text, oldSessionId, newSessionId: currentSessionId });
    return;
  }

  if (working) {
    queuedSteers.push(text);
    logEvent({ event: "steer_queued", text, queueLength: queuedSteers.length });
    render();
    return;
  }

  startTurn(text);
}

function processInputChunk(chunk) {
  let buf = rawCarry + chunk;
  rawCarry = "";
  let changedDraft = false;

  while (buf.length > 0) {
    if (inBracketedPaste) {
      const endIdx = buf.indexOf(BRACKET_END);
      if (endIdx >= 0) {
        draft += buf.slice(0, endIdx);
        buf = buf.slice(endIdx + BRACKET_END.length);
        inBracketedPaste = false;
        changedDraft = true;
        continue;
      }
      const escIdx = buf.lastIndexOf("\x1b");
      if (escIdx >= 0 && buf.length - escIdx < BRACKET_END.length) {
        draft += buf.slice(0, escIdx);
        rawCarry = buf.slice(escIdx);
        changedDraft = true;
        break;
      }
      draft += buf;
      buf = "";
      changedDraft = true;
      break;
    }

    if (buf.startsWith(BRACKET_START)) {
      inBracketedPaste = true;
      buf = buf.slice(BRACKET_START.length);
      continue;
    }

    if (buf[0] === "\x1b" && buf.length < BRACKET_START.length && BRACKET_START.startsWith(buf)) {
      rawCarry = buf;
      break;
    }

    const ch = buf[0];
    buf = buf.slice(1);

    if (ch === "\x03") {
      cleanupAndExit(0);
      return;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && buf.startsWith("\n")) buf = buf.slice(1);
      const line = draft;
      changedDraft = false;
      handleSubmittedLine(line);
      continue;
    }
    if (ch === "\x7f" || ch === "\x08") {
      if (draft.length > 0) {
        draft = draft.slice(0, -1);
        changedDraft = true;
      }
      continue;
    }
    if (ch === "\x1b") {
      if (buf.startsWith("[")) {
        const m = /^\[[0-9;?]*[A-Za-z~]/.exec(buf);
        if (m) buf = buf.slice(m[0].length);
      }
      continue;
    }
    if (ch >= " " || ch === "\t") {
      draft += ch;
      changedDraft = true;
    }
  }

  if (changedDraft) {
    render();
  }
}

function cleanupAndExit(code) {
  if (activeTimer) {
    clearInterval(activeTimer);
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on("SIGTERM", () => {
  logEvent({ event: "signal", signal: "SIGTERM" });
  cleanupAndExit(0);
});
process.on("SIGINT", () => {
  logEvent({ event: "signal", signal: "SIGINT" });
  cleanupAndExit(0);
});

const resumeSessionId = parseResumeSessionId(process.argv);
initSession(resumeSessionId ? "resume" : "startup", resumeSessionId);
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.setEncoding("utf8");
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  processInputChunk(chunk);
});
process.stdin.on("end", () => cleanupAndExit(0));

render();
