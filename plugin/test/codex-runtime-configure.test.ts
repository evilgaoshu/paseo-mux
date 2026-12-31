import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderEventSchema, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import type { AgentInfo, PaneProcessInfo } from "../server/backend/protocol.js";
import { bindingOf } from "../server/binding.js";
import { ModelCache } from "../server/config.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { parseCodexScreenConfig } from "../server/harness/codex/configure.js";
import { createCodexIncrementalParser, parseCodexSnapshot } from "../server/harness/codex/transcript.js";
import type { HarnessConfig, HarnessModel } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { MUX_METADATA_KEY } from "../shared/contracts.js";
import { NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import { mockBackendRequest } from "./fake-backend.js";
import { REAL_TMUX_CAPS, realBackendCapabilities } from "./support/backend-caps.js";

const CODEX_MODELS: readonly HarnessModel[] = [
  {
    id: "gpt-5.6-luna",
    label: "GPT-5.6-Luna",
    thinkingLevels: ["low", "medium", "high"],
    allowThinkingOff: false,
    defaultThinkingLevel: "low",
    contextWindow: 200_000,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6-Luna",
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    allowThinkingOff: false,
    defaultThinkingLevel: "medium",
    contextWindow: 400_000,
  },
  {
    id: "gpt-6-sol",
    label: "GPT-6-Sol",
    thinkingLevels: ["low", "medium", "high", "xhigh", "ultra"],
    allowThinkingOff: false,
    defaultThinkingLevel: "high",
    contextWindow: 400_000,
  },
];

const CODEX_CATALOG: HarnessConfig = {
  model: "gpt-5.6-luna",
  thinkingLevel: "low",
  models: CODEX_MODELS,
};

const BASE_SESSION_CONFIG = {
  cwd: "/work",
  env: { PASEO_AGENT_ID: "paseo-codex-1" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function codexIdleScreen(opts: {
  promptText?: string;
  footer?: string;
  historyLines?: readonly string[];
  ansi?: boolean;
} = {}): string {
  const promptBody = opts.promptText ?? (opts.ansi ? "\x1b[2mAsk Codex to do anything\x1b[0m" : "Ask Codex to do anything");
  const footer = opts.footer ?? "GPT-5.6-Luna low · /work";
  const lines = [
    ...(opts.historyLines ?? []),
    `› ${promptBody}`,
    "",
    footer,
  ];
  return lines.join("\n");
}

function makeCodexAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "tmux:%1",
    pane_id: "tmux:%1",
    agent: "codex",
    name: "codex-demo",
    agent_status: "idle",
    agent_session: null,
    workspace_id: "tmux:ws:$0",
    tab_id: "tmux:tab:@0",
    focused: true,
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 0,
    completion_seq: null,
    cwd: "/work",
    revision: 0,
    ...overrides,
  };
}

function makeCodexProcess(paneId: string, pid = 4242): PaneProcessInfo {
  return {
    pane_id: paneId,
    foreground_process_group_id: pid,
    tty: "/dev/ttys009",
    foreground_processes: [{ pid, name: "codex", argv: ["codex", "--no-daemon"] }],
  };
}

const sessions: MuxHarnessSession[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function createCodexRig(options: {
  backend?: "tmux" | "herdr-core" | "none";
  capabilitiesOverride?: Partial<BackendCapabilities>;
  agent?: Partial<AgentInfo>;
  initialScreen?: string;
  readFails?: boolean;
  catalog?: HarnessConfig | null;
  rolloutFile?: string;
  codexHome?: string;
  pid?: number;
  onSendText?: (params: Record<string, unknown>) => void;
  onGuardedKeys?: (params: Record<string, unknown>) =>
    | { type: "ok"; mode: "best-effort" }
    | { type: "rejected"; mode: "best-effort"; code: "screen_changed" | "process_changed" | "unavailable"; message: string };
  negotiatedCapabilities?: readonly string[];
  now?: () => number;
} = {}) {
  const isHerdr = options.backend === "herdr-core";
  const terminalId = options.agent?.terminal_id ?? (isHerdr ? "hc:t1" : "tmux:%1");
  const paneId = options.agent?.pane_id ?? terminalId;
  const workspaceId = options.agent?.workspace_id ?? (isHerdr ? "hc:ws:main" : "tmux:ws:$0");
  const baseCaps: BackendCapabilities =
    options.backend === "none"
      ? { ...REAL_TMUX_CAPS, guardedWrite: "none" }
      : isHerdr
        ? realBackendCapabilities("herdr-core", paneId)
        : realBackendCapabilities("tmux", paneId);
  const caps: BackendCapabilities = options.capabilitiesOverride
    ? { ...baseCaps, ...options.capabilitiesOverride }
    : baseCaps;
  let pid = options.pid ?? 4242;
  const agent = makeCodexAgent({
    terminal_id: terminalId,
    pane_id: paneId,
    workspace_id: workspaceId,
    ...(options.rolloutFile
      ? { agent_session: { source: "codex", agent: "codex", kind: "path", value: options.rolloutFile } }
      : {}),
    ...options.agent,
  });

  let screen = options.initialScreen ?? codexIdleScreen({ ansi: !isHerdr });
  let readFails = options.readFails ?? false;
  const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
  const events: ProviderEvent[] = [];
  const metadataPatches: Array<Record<string, unknown>> = [];

  const cache = new ModelCache({ canLaunch: true, permissionModes: codexAdapter.permissionModes });
  if (options.catalog !== null) {
    cache.update(options.catalog ?? CODEX_CATALOG);
  }

  const host = options.codexHome
    ? { home: options.codexHome, env: { CODEX_HOME: options.codexHome } }
    : undefined;

  const isRemote = terminalId.startsWith("hc:remote-");
  const adapter = {
    ...codexAdapter,
    ...(options.catalog === null ? { readCatalog: async () => null } : {}),
    ...(host
      ? {
          resolveTranscript: (ref: Parameters<typeof codexAdapter.resolveTranscript>[0], ctx: Parameters<typeof codexAdapter.resolveTranscript>[1]) =>
            codexAdapter.resolveTranscript(ref, { ...ctx, ...host }),
        }
      : {}),
    inspectInput: async () => ({ pid, instanceId: isRemote ? `remote:remote-box:${pid}@100` : `${pid}@100` }),
  };

  const session = new MuxHarnessSession("codex-test", bindingOf(agent, adapter), {
    adapter,
    modelCache: cache,
    ...(host ? { host } : {}),
    capabilities: () => caps,
    promptSettleMs: 1,
    configureTimeoutMs: 180,
    configurePollMs: 15,
    ...(options.now ? { now: options.now } : {}),
    ...(options.negotiatedCapabilities ? { negotiatedCapabilities: options.negotiatedCapabilities } : {}),
    getPaseo: () => ({
      agents: {
        ref: () => ({
          respondToPermission: async () => {},
          setMetadata: async (patch) => {
            metadataPatches.push(patch as Record<string, unknown>);
          },
        }),
      },
    }),
    listAgents: async () => [agent],
    subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
    emit: (event) => events.push(ProviderEventSchema.parse(event)),
    request: mockBackendRequest(async (method, params) => {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "pane.process_info") {
        return { type: "pane_process_info", process_info: makeCodexProcess(paneId, pid) };
      }
      if (method === "pane.process_identity") {
        return {
          type: "pane_process_identity",
          supported: true,
          remote: isRemote,
          host: isRemote ? "remote-box" : null,
          pid,
          instanceId: isRemote ? `remote:remote-box:${pid}@100` : `${pid}@100`,
          tty: "/dev/ttys009",
        };
      }
      if (method === "agent.get") {
        return { type: "agent_info", agent };
      }
      if (method === "pane.read") {
        if (readFails) throw new Error("pane.read failed");
        return { type: "pane_read", read: { pane_id: paneId, text: screen } };
      }
      if (method === "pane.send_text") {
        writes.push({ method, params: p });
        if (typeof p.expected_pid === "number" && p.expected_pid !== pid) {
          const { BackendError } = await import("../server/backend/types.js");
          throw new BackendError("process_changed", "Foreground process changed");
        }
        const isUltra = /^\s*»/m.test(screen) && /^\s*U\s+L\s+T\s+R\s+A\s*$/m.test(screen);
        screen = isUltra
          ? `» ${String(p.text ?? "")}\n\n                    U L T R A`
          : codexIdleScreen({ promptText: String(p.text ?? ""), ansi: false });
        options.onSendText?.(p);
        return { type: "ok" };
      }
      if (method === "pane.guarded_send_keys") {
        writes.push({ method, params: p });
        if (options.onGuardedKeys) {
          return options.onGuardedKeys(p);
        }
        return { type: "ok", mode: "best-effort" };
      }
      if (method === "agent.prompt") {
        writes.push({ method, params: p });
        return { type: "agent_prompted", agent };
      }
      return { type: "ok" };
    }),
  });
  sessions.push(session);
  await session.open(BASE_SESSION_CONFIG, "skip");
  await session.live.reconcile();

  return {
    session,
    agent,
    events,
    writes,
    metadataPatches,
    setScreen: (next: string) => { screen = next; },
    setReadFails: (next: boolean) => { readFails = next; },
    setPid: (next: number) => { pid = next; },
    answers: (requestId: string) =>
      events.filter((e) => (e.type === "request.completed" || e.type === "request.failed") && e.requestId === requestId),
    configs: () => events.flatMap((e) => (e.type === "session.config" ? [e.config] : [])),
    metrics: () => events.flatMap((e) => (e.type === "session.metrics" ? [e.metrics] : [])),
  };
}

describe("Codex runtime model switching", () => {
  it.each(["tmux", "herdr-core"] as const)(
    "switches model at 0 turns via TUI inline notice on %s, captures effort reset, and creates no phantom turn or user row",
    async (backend) => {
      let rig!: Awaited<ReturnType<typeof createCodexRig>>;
      rig = await createCodexRig({
        backend,
        negotiatedCapabilities: ["session.metrics"],
        onGuardedKeys: () => {
          rig.setScreen(
            codexIdleScreen({
              historyLines: ["• Model changed to gpt-6-luna medium for this session only"],
              footer: "GPT-6-Luna medium · /work",
              ansi: false,
            }),
          );
          return { type: "ok", mode: "best-effort" };
        },
      });

      expect(rig.metadataPatches.at(-1)?.[MUX_METADATA_KEY]).toMatchObject({
        canConfigureModel: true,
        canConfigureThinking: false,
      });

      const beforeEvents = rig.events.length;
      await rig.session.configure("req-0turn", { model: "gpt-6-luna" });

      expect(rig.writes).toHaveLength(2);
      expect(rig.writes[0]).toMatchObject({
        method: "pane.send_text",
        params: { text: "/model gpt-6-luna", expected_pid: 4242 },
      });
      expect(rig.writes[1]?.method).toBe("pane.guarded_send_keys");
      expect(rig.writes[1]?.params.keys).toEqual(["enter"]);
      expect(rig.writes[1]?.params.mark_prompt_submitted).toBeUndefined();

      const newEvents = rig.events.slice(beforeEvents);
      const cfgIdx = newEvents.findIndex((e) => e.type === "session.config");
      const doneIdx = newEvents.findIndex((e) => e.type === "request.completed" && e.requestId === "req-0turn");
      expect(cfgIdx).toBeGreaterThanOrEqual(0);
      expect(doneIdx).toBeGreaterThan(cfgIdx);
      expect(rig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });
      expect(rig.metrics().at(-1)).toEqual(
        expect.arrayContaining([
          { label: "Model", value: "gpt-6-luna" },
          { label: "Thinking", value: "medium" },
        ]),
      );
      expect(newEvents.some((e) => e.type === "session.turn")).toBe(false);
      expect(newEvents.some((e) => e.type === "timeline.item")).toBe(false);
      expect(rig.session.state.tracker.activeTurn).toBeNull();
    },
  );

  it("switches model at >=1 turn via strictly post-write thread_settings_applied rollout record and captures effort reset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmx-codex-cfg-"));
    tempDirs.push(dir);
    const sessionsDir = join(dir, "sessions");
    await writeFile(join(dir, "config.toml"), 'model = "gpt-6-sol"\nmodel_reasoning_effort = "high"\n');
    const rollout = join(sessionsDir, "rollout-2026-12-19T07-00-00-11111111-1111-1111-1111-111111111111.jsonl");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-19T07:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "11111111-1111-1111-1111-111111111111" } }),
        JSON.stringify({ timestamp: "2026-12-19T07:00:01.000Z", ordinal: 1, type: "turn_context", payload: { model: "gpt-6-sol", effort: "high" } }),
        JSON.stringify({ timestamp: "2026-12-19T07:00:02.000Z", ordinal: 2, type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } }),
      ].join("\n") + "\n",
    );

    let rig!: Awaited<ReturnType<typeof createCodexRig>>;
    rig = await createCodexRig({
      codexHome: dir,
      rolloutFile: rollout,
      onGuardedKeys: () => {
        rig.setScreen(codexIdleScreen({ footer: "GPT-6-Luna medium · /work", ansi: false }));
        void appendFile(
          rollout,
          JSON.stringify({
            timestamp: "2026-12-19T07:05:00.000Z",
            ordinal: 3,
            type: "event_msg",
            payload: {
              type: "thread_settings_applied",
              thread_settings: { model: "gpt-6-luna", reasoning_effort: "medium" },
            },
          }) + "\n",
        );
        return { type: "ok", mode: "best-effort" };
      },
    });

    expect(rig.configs().at(-1)).toMatchObject({ model: "gpt-6-sol", thinkingOption: "high" });
    const countBefore = rig.configs().length;
    await rig.session.configure("req-rollout", { model: "gpt-6-luna" });

    expect(rig.answers("req-rollout")).toMatchObject([{ type: "request.completed" }]);
    expect(rig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });
    expect(rig.configs()).toHaveLength(countBefore + 1);

    // Reconciling the rollout afterwards dedupes cleanly without emitting a duplicate session.config.
    await rig.session.live.reconcile();
    expect(rig.configs()).toHaveLength(countBefore + 1);
  });

  it("atomically rejects unsupported, mixed, invalid, unknown, busy, blocked, overlay, draft, unrecognised-box, and remote requests with zero bytes written", async () => {
    const rig = await createCodexRig();

    // Thinking-only & mixed requests
    await rig.session.configure("r-think", { thinkingOption: "high" });
    await rig.session.configure("r-mixed-think", { model: "gpt-6-luna", thinkingOption: "high" });
    await rig.session.configure("r-mixed-mode", { model: "gpt-6-luna", mode: "plan" });
    await rig.session.configure("r-mixed-settings", { model: "gpt-6-luna", settings: { x: 1 } });
    await rig.session.configure("r-null", { model: null });
    await rig.session.configure("r-native-default", { model: NATIVE_DEFAULT_MODEL });
    // Invalid / control-char / unknown / wrong-case model IDs
    await rig.session.configure("r-ws", { model: "gpt-6-luna --reasoning=low" });
    await rig.session.configure("r-ctrl", { model: "gpt-6-luna\x1b" });
    await rig.session.configure("r-unknown", { model: "nonexistent-model-xyz" });
    await rig.session.configure("r-case", { model: "GPT-6-Luna" });

    expect(rig.answers("r-think")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(rig.answers("r-mixed-think")).toMatchObject([
      { type: "request.failed", error: { code: "unsupported", message: expect.stringContaining("nothing was changed") } },
    ]);
    expect(rig.answers("r-mixed-mode")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(rig.answers("r-mixed-settings")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(rig.answers("r-null")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(rig.answers("r-native-default")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(rig.answers("r-ws")).toMatchObject([{ type: "request.failed", error: { code: "invalid_model" } }]);
    expect(rig.answers("r-ctrl")).toMatchObject([{ type: "request.failed", error: { code: "invalid_model" } }]);
    expect(rig.answers("r-unknown")).toMatchObject([{ type: "request.failed", error: { code: "unknown_model" } }]);
    expect(rig.answers("r-case")).toMatchObject([{ type: "request.failed", error: { code: "unknown_model" } }]);

    // Busy / blocked / unknown status
    rig.agent.agent_status = "working";
    await rig.session.configure("r-working", { model: "gpt-6-luna" });
    rig.agent.agent_status = "blocked";
    await rig.session.configure("r-blocked", { model: "gpt-6-luna" });
    rig.agent.agent_status = "unknown";
    await rig.session.configure("r-status-unk", { model: "gpt-6-luna" });
    rig.agent.agent_status = "idle";
    expect(rig.answers("r-working")).toMatchObject([{ type: "request.failed", error: { code: "busy" } }]);
    expect(rig.answers("r-blocked")).toMatchObject([
      { type: "request.failed", error: { code: "busy", message: expect.stringContaining("approval") } },
    ]);
    expect(rig.answers("r-status-unk")).toMatchObject([{ type: "request.failed", error: { code: "busy" } }]);

    // Open panel on pre-write screen
    rig.setScreen("Select Model and Effort\n› GPT-6-Luna\nenter select · esc back");
    await rig.session.configure("r-panel", { model: "gpt-6-luna" });
    expect(rig.answers("r-panel")).toMatchObject([{ type: "request.failed", error: { code: "not_written" } }]);
    expect(rig.session.state.terminalOverlay).toBe("open");
    rig.session.state.terminalOverlay = "closed";

    // Leftover terminal draft
    rig.setScreen(codexIdleScreen({ promptText: "unfinished user draft", ansi: true }));
    await rig.session.configure("r-draft", { model: "gpt-6-luna" });
    expect(rig.answers("r-draft")).toMatchObject([{ type: "request.failed", error: { code: "not_written" } }]);

    // Unrecognised box on tmux (enforces requireRecognisedInputBox: true — never falls through to agent.prompt!)
    rig.setScreen("some completely unrecognised terminal output");
    await rig.session.configure("r-unrec", { model: "gpt-6-luna" });
    expect(rig.answers("r-unrec")).toMatchObject([{ type: "request.failed", error: { code: "not_written" } }]);
    expect(rig.session.state.terminalOverlay).toBe("unknown");

    // ZERO terminal writes across all 16 pre-write rejections!
    expect(rig.writes).toEqual([]);

    // Remote pane -> unsupported, zero writes, metadata false.
    // Explicit hypothetical `processIdentity.remote: true` override keeps the remote session active past
    // validation (real herdr-core reports `remote: false`, which freezes remote panes as `remote_unsupported`)
    // so this exercises `canConfigureModel` / `configure` refusing remote panes with `unsupported`.
    const remoteRig = await createCodexRig({
      backend: "herdr-core",
      capabilitiesOverride: { processIdentity: { local: true, remote: true } },
      agent: {
        terminal_id: "hc:remote-box/t1",
        pane_id: "hc:remote-box/t1",
        workspace_id: "hc:remote-box/ws:main",
      },
    });
    expect(remoteRig.metadataPatches.at(-1)?.[MUX_METADATA_KEY]).toMatchObject({
      canConfigureModel: false,
      canConfigureThinking: false,
    });
    await remoteRig.session.configure("r-remote", { model: "gpt-6-luna" });
    expect(remoteRig.answers("r-remote")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(remoteRig.writes).toEqual([]);

    // Backend with guardedWrite: "none" -> metadata false, rejected pre-write with zero writes
    const noGuardRig = await createCodexRig({ backend: "none" });
    expect(noGuardRig.metadataPatches.at(-1)?.[MUX_METADATA_KEY]).toMatchObject({
      canConfigureModel: false,
      canConfigureThinking: false,
    });
    await noGuardRig.session.configure("r-no-guard", { model: "gpt-6-luna" });
    expect(noGuardRig.answers("r-no-guard")).toMatchObject([{ type: "request.failed", error: { code: "unsupported" } }]);
    expect(noGuardRig.writes).toEqual([]);
  });

  it("returns uncertain with zero retries or extra keys on timeout, inline CLI error, opened panel, and written_not_submitted", async () => {
    // 1. Timeout with no post-write evidence
    let timeoutRig!: Awaited<ReturnType<typeof createCodexRig>>;
    timeoutRig = await createCodexRig({
      onGuardedKeys: () => {
        timeoutRig.setScreen(codexIdleScreen({ ansi: false }));
        return { type: "ok", mode: "best-effort" };
      },
    });
    await timeoutRig.session.configure("u-timeout", { model: "gpt-6-luna" });
    expect(timeoutRig.answers("u-timeout")).toMatchObject([
      { type: "request.failed", error: { code: "uncertain", message: expect.stringContaining("Timed out") } },
    ]);
    // Only an unknown outcome may say the change was applied.
    expect(timeoutRig.answers("u-timeout")).toMatchObject([
      { error: { message: expect.stringContaining("The change may have been applied; check the terminal.") } },
    ]);
    expect(timeoutRig.writes).toHaveLength(2); // 1 paste + 1 enter, zero retries / zero Esc

    // 2. Inline CLI error fast-fails as a refusal by the agent (not "may have been applied") with zero extra keys (both ■ unavailable and • startup-disabled)
    let errRig!: Awaited<ReturnType<typeof createCodexRig>>;
    errRig = await createCodexRig({
      onGuardedKeys: () => {
        errRig.setScreen(
          codexIdleScreen({
            historyLines: ["■ Model 'gpt-6-luna' is unavailable. Use /model to see available models."],
            ansi: false,
          }),
        );
        return { type: "ok", mode: "best-effort" };
      },
    });
    await errRig.session.configure("u-inline-err", { model: "gpt-6-luna" });
    expect(errRig.answers("u-inline-err")).toMatchObject([
      { type: "request.failed", error: { code: "rejected_by_agent", message: expect.stringContaining("unavailable") } },
    ]);
    // Codex printed its own refusal: the toast must not also claim the change may have been applied.
    expect(JSON.stringify(errRig.answers("u-inline-err"))).not.toContain("may have been applied");
    expect(errRig.writes).toHaveLength(2);

    let startupErrRig!: Awaited<ReturnType<typeof createCodexRig>>;
    startupErrRig = await createCodexRig({
      onGuardedKeys: () => {
        startupErrRig.setScreen(
          codexIdleScreen({
            historyLines: ["• Model selection is disabled until startup completes."],
            ansi: false,
          }),
        );
        return { type: "ok", mode: "best-effort" };
      },
    });
    await startupErrRig.session.configure("u-startup-disabled", { model: "gpt-6-luna" });
    expect(startupErrRig.answers("u-startup-disabled")).toMatchObject([
      { type: "request.failed", error: { code: "rejected_by_agent", message: expect.stringContaining("disabled until startup") } },
    ]);
    expect(JSON.stringify(startupErrRig.answers("u-startup-disabled"))).not.toContain("may have been applied");
    expect(startupErrRig.writes).toHaveLength(2);

    // 3. Unexpected panel opened post-write -> uncertain + sets terminalOverlay = "open", zero extra keys
    let panelRig!: Awaited<ReturnType<typeof createCodexRig>>;
    panelRig = await createCodexRig({
      onGuardedKeys: () => {
        panelRig.setScreen("Select Model and Effort\n› GPT-6-Luna\nenter select · esc back");
        return { type: "ok", mode: "best-effort" };
      },
    });
    await panelRig.session.configure("u-panel", { model: "gpt-6-luna" });
    expect(panelRig.answers("u-panel")).toMatchObject([
      { type: "request.failed", error: { code: "uncertain", message: expect.stringContaining("panel or dialog") } },
    ]);
    expect(panelRig.session.state.terminalOverlay).toBe("open");
    expect(panelRig.writes).toHaveLength(2);

    // 4. guarded_send_keys rejected after paste (written_not_submitted) -> uncertain, never writes the command again or sends Esc
    const wnsRig = await createCodexRig({
      onGuardedKeys: () => ({ type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed before Enter" }),
    });
    await wnsRig.session.configure("u-wns", { model: "gpt-6-luna" });
    expect(wnsRig.answers("u-wns")).toMatchObject([{ type: "request.failed", error: { code: "uncertain" } }]);
    // The command is written once; everything after it is a guarded Enter that the backend refused.
    const [wnsText, ...wnsKeys] = wnsRig.writes;
    expect(wnsText?.method).toBe("pane.send_text");
    expect(wnsKeys.length).toBeGreaterThan(0);
    expect(wnsKeys.every((w) => w.method === "pane.guarded_send_keys" && String(w.params.keys) === "enter")).toBe(true);
  });

  it("handles mid-write process replacement and rejects concurrent configure calls", async () => {
    // Mid-write PID change right after paste -> guarded_send_keys rejects -> uncertain, zero retries
    let rig!: Awaited<ReturnType<typeof createCodexRig>>;
    rig = await createCodexRig({
      onSendText: () => { rig.setPid(9999); },
      onGuardedKeys: (params) => {
        expect(params.expected_pid).toBe(4242);
        return { type: "rejected", mode: "best-effort", code: "process_changed", message: "Foreground process changed" };
      },
    });
    await rig.session.configure("r-mid-pid", { model: "gpt-6-luna" });
    expect(rig.answers("r-mid-pid")).toMatchObject([{ type: "request.failed", error: { code: "uncertain" } }]);
    expect(rig.writes).toHaveLength(2);

    // Concurrent calls: second fails immediately with busy while first is in flight
    let releaseScreen!: () => void;
    const gate = new Promise<void>((resolve) => { releaseScreen = resolve; });
    let concRig!: Awaited<ReturnType<typeof createCodexRig>>;
    concRig = await createCodexRig({
      onGuardedKeys: () => {
        void gate.then(() => {
          concRig.setScreen(
            codexIdleScreen({
              historyLines: ["• Model changed to gpt-6-luna medium for this session only"],
              footer: "GPT-6-Luna medium · /work",
              ansi: false,
            }),
          );
        });
        return { type: "ok", mode: "best-effort" };
      },
    });
    const first = concRig.session.configure("c-1", { model: "gpt-6-luna" });
    await vi.waitFor(() => expect(concRig.writes).toHaveLength(2));
    await concRig.session.configure("c-2", { model: "gpt-6-sol" });
    expect(concRig.answers("c-2")).toMatchObject([{ type: "request.failed", error: { code: "busy" } }]);
    releaseScreen();
    await first;
    expect(concRig.answers("c-1")).toMatchObject([{ type: "request.completed" }]);
    expect(concRig.writes).toHaveLength(2);
  });

  it("is immune to stale screen notices (0-turn) and stale rollout records (>=1-turn) from earlier switches", async () => {
    // 1. Stale 0-turn inline notice already on screen before write must NOT confirm a new switch
    let staleScreenRig!: Awaited<ReturnType<typeof createCodexRig>>;
    const priorScreen = codexIdleScreen({
      historyLines: ["• Model changed to gpt-6-luna medium for this session only"],
      footer: "GPT-6-Sol high · /work",
      ansi: true,
    });
    staleScreenRig = await createCodexRig({
      initialScreen: priorScreen,
      onGuardedKeys: () => {
        // Screen stays with only the old 1 occurrence (no new line appeared)
        staleScreenRig.setScreen(priorScreen);
        return { type: "ok", mode: "best-effort" };
      },
    });
    await staleScreenRig.session.configure("stale-screen", { model: "gpt-6-luna" });
    expect(staleScreenRig.answers("stale-screen")).toMatchObject([{ type: "request.failed", error: { code: "uncertain" } }]);

    // 2. Stale >=1-turn thread_settings_applied record before baseline must NOT confirm a new switch
    const dir = await mkdtemp(join(tmpdir(), "pmx-codex-stale-"));
    tempDirs.push(dir);
    const sessionsDir = join(dir, "sessions");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(sessionsDir, { recursive: true });
    const rollout = join(sessionsDir, "rollout-2026-12-19T07-00-00-22222222-2222-2222-2222-222222222222.jsonl");
    await writeFile(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-19T07:00:00.000Z", ordinal: 0, type: "session_meta", payload: { id: "22222222-2222-2222-2222-222222222222" } }),
        JSON.stringify({
          timestamp: "2026-12-19T07:00:01.000Z",
          ordinal: 1,
          type: "event_msg",
          payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6-luna", reasoning_effort: "medium" } },
        }),
      ].join("\n") + "\n",
    );
    let staleRolloutRig!: Awaited<ReturnType<typeof createCodexRig>>;
    staleRolloutRig = await createCodexRig({
      codexHome: dir,
      rolloutFile: rollout,
      onGuardedKeys: () => {
        staleRolloutRig.setScreen(codexIdleScreen({ ansi: false }));
        return { type: "ok", mode: "best-effort" };
      },
    });
    await staleRolloutRig.session.configure("stale-rollout", { model: "gpt-6-luna" });
    expect(staleRolloutRig.answers("stale-rollout")).toMatchObject([{ type: "request.failed", error: { code: "uncertain" } }]);
  });

  it("refreshes Paseo on external terminal switches (>=1 turn rollout + 0-turn screen), parses turn_context.effort, and ignores ULTRA/unknown footers", async () => {
    // 1. Codex v0.179.0 turn_context.payload.effort parsed in both full and incremental parsers
    const lines = [
      JSON.stringify({ timestamp: "2026-12-19T07:00:00.000Z", ordinal: 0, type: "turn_context", payload: { model: "gpt-5.6-luna", effort: "low" } }),
      JSON.stringify({
        timestamp: "2026-12-19T07:01:00.000Z",
        ordinal: 1,
        type: "event_msg",
        payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6-sol", reasoning_effort: "xhigh" } },
      }),
    ];
    const parsedFull = parseCodexSnapshot([lines[0]!], { namespace: "codex:t" });
    expect(parsedFull.model).toBe("gpt-5.6-luna");
    expect(parsedFull.thinkingLevel).toBe("low");

    const inc = createCodexIncrementalParser({ namespace: "codex:inc" });
    const st = inc.createState({ path: "/tmp/rollout.jsonl" });
    inc.fold(st, [lines[0]!], 0, { path: "/tmp/rollout.jsonl" });
    expect(inc.toSnapshot(st, { path: "/tmp/rollout.jsonl" })).toMatchObject({ model: "gpt-5.6-luna", thinkingLevel: "low" });
    inc.fold(st, [lines[1]!], 1, { path: "/tmp/rollout.jsonl" });
    expect(inc.toSnapshot(st, { path: "/tmp/rollout.jsonl" })).toMatchObject({ model: "gpt-6-sol", thinkingLevel: "xhigh" });

    // 2. External terminal switch on >=1 turn rollout refreshes session.config immediately on reconcile
    const dir = await mkdtemp(join(tmpdir(), "pmx-codex-ext-"));
    tempDirs.push(dir);
    const sessionsDir = join(dir, "sessions");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(sessionsDir, { recursive: true });
    const rollout = join(sessionsDir, "rollout-2026-12-19T07-00-00-33333333-3333-3333-3333-333333333333.jsonl");
    await writeFile(rollout, lines[0]! + "\n");
    const extRig = await createCodexRig({ codexHome: dir, rolloutFile: rollout });
    expect(extRig.configs().at(-1)).toMatchObject({ model: "gpt-5.6-luna", thinkingOption: "low" });
    await appendFile(rollout, lines[1]! + "\n");
    await extRig.session.live.reconcile();
    expect(extRig.configs().at(-1)).toMatchObject({ model: "gpt-6-sol", thinkingOption: "xhigh" });

    // 3. parseCodexScreenConfig handles normal footer, default effort, optional speed tier (fast), and returns null on ULTRA / panel / unknown
    expect(parseCodexScreenConfig(codexIdleScreen({ footer: "GPT-6-Luna medium · /work" }), CODEX_MODELS)).toEqual({
      model: "gpt-6-luna",
      thinkingLevel: "medium",
    });
    expect(parseCodexScreenConfig(codexIdleScreen({ footer: "GPT-6-Luna default · /work" }), CODEX_MODELS)).toEqual({
      model: "gpt-6-luna",
      thinkingLevel: "medium",
    });
    expect(parseCodexScreenConfig(codexIdleScreen({ footer: "GPT-6-Sol low fast · /work" }), CODEX_MODELS)).toEqual({
      model: "gpt-6-sol",
      thinkingLevel: "low",
    });
    expect(parseCodexScreenConfig(codexIdleScreen({ footer: "GPT-6-Sol default fast · /work" }), CODEX_MODELS)).toEqual({
      model: "gpt-6-sol",
      thinkingLevel: "high",
    });
    expect(parseCodexScreenConfig("» Ask Codex to do anything\n\n                    U L T R A", CODEX_MODELS)).toBeNull();
    expect(parseCodexScreenConfig("unknown footer without model", CODEX_MODELS)).toBeNull();
    expect(parseCodexScreenConfig("Select Model and Effort\nenter select · esc back\nGPT-6-Luna medium · /work", CODEX_MODELS)).toBeNull();

    // 4. 0-turn external terminal switch refreshes session.config on idle reconcile without clobbering on ULTRA
    let nowMs = 100_000;
    const screenRig = await createCodexRig({
      now: () => nowMs,
      initialScreen: codexIdleScreen({ footer: "GPT-5.6-Luna low · /work" }),
    });
    expect(screenRig.configs().at(-1)).toMatchObject({ model: "gpt-5.6-luna", thinkingOption: "low" });
    screenRig.setScreen(codexIdleScreen({ footer: "GPT-6-Luna medium · /work" }));
    nowMs += 15_000;
    await screenRig.session.live.reconcile();
    expect(screenRig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });
    const countAfterSwitch = screenRig.configs().length;
    screenRig.setScreen("» Ask Codex to do anything\n\n                    U L T R A");
    nowMs += 15_000;
    await screenRig.session.live.reconcile();
    expect(screenRig.configs()).toHaveLength(countAfterSwitch);

    // 5. Manual resync() refreshes 0-turn external terminal switch immediately (bypassing 10s throttle).
    screenRig.setScreen(codexIdleScreen({ footer: "GPT-6-Sol high · /work" }));
    nowMs += 1_000;
    await screenRig.session.live.resync();
    expect(screenRig.configs().at(-1)).toMatchObject({ model: "gpt-6-sol", thinkingOption: "high" });
  });

  // Paseo misses a config sent just after `session.ready`; metrics sent while opening would be lost instead.
  it("announces the model on the screen before session.ready and its metrics after", async () => {
    const rig = await createCodexRig({
      negotiatedCapabilities: ["session.metrics"],
      initialScreen: codexIdleScreen({ footer: "GPT-6-Luna medium · /work" }),
    });
    const at = (match: (event: (typeof rig.events)[number]) => boolean) => rig.events.findIndex(match);
    const ready = at((event) => event.type === "session.ready");
    const model = at((event) => event.type === "session.config" && event.config.model === "gpt-6-luna");
    expect(model).toBeGreaterThanOrEqual(0);
    expect(model).toBeLessThan(ready);
    expect(at((event) => event.type === "session.metrics" && JSON.stringify(event.metrics).includes("gpt-6-luna"))).toBeGreaterThan(ready);
  });

  // A rollout can have records before it has any message; only what it records outranks the footer.
  it.each([
    ["records nothing about the model", [], "gpt-6-luna", "medium"],
    [
      "records the model",
      [{ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-6-sol", reasoning_effort: "high" } } }],
      "gpt-6-sol",
      "high",
    ],
  ])("announces the model before session.ready when a message-less rollout %s", async (_name, records, model, thinkingOption) => {
    const dir = await mkdtemp(join(tmpdir(), "codex-no-message-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "sessions"), { recursive: true });
    const id = "33333333-3333-3333-3333-333333333333";
    const rollout = join(dir, "sessions", `rollout-2026-12-19T07-00-00-${id}.jsonl`);
    const lines = [{ type: "session_meta", payload: { id } }, ...records];
    await writeFile(rollout, lines.map((line, ordinal) => `${JSON.stringify({ ordinal, ...line })}\n`).join(""));
    const rig = await createCodexRig({
      codexHome: dir,
      rolloutFile: rollout,
      initialScreen: codexIdleScreen({ footer: "GPT-6-Luna medium · /work" }),
    });
    expect(rig.session.state.snapshot?.items).toEqual([]);
    expect(rig.session.state.snapshot?.chainIds).toHaveLength(lines.length);
    const ready = rig.events.findIndex((event) => event.type === "session.ready");
    const opening = rig.events.slice(0, ready).flatMap((event) => (event.type === "session.config" ? [event.config] : []));
    expect(opening.at(-1)).toMatchObject({ model, thinkingOption });
    expect(rig.configs().at(-1)).toMatchObject({ model, thinkingOption });
  });

  it("handles dynamic ANSI/plain placeholders, fails closed on preScreen read error, confirms A->B->A viewport scroll-off, and switches away from ultra", async () => {
    // 1. Pre-write pane.read failure -> fails closed pre-write with zero bytes written
    const failReadRig = await createCodexRig();
    failReadRig.setReadFails(true);
    await failReadRig.session.configure("pre-read-fail", { model: "gpt-6-luna" });
    expect(failReadRig.answers("pre-read-fail")).toMatchObject([
      { type: "request.failed", error: { code: "not_written", message: expect.stringContaining("Could not read the terminal screen") } },
    ]);
    expect(failReadRig.session.state.terminalOverlay).toBe("unknown");
    expect(failReadRig.writes).toEqual([]);

    // 2. Dynamic Codex placeholder with ANSI dim styling (NOT in static CODEX_PLACEHOLDER_RE) confirms cleanly
    let dynRig!: Awaited<ReturnType<typeof createCodexRig>>;
    dynRig = await createCodexRig({
      backend: "tmux",
      initialScreen: codexIdleScreen({ promptText: "\x1b[2mInspect the retry loop in @config.ts\x1b[0m", ansi: true }),
      onGuardedKeys: () => {
        dynRig.setScreen(
          codexIdleScreen({
            historyLines: ["• Model changed to gpt-6-luna medium for this session only"],
            promptText: "\x1b[2mRefactor the retry loop in @config.ts\x1b[0m",
            footer: "GPT-6-Luna medium · /work",
            ansi: true,
          }),
        );
        return { type: "ok", mode: "best-effort" };
      },
    });
    await dynRig.session.configure("dyn-placeholder", { model: "gpt-6-luna" });
    expect(dynRig.answers("dyn-placeholder")).toMatchObject([{ type: "request.completed" }]);
    expect(dynRig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });

    // 3. 0-turn A -> B -> A viewport scroll-off (old A notice scrolls off top, new A notice appears at bottom; count stays 1)
    const filler = Array.from({ length: 10 }, (_, idx) => `context line ${idx + 1}`);
    const preScrollHistory = [
      "• Model changed to gpt-6-luna medium for this session only",
      ...filler,
      "• Model changed to gpt-6-sol high for this session only",
    ];
    const postScrollHistory = [
      ...filler,
      "• Model changed to gpt-6-sol high for this session only",
      "• Model changed to gpt-6-luna medium for this session only",
    ];
    let scrollRig!: Awaited<ReturnType<typeof createCodexRig>>;
    scrollRig = await createCodexRig({
      initialScreen: codexIdleScreen({ historyLines: preScrollHistory, footer: "GPT-6-Sol high · /work", ansi: true }),
      onGuardedKeys: () => {
        scrollRig.setScreen(
          codexIdleScreen({ historyLines: postScrollHistory, footer: "GPT-6-Luna medium · /work", ansi: true }),
        );
        return { type: "ok", mode: "best-effort" };
      },
    });
    await scrollRig.session.configure("scroll-aba", { model: "gpt-6-luna" });
    expect(scrollRig.answers("scroll-aba")).toMatchObject([{ type: "request.completed" }]);
    expect(scrollRig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });

    // 4. Switching AWAY from Codex `ultra` effort (`»` glyph + centered `U L T R A` footer) succeeds cleanly
    let ultraRig!: Awaited<ReturnType<typeof createCodexRig>>;
    ultraRig = await createCodexRig({
      initialScreen: "» \x1b[2mAsk Codex to do anything\x1b[0m\n\n                    U L T R A",
      onGuardedKeys: () => {
        ultraRig.setScreen(
          codexIdleScreen({
            historyLines: ["• Model changed to gpt-6-luna medium for this session only"],
            footer: "GPT-6-Luna medium · /work",
            ansi: true,
          }),
        );
        return { type: "ok", mode: "best-effort" };
      },
    });
    await ultraRig.session.configure("from-ultra", { model: "gpt-6-luna" });
    expect(ultraRig.answers("from-ultra")).toMatchObject([{ type: "request.completed" }]);
    expect(ultraRig.configs().at(-1)).toMatchObject({ model: "gpt-6-luna", thinkingOption: "medium" });
  });
});
