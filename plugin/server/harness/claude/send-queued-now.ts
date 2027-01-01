import { sleep } from "../../backend/async.js";
import { hashGuardedScreen } from "../../backend/guarded-write.js";
import {
  AgentInfoSchema, GuardedSendKeysResultSchema, PaneReadResultSchema, type PaneProcessInfo,
} from "../../backend/protocol.js";
import { stripAnsi } from "../../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../../log.js";
import { isPlainShellForeground } from "../../shell.js";
import { parsePreSendInput } from "../prompt-guard-observe.js";
import type { QueuedInputCounters, QueueSendContext, QueueSendResult, QueueSendSupport } from "../queue-types.js";
import { hasApprovalDialogOnScreen } from "../tui-approval-dialog.js";
import { verifyLiveApprovalProcessIdentity } from "../tui-menu-nav.js";
import { showsClaudeSendNowHint } from "./queued-input.js";

const log = createLogger("session");

/**
 * One write with both keys: every backend delivers them in one command. Verified under both default hints on tmux, Rex and
 * herdr-core (2.1.353). No Enter, so it cannot run a command or approve anything; with an idle input box it would submit
 * a draft, which is why the box must be empty.
 */
export const SEND_NOW_KEYS: readonly string[] = ["ctrl+x", "ctrl+s"];
const STYLED = { source: "visible", strip_ansi: false } as const;
const PLAIN = { source: "visible", strip_ansi: true } as const;
const DEFAULT_CONFIRM_MS = 5_000;
const DEFAULT_POLL_MS = 150;
/** How long a box whose style could not be read is looked at again before any key. A waiting Stop waits this long too. */
const DEFAULT_RECHECK_MS = 1_200;

const CHECK_TERMINAL = "Claude Code did not confirm that it sent the queued messages. Check the terminal.";
const refused = (reason: string): QueueSendResult => ({ type: "refused", reason });

/** `unconfirmed`: nothing proves the text in the box is a draft or a hint, so a later look may tell. */
interface Refusal {
  readonly reason: string;
  readonly unconfirmed?: true;
}
type Look = { readonly screen: string; readonly queue: QueuedInputCounters } | Refusal;

export interface ClaudeSendNowOptions {
  readonly isOccupant: (info: PaneProcessInfo) => boolean;
  readonly detectPanelMarker: (screenText: string) => boolean;
  readonly confirmMs?: number;
  readonly pollMs?: number;
  readonly recheckMs?: number;
}

