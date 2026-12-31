import { createSocketProvider } from "./support/socket-backend.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent, ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertSafeAttachmentPath,
  ensurePrivateDir,
  formatPromptWithAttachments,
  InvalidAttachmentPathError,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  savePromptImages,
} from "../server/attachments.js";
import { bindingOf } from "../server/binding.js";
import type { AgentInfo } from "../server/backend/protocol.js";
import { BackendError } from "../server/backend/types.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { claudeAdapter } from "../server/harness/claude/adapter.js";
import { codexAdapter, codexPastedImageText } from "../server/harness/codex/adapter.js";
import { piAdapter } from "../server/harness/pi/adapter.js";
import { verifyPastedInput } from "../server/harness/prompt-guard-verify.js";
import type { HarnessAdapter, PromptDeliveryContext } from "../server/harness/types.js";
import { MuxHarnessSession } from "../server/session.js";
import { capabilitiesFor } from "../server/session-types.js";
import { FakeBackend, mockBackendRequest } from "./fake-backend.js";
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

  it("rejects CR or LF in attachment paths with InvalidAttachmentPathError (#154)", () => {
    for (const badPath of ["/tmp/a\nb.txt", "/tmp/a\rb.txt", "/tmp/a.txt\n", "\r/tmp/a.txt", "\n"]) {
      expect(() => assertSafeAttachmentPath(badPath)).toThrow(InvalidAttachmentPathError);
      try {
        formatPromptWithAttachments("check file", [], [badPath]);
        expect.unreachable("expected InvalidAttachmentPathError");
      } catch (error) {
        expect(error).toBeInstanceOf(InvalidAttachmentPathError);
        expect((error as InvalidAttachmentPathError).code).toBe("invalid_attachment_path");
      }
      expect(() => formatPromptWithAttachments("check image", [badPath], [])).toThrow(InvalidAttachmentPathError);
    }
  });

  it("ensurePrivateDir refuses symlinks, regular files, and foreign-uid directories, and enforces 0700 permissions (#154)", async () => {
    const base = await makeTempDir("paseo-att-sec-");

    // 1. Symlink to a real directory is refused (never followed).
    const realTarget = path.join(base, "real-target");
    await fs.mkdir(realTarget, { mode: 0o700 });
    const symlinkPath = path.join(base, "symlink-dir");
    await fs.symlink(realTarget, symlinkPath);
    await expect(ensurePrivateDir(symlinkPath)).rejects.toThrow(/not a regular directory/i);
    await expect(savePromptImages([{ data: TINY_PNG_B64, mimeType: "image/png" }], { dir: symlinkPath })).rejects.toThrow(
      /not a regular directory/i,
    );

    // 2. Regular file at the directory path is refused.
    const regularFile = path.join(base, "not-a-dir");
    await fs.writeFile(regularFile, "x", { mode: 0o600 });
    await expect(ensurePrivateDir(regularFile)).rejects.toThrow(/not a regular directory/i);

    // 3. Directory owned by another uid is refused.
    const foreignDir = path.join(base, "foreign-uid");
    await fs.mkdir(foreignDir, { mode: 0o700 });
    const currentUid = process.getuid?.() ?? 1000;
    await expect(ensurePrivateDir(foreignDir, () => currentUid + 1)).rejects.toThrow(/owned by another user/i);
    await expect(
      savePromptImages([{ data: TINY_PNG_B64, mimeType: "image/png" }], {
        dir: foreignDir,
        getuid: () => currentUid + 1,
      }),
    ).rejects.toThrow(/owned by another user/i);

    // 4. Existing loose-permission directory owned by current user is tightened to 0700.
    if (process.platform !== "win32") {
      const looseDir = path.join(base, "loose-dir");
      await fs.mkdir(looseDir, { mode: 0o755 });
      await fs.chmod(looseDir, 0o755);
      expect((await fs.lstat(looseDir)).mode & 0o777).toBe(0o755);
      await ensurePrivateDir(looseDir);
      expect((await fs.lstat(looseDir)).mode & 0o777).toBe(0o700);
    }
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
    const binding = bindingOf(agent, adapter);
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s1", binding, {
      adapter,
      listAgents: async () => [agent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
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
      expect(submitted[0]).toMatch(/^\[Attached image: .*\/paseo-mux\/attachments\/[0-9a-f-]+\.png\]$/);
      const match = /\[Attached image: (.+)\]/.exec(submitted[0]!);
      expect(match).not.toBeNull();
      expect((await fs.lstat(match![1]!)).mode & 0o777).toBe(0o600);
    } finally {
      session.close();
    }
  });
});

