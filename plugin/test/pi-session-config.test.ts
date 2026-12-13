import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { supportedThinkingLevels } from "../harness-extension/pi.js";
import { isPiProcess, piAdapter } from "../server/harness/pi/adapter.js";
import { openPiTranscript } from "../server/harness/pi/transcript-reader.js";
import { configurePi, readPiConfig, submitPiInput } from "../server/harness/pi/input.js";
import type { PaneProcessInfo } from "../server/backend/protocol.js";
import { cleanupPi, MODELS, REF, startPi, waitFor } from "./pi-fake.js";

afterEach(cleanupPi);
const pid = process.pid;

async function connected() {
  const started = await startPi();
  const { instanceId } = await started.connect();
  return {
    ...started, instanceId,
    configure: (changes: { model?: string; thinkingLevel?: string }) => configurePi(pid, REF, instanceId, changes, undefined, started.deps),
  };
}

describe("Pi model and thinking configuration", () => {
  it("derives supported levels from Pi's model metadata", () => {
    expect(supportedThinkingLevels(MODELS[0])).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(supportedThinkingLevels(MODELS[1])).toEqual(["off"]);
    expect(supportedThinkingLevels(MODELS[2])).toEqual(["low", "medium", "high", "xhigh"]);
  });

  it("lists authenticated models, keeping embedded slashes", async () => {
    const started = await connected();
    started.pi.authed.delete("openai");
    await expect(readPiConfig(pid, REF, started.instanceId, undefined, started.deps)).resolves.toEqual({
      model: "anthropic/claude-x", thinkingLevel: "medium",
      models: [
        { id: "anthropic/claude-x", provider: "anthropic", label: "Claude X", thinkingLevels: ["minimal", "low", "medium", "high"], contextWindow: 200_000 },
        { id: "openrouter/meta-llama/llama-4", provider: "openrouter", label: "Llama 4", thinkingLevels: [], contextWindow: 128_000 },
      ],
    });
  });

  it("switches to an id containing slashes and reads it back", async () => {
    const started = await connected();
    await expect(started.configure({ model: "openrouter/meta-llama/llama-4" }))
      .resolves.toMatchObject({ type: "configured", config: { model: "openrouter/meta-llama/llama-4" } });
    expect(started.pi.found).toEqual([["openrouter", "meta-llama/llama-4"]]);
  });

  it("sets thinking, including off", async () => {
    const started = await connected();
    await expect(started.configure({ thinkingLevel: "high" })).resolves.toMatchObject({ type: "configured", config: { thinkingLevel: "high" } });
    await expect(started.configure({ thinkingLevel: "off" })).resolves.toMatchObject({ type: "configured", config: { thinkingLevel: null } });
    expect(started.pi.thinking).toBe("off");
  });

  it("applies nothing on refusal", async () => {
    const started = await connected();
    await expect(started.configure({ model: "nobody/none" })).resolves.toMatchObject({ type: "rejected", code: "unknown_model" });
    await expect(started.configure({ model: "openai/gpt-x", thinkingLevel: "off" })).resolves.toMatchObject({ type: "rejected", code: "invalid_thinking" });
    started.pi.idle = false;
    await expect(started.configure({ thinkingLevel: "low" })).resolves.toMatchObject({ type: "rejected", code: "not_idle" });
    expect(started.pi.setModelCalls).toBe(0);
    expect(started.pi.thinking).toBe("medium");
  });

  it("treats setModel returning false as missing auth", async () => {
    const started = await connected();
    started.pi.setModelImpl = async () => false;
    await expect(started.configure({ model: "openai/gpt-x", thinkingLevel: "high" })).resolves.toMatchObject({ type: "rejected", code: "model_unavailable" });
    expect(started.pi.thinking).toBe("medium");
  });

  it("reports partial and failed changes as uncertain", async () => {
    const started = await connected();
    started.pi.api.setThinkingLevel = () => {};
    await expect(started.configure({ model: "openai/gpt-x", thinkingLevel: "high" }))
      .resolves.toMatchObject({ type: "uncertain", message: expect.stringMatching(/model changed, but/) });
    started.pi.setModelImpl = async () => { throw new Error("auth refresh failed"); };
    await expect(started.configure({ model: "anthropic/claude-x" })).resolves.toMatchObject({ type: "uncertain" });
    started.pi.setModelImpl = async () => true;
    await expect(started.configure({ model: "openrouter/meta-llama/llama-4" }))
      .resolves.toMatchObject({ type: "uncertain", message: expect.stringMatching(/requested model/) });
  });

  it("blocks prompts while a change is applying", async () => {
    const started = await connected();
    let finish!: () => void;
    started.pi.setModelImpl = (model) => new Promise((resolve) => { finish = () => { started.pi.model = model; resolve(true); }; });
    const change = started.configure({ model: "openai/gpt-x" });
    await waitFor(() => started.pi.setModelCalls === 1);
    await expect(submitPiInput(pid, REF, started.instanceId, "hi", undefined, started.deps)).resolves.toMatchObject({ type: "rejected" });
    finish();
    await expect(change).resolves.toMatchObject({ type: "configured" });
    expect(started.pi.sent).toEqual([]);
  });
});

