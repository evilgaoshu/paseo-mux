import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hashGuardedScreen, isGuardedScreenHashMode } from "../../server/backend/guarded-write.js";
import {
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  WorkspaceCreatedResultSchema,
  type AgentInfo,
  type AgentStatus,
} from "../../server/backend/protocol.js";
import type { ApprovalHarnessId } from "../../server/harness/approval-options.js";
import { processInstanceId } from "../../server/harness/process-identity.js";
import { createTuiApprovalSupport } from "../../server/harness/tui-approvals.js";
import type { ApprovalContext, ConfigTarget, Decision, PaneObservation } from "../../server/harness/types.js";
import type { TmuxClient } from "../../server/tmux/client.js";
import { detectTmuxScreenStatus } from "../../server/tmux/detect.js";
import { mockBackendRequest } from "../fake-backend.js";

const SUPPORT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const TUI_FIXTURES_DIR = path.resolve(SUPPORT_DIR, "..", "fixtures", "tui");
export const TUI_REPLAY_PTY_SCRIPT = path.join(SUPPORT_DIR, "tui-replay-pty.mjs");

export const HARNESS_LABELS: Record<ApprovalHarnessId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  agy: "Antigravity",
};

export interface StaticFixtureMeta {
  schemaVersion: number;
  agent: ApprovalHarnessId;
  scenario: string;
  description: string;
  expectedStatus: AgentStatus;
  expectedDialog: boolean;
  captureMode: "safe" | "prompts";
  isolatedConfig: boolean;
  cliVersion: string;
  tmuxVersion: string;
  geometry: { cols: number; rows: number };
  captureArgs: string[];
  argv: string[];
  capturedAt: string;
  platform: string;
  paneDead: boolean;
  redactions: string[];
  screenSha256: string;
}

export interface RecordedSequenceStepMeta {
  index: number;
  label: string;
  keys: string[] | null;
  /** Text the step pasted (bracketed) instead of sending keys. */
  paste?: string;
  tmuxKeys: string[] | null;
  screenFile: string;
  screenSha256: string;
  expectedStatus: AgentStatus;
  expectedDialog: boolean;
  paneDead: boolean;
  redactions: string[];
}

export interface RecordedSequenceMeta {
  schemaVersion: number;
  kind: "sequence";
  agent: ApprovalHarnessId;
  scenario: string;
  description: string;
  captureMode: "safe" | "prompts";
  isolatedConfig: boolean;
  cliVersion: string;
  tmuxVersion: string;
  geometry: { cols: number; rows: number };
  captureArgs: string[];
  argv: string[];
  capturedAt: string;
  platform: string;
  redactions: string[];
  sequenceSha256: string;
  steps: RecordedSequenceStepMeta[];
}

export interface LoadedRecordedSequenceStep extends RecordedSequenceStepMeta {
  screen: string;
}

export interface LoadedRecordedSequence {
  meta: RecordedSequenceMeta;
  steps: LoadedRecordedSequenceStep[];
}

export function loadStaticTuiFixture(
  agent: ApprovalHarnessId,
  scenario: string,
  fixturesDir: string = TUI_FIXTURES_DIR,
): { meta: StaticFixtureMeta; screen: string } {
  const metaPath = path.join(fixturesDir, agent, `${scenario}.meta.json`);
  const screenPath = path.join(fixturesDir, agent, `${scenario}.screen.txt`);
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StaticFixtureMeta;
  const screen = fs.readFileSync(screenPath, "utf8");
  return { meta, screen };
}

export function loadRecordedTuiSequence(
  agent: ApprovalHarnessId,
  scenario: string,
  fixturesDir: string = TUI_FIXTURES_DIR,
): LoadedRecordedSequence {
  const metaPath = path.join(fixturesDir, agent, `${scenario}.meta.json`);
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as RecordedSequenceMeta;
  const steps: LoadedRecordedSequenceStep[] = meta.steps.map((step) => ({
    ...step,
    screen: fs.readFileSync(path.join(fixturesDir, step.screenFile), "utf8"),
  }));
  return { meta, steps };
}