describe("transcript-mode idle-settle safety valve", () => {
  it("settles an active transcript-mode turn when backend stays idle/done even if transcript remains on a tool/GENERIC entry", async () => {
    const transcript = new FakeTranscript();
    const adapter = makeFakeAdapter(transcript);
    let currentAgent = fakeAgent({ agent_status: "idle", completion_seq: 1 });
    const binding = bindingOf(currentAgent, adapter);
    const events: ProviderEvent[] = [];

    const session = new MuxHarnessSession("s-settle", binding, {
      adapter,
      transcriptIdleSettleMs: 40,
      listAgents: async () => [currentAgent],
      request: mockBackendRequest(async () => ({
        type: "pane_process_info",
        process_info: { pane_id: currentAgent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
      })),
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
    const fake = await FakeBackend.create();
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
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("s-bline", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          return { type: "pane_process_info", process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] } };
        }
        if (method === "pane.read") {
          return { type: "pane_read", read: { pane_id: agent.pane_id, text: "ready > /tmp/pasted.png" } };
        }
        if (method === "pane.guarded_send_keys") {
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "ok" };
      }),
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

      // Image-only: pastes path then sends Enter via pane.guarded_send_keys (does NOT call submitPrompt or raw pane.send_keys)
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
      expect(reqs.filter((r) => r.method === "pane.send_keys")).toEqual([]);
      expect(reqs.filter((r) => r.method === "pane.guarded_send_keys")).toEqual([
        {
          method: "pane.guarded_send_keys",
          params: {
            pane_id: "hc:t1",
            keys: ["enter"],
            expected_screen_hash: hashGuardedScreen("ready > /tmp/pasted.png"),
            expected_pid: 100,
            screen: { source: "visible", strip_ansi: true },
            mark_prompt_submitted: true,
          },
        },
      ]);
      expect(submitted).toEqual([]);
      const pendingAfter = session.state.pending as { text: string } | null;
      expect(pendingAfter?.text).toBe("[Attached 2 images]");
    } finally {
      session.close();
    }
  });

  it("bracketed-each (claude/codex): pastes each image with expected_pid, falls back only on explicit pre-write unsupported BackendError, and reports delivery_uncertain without resending on uncertain errors", async () => {
    const stateDir = await makeTempDir("paseo-beach-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
    const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const events: ProviderEvent[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    let pasteErrorToThrow: unknown = null;
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      supportsSteer: true,
      imagePasteMode: "bracketed-each" as const,
      submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
        submitted.push(text);
        return { type: "accepted" as const };
      },
    };
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("s-beach", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "pane.send_text" && pasteErrorToThrow !== null) throw pasteErrorToThrow;
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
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
      expect(pastes[0]!.params?.expected_pid).toBe(100);
      expect(String(pastes[1]!.params?.text)).toMatch(/\.gif$/);
      expect(pastes[1]!.params?.expected_pid).toBe(100);
      expect(submitted).toEqual(["Explain this bug"]);

      // 1. Explicit pre-write capability-unsupported BackendError (`hc_unsupported` / `unknown_method`)
      // proves zero bytes were written and safely falls back to `[Attached image: ...]` text mode.
      for (const [idx, code] of (["hc_unsupported", "unknown_method"] as const).entries()) {
        session.state.tracker.observeNativeTurnEnd("completed");
        session.state.pending = null;
        submitted.length = 0;
        pasteErrorToThrow = new BackendError(code, `backend does not support framed paste (${code})`);

        await session.prompt({
          clientMessageId: `c-fallback-${idx}`,
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "text", text: `Fallback text ${code}` },
            ],
          },
        });
        expect(submitted).toHaveLength(1);
        expect(submitted[0]).toMatch(new RegExp(`^\\[Attached image: .*\\.png\\]\\nFallback text ${code}$`));
      }

      // 2. Plain Error, timeout, disconnect, and mid-write abort on first paste MUST NOT fall back:
      // report `delivery_uncertain` and invoke `submitPrompt` zero times (auto mode).
      const uncertainErrors: Array<{ label: string; error: unknown }> = [
        { label: "plain-error", error: new Error("bracketed paste unsupported") },
        { label: "timeout", error: new BackendError("hc_timeout", "herdr-core framed input timed out") },
        { label: "disconnect", error: new BackendError("hc_closed", "herdr-core socket closed before framed input completed") },
        { label: "unavailable", error: new BackendError("hc_unavailable", "herdr-core socket error") },
        { label: "aborted-mid-write", error: new BackendError("aborted", "request aborted mid-paste") },
      ];
      for (const { label, error } of uncertainErrors) {
        session.state.tracker.observeNativeTurnEnd("completed");
        session.state.pending = null;
        submitted.length = 0;
        events.length = 0;
        pasteErrorToThrow = error;

        await session.prompt({
          clientMessageId: `c-auto-uncertain-${label}`,
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "text", text: `Do not resend ${label}` },
            ],
          },
        });
        expect(submitted).toEqual([]);
        expect(
          events.some((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain"),
        ).toBe(true);

        // Idle settle window confirms turn fails with `delivery_uncertain`.
        await session.live.reconcile();
        vi.setSystemTime(Date.now() + 20_000);
        await session.live.reconcile();
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.turn",
            state: "failed",
            error: expect.objectContaining({ code: "delivery_uncertain" }),
          }),
        );
      }
    } finally {
      session.close();
      vi.useRealTimers();
    }
  });

  describe("image paths with spaces (#603)", () => {
    /** Deliver one text and two images saved under `dirName`, and return what was pasted and what the adapter was told. */
    async function deliverFrom(dirName: string, source: HarnessAdapter) {
      const stateDir = path.join(await makeTempDir("paseo-img-spaces-"), dirName);
      process.env.XDG_STATE_HOME = stateDir;
      const pasted: string[] = [];
      let ctx: PromptDeliveryContext | undefined;
      const base = makeFakeAdapter(new FakeTranscript());
      const adapter = {
        ...base,
        imagePasteMode: source.imagePasteMode,
        pastedImageText: source.pastedImageText,
        submitPrompt: async (_target: unknown, _text: string, deliveryCtx: PromptDeliveryContext) => {
          ctx = deliveryCtx;
          return { type: "accepted" as const };
        },
      };
      const agent = fakeAgent();
      const session = new MuxHarnessSession("s-spaces", bindingOf(agent, adapter), {
        adapter,
        imagePasteSettleMs: 0,
        listAgents: async () => [agent],
        request: mockBackendRequest(async (method, params) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id,
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
            };
          }
          if (method === "pane.send_text") pasted.push(String(params?.text));
          return { type: "ok" };
        }),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: () => {},
      });
      try {
        await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
        const image = { type: "image" as const, data: TINY_PNG_B64, mimeType: "image/png" };
        await session.prompt({
          clientMessageId: "c1",
          delivery: "auto",
          input: { type: "message", content: [image, image, { type: "text", text: "hello" }] },
        });
      } finally {
        session.close();
      }
      const saved = [...(ctx?.expectedAttachmentPaths ?? [])];
      expect(saved).toHaveLength(2);
      for (const file of saved) expect((await fs.stat(file)).isFile()).toBe(true);
      expect(saved.every((file) => file.startsWith(`${stateDir}/`))).toBe(true);
      return { pasted, saved };
    }

    it("pastes them quoted for Codex, one paste per image, and still expects the raw paths", async () => {
      const spaced = await deliverFrom("my state", codexAdapter);
      expect(spaced.pasted).toEqual(spaced.saved.map((file) => `'${file}'`));

      const plain = await deliverFrom("o'brien$(x)", codexAdapter);
      expect(plain.pasted).toEqual(plain.saved);
    });

    it("leaves them as they are for Claude Code and Antigravity", async () => {
      for (const adapter of [claudeAdapter, agyAdapter]) {
        const { pasted, saved } = await deliverFrom("my state", adapter);
        expect(pasted, adapter.id).toEqual(saved);
      }
    });

    it("quotes any path with a space as exactly one shell word, and leaves other paths alone", () => {
      const awkward = [
        "/a b/c.png",
        "/two  spaces/c.png",
        "/it's here/c.png",
        "/a 'b' c'/c.png",
        "/a' '; id #/c.png",
        '/say "hi"/c.png',
        "/back\\slash \\/c.png",
        "/$HOME `id` $(id)/c.png",
        "/x (1) & | > * ? ! #y/c.png",
        "/héllo 图片/c.png",
      ];
      for (const file of awkward) {
        const word = execFileSync("/bin/sh", ["-c", `for w in ${codexPastedImageText(file)}; do printf '%s\\n' "$w"; done`]);
        expect(word.toString("utf8"), file).toBe(`${file}\n`);
      }
      for (const file of ["/a/b.png", "/it's/b.png", "/a\\b/c.png", "/$HOME/(x)/图片.png"]) {
        expect(codexPastedImageText(file)).toBe(file);
      }
    });

    it("withholds Enter when Codex leaves the quoted path as text or other text precedes the chip", () => {
      const file = "/tmp/my state/a.png";
      const verify = (composer: string) =>
        verifyPastedInput("codex", `› ${composer}\n\n  ? for shortcuts   90% context left`, "hello", {
          allowLeadingAttachments: true,
          expectedAttachmentPaths: [file],
        });
      expect(verify("[Image #1] hello")).toEqual({ ok: true });
      for (const composer of [
        `${codexPastedImageText(file)}hello`,
        `${file}hello`,
        "old draft [Image #1] hello",
        "[Image #1] old draft hello",
        `'/tmp/my state/other.png' hello`,
      ]) {
        expect(verify(composer), composer).toEqual({ ok: false, reason: "mismatch" });
      }
    });
  });

  it("refuses first-image definite pre-write errors (process_changed, copy-mode/password agent_not_ready, blocked) as not_written without fallback, and handles steer uncertain errors", async () => {
    const stateDir = await makeTempDir("paseo-first-prewrite-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
    const events: ProviderEvent[] = [];
    let pasteErrorToThrow: unknown = null;
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      supportsSteer: true,
      imagePasteMode: "bracketed-each" as const,
      submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
        submitted.push(text);
        return { type: "accepted" as const };
      },
    };
    const agent = fakeAgent();
    const binding = bindingOf(agent, adapter);
    const session = new MuxHarnessSession("s-first-prewrite", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "pane.send_text" && pasteErrorToThrow !== null) throw pasteErrorToThrow;
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (ev) => events.push(ev),
    });

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");

      // A. Auto mode: definite pre-write errors where fallback is meaningless -> `not_written`, zero `submitPrompt`.
      const preWriteNoFallback: Array<[string, string]> = [
        ["process_changed", "The foreground process in the terminal changed"],
        ["agent_not_ready", "tmux pane tmux:%1 is in copy-mode; input was not sent"],
        ["agent_not_ready", "Rex pane rex:b1 is waiting for password input; input was not sent"],
        ["agent_blocked", "agent hc:t1 is blocked and requires interactive input"],
        ["pane_not_found", "tmux pane not found: tmux:%1"],
        ["invalid_params", "Invalid expected_pid: 0"],
      ];
      for (const [idx, [code, msg]] of preWriteNoFallback.entries()) {
        events.length = 0;
        submitted.length = 0;
        pasteErrorToThrow = new BackendError(code, msg);

        await session.prompt({
          clientMessageId: `auto-prewrite-${idx}`,
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "text", text: "no fallback" },
            ],
          },
        });
        expect(submitted).toEqual([]);
        expect(events).toContainEqual({
          type: "session.prompt_result",
          sessionId: "s-first-prewrite",
          clientMessageId: `auto-prewrite-${idx}`,
          result: { type: "failed", error: { message: msg, code: "not_written" } },
        });
      }

      // B. Steer mode: start an active turn, then verify definite pre-write -> `not_written`
      // and uncertain errors (plain Error, timeout, disconnect, mid-write abort) -> `delivery_uncertain`,
      // all with zero `submitPrompt` calls.
      pasteErrorToThrow = null;
      await session.prompt({
        clientMessageId: "steer-base",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "work" }] },
      });
      agent.agent_status = "working";
      transcript.append({ id: "u-base", kind: "user", text: "work" });
      await session.live.reconcile();

      const steerPreWrite: ReadonlyArray<readonly [string, string]> = [
        ["process_changed", "The foreground process in the terminal changed"],
        ["agent_not_ready", "tmux pane tmux:%1 is in copy-mode; input was not sent"],
      ];
      for (const [idx, [code, msg]] of steerPreWrite.entries()) {
        events.length = 0;
        submitted.length = 0;
        pasteErrorToThrow = new BackendError(code, msg);

        await session.prompt({
          clientMessageId: `steer-prewrite-${idx}`,
          delivery: "steer",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "text", text: "steer no fallback" },
            ],
          },
        });
        expect(submitted).toEqual([]);
        expect(events).toContainEqual({
          type: "session.prompt_result",
          sessionId: "s-first-prewrite",
          clientMessageId: `steer-prewrite-${idx}`,
          result: { type: "failed", error: { message: msg, code: "not_written" } },
        });
      }

      for (const [idx, err] of [
        new Error("socket dropped"),
        new BackendError("hc_timeout", "timed out"),
        new BackendError("hc_closed", "socket closed"),
        new BackendError("aborted", "aborted mid-write"),
      ].entries()) {
        events.length = 0;
        submitted.length = 0;
        pasteErrorToThrow = err;

        await session.prompt({
          clientMessageId: `steer-uncertain-${idx}`,
          delivery: "steer",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "text", text: "steer uncertain" },
            ],
          },
        });
        expect(submitted).toEqual([]);
        expect(events).toContainEqual({
          type: "session.prompt_result",
          sessionId: "s-first-prewrite",
          clientMessageId: `steer-uncertain-${idx}`,
          result: {
            type: "failed",
            error: {
              message: expect.stringMatching(/Steer delivery could not be confirmed: Image paste could not be confirmed:/),
              code: "delivery_uncertain",
            },
          },
        });
      }
    } finally {
      session.close();
    }
  });

  it("after first image succeeds, agent replacement (process_changed) before second image writes nothing for the second image and never returns not_written", async () => {
    const stateDir = await makeTempDir("paseo-second-changed-");
    process.env.XDG_STATE_HOME = stateDir;

    for (const delivery of ["auto", "steer"] as const) {
      const transcript = new FakeTranscript();
      const submitted: string[] = [];
      const events: ProviderEvent[] = [];
      vi.useFakeTimers({ toFake: ["Date"] });
      const pasteCalls: Array<Record<string, unknown> | undefined> = [];
      const base = makeFakeAdapter(transcript);
      const adapter = {
        ...base,
        supportsSteer: true,
        imagePasteMode: "bracketed-each" as const,
        submitPrompt: async (_target: Parameters<typeof base.submitPrompt>[0], text: string) => {
          submitted.push(text);
          return { type: "accepted" as const };
        },
      };
      const agent = fakeAgent();
      const binding = bindingOf(agent, adapter);
      const session = new MuxHarnessSession(`s-second-${delivery}`, binding, {
        adapter,
        imagePasteSettleMs: 0,
        listAgents: async () => [agent],
        request: mockBackendRequest(async (method, params) => {
          if (method === "pane.process_info") {
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: agent.pane_id,
                foreground_process_group_id: 100,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: 100, name: "fake" }],
              },
            };
          }
          if (method === "pane.send_text") {
            pasteCalls.push(params);
            if (pasteCalls.length === 2) {
              throw new BackendError("process_changed", "The foreground process in the terminal changed");
            }
            return { type: "ok" };
          }
          return { type: "ok" };
        }),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (ev) => events.push(ev),
      });

      const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
      try {
        await session.open(cfg, "replay");
        if (delivery === "steer") {
          await session.prompt({
            clientMessageId: "base-turn",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "working" }] },
          });
          agent.agent_status = "working";
          transcript.append({ id: "u-base", kind: "user", text: "working" });
          await session.live.reconcile();
          submitted.length = 0;
          events.length = 0;
        }

        await session.prompt({
          clientMessageId: `partial-changed-${delivery}`,
          delivery,
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              { type: "image", data: TINY_PNG_B64, mimeType: "image/gif" },
              { type: "text", text: "two images" },
            ],
          },
        });

        expect(pasteCalls).toHaveLength(2);
        expect(pasteCalls[0]?.expected_pid).toBe(100);
        expect(pasteCalls[1]?.expected_pid).toBe(100);
        expect(submitted).toEqual([]);

        if (delivery === "steer") {
          const res = events.find(
            (e) => e.type === "session.prompt_result" && e.clientMessageId === `partial-changed-${delivery}`,
          );
          expect(res).toEqual({
            type: "session.prompt_result",
            sessionId: `s-second-${delivery}`,
            clientMessageId: `partial-changed-${delivery}`,
            result: {
              type: "failed",
              error: {
                message: expect.stringMatching(/partially failed after 1 attachment/i),
                code: "delivery_uncertain",
              },
            },
          });
        } else {
          expect(
            events.some((e) => e.type === "session.notice" && e.notice.id === "prompt-uncertain"),
          ).toBe(true);
          expect(
            events.some(
              (e) =>
                e.type === "session.prompt_result" &&
                e.result.type === "failed" &&
                e.result.error.code === "not_written",
            ),
          ).toBe(false);
          await session.live.reconcile();
          vi.setSystemTime(Date.now() + 20_000);
          await session.live.reconcile();
          expect(events).toContainEqual(
            expect.objectContaining({
              type: "session.turn",
              state: "failed",
              error: expect.objectContaining({ code: "delivery_uncertain" }),
            }),
          );
        }
      } finally {
        session.close();
        vi.useRealTimers();
      }
    }
  });

  it("never falls back to submitPrompt when session.signal aborts during or before image paste", async () => {
    const stateDir = await makeTempDir("paseo-abort-paste-");
    process.env.XDG_STATE_HOME = stateDir;

    const transcript = new FakeTranscript();
    const submitted: string[] = [];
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
    const binding = bindingOf(agent, adapter);
    let sessionRef: MuxHarnessSession | null = null;
    const session = new MuxHarnessSession("s-abort-paste", binding, {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "pane.send_text") {
          // Simulate session closing while first paste is in flight, even if the backend returns hc_unsupported.
          sessionRef?.close();
          throw new BackendError("hc_unsupported", "framed mode unsupported");
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: () => {},
    });
    sessionRef = session;

    const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
    try {
      await session.open(cfg, "replay");
      await session.prompt({
        clientMessageId: "c-abort-during-paste",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "text", text: "should not fall back after close" },
          ],
        },
      });
      expect(submitted).toEqual([]);
    } finally {
      session.close();
    }
  });

  it("re-checks occupant and blocked status before pure-image Enter and refuses Enter when agent becomes blocked, busy, or replaced", async () => {
    const stateDir = await makeTempDir("paseo-recheck-");
    process.env.XDG_STATE_HOME = stateDir;

    // Helper to run one pure-image prompt where `onPaste` mutates agent/process state after paste and before Enter.
    async function runPureImageScenario(opts: {
      onPaste: (ctx: {
        setAgent: (patch: Partial<AgentInfo>) => void;
        setProc: (patch: { pid: number; name: string }) => void;
        throwOnNextProcessInfo: () => void;
      }) => void;
      detectTerminalPanelMarker?: (screen: string) => boolean;
      panelNeedsStyledRead?: (screen: string) => boolean;
    }) {
      const transcript = new FakeTranscript();
      const base = makeFakeAdapter(transcript);
      const adapter = {
        ...base,
        imagePasteMode: "bracketed-line" as const,
        submitPrompt: vi.fn(async () => ({ type: "accepted" as const })),
        ...(opts.detectTerminalPanelMarker ? { detectTerminalPanelMarker: opts.detectTerminalPanelMarker } : {}),
        ...(opts.panelNeedsStyledRead ? { panelNeedsStyledRead: opts.panelNeedsStyledRead } : {}),
      };
      let currentAgent = fakeAgent();
      let currentProc = { pid: 100, name: "fake" };
      let failProcessInfo = false;
      const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const events: ProviderEvent[] = [];
      const binding = bindingOf(currentAgent, adapter);
      const session = new MuxHarnessSession("s-recheck", binding, {
        adapter,
        imagePasteSettleMs: 0,
        listAgents: async () => [currentAgent],
        request: mockBackendRequest(async (method, params) => {
          reqs.push({ method, params });
          if (method === "pane.process_info") {
            if (failProcessInfo) throw new Error("backend unreachable");
            return {
              type: "pane_process_info",
              process_info: {
                pane_id: currentAgent.pane_id,
                foreground_process_group_id: currentProc.pid,
                tty: "/dev/pts/1",
                foreground_processes: [{ pid: currentProc.pid, name: currentProc.name }],
              },
            };
          }
          if (method === "pane.send_text") {
            opts.onPaste({
              setAgent: (patch) => { currentAgent = { ...currentAgent, ...patch }; },
              setProc: (patch) => { currentProc = patch; },
              throwOnNextProcessInfo: () => { failProcessInfo = true; },
            });
          }
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: currentAgent.pane_id, text: "> [Image]" } };
          return { type: "ok" };
        }),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (event) => events.push(event),
      });
      const cfg: ProviderSessionConfig = { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true };
      try {
        await session.open(cfg, "replay");
        reqs.length = 0;
        events.length = 0;
        await session.prompt({
          clientMessageId: "img-guard",
          delivery: "auto",
          input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
        });
        return { reqs, events, outcome: session.state.outcome, pending: session.state.pending };
      } finally {
        session.close();
      }
    }

    // 1. Agent becomes blocked on an approval prompt after paste -> Enter MUST NOT be sent.
    const blocked = await runPureImageScenario({
      onPaste: ({ setAgent }) => setAgent({ agent_status: "blocked" }),
    });
    expect(blocked.reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(blocked.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
    expect(blocked.pending).toBeNull();
    expect(blocked.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "img-guard",
        result: { type: "failed", error: { message: expect.stringMatching(/approval.*Enter was not sent/i), code: "written_not_submitted" } },
      }),
    );

    // A panel opens over the input box after paste -> Enter MUST NOT be sent.
    let panelOpen = false;
    const panel = await runPureImageScenario({
      onPaste: () => { panelOpen = true; },
      detectTerminalPanelMarker: () => panelOpen,
    });
    expect(panel.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
    expect(panel.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        result: { type: "failed", error: { message: expect.stringMatching(/panel is open.*Enter was not sent/i), code: "written_not_submitted" } },
      }),
    );

    // What may be a dialog, on a screen no styled look can settle, stops Enter as well.
    let unsettled = false;
    const unknown = await runPureImageScenario({
      onPaste: () => { unsettled = true; },
      detectTerminalPanelMarker: () => false,
      panelNeedsStyledRead: () => unsettled,
    });
    expect(unknown.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);

    // 2. Occupant exits to shell after paste -> Enter MUST NOT be sent and session freezes.
    const exited = await runPureImageScenario({
      onPaste: ({ setProc }) => setProc({ pid: 200, name: "zsh" }),
    });
    expect(exited.reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(exited.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
    expect(exited.outcome).toBe("readonly");
    expect(exited.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "img-guard",
        result: { type: "failed", error: { message: expect.any(String), code: "written_not_submitted" } },
      }),
    );

    // 3. Agent becomes busy (working) after paste -> Enter MUST NOT be sent.
    const busy = await runPureImageScenario({
      onPaste: ({ setAgent }) => setAgent({ agent_status: "working" }),
    });
    expect(busy.reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(busy.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
    expect(busy.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "img-guard",
        result: { type: "failed", error: { message: expect.stringMatching(/busy.*Enter was not sent/i), code: "written_not_submitted" } },
      }),
    );

    // 4. Re-verification fails with transport error -> Enter MUST NOT be sent.
    const err = await runPureImageScenario({
      onPaste: ({ throwOnNextProcessInfo }) => throwOnNextProcessInfo(),
    });
    expect(err.reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
    expect(err.reqs.filter((r) => r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
    expect(err.events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "img-guard",
        result: { type: "failed", error: { message: expect.stringMatching(/re-verify.*Enter was not sent/i), code: "written_not_submitted" } },
      }),
    );

    // 5. Agent becomes blocked while saving images to disk (before paste) -> neither paste nor Enter is sent.
    const transcript = new FakeTranscript();
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      imagePasteMode: "bracketed-line" as const,
      submitPrompt: vi.fn(async () => ({ type: "accepted" as const })),
    };
    let agent = fakeAgent();
    let listCalls = 0;
    const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-post-save-blocked", bindingOf(agent, adapter), {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => {
        listCalls++;
        // Call 1: open(), Call 2: initial admit() validateAgent(), Call 3: post-save validateAgent() -> now blocked!
        if (listCalls >= 3) agent = { ...agent, agent_status: "blocked" };
        return [agent];
      },
      request: mockBackendRequest(async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
      reqs.length = 0;
      events.length = 0;
      await session.prompt({
        clientMessageId: "post-save-blocked",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });
      expect(reqs.filter((r) => r.method === "pane.send_text" || r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "post-save-blocked",
          result: { type: "failed", error: { message: expect.stringMatching(/Waiting for approval/i), code: "not_written" } },
        }),
      );
    } finally {
      session.close();
    }
  });

  it("pure-image Enter is guarded against the screen captured before re-verification, so a change while the checks run blocks Enter", async () => {
    const stateDir = await makeTempDir("paseo-img-toctou-");
    process.env.XDG_STATE_HOME = stateDir;
    const transcript = new FakeTranscript();
    const base = makeFakeAdapter(transcript);
    const adapter = {
      ...base,
      imagePasteMode: "bracketed-line" as const,
      submitPrompt: vi.fn(async () => ({ type: "accepted" as const })),
    };
    const agent = fakeAgent();
    let screen = "ready > /tmp/pasted.png";
    let pasted = false;
    const sentKeys: string[][] = [];
    const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession("s-img-toctou", bindingOf(agent, adapter), {
      adapter,
      imagePasteSettleMs: 0,
      listAgents: async () => [agent],
      request: mockBackendRequest(async (method, params) => {
        reqs.push({ method, params });
        if (method === "pane.process_info") {
          // The pre-Enter re-verification runs after the paste: the screen changes while it runs, but the
          // reported status stays idle, so only the screen guard can catch it.
          if (pasted) screen = "Allow this command?\n> 1. Yes\n  2. No";
          return {
            type: "pane_process_info",
            process_info: { pane_id: agent.pane_id, foreground_process_group_id: 100, tty: "/dev/pts/1", foreground_processes: [{ pid: 100, name: "fake" }] },
          };
        }
        if (method === "pane.send_text") pasted = true;
        if (method === "pane.read") return { type: "pane_read", read: { pane_id: agent.pane_id, text: screen } };
        if (method === "pane.guarded_send_keys") {
          const guarded = (params ?? {}) as Record<string, unknown>;
          if (guarded.expected_screen_hash !== hashGuardedScreen(screen)) {
            return { type: "rejected", mode: "best-effort", code: "screen_changed", message: "The terminal screen changed before keys were sent." };
          }
          sentKeys.push([...((guarded.keys as string[]) ?? [])]);
          return { type: "ok", mode: "best-effort" };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    try {
      await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
      await session.prompt({
        clientMessageId: "img-toctou",
        delivery: "auto",
        input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
      });
      expect(reqs.filter((r) => r.method === "pane.send_text")).toHaveLength(1);
      expect(reqs.filter((r) => r.method === "pane.send_keys")).toEqual([]);
      expect(reqs.filter((r) => r.method === "pane.guarded_send_keys")).toHaveLength(1);
      expect(sentKeys).toEqual([]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "img-toctou",
          result: { type: "failed", error: { message: expect.stringMatching(/screen changed.*Enter was not sent/i), code: "written_not_submitted" } },
        }),
      );
    } finally {
      session.close();
    }
  });

  it("rejects local image and uploaded file attachments on remote panes without writing to disk or pasting paths", async () => {
    const stateDir = await makeTempDir("paseo-remote-att-");
    process.env.XDG_STATE_HOME = stateDir;

    for (const remoteId of ["hc:prod-box/t9", "rex:yue@100.112.26.64/block:b-1"]) {
      const transcript = new FakeTranscript();
      const base = makeFakeAdapter(transcript);
      const submitPrompt = vi.fn(async () => ({ type: "accepted" as const }));
      const adapter = { ...base, imagePasteMode: "bracketed-line" as const, submitPrompt };
      const remoteAgent = fakeAgent({ terminal_id: remoteId, pane_id: remoteId });
      const binding = bindingOf(remoteAgent, adapter);
      const reqs: Array<{ method: string; params?: Record<string, unknown> }> = [];
      const events: ProviderEvent[] = [];
      const session = new MuxHarnessSession(`s-remote-${remoteId}`, binding, {
        adapter,
        listAgents: async () => [remoteAgent],
        request: mockBackendRequest(async (method, params) => {
          reqs.push({ method, params });
          return { type: "ok" };
        }),
        subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
        emit: (event) => events.push(event),
      });
      // Force active + connected to verify PromptController's own remote-pane guard directly (defense in depth).
      session.state.outcome = "active";
      session.state.connected = true;
      session.state.paneId = remoteId;
      try {
        await session.prompt({
          clientMessageId: "remote-img",
          delivery: "auto",
          input: { type: "message", content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }] },
        });
        await session.prompt({
          clientMessageId: "remote-file",
          delivery: "auto",
          input: {
            type: "message",
            content: [
              {
                type: "uploaded_file",
                id: "up-1",
                fileName: "local-upload.txt",
                mimeType: "text/plain",
                size: 12,
                path: "/tmp/local-upload.txt",
              },
            ],
          },
        });
        expect(reqs.filter((r) => r.method === "pane.send_text" || r.method === "pane.send_keys" || r.method === "pane.guarded_send_keys")).toEqual([]);
        expect(submitPrompt).not.toHaveBeenCalled();
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.prompt_result",
            clientMessageId: "remote-img",
            result: { type: "failed", error: { message: expect.stringMatching(/remote terminal pane/i), code: "not_written" } },
          }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.prompt_result",
            clientMessageId: "remote-file",
            result: { type: "failed", error: { message: expect.stringMatching(/remote terminal pane/i), code: "not_written" } },
          }),
        );
        // No local attachment files were written to disk.
        await expect(fs.readdir(path.join(stateDir, "paseo-mux", "attachments"))).rejects.toThrow();
      } finally {
        session.close();
      }
    }
  });
});

