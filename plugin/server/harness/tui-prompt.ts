import { isTmuxBackendId } from "../backend/composite.js";
import { hashGuardedScreen } from "../backend/guarded-write.js";
import type { BackendRequestFn } from "../backend/pane-backend.js";
import { GuardedSendKeysResultSchema, PaneReadResultSchema } from "../backend/protocol.js";
import { BackendError } from "../backend/types.js";
import { classifyPromptDelivery } from "../prompt.js";
import {
  checkLexicalPromptHazard,
  formatLexicalRejection,
  formatPreSendRejection,
  formatWrittenNotSubmitted,
  parseInputBox,
  verifyPastedInput,
  type GuardedPromptHarnessId,
  type ParsedInputBox,
} from "./prompt-guards.js";
import type { HarnessAdapter, PromptDelivery } from "./types.js";

const DEFAULT_PROMPT_SETTLE_MS = 120;
const ABORTED_PRE_WRITE_MESSAGE = "Prompt delivery was aborted before input was sent";

const DEFINITE_PRE_WRITE_ERRORS = new Set([
  "empty_agent_prompt",
  "agent_not_found",
  "agent_not_ready",
  "agent_blocked",
  "invalid_params",
  "ambiguous_agent_target",
  "pane_not_found",
]);

export interface TuiPromptOptions {
  readonly harness: GuardedPromptHarnessId;
  readonly label: string;
  readonly nativeKind: string;
  /** Settle delay between pasting text and re-reading the visible screen before Enter on tmux (default 120ms). */
  readonly defaultSettleMs?: number;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

async function readVisibleScreen(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    const raw = await request(
      "pane.read",
      { pane_id: paneId, source: "visible", strip_ansi: true },
      { signal },
    );
    const parsed = PaneReadResultSchema.safeParse(raw);
    return parsed.success ? parsed.data.read.text : null;
  } catch {
    return null;
  }
}

/**
 * Shared guarded prompt delivery for TUI harnesses (Claude Code, Codex, Antigravity):
 *
 * (a) Pre-send draft / mode / popup check (all backends): reads the visible input box before writing;
 *     refuses with `rejected` when a leftover draft, bash/shell mode, or open completion menu is visible.
 * (b) Split paste -> verify -> guarded Enter (tmux backend for non-steer prompts when the input box was
 *     empty or holds freshly pasted image chips): writes text without Enter, settles, re-reads and verifies
 *     the input box holds the exact text with no popup or bash mode, then submits Enter via
 *     `pane.guarded_send_keys` pinned to the post-paste screen hash and foreground PID. Refusals return
 *     `written_not_submitted` without pressing Enter.
 * (c) Lexical pre-check (fallback when the input box cannot be recognised on any backend, on herdr-core /
 *     Rex where `agent.prompt` is atomic, and for tmux mid-turn `steer` while output is streaming): refuses
 *     prompts ending in `@word` or starting with `!` before anything is written.
 */