export interface ReplayStep {
  label: string;
  screen: string;
  /** Key sequence that triggers transitioning into this step from the previous step. */
  expectKeys?: readonly string[];
  /** Simulated TUI redraw delay (ms) before this step's final screen settles. */
  redrawDelayMs?: number;
  /** Optional intermediate frames emitted during the redraw window (`[0, redrawDelayMs)`). */
  transientScreens?: readonly string[];
  /** Optional explicit status; defaults to `detectTmuxScreenStatus(agent, screen)`. */
  status?: AgentStatus;
  /**
   * Optional extra lag (ms) after the screen transitions before the backend status leaves `"blocked"`.
   * Reproduces the real tmux/herdr-core post-approval redraw window where status briefly remains `"blocked"`.
   */
  statusDelayMs?: number;
  /** Drop the first N incoming key writes before matching `expectKeys` (for fail-closed tests). */
  dropKeyCount?: number;
  /** Optional cyclic screens rendered repeatedly on `backgroundIntervalMs` while staying on this step (e.g. animated spinner). */
  backgroundFrames?: readonly string[];
  /** Interval (ms) between `backgroundFrames` redraws in the real PTY driver. */
  backgroundIntervalMs?: number;
  /** For the real PTY process: exit cleanly once this step has rendered. */
  exitAfter?: boolean;
}

export interface ReplayScript {
  agent: ApprovalHarnessId;
  label?: string;
  steps: ReplayStep[];
}

export type StepOverride = Partial<
  Pick<
    ReplayStep,
    | "expectKeys"
    | "redrawDelayMs"
    | "transientScreens"
    | "status"
    | "statusDelayMs"
    | "dropKeyCount"
    | "backgroundFrames"
    | "backgroundIntervalMs"
    | "exitAfter"
    | "screen"
  >
>;

/**
 * Build a `ReplayScript` from a checked-in recorded interactive sequence, with optional per-step overrides
 * (such as `redrawDelayMs: 150`, `transientScreens`, or `statusDelayMs` to simulate post-approval redraw windows).
 */
export function sequenceToReplayScript(
  sequence: LoadedRecordedSequence,
  stepOverrides: Record<number | string, StepOverride> = {},
): ReplayScript {
  const steps: ReplayStep[] = sequence.steps.map((step, idx) => {
    const override = stepOverrides[idx] ?? stepOverrides[step.label] ?? {};
    return {
      label: step.label,
      screen: override.screen ?? step.screen,
      ...(step.keys ? { expectKeys: step.keys } : {}),
      status: override.status ?? step.expectedStatus,
      ...(step.paneDead ? { exitAfter: true } : {}),
      ...override,
    };
  });
  return {
    agent: sequence.meta.agent,
    label: HARNESS_LABELS[sequence.meta.agent],
    steps,
  };
}

interface ScheduledEvent {
  atMs: number;
  apply: () => void;
}

export interface DeterministicReplayOptions {
  pid?: number;
  terminalId?: string;
  paneId?: string;
  /** Explicit initial status override; defaults to step[0].status or `detectTmuxScreenStatus`. */
  initialStatus?: AgentStatus;
  /** Optional injectable local OS process identity reader override for tests. */
  readProcessInstanceId?: (pid: number) => Promise<string>;
  /** Optional callback invoked right before each `pane.read` reply (e.g. for TOCTOU mutation tests). */
  onRead?: (readCount: number, api: { setScreen: (screen: string) => void; setStatus: (status: AgentStatus) => void }) => void;
  /** Optional callback invoked right before each `pane.guarded_send_keys` hash check (simulates live redraws/TOCTOU between read and write). */
  onBeforeGuardedSend?: (
    sendCount: number,
    params: Record<string, unknown>,
    api: { setScreen: (screen: string) => void; setStatus: (status: AgentStatus) => void },
  ) => void;
}

/**
 * Deterministic in-process PTY replay driver with a controllable virtual clock.
 * Consumes recorded interactive frame sequences (or custom `ReplayScript`s), verifies guarded writes
 * with `hashGuardedScreen` + PID matching, responds to incoming keypresses according to the script,
 * and simulates TUI redraw windows (e.g. 150ms) with zero wall-clock waiting.
 */
