import { beforeAll, describe, expect, it } from "vitest";
import { hashGuardedScreen } from "../server/backend/guarded-write.js";
import type { BackendCapabilities } from "../server/backend/pane-backend.js";
import { stripAnsi } from "../server/backend/shell-quote.js";
import { codexAdapter } from "../server/harness/codex/adapter.js";
import { codexMenuRoute, parseCodexPermissionMenu } from "../server/harness/codex/mode-switch.js";
import { processInstanceId } from "../server/harness/process-identity.js";
import { plainModeScreen } from "../server/harness/tui-mode-cycle.js";
import type { TranscriptSnapshot } from "../server/harness/types.js";
import { mockBackendRequest } from "./fake-backend.js";
import { loadRecordedTuiSequence } from "./support/tui-replay.js";

type Size = "120x40" | "80x24";
const frames = (size: Size) => loadRecordedTuiSequence("codex", `slash-permissions-switch-${size}`).steps.map((step) => step.screen);
const MODES = ["auto", "auto-review", "full-access", "read-only"];
/** Captured menus by `cursor,current`. */
const MENU: Record<string, number> = { "0,0": 3, "3,0": 4, "3,3": 8, "0,3": 9, "1,3": 10 };
const CHOSEN: Record<string, number> = { "read-only": 5, "auto-review": 11 };

const PID = process.pid;
let instanceId = "";
beforeAll(async () => { instanceId = await processInstanceId(PID); });

const CAPS: BackendCapabilities = {
  closePane: true, processIdentity: { local: true, remote: false }, guardedWrite: "best-effort", terminalAttach: true,
  ansiScreenRead: true, requireRecognisedInputBox: false, nativeInterrupt: false,
};

/** Codex as recorded: every screen it shows is a real capture, and keys move between them as they did in the CLI. */
class Terminal {
  readonly shots: string[];
  screen: string;
  status = "idle";
  pid = PID;
  readFails = false;
  records = 1;
  mode: string | null;
  menu: { cursor: number; current: number } | null = null;
  recordsChoice = true;
  readonly keys: string[] = [];
  readonly typed: string[] = [];
  attempts = 0;
  /** After a key reached the menu; `count` counts them from 1. */
  onMenuKey: (count: number) => void = () => {};
  /** Right before the guard compares the screen for a menu key. */
  beforeGuard: (count: number) => void = () => {};
  onOpen: () => void = () => {};
  /** Right after a read of the open menu was answered. */
  afterMenuRead: () => void = () => {};

