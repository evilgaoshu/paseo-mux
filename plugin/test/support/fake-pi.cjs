const { createHash, randomUUID } = require("node:crypto");
const {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const net = require("node:net");
const { homedir, tmpdir } = require("node:os");
const { dirname, isAbsolute, join, resolve } = require("node:path");

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stdout.write("1.9.1-fake-e2e\n");
  process.exit(0);
}

function runNonTuiMode(mode) {
  if (mode === "rpc") {
    let rpcBuf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdin.on("data", (chunk) => {
      rpcBuf += chunk;
      let nl = rpcBuf.indexOf("\n");
      while (nl >= 0) {
        const line = rpcBuf.slice(0, nl).trim();
        rpcBuf = rpcBuf.slice(nl + 1);
        nl = rpcBuf.indexOf("\n");
        if (!line) continue;
        try {
          const req = JSON.parse(line);
          if (req && req.type === "get_available_models") {
            process.stdout.write(
              `${JSON.stringify({ id: req.id, type: "response", command: "get_available_models", success: true, data: { models: [] } })}\n`,
            );
          } else if (req && typeof req.type === "string") {
            process.stdout.write(
              `${JSON.stringify({ id: req.id, type: "response", command: req.type, success: false, error: "unsupported in fake-pi" })}\n`,
            );
          }
        } catch {
          // ignore malformed rpc input
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
    process.on("SIGTERM", () => process.exit(0));
    process.on("SIGINT", () => process.exit(0));
  } else {
    process.exit(0);
  }
}

const modeArgIdx = process.argv.indexOf("--mode");
const modeValue =
  (modeArgIdx >= 0 ? process.argv[modeArgIdx + 1] : undefined) ||
  process.argv.find((a) => typeof a === "string" && a.startsWith("--mode="))?.slice("--mode=".length);
const isNonTuiMode = Boolean(modeValue && modeValue !== "tui");

/**
 * Deterministic fake Pi 1.9.1 CLI for isolated `test:e2e:daemon` zero-turn tests (#247).
 *
 * - Makes ZERO network / LLM calls.
 * - Mirrors real Pi 1.9.1's lazy persistence: at startup (0-turn), computes its sessionId and
 *   v3 JSONL path under `<PI_CODING_AGENT_DIR>/sessions/--<encodedCwd>--/<ts>_<sessionId>.jsonl`,
 *   but does NOT create the `.jsonl` file on disk and does NOT emit OSC 7577 until Turn 1.
 * - When `FAKE_PI_WITH_COMPANION=1`, binds a real private Unix socket `<XDG_RUNTIME_DIR>/pi-input-<pid>/sock`
 *   (0700/0600) speaking Pi input companion protocol v1 (`inspect`, `submit`, `steer`, `configure`, `abort`).
 * - Renders Pi's clean idle/working UI (`─` rules, NO false draft text) and emits OSC 7501
 *   (`\x1b]7501;app=pi:state=<idle|working>\x1b\\`).
 * - `/compact` typed into the editor compacts for 5 s, reported as `working`. Lines typed meanwhile are queued and run
 *   afterwards; a companion `steer` is answered `accepted` and then lost, as in Pi 1.10.0.
 * - A prompt starting with `FAIL:` ends like a run whose API call failed for good: an assistant entry with `stopReason`
 *   `error`, and OSC 7501 `error` until the next run.
 * - On Turn 1 (stdin fallback OR companion `submit`), creates the Pi v3 JSONL transcript, writes user +
 *   assistant messages, and emits signed OSC 7577 (`pi --session <sessionId>`) AFTER the JSONL file exists.
 */

const PI_INPUT_PROTOCOL = 1;
const BRACKET_START = "\x1b[200~";
const BRACKET_END = "\x1b[201~";
const RULE = "─".repeat(60);
const WORKING_TOP_RULE = `── ⠼ Working ${"─".repeat(47)}`;

const COMPACTING_TOP_RULE = `── ⠙ Compacting context... (escape to cancel) ${"─".repeat(14)}`;
const COMPACTION_MS = 5_000;

const AVAILABLE_MODELS = [
  {
    id: "fake/fake-pi-model",
    provider: "fake",
    name: "Fake Pi Model",
    reasoning: true,
    thinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 200_000,
  },
];

function parseCliArgs(argv) {
  const opts = {
    model: null,
    thinking: null,
    session: null,
    agentDir: null,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") break;
    if ((arg === "--model" || arg === "-m") && typeof argv[i + 1] === "string") {
      opts.model = argv[++i].trim();
    } else if (typeof arg === "string" && arg.startsWith("--model=")) {
      opts.model = arg.slice("--model=".length).trim();
    } else if (arg === "--thinking" && typeof argv[i + 1] === "string") {
      opts.thinking = argv[++i].trim();
    } else if (typeof arg === "string" && arg.startsWith("--thinking=")) {
      opts.thinking = arg.slice("--thinking=".length).trim();
    } else if ((arg === "--session" || arg === "-s") && typeof argv[i + 1] === "string") {
      opts.session = argv[++i].trim();
    } else if (typeof arg === "string" && arg.startsWith("--session=")) {
      opts.session = arg.slice("--session=".length).trim();
    } else if (arg === "--agent-dir" && typeof argv[i + 1] === "string") {
      opts.agentDir = argv[++i].trim();
    } else if (typeof arg === "string" && arg.startsWith("--agent-dir=")) {
      opts.agentDir = arg.slice("--agent-dir=".length).trim();
    }
  }
  return opts;
}

const cli = parseCliArgs(process.argv);
const cwd = process.cwd();
const home = process.env.HOME || homedir();
const agentDir = cli.agentDir || process.env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
const encodedCwd = resolve(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
const sessionDir = join(agentDir, "sessions", `--${encodedCwd}--`);
const eventLogPath = process.env.FAKE_PI_EVENT_LOG || join(home, ".fake-pi-events.jsonl");
const quickTurnMs = Number(process.env.FAKE_PI_TURN_MS ?? "200");
/** A prompt starting with `SLOW:<ms> ` runs for that long instead, so a test can press Stop mid-turn. */
function turnMsFor(promptText) {
  const m = /^SLOW:(\d+) /.exec(promptText);
  return m ? Number(m[1]) : quickTurnMs;
}
const steerDrainDelayMs = Number(process.env.FAKE_PI_STEER_DRAIN_MS ?? "250");
const withCompanion = process.env.FAKE_PI_WITH_COMPANION === "1";
const companionSha256 = process.env.FAKE_PI_COMPANION_SHA256?.trim() || null;

// Capture and strip OSC7577_TOKEN from env just like real Pi 1.9.1's `takeProgramResumeToken`.
const osc7577Token = process.env.OSC7577_TOKEN || "";
delete process.env.OSC7577_TOKEN;

const instanceUuid = randomUUID();
let generation = 0;
let sessionSeq = 0;
let entrySeq = 0;
let currentSessionId = "";
let currentSessionFile = "";
let filePersisted = false;
let osc7577Reported = false;
let lastEntryId = null;
let working = false;
let lastRunFailed = false;
let compacting = false;
let draft = "";
let lastReplyLine = "";
let totalInputTokens = 0;
let totalOutputTokens = 0;
let inBracketedPaste = false;
let rawCarry = "";
let carryTimer = null;
let flushingCarry = false;
let currentModel = cli.model || AVAILABLE_MODELS[0].id;
let currentThinkingLevel = cli.thinking || "off";
const queuedSteers = [];
let activeTimer = null;
let companionServer = null;
let companionSocketDir = null;
let companionSocketPath = null;
let companionCleaned = false;

function managedPaneId() {
  const hc = process.env.HC_TERMINAL_ID?.trim();
  if (hc) return hc;
  const rex = process.env.REX_BLOCK?.trim();
  if (rex) return rex;
  const tmux = process.env.TMUX_PANE?.trim() || process.env.PASEO_MUX_TMUX_PANE?.trim();
  if (tmux) return tmux;
  return null;
}

function logEvent(event) {
  const payload = {
    ts: new Date().toISOString(),
    pid: process.pid,
    cwd,
    sessionId: currentSessionId,
    sessionFile: currentSessionFile,
    ...event,
  };
  try {
    mkdirSync(dirname(eventLogPath), { recursive: true });
    appendFileSync(eventLogPath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // Ignore logging errors during teardown.
  }
}

function readExistingSessionMeta(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const lines = readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim().length > 0);
    if (lines.length === 0) return null;
    const header = JSON.parse(lines[0]);
    if (header?.type !== "session" || header?.version !== 3 || typeof header?.id !== "string") return null;
    let leaf = null;
    for (let i = lines.length - 1; i >= 1; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry && typeof entry.id === "string" && entry.id) {
          leaf = entry.id;
          break;
        }
      } catch {
        // Skip malformed trailing line.
      }
    }
    return { sessionId: header.id, leafId: leaf };
  } catch {
    return null;
  }
}

function findSessionFileById(targetId) {
  if (!existsSync(sessionDir)) return null;
  try {
    const entries = readdirSync(sessionDir);
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const fullPath = join(sessionDir, name);
      const meta = readExistingSessionMeta(fullPath);
      if (meta && meta.sessionId === targetId) {
        return { path: fullPath, ...meta };
      }
    }
  } catch {
    // Ignore unreadable directory.
  }
  return null;
}

function formatOsc7577(pairs) {
  if (!osc7577Token) return null;
  const time = Math.floor(Date.now() / 1000);
  const body = [`pid=${process.pid}`, `time=${time}`, ...pairs].join(":");
  const mac = createHash("sha256").update(`${body}:${osc7577Token}`, "utf8").digest("hex");
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

function emitOsc7577Session() {
  if (!filePersisted || !osc7577Token) return;
  const argv = ["pi", "--session", currentSessionId];
  const enc = (value) => Buffer.from(value, "utf8").toString("base64");
  const seq = formatOsc7577([`argv=${argv.map(enc).join(",")}`, `cwd=${enc(cwd)}`]);
  if (!seq) return;
  process.stdout.write(seq);
  osc7577Reported = true;
  logEvent({ event: "osc7577_emitted", argv });
}

function emitOsc7577Clear() {
  if (!osc7577Token || !osc7577Reported) return;
  const seq = formatOsc7577(["clear=1"]);
  if (seq) process.stdout.write(seq);
  osc7577Reported = false;
  logEvent({ event: "osc7577_cleared" });
}

function initSession(reason, resumeArg = null) {
  sessionSeq += 1;
  const oldSessionId = currentSessionId || null;
  filePersisted = false;
  osc7577Reported = false;
  lastEntryId = null;
  lastReplyLine = "";
  totalInputTokens = 0;
  totalOutputTokens = 0;

  if (resumeArg) {
    if (isAbsolute(resumeArg) && resumeArg.endsWith(".jsonl")) {
      currentSessionFile = resolve(resumeArg);
      const meta = readExistingSessionMeta(currentSessionFile);
      currentSessionId = meta?.sessionId || `fake-pi-${process.pid}-s${sessionSeq}`;
      lastEntryId = meta?.leafId ?? null;
      filePersisted = Boolean(meta);
    } else {
      const existing = findSessionFileById(resumeArg);
      if (existing) {
        currentSessionId = existing.sessionId;
        currentSessionFile = existing.path;
        lastEntryId = existing.leafId;
        filePersisted = true;
      } else {
        currentSessionId = resumeArg;
        const ts = new Date().toISOString().replace(/[:.]/g, "-");
        currentSessionFile = join(sessionDir, `${ts}_${currentSessionId}.jsonl`);
      }
    }
  } else {
    currentSessionId = `fake-pi-${process.pid}-s${sessionSeq}`;
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    currentSessionFile = join(sessionDir, `${ts}_${currentSessionId}.jsonl`);
  }

  logEvent({
    event: "session_init",
    reason,
    oldSessionId,
    newSessionId: currentSessionId,
    filePersisted,
    withCompanion,
  });
}

function ensureSessionFileCreated() {
  if (filePersisted) return;
  mkdirSync(dirname(currentSessionFile), { recursive: true });
  const header = {
    type: "session",
    version: 3,
    id: currentSessionId,
    timestamp: new Date().toISOString(),
    cwd,
  };
  writeFileSync(currentSessionFile, `${JSON.stringify(header)}\n`, "utf8");
  filePersisted = true;
  logEvent({ event: "session_file_created" });
}

function appendEntry(payload) {
  ensureSessionFileCreated();
  entrySeq += 1;
  const id = `fp-${process.pid}-${sessionSeq}-${entrySeq}`;
  const full = {
    id,
    parentId: lastEntryId,
    timestamp: new Date().toISOString(),
    ...payload,
  };
  lastEntryId = id;
  appendFileSync(currentSessionFile, `${JSON.stringify(full)}\n`, "utf8");
  return id;
}

function appendUserMessage(text) {
  return appendEntry({
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    },
  });
}

function appendAssistantMessage(replyText, stopReason = "stop") {
  const slashIdx = currentModel.indexOf("/");
  const provider = slashIdx > 0 ? currentModel.slice(0, slashIdx) : "fake";
  const model = slashIdx > 0 ? currentModel.slice(slashIdx + 1) : currentModel;
  totalInputTokens += 10;
  totalOutputTokens += 10;
  if (replyText) lastReplyLine = replyText;
  return appendEntry({
    type: "message",
    message: {
      role: "assistant",
      provider,
      model,
      content: [{ type: "text", text: replyText }],
      stopReason,
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
      },
      timestamp: Date.now(),
    },
  });
}

