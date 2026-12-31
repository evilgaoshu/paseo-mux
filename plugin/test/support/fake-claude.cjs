const { spawn } = require("node:child_process");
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
 * - Draws Claude's mode line and cycles it on Shift+Tab in the order of the real CLI (Manual, Accept edits, Plan,
 *   Bypass only when launched in it, Auto). Like the real CLI, an idle switch is not written to the transcript.
 * - Supports deterministic file-gated turns (`HOLD:<gateName> ...` waits for `<gateDir>/<gateName>.release`),
 *   mid-turn steer queueing, `/clear` and `/new` in-process session rotation, and `EXIT_NOW` exit.
 */

const BRACKET_START = "\x1b[200~";
const BRACKET_END = "\x1b[201~";
const RULE = "─".repeat(60);
const DASHED_RULE = "╌".repeat(60);
const ESC_FLUSH_MS = 120;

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
let approvalSeq = 0;
let currentSessionId = "";
let transcriptPath = "";
let lastUuid = null;
let working = false;
let draft = "";
let inBracketedPaste = false;
let rawCarry = "";
let escFlushTimer = null;
const queuedSteers = [];
let activeTimer = null;
let activeApproval = null;
const launchMode = process.argv[process.argv.indexOf("--permission-mode") + 1 || process.argv.length] || "default";
const modeCycle = ["default", "acceptEdits", "plan", ...(launchMode === "bypassPermissions" ? [launchMode] : []), "auto"];
const modeLines = {
  default: "⏸ manual mode on · ",
  acceptEdits: "⏵⏵ accept edits on (shift+tab to cycle) · ",
  plan: "⏸ plan mode on (shift+tab to cycle) · ",
  bypassPermissions: "⏵⏵ bypass permissions on (shift+tab to cycle) · ",
  auto: "⏵⏵ auto mode on (shift+tab to cycle) · ",
};
let mode = modeCycle.includes(launchMode) ? launchMode : "default";
let modeCycled = false;
const runningHookProcs = new Set();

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
  logEvent({
    event: "session_init",
    reason,
    oldSessionId,
    newSessionId: currentSessionId,
    transcriptPath,
    argv: process.argv.slice(2),
  });
  fireLifecycleHooks("SessionStart", reason, {
    hook_event_name: "SessionStart",
    session_id: currentSessionId,
    transcript_path: transcriptPath,
    cwd,
    source: reason,
  });
}

function readConfiguredHooks(eventName, matchSubject = "") {
  const settingsPath = join(claudeConfigDir, "settings.json");
  if (!existsSync(settingsPath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return [];
  }
  const entries = parsed?.hooks?.[eventName];
  if (!Array.isArray(entries)) return [];
  const matched = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const matcher = typeof entry.matcher === "string" ? entry.matcher : "";
    if (matcher) {
      try {
        if (!new RegExp(matcher).test(matchSubject)) continue;
      } catch {
        continue;
      }
    }
    const hooks = Array.isArray(entry.hooks) ? entry.hooks : [];
    for (const h of hooks) {
      if (h?.type !== "command" || typeof h.command !== "string" || !h.command.trim()) continue;
      matched.push({
        command: h.command,
        async: Boolean(h.async),
        timeoutSec: typeof h.timeout === "number" && Number.isFinite(h.timeout) && h.timeout > 0 ? h.timeout : 600,
      });
    }
  }
  return matched;
}

function killHookProc(child) {
  if (!child) return;
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
}

