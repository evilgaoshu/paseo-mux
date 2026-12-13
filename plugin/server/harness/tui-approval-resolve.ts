import { hashGuardedScreen } from "../backend/guarded-write.js";
import { liveForegroundPids } from "../backend/hook-store.js";
import {
  AgentInfoSchema,
  GuardedSendKeysResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
  type GuardedSendKeysResult,
} from "../backend/protocol.js";
import type { ApprovalHarnessId } from "./approval-options.js";
import {
  computeAllowScope,
  findNavigableWorkspaceTrustTarget,
  isConfirmableOnceOption,
  isWorkspaceTrustOption,
  parseDialog,
  type DialogTruncationReason,
  type ParsedDialog,
} from "./tui-approval-dialog.js";
import {
  matchesHookCommandOnScreen,
  type HookApprovalDetailLookupResult,
  type TuiApprovalHookDetailSource,
} from "./tui-approval-hook.js";
import type {
  ApprovalAllowScope,
  ApprovalContext,
  ApprovalOptionScope,
  ConfigTarget,
  Decision,
  DecisionRecord,
  PendingApproval,
  ResolveResult,
} from "./types.js";

const MAX_RETAINED_OUTCOMES = 32;
/** Poll intervals while verifying that arrow navigation moved the cursor to the workspace-trust option. */
const WORKSPACE_TRUST_NAV_SETTLE_DELAYS_MS = [80, 120, 200, 300] as const;

export interface ActiveHookDetail {
  readonly recordId: string;
  readonly command: string;
}

export interface ActiveTuiApproval {
  /** Identity of the dialog the card describes (`null` while only an unrecognised frame was seen). */
  key: string | null;
  /** True when the dialog shown on this card was cut off on screen or truncated to fit the card. */
  truncated: boolean;
  truncationReason?: DialogTruncationReason;
  /** Non-null when this card's displayed command was sourced from a verified hook record. */
  hookDetail: ActiveHookDetail | null;
  pending: PendingApproval;
}

export interface SessionApprovalState {
  nextId: number;
  seq: number;
  active: ActiveTuiApproval | null;
  lastResolvedKey: string | null;
  lastResolvedFingerprint: string | null;
  unrecognizedPolls: number;
  outcomes: DecisionRecord[];
}

export interface TuiApprovalResolveConfig {
  readonly label: string;
  readonly harness?: ApprovalHarnessId;
  readonly approveKeys: readonly string[];
  readonly denyKeys: readonly string[];
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly hookDetailSource?: TuiApprovalHookDetailSource;
}

function parseAgentInfo(raw: unknown) {
  if (!raw || typeof raw !== "object") return null;
  const candidate = (raw as { agent?: unknown }).agent;
  const parsed = AgentInfoSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export async function readVisibleScreen(ctx: ApprovalContext, paneId: string, signal?: AbortSignal): Promise<string> {
  const raw = await ctx.pane!.request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: true }, { signal });
  const parsed = PaneReadResultSchema.safeParse(raw);
  if (!parsed.success) throw new Error("unexpected pane.read reply");
  return parsed.data.read.text;
}