/**
 * Like real Pi (pi-agent-core `Agent.handleRunFailure`): a run that is aborted still records an assistant message with
 * `stopReason: "aborted"`, so the transcript always shows how the turn ended. Only a turn in progress writes one.
 */
function recordAbortedTurn() {
  if (working && !compacting) appendAssistantMessage("", "aborted");
  compacting = false;
}

function emitOscStatus(state) {
  process.stdout.write(`\x1b]7501;app=pi:state=${state}\x1b\\`);
}

function render() {
  emitOscStatus(working ? "working" : lastRunFailed ? "error" : "idle");
  const tokenPrefix = totalInputTokens > 0 ? `↑${totalInputTokens} ↓${totalOutputTokens} ` : "";
  const lines = [
    `Fake Pi ready (${currentSessionId})`,
    ...(lastReplyLine ? [lastReplyLine] : []),
    compacting ? COMPACTING_TOP_RULE : working ? WORKING_TOP_RULE : RULE,
    // Keep the interior empty when draft === "" so `detectPiScreenDraft` sees "empty" (NO false draft text).
    draft,
    RULE,
    cwd,
    `${tokenPrefix}0.0%/200k (auto)  ${currentModel} • ${currentThinkingLevel}`,
  ];
  process.stdout.write(`\x1b[2J\x1b[H${lines.join("\n")}\n`);
}

