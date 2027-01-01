/**
 * `/compact` with the input companion: the companion would hand it to the model as words, so it is typed into Pi. While
 * Pi compacts, its extension API drops messages it has accepted, so those are typed too, and Pi queues them (#693).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { isPiCompactingScreen } from "../server/harness/pi/fallback-screen.js";
import { inspectPiInput, piInputReachable } from "../server/harness/pi/input.js";
import { submitPiPrompt } from "../server/harness/pi/input-routing.js";
import { mockBackendRequest } from "./fake-backend.js";
import { cleanupPi, REF, startPi, waitFor } from "./pi-fake.js";

const CAPS: BackendCapabilities = {
  closePane: true,
  processIdentity: { local: true, remote: false },
  guardedWrite: "best-effort",
  terminalAttach: true,
  ansiScreenRead: true,
  nativeInterrupt: false,
  liveSessionRef: false,
  requireRecognisedInputBox: false,
};

const RULE = "─".repeat(80);
const FOOTER = ["/tmp/w", "↑20 ↓10 0.0%/128k (auto)          fake-model"];
/** The editor as Pi 1.10.0 draws it, with `label` in its top border. */
const editor = (label: string | null, draft = "") => [
  label === null ? RULE : `── ⠙ ${label} ${"─".repeat(74 - label.length)}`, draft, RULE, ...FOOTER,
];
const COMPACTING = "Compacting context... (escape to cancel)";
const screen = (...lines: string[]) => [" two", " reply: two", "", ...lines].join("\n");

afterEach(cleanupPi);

async function chat(screenText: string, paneId = "tmux:%1") {
  const companion = await startPi();
  await waitFor(() => piInputReachable(process.pid, companion.deps));
  const { instanceId } = await inspectPiInput(process.pid, REF, undefined, companion.deps);
  const typed: unknown[] = [];
  const request = mockBackendRequest(async (method, params) => {
    if (method === "pane.read") return { type: "pane_read", read: { pane_id: paneId, text: screenText } };
    if (method !== "agent.prompt") throw new Error(`unexpected ${method}`);
    typed.push(params);
    return {
      type: "agent_prompted" as const,
      agent: {
        terminal_id: paneId, pane_id: paneId, workspace_id: "w", tab_id: "t", name: "pi", agent: "pi",
        agent_status: "working" as const, focused: true, interactive_ready: true, revision: 1,
        agent_session: { source: "tmux:pi", agent: "pi", kind: "path" as const, value: REF.value },
      },
    };
  });
  const send = (text: string, delivery: "auto" | "steer", instance = instanceId) =>
    submitPiPrompt(
      { pid: process.pid, instanceId: instance, paneId, terminalId: paneId, ref: REF }, text,
      { delivery, signal: new AbortController().signal, request, capabilities: () => CAPS, listedCommands: [] },
      { inputDeps: companion.deps, companionInstalled: async () => false },
    );
  return { send, typed, pi: companion.pi, sent: () => companion.pi.sent.map((item) => item.text) };
}