export function createTuiPromptSupport(
  options: TuiPromptOptions,
): Pick<HarnessAdapter, "checkPromptInput" | "submitPrompt"> {
  const defaultSettleMs = options.defaultSettleMs ?? DEFAULT_PROMPT_SETTLE_MS;

  return {
    async checkPromptInput(target, text, ctx) {
      if (ctx.signal.aborted) {
        return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }
      const usesSplitVerify = isTmuxBackendId(target.paneId) && ctx.delivery !== "steer";
      const screen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal);
      if (ctx.signal.aborted) {
        return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }
      const parsed: ParsedInputBox = screen !== null ? parseInputBox(options.harness, screen) : { kind: "unknown" };
      if (
        parsed.kind === "draft" ||
        parsed.kind === "bash_mode" ||
        parsed.kind === "completion_menu"
      ) {
        return {
          type: "rejected",
          message: formatPreSendRejection(options.label, parsed),
        };
      }
      // Catch trailing `@word` before pasting image attachments on paths that will not run split
      // post-paste verification (`!usesSplitVerify` or unrecognisable box). Skip `leading_bang`
      // because the pasted image attachment precedes `text` at position 0.
      if (text.trim() && (!usesSplitVerify || parsed.kind === "unknown")) {
        const hazard = checkLexicalPromptHazard(options.harness, text);
        if (hazard && hazard.kind === "trailing_mention") {
          return {
            type: "rejected",
            message: formatLexicalRejection(options.label, hazard),
          };
        }
      }
      return null;
    },

    async submitPrompt(target, text, ctx): Promise<PromptDelivery> {
      const isTmux = isTmuxBackendId(target.paneId);
      const isSteer = ctx.delivery === "steer";
      const hasAttachments = ctx.hasPastedAttachments === true;
      // Mid-turn `steer` runs while the TUI is actively streaming/animating spinners above the input box,
      // so full-screen-hash `pane.guarded_send_keys` causes false `screen_changed` refusals; route tmux
      // steer through (a) + (c) + `agent.prompt({ allowWorking: true })` instead.
      const usesSplitVerify = isTmux && !isSteer;

      if (ctx.signal.aborted) {
        return hasAttachments
          ? { type: "written_not_submitted", message: formatWrittenNotSubmitted("unavailable", "delivery aborted") }
          : { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
      }

      let shouldRunSplitVerify = false;

      if (hasAttachments) {
        // Images were already pasted after `checkPromptInput` ran. On non-tmux (or tmux steer), do not
        // re-reject with (c) and strand the pasted images — delegate directly to `agent.prompt`.
        if (usesSplitVerify) {
          const preScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal);
          if (ctx.signal.aborted) {
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted("unavailable", "delivery aborted"),
            };
          }
          const preParsed: ParsedInputBox =
            preScreen !== null ? parseInputBox(options.harness, preScreen) : { kind: "unknown" };
          if (preParsed.kind === "completion_menu" || preParsed.kind === "bash_mode") {
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted(preParsed.kind),
            };
          }
          // Only enter (b) when the input box is recognisable (`empty` or `draft` with image chips);
          // if `unknown`, fall through to `agent.prompt` instead of guaranteed-failing `verifyPastedInput`.
          shouldRunSplitVerify = preParsed.kind === "empty" || preParsed.kind === "draft";
        }
      } else {
        // (a) Pre-send draft / mode / popup check across all backends.
        const preScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal);
        if (ctx.signal.aborted) {
          return { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        const preParsed: ParsedInputBox =
          preScreen !== null ? parseInputBox(options.harness, preScreen) : { kind: "unknown" };
        if (
          preParsed.kind === "draft" ||
          preParsed.kind === "bash_mode" ||
          preParsed.kind === "completion_menu"
        ) {
          return {
            type: "rejected",
            message: formatPreSendRejection(options.label, preParsed),
          };
        }

        // (c) Lexical pre-check when split verification will not run (non-tmux, tmux steer, or
        //     unrecognisable input box on any backend).
        if (!usesSplitVerify || preParsed.kind === "unknown") {
          const hazard = checkLexicalPromptHazard(options.harness, text);
          if (hazard) {
            return {
              type: "rejected",
              message: formatLexicalRejection(options.label, hazard),
            };
          }
        }

        shouldRunSplitVerify = usesSplitVerify && preParsed.kind === "empty";
      }

      // (b) Split paste -> verify -> guarded Enter on tmux.
      if (shouldRunSplitVerify) {
        if (ctx.signal.aborted) {
          return hasAttachments
            ? { type: "written_not_submitted", message: formatWrittenNotSubmitted("unavailable", "delivery aborted") }
            : { type: "rejected", message: ABORTED_PRE_WRITE_MESSAGE };
        }
        try {
          await ctx.request(
            "pane.send_text",
            { pane_id: target.paneId, text, bracketed: /[\r\n]/.test(text) },
            { signal: ctx.signal },
          );
        } catch (error) {
          if (error instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(error.code)) {
            return { type: "rejected", message: error.message };
          }
          return {
            type: "uncertain",
            message: error instanceof Error ? error.message : String(error),
          };
        }

        const settleMs = ctx.promptSettleMs ?? defaultSettleMs;
        await sleepAbortable(settleMs, ctx.signal);
        if (ctx.signal.aborted) {
          return {
            type: "written_not_submitted",
            message: formatWrittenNotSubmitted("unavailable", "delivery aborted"),
          };
        }

        const postScreen = await readVisibleScreen(ctx.request, target.paneId, ctx.signal);
        if (ctx.signal.aborted) {
          return {
            type: "written_not_submitted",
            message: formatWrittenNotSubmitted("unavailable", "delivery aborted"),
          };
        }
        if (postScreen === null) {
          return {
            type: "written_not_submitted",
            message: formatWrittenNotSubmitted("unrecognised"),
          };
        }

        const check = verifyPastedInput(options.harness, postScreen, text, {
          allowLeadingAttachments: hasAttachments,
        });
        if (!check.ok) {
          return {
            type: "written_not_submitted",
            message: formatWrittenNotSubmitted(check.reason, check.detail),
          };
        }

        const expectedScreenHash = hashGuardedScreen(postScreen);
        try {
          const rawWrite = await ctx.request(
            "pane.guarded_send_keys",
            {
              pane_id: target.paneId,
              keys: ["enter"],
              expected_screen_hash: expectedScreenHash,
              expected_pid: target.pid,
              screen: { source: "visible", strip_ansi: true },
            },
            { signal: ctx.signal },
          );
          const parsedWrite = GuardedSendKeysResultSchema.safeParse(rawWrite);
          if (!parsedWrite.success) {
            return {
              type: "uncertain",
              message:
                "Prompt text was pasted but submitting Enter could not be confirmed: unexpected pane.guarded_send_keys reply",
            };
          }
          if (parsedWrite.data.type === "rejected") {
            return {
              type: "written_not_submitted",
              message: formatWrittenNotSubmitted(parsedWrite.data.code, parsedWrite.data.message),
            };
          }
          return { type: "accepted" };
        } catch (error) {
          return {
            type: "uncertain",
            message: `Prompt text was pasted but submitting Enter could not be confirmed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      // Non-tmux backends, tmux steer, or tmux fallback when the input box could not be recognised: use `agent.prompt`.
      const expectation = {
        terminalId: target.terminalId,
        sessionRef: target.ref,
        accepts: (kind: string | null | undefined) => kind === options.nativeKind,
      };
      try {
        return classifyPromptDelivery(
          await ctx.request(
            "agent.prompt",
            { target: target.paneId, text, ...(isSteer ? { allowWorking: true } : {}) },
            { signal: ctx.signal },
          ),
          undefined,
          expectation,
        );
      } catch (error) {
        return classifyPromptDelivery(undefined, error, expectation);
      }
    },
  };
}
