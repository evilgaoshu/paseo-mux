import { readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderConnection, ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MUX_ORIGIN_OPTION, NATIVE_DEFAULT_MODEL } from "../shared/model.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { OpenSessions } from "../server/bound-sessions.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import type { HarnessConfig, HarnessHostContext, HarnessModel } from "../server/harness/types.js";
import { resetAgentInPane } from "../server/reset.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
import { createSocketProvider } from "./support/socket-backend.js";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tui", "codex");
const PICKER_KEEP = readFileSync(join(FIXTURES, "new-worktree-picker-keep.02-after-enter.screen.txt"), "utf8");

const TMUX_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  requireRecognisedInputBox: false,
  nativeInterrupt: false,
};

const HERDR_CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: true },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: false,
  requireRecognisedInputBox: true,
  nativeInterrupt: true,
};

const CODEX_MODELS: readonly HarnessModel[] = [
  {
    id: "gpt-6.3-astra",
    label: "GPT-6.3-Astra",
    thinkingLevels: ["low", "medium", "high"],
    allowThinkingOff: false,
    defaultThinkingLevel: "medium",
    contextWindow: 400_000,
  },
  {
    id: "gpt-6-astra",
    label: "GPT-6-Astra",
    thinkingLevels: ["low", "medium", "high"],
    allowThinkingOff: false,
    defaultThinkingLevel: "low",
    contextWindow: 400_000,
  },
  {
    id: "gpt-6-sol",
    label: "GPT-6-Sol",
    thinkingLevels: ["low", "medium", "high", "ultra"],
    allowThinkingOff: false,
    defaultThinkingLevel: "high",
    contextWindow: 400_000,
  },
];

const CODEX_CATALOG: HarnessConfig = {
  model: "gpt-6.3-astra",
  thinkingLevel: "medium",
  models: CODEX_MODELS,
};

const BASE_CONFIG: ProviderSessionConfig = {
  cwd: "/repo",
  env: { PASEO_AGENT_ID: "agent-2" },
  mcpServers: {},
  settings: {},
  persist: true,
};

function codexScreen(opts: {
  promptText?: string;
  footer?: string;
  historyLines?: readonly string[];
  ansi?: boolean;
} = {}): string {
  const promptBody = opts.promptText ?? (opts.ansi ? "\x1b[2mAsk Codex to do anything\x1b[0m" : "Ask Codex to do anything");
  const footer = opts.footer ?? "GPT-6.3-Astra default · /repo";
  return [
    ...(opts.historyLines ?? []),
    `› ${promptBody}`,
    "",
    footer,
    "  ← for agents · ? for shortcuts",
  ].join("\n");
}

function codexPreFooterScreen(ansi: boolean): string {
  const promptBody = ansi ? "\x1b[2mAsk Codex to do anything\x1b[0m" : "Ask Codex to do anything";
  return [
    "  >_ OpenAI Codex (v0.179.0)",
    "     /repo",
    "",
    `› ${promptBody}`,
    "",
    "  ? for shortcuts",
  ].join("\n");
}

const tempDirs: string[] = [];
const fakeBackends: FakeBackend[] = [];
const openConnections: ProviderConnection[] = [];

