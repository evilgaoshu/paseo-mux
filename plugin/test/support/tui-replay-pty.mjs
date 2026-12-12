#!/usr/bin/env node
// Real-PTY TUI replay driver for tmux integration and daemon E2E tests.
// Runs inside a live tmux pane, renders recorded TUI screens, decodes real terminal keypresses
// (arrows, Enter, Esc, digits), and advances frames with test-controlled redraw timing.
import fs from "node:fs";

const scriptPath = process.argv[2];
if (!scriptPath) {
  process.stderr.write("Usage: node tui-replay-pty.mjs <script.json>\n");
  process.exit(2);
}

/**
 * @typedef {{
 *   label: string;
 *   screen: string;
 *   expectKeys?: string[];
 *   redrawDelayMs?: number;
 *   transientScreens?: string[];
 *   dropKeyCount?: number;
 *   backgroundFrames?: string[];
 *   backgroundIntervalMs?: number;
 *   exitAfter?: boolean;
 * }} PtyReplayStep
 *
 * @typedef {{
 *   steps: PtyReplayStep[];
 *   logFile?: string;
 * }} PtyReplayScript
 */

/** @type {PtyReplayScript} */
const script = JSON.parse(fs.readFileSync(scriptPath, "utf8"));
if (!Array.isArray(script.steps) || script.steps.length === 0) {
  process.stderr.write("Replay script must contain at least one step\n");
  process.exit(2);
}

/** @param {string} screen */
function renderScreen(screen) {
  const normalized = screen.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  // Clear screen + home cursor, then draw with explicit CRLF so column 0 aligns on Linux and macOS PTYs.
  process.stdout.write(`\x1b[2J\x1b[H${normalized.replace(/\n/g, "\r\n")}`);
}

/** @param {Record<string, unknown>} event */
function logEvent(event) {
  if (!script.logFile) return;
  try {
    fs.appendFileSync(script.logFile, `${JSON.stringify({ ts: Date.now(), ...event })}\n`, "utf8");
  } catch {
    // Best-effort diagnostics log.
  }
}

let currentStepIdx = 0;
let pendingKeys = /** @type {string[]} */ ([]);
let droppedForCurrentNext = 0;
let transitioning = false;
/** @type {Set<ReturnType<typeof setTimeout>>} */
const timers = new Set();
/** @type {ReturnType<typeof setInterval> | null} */
let bgTimer = null;

function stopBackgroundLoop() {
  if (bgTimer !== null) {
    clearInterval(bgTimer);
    bgTimer = null;
  }
}

/** @param {PtyReplayStep} step */
function startBackgroundLoop(step) {
  stopBackgroundLoop();
  const frames = Array.isArray(step.backgroundFrames) ? step.backgroundFrames : [];
  if (frames.length === 0) return;
  const intervalMs = Math.max(15, step.backgroundIntervalMs ?? 50);
  let frameIdx = 0;
  bgTimer = setInterval(() => {
    if (transitioning) return;
    const screen = frames[frameIdx % frames.length];
    frameIdx += 1;
    renderScreen(screen);
  }, intervalMs);
}

/** @param {() => void} fn @param {number} ms */
function schedule(fn, ms) {
  const t = setTimeout(() => {
    timers.delete(t);
    fn();
  }, ms);
  timers.add(t);
  return t;
}

function cleanupAndExit(code = 0) {
  stopBackgroundLoop();
  for (const t of timers) clearTimeout(t);
  timers.clear();
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
  } catch {
    // Ignore teardown errors on closed TTY.
  }
  process.exit(code);
}

process.on("SIGTERM", () => cleanupAndExit(0));
process.on("SIGINT", () => cleanupAndExit(0));