function finishTurn(promptText, source) {
  lastRunFailed = promptText.startsWith("FAIL:");
  appendAssistantMessage(lastRunFailed ? "" : `pi-echo: ${promptText}`, lastRunFailed ? "error" : "stop");
  if (!osc7577Reported) {
    emitOsc7577Session();
  }
  working = false;
  render();
  logEvent({ event: "turn_completed", source, text: promptText, queuedCount: queuedSteers.length });
  drainQueue();
}

function compact() {
  working = true;
  compacting = true;
  render();
  logEvent({ event: "compaction_started" });
  activeTimer = setTimeout(() => {
    activeTimer = null;
    working = false;
    compacting = false;
    appendEntry({ type: "compaction", summary: "fake summary", tokensBefore: 20 });
    render();
    logEvent({ event: "compaction_completed" });
    drainQueue();
  }, COMPACTION_MS);
}

function drainQueue() {
  if (queuedSteers.length > 0) {
    const nextSteer = queuedSteers.shift();
    activeTimer = setTimeout(() => {
      activeTimer = null;
      logEvent({ event: "steer_drained", text: nextSteer.text, source: nextSteer.source });
      startTurn(nextSteer.text, nextSteer.source);
    }, steerDrainDelayMs);
  }
}

function startTurn(promptText, source) {
  working = true;
  appendUserMessage(promptText);
  // Emit OSC 7577 AFTER the JSONL file exists on disk (mirroring real Pi 1.9.1's `reportIfNone()`).
  if (!osc7577Reported) {
    emitOsc7577Session();
  }
  render();
  logEvent({ event: "turn_started", source, text: promptText });

  activeTimer = setTimeout(() => {
    activeTimer = null;
    finishTurn(promptText, source);
  }, turnMsFor(promptText));
}

