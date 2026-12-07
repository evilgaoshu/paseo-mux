import { createSocketProvider } from "./support/socket-backend.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatPromptWithAttachments,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  savePromptImages,
} from "../server/attachments.js";
import { bindingOf } from "../server/binding.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { capabilitiesFor, HerdrHarnessSession } from "../server/session.js";
import { FakeHerdr } from "./fake-herdr.js";
import { FAKE_HARNESS_ID, FakeTranscript, makeFakeAdapter } from "./fake-harness.js";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X7cAAAAASUVORK5CYII=";

const dirs: string[] = [];
const savedXdgState = process.env.XDG_STATE_HOME;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function fakeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
  return {
    terminal_id: "hc:t1",
    name: "fake-demo",
    agent: FAKE_HARNESS_ID,
    title: "Fake Demo",
    terminal_title: null,
    terminal_title_stripped: null,
    display_agent: "fake",
    agent_status: "idle",
    screen_detection_skipped: false,
    state_labels: {},
    tokens: {},
    agent_session: { source: `herdr:${FAKE_HARNESS_ID}`, agent: FAKE_HARNESS_ID, kind: "id", value: "fake-session-1" },
    workspace_id: "hc:ws:default",
    tab_id: "hc:tab:default:main",
    pane_id: "hc:t1",
    focused: true,
    launch_pending: false,
    interactive_ready: true,
    state_change_seq: 1,
    completion_seq: 1,
    cwd: "/work",
    foreground_cwd: "/work",
    revision: 1,
    ...overrides,
  };
}