function fireLifecycleHooks(eventName, matchSubject, stdinPayload) {
  const hooks = readConfiguredHooks(eventName, matchSubject);
  if (hooks.length === 0) return [];
  const serialized = `${JSON.stringify(stdinPayload)}\n`;
  const children = [];
  for (const hook of hooks) {
    const child = spawn("/bin/sh", ["-c", hook.command], {
      cwd,
      env: process.env,
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    });
    children.push(child);
    runningHookProcs.add(child);
    const timer = setTimeout(() => {
      killHookProc(child);
    }, Math.max(1000, Math.round(hook.timeoutSec * 1000)));
    timer.unref?.();
    child.on("close", () => {
      clearTimeout(timer);
      runningHookProcs.delete(child);
    });
    child.on("error", () => {
      clearTimeout(timer);
      runningHookProcs.delete(child);
    });
    try {
      child.stdin.on("error", () => {});
      child.stdin.end(serialized, "utf8");
    } catch {
      // ignore EPIPE if hook exited early
    }
  }
  logEvent({
    event: "lifecycle_hook_fired",
    hookEvent: eventName,
    count: hooks.length,
    ...(typeof stdinPayload.tool_name === "string" ? { toolName: stdinPayload.tool_name } : {}),
    ...(typeof stdinPayload.agent_id === "string" ? { agentId: stdinPayload.agent_id } : {}),
  });
  return children;
}

function parseApproveHookTrigger(promptText) {
  let m = /^APPROVE_HOOK_DENY_FOLLOWUP_FAIL:([^:\s]+):([^|]+)\|(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: false,
      waitMs: null,
      agentId: null,
      toolName: m[1],
      payload: m[2],
      denyPostFailure: { kind: "followup", command: m[3] },
    };
  }
  m = /^APPROVE_HOOK_DENY_SAME_FAIL:([^:\s]+):(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: false,
      waitMs: null,
      agentId: null,
      toolName: m[1],
      payload: m[2],
      denyPostFailure: { kind: "same" },
    };
  }
  m = /^APPROVE_HOOK_SUBAGENT_WAIT:(\d+):([^:\s]+):([^:\s]+):(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: true,
      waitMs: Number.parseInt(m[1], 10),
      agentId: m[2],
      toolName: m[3],
      payload: m[4],
    };
  }
  m = /^APPROVE_HOOK_SUBAGENT:([^:\s]+):([^:\s]+):(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: true,
      waitMs: null,
      agentId: m[1],
      toolName: m[2],
      payload: m[3],
    };
  }
  m = /^APPROVE_HOOK_WAIT:(\d+):([^:\s]+):(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: false,
      waitMs: Number.parseInt(m[1], 10),
      agentId: null,
      toolName: m[2],
      payload: m[3],
    };
  }
  m = /^APPROVE_HOOK:([^:\s]+):(.+)$/.exec(promptText);
  if (m) {
    return {
      isSubagent: false,
      waitMs: null,
      agentId: null,
      toolName: m[1],
      payload: m[2],
    };
  }
  return null;
}

function buildToolInput(toolName, payload) {
  if (toolName === "Bash") {
    return { command: payload, description: `Run ${payload}` };
  }
  if (toolName === "Edit") {
    return { file_path: payload, old_string: "before", new_string: "after" };
  }
  if (toolName === "Write") {
    return { file_path: payload, content: "hello\n" };
  }
  if (toolName === "NotebookEdit") {
    return { notebook_path: payload, new_source: "print(1)" };
  }
  return { command: payload };
}

function parsePermissionDecisionOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const hso = parsed?.hookSpecificOutput;
  if (hso?.hookEventName !== "PermissionRequest") return null;
  const decision = hso.decision;
  if (!decision || typeof decision !== "object") return null;
  if (decision.behavior !== "allow" && decision.behavior !== "deny") return null;
  return decision;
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
    ...(modeCycled ? { permissionMode: mode } : {}),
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

/** 1-based index of `No` in the fake approval menu (options: Yes, per-command rule, auto-mode switch, No). */
const APPROVAL_DENY_OPTION_INDEX = 4;