const info = (process: { name: string; argv0?: string; argv?: string[]; pid?: number }): PaneProcessInfo => ({
  pane_id: "p", foreground_process_group_id: 10, foreground_processes: [{ pid: 10, ...process }],
});

describe("Pi process identity", () => {
  it("accepts Pi's Node process shapes", () => {
    for (const shape of [
      { name: "node", argv0: "pi" },
      { name: "pi", argv0: "pi", argv: ["pi"] },
      { name: "pi" },
      { name: "node", argv0: "node", argv: ["node", "/opt/bin/pi", "--session", "/s.jsonl"] },
      { name: "node", argv0: "node", argv: ["node", "--enable-source-maps", "/x/@earendil-works/pi-coding-agent/dist/bundle/cli.js"] },
    ]) expect(isPiProcess(info(shape)), JSON.stringify(shape)).toBe(true);
  });

  it("refuses other processes, RPC mode and a non-leader", () => {
    for (const shape of [
      { name: "other-agent", argv0: "other-agent" },
      { name: "node", argv0: "node", argv: ["node", "/x/server.js", "/opt/bin/pi"] },
      { name: "node", argv0: "node", argv: ["node", "/opt/bin/pi", "--mode", "rpc"] },
      { name: "node", argv0: "pi-rpc" },
      { name: "zsh", argv0: "zsh", argv: ["zsh", "/opt/bin/pi"] },
      { name: "node", argv0: "node" },
      { name: "node", argv0: "pi", pid: 11 },
    ]) expect(isPiProcess(info(shape)), JSON.stringify(shape)).toBe(false);
    expect(isPiProcess({ pane_id: "p", foreground_process_group_id: null, foreground_processes: [] })).toBe(false);
  });
});

describe("Pi adapter wiring", () => {
  it("uses the codebase id convention and builds launch and resume commands", () => {
    expect(piAdapter.id).toBe("pi");
    expect(piAdapter.launch?.kind).toBe("pi");
    expect(piAdapter.launch?.args({ cwd: "/w", model: "openrouter/meta-llama/llama-4", thinkingOption: "off" } as never))
      .toEqual(["--model", "openrouter/meta-llama/llama-4", "--thinking", "off"]);
    expect(piAdapter.launch?.args({ cwd: "/w" } as never)).toEqual([]);
    expect(piAdapter.resumeArgs?.({ kind: "path", value: "/s/a b.jsonl" })).toEqual(["--session", "/s/a b.jsonl"]);
    expect(piAdapter.resumeArgs?.({ kind: "id", value: "0199abcd-1234" })).toEqual(["--session", "0199abcd-1234"]);
    for (const ref of [{ kind: "id" as const, value: "0199" }, { kind: "id" as const, value: "--mode" }, { kind: "path" as const, value: "relative.jsonl" }]) {
      expect(() => piAdapter.resumeArgs?.(ref)).toThrow(/safely/);
    }
    expect(piAdapter.interruptKeys).toEqual([]);
    expect(piAdapter.interrupt).toBeTypeOf("function");
    expect(piAdapter.snapshotApprovals).toBeUndefined();
    expect(piAdapter.resolveApproval).toBeUndefined();
    expect(piAdapter.discardRestoredPrompt).toBeUndefined();
  });

  it("follows a live leaf, including an empty branch, and ignores one not yet persisted", async () => {
    const path = fileURLToPath(new URL("./fixtures/pi/plain-chat.jsonl", import.meta.url));
    const ids = (await readFile(path, "utf8")).trim().split("\n").slice(1).map((line) => (JSON.parse(line) as { id: string }).id);
    let leaf: string | null | undefined;
    const reader = openPiTranscript({ path, nativeSessionKey: path }, { liveLeaf: async () => leaf });
    const full = await reader.snapshot();
    expect(full.chainIds.length).toBeGreaterThan(1);
    leaf = ids[0];
    expect((await reader.snapshot()).chainIds).toEqual([ids[0]]);
    leaf = null;
    expect((await reader.snapshot()).chainIds).toEqual([]);
    leaf = "not-written-yet";
    expect((await reader.snapshot()).chainIds).toEqual(full.chainIds);
    reader.close();
  });
});
