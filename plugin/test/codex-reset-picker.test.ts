import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { confirmCodexNewConversation, parseCodexNewConversationPicker } from "../server/harness/codex/reset-picker.js";
import { LaunchError } from "../server/launch.js";
import { resetAgentInPane } from "../server/reset.js";
import { mockBackendRequest } from "./fake-backend.js";
import { owning } from "./support/origin-owner.js";

const FIXTURES = join(fileURLToPath(new URL(".", import.meta.url)), "fixtures", "tui", "codex");
const screen = (name: string) => readFileSync(join(FIXTURES, `${name}.screen.txt`), "utf8");

// Real captures (codex-cli 0.177.4): `/new` in a git checkout, see test/fixtures/tui/README.md.
const PICKER_KEEP = screen("new-worktree-picker-keep.02-after-enter");
const PICKER_CURSOR_ON_NEW = screen("new-worktree-picker-nav-back.03-after-down");
const COMPOSER_AFTER_KEEP = screen("new-worktree-picker-keep.03-after-enter-keep");

const CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "atomic",
  terminalAttach: true,
  ansiScreenRead: true,
};

describe("parseCodexNewConversationPicker on real Codex captures", () => {
  it("recognises the picker only with the cursor on `1. Use current Git worktree`", () => {
    expect(parseCodexNewConversationPicker(PICKER_KEEP)).toEqual({ kind: "keep_selected" });
    expect(parseCodexNewConversationPicker(PICKER_CURSOR_ON_NEW)).toEqual({
      kind: "unrecognised",
      reason: "cursor_not_on_keep",
    });
    for (const name of [
      "new-worktree-picker-keep.00-initial",
      "new-worktree-picker-keep.01-after-type-new",
      "new-worktree-picker-keep.03-after-enter-keep",
      "new-worktree-picker-nav-back.04-after-esc",
    ]) {
      expect(parseCodexNewConversationPicker(screen(name)), name).toEqual({ kind: "absent" });
    }
  });

  it("refuses a cut-off, extended or repeated picker", () => {
    const lines = PICKER_KEEP.split("\n");
    const without = (pattern: RegExp) => lines.filter((line) => !pattern.test(line)).join("\n");
    expect(parseCodexNewConversationPicker(without(/enter select/))).toEqual({ kind: "unrecognised", reason: "layout" });
    expect(parseCodexNewConversationPicker(without(/2\. Create new Git worktree/))).toEqual({
      kind: "unrecognised",
      reason: "layout",
    });
    expect(parseCodexNewConversationPicker(`${PICKER_KEEP}\n  3. Something else\n`)).toEqual({
      kind: "unrecognised",
      reason: "layout",
    });
    expect(
      parseCodexNewConversationPicker(PICKER_KEEP.replace("Keep using the current working directory", "Keep using")),
    ).toEqual({ kind: "unrecognised", reason: "layout" });
    expect(
      parseCodexNewConversationPicker(`  Where should the new conversation run?\n${PICKER_KEEP}`),
    ).toEqual({ kind: "unrecognised", reason: "repeated_question" });
  });
});

describe("confirmCodexNewConversation", () => {
  const run = async (
    text: string | Error,
    options: { caps?: Partial<BackendCapabilities>; guarded?: unknown } = {},
  ) => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const request = mockBackendRequest(async (method, params) => {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === "pane.read") {
        if (text instanceof Error) throw text;
        return { type: "pane_read", read: { pane_id: "hc:c1", text } };
      }
      if (method === "pane.guarded_send_keys") {
        if (options.guarded instanceof Error) throw options.guarded;
        return options.guarded ?? { type: "ok", mode: "atomic" };
      }
      throw new Error(`unexpected ${method}`);
    });
    const result = await confirmCodexNewConversation(
      { pid: 310, paneId: "hc:c1" },
      {
        request,
        signal: new AbortController().signal,
        capabilities: () => ({ ...CAPS, ...options.caps }),
      },
    );
    return { result, guarded: calls.filter((call) => call.method === "pane.guarded_send_keys") };
  };

  it("presses Enter once, pinned to the parsed screen and the Codex PID", async () => {
    const { result, guarded } = await run(PICKER_KEEP);
    expect(result).toEqual({ type: "confirmed" });
    expect(guarded).toEqual([
      {
        method: "pane.guarded_send_keys",
        params: {
          pane_id: "hc:c1",
          keys: ["enter"],
          expected_screen_hash: hashGuardedScreen(PICKER_KEEP, "raw"),
          expected_pid: 310,
          screen: { source: "visible", strip_ansi: true },
          screen_hash_mode: "raw",
        },
      },
    ]);
  });

  it("sends no key without a recognised picker, a readable screen, or guarded writes", async () => {
    expect(await run(COMPOSER_AFTER_KEEP)).toEqual({ result: { type: "absent" }, guarded: [] });
    expect(await run(PICKER_CURSOR_ON_NEW)).toEqual({
      result: { type: "refused", reason: "cursor_not_on_keep" },
      guarded: [],
    });
    expect(await run(new Error("read failed"))).toEqual({
      result: { type: "refused", reason: "unreadable_screen" },
      guarded: [],
    });
    expect(await run(PICKER_KEEP, { caps: { guardedWrite: "none" } })).toEqual({
      result: { type: "refused", reason: "no_guarded_write" },
      guarded: [],
    });
  });

  it("reports a guard refusal as refused and a failed write as uncertain", async () => {
    const refused = await run(PICKER_KEEP, {
      guarded: { type: "rejected", mode: "atomic", code: "screen_changed", message: "changed" },
    });
    expect(refused.result).toEqual({ type: "refused", reason: "screen_changed" });
    const failed = await run(PICKER_KEEP, { guarded: new Error("socket closed") });
    expect(failed.result.type).toBe("uncertain");
    expect(failed.guarded).toHaveLength(1);
  });
});

