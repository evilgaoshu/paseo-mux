/**
 * The input box is read again before a pasted prompt is left unsent (#660). Screens here are written inline after the
 * layout quoted in the issue; they are not real captures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import { agyAdapter } from "../server/harness/agy/adapter.js";
import { mockBackendRequest } from "./fake-backend.js";
import { REAL_HERDR_CORE_CAPS } from "./support/backend-caps.js";

const PROMPT =
  "/goal /swarm Fetch http://<host>:<port>/<id>/paseo-mux-fix-pack.tar.gz to /tmp, read TASKS.md, fix T01-T10, run tests, open PRs (no merge).";
const RULE = "─".repeat(80);
const STATUS = `${" ".repeat(55)}auto · Gemini Neon · high`;
const box = (...rows: string[]): string => [RULE, ...rows, RULE, STATUS].join("\n");

const EMPTY = box(">");
const FULL = box(
  "> /goal /swarm Fetch",
  "  http://<host>:<port>/<id>/paseo-mux-fi",
  "  x-pack.tar.gz to /tmp, read TASKS.md, fix T01-T10, run tests, open PRs (no",
  "  merge).",
);
const PARTIAL = box("> /goal /swarm Fe");
const HALF_REDRAWN = [RULE, "> /goal", STATUS].join("\n");
const MENU_OPEN = [
  RULE,
  "> /go",
  RULE,
  "> /goal  Work toward a goal",
  "  ↑/↓ Navigate · enter Select · tab Complete",
  STATUS,
].join("\n");

const UNSENT = "Prompt text is sitting in the terminal input, unsent — ";

interface Occupant {
  readonly status?: "idle" | "blocked";
  readonly pid?: number;
}

/** `afterPaste` answers each read after the text was written; its last screen repeats. */
async function deliver(afterPaste: readonly string[], options: { occupant?: Occupant; abortAfterMs?: number } = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const controller = new AbortController();
  let reads = 0;
  let pasted = false;
  let submitted = false;
  const pending = agyAdapter.submitPrompt(
    { pid: 700, ref: null, instanceId: "700:start", paneId: "hc:t1", terminalId: "hc:t1" },
    PROMPT,
    {
      signal: controller.signal,
      capabilities: () => REAL_HERDR_CORE_CAPS,
      request: mockBackendRequest(async (method, params) => {
        calls.push({ method, params });
        const now: Occupant = pasted ? (options.occupant ?? {}) : {};
        if (method === "pane.read") {
          if (!pasted || submitted) return { type: "pane_read", read: { pane_id: "hc:t1", text: EMPTY } };
          const text = afterPaste[Math.min(reads++, afterPaste.length - 1)];
          return { type: "pane_read", read: { pane_id: "hc:t1", text } };
        }
        if (method === "agent.get") {
          return {
            type: "agent_info",
            agent: {
              terminal_id: "hc:t1",
              pane_id: "hc:t1",
              agent: "agy",
              agent_status: now.status ?? "idle",
              workspace_id: "hc:ws",
              tab_id: "hc:tab",
              focused: true,
              revision: 1,
            },
          };
        }
        if (method === "pane.process_info") {
          const pid = now.pid ?? 700;
          return {
            type: "pane_process_info",
            process_info: {
              pane_id: "hc:t1",
              foreground_process_group_id: pid,
              tty: "/dev/pts/7",
              foreground_processes: [{ pid, name: "agy" }],
            },
          };
        }
        if (method === "pane.send_text") {
          pasted = true;
          if (options.abortAfterMs !== undefined) setTimeout(() => controller.abort(), options.abortAfterMs);
          return { type: "ok" };
        }
        if (method === "pane.guarded_send_keys") {
          submitted = true;
          return { type: "ok", mode: "best-effort" };
        }
        throw new Error(`unexpected call: ${method}`);
      }),
    },
  );
  await vi.runAllTimersAsync();
  const result = await pending;
  const methods = calls.map((call) => call.method);
  return {
    result,
    methods,
    enters: calls.filter((call) => call.method === "pane.guarded_send_keys").map((call) => call.params),
    textWrites: methods.filter((method) => method === "pane.send_text").length,
    postPasteReads: reads,
  };
}

describe("post-paste re-read of the input box", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["the text is not drawn yet", EMPTY],
    ["the text is partly drawn", PARTIAL],
    ["the box is half redrawn", HALF_REDRAWN],
    ["a menu for the first characters is still open", MENU_OPEN],
  ])("presses Enter once a later read shows the whole text, when at first %s", async (_label, first) => {
    const run = await deliver([first, FULL]);

    expect(run.result).toEqual({ type: "accepted" });
    expect(run.textWrites).toBe(1);
    expect(run.enters).toEqual([
      expect.objectContaining({ keys: ["enter"], expected_screen_hash: hashGuardedScreen(FULL), expected_pid: 700 }),
    ]);
    const enterAt = run.methods.indexOf("pane.guarded_send_keys");
    expect(run.methods.slice(enterAt - 3, enterAt)).toEqual(["pane.read", "agent.get", "pane.process_info"]);
  });

  it("leaves the text unsent when the box never matches within the window", async () => {
    const run = await deliver([PARTIAL]);

    expect(run.result).toEqual({
      type: "written_not_submitted",
      message: `${UNSENT}the input box did not match the pasted text. Submit or clear it in the terminal.`,
    });
    expect(run.textWrites).toBe(1);
    expect(run.enters).toEqual([]);
    expect(run.postPasteReads).toBeGreaterThan(1);
    expect(run.postPasteReads).toBeLessThanOrEqual(21);
  });

  it("does not wait for a box in shell mode", async () => {
    const run = await deliver([box("! ls"), FULL]);

    expect(run.result).toMatchObject({ type: "written_not_submitted", message: expect.stringContaining("bash mode") });
    expect(run.postPasteReads).toBe(1);
    expect(run.enters).toEqual([]);
  });

  it("stops reading and sends no Enter when the delivery is aborted during the window", async () => {
    const run = await deliver([PARTIAL], { abortAfterMs: 500 });

    expect(run.result).toMatchObject({
      type: "written_not_submitted",
      message: expect.stringContaining("delivery aborted"),
    });
    expect(run.enters).toEqual([]);
    expect(run.postPasteReads).toBeLessThan(6);
  });

  it.each([
    ["is waiting for approval", { status: "blocked" as const }, "waiting for approval"],
    ["was replaced", { pid: 701 }, "foreground process changed"],
  ])("sends no Enter when the box matches late but the agent %s", async (_label, occupant, message) => {
    const run = await deliver([PARTIAL, FULL], { occupant });

    expect(run.result).toMatchObject({ type: "written_not_submitted", message: expect.stringContaining(message) });
    expect(run.textWrites).toBe(1);
    expect(run.enters).toEqual([]);
  });
});
