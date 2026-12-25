import { NATIVE_DEFAULT_MODEL } from "../../../shared/model.js";
import { sleep } from "../../backend/async.js";
import { PaneReadResultSchema } from "../../backend/protocol.js";
import type { processInstanceId } from "../process-identity.js";
import { createTuiConfigureSupport, DEFAULT_CONFIGURE_POLL_MS, DEFAULT_CONFIGURE_TIMEOUT_MS } from "../tui-configure.js";
import {
  navigateAndConfirmMenu, sendGuardedApprovalKeys, verifyLiveApprovalProcessIdentity, type GuardedKeyWriteAttempt,
} from "../tui-menu-nav.js";
import type {
  ConfigureContext, ConfigureResult, ConfigureTarget, HarnessAdapter, PromptDeliveryContext, ResolveResult,
} from "../types.js";
import {
  findClaudePickerRow, isClaudeModelSwitchConfirmation, lastClaudeModelNoticeOnScreen, parseClaudeModelPicker,
  type ClaudeModelPicker, type ClaudeModelPickerRow,
} from "./model-picker.js";
import { isSafeClaudeModelId } from "./models.js";
import { hasClaudePanelMarker } from "./panel-markers.js";

type UncertainResult = Extract<ConfigureResult, { type: "uncertain" }>;

interface ClaudeConfigureBaseline {
  readonly chainLength: number;
  /** Model the transcript and the screen already named, so an old record is never taken for this switch. */
  readonly recordedModel: string | undefined;
  readonly noticedModel: string | null;
  /** The row `s` was pressed on. */
  picked?: { readonly modelId: string; readonly effort: string | null };
}

export interface ClaudeConfigureOptions {
  readonly readProcessInstanceId?: typeof processInstanceId;
}

/** How long, and in how many equal reads in a row, to wait for the startup logo animation to end before typing. */
const STILL_SCREEN_TIMEOUT_MS = 4_000;
const STILL_SCREEN_READS = 4;

/**
 * Before anything is typed, wait until the screen holds still. Typing `/model` opens the completion popup, and on tmux a
 * logo that still moves above it reads as a running turn, which would leave `/model` unsent. On timeout the guarded
 * prompt path decides as usual.
 */
async function waitForStillScreen(paneId: string, ctx: PromptDeliveryContext): Promise<void> {
  const deadline = Date.now() + STILL_SCREEN_TIMEOUT_MS;
  let previous: string | null = null;
  for (let equal = 1; equal < STILL_SCREEN_READS && Date.now() < deadline && !ctx.signal.aborted; ) {
    const screen = await readScreen(ctx.request, paneId, ctx.signal).catch(() => null);
    equal = screen !== null && screen === previous ? equal + 1 : 1;
    previous = screen;
    if (equal < STILL_SCREEN_READS) await sleep(ctx.promptSettleMs ?? DEFAULT_CONFIGURE_POLL_MS, ctx.signal);
  }
}

async function readScreen(request: ConfigureContext["request"], paneId: string, signal: AbortSignal): Promise<string> {
  const raw = await request("pane.read", { pane_id: paneId, source: "visible", strip_ansi: true }, { signal });
  return PaneReadResultSchema.parse(raw).read.text;
}

const CONFIRMATION_MESSAGE =
  "Claude Code asks you to confirm in the terminal: this conversation is still cached for the current model, so the next reply would be slower and use more tokens. Nothing is changed until you answer there.";

/** Nothing was selected in the picker, so the model cannot have changed. */
const notChanged = (message: string, panelOpen: boolean): UncertainResult => ({
  type: "uncertain",
  message,
  refused: true,
  ...(panelOpen ? { overlayReason: "terminal_panel_open" as const } : {}),
});

/**
 * Session-only model switch for Claude Code: submit `/model`, move the picker's cursor to the requested row with guarded
 * single arrow keys, and press `s` ("use this session only"). `/model <name>` and Enter are never used here, because
 * both save the model as the user's default. Effort stays terminal-only.
 */
