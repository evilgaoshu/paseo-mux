import { sleep } from "../backend/async.js";
import type { BackendRequestFn } from "../backend/pane-backend.js";
import { PaneReadResultSchema } from "../backend/protocol.js";
import { findDisallowedControlChar, stripAnsi } from "../backend/shell-quote.js";
import { createLogger } from "../log.js";
import { type PanelDetectors, panelOpenOnScreen } from "./panel-look.js";
import { parseInputBox } from "./prompt-guard-parsers.js";
import type { GuardedPromptHarnessId } from "./prompt-guards.js";
import { hasApprovalDialogOnScreen } from "./tui-approval-dialog.js";
import type {
  ConfigureCapabilities, ConfigureContext, ConfigureResult, ConfigureTarget, HarnessAdapter, TranscriptSnapshot,
} from "./types.js";

const log = createLogger("session");
export const DEFAULT_CONFIGURE_TIMEOUT_MS = 3_000;
export const DEFAULT_CONFIGURE_POLL_MS = 120;

export type TuiConfigureEvidence =
  | { readonly status: "confirmed"; readonly model: string | null; readonly thinkingLevel: string | null }
  /** The CLI itself reported that it refused the change (nothing was applied). */
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "pending" };

export interface TuiConfigureOptions<TBaseline> {
  readonly harness: GuardedPromptHarnessId;
  readonly label: string;
  readonly capabilities: Pick<ConfigureCapabilities, "model" | "thinking" | "syncAfterReset">;
  readonly submitPrompt: HarnessAdapter["submitPrompt"];
  readonly detectPanelMarker?: (screenText: string) => boolean;
  readonly panelNeedsStyledRead?: (screenText: string) => boolean;
  validateAndBuild(
    changes: { model?: string; thinkingLevel?: string },
    ctx: ConfigureContext,
  ): { ok: true; command: string } | { ok: false; code: string; message: string };
  captureBaseline(
    target: ConfigureTarget,
    changes: { model?: string; thinkingLevel?: string },
    ctx: ConfigureContext,
    preScreen: string,
    signal: AbortSignal,
  ): Promise<TBaseline>;
  /**
   * For a command that only opens a picker: finish the change there with guarded keys, once the command was submitted.
   * `null` means everything was pressed and `checkEvidence` decides. Never returns `rejected`: bytes were written.
   */
  completeInPicker?(
    baseline: TBaseline,
    target: ConfigureTarget,
    changes: { model?: string; thinkingLevel?: string },
    ctx: ConfigureContext,
    signal: AbortSignal,
  ): Promise<ConfigureResult | null>;
  checkEvidence(
    baseline: TBaseline,
    live: { screen: string | null; snapshot: TranscriptSnapshot | null; boxIdle: boolean },
    changes: { model?: string; thinkingLevel?: string },
    target: ConfigureTarget,
    ctx: ConfigureContext,
    signal: AbortSignal,
  ): Promise<TuiConfigureEvidence>;
}

async function readVisibleRawScreen(request: BackendRequestFn, paneId: string, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted) return null;
  try {
    const raw = await request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: false }, { signal });
    const parsed = PaneReadResultSchema.safeParse(raw);
    return parsed.success ? parsed.data.read.text : null;
  } catch {
    return null;
  }
}

function isPostConfigureBoxIdle(harness: GuardedPromptHarnessId, rawScreen: string): boolean {
  const parsed = parseInputBox(harness, rawScreen);
  if (parsed.kind !== "empty" && !(parsed.kind === "unknown" && parsed.boxRecognised === true)) return false;
  if (parsed.kind === "unknown") {
    const strict = parseInputBox(harness, rawScreen, { allowUnstyledSingleLineDraft: true });
    if (strict.kind === "draft" && strict.text.trimStart().startsWith("/")) return false;
  }
  return true;
}

