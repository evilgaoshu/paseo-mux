import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasCodexFloatingDialog, sightCodexDialog } from "../server/backend/codex-floating-dialog.js";
import { detectBlockedPromptBeforeEnter, detectScreenBlockedPrompt } from "../server/backend/screen-blocked.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { createRexClient } from "../server/rex/client.js";
import { reconcileTerminalOverlay } from "../server/slash-commands.js";
import { createTmuxClient, TMUX_FIELD_SEP } from "../server/tmux/client.js";
import { classifyTmuxScreenStatus } from "../server/tmux/detect.js";
import { mockBackendRequest } from "./fake-backend.js";

/** The captured screen with its styling. */
const screen = (scenario: string) => readFile(new URL(`./fixtures/tui/codex/${scenario}.screen.txt`, import.meta.url), "utf8");

const DIALOGS = [
  "dialog-goal-replace-120x40",
  "dialog-goal-replace-30x20",
  "dialog-goal-replace-120x10",
  "dialog-goal-resume-80x24",
  "dialog-archive-80x24",
  // Terminals that report their colours: no composer rules, a filled selection row instead of reverse video.
  "dialog-goal-replace-bg-80x24",
  "dialog-goal-replace-bg-120x40",
  "dialog-goal-replace-emoji-120x30",
  // No key hints at all.
  "dialog-misalignment-80x24",
];
/** A sent message, a draft, or an answer that quotes a dialog, or a diff whose bold `›` lies inside a line's fill. */
const QUOTED = [
  "dialog-quoted-80x24",
  "dialog-quoted-draft-60x24",
  "dialog-quoted-answer-60x30",
  "dialog-quoted-bg-80x24",
  "dialog-quoted-diff-bg-80x24",
];

const agent = {
  terminal_id: "t", agent: "codex", agent_status: "idle", workspace_id: "w", tab_id: "tab", pane_id: "p", focused: false, revision: 0,
};

/**
 * `ansi`: `pane.read` can keep the styling (tmux, Rex). `observed`: it cannot, and `pane.observe_styled` can
 * (herdr-core). `blind`: that look fails.
 */
type Reads = "ansi" | "observed" | "blind";

/** Submit `text` while the pane shows what `current()` returns, recording everything that writes to it. */
async function submit(text: string, current: (pasted: boolean) => string, reads: Reads, delivery: "auto" | "steer" = "auto") {
  const writes: string[] = [];
  let pasted = false;
  const result = await codexAdapter.submitPrompt!({ paneId: "p", terminalId: "t", instanceId: "1", ref: null, pid: 1 } as never, text, {
    request: mockBackendRequest(async (method, params) => {
      const styled = current(pasted);
      if (method === "pane.read") {
        const plain = reads !== "ansi" || (params as { strip_ansi?: boolean }).strip_ansi;
        return { type: "pane_read", read: { pane_id: "p", text: plain ? stripAnsi(styled) : styled } };
      }
      if (method === "pane.observe_styled") return { type: "pane_styled_screen", screen: reads === "blind" ? null : styled };
      if (method === "agent.get") return { type: "agent_info", agent };
      if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "p", foreground_process_group_id: 1 } };
      writes.push(method);
      if (method === "pane.send_text") pasted = true;
      if (method === "pane.guarded_send_keys") return { type: "ok", mode: "best-effort" };
      return method === "agent.prompt" ? { type: "agent_prompted", agent } : { type: "ok" };
    }),
    signal: new AbortController().signal,
    delivery,
    capabilities: () =>
      (reads === "ansi"
        ? { ansiScreenRead: true, guardedWrite: "best-effort" }
        : { ansiScreenRead: false, styledObservation: true, requireRecognisedInputBox: true, guardedWrite: "best-effort" }) as never,
    promptSettleMs: 0,
  });
  return { result, writes };
}