export function createClaudeConfigureSupport(
  submitPrompt: HarnessAdapter["submitPrompt"],
  options: ClaudeConfigureOptions = {},
): Pick<HarnessAdapter, "configureCapabilities" | "configure"> {
  return createTuiConfigureSupport<ClaudeConfigureBaseline>({
    harness: "claude",
    label: "Claude Code",
    // Claude Code keeps a session's model across `/clear`, so nothing is typed after a reset.
    capabilities: { model: true, thinking: false, syncAfterReset: false },
    submitPrompt: async (target, text, ctx) => {
      await waitForStillScreen(target.paneId, ctx);
      return submitPrompt(target, text, ctx);
    },
    detectPanelMarker: hasClaudePanelMarker,

    validateAndBuild(changes, ctx) {
      if (changes.thinkingLevel !== undefined) {
        return { ok: false, code: "unsupported", message: "The thinking level of a running terminal session can only be changed in the terminal" };
      }
      const model = changes.model ?? "";
      if (model === NATIVE_DEFAULT_MODEL || !isSafeClaudeModelId(model)) {
        return { ok: false, code: "invalid_model", message: "Choose a valid Claude Code model; nothing was changed" };
      }
      if (/^opusplan\b/i.test(model)) {
        return { ok: false, code: "unsupported", message: "Opus Plan can only be chosen in the terminal; nothing was changed" };
      }
      if (![...ctx.models.map((m) => m.id), ...ctx.catalogModelIds].includes(model)) {
        return { ok: false, code: "unknown_model", message: `Model "${model}" is not in the current Claude Code catalog; nothing was changed` };
      }
      return { ok: true, command: "/model" };
    },

    async captureBaseline(_target, _changes, ctx, preScreen) {
      return {
        chainLength: ctx.snapshot?.chainIds.length ?? 0,
        recordedModel: ctx.snapshot?.model,
        noticedModel: lastClaudeModelNoticeOnScreen(preScreen),
      };
    },

    completeInPicker: (baseline, target, changes, ctx, signal) =>
      pickForSession(baseline, target, changes.model ?? "", ctx, signal, options),

    async checkEvidence(baseline, live) {
      const picked = baseline.picked;
      if (!picked) return { status: "pending" };
      const recorded =
        picked.modelId !== baseline.recordedModel &&
        live.snapshot?.model === picked.modelId &&
        live.snapshot.chainIds.length > baseline.chainLength;
      const noticed =
        picked.modelId !== baseline.noticedModel &&
        live.boxIdle && live.screen !== null &&
        lastClaudeModelNoticeOnScreen(live.screen) === picked.modelId;
      return recorded || noticed
        ? { status: "confirmed", model: picked.modelId, thinkingLevel: picked.effort }
        : { status: "pending" };
    },
  });
}

