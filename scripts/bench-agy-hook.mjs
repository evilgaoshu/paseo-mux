#!/usr/bin/env node
// Local micro-benchmark for Antigravity (`agy`) hook latency:
// compares pure POSIX `sh` fast-exit paths against full `python3` fallthrough paths.
// Informational only — never asserts strict wall-clock thresholds in CI.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildShellHookScript } from "../plugin/scripts/install-tmux-hooks.mjs";

const runsArg = process.argv.find((a) => a.startsWith("--runs="));
const RUNS = Math.max(5, Number(runsArg?.slice("--runs=".length) ?? 30) || 30);
const WARMUP = 3;

/**
 * @param {number[]} values
 */
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  /** @param {number} p */
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
  return {
    min: sorted[0],
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted[sorted.length - 1],
  };
}

/**
 * @param {string} shellBin
 * @param {string} scriptPath
 * @param {string} payload
 * @param {NodeJS.ProcessEnv} env
 */
function measure(shellBin, scriptPath, payload, env) {
  const samples = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    const t0 = performance.now();
    const res = spawnSync(shellBin, [scriptPath], {
      input: payload,
      env,
      encoding: "utf8",
    });
    const elapsed = performance.now() - t0;
    if (res.status !== 0 || res.stdout !== "{}\n") {
      throw new Error(
        `Unexpected hook result (${shellBin}): status=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
      );
    }
    if (i >= WARMUP) samples.push(elapsed);
  }
  return summarize(samples);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pmx-agy-bench-"));
try {
  const scriptPath = path.join(tmpDir, "agy-hook.sh");
  const stateDir = path.join(tmpDir, "tmux-sessions");
  const script = buildShellHookScript({
    agent: "agy",
    idFields: ["conversationId", "conversation_id"],
    pathFields: ["transcriptPath", "transcript_path"],
    emitEmptyJson: true,
  });
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });

  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    HOME: tmpDir,
    TMUX_PANE: "%42",
    PASEO_MUX_TMUX_STATE_DIR: stateDir,
  };
  delete env.HERDR_ENV;

  const cases = [
    {
      name: "sh fast-exit: PreInvocation (invocationNum=2)",
      payload: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1234",
        invocationNum: 2,
        lastUserInput: "Fix the failing unit test in server/turns.ts",
        workspacePaths: ["/Users/dev/project"],
      }),
    },
    {
      name: "sh fast-exit: subagent SessionStart",
      payload: JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-5678",
        rootConversationId: "main-conv-1234",
        workspacePaths: ["/Users/dev/project"],
      }),
    },
    {
      name: "sh fast-exit: subagent PreInvocation (invocationNum=0)",
      payload: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "sub-conv-5678",
        rootConversationId: "main-conv-1234",
        invocationNum: 0,
        lastUserInput: "Inspect module dependencies",
      }),
    },
    {
      name: "python3 fallback fast-exit: escaped JSON (invocationNum=2)",
      payload: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1234",
        invocationNum: 2,
        lastUserInput: 'check "quoted" path C:\\src',
      }),
    },
    {
      name: "python3 full flow: main SessionStart (writes state)",
      payload: JSON.stringify({
        hookEventName: "SessionStart",
        conversationId: "main-conv-1234",
        workspacePaths: ["/Users/dev/project"],
      }),
    },
    {
      name: "python3 full flow: main PreInvocation (invocationNum=0, writes state)",
      payload: JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1234",
        rootConversationId: "main-conv-1234",
        invocationNum: 0,
        lastUserInput: "Run the test suite",
        workspacePaths: ["/Users/dev/project"],
      }),
    },
  ];

  const shells = ["/bin/sh"];
  if (fs.existsSync("/bin/dash")) shells.push("/bin/dash");

  for (const shellBin of shells) {
    console.log(`\n=== ${shellBin} (${RUNS} runs, ${WARMUP} warmup) ===`);
    for (const c of cases) {
      const s = measure(shellBin, scriptPath, c.payload, env);
      console.log(
        `${c.name.padEnd(64)} min=${s.min.toFixed(1)}ms  p50=${s.p50.toFixed(1)}ms  p95=${s.p95.toFixed(1)}ms  max=${s.max.toFixed(1)}ms`,
      );
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