async function makeTempDir(): Promise<string> {
  const raw = await mkdtemp(join(tmpdir(), "pmx-codex-clear-"));
  const resolved = await realpath(raw);
  tempDirs.push(resolved);
  return resolved;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const conn of openConnections.splice(0)) await conn.close();
  for (const backend of fakeBackends.splice(0)) await backend.close();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createCodexResetRig(options: {
  backend?: "tmux" | "herdr-core";
  initialFooter?: string;
  postNewScreens?: readonly string[];
  withWorktreePicker?: boolean;
  onModelEnter?: (slug: string) => {
    guardedReply?: { type: "ok"; mode: "best-effort" } | { type: "rejected"; mode: "best-effort"; code: "screen_changed" | "process_changed" | "unavailable"; message: string };
    nextScreen?: string;
  };
  catalogModels?: readonly HarnessModel[] | null;
  readCatalog?: typeof codexAdapter.readCatalog;
  host?: HarnessHostContext;
  argv?: string[];
  mutateAfterNewBeforeModel?: (controls: { setPid: (next: number) => void; setInstanceSuffix: (next: string) => void; setScreen: (next: string) => void }) => void;
} = {}) {
  const isHerdr = options.backend === "herdr-core";
  const caps = isHerdr ? HERDR_CAPS : TMUX_CAPS;
  const ansi = !isHerdr;
  const paneId = isHerdr ? "hc:c1" : "tmux:%1";
  let pid = 4200;
  let instanceSuffix = "start";
  let sessionId = "codex-old-1";
  let pickerOpen = false;
  let clock = 0;
  let screen = codexScreen({ footer: options.initialFooter ?? "GPT-6-Astra high · /repo", ansi });
  let pendingText: string | null = null;
  let postNewIndex = 0;
  let newConfirmed = false;
  let mutatedAfterNew = false;
  let running = true;

  const signals: number[] = [];
  const sentTexts: string[] = [];
  const guardedKeys: Array<Record<string, unknown>> = [];
  const starts: Array<Record<string, unknown>> = [];

  const agent = () => ({
    terminal_id: paneId,
    name: "codex-main",
    agent: "codex",
    agent_status: pickerOpen ? "blocked" : "idle",
    agent_session: { source: "tmux:codex", agent: "codex", kind: "id", value: sessionId },
    workspace_id: isHerdr ? "hc:ws:repo" : "tmux:ws:$0",
    tab_id: isHerdr ? "hc:tab:repo:main" : "tmux:tab:@0",
    pane_id: paneId,
    focused: true,
    interactive_ready: true,
    cwd: "/repo",
    revision: 1,
  });

  const advanceToPostNew = () => {
    newConfirmed = true;
    sessionId = "codex-new-2";
    const queue = options.postNewScreens ?? [codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi })];
    screen = queue[0]!;
    postNewIndex = 1;
  };

  const request = mockBackendRequest(async (method, params) => {
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === "pane.list") {
      return {
        type: "pane_list",
        panes: [
          {
            pane_id: paneId,
            terminal_id: paneId,
            workspace_id: isHerdr ? "hc:ws:repo" : "tmux:ws:$0",
            tab_id: isHerdr ? "hc:tab:repo:main" : "tmux:tab:@0",
            focused: true,
            agent_status: pickerOpen ? "blocked" : "idle",
            cwd: "/repo",
            foreground_cwd: "/repo",
            revision: 1,
          },
        ],
      };
    }
    if (method === "agent.list") return { type: "agent_list", agents: running ? [agent()] : [] };
    if (method === "agent.get") return { type: "agent_info", agent: agent() };
    if (method === "pane.process_info") {
      return {
        type: "pane_process_info",
        process_info: running
          ? {
              pane_id: paneId,
              shell_pid: 100,
              tty: "/dev/ttys001",
              foreground_process_group_id: pid,
              foreground_processes: [{ pid, name: "codex", argv0: "codex", argv: options.argv ?? ["codex", "--no-daemon"] }],
            }
          : {
              pane_id: paneId,
              shell_pid: 100,
              tty: "/dev/ttys001",
              foreground_process_group_id: 100,
              foreground_processes: [{ pid: 100, name: "zsh", argv0: "-zsh", argv: ["-zsh"] }],
            },
      };
    }
    if (method === "pane.process_identity") {
      return {
        type: "pane_process_identity",
        supported: true,
        remote: false,
        host: null,
        pid,
        instanceId: `${pid}@${instanceSuffix}`,
        tty: "/dev/ttys001",
      };
    }
    if (method === "pane.read") {
      if (newConfirmed && options.postNewScreens && postNewIndex < options.postNewScreens.length && pendingText === null) {
        const current = screen;
        screen = options.postNewScreens[postNewIndex++]!;
        return { type: "pane_read", read: { pane_id: paneId, text: current } };
      }
      if (newConfirmed && !mutatedAfterNew && options.mutateAfterNewBeforeModel && pendingText === null) {
        if (!options.postNewScreens || postNewIndex >= options.postNewScreens.length) {
          mutatedAfterNew = true;
          options.mutateAfterNewBeforeModel({
            setPid: (next) => { pid = next; },
            setInstanceSuffix: (next) => { instanceSuffix = next; },
            setScreen: (next) => { screen = next; },
          });
        }
      }
      return { type: "pane_read", read: { pane_id: paneId, text: screen } };
    }
    if (method === "pane.send_text") {
      const text = String(p.text ?? "");
      sentTexts.push(text);
      pendingText = text;
      const footerMatch = screen.split("\n").at(-2) ?? "GPT-6.3-Astra default · /repo";
      screen = codexScreen({ promptText: text, footer: footerMatch, ansi: false });
      return { type: "ok" };
    }
    if (method === "pane.guarded_send_keys") {
      guardedKeys.push(p);
      if (pickerOpen) {
        pickerOpen = false;
        advanceToPostNew();
        return { type: "ok", mode: "best-effort" };
      }
      const submitted = pendingText;
      pendingText = null;
      if (submitted === "/new") {
        if (options.withWorktreePicker) {
          pickerOpen = true;
          screen = PICKER_KEEP;
        } else {
          advanceToPostNew();
        }
        return { type: "ok", mode: "best-effort" };
      }
      if (submitted?.startsWith("/model ")) {
        const slug = submitted.slice("/model ".length).trim();
        if (options.onModelEnter) {
          const outcome = options.onModelEnter(slug);
          if (outcome.nextScreen !== undefined) screen = outcome.nextScreen;
          return outcome.guardedReply ?? { type: "ok", mode: "best-effort" };
        }
        const entry = CODEX_MODELS.find((m) => m.id === slug);
        const effort = entry?.defaultThinkingLevel ?? "medium";
        const label = entry?.label ?? slug;
        screen = codexScreen({
          historyLines: [`• Model changed to ${slug} ${effort} for this session only`],
          footer: `${label} ${effort} · /repo`,
          ansi,
        });
        return { type: "ok", mode: "best-effort" };
      }
      return { type: "ok", mode: "best-effort" };
    }
    if (method === "pane.send_keys") return { type: "ok" };
    if (method === "agent.start") {
      starts.push(p);
      running = true;
      pid += 1;
      sessionId = "codex-restarted-3";
      return { type: "agent_started", agent: agent() };
    }
    throw new Error(`unexpected method: ${method}`);
  });

  const adapter = {
    ...codexAdapter,
    ...(options.readCatalog !== undefined ? { readCatalog: options.readCatalog } : {}),
    inspectInput: async ({ pid: targetPid }: { pid: number }) => ({ pid: targetPid, instanceId: `${targetPid}@${instanceSuffix}` }),
  };

  const run = (
    config: ProviderSessionConfig,
    origin: Parameters<typeof resetAgentInPane>[3],
    extra?: { nativeDefaultSelectable?: boolean },
  ) =>
    resetAgentInPane(
      {
        request,
        capabilities: () => caps,
        ...("catalogModels" in options ? { catalogModels: options.catalogModels } : { catalogModels: CODEX_MODELS }),
        ...(options.host ? { host: options.host } : {}),
        ...(extra?.nativeDefaultSelectable !== undefined
          ? { nativeDefaultSelectable: extra.nativeDefaultSelectable }
          : {}),
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
        signal: (targetPid) => {
          signals.push(targetPid);
          running = false;
        },
        checkDirectory: async () => {},
        readProcessInstanceId: async (targetPid) => `${targetPid}@${instanceSuffix}`,
        inspectLocalProcess: async (targetPid) => ({
          pid: targetPid,
          name: "zsh",
          argv: ["-zsh"],
          cmdline: "-zsh",
          instanceId: `${targetPid}@${instanceSuffix}`,
        }),
        promptSettleMs: 1,
        configureTimeoutMs: 120,
        configurePollMs: 15,
        postResetSettleMs: 400,
      },
      adapter,
      config,
      origin,
      new AbortController().signal,
    );

  return { run, paneId, signals, sentTexts, guardedKeys, starts };
}

