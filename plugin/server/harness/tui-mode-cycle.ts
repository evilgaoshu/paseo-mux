import { sleep } from "../backend/async.js";
import { hashGuardedScreen } from "../backend/guarded-write.js";
import {
  AgentInfoSchema, GuardedSendKeysResultSchema, PaneReadResultSchema, type PaneProcessInfo,
} from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../log.js";
import { parsePreSendInput } from "./prompt-guard-observe.js";
import type { GuardedPromptHarnessId } from "./prompt-guards.js";
import { hasApprovalDialogOnScreen } from "./tui-approval-dialog.js";
import { verifyLiveApprovalProcessIdentity } from "./tui-menu-nav.js";
import type {
  ConfigureContext, ConfigureTarget, HarnessAdapter, ModeSwitchResult, PermissionModesSpec, PromptRejectionReason,
} from "./types.js";

const log = createLogger("session");
/** The read and the guard's re-read must use the same form; styling is part of the hash, so a suggestion that turns into a draft counts. */
export const MODE_SCREEN = { source: "visible", strip_ansi: false } as const;
/** How long one key press may take to show on screen. */
export const DEFAULT_MODE_TIMEOUT_MS = 3_000;
export const DEFAULT_MODE_POLL_MS = 100;
/** Hard cap on key presses per switch, whatever the screen shows. */
export const MAX_MODE_CYCLE_KEYS = 6;

/** What an idle screen says about the permission mode. Anything not recognised exactly is `unknown`. */
export type ScreenMode =
  | { readonly kind: "mode"; readonly mode: string }
  | { readonly kind: "working" }
  | { readonly kind: "unknown" };

/** What the checks around every single key press need to know about an agent. */
export interface ModeKeyGuardOptions {
  readonly harness: GuardedPromptHarnessId;
  readonly label: string;
  /** Pure parser of the visible screen without styling. */
  readonly readScreenMode: (plainScreen: string) => ScreenMode;
  readonly detectPanelMarker: (screenText: string) => boolean;
  readonly drawnCursor?: boolean;
  /**
   * Proof, from the live process, that its cycle contains no mode that skips approvals. `null` = proven; otherwise the
   * reason shown to the user. Doubt is not proof.
   */
  readonly refuseCycle: (process: PaneProcessInfo) => string | null;
}

export interface TuiModeCycleOptions extends ModeKeyGuardOptions {
  readonly modes: PermissionModesSpec;
  readonly cycleKey: string;
}

export type ScreenLook =
  | { readonly ok: true; readonly screen: string; readonly mode: string }
  | { readonly ok: false; readonly settling: boolean; readonly code: string; readonly message: string; readonly overlayReason?: PromptRejectionReason };

