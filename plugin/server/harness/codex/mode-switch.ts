import { sleep } from "../../backend/async.js";
import { PaneReadResultSchema } from "../../backend/protocol.js";
import { stripAnsi } from "../../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { createModeKeyGuard, DEFAULT_MODE_POLL_MS, DEFAULT_MODE_TIMEOUT_MS, MODE_SCREEN } from "../tui-mode-cycle.js";
import type {
  ConfigureContext, HarnessAdapter, ModeSwitchResult, PromptRejectionReason, TranscriptSnapshot,
} from "../types.js";
import { codexPanelNeedsStyledRead, hasCodexPanelMarker } from "./panel-markers.js";

const log = createLogger("session");
const COMMAND = "/permissions";
const FULL_ACCESS = "full-access";

/** Complete option texts of the `/permissions` menu, checked against each launch mode on 0.177.4 and 0.180.0. */
const OPTION_MODES: ReadonlyMap<string, string> = new Map([
  ["Ask for approval: Read and edit workspace files and run commands, with approval required for internet access or edits outside the workspace", "auto"],
  ["Approve for me: Only ask for actions detected as potentially unsafe", "auto-review"],
  ["Full Access: Use with caution: Codex can edit files outside this workspace and access the internet without approval", FULL_ACCESS],
  ["Read Only: Read workspace files, with approval required for edits or internet access", "read-only"],
]);

const TITLE_RE = /^\s*Update Model Permissions\s*$/;
const FOOTER_RE = /^\s*enter select · esc back\s*$/;
const OPTION_RE = /^\s*([›❯]?)\s*(\d+)\.\s+(\S.*?)( \(current\))?\s{2,}(\S.*?)\s*$/;

export interface CodexPermissionMenu {
  /** Paseo mode of each option, top to bottom. */
  readonly modes: readonly string[];
  readonly cursor: number;
  readonly current: number;
}

/**
 * The `/permissions` menu, or `null` unless every row is understood: the title, the footer last, options numbered
 * 1..N with known full texts and no repeats, and exactly one cursor and one `(current)`.
 */
export function parseCodexPermissionMenu(plainScreen: string): CodexPermissionMenu | null {
  const lines = plainScreen.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim() !== "");
  const title = lines.findLastIndex((line) => TITLE_RE.test(line));
  if (title < 0 || !FOOTER_RE.test(lines.at(-1) ?? "")) return null;
  const options: { text: string; cursor: boolean; current: boolean }[] = [];
  for (const line of lines.slice(title + 1, -1)) {
    const match = OPTION_RE.exec(line);
    if (match) {
      if (Number(match[2]) !== options.length + 1) return null;
      options.push({ text: `${match[3]}: ${match[5]}`, cursor: match[1] !== "", current: match[4] !== undefined });
    } else {
      const last = options.at(-1);
      if (!last || !/^\s{8,}\S/.test(line)) return null;
      last.text += ` ${line.trim()}`;
    }
  }
  const modes = options.map((option) => OPTION_MODES.get(option.text));
  const cursors = options.filter((option) => option.cursor).length;
  const currents = options.filter((option) => option.current).length;
  if (!modes.every((mode) => mode !== undefined) || new Set(modes).size !== modes.length || cursors !== 1 || currents !== 1) return null;
  return { modes, cursor: options.findIndex((option) => option.cursor), current: options.findIndex((option) => option.current) };
}

/** Shortest way to the target, wrapping round the ends, that never puts the cursor on Full Access. */
export function codexMenuRoute(menu: CodexPermissionMenu, target: number): { readonly key: "up" | "down"; readonly stops: readonly number[] } | null {
  const size = menu.modes.length;
  const routes = (["down", "up"] as const).map((key) => {
    const stops: number[] = [];
    for (let at = menu.cursor; at !== target; stops.push(at)) at = (at + (key === "down" ? 1 : size - 1)) % size;
    return { key, stops };
  });
  const safe = routes.filter((route) => route.stops.every((stop) => menu.modes[stop] !== FULL_ACCESS));
  return safe.sort((a, b) => a.stops.length - b.stops.length)[0] ?? null;
}