export function createDeterministicTuiReplayDriver(script: ReplayScript, opts: DeterministicReplayOptions = {}) {
  if (script.steps.length === 0) {
    throw new Error("ReplayScript must contain at least one step");
  }
  const label = script.label ?? HARNESS_LABELS[script.agent];
  const terminalId = opts.terminalId ?? "tmux:%1";
  const paneId = opts.paneId ?? terminalId;
  let livePid = opts.pid ?? 5150;
  let nowMs = 0;
  let stepIndex = 0;
  let currentScreen = script.steps[0]!.screen;
  let currentStatus: AgentStatus =
    opts.initialStatus ?? script.steps[0]!.status ?? detectTmuxScreenStatus(script.agent, currentScreen);
  let readCount = 0;
  let guardedSendCount = 0;
  let droppedForNext = 0;
  let pendingKeys: string[] = [];
  const sentKeys: string[][] = [];
  const rawCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const scheduled: ScheduledEvent[] = [];

  const flushEventsUpTo = (targetMs: number) => {
    nowMs = Math.max(nowMs, targetMs);
    scheduled.sort((a, b) => a.atMs - b.atMs);
    while (scheduled.length > 0 && scheduled[0]!.atMs <= nowMs) {
      const next = scheduled.shift()!;
      next.apply();
    }
  };

  const scheduleAt = (delayMs: number, apply: () => void) => {
    if (delayMs <= 0) {
      apply();
      return;
    }
    scheduled.push({ atMs: nowMs + delayMs, apply });
  };

  const advanceMs = (ms: number) => {
    flushEventsUpTo(nowMs + Math.max(0, ms));
  };

  const sleep = async (ms: number, signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) throw new Error("aborted");
    advanceMs(ms);
  };

  const applyIncomingKeys = (keys: readonly string[]) => {
    const nextStep = script.steps[stepIndex + 1];
    if (!nextStep?.expectKeys || nextStep.expectKeys.length === 0) return;

    const dropLimit = nextStep.dropKeyCount ?? 0;
    if (droppedForNext < dropLimit) {
      droppedForNext += 1;
      return;
    }

    for (const rawKey of keys) {
      const key = rawKey.trim().toLowerCase();
      pendingKeys.push(key);
      const expected = nextStep.expectKeys;
      const matchesPrefix = pendingKeys.every((k, i) => k === expected[i]?.toLowerCase());
      if (!matchesPrefix) {
        pendingKeys = key === expected[0]?.toLowerCase() ? [key] : [];
      }
      if (pendingKeys.length < expected.length) continue;

      pendingKeys = [];
      droppedForNext = 0;
      const targetStepIndex = stepIndex + 1;
      const delayMs = Math.max(0, nextStep.redrawDelayMs ?? 0);
      const transients = nextStep.transientScreens ?? [];
      const nextStatus = nextStep.status ?? detectTmuxScreenStatus(script.agent, nextStep.screen);
      const statusDelayMs = Math.max(0, nextStep.statusDelayMs ?? 0);

      if (transients.length > 0) {
        const sliceMs = delayMs > 0 ? Math.max(1, Math.floor(delayMs / (transients.length + 1))) : 0;
        transients.forEach((screen, idx) => {
          scheduleAt(idx * sliceMs, () => {
            currentScreen = screen;
          });
        });
      }

      scheduleAt(delayMs, () => {
        stepIndex = targetStepIndex;
        currentScreen = nextStep.screen;
        if (statusDelayMs === 0) {
          currentStatus = nextStatus;
        } else {
          scheduleAt(statusDelayMs, () => {
            currentStatus = nextStatus;
          });
        }
      });
      break;
    }
  };

  const makeAgentInfo = (): AgentInfo => ({
    terminal_id: terminalId,
    pane_id: paneId,
    agent: script.agent,
    name: `${script.agent}-replay`,
    cwd: "/tmp/pmx-workspace",
    foreground_cwd: "/tmp/pmx-workspace",
    title: null,
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: script.agent,
    agent_status: currentStatus,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `tmux:${script.agent}`, agent: script.agent, kind: "id", value: "s-replay" },
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: null,
    revision: 1,
  });

  const controller = new AbortController();
  const pane: PaneObservation = {
    terminalId,
    paneId: () => paneId,
    request: mockBackendRequest(async (method: string, params: Record<string, unknown> = {}) => {
      rawCalls.push({ method, params });
      if (method === "pane.read") {
        readCount += 1;
        const snapshot = currentScreen;
        opts.onRead?.(readCount, {
          setScreen: (screen) => {
            currentScreen = screen;
          },
          setStatus: (status) => {
            currentStatus = status;
          },
        });
        return { type: "pane_read", read: { pane_id: paneId, text: snapshot } };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent: makeAgentInfo() };
      }
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: {
            pane_id: paneId,
            foreground_process_group_id: livePid,
            tty: "/dev/pts/replay",
            foreground_processes: [{ pid: livePid, name: script.agent }],
          },
        };
      }
      if (method === "pane.guarded_send_keys") {
        guardedSendCount += 1;
        opts.onBeforeGuardedSend?.(guardedSendCount, params, {
          setScreen: (screen) => {
            currentScreen = screen;
          },
          setStatus: (status) => {
            currentStatus = status;
          },
        });
        if (typeof params.expected_pid === "number" && params.expected_pid !== livePid) {
          return { type: "rejected", mode: "best-effort", code: "process_changed", message: "PID changed" };
        }
        if (params.screen_hash_mode !== undefined && !isGuardedScreenHashMode(params.screen_hash_mode)) {
          return {
            type: "rejected",
            mode: "best-effort",
            code: "unavailable",
            message: `Invalid screen_hash_mode: ${String(params.screen_hash_mode)}`,
          };
        }
        const hashMode = params.screen_hash_mode ?? "raw";
        if (params.expected_screen_hash !== hashGuardedScreen(currentScreen, hashMode)) {
          return {
            type: "rejected",
            mode: "best-effort",
            code: "screen_changed",
            message: "The terminal screen changed before keys were sent.",
          };
        }
        const keys = [...(params.keys as string[])];
        sentKeys.push(keys);
        applyIncomingKeys(keys);
        return { type: "ok", mode: "best-effort" };
      }
      return {};
    }),
    signal: controller.signal,
  };

  const target: ConfigTarget = {
    pid: livePid,
    ref: { kind: "id", value: "s-replay" },
    instanceId: `${livePid}@1`,
  };
  let liveInstanceId = target.instanceId;

  const support = createTuiApprovalSupport({
    label,
    harness: script.agent,
    sleep,
    readProcessInstanceId: opts.readProcessInstanceId ?? (async () => liveInstanceId),
  });

  const ctx = (): ApprovalContext => ({ pane, status: currentStatus });

  const snap = async (cursor: number | null = null) => {
    const res = await support.snapshotApprovals!(target, cursor, controller.signal, ctx());
    if (res === "unsupported") throw new Error("unexpected unsupported");
    return res;
  };

  const resolve = (id: string, decision: "allow" | "deny" | Decision) =>
    support.resolveApproval!(
      target,
      id,
      typeof decision === "string" ? { type: decision } : decision,
      controller.signal,
      ctx(),
    );

  return {
    pane,
    target,
    signal: controller.signal,
    support,
    ctx,
    snap,
    resolve,
    sleep,
    advanceMs,
    sentKeys,
    rawCalls,
    get nowMs() {
      return nowMs;
    },
    get stepIndex() {
      return stepIndex;
    },
    get currentScreen() {
      return currentScreen;
    },
    get currentStatus() {
      return currentStatus;
    },
    setScreen(screen: string) {
      currentScreen = screen;
    },
    setStatus(status: AgentStatus) {
      currentStatus = status;
    },
    setPid(pid: number) {
      livePid = pid;
    },
    setInstanceId(instanceId: string) {
      liveInstanceId = instanceId;
    },
  };
}