/** @param {string} key */
function handleKey(key) {
  logEvent({ type: "key", key, stepIndex: currentStepIdx });
  if (key === "ctrl+c") {
    cleanupAndExit(0);
    return;
  }
  if (transitioning) return;

  const nextStep = script.steps[currentStepIdx + 1];
  if (!nextStep || !Array.isArray(nextStep.expectKeys) || nextStep.expectKeys.length === 0) {
    return;
  }

  const dropLimit = nextStep.dropKeyCount ?? 0;
  if (droppedForCurrentNext < dropLimit) {
    droppedForCurrentNext += 1;
    logEvent({ type: "dropped", key, stepIndex: currentStepIdx });
    return;
  }

  pendingKeys.push(key);
  const expected = nextStep.expectKeys;
  // Keep sliding window matching prefix of expected keys.
  const matchesPrefix = pendingKeys.every((k, i) => k === expected[i]);
  if (!matchesPrefix) {
    // Restart match if the latest key matches expected[0].
    pendingKeys = key === expected[0] ? [key] : [];
  }
  if (pendingKeys.length < expected.length) return;

  pendingKeys = [];
  droppedForCurrentNext = 0;
  transitioning = true;
  stopBackgroundLoop();

  const delayMs = Math.max(0, nextStep.redrawDelayMs ?? 0);
  const transients = Array.isArray(nextStep.transientScreens) ? nextStep.transientScreens : [];

  const finishTransition = () => {
    currentStepIdx += 1;
    transitioning = false;
    renderScreen(nextStep.screen);
    logEvent({ type: "frame", stepIndex: currentStepIdx, label: nextStep.label });
    startBackgroundLoop(nextStep);
    if (nextStep.exitAfter) {
      schedule(() => cleanupAndExit(0), 50);
    }
  };

  if (delayMs === 0 && transients.length === 0) {
    finishTransition();
    return;
  }

  if (transients.length > 0) {
    const sliceMs = Math.max(10, Math.floor(delayMs / (transients.length + 1)));
    transients.forEach((screen, idx) => {
      schedule(() => {
        renderScreen(screen);
        logEvent({ type: "transient", stepIndex: currentStepIdx, transientIndex: idx });
      }, idx * sliceMs);
    });
  }
  schedule(finishTransition, delayMs);
}

// Render initial frame immediately.
renderScreen(script.steps[0].screen);
logEvent({ type: "frame", stepIndex: 0, label: script.steps[0].label });
startBackgroundLoop(script.steps[0]);

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
}
process.stdin.setEncoding("utf8");
process.stdin.resume();

let escBuffer = "";
/** @type {ReturnType<typeof setTimeout> | null} */
let escTimer = null;

function flushEscBuffer() {
  if (escTimer !== null) {
    clearTimeout(escTimer);
    escTimer = null;
  }
  if (!escBuffer) return;
  const buf = escBuffer;
  escBuffer = "";
  if (buf === "\x1b") {
    handleKey("esc");
  }
}

/** @param {string} chunk */
function processInputChunk(chunk) {
  // Strip bracketed paste wrappers if any.
  const data = escBuffer + chunk.replace(/\x1b\[20[01]~/g, "");
  escBuffer = "";
  if (escTimer !== null) {
    clearTimeout(escTimer);
    escTimer = null;
  }

  let i = 0;
  while (i < data.length) {
    const ch = data[i];
    if (ch === "\x1b") {
      if (i + 1 >= data.length) {
        // Possible lone Escape or split CSI sequence; wait briefly before emitting "esc".
        escBuffer = "\x1b";
        escTimer = setTimeout(flushEscBuffer, 35);
        return;
      }
      const next = data[i + 1];
      if (next === "[" || next === "O") {
        if (i + 2 >= data.length) {
          escBuffer = data.slice(i);
          escTimer = setTimeout(flushEscBuffer, 35);
          return;
        }
        const code = data[i + 2];
        if (code === "A") {
          handleKey("up");
          i += 3;
          continue;
        }
        if (code === "B") {
          handleKey("down");
          i += 3;
          continue;
        }
        if (code === "C") {
          handleKey("right");
          i += 3;
          continue;
        }
        if (code === "D") {
          handleKey("left");
          i += 3;
          continue;
        }
        if (code === "Z") {
          handleKey("shift+tab");
          i += 3;
          continue;
        }
        // Skip unknown CSI/SS3 sequence cleanly.
        let end = i + 2;
        while (end < data.length && !/[@-~]/.test(data[end])) end += 1;
        i = Math.min(data.length, end + 1);
        continue;
      }
      handleKey("esc");
      i += 1;
      continue;
    }

    if (ch === "\x03") {
      handleKey("ctrl+c");
      return;
    }
    if (ch === "\r" || ch === "\n") {
      handleKey("enter");
      i += 1;
      continue;
    }
    if (ch === "\t") {
      handleKey("tab");
      i += 1;
      continue;
    }
    if (ch === " ") {
      handleKey("space");
      i += 1;
      continue;
    }
    if (ch >= "!" && ch <= "~") {
      handleKey(ch.toLowerCase());
    }
    i += 1;
  }
}

process.stdin.on("data", processInputChunk);