/** Screen text without styling. Rex writes gaps as cursor moves (`ESC[nC`), which would otherwise glue words together. */
export function plainModeScreen(screen: string): string {
  return stripAnsi(screen.replace(/\u001b\[(\d*)C/g, (_, count: string) => " ".repeat(Number(count) || 1)));
}

function modeLabel(modes: PermissionModesSpec, id: string): string {
  return modes.modes.find((mode) => mode.id === id)?.label ?? id;
}

/** Read-only checks and the one-key write shared by every permission-mode switch. */
export function createModeKeyGuard(options: ModeKeyGuardOptions) {
  /** One read-only look. `settling` marks a frame that may just be half drawn. */
  async function look(ctx: ConfigureContext, signal: AbortSignal): Promise<ScreenLook> {
    let screen: string;
    try {
      const raw = await ctx.request("pane.read", { pane_id: ctx.paneId, ...MODE_SCREEN }, { signal });
      screen = PaneReadResultSchema.parse(raw).read.text;
    } catch (error) {
      log.warn("mode_cycle_read_failed", { paneId: ctx.paneId, adapter: options.harness, backendErrorCode: extractErrorCode(error) });
      return { ok: false, settling: false, code: "not_written", message: "The terminal screen could not be read" };
    }
    const plain = plainModeScreen(screen);
    if (hasApprovalDialogOnScreen(plain)) {
      return { ok: false, settling: false, code: "busy", message: `${options.label} is waiting for an answer in the terminal` };
    }
    if (options.detectPanelMarker(plain)) {
      return { ok: false, settling: false, code: "not_written", message: "A panel is open in the terminal", overlayReason: "terminal_panel_open" };
    }
    const box = await parsePreSendInput(screen, {
      harness: options.harness, paneId: ctx.paneId, capabilities: ctx.capabilities?.(ctx.paneId), request: ctx.request, signal,
      detectPanelMarker: options.detectPanelMarker, refuseUnstyledText: true, steer: false,
      ...(options.drawnCursor ? { drawnCursor: true } : {}),
    });
    if (box.parsed.kind === "unknown") {
      return { ok: false, settling: true, code: "not_written", message: "The terminal does not show an empty input box" };
    }
    if (box.parsed.kind !== "empty") {
      return { ok: false, settling: false, code: "not_written", message: "The terminal input is not empty" };
    }
    const mode = options.readScreenMode(plain);
    if (mode.kind === "working") return { ok: false, settling: false, code: "busy", message: `${options.label} is working` };
    if (mode.kind === "unknown") {
      return { ok: false, settling: true, code: "not_written", message: "The terminal does not show a permission mode Mux recognises" };
    }
    return { ok: true, screen, mode: mode.mode };
  }

  /** Idle status, bound local foreground process, and the adapter's proof. `null` = all hold. */
  async function checkProcess(target: ConfigureTarget, ctx: ConfigureContext, signal: AbortSignal): Promise<Extract<ScreenLook, { ok: false }> | null> {
    const refuse = (code: string, message: string) => ({ ok: false, settling: false, code, message }) as const;
    try {
      const reply = (await ctx.request("agent.get", { target: ctx.paneId }, { signal })) as { agent?: unknown } | null;
      const status = AgentInfoSchema.parse(reply?.agent).agent_status;
      if (status !== "idle" && status !== "done") return refuse("busy", `${options.label} is not idle`);
    } catch {
      return refuse("disconnected", "The agent status could not be read");
    }
    const identity = await checkIdentity(target, ctx, signal);
    if (!identity.ok) return refuse("disconnected", identity.message.replace(/\.$/, ""));
    if (identity.isRemote) return refuse("unsupported", "Changing the permission mode is only supported for local terminal panes");
    const unproven = options.refuseCycle(identity.procInfo);
    return unproven === null ? null : refuse("unsupported", unproven);
  }

  /** Everything that must hold right before a key press on the idle screen. Sends nothing. */
  async function checkBeforeKey(target: ConfigureTarget, ctx: ConfigureContext, signal: AbortSignal): Promise<ScreenLook> {
    // The screen comes last, so that as little time as possible passes before the guard's own comparison.
    return (await checkProcess(target, ctx, signal)) ?? look(ctx, signal);
  }

  async function pressOnce(
    target: ConfigureTarget, ctx: ConfigureContext, key: string, screen: string, signal: AbortSignal,
  ): Promise<{ readonly outcome: "sent" | "unsent" | "uncertain"; readonly reason: string }> {
    try {
      const raw = await ctx.request(
        "pane.guarded_send_keys",
        {
          pane_id: ctx.paneId, keys: [key], expected_pid: target.pid,
          expected_screen_hash: hashGuardedScreen(screen, "raw"), screen: MODE_SCREEN, screen_hash_mode: "raw",
        },
        { signal },
      );
      const result = GuardedSendKeysResultSchema.safeParse(raw);
      if (!result.success) return { outcome: "uncertain", reason: "malformed_guarded_reply" };
      return result.data.type === "ok" ? { outcome: "sent", reason: "ok" } : { outcome: "unsent", reason: result.data.code };
    } catch (error) {
      return { outcome: "uncertain", reason: extractErrorCode(error) };
    }
  }

  /** Read-only: is the bound process still the one in the foreground? */
  const checkIdentity = (target: ConfigureTarget, ctx: ConfigureContext, signal: AbortSignal) =>
    verifyLiveApprovalProcessIdentity({ paneId: ctx.paneId, terminalId: ctx.terminalId, target, request: ctx.request, signal });
  return { look, checkProcess, checkBeforeKey, pressOnce, checkIdentity };
}

/**
 * Agent-neutral permission-mode switch for TUIs that cycle modes with one key. The same key can approve an edit in some
 * approval dialogs, so every press needs, right before it: an idle status, the bound foreground process, and a screen
 * that positively shows an empty input box plus the mode the previous step ended on. The guard then compares that exact
 * screen and the PID once more. After the first press nothing is retried and the mode is never switched back.
 */
export function createTuiModeCycleSupport(options: TuiModeCycleOptions): Required<Pick<HarnessAdapter, "switchMode">> {
  const unattended = new Set(options.modes.modes.filter((mode) => mode.isUnattended === true).map((mode) => mode.id));

  const { look, checkBeforeKey, pressOnce, checkIdentity } = createModeKeyGuard(options);

  /** Wait until the screen shows a mode other than `from`. A frame that is not idle ends the wait, unless it may be half drawn. */
  async function waitForChange(from: string, ctx: ConfigureContext, signal: AbortSignal): Promise<ScreenLook> {
    const timeoutMs = Math.max(0, ctx.configureTimeoutMs ?? DEFAULT_MODE_TIMEOUT_MS);
    const pollMs = Math.max(10, ctx.configurePollMs ?? DEFAULT_MODE_POLL_MS);
    const maxPolls = Math.ceil(timeoutMs / pollMs) + 1;
    for (let poll = 0; poll < maxPolls; poll++) {
      await sleep(pollMs, signal);
      const seen = await look(ctx, signal);
      if (seen.ok ? seen.mode !== from : !seen.settling) return seen;
    }
    return { ok: false, settling: false, code: "uncertain", message: "The terminal did not show a new permission mode in time" };
  }

  return {
    async switchMode(target, mode, signal, ctx): Promise<ModeSwitchResult> {
      const refuse = (code: string, message: string, overlayReason?: PromptRejectionReason): ModeSwitchResult =>
        ({ type: "rejected", code, message: `${message}; nothing was changed`, ...(overlayReason ? { overlayReason } : {}) });
      if (signal.aborted) return { type: "rejected", code: "closed", message: "The conversation was closed" };
      if (unattended.has(mode) || !options.modes.modes.some((candidate) => candidate.id === mode)) {
        return refuse("unsupported", "This permission mode can only be turned on in the terminal");
      }

      const uncertain = async (reason: string, message: string, overlayReason?: PromptRejectionReason): Promise<ModeSwitchResult> => {
        log.warn("mode_cycle_uncertain", { paneId: ctx.paneId, terminalId: ctx.terminalId, adapter: options.harness, reason });
        // Read-only: report the mode the terminal really shows, but only if it is still the same process.
        let shown: string | null = null;
        if (!signal.aborted) {
          const identity = await checkIdentity(target, ctx, signal);
          const last = identity.ok ? await look(ctx, signal) : null;
          if (last?.ok) shown = last.mode;
        }
        return { type: "uncertain", message, mode: shown, ...(overlayReason ? { overlayReason } : {}) };
      };

      let current: string | null = null;
      const seen = new Set<string>();
      for (let keys = 0; keys < MAX_MODE_CYCLE_KEYS; keys++) {
        const before = await checkBeforeKey(target, ctx, signal);
        if (!before.ok) {
          return current === null
            ? refuse(before.code, before.message, before.overlayReason)
            : uncertain(`recheck_${before.code}`, `Stopped while changing the permission mode: ${before.message}.`, before.overlayReason);
        }
        if (current !== null && before.mode !== current) {
          return uncertain("mode_moved", "Stopped while changing the permission mode: the mode also changed in the terminal.");
        }
        if (current === null) {
          if (before.mode === mode) return { type: "switched", mode };
          if (unattended.has(before.mode)) {
            return refuse("unsupported", `The session is in ${modeLabel(options.modes, before.mode)}; leave that mode in the terminal`);
          }
          seen.add(before.mode);
        }
        if (signal.aborted) {
          return current === null
            ? { type: "rejected", code: "closed", message: "The conversation was closed" }
            : uncertain("aborted", "Changing the permission mode was interrupted.");
        }

        const press = await pressOnce(target, ctx, options.cycleKey, before.screen, signal);
        if (press.outcome === "unsent" && current === null) {
          return refuse("not_written", press.reason === "process_changed" ? "The foreground process in the terminal changed" : "The terminal screen changed just before the key was sent");
        }
        if (press.outcome !== "sent") {
          return uncertain(`write_${press.reason}`, "Stopped while changing the permission mode: a key press could not be confirmed.");
        }

        const after = await waitForChange(before.mode, ctx, signal);
        if (!after.ok) return uncertain(`after_${after.code}`, `Stopped while changing the permission mode: ${after.message}.`, after.overlayReason);
        current = after.mode;
        if (current === mode || seen.has(current)) {
          // No further key, so no further check before a key: confirm here that this is still the same process.
          const identity = await checkIdentity(target, ctx, signal);
          if (!identity.ok) return uncertain("process_after_key", `Stopped while changing the permission mode: ${identity.message}`);
        }
        if (current === mode) return { type: "switched", mode };
        if (unattended.has(current)) {
          return uncertain("unattended_mode", `${options.label} is now in ${modeLabel(options.modes, current)}, which skips approvals. Change it in the terminal.`);
        }
        if (seen.has(current)) {
          return {
            type: "unavailable", mode: current,
            message: `${options.label} does not offer ${modeLabel(options.modes, mode)} in this session; it is in ${modeLabel(options.modes, current)}`,
          };
        }
        seen.add(current);
      }
      return uncertain("too_many_keys", "Stopped while changing the permission mode: the requested mode did not come up.");
    },
  };
}