export interface TmuxReplayPaneHandle {
  workspaceId: string;
  paneId: string;
  fgPid: number;
  target: ConfigTarget;
  readVisible: () => Promise<string>;
  readKeyLog: () => Promise<Array<{ ts: number; type: string; key?: string; stepIndex?: number; label?: string }>>;
  close: () => Promise<void>;
}

/**
 * Launch `tui-replay-pty.mjs` inside a real isolated tmux pane via `TmuxClient`, wait for the initial frame
 * to render and the foreground process group PID to register, and return a handle usable directly with
 * `createTuiApprovalSupport` or `ApprovalController`.
 */
export async function launchTmuxReplayPane(
  client: TmuxClient,
  script: ReplayScript,
  opts: {
    workDir: string;
    readyNeedle: string;
    label?: string;
    timeoutMs?: number;
  },
): Promise<TmuxReplayPaneHandle> {
  const timeoutMs = opts.timeoutMs ?? 8000;
  const runId = `${script.agent}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const scriptFile = path.join(opts.workDir, `replay-${runId}.json`);
  const logFile = path.join(opts.workDir, `replay-${runId}.jsonl`);

  await fsp.writeFile(
    scriptFile,
    JSON.stringify({
      logFile,
      steps: script.steps.map((step) => ({
        label: step.label,
        screen: step.screen,
        ...(step.expectKeys ? { expectKeys: [...step.expectKeys] } : {}),
        ...(step.redrawDelayMs !== undefined ? { redrawDelayMs: step.redrawDelayMs } : {}),
        ...(step.transientScreens ? { transientScreens: [...step.transientScreens] } : {}),
        ...(step.dropKeyCount !== undefined ? { dropKeyCount: step.dropKeyCount } : {}),
        ...(step.backgroundFrames ? { backgroundFrames: [...step.backgroundFrames] } : {}),
        ...(step.backgroundIntervalMs !== undefined ? { backgroundIntervalMs: step.backgroundIntervalMs } : {}),
        ...(step.exitAfter ? { exitAfter: true } : {}),
      })),
    }),
    "utf8",
  );
  await fsp.writeFile(logFile, "", "utf8");

  const createdWs = WorkspaceCreatedResultSchema.parse(
    await client.createWorkspace({ cwd: opts.workDir, label: opts.label ?? `replay-${script.agent}` }),
  );
  const workspaceId = createdWs.workspace.workspace_id;
  const paneId = createdWs.root_pane.pane_id;

  const readVisible = async (): Promise<string> =>
    PaneReadResultSchema.parse(await client.readPane(paneId, { source: "visible", stripAnsi: true })).read.text;

  try {
    const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(TUI_REPLAY_PTY_SCRIPT)} ${JSON.stringify(scriptFile)}`;
    await client.sendText(paneId, cmd, {}, false);
    await client.paneSendKeys(paneId, ["Enter"]);

    const deadline = Date.now() + timeoutMs;
    let lastScreen = "";
    let ready = false;
    while (Date.now() < deadline) {
      lastScreen = await readVisible();
      if (lastScreen.includes(opts.readyNeedle)) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!ready) {
      throw new Error(`tmux replay pane did not render "${opts.readyNeedle}" within ${timeoutMs}ms; last screen:\n${lastScreen}`);
    }

    let fgPid = 0;
    const pidDeadline = Date.now() + 5000;
    while (Date.now() < pidDeadline) {
      const proc = PaneProcessInfoResultSchema.parse(await client.paneProcessInfo(paneId)).process_info;
      const candidate = proc.foreground_process_group_id ?? 0;
      if (candidate > 0 && candidate !== (proc.shell_pid ?? 0)) {
        fgPid = candidate;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    if (fgPid <= 0) {
      throw new Error(`tmux replay pane foreground PID did not settle for ${paneId}`);
    }

    const target: ConfigTarget = {
      pid: fgPid,
      ref: { kind: "id", value: `replay:${paneId}` },
      instanceId: await processInstanceId(fgPid, { fresh: true }),
    };

    return {
      workspaceId,
      paneId,
      fgPid,
      target,
      readVisible,
      readKeyLog: async () => {
        const raw = await fsp.readFile(logFile, "utf8").catch(() => "");
        return raw
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { ts: number; type: string; key?: string; stepIndex?: number; label?: string });
      },
      close: async () => {
        await client.closeWorkspace(workspaceId).catch(() => undefined);
      },
    };
  } catch (error) {
    await client.closeWorkspace(workspaceId).catch(() => undefined);
    throw error;
  }
}