describe("Codex dialogs floating above the composer (real captures)", () => {
  it.each(DIALOGS)("writes nothing over %s, idle or mid-turn, however the screen is read", async (scenario) => {
    const dialog = await screen(scenario);
    for (const reads of ["ansi", "observed", "blind"] as const) {
      for (const delivery of ["auto", "steer"] as const) {
        const { result, writes } = await submit("hello from paseo", () => dialog, reads, delivery);
        expect(result, `${reads} ${delivery}`).toMatchObject({ type: "rejected", reason: "terminal_panel_open" });
        expect(writes, `${reads} ${delivery}`).toEqual([]);
      }
    }
  });

  it.each(QUOTED)("does not take %s for a dialog where a styled read is to be had", async (scenario) => {
    const quoted = await screen(scenario);
    expect(codexAdapter.detectTerminalPanelMarker!(quoted)).toBe(false);
    expect(detectBlockedPromptBeforeEnter("codex", quoted, "hello")).toBeNull();
    for (const reads of ["ansi", "observed"] as const) {
      const { result } = await submit("hello from paseo", () => quoted, reads);
      expect(result, reads).not.toMatchObject({ reason: "terminal_panel_open" });
    }
  });

  it("refuses what may be a dialog when the styled look fails", async () => {
    const quoted = await screen("dialog-quoted-answer-60x30");
    const { result, writes } = await submit("hello from paseo", () => quoted, "blind");
    expect(result).toMatchObject({ type: "rejected", reason: "terminal_panel_open" });
    expect(writes).toEqual([]);
  });

  it("presses no Enter when one opens after the paste, over an input box that still holds the text", async () => {
    const idle = await screen("idle");
    const dialog = (await screen("dialog-goal-resume-80x24")).replace("Ask Codex to do anything", "hello from paseo");
    const { result, writes } = await submit("hello from paseo", (pasted) => (pasted ? dialog : idle), "ansi");
    expect(result).toMatchObject({ type: "written_not_submitted", reason: "terminal_panel_open" });
    expect(writes).toEqual(["pane.send_text"]);
  }, 20_000);

  it("presses Enter below a quoted dialog: the post-paste check looks at the styling", async () => {
    const quoted = await screen("dialog-quoted-answer-60x30");
    const typed = quoted.replace(/\x1b\[2mAsk Codex to do anything/, "\x1b[0mhello from paseo");
    expect(typed).not.toBe(quoted);
    const { result, writes } = await submit("hello from paseo", (pasted) => (pasted ? typed : quoted), "ansi");
    expect(writes).toEqual(["pane.send_text", "pane.guarded_send_keys"]);
    // The text never left the box, and the quoted dialog is no panel that would explain that it had.
    expect(result).toMatchObject({ type: "uncertain" });
  }, 20_000);

  it("marks an idle chat's panel open for a dialog, not for a quoted one, from the passive plain read", async () => {
    const overlay = async (styled: string) => {
      const session = {
        isAborted: false,
        sessionId: "s",
        signal: new AbortController().signal,
        state: { outcome: "active", terminalOverlay: "closed", tracker: {}, binding: {} },
        adapter: codexAdapter,
        deps: {
          request: mockBackendRequest(async (method, params) => {
            if (method === "pane.observe_styled") return { type: "pane_styled_screen", screen: styled };
            const text = (params as { strip_ansi?: boolean }).strip_ansi ? stripAnsi(styled) : styled;
            return { type: "pane_read", read: { pane_id: "p", text } };
          }),
          capabilities: () => ({ ansiScreenRead: true }),
        },
        current: () => true,
        emit: () => {},
        onTerminalOverlayChanged: () => {},
      };
      await reconcileTerminalOverlay(session as never, { pane_id: "p", agent_status: "idle" } as never, 1);
      return session.state.terminalOverlay;
    };
    expect(await overlay(await screen("dialog-misalignment-80x24"))).toBe("open");
    expect(await overlay(await screen("dialog-quoted-answer-60x30"))).toBe("closed");
  });

  it("lets `/model` be typed past a quoted dialog, and not over one, when the screen is read without styling", async () => {
    const configure = async (styled: string) => {
      const writes: string[] = [];
      const result = await codexAdapter.configure!({ pid: 1, ref: null, instanceId: "1" } as never, { model: "gpt-x" }, undefined, {
        paneId: "p",
        terminalId: "t",
        agentKind: "codex",
        models: [{ id: "gpt-x" }],
        catalogModelIds: [],
        now: Date.now,
        promptSettleMs: 0,
        configureTimeoutMs: 0,
        request: mockBackendRequest(async (method) => {
          if (method === "pane.read") return { type: "pane_read", read: { pane_id: "p", text: stripAnsi(styled) } };
          if (method === "pane.observe_styled") return { type: "pane_styled_screen", screen: styled };
          if (method === "agent.get") return { type: "agent_info", agent };
          if (method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "p", foreground_process_group_id: 1 } };
          writes.push(method);
          return { type: "ok" };
        }),
        capabilities: () => ({ ansiScreenRead: false, styledObservation: true, guardedWrite: "best-effort" }) as never,
      } as never);
      return { result, writes };
    };
    const dialog = await configure(await screen("dialog-misalignment-80x24"));
    expect(dialog.result).toMatchObject({ type: "rejected", overlayReason: "terminal_panel_open" });
    expect(dialog.writes).toEqual([]);
    expect((await configure(await screen("dialog-quoted-answer-60x30"))).writes).toContain("pane.send_text");
  }, 20_000);

  it("is no blocked state, and stops a backend's own Enter from a plain or a styled read", async () => {
    for (const scenario of DIALOGS) {
      const styled = await screen(scenario);
      expect(detectBlockedPromptBeforeEnter("codex", styled, "hello"), scenario).not.toBeNull();
      expect(detectBlockedPromptBeforeEnter("codex", stripAnsi(styled), "hello"), scenario).not.toBeNull();
      // `blocked` would leave no card to answer and refuse Close panel. Without its hints a plain screen cannot tell.
      if (scenario !== "dialog-misalignment-80x24") {
        expect(detectScreenBlockedPrompt("codex", stripAnsi(styled)), scenario).toBeNull();
        // Arrowing through its rows redraws the screen, which is no turn: `working` would refuse Close panel.
        const moved = classifyTmuxScreenStatus("codex", stripAnsi(styled), { changedSinceLastSample: true, panelChange: "inside" });
        expect(moved.status, scenario).toBe("idle");
      }
    }
  });

  it("does not let a dialog quoted above a question hide that question from the status", async () => {
    const plain = stripAnsi(await screen("dialog-quoted-question-80x30"));
    expect(detectScreenBlockedPrompt("codex", plain)).toBe("selection_menu");
    expect(classifyTmuxScreenStatus("codex", plain).status).toBe("blocked");
  });

  it("goes by the highlighted row's column, weight and fill, in any colour depth", async () => {
    // Its selection starts in the first column: the workspace-trust prompt is no panel.
    for (const trust of ["trust-prompt", "trust-prompt-bg"]) {
      expect(sightCodexDialog(await screen(trust)), trust).toBe("none");
      expect(hasCodexFloatingDialog(stripAnsi(await screen(trust))), trust).toBe(false);
    }
    const filled = await screen("dialog-goal-replace-bg-80x24");
    // 256-colour and colon-separated forms of the same styles.
    expect(sightCodexDialog(filled.replaceAll("38;2;0;0;46", "38;5;17").replaceAll("48;2;99;168;248", "48;5;75"))).toBe("dialog");
    // Colon colour parameters are one code each: what follows them in the same sequence still counts.
    expect(sightCodexDialog("    \x1b[38:2::0:0:46;48:5:75;1m› 1. Replace current goal")).toBe("dialog");
  });

  it("needs the key hints below the cursor row when there is no styling to go by", async () => {
    const plain = stripAnsi(await screen("dialog-goal-replace-120x40"));
    expect(hasCodexFloatingDialog(plain)).toBe(true);
    expect(hasCodexFloatingDialog(plain.replace("esc back", "esc close"))).toBe(true);
    expect(hasCodexFloatingDialog(plain.replace("enter select · esc back", ""))).toBe(false);
  });
});