function render() {
  if (activeApproval?.dialogVisible) {
    emitOscStatus("blocked");
    const header = activeApproval.isSubagent
      ? ` ${activeApproval.toolName === "Bash" ? "Bash command" : activeApproval.toolName} · from the ${activeApproval.agentType} agent`
      : ` ${activeApproval.toolName === "Bash" ? "Bash command" : activeApproval.toolName}`;
    const lines = [
      RULE,
      header,
      ` Run ${activeApproval.payload}`,
      "",
      DASHED_RULE,
      ` ${activeApproval.payload}`,
      DASHED_RULE,
      "",
      " Do you want to proceed?",
      `${(activeApproval.selectedOptionIdx ?? 0) === 0 ? " ❯" : "  "} 1. Yes`,
      `${activeApproval.selectedOptionIdx === 1 ? " ❯" : "  "} 2. Yes, and always allow similar commands in this project`,
      `${activeApproval.selectedOptionIdx === 2 ? " ❯" : "  "} 3. Yes, and switch to auto mode · auto mode handles these prompts for you`,
      `${activeApproval.selectedOptionIdx === 3 ? " ❯" : "  "} 4. No`,
      "",
      " Esc to cancel",
    ];
    process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
    return;
  }
  emitOscStatus(working ? "working" : "idle");
  const lines = [];
  if (working) {
    lines.push("⠋ Working...");
  } else {
    lines.push(`Fake Claude ready (${currentSessionId})`);
  }
  lines.push(RULE);
  // A pasted line break arrives as CR, which would overwrite the row; Claude Code indents continuation lines.
  lines.push(`❯ ${draft.replace(/\r\n?|\n/g, "\n  ")}`);
  lines.push(RULE);
  lines.push(`  ${modeLines[mode]}${working ? "esc to interrupt" : "? for shortcuts"}`);
  process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

function finishTurn(promptText, replyText = `echo: ${promptText}`) {
  appendAssistantTurnEnd(replyText);
  working = false;
  render();
  fireLifecycleHooks("Stop", "", {
    hook_event_name: "Stop",
    session_id: currentSessionId,
    transcript_path: transcriptPath,
    cwd,
    stop_hook_active: false,
  });
  logEvent({ event: "turn_completed", text: promptText, queuedCount: queuedSteers.length });
  drainNextSteer();
}

/** Esc mid-turn, as real Claude Code 2.1.332+ records it: a harness-written interrupt row, no reply and no Stop hook. */
function interruptTurn() {
  appendJsonl({
    type: "user",
    rowSource: "harness",
    message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
  });
  working = false;
  render();
  logEvent({ event: "turn_interrupted" });
  drainNextSteer();
}

function drainNextSteer() {
  if (queuedSteers.length > 0) {
    const nextSteer = queuedSteers.shift();
    activeTimer = setTimeout(() => {
      activeTimer = null;
      logEvent({ event: "steer_drained", text: nextSteer });
      startTurn(nextSteer);
    }, steerDrainDelayMs);
  }
}

function completeApprovalAllow(approval, source) {
  if (activeApproval === approval) activeApproval = null;
  logEvent({
    event: "tool_executed",
    toolName: approval.toolName,
    command: approval.payload,
    source,
    isSubagent: approval.isSubagent,
    agentId: approval.agentId,
  });
  const postToolHooks = fireLifecycleHooks("PostToolUse", approval.toolName, {
    hook_event_name: "PostToolUse",
    session_id: currentSessionId,
    transcript_path: transcriptPath,
    cwd,
    tool_name: approval.toolName,
    tool_input: approval.toolInput,
    tool_use_id: `toolu_fake_${process.pid}_${approval.id}`,
    ...(approval.isSubagent ? { agent_id: approval.agentId, agent_type: approval.agentType } : {}),
  });
  const replyText = `allowed(${source}): ${approval.payload}`;
  if (postToolHooks.length === 0) {
    finishTurn(approval.promptText, replyText);
    return;
  }
  // Clear the terminal approval dialog back to working, then fire Stop once PostToolUse has written its record
  // (mirroring real Claude Code's post-tool LLM round-trip so async PostToolUse/Stop python startups cannot invert ts).
  render();
  let finished = false;
  let remaining = postToolHooks.length;
  const done = () => {
    if (finished) return;
    finished = true;
    clearTimeout(guardTimer);
    finishTurn(approval.promptText, replyText);
  };
  const guardTimer = setTimeout(done, 2000);
  guardTimer.unref?.();
  const onOne = () => {
    remaining -= 1;
    if (remaining <= 0) done();
  };
  for (const child of postToolHooks) {
    child.once("close", onOne);
    child.once("error", onOne);
  }
}

function completeApprovalDeny(approval, source, interrupt, message) {
  if (activeApproval === approval) activeApproval = null;
  logEvent({
    event: "tool_denied",
    toolName: approval.toolName,
    command: approval.payload,
    source,
    interrupt: Boolean(interrupt),
    message: message ?? null,
    isSubagent: approval.isSubagent,
    agentId: approval.agentId,
  });
  const replyText = interrupt ? `interrupted(${source}): ${approval.payload}` : `denied(${source}): ${approval.payload}`;
  if (!interrupt && source === "hook" && approval.denyPostFailure) {
    const failureInput =
      approval.denyPostFailure.kind === "followup"
        ? buildToolInput(approval.toolName, approval.denyPostFailure.command)
        : approval.toolInput;
    const postFailHooks = fireLifecycleHooks("PostToolUseFailure", approval.toolName, {
      hook_event_name: "PostToolUseFailure",
      session_id: currentSessionId,
      transcript_path: transcriptPath,
      cwd,
      tool_name: approval.toolName,
      tool_input: failureInput,
      tool_use_id: `toolu_fake_fail_${process.pid}_${approval.id}`,
      error: "Exit code 1\nfake failure",
      is_interrupt: false,
      duration_ms: 12,
      ...(approval.isSubagent ? { agent_id: approval.agentId, agent_type: approval.agentType } : {}),
    });
    if (postFailHooks.length > 0) {
      render();
      let finished = false;
      let remaining = postFailHooks.length;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(guardTimer);
        finishTurn(approval.promptText, replyText);
      };
      const guardTimer = setTimeout(done, 2000);
      guardTimer.unref?.();
      const onOne = () => {
        remaining -= 1;
        if (remaining <= 0) done();
      };
      for (const child of postFailHooks) {
        child.once("close", onOne);
        child.once("error", onOne);
      }
      return;
    }
  }
  finishTurn(approval.promptText, replyText);
}