function companionState(withModels) {
  const base = {
    sessionFile: currentSessionFile,
    sessionId: currentSessionId,
    paneId: managedPaneId(),
    leafId: lastEntryId,
    idle: !working,
    hasPendingMessages: queuedSteers.length > 0,
    hasDraft: Boolean(draft.trim()),
    dialogActive: false,
    admissionPending: false,
    model: currentModel,
    thinkingLevel: currentThinkingLevel,
  };
  if (!withModels) return base;
  return { ...base, models: AVAILABLE_MODELS };
}

function refMatches(ref) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref) || typeof ref.value !== "string" || !ref.value) {
    return false;
  }
  if (ref.kind === "id") return ref.value === currentSessionId;
  return ref.kind === "path" && isAbsolute(ref.value) && resolve(ref.value) === resolve(currentSessionFile);
}

function handleCompanionRequest(request, socket) {
  const token = `${instanceUuid}.${generation}`;
  const reply = (result) => {
    if (socket.destroyed || socket.writableEnded) return;
    socket.end(
      `${JSON.stringify({
        v: PI_INPUT_PROTOCOL,
        nonce: request?.nonce,
        pid: process.pid,
        instanceId: token,
        generation,
        companionSha256,
        ...result,
      })}\n`,
    );
  };
  const refuse = (code, message) => reply({ type: "rejected", code, message });

  if (
    !request ||
    typeof request !== "object" ||
    Array.isArray(request) ||
    request.v !== PI_INPUT_PROTOCOL ||
    typeof request.nonce !== "string" ||
    !request.nonce ||
    !["inspect", "submit", "steer", "configure", "abort"].includes(request.op)
  ) {
    return refuse("bad_request", "Invalid Pi input companion request.");
  }

  const op = request.op;
  if (request.pid !== process.pid || (op !== "inspect" && request.instanceId !== token)) {
    return refuse("identity_mismatch", "The Pi input instance changed; reconnect before continuing.");
  }

  if (op === "inspect" && request.ref === undefined) {
    return reply({ type: "inspected", mode: "tui", ...companionState(request.models !== false) });
  }

  if (!refMatches(request.ref)) {
    return refuse("ref_mismatch", "The Pi session changed; reconnect before continuing.");
  }

  if (op === "inspect") {
    return reply({ type: "inspected", mode: "tui", ...companionState(request.models !== false) });
  }

  if (op === "submit") {
    const text = request.text;
    if (typeof text !== "string" || !text.trim()) {
      return refuse("empty_text", "Prompt text must not be empty.");
    }
    if (working) {
      return refuse("not_idle", "Pi is working; wait until it is idle.");
    }
    if (queuedSteers.length > 0) {
      return refuse("pending_messages", "Pi has queued messages; wait for them to finish.");
    }
    if (draft.trim()) {
      return refuse("editor_not_empty", "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.");
    }
    logEvent({ event: "companion_submit", text: text.trim() });
    startTurn(text.trim(), "companion");
    return reply({ type: "accepted" });
  }

  if (op === "steer") {
    const text = request.text;
    if (typeof text !== "string" || !text.trim()) {
      return refuse("empty_text", "Prompt text must not be empty.");
    }
    if (!working) {
      return refuse("not_working", "Pi is idle; send a normal prompt instead of steering.");
    }
    if (draft.trim()) {
      return refuse("editor_not_empty", "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.");
    }
    if (compacting) {
      logEvent({ event: "companion_steer_lost", text: text.trim() });
      return reply({ type: "accepted" });
    }
    queuedSteers.push({ text: text.trim(), source: "companion" });
    logEvent({ event: "companion_steer", text: text.trim(), queueLength: queuedSteers.length });
    return reply({ type: "accepted" });
  }

  if (op === "configure") {
    if (working) {
      return refuse("not_idle", "Pi is working; wait until it is idle.");
    }
    const { model, thinkingLevel } = request;
    if (model === undefined && thinkingLevel === undefined) {
      return refuse("bad_request", "Specify a model and/or a thinking level.");
    }
    if (model !== undefined) {
      if (typeof model !== "string" || !AVAILABLE_MODELS.some((m) => m.id === model)) {
        return refuse("unknown_model", `Pi has no available model ${String(model)}.`);
      }
      currentModel = model;
    }
    if (thinkingLevel !== undefined) {
      const target = AVAILABLE_MODELS.find((m) => m.id === currentModel) || AVAILABLE_MODELS[0];
      if (typeof thinkingLevel !== "string" || !target.thinkingLevels.includes(thinkingLevel)) {
        return refuse("invalid_thinking", `${currentModel} does not support thinking level ${String(thinkingLevel)}.`);
      }
      currentThinkingLevel = thinkingLevel;
    }
    logEvent({ event: "companion_configure", model: currentModel, thinkingLevel: currentThinkingLevel });
    return reply({ type: "configured", ...companionState(true) });
  }

  if (op === "abort") {
    if (!working && queuedSteers.length === 0) {
      return reply({ type: "idle" });
    }
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    queuedSteers.length = 0;
    recordAbortedTurn();
    working = false;
    render();
    logEvent({ event: "companion_abort" });
    return reply({ type: "stopped" });
  }
}