export function createClaudeSendNowSupport(options: ClaudeSendNowOptions): Required<QueueSendSupport> {
  async function readScreen(ctx: QueueSendContext, form: typeof STYLED | typeof PLAIN): Promise<string> {
    const raw = await ctx.request("pane.read", { pane_id: ctx.paneId, ...form }, { signal: ctx.signal });
    return PaneReadResultSchema.parse(raw).read.text;
  }

  /** `null` when the bound local Claude Code process is working in the foreground. */
  async function checkProcess(ctx: QueueSendContext): Promise<Refusal | null> {
    const reply = (await ctx.request("agent.get", { target: ctx.paneId }, { signal: ctx.signal })) as { agent?: unknown } | null;
    if (AgentInfoSchema.parse(reply?.agent).agent_status !== "working") return { reason: "Claude Code is not working right now." };
    const identity = await verifyLiveApprovalProcessIdentity({
      paneId: ctx.paneId, terminalId: ctx.terminalId, target: ctx.target, request: ctx.request, signal: ctx.signal,
    });
    if (!identity.ok) return { reason: identity.message };
    if (identity.isRemote) return { reason: "Send now works only for local terminal panes." };
    if (isPlainShellForeground(identity.procInfo) || !options.isOccupant(identity.procInfo)) {
      return { reason: "The foreground process in the terminal changed." };
    }
    return null;
  }

  /** The screen offers send-now above an empty input box. Returns the unstyled screen the write is guarded by. */
  async function checkScreen(ctx: QueueSendContext): Promise<{ screen: string } | Refusal> {
    const styled = await readScreen(ctx, STYLED);
    const box = await parsePreSendInput(styled, {
      harness: "claude", paneId: ctx.paneId, capabilities: ctx.capabilities, request: ctx.request, signal: ctx.signal,
      detectPanelMarker: options.detectPanelMarker, refuseUnstyledText: true, steer: false, drawnCursor: true,
    });
    if (box.parsed.kind !== "empty") {
      const reason = "The terminal does not show an empty input box.";
      return box.unverified ? { reason, unconfirmed: true } : { reason };
    }
    // Read last: this is the frame the guard compares, so it must pass every screen check itself.
    const screen = await readScreen(ctx, PLAIN);
    const plain = stripAnsi(screen);
    if (hasApprovalDialogOnScreen(plain) || options.detectPanelMarker(plain)) {
      return { reason: "A dialog or panel is open in the terminal." };
    }
    if (!showsClaudeSendNowHint(plain)) return { reason: "The terminal does not offer to send the queued messages." };
    return { screen };
  }

  async function readQueue(ctx: QueueSendContext): Promise<QueuedInputCounters | null> {
    const snapshot = await ctx.readTranscript();
    return snapshot && !snapshot.unreadable ? snapshot.queuedInput ?? null : null;
  }

  /** One complete check of everything that can change, ending with the screen the write is guarded by. */
  async function look(ctx: QueueSendContext): Promise<Look> {
    const wrongProcess = await checkProcess(ctx);
    if (wrongProcess) return wrongProcess;
    const queue = await readQueue(ctx);
    if (!queue || queue.pending === 0) return { reason: "Claude Code's transcript shows no queued message." };
    const checked = await checkScreen(ctx);
    return "screen" in checked ? { screen: checked.screen, queue } : checked;
  }

  /**
   * One styled look can miss while Claude Code redraws (herdr-core), leaving its own hint unconfirmed. Only then the whole
   * check is repeated, for at most `recheckMs`. No key is sent here.
   */
  async function lookUntilConfirmed(ctx: QueueSendContext): Promise<Look> {
    let result = await look(ctx);
    if (!("unconfirmed" in result)) return result;
    const recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const deadline = Date.now() + recheckMs;
    // Also cuts short a backend request that would outlast the bound.
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(recheckMs)]);
    while ("unconfirmed" in result && !ctx.blocked() && !signal.aborted && Date.now() + pollMs < deadline) {
      await sleep(pollMs, signal);
      try {
        result = await look({ ...ctx, signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
    return result;
  }

  /** `dequeue` records, or a queue that emptied by the turn taking it in. Never a recall. */
  async function confirm(ctx: QueueSendContext, before: QueuedInputCounters): Promise<boolean> {
    const deadline = Date.now() + (options.confirmMs ?? DEFAULT_CONFIRM_MS);
    for (;;) {
      const now = await readQueue(ctx).catch(() => null);
      if (now) {
        if (now.withdrawn !== before.withdrawn) return false;
        if (now.dequeued > before.dequeued || now.pending === 0) return true;
      }
      if (Date.now() >= deadline || ctx.signal.aborted) return false;
      await sleep(options.pollMs ?? DEFAULT_POLL_MS, ctx.signal);
    }
  }

  return {
    async sendQueuedNow(ctx) {
      let before: QueuedInputCounters;
      let screen: string;
      try {
        const result = await lookUntilConfirmed(ctx);
        // Asked with no wait before the write: a Stop or a card may have arrived during the checks.
        const blocked = ctx.blocked();
        if (blocked !== null) return refused(blocked);
        if ("reason" in result) return refused(result.reason);
        ({ screen, queue: before } = result);
      } catch (error) {
        log.warn("send_now_check_failed", { paneId: ctx.paneId, backendErrorCode: extractErrorCode(error) });
        return refused("The terminal could not be checked.");
      }
      // From here a key may have been written: no retry and no further key, only reading.
      try {
        const raw = await ctx.request(
          "pane.guarded_send_keys",
          {
            pane_id: ctx.paneId, keys: [...SEND_NOW_KEYS], expected_pid: ctx.target.pid,
            expected_screen_hash: hashGuardedScreen(screen, "composer"), screen: PLAIN, screen_hash_mode: "composer",
          },
          { signal: ctx.signal },
        );
        const result = GuardedSendKeysResultSchema.safeParse(raw);
        if (result.success && result.data.type === "rejected") return refused("The terminal changed. Try again.");
      } catch (error) {
        log.warn("send_now_write_uncertain", { paneId: ctx.paneId, backendErrorCode: extractErrorCode(error) });
      }
      ctx.onWritten();
      return (await confirm(ctx, before)) ? { type: "sent" } : { type: "uncertain", reason: CHECK_TERMINAL };
    },
  };
}