function startApprovalTurn(promptText, trigger) {
  const toolInput = buildToolInput(trigger.toolName, trigger.payload);
  const approval = {
    id: ++approvalSeq,
    promptText,
    toolName: trigger.toolName,
    payload: trigger.payload,
    toolInput,
    denyPostFailure: trigger.denyPostFailure ?? null,
    isSubagent: trigger.isSubagent,
    agentId: trigger.agentId,
    agentType: trigger.isSubagent ? "general-purpose" : null,
    // Mirror real Claude Code 2.1.332 (§2 Q1 & Live verification 1a / 5b):
    // main thread renders the terminal dialog concurrently with the hook;
    // subagents await the PermissionRequest hook before showing the dialog.
    dialogVisible: !trigger.isSubagent,
    selectedOptionIdx: 0,
    resolved: false,
    hookProc: null,
    hookPid: null,
    hookActive: false,
    hookTimeoutTimer: null,
  };
  activeApproval = approval;
  render();

  const hooks = readConfiguredHooks("PermissionRequest", trigger.toolName).filter((h) => !h.async);
  if (hooks.length === 0) {
    if (!approval.dialogVisible) {
      approval.dialogVisible = true;
      render();
      logEvent({
        event: "subagent_dialog_shown",
        agentId: approval.agentId,
        toolName: approval.toolName,
        command: approval.payload,
      });
    }
    return;
  }

  const hook = hooks[0];
  const hookEnv =
    trigger.waitMs !== null && Number.isFinite(trigger.waitMs)
      ? { ...process.env, PASEO_MUX_HOOK_WAIT_MS: String(trigger.waitMs) }
      : { ...process.env };
  const hookStdin = {
    session_id: currentSessionId,
    transcript_path: transcriptPath,
    cwd,
    permission_mode: "default",
    hook_event_name: "PermissionRequest",
    tool_name: approval.toolName,
    tool_input: approval.toolInput,
    permission_suggestions: [],
    ...(approval.isSubagent ? { agent_id: approval.agentId, agent_type: approval.agentType } : {}),
  };

  const hookStartedAt = Date.now();
  const child = spawn("/bin/sh", ["-c", hook.command], {
    cwd,
    env: hookEnv,
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });
  runningHookProcs.add(child);
  approval.hookProc = child;
  approval.hookPid = child.pid ?? null;
  approval.hookActive = true;

  logEvent({
    event: "hook_spawned",
    hookEvent: "PermissionRequest",
    hookPid: approval.hookPid,
    toolName: approval.toolName,
    command: approval.payload,
    isSubagent: approval.isSubagent,
    agentId: approval.agentId,
    hasToolUseId: Object.hasOwn(hookStdin, "tool_use_id"),
    timeoutSec: hook.timeoutSec,
    dialogVisible: approval.dialogVisible,
  });

  let stdout = "";
  let stderr = "";
  let timedOut = false;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  approval.hookTimeoutTimer = setTimeout(() => {
    timedOut = true;
    killHookProc(child);
  }, Math.max(1000, Math.round(hook.timeoutSec * 1000)));
  approval.hookTimeoutTimer.unref?.();

  child.on("close", (exitCode, signal) => {
    if (approval.hookTimeoutTimer) {
      clearTimeout(approval.hookTimeoutTimer);
      approval.hookTimeoutTimer = null;
    }
    runningHookProcs.delete(child);
    approval.hookActive = false;
    approval.hookProc = null;
    const elapsedMs = Date.now() - hookStartedAt;
    const decision = exitCode === 0 ? parsePermissionDecisionOutput(stdout) : null;

    if (approval.resolved) {
      logEvent({
        event: "hook_exited_after_terminal",
        hookPid: approval.hookPid,
        toolName: approval.toolName,
        command: approval.payload,
        isSubagent: approval.isSubagent,
        agentId: approval.agentId,
        exitCode: exitCode ?? null,
        signal: signal ?? null,
        stdout,
        stderr,
        elapsedMs,
      });
      if (decision) {
        logEvent({
          event: "hook_decision_received",
          hookPid: approval.hookPid,
          toolName: approval.toolName,
          command: approval.payload,
          isSubagent: approval.isSubagent,
          agentId: approval.agentId,
          behavior: decision.behavior,
          message: typeof decision.message === "string" ? decision.message : null,
          interrupt: Boolean(decision.interrupt),
          hasUpdatedPermissions: Object.hasOwn(decision, "updatedPermissions"),
          hasUpdatedInput: Object.hasOwn(decision, "updatedInput"),
          rawDecision: decision,
          exitCode: exitCode ?? null,
          elapsedMs,
          ignoredLate: true,
        });
      }
      return;
    }

    if (decision) {
      approval.resolved = true;
      logEvent({
        event: "hook_decision_received",
        hookPid: approval.hookPid,
        toolName: approval.toolName,
        command: approval.payload,
        isSubagent: approval.isSubagent,
        agentId: approval.agentId,
        behavior: decision.behavior,
        message: typeof decision.message === "string" ? decision.message : null,
        interrupt: Boolean(decision.interrupt),
        hasUpdatedPermissions: Object.hasOwn(decision, "updatedPermissions"),
        hasUpdatedInput: Object.hasOwn(decision, "updatedInput"),
        rawDecision: decision,
        exitCode: exitCode ?? null,
        elapsedMs,
        ignoredLate: false,
      });
      if (decision.behavior === "allow") {
        completeApprovalAllow(approval, "hook");
      } else {
        completeApprovalDeny(
          approval,
          "hook",
          Boolean(decision.interrupt),
          typeof decision.message === "string" ? decision.message : null,
        );
      }
      return;
    }

    const dialogVisibleBeforeExit = approval.dialogVisible;
    logEvent({
      event: "hook_fallback_to_tui",
      hookPid: approval.hookPid,
      toolName: approval.toolName,
      command: approval.payload,
      isSubagent: approval.isSubagent,
      agentId: approval.agentId,
      exitCode: exitCode ?? null,
      signal: signal ?? null,
      stdout,
      stderr,
      elapsedMs,
      timedOut,
      dialogVisibleBeforeExit,
    });

    if (!approval.dialogVisible) {
      approval.dialogVisible = true;
      render();
      logEvent({
        event: "subagent_dialog_shown",
        agentId: approval.agentId,
        toolName: approval.toolName,
        command: approval.payload,
      });
    }
  });

  child.on("error", (err) => {
    if (approval.hookTimeoutTimer) {
      clearTimeout(approval.hookTimeoutTimer);
      approval.hookTimeoutTimer = null;
    }
    runningHookProcs.delete(child);
    approval.hookActive = false;
    approval.hookProc = null;
    if (approval.resolved) return;
    const dialogVisibleBeforeExit = approval.dialogVisible;
    logEvent({
      event: "hook_fallback_to_tui",
      hookPid: approval.hookPid,
      toolName: approval.toolName,
      command: approval.payload,
      isSubagent: approval.isSubagent,
      agentId: approval.agentId,
      exitCode: null,
      signal: null,
      stdout,
      stderr: String(err),
      elapsedMs: Date.now() - hookStartedAt,
      timedOut: false,
      dialogVisibleBeforeExit,
    });
    if (!approval.dialogVisible) {
      approval.dialogVisible = true;
      render();
      logEvent({
        event: "subagent_dialog_shown",
        agentId: approval.agentId,
        toolName: approval.toolName,
        command: approval.payload,
      });
    }
  });

  try {
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(hookStdin)}\n`, "utf8");
  } catch {
    // ignore EPIPE if hook exited immediately
  }
}

function startTurn(promptText) {
  working = true;
  appendUserMessage(promptText);
  fireLifecycleHooks("UserPromptSubmit", "", {
    hook_event_name: "UserPromptSubmit",
    session_id: currentSessionId,
    transcript_path: transcriptPath,
    cwd,
    prompt: promptText,
  });
  logEvent({ event: "turn_started", text: promptText });

  const approveTrigger = parseApproveHookTrigger(promptText);
  if (approveTrigger) {
    // Emit `working` briefly before mounting the approval dialog / firing PermissionRequest,
    // matching real Claude Code (which enters `working` on prompt submit before invoking a tool)
    // and allowing herdr-core `terminal.send` to observe `state=working` immediately.
    render();
    activeTimer = setTimeout(() => {
      activeTimer = null;
      startApprovalTurn(promptText, approveTrigger);
    }, 150);
    return;
  }

  render();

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

function handleStandaloneEsc() {
  logEvent({
    event: "esc_received",
    whileWorking: working,
    dialogOpen: Boolean(activeApproval?.dialogVisible),
    hookActive: Boolean(activeApproval?.hookActive),
  });
  if (activeApproval && !activeApproval.resolved) {
    const approval = activeApproval;
    approval.resolved = true;
    // Mirror real Claude Code 2.1.332 (§2 Live verification 1d): terminal Esc aborts the hook signal.
    if (approval.hookProc) {
      killHookProc(approval.hookProc);
    }
    completeApprovalDeny(approval, "terminal", true, "Cancelled in terminal.");
    return;
  }
  if (working && activeTimer) {
    clearInterval(activeTimer);
    clearTimeout(activeTimer);
    activeTimer = null;
    interruptTurn();
  }
}

function clearEscFlushTimer() {
  if (escFlushTimer) {
    clearTimeout(escFlushTimer);
    escFlushTimer = null;
  }
}

function scheduleEscFlush() {
  clearEscFlushTimer();
  if (rawCarry !== "\x1b") return;
  escFlushTimer = setTimeout(() => {
    escFlushTimer = null;
    if (rawCarry === "\x1b") {
      rawCarry = "";
      handleStandaloneEsc();
    }
  }, ESC_FLUSH_MS);
}

function processInputChunk(chunk) {
  clearEscFlushTimer();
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
      scheduleEscFlush();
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
      if (activeApproval?.dialogVisible && !activeApproval.resolved) {
        const approval = activeApproval;
        approval.resolved = true;
        draft = "";
        changedDraft = false;
        // Mirror real Claude Code 2.1.332 (§2 Live verification 1c):
        // terminal Allow (`1. Yes` / Enter) does NOT kill the running PermissionRequest hook process.
        const selectedOptionIndex = (approval.selectedOptionIdx ?? 0) + 1;
        const isDenyOption = selectedOptionIndex === APPROVAL_DENY_OPTION_INDEX;
        logEvent({
          event: "terminal_dialog_answered",
          answer: isDenyOption ? "deny" : "allow",
          selectedOptionIndex,
          toolName: approval.toolName,
          command: approval.payload,
          hookPid: approval.hookPid,
          hookStillRunning: Boolean(approval.hookActive),
        });
        if (isDenyOption) {
          completeApprovalDeny(approval, "terminal", false, "Denied in terminal.");
        } else {
          completeApprovalAllow(approval, "terminal");
        }
        continue;
      }
      const line = draft;
      changedDraft = false;
      handleSubmittedLine(line);
      continue;
    }
    if (ch === "\x7f" || ch === "\x08") {
      if (!activeApproval?.dialogVisible && draft.length > 0) {
        draft = draft.slice(0, -1);
        changedDraft = true;
      }
      continue;
    }
    if (ch === "\x1b") {
      if (buf.startsWith("[")) {
        const m = /^\[[0-9;?]*[A-Za-z~]/.exec(buf);
        if (m) {
          const seq = m[0];
          buf = buf.slice(seq.length);
          if (activeApproval?.dialogVisible && !activeApproval.resolved) {
            if (seq === "[B" && (activeApproval.selectedOptionIdx ?? 0) < APPROVAL_DENY_OPTION_INDEX - 1) {
              activeApproval.selectedOptionIdx = (activeApproval.selectedOptionIdx ?? 0) + 1;
              render();
            } else if (seq === "[A" && (activeApproval.selectedOptionIdx ?? 0) > 0) {
              activeApproval.selectedOptionIdx = (activeApproval.selectedOptionIdx ?? 0) - 1;
              render();
            }
          } else if (seq === "[Z") {
            mode = modeCycle[(modeCycle.indexOf(mode) + 1) % modeCycle.length];
            modeCycled = true;
            logEvent({ event: "mode_cycled", mode, working });
            render();
          }
        }
      } else if (buf.startsWith("O") && buf.length >= 2) {
        const seq = buf.slice(0, 2);
        buf = buf.slice(2);
        if (activeApproval?.dialogVisible && !activeApproval.resolved) {
          if (seq === "OB" && (activeApproval.selectedOptionIdx ?? 0) < APPROVAL_DENY_OPTION_INDEX - 1) {
            activeApproval.selectedOptionIdx = (activeApproval.selectedOptionIdx ?? 0) + 1;
            render();
          } else if (seq === "OA" && (activeApproval.selectedOptionIdx ?? 0) > 0) {
            activeApproval.selectedOptionIdx = (activeApproval.selectedOptionIdx ?? 0) - 1;
            render();
          }
        }
      } else {
        handleStandaloneEsc();
      }
      continue;
    }
    if (ch >= " " || ch === "\t") {
      if (!activeApproval?.dialogVisible) {
        draft += ch;
        changedDraft = true;
      }
    }
  }

  if (changedDraft) {
    render();
  }
}

function cleanupAndExit(code) {
  clearEscFlushTimer();
  if (activeTimer) {
    clearInterval(activeTimer);
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (activeApproval?.hookTimeoutTimer) {
    clearTimeout(activeApproval.hookTimeoutTimer);
    activeApproval.hookTimeoutTimer = null;
  }
  for (const proc of runningHookProcs) {
    killHookProc(proc);
  }
  runningHookProcs.clear();
  try {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
      // Left on, the shell would take the next command sent to this pane as a paste and never run it.
      process.stdout.write("\x1b[?2004l");
    }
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
  // Claude Code asks for bracketed paste; without it tmux pastes a line break as Enter.
  process.stdout.write("\x1b[?2004h");
}
process.stdin.setEncoding("utf8");
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  processInputChunk(chunk);
});
process.stdin.on("end", () => cleanupAndExit(0));

render();