  constructor(size: Size, mode: "auto" | "read-only") {
    this.shots = frames(size);
    this.mode = mode;
    this.screen = this.shots[mode === "auto" ? 0 : 5]!;
  }
  private showMenu() { this.screen = this.shots[MENU[`${this.menu!.cursor},${this.menu!.current}`]!]!; }
  private press(key: string) {
    if (!this.menu) {
      expect(key).toBe("enter");
      const at = MODES.indexOf(this.mode!);
      this.menu = { cursor: at, current: at };
      this.showMenu();
      this.onOpen();
      return;
    }
    this.keys.push(key);
    if (key === "enter") {
      const chosen = MODES[this.menu.cursor]!;
      if (this.menu.cursor !== this.menu.current && this.recordsChoice) { this.mode = chosen; this.records += 1; }
      this.menu = null;
      this.screen = this.shots[CHOSEN[chosen] ?? 0]!;
    } else {
      this.menu.cursor = (this.menu.cursor + (key === "down" ? 1 : 3)) % 4;
      this.showMenu();
    }
    this.onMenuKey(this.keys.length);
  }
  snapshot(): TranscriptSnapshot | null {
    return this.records === 0 ? null : ({ mode: this.mode, modeRecords: this.records } as unknown as TranscriptSnapshot);
  }
  async switch(mode: string, instance = instanceId) {
    const paneId = "tmux:%1";
    const process_info = () => ({
      pane_id: paneId, foreground_process_group_id: this.pid, tty: "/dev/pts/9",
      foreground_processes: [{ pid: this.pid, name: "codex", argv: ["codex", "--no-daemon"] }],
    });
    return codexAdapter.switchMode!({ pid: PID, ref: null, instanceId: instance }, mode, new AbortController().signal, {
      paneId, terminalId: paneId, agentKind: "codex", capabilities: () => CAPS, models: [], catalogModelIds: [], cwd: "/work",
      currentSelection: { model: null, thinkingLevel: null }, snapshot: null, now: Date.now,
      promptSettleMs: 1, configureTimeoutMs: 60, configurePollMs: 10, readTranscript: async () => this.snapshot(),
      request: mockBackendRequest((method, params = {}) => {
        if (method === "agent.get") {
          return { type: "agent_info", agent: {
            terminal_id: paneId, pane_id: paneId, agent: "codex", name: "demo", agent_status: this.status, agent_session: null,
            workspace_id: "w", tab_id: "t", focused: true, screen_detection_skipped: false, state_labels: {}, tokens: {},
            launch_pending: false, interactive_ready: true, state_change_seq: 0, completion_seq: null, cwd: "/work", revision: 0,
          } };
        }
        if (method === "pane.process_info") return { type: "pane_process_info", process_info: process_info() };
        if (method === "pane.read") {
          if (this.readFails) throw new Error("read failed");
          const text = params.strip_ansi === false ? this.screen : stripAnsi(this.screen);
          if (this.menu) this.afterMenuRead();
          return { type: "pane_read", read: { pane_id: paneId, text } };
        }
        if (method === "pane.send_text") {
          this.typed.push(String(params.text));
          this.screen = this.shots[this.mode === "auto" ? 2 : 7]!;
          return { type: "ok" };
        }
        if (method !== "pane.guarded_send_keys") return { type: "ok" };
        if (this.menu) { this.attempts += 1; this.beforeGuard(this.attempts); }
        const guard = params as { keys: string[]; expected_pid: number; expected_screen_hash: string; screen: { strip_ansi: boolean } };
        const reject = (code: string) => ({ type: "rejected", mode: "best-effort", code, message: code });
        if (guard.expected_pid !== this.pid) return reject("process_changed");
        const shown = guard.screen.strip_ansi === false ? this.screen : stripAnsi(this.screen);
        if (hashGuardedScreen(shown) !== guard.expected_screen_hash) return reject("screen_changed");
        expect(guard.keys).toHaveLength(1);
        this.press(guard.keys[0]!);
        return { type: "ok", mode: "best-effort" };
      }),
    });
  }
}

describe("Codex /permissions menu", () => {
  it.each(["120x40", "80x24"] as const)("reads every recorded menu at %s, and nothing else", (size) => {
    const shots = frames(size).map(stripAnsi);
    for (const [key, index] of Object.entries(MENU)) {
      const [cursor, current] = key.split(",").map(Number);
      expect(parseCodexPermissionMenu(shots[index]!), key).toEqual({ modes: MODES, cursor, current });
    }
    for (const index of [0, 1, 2, 5, 6, 7, 11]) expect(parseCodexPermissionMenu(shots[index]!), String(index)).toBeNull();
  });

  it("reads the menu as Rex writes it, with gaps as cursor moves", () => {
    const rex = frames("80x24")[9]!.replace(/ {2,}/g, (gap) => ` \u001b[${gap.length - 1}C`);
    expect(parseCodexPermissionMenu(stripAnsi(rex))).toBeNull();
    expect(parseCodexPermissionMenu(plainModeScreen(rex))).toEqual({ modes: MODES, cursor: 0, current: 3 });
  });

  it("does not guess when any part of the menu differs", () => {
    const menu = stripAnsi(frames("120x40")[3]!).trimEnd();
    const broken: Record<string, string> = {
      "another description": menu.replace("without approval", "without asking").replace("requir", "allow"),
      "another label": menu.replace("2. Approve for me", "2. Approve it all"),
      "no cursor": menu.replace("› 1.", "  1."),
      "two cursors": menu.replace("  2. Approve", "› 2. Approve"),
      "no current": menu.replace(" (current)", "          "),
      "missing first row": menu.replace(/› 1\.[^\n]*\n[^\n]*\n/, ""),
      "a repeated row": menu.replace(/ {2}4\. Read Only.*/, "  4. Approve for me              Only ask for actions detected as potentially unsafe"),
      "cut off footer": menu.replace(/\n[^\n]*esc back[^\n]*$/, ""),
      "something below": `${menu}\n› Ask Codex to do anything`,
      "a missing middle row": menu.replace(/ {2}2\. Approve[^\n]*\n/, ""),
    };
    for (const [name, screen] of Object.entries(broken)) {
      expect(screen, name).not.toBe(menu);
      expect(parseCodexPermissionMenu(screen), name).toBeNull();
    }
  });

  it("never routes the cursor over Full Access", () => {
    for (const from of [0, 1, 3]) {
      for (const to of [0, 1, 3]) {
        const route = codexMenuRoute({ modes: MODES, cursor: from, current: from }, to)!;
        expect(route.stops).not.toContain(2);
        expect(route.stops.at(-1) ?? from).toBe(to);
      }
    }
    expect(codexMenuRoute({ modes: ["auto", "full-access", "read-only", "full-access"].slice(0, 4), cursor: 0, current: 0 }, 2)).toBeNull();
  });
});