async function pickForSession(
  baseline: ClaudeConfigureBaseline,
  target: ConfigureTarget,
  requested: string,
  ctx: ConfigureContext,
  signal: AbortSignal,
  options: ClaudeConfigureOptions,
): Promise<ConfigureResult | null> {
  const pollMs = Math.max(10, ctx.configurePollMs ?? DEFAULT_CONFIGURE_POLL_MS);
  const maxPolls = Math.ceil((ctx.configureTimeoutMs ?? DEFAULT_CONFIGURE_TIMEOUT_MS) / pollMs) + 1;
  const readPane = () => readScreen(ctx.request, ctx.paneId, signal);
  /** Poll until `accept` holds; `null` when it never did. An unreadable screen is just another poll. */
  const waitForScreen = async (accept: (screen: string) => boolean): Promise<string | null> => {
    for (let poll = 0; poll < maxPolls && !signal.aborted; poll++) {
      const screen = await readPane().catch(() => null);
      if (screen !== null && accept(screen)) return screen;
      await sleep(pollMs, signal).catch(() => undefined);
    }
    return null;
  };

  let previous: string | null = null;
  const opened = await waitForScreen((screen) => {
    const settled = screen === previous && parseClaudeModelPicker(screen) !== null;
    previous = screen;
    return settled;
  });
  const picker = opened !== null ? parseClaudeModelPicker(opened) : null;
  if (opened === null || !picker) {
    return notChanged(
      "Claude Code did not show a model list that Mux can use safely (it needs Claude Code 2.1.332 or later, the default `s` key and a terminal tall enough for the whole list); nothing was changed.",
      true,
    );
  }

  let selectAttempted = false;
  const onUncertain = (_reason: string, message: string): ResolveResult => ({ type: "uncertain", message });
  const onPreWriteReject = (code: string, message: string): ResolveResult => ({ type: "rejected", code, message });
  const send = async (keys: readonly string[], screenSnapshot: string, postWrite = false): Promise<GuardedKeyWriteAttempt> => {
    const attempt = await sendGuardedApprovalKeys({
      request: ctx.request, paneId: ctx.paneId, expectedPid: target.pid, keys, screenSnapshot, signal, postWrite,
      onUncertain, onPreWriteReject,
      preWriteMessages: { screenChanged: "The terminal screen changed before a key could be sent." },
    });
    if (keys[0] === "s") selectAttempted = true;
    return attempt;
  };
  const identity = {
    paneId: ctx.paneId, terminalId: ctx.terminalId, request: ctx.request, signal,
    // Only the PID and instance id are read; a session without a reference yet has an empty one.
    target: { pid: target.pid, instanceId: target.instanceId, ref: target.ref ?? { kind: "id" as const, value: "" } },
    ...(options.readProcessInstanceId ? { readProcessInstanceId: options.readProcessInstanceId } : {}),
  };
  const verified = await verifyLiveApprovalProcessIdentity(identity);
  if (!verified.ok) return notChanged(`${verified.message} The model list is still open in the terminal; nothing was changed.`, true);

  /** One guarded Esc on the untouched list ("Kept model as …"). */
  const closeList = async (): Promise<boolean> =>
    (await send(["esc"], opened)).ok && (await waitForScreen((screen) => !hasClaudePanelMarker(screen))) !== null;

  const targetIndex = findClaudePickerRow(picker, requested);
  const row = picker.rows[targetIndex];
  if (!row?.modelId) {
    const closed = await closeList();
    return notChanged(`Claude Code does not offer "${requested}" in its model list; nothing was changed.`, !closed);
  }
  if (row.current) {
    if (!(await closeList())) return notChanged("Claude Code already uses this model, but its model list is still open in the terminal.", true);
    return { type: "configured", config: { model: row.modelId, thinkingLevel: picker.effort, models: [] } };
  }

  const sameRow = (a: ClaudeModelPickerRow, b: ClaudeModelPickerRow): boolean => a.name === b.name && a.modelId === b.modelId;
  const sameList = (next: ClaudeModelPicker | null): next is ClaudeModelPicker =>
    next !== null && next.rows.length === picker.rows.length && next.rows.every((r, i) => sameRow(r, picker.rows[i]!));
  const moved = await navigateAndConfirmMenu<ClaudeModelPicker | null, ClaudeModelPickerRow>({
    ...identity,
    initialScreenText: opened,
    initialDialog: picker,
    confirmKeys: ["s"],
    sleep: (ms, abort) => sleep(ms, abort),
    readScreen: readPane,
    parseScreen: parseClaudeModelPicker,
    matchTarget: (live) =>
      sameList(live)
        ? { ok: true, target: row, targetIndex, currentIndex: live.cursor, options: live.rows, highlighted: live.rows[live.cursor]! }
        : { ok: false, code: "dialog_changed", reason: "list_changed", message: "Claude Code's model list changed; check the terminal." },
    checkStepScreen: ({ nextDialog, expectedNextIdx, fromIdx }) => {
      if (!sameList(nextDialog)) return { status: "failed", reason: "list_changed", message: "Claude Code's model list changed; check the terminal." };
      if (nextDialog.cursor === expectedNextIdx) return { status: "settled", currentIndex: expectedNextIdx, options: nextDialog.rows };
      if (nextDialog.cursor === fromIdx) return { status: "pending" };
      return { status: "failed", reason: "cursor_jumped", message: "The cursor in Claude Code's model list moved unexpectedly; check the terminal." };
    },
    sameItem: sameRow,
    isStillActive: () => !signal.aborted,
    clearIfActive: () => undefined,
    // The picker is not an approval, so there is no `blocked` status to wait for: the list itself is re-read each step.
    verifyLiveBlocked: async () => ({ ok: true }),
    sendGuardedKeys: send,
    onPreWriteReject,
    onUncertain,
    messages: {
      cancelled: "The model switch was interrupted; check the terminal.",
      cancelledAfterMove: "The model switch was interrupted; check the terminal.",
      superseded: "The model switch was interrupted; check the terminal.",
      supersededAfterMove: "The model switch was interrupted; check the terminal.",
    },
  });
  if (!moved.ok) {
    const message = moved.response.type === "resolved" ? "Check the terminal." : moved.response.message;
    // Until `s` is tried, only the cursor can have moved.
    return selectAttempted
      ? { type: "uncertain", message, overlayReason: "terminal_panel_open" }
      : notChanged(`${message} The model was not changed.`, true);
  }

  baseline.picked = { modelId: row.modelId, effort: moved.live?.effort ?? null };
  const after = await waitForScreen((screen) => isClaudeModelSwitchConfirmation(screen) || parseClaudeModelPicker(screen) === null);
  return after !== null && isClaudeModelSwitchConfirmation(after) ? notChanged(CONFIRMATION_MESSAGE, false) : null;
}