const codexProcess = { pid: 105, name: "codex", argv0: "codex", argv: ["codex"], cmdline: "codex", cwd: "/repo" };

describe("a backend's own Enter looks at the styling", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "codex-dialog-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function tmuxPrompt(after: string) {
    const idle = await screen("idle");
    const sent: string[][] = [];
    const client = createTmuxClient({
      promptEnterDelayMs: 0,
      hookStore: { stateDir: join(dir, "tmux-hooks"), home: dir, env: {} },
      execTmux: async (args) => {
        if (args[0] === "list-panes") {
          const fields = ["%5", "$0", "dev", "@0", "main", "0", "1", "/repo", "100", "/dev/pts/1", "codex", "worker"];
          return { stdout: `${fields.join(TMUX_FIELD_SEP)}\n`, stderr: "" };
        }
        if (args[0] === "capture-pane") {
          const current = sent.length === 0 ? idle : after;
          return { stdout: args.includes("-e") ? current : stripAnsi(current), stderr: "" };
        }
        if (args[0] === "send-keys" || args[0] === "set-buffer" || args[0] === "paste-buffer") sent.push([...args]);
        return { stdout: "", stderr: "" };
      },
      inspectProcess: async (seed) => ({
        pane_id: seed.paneId,
        shell_pid: 100,
        foreground_process_group_id: 105,
        tty: seed.paneTty,
        foreground_processes: [codexProcess],
      }),
    });
    const outcome = await client.request("agent.prompt", { target: "tmux:%5", text: "Fix tests" }).then(
      () => "sent",
      (error: { code?: string }) => error.code,
    );
    return { outcome, enter: sent.some((args) => args.at(-1) === "Enter") };
  }

  async function rexPrompt(after: string) {
    const idle = await screen("idle");
    const writes: string[][] = [];
    const client = createRexClient({
      home: dir,
      hookStateDir: join(dir, "rex-hooks"),
      promptEnterDelayMs: 0,
      env: {},
      readProcArgv: async () => null,
      readProcTty: async () => null,
      execRex: async (all) => {
        const args = all.filter((arg) => arg !== "--autostart=false");
        if (args[0] === "api" || args[0] === "send-key") writes.push(args);
        if (args[0] === "ls") return { stdout: JSON.stringify({ sessions: [{ session_id: "session:s-1", label: "ws" }] }), stderr: "" };
        if (args[0] === "window") {
          const block = { block_id: "block:b-1", label: "codex", creator_name: "com.superlogical.terminal" };
          const window = { window_id: "window:w-1", label: "W", focused_block_id: "block:b-1", layers: [{ blocks: [block] }] };
          return { stdout: JSON.stringify({ windows: [window] }), stderr: "" };
        }
        if (args[0] === "capture") {
          const current = writes.length === 0 ? idle : after;
          return { stdout: args.includes("--format=vt") ? current : stripAnsi(current), stderr: "" };
        }
        if (args[0] === "block" && args[1] === "call") {
          const method = args[args.indexOf("-b") + 2]!;
          if (method === "pwd") return { stdout: JSON.stringify("file:///repo"), stderr: "" };
          if (method === "title") return { stdout: JSON.stringify("codex"), stderr: "" };
          if (method === "program_status") return { stdout: JSON.stringify({ records: [{ app: "codex", state: "done" }] }), stderr: "" };
          if (method === "process") return { stdout: JSON.stringify({ child: { pid: 100, name: "bash" }, foreground: codexProcess }), stderr: "" };
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    const outcome = await client.request("agent.prompt", { target: "rex:block:b-1", text: "Fix tests" }).then(
      () => "sent",
      (error: { code?: string }) => error.code,
    );
    return { outcome, enter: writes.some((args) => args[0] === "send-key") };
  }

  it.each([["tmux", tmuxPrompt], ["rex", rexPrompt]] as const)("%s", async (_backend, prompt) => {
    expect(await prompt(await screen("dialog-misalignment-80x24"))).toEqual({ outcome: "written_not_submitted", enter: false });
    expect(await prompt(await screen("dialog-quoted-answer-60x30"))).toEqual({ outcome: "sent", enter: true });
  });
});