afterEach(async () => {
  if (savedXdgState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedXdgState;
  while (dirs.length) {
    await fs.rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("prompt.image attachment store", () => {
  it("saves PNG, JPEG, WEBP, and GIF with 0600 permissions inside a 0700 directory and formats prompt text", async () => {
    const dir = await makeTempDir("paseo-att-");
    const attDir = path.join(dir, "attachments");
    const saved = await savePromptImages(
      [
        { data: TINY_PNG_B64, mimeType: "image/png" },
        { data: `data:image/jpeg;base64,${TINY_PNG_B64}`, mimeType: "image/jpeg" },
        { data: TINY_PNG_B64, mimeType: "image/webp" },
        { data: TINY_PNG_B64, mimeType: "image/gif" },
      ],
      { dir: attDir },
    );
    expect(saved).toHaveLength(4);
    expect(saved.map((p) => path.extname(p))).toEqual([".png", ".jpg", ".webp", ".gif"]);
    expect((await fs.lstat(attDir)).mode & 0o777).toBe(0o700);
    for (const filePath of saved) {
      const stat = await fs.lstat(filePath);
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const formatted = formatPromptWithAttachments("Look at this", [saved[0]!], ["/tmp/doc.pdf"]);
    expect(formatted).toBe(`[Attached image: ${saved[0]}]\n[Attached file: /tmp/doc.pdf]\nLook at this`);
    expect(formatPromptWithAttachments("   ", [saved[0]!])).toBe(`[Attached image: ${saved[0]}]`);
  });

  it("rejects unsupported MIME types, oversized payloads, invalid base64, and too many images", async () => {
    const dir = await makeTempDir("paseo-att-err-");
    await expect(savePromptImages([{ data: TINY_PNG_B64, mimeType: "image/svg+xml" }], { dir })).rejects.toThrow(/Unsupported image type/i);
    await expect(savePromptImages([{ data: "not!valid!base64!!!", mimeType: "image/png" }], { dir })).rejects.toThrow(/base64/i);

    const tooBig = Buffer.alloc(MAX_IMAGE_BYTES + 32, 1).toString("base64");
    await expect(savePromptImages([{ data: tooBig, mimeType: "image/png" }], { dir })).rejects.toThrow(/size limit/i);

    const tooMany = Array.from({ length: MAX_IMAGES_PER_PROMPT + 1 }, () => ({ data: TINY_PNG_B64, mimeType: "image/png" }));
    await expect(savePromptImages(tooMany, { dir })).rejects.toThrow(/At most/i);
  });
});

describe("prompt.image session integration & shell rejection", () => {
  it("declares prompt.image capability and delivers image-only and mixed prompts to adapter", async () => {
    const stateDir = await makeTempDir("paseo-xdg-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
        submitted.push(text);
        return { type: "accepted" as const };
      },
    };
    expect(capabilitiesFor(adapter)).toContain("prompt.image");

    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter, null);
    const events: ProviderEvent[] = [];
    const session = new HerdrHarnessSession("s1", binding, {
      adapter,
      listAgents: async () => [agent],
      request: async () => ({
        type: "pane_process_info",
        process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");
      await session.prompt({
        clientMessageId: "img-only",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatch(/^\[Attached image: .*\/paseo4herdr\/attachments\/[0-9a-f-]+\.png\]$/);
      const match = /\[Attached image: (.+)\]/.exec(submitted[0]!);
      expect(match).not.toBeNull();
      expect((await fs.lstat(match![1]!)).mode & 0o777).toBe(0o600);
    } finally {
      session.close();
    }
  });

  it("refuses image attachments on opted-in plain-shell bindings without writing files", async () => {
    const stateDir = await makeTempDir("paseo-xdg-shell-");
    process.env.XDG_STATE_HOME = stateDir;

    const adapter = makeFakeAdapter(undefined, { binding: "pane", turnEvidence: "status" });
    const agent = fakeAgent({ agent: null, agent_session: null });
    const binding = { ...bindingOf(agent, adapter, null), allowShell: true, allowShellEpoch: 1, occupant: { pid: 100, tty: "/dev/pts/1", instanceId: "100@1", shell: true as const } };
    const events: ProviderEvent[] = [];
    const session = new HerdrHarnessSession("s-shell", binding, {
      adapter,
      listAgents: async () => [agent],
      request: async () => ({ type: "pane_process_info", process_info: { pane_id: agent.pane_id, shell_pid: 100, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "bash" }] } }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    session.state.connected = true;

    await session.prompt({
      clientMessageId: "img-shell",
      delivery: "auto",
      input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
    });
    const failed = events.find((e) => e.type === "session.prompt_result");
    expect(failed).toMatchObject({ result: { type: "failed", error: { message: expect.stringMatching(/not supported for shell/i) } } });
    await expect(fs.lstat(path.join(stateDir, "paseo4herdr", "attachments"))).rejects.toThrow();
    session.close();
  });
});

describe("transcript-mode idle-settle safety valve", () => {
  it("settles an active transcript-mode turn when backend stays idle/done even if transcript remains on a tool/GENERIC entry", async () => {
    const transcript = new FakeTranscript();
    const adapter = makeFakeAdapter(transcript);
    let currentAgent = fakeAgent({ agent_status: "idle", completion_seq: 1 });
    const binding = bindingOf(currentAgent, adapter, null);
    const events: ProviderEvent[] = [];

    const session = new HerdrHarnessSession("s-settle", binding, {
      adapter,
      transcriptIdleSettleMs: 40,
      listAgents: async () => [currentAgent],
      request: async () => ({
        type: "pane_process_info",
        process_info: { pane_id: currentAgent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");
      // Backend starts working (e.g. tool call in terminal) and transcript stays in turnState: "working" (user entry with no completed assistant end).
      transcript.set([{ id: "u1", kind: "user", text: "go" }]);
      currentAgent = fakeAgent({ agent_status: "working", state_change_seq: 2, completion_seq: 1 });
      await session.live.reconcile();
      expect(events.some((e) => e.type === "session.turn" && e.state === "started")).toBe(true);

      // Backend finishes (done) while transcript still has no trailing completed turn end (turnState: "working").
      currentAgent = fakeAgent({ agent_status: "done", state_change_seq: 3, completion_seq: 2 });
      await session.live.reconcile();
      // Wait slightly past transcriptIdleSettleMs (40ms) for the armed safety-valve timer to fire.
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(events.some((e) => e.type === "session.turn" && e.state === "completed")).toBe(true);
      expect(session.state.tracker.isActive).toBe(false);
    } finally {
      session.close();
    }
  });
});

describe("Paseo listDraftControls probe guard", () => {
  it("answers session.open without PASEO_AGENT_ID as an empty probe session without invoking launch()", async () => {
    const fake = await FakeHerdr.create();
    const launch = vi.fn(async () => {
      throw new Error("launch must NOT be called for draft-controls probe");
    });
    const adapter = makeFakeAdapter(undefined, {
      launch: { kind: FAKE_HARNESS_ID, args: () => [] },
    });
    const provider = createSocketProvider(adapter, async () => fake.socketPath, {
      ignoreDraftControlsProbe: true,
      launch,
    });
    const conn = await provider.connect({
      versions: [1],
      capabilities: ["session.list", "session.persistence", "prompt.message", "prompt.image"],
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((e) => events.push(e));
    try {
      await conn.send({
        type: "session.open",
        requestId: "req-probe",
        sessionId: "probe-1",
        config: { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true },
        history: "skip",
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(launch).not.toHaveBeenCalled();
      expect(events.some((e) => e.type === "session.opened" && e.sessionId === "probe-1")).toBe(true);
      expect(events.some((e) => e.type === "session.ready" && e.sessionId === "probe-1")).toBe(true);

      await conn.send({ type: "session.close", requestId: "req-close", sessionId: "probe-1" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(events.some((e) => e.type === "session.closed" && e.sessionId === "probe-1")).toBe(true);
    } finally {
      await conn.close();
      await fake.close();
    }
  });
});

describe("native two-step bracketed-paste image delivery", () => {
  it("declares expected imagePasteMode on built-in adapters", () => {
    expect(agyAdapter.imagePasteMode).toBe("bracketed-line");
    expect(claudeAdapter.imagePasteMode).toBe("bracketed-each");
    expect(codexAdapter.imagePasteMode).toBe("bracketed-each");
    expect(piAdapter.imagePasteMode ?? "text").toBe("text");
  });

  it("bracketed-line (agy): pastes space-joined paths in one bracketed paste then submits clean user text, and uses Enter for image-only", async () => {
    const stateDir = await makeTempDir("paseo-bline-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
    const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      imagePasteMode: "bracketed-line" as const,
      submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
        submitted.push(text);
        return { type: "accepted" as const };
      },
    };
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter, null);
    const session = new HerdrHarnessSession("s-bline", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] } };
        }
        return { type: "ok" };
      },
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");
      // Mixed: 2 images + text -> single bracketed paste of space-joined paths + clean user text
      await session.prompt({
        clientMessageId: "m-mixed",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/jpeg" },
            { type: "text", text: "Compare these two screenshots" },
          ],
        },
      });
      const pastes = reqs.filter((r) => r.method === "pane.send_text");
      expect(pastes).toHaveLength(1);
      expect(pastes[0]!.params).toMatchObject({ pane_id: "hc:t1", bracketed: true });
      const pastedPaths = String(pastes[0]!.params?.text).split(" ");
      expect(pastedPaths).toHaveLength(2);
      expect(pastedPaths[0]).toMatch(/\.png$/);
      expect(pastedPaths[1]).toMatch(/\.jpg$/);
      expect(submitted).toEqual(["Compare these two screenshots"]);
      expect(session.state.pending?.text).toBe("Compare these two screenshots");

      // Settle turn 1 so we can send an image-only prompt next
      session.state.tracker.observeNativeTurnEnd("completed");
      session.state.pending = null;
      reqs.length = 0;
      submitted.length = 0;

      // Image-only: pastes path then sends Enter via pane.send_keys (does NOT call submitPrompt with empty text)
      await session.prompt({
        clientMessageId: "m-img-only",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/webp" },
          ],
        },
      });
      expect(reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
      expect(reqs.filter((r) => r.method === "pane.send_keys")).toEqual([
        { method: "pane.send_keys", params: { pane_id: "hc:t1", keys: ["enter"] } },
      ]);
      expect(submitted).toEqual([]);
      const pendingAfter = session.state.pending as { text: string } | null;
      expect(pendingAfter?.text).toBe("[Attached 2 images]");
    } finally {
      session.close();
    }
  });

  it("bracketed-each (claude/codex): pastes each image separately then submits clean text, falling back to text if first paste fails", async () => {
    const stateDir = await makeTempDir("paseo-beach-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
    const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let failPaste = false;
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      imagePasteMode: "bracketed-each" as const,
      submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
        submitted.push(text);
        return { type: "accepted" as const };
      },
    };
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter, null);
    const session = new HerdrHarnessSession("s-beach", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] } };
        }
        if (method === "pane.send_text" && failPaste) throw new Error("bracketed paste unsupported");
        return { type: "ok" };
      },
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");
      await session.prompt({
        clientMessageId: "c1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "image", data: TINY_PNG_B64, mimeType: "image/gif" },
            { type: "text", text: "Explain this bug" },
          ],
        },
      });
      const pastes = reqs.filter((r) => r.method === "pane.send_text");
      expect(pastes).toHaveLength(2);
      expect(String(pastes[0]!.params?.text)).toMatch(/\.png$/);
      expect(String(pastes[1]!.params?.text)).toMatch(/\.gif$/);
      expect(submitted).toEqual(["Explain this bug"]);

      // First-paste failure falls back safely to `[Attached image: ...]` text mode
      session.state.tracker.observeNativeTurnEnd("completed");
      session.state.pending = null;
      submitted.length = 0;
      failPaste = true;

      await session.prompt({
        clientMessageId: "c2",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "Fallback text" },
          ],
        },
      });
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatch(/^\[Attached image: .*\.png\]\nFallback text$/);
    } finally {
      session.close();
    }
  });
});