describe("Codex post-/new guarded model sync (B2)", () => {
  it.each(["tmux", "herdr-core"] as const)(
    "re-applies a runtime-switched Codex model after /new (waiting for delayed footer + worktree picker), zero SIGTERM, and surfaces effort reset truthfully on %s",
    async (backend) => {
      const ansi = backend === "tmux";
      const rig = createCodexResetRig({
        backend,
        withWorktreePicker: true,
        // Simulates real Codex 0.179.0: lock/ref flips ~110-250ms BEFORE the footer model line renders.
        postNewScreens: [
          codexPreFooterScreen(ansi),
          codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi }),
        ],
      });

      const result = await rig.run(
        { ...BASE_CONFIG, model: "gpt-6-astra", thinkingOption: "high" },
        { terminalId: rig.paneId, paneId: rig.paneId, model: "gpt-6-astra", thinkingOption: "high" },
      );

      expect(rig.signals).toEqual([]);
      expect(rig.starts).toEqual([]);
      expect(rig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
      // 1 Enter for `/new`, 1 Enter for worktree picker keep, 1 Enter for `/model gpt-6-astra`.
      expect(rig.guardedKeys).toHaveLength(3);
      expect(result).toMatchObject({
        terminalId: rig.paneId,
        sessionRef: { kind: "id", value: "codex-new-2" },
        configureAttempted: true,
        // Codex `/model gpt-6-astra` resets effort from `high` -> `low` (its catalog default); surfaced truthfully!
        resolvedConfig: { model: "gpt-6-astra", thinkingOption: "low" },
      });
    },
  );

  it("skips /model completely when post-/new actual model already matches requested model (and truthfully reflects any effort revert, zero SIGTERM)", async () => {
    const rig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra low fast · /repo", ansi: true })],
    });

    const result = await rig.run(
      { ...BASE_CONFIG, model: "gpt-6.3-astra", thinkingOption: "high" },
      { terminalId: rig.paneId, paneId: rig.paneId, model: "gpt-6.3-astra", thinkingOption: "high" },
    );

    expect(rig.signals).toEqual([]);
    expect(rig.starts).toEqual([]);
    expect(rig.sentTexts).toEqual(["/new"]);
    expect(result).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      resolvedConfig: { model: "gpt-6.3-astra", thinkingOption: "low" },
    });
    expect(result?.configureAttempted).toBeUndefined();
  });

  it("never passes native-default to /model and preserves origin model on carried-over non-selectable native-default (#438)", async () => {
    // 1. Carried-over `native-default` (nativeDefaultSelectable: false) with runtime-switched origin `gpt-6-astra` -> syncs `gpt-6-astra`, never `native-default`, zero SIGTERM.
    const carriedOver = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi: true })],
    });
    const carriedRes = await carriedOver.run(
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      { terminalId: carriedOver.paneId, paneId: carriedOver.paneId, model: "gpt-6-astra", thinkingOption: "high" },
      { nativeDefaultSelectable: false },
    );
    expect(carriedOver.signals).toEqual([]);
    expect(carriedOver.starts).toEqual([]);
    expect(carriedOver.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(carriedOver.sentTexts.some((t) => t.includes(NATIVE_DEFAULT_MODEL))).toBe(false);
    expect(carriedRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6-astra", thinkingOption: "low" },
    });

    // 2. `native-default` without origin.model stays Stage 1 and sends NO `/model`.
    const noOriginRig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi: true })],
    });
    const noOriginRes = await noOriginRig.run(
      { ...BASE_CONFIG, model: NATIVE_DEFAULT_MODEL },
      { terminalId: noOriginRig.paneId, paneId: noOriginRig.paneId },
    );
    expect(noOriginRig.signals).toEqual([]);
    expect(noOriginRig.sentTexts).toEqual(["/new"]);
    expect(noOriginRig.sentTexts.some((t) => t.includes(NATIVE_DEFAULT_MODEL))).toBe(false);
    expect(noOriginRes?.sessionRef).toEqual({ kind: "id", value: "codex-new-2" });
  });

  it("handles an explicit model-only draft change in Stage 1 without SIGTERM, while keeping non-default thinking changes on Stage 2", async () => {
    const modelChangeRig = createCodexResetRig({
      backend: "tmux",
      initialFooter: "GPT-6.3-Astra medium · /repo",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra medium · /repo", ansi: true })],
    });
    const res = await modelChangeRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: modelChangeRig.paneId, paneId: modelChangeRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(modelChangeRig.signals).toEqual([]);
    expect(modelChangeRig.starts).toEqual([]);
    expect(modelChangeRig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(res).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6-astra", thinkingOption: "low" },
    });

    // Requesting a non-default thinking level (`high` vs `gpt-6-astra` default `low`) uses Stage 2 restart with CLI flags.
    const thinkingChangeRig = createCodexResetRig({
      backend: "tmux",
      initialFooter: "GPT-6.3-Astra medium · /repo",
    });
    const stage2Res = await thinkingChangeRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra", thinkingOption: "high" },
      { terminalId: thinkingChangeRig.paneId, paneId: thinkingChangeRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(thinkingChangeRig.sentTexts).toEqual([]);
    expect(thinkingChangeRig.signals).toEqual([4200]);
    expect(thinkingChangeRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra", "-c", "model_reasoning_effort=high"],
      }),
    ]);
    expect(stage2Res?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });

    // Same-model thinking-only change to that model's `defaultThinkingLevel` (`high` -> `medium` on `gpt-6.3-astra`)
    // must ALSO route to Stage 2 restart (not Stage 1 `/new`, which would keep CLI `-c model_reasoning_effort=high`).
    const sameModelThinkingRig = createCodexResetRig({
      backend: "tmux",
      argv: ["codex", "--no-daemon", "--model", "gpt-6.3-astra", "-c", "model_reasoning_effort=high"],
      initialFooter: "GPT-6.3-Astra high · /repo",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra high · /repo", ansi: true })],
    });
    const sameModelStage2 = await sameModelThinkingRig.run(
      { ...BASE_CONFIG, model: "gpt-6.3-astra", thinkingOption: "medium" },
      { terminalId: sameModelThinkingRig.paneId, paneId: sameModelThinkingRig.paneId, model: "gpt-6.3-astra", thinkingOption: "high" },
    );
    expect(sameModelThinkingRig.sentTexts).toEqual([]);
    expect(sameModelThinkingRig.signals).toEqual([4200]);
    expect(sameModelThinkingRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6.3-astra", "-c", "model_reasoning_effort=medium"],
      }),
    ]);
    expect(sameModelStage2?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });
  });

  it("does not send /model on unchanged /clear when post-/new screen is U L T R A (actual model unknown, preserves ultra effort)", async () => {
    const rig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: ["» \x1b[2mAsk Codex to do anything\x1b[0m\n\n                    U L T R A"],
    });

    const result = await rig.run(
      { ...BASE_CONFIG, model: "gpt-6-sol", thinkingOption: "ultra" },
      { terminalId: rig.paneId, paneId: rig.paneId, model: "gpt-6-sol", thinkingOption: "ultra" },
    );

    expect(rig.signals).toEqual([]);
    expect(rig.sentTexts).toEqual(["/new"]);
    expect(result?.sessionRef).toEqual({ kind: "id", value: "codex-new-2" });
    expect(result?.resolvedConfig).toBeUndefined();
  });

  it("never resends or restarts when post-/new /model times out, is rejected (written_not_submitted), or returns an inline error, and surfaces ACTUAL model", async () => {
    // 1. Timeout: Codex ignores `/model` and stays on `gpt-6.3-astra default` -> 1 send, 0 retries, 0 SIGTERM, reports actual `gpt-6.3-astra`.
    const timeoutRig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi: true })],
      onModelEnter: () => ({
        guardedReply: { type: "ok", mode: "best-effort" },
        nextScreen: codexScreen({ footer: "GPT-6.3-Astra default · /repo", ansi: true }),
      }),
    });
    const timeoutRes = await timeoutRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra", thinkingOption: "high" },
      { terminalId: timeoutRig.paneId, paneId: timeoutRig.paneId, model: "gpt-6-astra", thinkingOption: "high" },
    );
    expect(timeoutRig.signals).toEqual([]);
    expect(timeoutRig.starts).toEqual([]);
    expect(timeoutRig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(timeoutRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6.3-astra", thinkingOption: "medium" },
    });

    // 2. written_not_submitted (`guarded_send_keys` rejected) -> uncertain, 0 retries, 0 SIGTERM, reports actual screen model.
    const wnsRig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra low · /repo", ansi: true })],
      onModelEnter: () => ({
        guardedReply: { type: "rejected", mode: "best-effort", code: "screen_changed", message: "Screen changed" },
        nextScreen: codexScreen({ footer: "GPT-6.3-Astra low · /repo", ansi: true }),
      }),
    });
    const wnsRes = await wnsRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: wnsRig.paneId, paneId: wnsRig.paneId, model: "gpt-6-astra" },
    );
    expect(wnsRig.signals).toEqual([]);
    expect(wnsRig.starts).toEqual([]);
    expect(wnsRig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(wnsRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6.3-astra", thinkingOption: "low" },
    });

    // 3. Panel opened during `/model` -> uncertain + actual screen unreadable -> resolvedConfig clears model/thinking to null (never silently shows requested).
    const panelRig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra low · /repo", ansi: true })],
      onModelEnter: () => ({
        guardedReply: { type: "ok", mode: "best-effort" },
        nextScreen: "Select Model and Effort\n› GPT-6-Astra\nenter select · esc back",
      }),
    });
    const panelRes = await panelRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: panelRig.paneId, paneId: panelRig.paneId, model: "gpt-6-astra" },
    );
    expect(panelRig.signals).toEqual([]);
    expect(panelRig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(panelRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: null, thinkingOption: null },
    });
  });

  it("refuses post-/new /model with zero bytes written if fresh processInstanceId or terminal draft guard fails after /new", async () => {
    const pidReplacedRig = createCodexResetRig({
      backend: "tmux",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra low · /repo", ansi: true })],
      mutateAfterNewBeforeModel: ({ setInstanceSuffix }) => {
        setInstanceSuffix("restarted-proc");
      },
    });
    const pidRes = await pidReplacedRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: pidReplacedRig.paneId, paneId: pidReplacedRig.paneId, model: "gpt-6-astra" },
    );
    expect(pidReplacedRig.signals).toEqual([]);
    expect(pidReplacedRig.sentTexts).toEqual(["/new"]);
    expect(pidRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6.3-astra", thinkingOption: "low" },
    });
  });

  it("propagates authoritative actual model/effort (and never resends) through eager pre-reset -> freshSessionRef -> Paseo session.config", async () => {
    const workDir = await makeTempDir();
    const runEagerCase = async (scenario: {
      name: string;
      resolvedConfig: { model?: string | null; thinkingOption?: string | null };
      expectedModel: string | undefined;
      expectedThinking: string | undefined;
    }) => {
      const fake = await FakeBackend.create();
      fakeBackends.push(fake);
      let activeSession = "codex-old-1";
      let resetCalls = 0;

      fake.handle("agent.list", (req, stream) => {
        stream.end(
          `${JSON.stringify({
            id: req.id,
            result: {
              type: "agent_list",
              agents: [
                {
                  terminal_id: "tmux:%1",
                  name: "codex-1",
                  agent: "codex",
                  agent_status: "idle",
                  agent_session: { source: "tmux:codex", agent: "codex", kind: "id", value: activeSession },
                  workspace_id: "tmux:ws:$0",
                  tab_id: "tmux:tab:@0",
                  pane_id: "tmux:%1",
                  focused: true,
                  interactive_ready: true,
                  cwd: workDir,
                  revision: 1,
                },
              ],
            },
          })}\n`,
        );
      });
      fake.reply("pane.process_info", {
        type: "pane_process_info",
        process_info: {
          pane_id: "tmux:%1",
          shell_pid: 100,
          tty: "/dev/ttys001",
          foreground_process_group_id: 4200,
          foreground_processes: [{ pid: 4200, name: "codex", argv: ["codex", "--no-daemon"] }],
        },
      });

      const adapter = {
        ...codexAdapter,
        readCatalog: async () => CODEX_CATALOG,
        inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `${pid}@start` }),
      };

      const provider = createSocketProvider(adapter, async () => fake.socketPath, {
        ignoreDraftControlsProbe: true,
        openSessions: new OpenSessions(),
        isAgentArchived: (id) => id === "paseo-old",
        getPaseo: () => ({
          agents: {
            ref: (id: string) => ({
              respondToPermission: async () => {},
              refresh: async () => ({ agent: { id, archivedAt: new Date(Date.now() - 1_000).toISOString() } }),
            }),
          },
        }),
        resetInPane: async (cfg, origin) => {
          if (origin.freshSessionRef?.value === activeSession) {
            // Reusing eager pre-reset: must receive carried-over resolvedConfig & configureAttempted with ZERO resends.
            expect(origin.freshConfigureAttempted, scenario.name).toBe(true);
            expect(origin.freshResolvedConfig, scenario.name).toEqual(scenario.resolvedConfig);
            return {
              agentName: "codex-1",
              terminalId: origin.terminalId,
              paneId: origin.paneId ?? origin.terminalId,
              tabId: "tmux:tab:@0",
              workspaceId: "tmux:ws:$0",
              createdWorkspace: false,
              cwd: cfg.cwd,
              sessionRef: { kind: "id", value: activeSession },
              resolvedConfig: origin.freshResolvedConfig,
              configureAttempted: origin.freshConfigureAttempted,
            };
          }
          resetCalls += 1;
          activeSession = "codex-fresh-2";
          return {
            agentName: "codex-1",
            terminalId: origin.terminalId,
            paneId: origin.paneId ?? origin.terminalId,
            tabId: "tmux:tab:@0",
            workspaceId: "tmux:ws:$0",
            createdWorkspace: false,
            cwd: cfg.cwd,
            sessionRef: { kind: "id", value: activeSession },
            resolvedConfig: scenario.resolvedConfig,
            configureAttempted: true,
          };
        },
      });

      const connection = await provider.connect({
        versions: [1],
        capabilities: ["session.list", "session.persistence", "prompt.message"],
      });
      openConnections.push(connection);
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));

      // Draft probe starts eager pre-reset (even when config.model is omitted).
      await connection.send({
        type: "session.open",
        requestId: `probe-${scenario.name}`,
        sessionId: `s-probe-${scenario.name}`,
        config: {
          ...BASE_CONFIG,
          cwd: workDir,
          env: {},
          providerOptions: {
            [MUX_ORIGIN_OPTION]: {
              terminalId: "tmux:%1",
              paneId: "tmux:%1",
              agentId: "paseo-old",
              model: "gpt-6-astra",
              thinkingOption: "high",
            },
          },
        },
        history: "skip",
      });
      await vi.waitFor(() => expect(resetCalls).toBe(1));

      // First message arrives requesting `gpt-6-astra` + `high` -> must publish authoritative actual config instead!
      await connection.send({
        type: "session.open",
        requestId: `open-${scenario.name}`,
        sessionId: `s-open-${scenario.name}`,
        config: {
          ...BASE_CONFIG,
          cwd: workDir,
          model: "gpt-6-astra",
          thinkingOption: "high",
          env: { PASEO_AGENT_ID: `paseo-new-${scenario.name}` },
          providerOptions: {
            [MUX_ORIGIN_OPTION]: {
              terminalId: "tmux:%1",
              paneId: "tmux:%1",
              agentId: "paseo-old",
              model: "gpt-6-astra",
              thinkingOption: "high",
            },
          },
        },
        history: "skip",
      });
      await vi.waitFor(() =>
        expect(events.some((e) => e.type === "session.ready" && e.requestId === `open-${scenario.name}`)).toBe(true),
      );
      expect(resetCalls).toBe(1);

      const readyIdx = events.findIndex((e) => e.type === "session.ready" && e.requestId === `open-${scenario.name}`);
      const cfgEvent = events
        .slice(0, readyIdx)
        .findLast(
          (e): e is Extract<ProviderEvent, { type: "session.config" }> =>
            e.type === "session.config" && e.sessionId === `s-open-${scenario.name}`,
        );
      expect(cfgEvent, scenario.name).toBeDefined();
      expect(cfgEvent?.config.model, scenario.name).toBe(scenario.expectedModel);
      expect(cfgEvent?.config.thinkingOption, scenario.name).toBe(scenario.expectedThinking);
      const publishedOrigin = cfgEvent?.config.providerOptions?.[MUX_ORIGIN_OPTION] as Record<string, unknown> | undefined;
      expect(publishedOrigin?.model, scenario.name).toBe(scenario.expectedModel);
      expect(publishedOrigin?.thinkingOption, scenario.name).toBe(scenario.expectedThinking);
    };

    // Case 1: `/model` succeeded and reset effort from `high` -> `low`.
    await runEagerCase({
      name: "effort-reset",
      resolvedConfig: { model: "gpt-6-astra", thinkingOption: "low" },
      expectedModel: "gpt-6-astra",
      expectedThinking: "low",
    });

    // Case 2: `/model` failed/uncertain and terminal remained on `gpt-6.3-astra` / `medium`.
    await runEagerCase({
      name: "actual-fallback",
      resolvedConfig: { model: "gpt-6.3-astra", thinkingOption: "medium" },
      expectedModel: "gpt-6.3-astra",
      expectedThinking: "medium",
    });

    // Case 3: `/model` uncertain AND screen unreadable -> clears unapplied requested model/thinking completely!
    await runEagerCase({
      name: "unknown-actual",
      resolvedConfig: { model: null, thinkingOption: null },
      expectedModel: undefined,
      expectedThinking: undefined,
    });
  });

  it("restarts Codex with --model (never sending /new) when catalog is missing/unreadable and draft changed model, while keeping unchanged /clear in Stage 1", async () => {
    // 1. Missing/unreadable catalog (`catalogModels: null`, `readCatalog` returns null) + model changed -> Stage 2 restart, zero `/new`.
    const emptyCodexHome = await makeTempDir();
    const missingChangedRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      host: { home: emptyCodexHome, env: { CODEX_HOME: emptyCodexHome } },
      initialFooter: "GPT-6.3-Astra medium · /repo",
    });
    const restartRes = await missingChangedRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: missingChangedRig.paneId, paneId: missingChangedRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(missingChangedRig.sentTexts).toEqual([]);
    expect(missingChangedRig.signals).toEqual([4200]);
    expect(missingChangedRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra"],
      }),
    ]);
    expect(restartRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });
    expect(restartRes?.resolvedConfig).toBeUndefined();

    // 1b. Corrupt `models_cache.json` on disk + cold cache + model changed -> Stage 2 restart, zero `/new`.
    const corruptCodexHome = await makeTempDir();
    await writeFile(join(corruptCodexHome, "models_cache.json"), "{not-valid-json", "utf8");
    const corruptChangedRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      host: { home: corruptCodexHome, env: { CODEX_HOME: corruptCodexHome } },
      initialFooter: "GPT-6.3-Astra medium · /repo",
    });
    const corruptRestartRes = await corruptChangedRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: corruptChangedRig.paneId, paneId: corruptChangedRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(corruptChangedRig.sentTexts).toEqual([]);
    expect(corruptChangedRig.signals).toEqual([4200]);
    expect(corruptChangedRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra"],
      }),
    ]);
    expect(corruptRestartRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });
    expect(corruptRestartRes?.resolvedConfig).toBeUndefined();

    // 2. Same when eager pre-reset already left `freshSessionRef` and user then changed model before sending.
    const freshChangedRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: [],
      readCatalog: async () => null,
      initialFooter: "GPT-6.3-Astra medium · /repo",
    });
    const freshRestartRes = await freshChangedRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      {
        terminalId: freshChangedRig.paneId,
        paneId: freshChangedRig.paneId,
        model: "gpt-6.3-astra",
        freshSessionRef: { kind: "id", value: "codex-old-1" },
      },
    );
    expect(freshChangedRig.sentTexts).toEqual([]);
    expect(freshChangedRig.signals).toEqual([4200]);
    expect(freshChangedRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra"],
      }),
    ]);
    expect(freshRestartRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });

    // 3. Partial catalog (e.g. `config.toml` only, missing target model) + cold cache -> Stage 2 restart, zero `/new`.
    const partialCatalogRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      readCatalog: async () => ({ model: "gpt-6.3-astra", thinkingLevel: "medium", models: [CODEX_MODELS[0]!] }),
    });
    const partialRes = await partialCatalogRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: partialCatalogRig.paneId, paneId: partialCatalogRig.paneId, model: "gpt-6.3-astra" },
    );
    expect(partialCatalogRig.sentTexts).toEqual([]);
    expect(partialCatalogRig.signals).toEqual([4200]);
    expect(partialCatalogRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra"],
      }),
    ]);
    expect(partialRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });

    // 4. Missing catalog + model UNCHANGED (plain `/clear`) -> stays Stage 1 (`/new`), zero SIGTERM/restart.
    const unchangedRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      host: { home: emptyCodexHome, env: { CODEX_HOME: emptyCodexHome } },
      initialFooter: "GPT-6.3-Astra medium · /repo",
    });
    const unchangedRes = await unchangedRig.run(
      { ...BASE_CONFIG, model: "gpt-6.3-astra", thinkingOption: "medium" },
      { terminalId: unchangedRig.paneId, paneId: unchangedRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(unchangedRig.signals).toEqual([]);
    expect(unchangedRig.starts).toEqual([]);
    expect(unchangedRig.sentTexts).toEqual(["/new"]);
    expect(unchangedRes?.sessionRef).toEqual({ kind: "id", value: "codex-new-2" });
    expect(unchangedRes?.resolvedConfig).toBeUndefined();

    // 5. Cold cache (`catalogModels: null`) where `readCatalog` succeeds with target model -> pre-reads once, stays Stage 1 (`/new` + `/model`), zero SIGTERM.
    let readCatalogCalls = 0;
    const coldReadableRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      readCatalog: async () => {
        readCatalogCalls += 1;
        return CODEX_CATALOG;
      },
      initialFooter: "GPT-6.3-Astra medium · /repo",
      postNewScreens: [codexScreen({ footer: "GPT-6.3-Astra medium · /repo", ansi: true })],
    });
    const coldReadableRes = await coldReadableRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: coldReadableRig.paneId, paneId: coldReadableRig.paneId, model: "gpt-6.3-astra", thinkingOption: "medium" },
    );
    expect(readCatalogCalls).toBe(1);
    expect(coldReadableRig.signals).toEqual([]);
    expect(coldReadableRig.starts).toEqual([]);
    expect(coldReadableRig.sentTexts).toEqual(["/new", "/model gpt-6-astra"]);
    expect(coldReadableRes).toMatchObject({
      sessionRef: { kind: "id", value: "codex-new-2" },
      configureAttempted: true,
      resolvedConfig: { model: "gpt-6-astra", thinkingOption: "low" },
    });

    // 6. `readCatalog` throwing/rejecting fails closed to Stage 2 restart with zero `/new`.
    const throwingCatalogRig = createCodexResetRig({
      backend: "tmux",
      catalogModels: null,
      readCatalog: async () => {
        throw new Error("EACCES reading models_cache.json");
      },
    });
    const throwingRes = await throwingCatalogRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: throwingCatalogRig.paneId, paneId: throwingCatalogRig.paneId, model: "gpt-6.3-astra" },
    );
    expect(throwingCatalogRig.sentTexts).toEqual([]);
    expect(throwingCatalogRig.signals).toEqual([4200]);
    expect(throwingCatalogRig.starts).toEqual([
      expect.objectContaining({
        kind: "codex",
        args: ["--no-daemon", "--model", "gpt-6-astra"],
      }),
    ]);
    expect(throwingRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });

    // 7. Argv-pinned Codex (`codex resume <id>`) already requires Stage 2 -> skips `readCatalog` pre-read completely.
    let pinnedReadCatalogCalls = 0;
    const pinnedRig = createCodexResetRig({
      backend: "tmux",
      argv: ["codex", "--no-daemon", "resume", "codex-old-1"],
      catalogModels: null,
      readCatalog: async () => {
        pinnedReadCatalogCalls += 1;
        return CODEX_CATALOG;
      },
    });
    const pinnedRes = await pinnedRig.run(
      { ...BASE_CONFIG, model: "gpt-6-astra" },
      { terminalId: pinnedRig.paneId, paneId: pinnedRig.paneId, model: "gpt-6.3-astra" },
    );
    expect(pinnedReadCatalogCalls).toBe(0);
    expect(pinnedRig.sentTexts).toEqual([]);
    expect(pinnedRig.signals).toEqual([4200]);
    expect(pinnedRes?.sessionRef).toEqual({ kind: "id", value: "codex-restarted-3" });
  });
});