describe("Pi /compact with the input companion", () => {
  it("is typed into Pi, with or without instructions, never sent as a message", async () => {
    const c = await chat(screen(...editor(null)));
    for (const text of ["/compact", "/compact keep the plan"]) expect(await c.send(text, "auto"), text).toEqual({ type: "accepted" });
    expect(c.typed).toMatchObject([{ text: "/compact" }, { text: "/compact keep the plan" }]);
    expect(c.sent()).toEqual([]);
    for (const text of ["/compact keep C:\\", "/compact keep @notes.md"]) expect(await c.send(text, "auto"), text).toMatchObject({ type: "rejected" });
    expect(c.typed).toHaveLength(2);
  });

  it("types a message sent while Pi compacts, so Pi queues it", async () => {
    const c = await chat(screen(...editor(COMPACTING)));
    c.pi.idle = false;
    expect(await c.send("and then this", "steer")).toEqual({ type: "accepted" });
    expect(c.typed).toMatchObject([{ text: "and then this", allowWorking: true, expected_pid: process.pid }]);
    expect(c.sent()).toEqual([]);
  });

  it("types nothing while Pi compacts when the text would be joined to a draft or run something", async () => {
    const c = await chat(screen(...editor(COMPACTING)));
    c.pi.idle = false;
    for (const text of ["!ls", " !!ls", "/ne", "a path C:\\", "look at @notes.md"]) expect(await c.send(text, "steer"), text).toMatchObject({ type: "rejected" });
    c.pi.draft = "half a thought";
    expect(await c.send("and then this", "steer")).toMatchObject({ type: "rejected", message: expect.stringContaining("Pi has a terminal draft") });
    expect(c.typed).toEqual([]);
    expect(c.sent()).toEqual([]);
  });

  it("writes nothing, and says so, when Pi's editor cannot be checked or another companion answers", async () => {
    const c = await chat(screen(...editor(COMPACTING)));
    c.pi.idle = false;
    expect(await c.send("and then this", "steer", "1@other|companion")).toMatchObject({ type: "rejected", message: expect.stringContaining("was replaced") });
    Object.defineProperty(c.pi, "model", { get: () => { throw new Error("busy"); } });
    expect(await c.send("and then this", "steer")).toMatchObject({ type: "rejected", message: expect.stringContaining("nothing was sent") });
    expect(c.typed).toEqual([]);
    expect(c.sent()).toEqual([]);
  });

  it("still steers through the companion during a turn and an automatic compaction, which Pi queues itself", async () => {
    for (const label of ["Working", "Auto-compacting... (escape to cancel)"]) {
      const c = await chat(screen(...editor(label)));
      c.pi.idle = false;
      expect(await c.send("go on", "steer"), label).toEqual({ type: "accepted" });
      expect(c.typed).toEqual([]);
      expect(c.sent()).toEqual(["go on"]);
      await cleanupPi();
    }
  });
});

describe("Pi without the input companion", () => {
  it("does not type a message that starts with !, which Pi runs in a shell, or ends with \\ or @word, which Enter does not send", async () => {
    const c = await chat(screen(...editor(null)));
    for (const text of ["!rm x", "  !!ls"]) {
      expect(await c.send(text, "auto", "backend:1@1"), text).toMatchObject({ type: "rejected", message: expect.stringContaining('starts with "!"') });
    }
    expect(await c.send("a path C:\\", "auto", "backend:1@1")).toMatchObject({ type: "rejected", message: expect.stringContaining("new line") });
    expect(await c.send("look at @notes.md", "auto", "backend:1@1")).toMatchObject({ type: "rejected", message: expect.stringContaining("completion menu") });
    expect(c.typed).toEqual([]);
  });
});

describe("isPiCompactingScreen", () => {
  it("looks only at the border of the live editor", () => {
    expect(isPiCompactingScreen(screen(...editor(COMPACTING)))).toBe(true);
    expect(isPiCompactingScreen(screen(...editor(COMPACTING, "a draft")))).toBe(true);
    expect(isPiCompactingScreen(screen(...editor("Summarizing branch... (escape to cancel)")))).toBe(true);
    expect(isPiCompactingScreen(screen(...editor(null)))).toBe(false);
    expect(isPiCompactingScreen(screen("Compacting context... (escape to cancel)", ...editor(null)))).toBe(false);
    // A border quoted in the conversation, above the live editor.
    expect(isPiCompactingScreen(screen(editor(COMPACTING)[0]!, ...editor(null)))).toBe(false);
    expect(isPiCompactingScreen(screen(editor(COMPACTING)[0]!, ...editor("Working")))).toBe(false);
    expect(isPiCompactingScreen("")).toBe(false);
  });

  it("knows the borders Pi draws in a narrow pane, while it retries, and above a long draft", () => {
    const at = (width: number, top: string) => isPiCompactingScreen(screen(top, "", "─".repeat(width), ...FOOTER));
    expect(at(40, "── ⠋ Compacting context... (escape to ──")).toBe(true);
    expect(at(47, `── ⠋ ${COMPACTING} ─`)).toBe(true);
    expect(at(80, `── ⠋ Retrying (1/3) in 4s... (escape to cancel) ${"─".repeat(32)}`)).toBe(true);
    expect(at(80, `── ⠋ ${"─".repeat(30)} ↑ 3 more ${"─".repeat(35)}`)).toBe(true);
    expect(at(14, "── ⠋ Working ─")).toBe(false);
    expect(at(80, `${"─".repeat(35)} ↑ 3 more ${"─".repeat(35)}`)).toBe(false);
  });
});