/** Shared agent-neutral guarded TUI slash configure controller (validates pre-I/O, never resends or sends extra keys on uncertainty). */
export function createTuiConfigureSupport<TBaseline>(
  options: TuiConfigureOptions<TBaseline>,
): Pick<HarnessAdapter, "configureCapabilities" | "configure"> {
  const detectors: PanelDetectors = {
    ...(options.detectPanelMarker ? { detectTerminalPanelMarker: options.detectPanelMarker } : {}),
    ...(options.panelNeedsStyledRead ? { panelNeedsStyledRead: options.panelNeedsStyledRead } : {}),
  };
  return {
    configureCapabilities: {
      model: Boolean(options.capabilities.model),
      thinking: Boolean(options.capabilities.thinking),
      transport: "tui-slash",
      ...(options.capabilities.syncAfterReset === false ? { syncAfterReset: false } : {}),
    },

    async configure(target, changes, signal, ctx): Promise<ConfigureResult> {
      if (!ctx) {
        return { type: "rejected", code: "disconnected", message: "The terminal pane context is unavailable; nothing was changed" };
      }
      const effectiveSignal = signal ?? new AbortController().signal;
      if (effectiveSignal.aborted) return { type: "rejected", code: "closed", message: "The conversation was closed" };

      const built = options.validateAndBuild(changes, ctx);
      if (!built.ok) return { type: "rejected", code: built.code, message: built.message };
      if (/[\r\n]/.test(built.command) || findDisallowedControlChar(built.command) !== null) {
        return { type: "rejected", code: "invalid_model", message: "The requested model identifier contains unsupported control characters; nothing was changed" };
      }

      const preRaw = await readVisibleRawScreen(ctx.request, ctx.paneId, effectiveSignal);
      if (effectiveSignal.aborted) return { type: "rejected", code: "closed", message: "The conversation was closed" };
      if (preRaw === null) {
        return {
          type: "rejected",
          code: "not_written",
          message: "Could not read the terminal screen before switching models; nothing was changed",
          overlayReason: "terminal_screen_unrecognised",
        };
      }
      const preScreen = stripAnsi(preRaw);
      const look = { request: ctx.request, paneId: ctx.paneId, signal: effectiveSignal, capabilities: ctx.capabilities?.(ctx.paneId) };
      if (await panelOpenOnScreen(preRaw, detectors, look)) {
        return {
          type: "rejected",
          code: "not_written",
          message: "A panel is open in the terminal; close it there, then try again.",
          overlayReason: "terminal_panel_open",
        };
      }
      if (hasApprovalDialogOnScreen(preScreen)) {
        return { type: "rejected", code: "busy", message: `${options.label} is waiting for approval in the terminal; change the model between turns` };
      }

      const baseline = await options.captureBaseline(target, changes, ctx, preScreen, effectiveSignal);
      if (effectiveSignal.aborted) return { type: "rejected", code: "closed", message: "The conversation was closed" };

      let delivery;
      try {
        delivery = await options.submitPrompt(
          {
            pid: target.pid,
            ref: target.ref,
            instanceId: target.instanceId,
            paneId: ctx.paneId,
            terminalId: ctx.terminalId,
            agentKind: ctx.agentKind,
            ...(ctx.pane ? { pane: ctx.pane } : {}),
          },
          built.command,
          {
            request: ctx.request,
            ...(ctx.capabilities ? { capabilities: ctx.capabilities } : {}),
            signal: effectiveSignal,
            ...(ctx.promptSettleMs !== undefined ? { promptSettleMs: ctx.promptSettleMs } : {}),
            markPromptSubmitted: false,
            requireRecognisedInputBox: true,
          },
        );
      } catch (error) {
        return { type: "uncertain", message: `Sending the model switch command failed: ${error instanceof Error ? error.message : String(error)}.` };
      }

      if (delivery.type === "rejected") {
        return { type: "rejected", code: "not_written", message: delivery.message, ...(delivery.reason ? { overlayReason: delivery.reason } : {}) };
      }
      if (delivery.type === "written_not_submitted") {
        return { type: "uncertain", message: delivery.message, ...(delivery.reason ? { overlayReason: delivery.reason } : {}) };
      }
      if (delivery.type === "uncertain") return { type: "uncertain", message: delivery.message };

      if (options.completeInPicker) {
        try {
          const settled = await options.completeInPicker(baseline, target, changes, ctx, effectiveSignal);
          if (settled) return settled;
        } catch (error) {
          return { type: "uncertain", message: `Choosing the model in ${options.label} failed: ${error instanceof Error ? error.message : String(error)}.` };
        }
      }

      // Bytes were written and Enter submitted: never return `rejected`, never resend, never send extra keys.
      const timeoutMs = Math.max(0, ctx.configureTimeoutMs ?? DEFAULT_CONFIGURE_TIMEOUT_MS);
      const pollMs = Math.max(10, ctx.configurePollMs ?? DEFAULT_CONFIGURE_POLL_MS);
      const deadline = ctx.now() + timeoutMs;
      const maxPolls = Math.ceil(timeoutMs / pollMs) + 2;
      let pollCount = 0;
      let lastRawScreen: string | null = null;

      try {
        for (;;) {
          if (effectiveSignal.aborted) {
            return { type: "uncertain", message: `${options.label} model switch was interrupted before confirmation.` };
          }
          const rawScreen = await readVisibleRawScreen(ctx.request, ctx.paneId, effectiveSignal);
          const screen = rawScreen !== null ? stripAnsi(rawScreen) : null;
          if (rawScreen !== null && screen !== null) {
            lastRawScreen = rawScreen;
            if ((await panelOpenOnScreen(rawScreen, detectors, look)) || hasApprovalDialogOnScreen(screen)) {
              log.warn("tui_configure_panel_opened", { paneId: ctx.paneId, terminalId: ctx.terminalId, adapter: options.harness });
              return {
                type: "uncertain",
                message: `${options.label} opened a panel or dialog in the terminal while switching models.`,
                overlayReason: "terminal_panel_open",
              };
            }
          }
          const boxIdle = rawScreen !== null && isPostConfigureBoxIdle(options.harness, rawScreen);
          const snapshot = await ctx.readTranscript().catch(() => null);
          const evidence = await options.checkEvidence(baseline, { screen, snapshot, boxIdle }, changes, target, ctx, effectiveSignal);
          if (evidence.status === "confirmed") {
            return { type: "configured", config: { model: evidence.model, thinkingLevel: evidence.thinkingLevel, models: [] } };
          }
          // The CLI printed its own refusal after the write: report what it said, as a refusal rather than as a guess.
          if (evidence.status === "failed") return { type: "uncertain", message: evidence.message, refused: true };
          const remaining = deadline - ctx.now();
          if (remaining <= 0 || ++pollCount >= maxPolls) break;
          await sleep(Math.min(pollMs, remaining), effectiveSignal);
        }
      } catch (error) {
        return { type: "uncertain", message: `Waiting for ${options.label} to confirm the model switch failed: ${error instanceof Error ? error.message : String(error)}.` };
      }

      const lastParsed = lastRawScreen !== null ? parseInputBox(options.harness, lastRawScreen) : null;
      const overlayReason = lastParsed?.kind === "unknown" && !lastParsed.boxRecognised ? ("terminal_screen_unrecognised" as const) : undefined;
      return {
        type: "uncertain",
        message: `Timed out waiting for ${options.label} to confirm the model switch.`,
        ...(overlayReason ? { overlayReason } : {}),
      };
    },
  };
}