describe("structured ProviderContent attachments in prompts", () => {
  async function makeActiveSession(agentOverrides: Partial<AgentInfo> = {}) {
    const transcript = new FakeTranscript();
    const base = makeFakeAdapter(transcript);
    const submitted: string[] = [];
    const submitPrompt = vi.fn(async (_target: unknown, text: string) => {
      submitted.push(text);
      return { type: "accepted" as const };
    });
    const adapter = { ...base, submitPrompt };
    const agent = fakeAgent(agentOverrides);
    const binding = bindingOf(agent, adapter);
    const events: ProviderEvent[] = [];
    const session = new MuxHarnessSession(`s-struct-${agent.terminal_id}`, binding, {
      adapter,
      listAgents: async () => [agent],
      capabilities: () => ({
        closePane: false,
        processIdentity: { local: true, remote: true },
        guardedWrite: "best-effort" as const,
        terminalAttach: false,
        ansiScreenRead: false,
      }),
      request: mockBackendRequest(async (method) => {
        if (method === "pane.process_info") {
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: agent.pane_id,
              foreground_process_group_id: 100,
              tty: "/dev/pts/1",
              foreground_processes: [{ pid: 100, name: "fake" }],
            },
          };
        }
        if (method === "pane.process_identity") {
          return {
            type: "pane_process_identity",
            supported: true,
            remote: agent.terminal_id.includes("/"),
            host: agent.terminal_id.includes("/") ? "prod-box" : null,
            pid: 100,
            instanceId: "inst-1",
            tty: "/dev/pts/1",
          };
        }
        return { type: "ok" };
      }),
      subscribe: async () => ({ [Symbol.asyncIterator]: async function* () {}, close() {} }),
      emit: (event) => events.push(event),
    });
    await session.open({ cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true }, "replay");
    events.length = 0;
    return { session, events, submitted, submitPrompt };
  }

  it("delivers text + github_pr in arrival order", async () => {
    const { session, events, submitted } = await makeActiveSession();
    try {
      await session.prompt({
        clientMessageId: "order-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Please review this PR:" },
            {
              type: "github_pr",
              mimeType: "application/github-pr",
              number: 42,
              title: "Add attachment support",
              url: "https://github.com/evilgaoshu/paseo-mux/pull/42",
              baseRefName: "main",
              headRefName: "feat/att",
              body: "Summary of changes",
            },
          ],
        },
      });
      expect(submitted).toEqual([
        [
          "Please review this PR:",
          "GitHub PR #42: Add attachment support",
          "https://github.com/evilgaoshu/paseo-mux/pull/42",
          "Base: main",
          "Head: feat/att",
          "",
          "Summary of changes",
        ].join("\n"),
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "order-1",
          result: expect.objectContaining({ type: "turn" }),
        }),
      );
    } finally {
      session.close();
    }

    const second = await makeActiveSession();
    try {
      await second.session.prompt({
        clientMessageId: "order-2",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            {
              type: "github_pr",
              mimeType: "application/github-pr",
              number: 42,
              title: "Add attachment support",
              url: "https://github.com/evilgaoshu/paseo-mux/pull/42",
            },
            { type: "text", text: "Focus on error handling." },
          ],
        },
      });
      expect(second.submitted).toEqual([
        [
          "GitHub PR #42: Add attachment support",
          "https://github.com/evilgaoshu/paseo-mux/pull/42",
          "Focus on error handling.",
        ].join("\n"),
      ]);
    } finally {
      second.session.close();
    }
  });

  it("delivers review, forge_change_request, forge_issue, github_issue, and text attachments", async () => {
    const reviewCase = await makeActiveSession();
    try {
      await reviewCase.session.prompt({
        clientMessageId: "review-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            {
              type: "review",
              mimeType: "application/paseo-review",
              cwd: "/work",
              mode: "uncommitted",
              comments: [
                {
                  filePath: "src/app.ts",
                  side: "new",
                  lineNumber: 10,
                  body: "Handle null case",
                  context: {
                    hunkHeader: "@@ -9,2 +9,3 @@",
                    targetLine: { oldLineNumber: null, newLineNumber: 10, type: "add", content: "return x.id;" },
                    lines: [
                      { oldLineNumber: 9, newLineNumber: 9, type: "context", content: "function getId(x) {" },
                      { oldLineNumber: null, newLineNumber: 10, type: "add", content: "return x.id;" },
                    ],
                  },
                },
              ],
            },
          ],
        },
      });
      expect(reviewCase.submitted).toEqual([
        [
          "Paseo review attachment (uncommitted)",
          "CWD: /work",
          "",
          "Comment 1: src/app.ts:new:10",
          "Handle null case",
          "@@ -9,2 +9,3 @@",
          "   9  9  function getId(x) {",
          ">  - 10 +return x.id;",
        ].join("\n"),
      ]);
    } finally {
      reviewCase.session.close();
    }

    const multiCase = await makeActiveSession();
    try {
      await multiCase.session.prompt({
        clientMessageId: "multi-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            {
              type: "text",
              mimeType: "text/plain",
              contextKind: "chat_history",
              title: "Previous session",
              text: "Earlier context",
            },
            {
              type: "forge_change_request",
              mimeType: "application/paseo-forge-change-request",
              forge: "gitlab",
              number: 9,
              title: "Fix pipeline",
              url: "https://gitlab.example/g/p/-/merge_requests/9",
              projectPath: "g/p",
            },
            {
              type: "forge_issue",
              mimeType: "application/paseo-forge-issue",
              forge: "codeberg",
              number: 12,
              title: "Dark theme bug",
              url: "https://codeberg.org/o/r/issues/12",
            },
            {
              type: "github_issue",
              mimeType: "application/github-issue",
              number: 194,
              title: "Attachment parity",
              url: "https://github.com/evilgaoshu/paseo-mux/issues/194",
            },
            {
              type: "text",
              mimeType: "text/plain",
              title: "Linear ticket",
              text: "LIN-42: tighten validation",
              externalResource: {
                provider: "linear",
                providerLabel: "Linear",
                resourceType: "issue",
                id: "lin-42",
                identifier: "LIN-42",
                title: "Tighten validation",
                url: "https://linear.app/acme/issue/LIN-42",
              },
            },
          ],
        },
      });
      expect(multiCase.submitted).toEqual([
        [
          "Earlier context",
          "GitLab MR !9: Fix pipeline",
          "https://gitlab.example/g/p/-/merge_requests/9",
          "Project: g/p",
          "Codeberg Issue #12: Dark theme bug",
          "https://codeberg.org/o/r/issues/12",
          "GitHub Issue #194: Attachment parity",
          "https://github.com/evilgaoshu/paseo-mux/issues/194",
          "LIN-42: tighten validation",
        ].join("\n"),
      ]);
    } finally {
      multiCase.session.close();
    }
  });

  it("sanitizes ESC and FF in attachment bodies without relaxing control-char rejection for plain user text", async () => {
    const cleanCase = await makeActiveSession();
    try {
      await cleanCase.session.prompt({
        clientMessageId: "ctrl-att",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Check this diff" },
            {
              type: "github_pr",
              mimeType: "application/github-pr",
              number: 7,
              title: "Logs with \x1b[31mANSI\x1b[0m",
              url: "https://github.com/org/repo/pull/7",
              body: "Before\x0cAfter\r\nBare esc:\x1bend",
            },
            {
              type: "text",
              mimeType: "text/plain",
              title: "Attached log",
              text: "Output \x1b[32mok\x1b[0m\x0cdone",
            },
          ],
        },
      });
      expect(cleanCase.submitted).toEqual([
        [
          "Check this diff",
          "GitHub PR #7: Logs with ANSI",
          "https://github.com/org/repo/pull/7",
          "",
          "Before\uFFFDAfter",
          "Bare esc:\uFFFDend",
          "Output ok\uFFFDdone",
        ].join("\n"),
      ]);
    } finally {
      cleanCase.session.close();
    }

    const userCtrlCase = await makeActiveSession();
    try {
      await userCtrlCase.session.prompt({
        clientMessageId: "ctrl-user",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "text", text: "user typed \x1b[31mred\x1b[0m" }],
        },
      });
      expect(userCtrlCase.submitPrompt).not.toHaveBeenCalled();
      expect(userCtrlCase.events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "ctrl-user",
          result: {
            type: "failed",
            error: { message: expect.stringMatching(/control character/i), code: "not_written" },
          },
        }),
      );
    } finally {
      userCtrlCase.session.close();
    }
  });

  it("allows forge and review attachments on remote panes since they render as plain text", async () => {
    const stateDir = await makeTempDir("paseo-remote-struct-");
    process.env.XDG_STATE_HOME = stateDir;

    for (const remoteId of ["hc:prod-box/t9", "rex:yue@100.112.26.64/block:b-1"]) {
      const { session, events, submitted } = await makeActiveSession({ terminal_id: remoteId, pane_id: remoteId });
      try {
        await session.prompt({
          clientMessageId: `remote-forge-${remoteId}`,
          delivery: "auto",
          input: {
            type: "message",
            content: [
              {
                type: "forge_change_request",
                mimeType: "application/paseo-forge-change-request",
                forge: "github",
                number: 101,
                title: "Remote PR",
                url: "https://github.com/org/repo/pull/101",
              },
              {
                type: "review",
                mimeType: "application/paseo-review",
                cwd: "/srv/app",
                mode: "all",
                comments: [],
              },
            ],
          },
        });
        expect(submitted).toEqual([
          [
            "GitHub PR #101: Remote PR",
            "https://github.com/org/repo/pull/101",
            "Paseo review attachment (all)",
            "CWD: /srv/app",
          ].join("\n"),
        ]);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.prompt_result",
            clientMessageId: `remote-forge-${remoteId}`,
            result: expect.objectContaining({ type: "turn" }),
          }),
        );
        await expect(fs.readdir(path.join(stateDir, "paseo-mux", "attachments"))).rejects.toThrow();
      } finally {
        session.close();
      }
    }
  });

  it("still rejects truly unknown content part types with not_written", async () => {
    const { session, events, submitPrompt } = await makeActiveSession();
    try {
      await session.prompt({
        clientMessageId: "unknown-part",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "audio", data: "AA==", mimeType: "audio/wav" } as unknown as { type: "text"; text: string }],
        },
      });
      expect(submitPrompt).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.prompt_result",
          clientMessageId: "unknown-part",
          result: {
            type: "failed",
            error: { message: expect.stringMatching(/unsupported.*audio/i), code: "not_written" },
          },
        }),
      );
    } finally {
      session.close();
    }
  });

  it("rejects uploaded_file paths containing CR or LF with a typed not_written error without writing anything (#154)", async () => {
    const stateDir = await makeTempDir("paseo-upload-crlf-");
    process.env.XDG_STATE_HOME = stateDir;

    for (const [id, badPath] of [
      ["lf-mid", "/tmp/report\nrm -rf /"],
      ["cr-mid", "/tmp/report\rsubmit"],
      ["lf-end", "/tmp/report.txt\n"],
      ["cr-only", "\r\n"],
    ] as const) {
      const { session, events, submitPrompt } = await makeActiveSession();
      try {
        await session.prompt({
          clientMessageId: id,
          delivery: "auto",
          input: {
            type: "message",
            content: [
              { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              {
                type: "uploaded_file",
                id: `up-${id}`,
                fileName: "report.txt",
                mimeType: "text/plain",
                size: 10,
                path: badPath,
              },
              { type: "text", text: "please inspect" },
            ],
          },
        });
        expect(submitPrompt).not.toHaveBeenCalled();
        expect(events).toContainEqual(
          expect.objectContaining({
            type: "session.prompt_result",
            clientMessageId: id,
            result: {
              type: "failed",
              error: {
                message: expect.stringMatching(/CR or LF/i),
                code: "not_written",
              },
            },
          }),
        );
        // No image files were persisted because validation rejected the prompt pre-write.
        await expect(fs.readdir(path.join(stateDir, "paseo-mux", "attachments"))).rejects.toThrow();
      } finally {
        session.close();
      }
    }
  });
});