export async function resolveTuiApproval(
  config: TuiApprovalResolveConfig,
  state: SessionApprovalState,
  target: ConfigTarget,
  id: string,
  decision: Decision,
  ctx: ApprovalContext,
  signal?: AbortSignal,
): Promise<ResolveResult> {
  const isStillActive = () => state.active?.pending.id === id;
  const clearIfActive = () => {
    if (state.active?.pending.id === id) state.active = null;
  };
  const notPending = (): ResolveResult => ({
    type: "rejected",
    code: "not_pending",
    message: "This approval request is no longer active.",
    ...(state.active?.pending.supersedes === id ? { superseded: true } : {}),
  });
  const active = state.active;
  if (!active || active.pending.id !== id) {
    return notPending();
  }
  if (decision.type !== "allow" && decision.type !== "deny") {
    return { type: "rejected", code: "invalid_decision", message: "Only Allow and Deny are supported for terminal approvals." };
  }
  const paneId = ctx.pane.paneId();
  if (!paneId) {
    return { type: "rejected", code: "unavailable", message: "The terminal pane is no longer available." };
  }

  // Live pre-write safety check #1: confirm the agent is STILL blocked before sending any key.
  let liveAgent;
  try {
    liveAgent = parseAgentInfo(await ctx.pane.request("agent.get", { target: paneId }, { signal }));
  } catch (error) {
    return {
      type: "rejected",
      code: "unavailable",
      message: `Could not verify live terminal status before sending key: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isStillActive()) return notPending();
  if (!liveAgent) {
    return { type: "rejected", code: "unavailable", message: "Could not verify live agent status before sending key." };
  }
  if (liveAgent.agent_status !== "blocked") {
    clearIfActive();
    return {
      type: "rejected",
      code: "already_resolved",
      message: "The agent is no longer waiting for approval.",
    };
  }

  // Live pre-write safety check #2: confirm the foreground process group PID still matches `target.pid`.
  let procInfo;
  try {
    procInfo = PaneProcessInfoResultSchema.parse(
      await ctx.pane.request("pane.process_info", { pane_id: paneId }, { signal }),
    ).process_info;
  } catch (error) {
    return {
      type: "rejected",
      code: "unavailable",
      message: `Could not verify terminal process identity: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isStillActive()) return notPending();
  if (procInfo.foreground_unknown) {
    return {
      type: "rejected",
      code: "unavailable",
      message: "Could not verify terminal process identity.",
    };
  }
  if (procInfo.foreground_process_group_id !== target.pid) {
    clearIfActive();
    return {
      type: "rejected",
      code: "identity_mismatch",
      message: "The foreground process in the terminal changed.",
    };
  }

  // Live pre-write safety check #3: the dialog on screen must be the one the card showed.
  let liveScreenText: string;
  let live: ParsedDialog;
  try {
    liveScreenText = await readVisibleScreen(ctx, paneId, signal);
    live = parseDialog(liveScreenText, config.label, config.harness);
  } catch (error) {
    return {
      type: "rejected",
      code: "unavailable",
      message: `Could not read the terminal before sending key: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isStillActive()) return notPending();
  // When both keys are null, Deny intentionally skips a `fingerprint` check: `fingerprint` hashes the
  // preview (which shifts across spinner redraws, causing false rejections), and sending Esc is fail-safe.
  // Allow is never permitted on a blind card (`active.key === null`), regardless of what is now on screen.
  const sameDialog = active.key !== null ? live.key === active.key : live.key === null;
  if (!sameDialog || (decision.type === "allow" && active.key === null)) {
    clearIfActive();
    return {
      type: "rejected",
      code: "dialog_changed",
      message: "The terminal now shows a different request; review the new card or decide in the terminal.",
    };
  }

  // Live pre-write safety check #3b: never Allow a dialog whose content was cut off on screen
  // or truncated to fit the card — zero keys are sent; Deny (Esc) remains fail-safe.
  if (decision.type === "allow" && (active.truncated || live.truncated)) {
    const truncationReason = live.truncationReason ?? active.truncationReason;
    return {
      type: "rejected",
      code: "truncated_dialog",
      message:
        truncationReason === "card_truncated"
          ? "This approval request was truncated on the card; inspect the full request and decide in the terminal."
          : "Part of this approval dialog is cut off in the terminal; inspect the full request and decide in the terminal.",
    };
  }

  // Live pre-write safety check #3c: for any card backed by hook detail, re-verify right before sending
  // keys that the exact same single unhandled valid hook record still exists and still matches the live screen.
  if (decision.type === "allow" && active.hookDetail !== null) {
    const livePids = liveForegroundPids(procInfo);
    if (!config.hookDetailSource || !livePids) {
      clearIfActive();
      return {
        type: "rejected",
        code: "dialog_changed",
        message: "Could not re-verify the pending hook record against the live terminal prompt; decide in the terminal.",
      };
    }
    let liveHook: HookApprovalDetailLookupResult;
    try {
      liveHook = await config.hookDetailSource.readPendingCommand({
        paneId,
        terminalId: ctx.pane.terminalId,
        target,
        livePids,
        ...(ctx.host ? { host: ctx.host } : {}),
        signal,
      });
    } catch {
      clearIfActive();
      return {
        type: "rejected",
        code: "dialog_changed",
        message: "Could not re-verify the pending hook record against the live terminal prompt; decide in the terminal.",
      };
    }
    if (!isStillActive()) return notPending();
    const hookStillValid =
      liveHook.status === "matched" &&
      liveHook.detail.recordId === active.hookDetail.recordId &&
      liveHook.detail.command === active.hookDetail.command &&
      matchesHookCommandOnScreen(live, liveHook.detail.command);
    if (!hookStillValid) {
      clearIfActive();
      return {
        type: "rejected",
        code: "dialog_changed",
        message: "The pending hook record no longer matches the live terminal prompt; review the updated card or decide in the terminal.",
      };
    }
  }

  const sendGuardedKeys = async (
    keysToSend: readonly string[],
    screenSnapshot: string,
  ): Promise<{ ok: true; result: Extract<GuardedSendKeysResult, { type: "ok" }> } | { ok: false; response: ResolveResult }> => {
    if (!isStillActive()) return { ok: false, response: notPending() };
    const expectedScreenHash = hashGuardedScreen(screenSnapshot, "approval_dialog");
    let writeResult: GuardedSendKeysResult;
    try {
      const raw = await ctx.pane.request(
        "pane.guarded_send_keys",
        {
          pane_id: paneId,
          keys: keysToSend,
          expected_screen_hash: expectedScreenHash,
          expected_pid: target.pid,
          screen: { source: "visible", strip_ansi: true },
          screen_hash_mode: "approval_dialog",
        },
        { signal },
      );
      const parsed = GuardedSendKeysResultSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          response: {
            type: "uncertain",
            message: "Unexpected pane.guarded_send_keys reply.",
          },
        };
      }
      writeResult = parsed.data;
    } catch (error) {
      return {
        ok: false,
        response: {
          type: "uncertain",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    if (writeResult.type === "rejected") {
      if (writeResult.code === "screen_changed") {
        clearIfActive();
        return {
          ok: false,
          response: {
            type: "rejected",
            code: "dialog_changed",
            mode: writeResult.mode,
            message: "The terminal screen changed before the key could be sent; review the new card or decide in the terminal.",
          },
        };
      }
      if (writeResult.code === "process_changed") {
        clearIfActive();
        return {
          ok: false,
          response: {
            type: "rejected",
            code: "identity_mismatch",
            mode: writeResult.mode,
            message: writeResult.message || "The foreground process in the terminal changed.",
          },
        };
      }
      return {
        ok: false,
        response: {
          type: "rejected",
          code: "unavailable",
          mode: writeResult.mode,
          message: writeResult.message || "Could not verify the terminal before sending key.",
        },
      };
    }
    return { ok: true, result: writeResult };
  };

  // Live pre-write safety check #4: Allow must match the scope advertised on the card (`"once"` vs `"trust"`)
  // before sending ANY key (including arrow keys in workspace-trust navigation).
  if (decision.type === "allow") {
    const cardScope: ApprovalAllowScope = active.pending.allowScope ?? "none";
    const liveScope = computeAllowScope(live);

    if (cardScope === "none") {
      if (active.key === null || liveScope !== "none") {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal now shows a different request; review the new card or decide in the terminal.",
        };
      }
      return {
        type: "rejected",
        code: "unsafe_selection",
        message: "This prompt cannot be allowed from Paseo; decide in the terminal.",
      };
    }

    if (cardScope === "once") {
      if (liveScope === "trust") {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal options changed; review the new card or decide in the terminal.",
        };
      }
      const selected = live.highlightedOption;
      if (!selected) {
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: "Could not see which option is selected in the terminal; decide in the terminal.",
        };
      }
      if (isWorkspaceTrustOption(selected)) {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal options changed; review the new card or decide in the terminal.",
        };
      }
      if (selected.scope === "session" || selected.scope === "persistent") {
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: `The terminal has "${selected.label.slice(0, 80)}" (${selected.scope}, read-only on mobile) selected, not a one-time allow; decide in the terminal.`,
        };
      }
      if (!isConfirmableOnceOption(selected)) {
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: `The terminal has "${selected.label.slice(0, 80)}" selected, not a one-time yes; decide in the terminal.`,
        };
      }
    } else {
      // cardScope === "trust"
      if (liveScope === "once") {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal options changed; review the new card or decide in the terminal.",
        };
      }
      const selected = live.highlightedOption;
      if (!selected) {
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: "Could not see which option is selected in the terminal; decide in the terminal.",
        };
      }
      if (isConfirmableOnceOption(selected)) {
        clearIfActive();
        return {
          type: "rejected",
          code: "dialog_changed",
          message: "The terminal options changed; review the new card or decide in the terminal.",
        };
      }
      // The one persistent answer mobile may confirm: "yes" on a workspace-trust dialog (an agent launched from
      // Paseo can be stuck on it at startup). The card labels it persistent; the label must be the exact trust answer.
      const workspaceTrust = isWorkspaceTrustOption(selected);
      const navTarget = !workspaceTrust ? findNavigableWorkspaceTrustTarget(live.options, selected) : null;
      if (!workspaceTrust && !navTarget) {
        if (selected.scope === "session" || selected.scope === "persistent") {
          return {
            type: "rejected",
            code: "unsafe_selection",
            message: `The terminal has "${selected.label.slice(0, 80)}" (${selected.scope}, read-only on mobile) selected, not a workspace-trust option; decide in the terminal.`,
          };
        }
        return {
          type: "rejected",
          code: "unsafe_selection",
          message: `The terminal has "${selected.label.slice(0, 80)}" selected, not a workspace-trust option; decide in the terminal.`,
        };
      }
      if (navTarget) {
        // Two-step verified navigation: send only the arrow key(s) first, re-read the screen to prove the
        // cursor actually landed on the workspace-trust option, and only then confirm with Enter.
        // Never combine arrow + Enter in one write (e.g. Claude Code can drop early Down keys on render,
        // which would confirm "No, exit" and terminate the session).
        const navWrite = await sendGuardedKeys(navTarget.navKeys, liveScreenText);
        if (!navWrite.ok) return navWrite.response;

        let settled = false;
        for (const delayMs of WORKSPACE_TRUST_NAV_SETTLE_DELAYS_MS) {
          try {
            await config.sleep(delayMs, signal);
          } catch {
            return {
              type: "rejected",
              code: "unavailable",
              message: "Approval was cancelled before confirming.",
            };
          }
          if (signal?.aborted) {
            return {
              type: "rejected",
              code: "unavailable",
              message: "Approval was cancelled before confirming.",
            };
          }
          let nextScreenText: string;
          try {
            nextScreenText = await readVisibleScreen(ctx, paneId, signal);
          } catch (error) {
            return {
              type: "rejected",
              code: "unavailable",
              message: `Could not verify terminal selection after moving cursor: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
          if (!isStillActive()) return notPending();
          const nextLive = parseDialog(nextScreenText, config.label, config.harness);
          if (nextLive.key !== active.key || nextLive.truncated) {
            clearIfActive();
            return {
              type: "rejected",
              code: "dialog_changed",
              message: "The terminal now shows a different request; review the new card or decide in the terminal.",
            };
          }
          const nextSelected = nextLive.highlightedOption;
          if (nextSelected && isWorkspaceTrustOption(nextSelected) && nextSelected.label === navTarget.target.label) {
            liveScreenText = nextScreenText;
            live = nextLive;
            settled = true;
            break;
          }
          if (nextSelected && nextSelected.label !== selected.label) {
            return {
              type: "rejected",
              code: "unsafe_selection",
              message: `The terminal moved to "${nextSelected.label.slice(0, 80)}" instead of "${navTarget.target.label.slice(0, 80)}"; decide in the terminal.`,
            };
          }
        }
        if (!settled) {
          return {
            type: "rejected",
            code: "unsafe_selection",
            message: `Could not move the terminal selection to "${navTarget.target.label.slice(0, 80)}"; decide in the terminal.`,
          };
        }
      }
    }
  }

  const keys = decision.type === "allow" ? config.approveKeys : config.denyKeys;
  const write = await sendGuardedKeys(keys, liveScreenText);
  if (!write.ok) return write.response;
  const writeResult = write.result;

  let optionLabel: string | undefined;
  let optionScope: ApprovalOptionScope | undefined;
  let note: string | undefined;
  if (decision.type === "allow") {
    optionLabel = live.highlightedOption!.label;
    optionScope = live.highlightedOption!.scope ?? "once";
  } else {
    const denyOpt =
      live.highlightedOption?.scope === "deny"
        ? live.highlightedOption
        : live.options.find((opt) => opt.scope === "deny");
    optionScope = "deny";
    if (denyOpt) optionLabel = denyOpt.label;
    const trimmedFeedback = decision.feedback?.trim();
    if (trimmedFeedback) {
      note = `Deny feedback (not sent to terminal): ${trimmedFeedback}`;
    }
  }

  const outcome: DecisionRecord = {
    seq: ++state.seq,
    id,
    kind: "tool",
    outcome: decision.type === "allow" ? "approved" : "denied",
    source: "paseo",
    transport: "screen",
    ...(optionLabel ? { optionLabel } : {}),
    ...(optionScope ? { optionScope } : {}),
    ...(note ? { note } : {}),
    at: new Date().toISOString(),
  };
  state.outcomes.push(outcome);
  if (state.outcomes.length > MAX_RETAINED_OUTCOMES) {
    state.outcomes.splice(0, state.outcomes.length - MAX_RETAINED_OUTCOMES);
  }
  state.lastResolvedKey = live.key;
  state.lastResolvedFingerprint = live.fingerprint;
  state.unrecognizedPolls = 0;
  clearIfActive();
  return { type: "resolved", outcome, mode: writeResult.mode };
}