function cleanupCompanionSocket() {
  if (companionCleaned) return;
  companionCleaned = true;
  if (companionServer) {
    try {
      companionServer.close();
    } catch {
      // ignore
    }
    companionServer = null;
  }
  if (companionSocketPath) {
    try {
      unlinkSync(companionSocketPath);
    } catch {
      // ignore
    }
    companionSocketPath = null;
  }
  if (companionSocketDir) {
    try {
      rmdirSync(companionSocketDir);
    } catch {
      // ignore
    }
    companionSocketDir = null;
  }
}

function startCompanionServer(onReady, force = false) {
  if (!withCompanion && !force) {
    onReady?.();
    return;
  }
  if (companionServer) {
    onReady?.();
    return;
  }
  companionCleaned = false;
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  const base = xdg && isAbsolute(xdg) ? resolve(xdg) : resolve(tmpdir());
  const dir = join(base, `pi-input-${process.pid}`);
  const sockPath = join(dir, "sock");

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (existsSync(sockPath)) {
    try {
      unlinkSync(sockPath);
    } catch {
      // ignore
    }
  }

  companionSocketDir = dir;
  companionSocketPath = sockPath;

  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setEncoding("utf8");
    socket.setTimeout(3000, () => socket.destroy());
    let buffer = "";
    let handled = false;
    socket.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      handled = true;
      let parsed;
      try {
        parsed = JSON.parse(buffer.slice(0, nl));
      } catch {
        socket.end('{"type":"rejected","code":"bad_request","message":"Invalid JSON request."}\n');
        return;
      }
      handleCompanionRequest(parsed, socket);
    });
  });

  companionServer = server;
  server.listen(sockPath, () => {
    try {
      chmodSync(sockPath, 0o600);
    } catch {
      // ignore
    }
    logEvent({ event: "companion_listening", socketPath: sockPath });
    onReady?.();
  });
  server.unref();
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
    emitOsc7577Clear();
    logEvent({ event: "exiting", reason: "EXIT_NOW" });
    cleanupAndExit(0);
    return;
  }

  if (!working && text === "/reload") {
    const extPath = join(agentDir, "extensions", "paseo-mux-pi-input.ts");
    working = true;
    render();
    const finishReload = () => {
      working = false;
      render();
    };
    if (existsSync(extPath) && !companionServer) {
      startCompanionServer(() => {
        logEvent({ event: "companion_reloaded" });
        finishReload();
      }, true);
    } else {
      finishReload();
    }
    return;
  }

  if (!working && text === "/new") {
    const oldSessionId = currentSessionId;
    emitOsc7577Clear();
    generation += 1;
    initSession("/new");
    render();
    logEvent({ event: "reset_completed", command: "/new", oldSessionId, newSessionId: currentSessionId, generation });
    return;
  }

  if (!working && /^\/compact(?: |$)/.test(text)) {
    compact();
    return;
  }

  if (working) {
    queuedSteers.push({ text, source: "stdin" });
    logEvent({ event: "steer_queued", text, queueLength: queuedSteers.length });
    render();
    return;
  }

  startTurn(text, "stdin");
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

    if (!flushingCarry && buf[0] === "\x1b" && buf.length < BRACKET_START.length && BRACKET_START.startsWith(buf)) {
      rawCarry = buf;
      // A key press that stays a lone Esc (a Stop) is not the start of a bracketed paste: act on it once nothing follows.
      if (carryTimer) clearTimeout(carryTimer);
      carryTimer = setTimeout(() => {
        carryTimer = null;
        if (!rawCarry) return;
        flushingCarry = true;
        try {
          processInputChunk("");
        } finally {
          flushingCarry = false;
        }
      }, 40);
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
      } else if (buf.length === 0 && working) {
        if (activeTimer) {
          clearTimeout(activeTimer);
          activeTimer = null;
        }
        queuedSteers.length = 0;
        recordAbortedTurn();
        working = false;
        render();
        logEvent({ event: "stdin_abort" });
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
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  cleanupCompanionSocket();
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {
    // ignore
  }
  process.exit(code);
}

if (isNonTuiMode) {
  runNonTuiMode(modeValue);
} else {
  process.on("exit", () => cleanupCompanionSocket());
  process.on("SIGTERM", () => {
    logEvent({ event: "signal", signal: "SIGTERM" });
    cleanupAndExit(0);
  });
  process.on("SIGINT", () => {
    logEvent({ event: "signal", signal: "SIGINT" });
    cleanupAndExit(0);
  });
  // Trigger a benign idle footer redraw (e.g. token/status refresh after a fast reply) for tmux #533 E2E tests.
  process.on("SIGUSR1", () => {
    if (working) return;
    totalInputTokens += 1;
    render();
    logEvent({ event: "idle_redrawn", totalInputTokens });
  });

  initSession(cli.session ? "resume" : "startup", cli.session);
  if (filePersisted) {
    emitOsc7577Session();
  }

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.setEncoding("utf8");
  process.stdin.resume();
  process.stdin.on("data", (chunk) => {
    processInputChunk(chunk);
  });
  process.stdin.on("end", () => cleanupAndExit(0));

  // When running with companion, emit initial ready screen after the socket is listening to avoid startup races.
  startCompanionServer(() => render());
}