const sameOptions = (a: CodexPermissionMenu, b: CodexPermissionMenu) =>
  a.current === b.current && a.modes.length === b.modes.length && a.modes.every((mode, index) => mode === b.modes[index]);

/**
 * Codex has no key that cycles permissions (`Shift+Tab` toggles Plan mode), so this uses its `/permissions` menu. A
 * choice applies to the session only and leaves `config.toml` alone. Codex merely prints that the choice was
 * "requested"; the proof is the settings record it then adds to the rollout.
 */
export function createCodexModeSwitchSupport(
  submitPrompt: HarnessAdapter["submitPrompt"],
): Required<Pick<HarnessAdapter, "switchMode">> {
  const guard = createModeKeyGuard({
    harness: "codex",
    label: "Codex",
    readScreenMode: (plain) => (/\besc to interrupt\b/i.test(plain) ? { kind: "working" } : { kind: "mode", mode: "" }),
    detectPanelMarker: hasCodexPanelMarker,
    panelNeedsStyledRead: codexPanelNeedsStyledRead,
    refuseCycle: () => null,
  });

  async function readMenu(ctx: ConfigureContext, signal: AbortSignal): Promise<{ screen: string; menu: CodexPermissionMenu | null } | null> {
    try {
      const raw = await ctx.request("pane.read", { pane_id: ctx.paneId, ...MODE_SCREEN }, { signal });
      const screen = PaneReadResultSchema.parse(raw).read.text;
      return { screen, menu: parseCodexPermissionMenu(stripAnsi(screen)) };
    } catch (error) {
      log.warn("codex_mode_read_failed", { paneId: ctx.paneId, backendErrorCode: extractErrorCode(error) });
      return null;
    }
  }

  return {
    async switchMode(target, mode, signal, ctx): Promise<ModeSwitchResult> {
      const refuse = (code: string, message: string, overlayReason?: PromptRejectionReason): ModeSwitchResult =>
        ({ type: "rejected", code, message: `${message}; nothing was changed`, ...(overlayReason ? { overlayReason } : {}) });
      if (signal.aborted) return { type: "rejected", code: "closed", message: "The conversation was closed" };
      if (mode === FULL_ACCESS || ![...OPTION_MODES.values()].includes(mode)) {
        return refuse("unsupported", "This permission mode can only be turned on in the terminal");
      }
      const readTranscript = () => ctx.readTranscript().catch(() => null);
      const before = await readTranscript();
      if (before?.modeRecords === undefined) {
        return refuse("unsupported", "Codex records its permission mode only after the first message, so send one before changing it");
      }
      if (before.mode === FULL_ACCESS) return refuse("unsupported", "The session is in Full Access; leave that mode in the terminal");
      if (before.mode === null) return refuse("unsupported", "The session uses custom permissions; change them in the terminal");
      const idle = await guard.checkBeforeKey(target, ctx, signal);
      if (!idle.ok) return refuse(idle.code, idle.message, idle.overlayReason);

      const timeoutMs = Math.max(0, ctx.configureTimeoutMs ?? DEFAULT_MODE_TIMEOUT_MS);
      const pollMs = Math.max(10, ctx.configurePollMs ?? DEFAULT_MODE_POLL_MS);
      const poll = async <T>(attempt: () => Promise<T | null>): Promise<T | null> => {
        for (let left = Math.ceil(timeoutMs / pollMs) + 1; left > 0; left--) {
          await sleep(pollMs, signal);
          const found = await attempt();
          if (found !== null) return found;
        }
        return null;
      };
      /** Stop for good. Whatever the terminal shows now, the rollout says which permissions apply. */
      const uncertain = async (reason: string, message: string, overlayReason?: PromptRejectionReason): Promise<ModeSwitchResult> => {
        log.warn("codex_mode_uncertain", { paneId: ctx.paneId, terminalId: ctx.terminalId, reason });
        const last: TranscriptSnapshot | null = signal.aborted ? null : await readTranscript();
        const open = signal.aborted ? null : await readMenu(ctx, signal);
        const panel = overlayReason ?? (open && hasCodexPanelMarker(open.screen) ? ("terminal_panel_open" as const) : undefined);
        return { type: "uncertain", message: `Stopped while changing the permission mode: ${message}.`, mode: last?.mode ?? null, ...(panel ? { overlayReason: panel } : {}) };
      };

      const delivery = await submitPrompt(
        { pid: target.pid, ref: target.ref, instanceId: target.instanceId, paneId: ctx.paneId, terminalId: ctx.terminalId, agentKind: ctx.agentKind, ...(ctx.pane ? { pane: ctx.pane } : {}) },
        COMMAND,
        {
          request: ctx.request, signal, markPromptSubmitted: false, requireRecognisedInputBox: true,
          ...(ctx.capabilities ? { capabilities: ctx.capabilities } : {}),
          ...(ctx.promptSettleMs !== undefined ? { promptSettleMs: ctx.promptSettleMs } : {}),
        },
      ).catch((error: unknown) => ({ type: "uncertain" as const, message: extractErrorCode(error) }));
      if (delivery.type === "rejected") return refuse("not_written", delivery.message.replace(/\.$/, ""), delivery.reason);
      if (delivery.type !== "accepted") return uncertain("open_menu", `${COMMAND} could not be confirmed`);

      try {
        let seen = await poll(async () => {
          const read = await readMenu(ctx, signal);
          return read?.menu ? { screen: read.screen, menu: read.menu } : null;
        });
        if (!seen) return await uncertain("menu_unrecognised", `Mux does not recognise the ${COMMAND} menu`);
        const opened = seen.menu;
        if (opened.cursor !== opened.current || opened.modes[opened.current] === FULL_ACCESS) {
          return await uncertain("menu_start", "the menu did not start on a mode that asks for approval");
        }
        const goal = opened.modes.indexOf(mode);
        const route = goal < 0 ? null : codexMenuRoute(opened, goal);
        if (!route) return await uncertain("no_route", "the menu does not offer this mode safely");

        /** Everything that must hold right before a key in the menu, with the cursor on `cursor`. */
        const checkMenu = async (cursor: number): Promise<string | null> => {
          const blocked = await guard.checkProcess(target, ctx, signal);
          if (blocked) return blocked.message;
          const now = await readMenu(ctx, signal);
          if (!now?.menu || !sameOptions(now.menu, opened) || now.menu.cursor !== cursor) return "the menu changed in the terminal";
          seen = { screen: now.screen, menu: now.menu };
          return null;
        };
        let cursor = opened.cursor;
        for (const stop of route.stops) {
          const problem = await checkMenu(cursor);
          if (problem) return await uncertain("menu_recheck", problem);
          const press = await guard.pressOnce(target, ctx, route.key, seen.screen, signal);
          if (press.outcome !== "sent") return await uncertain(`move_${press.reason}`, "a key press could not be confirmed");
          const from = cursor;
          const moved = await poll(async () => {
            const now = await readMenu(ctx, signal);
            if (!now?.menu || !sameOptions(now.menu, opened)) return "lost" as const;
            return now.menu.cursor === from ? null : now.menu.cursor === stop ? ("moved" as const) : ("lost" as const);
          });
          if (moved !== "moved") return await uncertain("move_unconfirmed", "the menu cursor did not move as expected");
          cursor = stop;
        }

        const problem = await checkMenu(goal);
        if (problem) return await uncertain("confirm_recheck", problem);
        const confirm = await guard.pressOnce(target, ctx, "enter", seen.screen, signal);
        if (confirm.outcome !== "sent") return await uncertain(`confirm_${confirm.reason}`, "a key press could not be confirmed");

        const applied = await poll(async () => {
          const closed = await guard.look(ctx, signal);
          if (!closed.ok) return null;
          // Choosing the option marked `(current)` changes nothing, so Codex writes no record for it.
          if (goal === opened.current) return mode;
          const after = await readTranscript();
          return after?.modeRecords !== undefined && after.modeRecords > before.modeRecords! ? (after.mode ?? "custom") : null;
        });
        if (applied !== mode) return await uncertain("not_recorded", "Codex did not record the requested mode");
        const identity = await guard.checkIdentity(target, ctx, signal);
        if (!identity.ok) return await uncertain("process_after", "the foreground process in the terminal changed");
        return { type: "switched", mode };
      } catch (error) {
        return uncertain("failed", signal.aborted ? "the conversation was closed" : `the terminal could not be checked (${extractErrorCode(error)})`);
      }
    },
  };
}