describe("resetAgentInPane answers the Codex /new worktree picker", () => {
  const BASE_CONFIG: ProviderSessionConfig = {
    cwd: "/repo",
    env: { PASEO_AGENT_ID: "agent-2" },
    mcpServers: {},
    settings: {},
    persist: true,
  };

  /** Codex in a git checkout: `/new` opens the picker; the session switches only once it is answered. */
  const rig = (pickerScreen: string) => {
    const signals: number[] = [];
    const guarded: Array<Record<string, unknown>> = [];
    let picker = false;
    let sessionId = "codex-old-1";
    let clock = 0;
    const agent = () => ({
      terminal_id: "hc:c1",
      name: "codex-main",
      agent: "codex",
      agent_status: picker ? "blocked" : "idle",
      agent_session: { source: "hc:codex-hook", agent: "codex", kind: "id", value: sessionId },
      workspace_id: "hc:ws",
      tab_id: "hc:tab",
      pane_id: "hc:c1",
      focused: true,
      interactive_ready: true,
      cwd: "/repo",
      revision: 1,
    });
    const request = mockBackendRequest(async (method, params) => {
      if (method === "pane.list") {
        return {
          type: "pane_list",
          panes: [{ pane_id: "hc:c1", terminal_id: "hc:c1", workspace_id: "hc:ws", tab_id: "hc:tab", focused: true, agent_status: "idle", cwd: "/repo", revision: 1 }],
        };
      }
      if (method === "agent.list") return { type: "agent_list", agents: [agent()] };
      if (method === "pane.process_info") {
        return {
          type: "pane_process_info",
          process_info: { pane_id: "hc:c1", shell_pid: 10, foreground_process_group_id: 310, foreground_processes: [{ pid: 310, name: "codex", argv0: "codex", argv: ["codex"] }] },
        };
      }
      if (method === "pane.process_identity") {
        return { type: "pane_process_identity", supported: true, remote: false, host: null, pid: 310, instanceId: "310@1", tty: null };
      }
      if (method === "pane.read") {
        return { type: "pane_read", read: { pane_id: "hc:c1", text: picker ? pickerScreen : "› \n" } };
      }
      if (method === "agent.prompt") {
        if (params?.text === "/new") picker = true;
        return { type: "agent_prompted", agent: agent() };
      }
      if (method === "pane.guarded_send_keys") {
        guarded.push(params ?? {});
        if (params?.expected_screen_hash !== hashGuardedScreen(pickerScreen, "raw")) {
          return { type: "rejected", mode: "atomic", code: "screen_changed", message: "changed" };
        }
        picker = false;
        sessionId = "codex-new-2";
        return { type: "ok", mode: "atomic" };
      }
      throw new Error(`unexpected ${method}`);
    });
    const reset = () =>
      resetAgentInPane(
        {
          request,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
          signal: (pid) => signals.push(pid),
          checkDirectory: async () => {},
          readProcessInstanceId: async (pid) => `${pid}@1`,
        },
        { ...codexAdapter, inspectInput: async ({ pid }: { pid: number }) => ({ pid, instanceId: `inst-${pid}` }) },
        BASE_CONFIG,
        { terminalId: "hc:c1", paneId: "hc:c1", owner: owning("codex-old-1") },
        new AbortController().signal,
      );
    return { reset, signals, guarded };
  };

  it("keeps the working directory with one guarded Enter and finishes in-process", async () => {
    const { reset, signals, guarded } = rig(PICKER_KEEP);
    const result = await reset();
    expect(signals).toEqual([]);
    expect(guarded.map((params) => params.keys)).toEqual([["enter"]]);
    expect(result?.sessionRef).toEqual({ kind: "id", value: "codex-new-2" });
  });

  it("sends no key and no signal when the cursor is not on the keep option", async () => {
    const { reset, signals, guarded } = rig(PICKER_CURSOR_ON_NEW);
    const error = await reset().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LaunchError);
    expect((error as LaunchError).code).toBe("not_ready");
    expect((error as LaunchError).message).toMatch(/in-process reset already wrote to the terminal/);
    expect(guarded).toEqual([]);
    expect(signals).toEqual([]);
  });
});