describe("switching an idle Codex session", () => {
  it.each(["120x40", "80x24"] as const)("chooses the mode one confirmed key at a time and waits for the new record (%s)", async (size) => {
    const up = new Terminal(size, "auto");
    expect(await up.switch("read-only")).toEqual({ type: "switched", mode: "read-only" });
    expect(up.typed).toEqual(["/permissions"]);
    expect(up.keys).toEqual(["up", "enter"]);
    const down = new Terminal(size, "read-only");
    expect(await down.switch("auto-review")).toEqual({ type: "switched", mode: "auto-review" });
    expect(down.keys).toEqual(["down", "down", "enter"]);
  });

  it("closes the menu on the current option when the mode is already set", async () => {
    const terminal = new Terminal("120x40", "auto");
    expect(await terminal.switch("auto")).toEqual({ type: "switched", mode: "auto" });
    expect(terminal.keys).toEqual(["enter"]);
  });

  describe("refuses before typing anything", () => {
    const zero = async (terminal: Terminal, mode: string, expected: object, instance?: string) => {
      expect(await terminal.switch(mode, instance)).toMatchObject({ type: "rejected", ...expected });
      expect([terminal.typed, terminal.keys]).toEqual([[], []]);
    };
    const message = (text: string) => ({ message: expect.stringContaining(text) });

    it("Full Access, or a mode Codex does not have", async () => {
      await zero(new Terminal("120x40", "auto"), "full-access", { code: "unsupported" });
      await zero(new Terminal("120x40", "auto"), "plan", { code: "unsupported" });
    });
    it("a session in Full Access, with custom permissions, or without a record", async () => {
      const terminal = new Terminal("120x40", "auto");
      terminal.mode = "full-access";
      await zero(terminal, "auto", message("is in Full Access"));
      terminal.mode = null;
      await zero(terminal, "auto", message("custom permissions"));
      terminal.records = 0;
      await zero(terminal, "auto", message("after the first message"));
    });
    it("a busy agent, an open panel, a draft, an unreadable screen", async () => {
      const terminal = new Terminal("120x40", "auto");
      terminal.status = "working";
      await zero(terminal, "read-only", { code: "busy" });
      terminal.status = "idle";
      terminal.screen = terminal.shots[3]!;
      await zero(terminal, "read-only", message("A panel is open"));
      terminal.screen = terminal.shots[2]!;
      await zero(terminal, "read-only", message("input is not empty"));
      terminal.readFails = true;
      await zero(terminal, "read-only", { code: "not_written" });
    });
    it("another process", async () => {
      await zero(new Terminal("120x40", "auto"), "read-only", { code: "disconnected" }, `${PID}@1`);
      const terminal = new Terminal("120x40", "auto");
      terminal.pid = 1;
      await zero(terminal, "read-only", { code: "disconnected" });
    });
  });

  describe("stops as uncertain, without another key", () => {
    const stops = async (terminal: Terminal, keys: string[], why: string, shown: string | null = "read-only", target = "auto-review") => {
      expect(await terminal.switch(target)).toMatchObject({ type: "uncertain", mode: shown, message: expect.stringContaining(why) });
      expect(terminal.keys).toEqual(keys);
    };
    const start = () => new Terminal("120x40", "read-only");

    it("the menu is not the one Mux knows", async () => {
      const terminal = start();
      terminal.onOpen = () => { terminal.screen = terminal.screen.replace("Approve for me", "Approve anything"); };
      expect(await terminal.switch("auto-review")).toMatchObject({
        type: "uncertain", mode: "read-only", overlayReason: "terminal_panel_open", message: expect.stringContaining("does not recognise the /permissions menu"),
      });
      expect(terminal.keys).toEqual([]);
    });
    it("the menu says the session is in Full Access although the rollout does not", async () => {
      const terminal = start();
      const shown = stripAnsi(terminal.shots[MENU["3,3"]!]!)
        .replace(" (current)", "").replace("› 4.", "  4.").replace(/ {2}3\. Full Access\s+/, "› 3. Full Access (current)  ");
      expect(parseCodexPermissionMenu(shown)).toMatchObject({ cursor: 2, current: 2 });
      terminal.onOpen = () => { terminal.screen = shown; };
      await stops(terminal, [], "did not start on a mode that asks for approval");
    });
    it("the process changed after a key", async () => {
      const terminal = start();
      terminal.onMenuKey = () => { terminal.pid = 1; };
      await stops(terminal, ["down"], "process");
    });
    it("a turn started after a key, or right before Enter", async () => {
      for (const last of [1, 2]) {
        const terminal = start();
        terminal.onMenuKey = (count) => { if (count === last) terminal.status = "working"; };
        await stops(terminal, ["down", "down"].slice(0, last), "is not idle");
      }
    });
    it("the screen cannot be read after a key", async () => {
      const terminal = start();
      terminal.onMenuKey = () => { terminal.readFails = true; };
      await stops(terminal, ["down"], "did not move as expected");
    });
    it("the cursor did not move, or moved too far", async () => {
      const stuck = start();
      stuck.onMenuKey = () => { stuck.screen = stuck.shots[MENU["3,3"]!]!; };
      await stops(stuck, ["down"], "did not move as expected");
      const far = start();
      far.onMenuKey = () => { far.screen = far.shots[MENU["1,3"]!]!; };
      await stops(far, ["down"], "did not move as expected");
    });
    it("someone moved the cursor between two keys", async () => {
      const terminal = start();
      terminal.afterMenuRead = () => {
        if (terminal.keys.length !== 1) return;
        terminal.menu!.cursor = 1;
        terminal.screen = terminal.shots[MENU["1,3"]!]!;
      };
      await stops(terminal, ["down"], "the menu changed in the terminal");
    });
    it("someone moved the cursor right before a key", async () => {
      for (const [at, moved] of [[2, "1,3"], [3, "0,3"]] as const) {
        const terminal = start();
        terminal.beforeGuard = (count) => { if (count === at) terminal.screen = terminal.shots[MENU[moved]!]!; };
        await stops(terminal, ["down", "down"].slice(0, at - 1), "a key press could not be confirmed");
      }
    });
    it("Codex printed that the choice was requested, but recorded nothing", async () => {
      const terminal = start();
      terminal.recordsChoice = false;
      // The last record already names the target although the menu shows another mode: only a newer record counts.
      terminal.onOpen = () => { terminal.mode = "auto-review"; };
      await stops(terminal, ["down", "down", "enter"], "did not record", "auto-review");
      const typed = new Terminal("120x40", "read-only");
      typed.recordsChoice = false;
      await stops(typed, ["down", "down", "enter"], "did not record");
    });
    it("the menu stays open after Enter", async () => {
      const terminal = start();
      terminal.onMenuKey = () => { terminal.screen = terminal.shots[MENU["3,3"]!]!; };
      await stops(terminal, ["enter"], "did not record", "read-only", "read-only");
    });
    it("Codex recorded another mode", async () => {
      const terminal = start();
      terminal.onMenuKey = (count) => { if (count === 3) terminal.mode = "auto"; };
      await stops(terminal, ["down", "down", "enter"], "did not record", "auto");
    });
    it("the process changed after Enter", async () => {
      const terminal = start();
      terminal.onMenuKey = (count) => { if (count === 3) terminal.pid = 1; };
      await stops(terminal, ["down", "down", "enter"], "process in the terminal changed", "auto-review");
    });
  });
});
