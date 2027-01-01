import { hashGuardedScreen } from "../../backend/guarded-write.js";
import { GuardedSendKeysResultSchema, PaneReadResultSchema, type AgentSessionRef } from "../../backend/protocol.js";
import type { BackendCapabilities, BackendRequestFn } from "../../backend/pane-backend.js";
import { stripAnsi } from "../../backend/shell-quote.js";
import { BackendError, DEFINITE_PRE_WRITE_ERRORS } from "../../backend/types.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { COMPANION_UPDATE_STEP } from "../../../shared/companion.js";
import { remoteHostOf } from "../../../shared/remote.js";
import { processInstanceId } from "../process-identity.js";
import {
  InputValidationFreezeError,
  type ConfigTarget,
  type ConfigureResult,
  type ConfigureTarget,
  type HarnessCommand,
  type HarnessConfig,
  type InputMode,
  type InputTarget,
  type InterruptResult,
  type PromptDelivery,
  type PromptDeliveryContext,
  type PromptRejection,
} from "../types.js";
import { classifyPiSlashInput, refuseUnknownPiCommand } from "./commands.js";
import { piCompanionInstalled, piCompanionInstallStatus } from "./companion-install.js";
import {
  abortPi,
  configurePi,
  inspectPiInput,
  piInputReachable,
  probePiCompanion,
  readPiConfig,
  steerPiInput,
  submitPiInput,
  type PiCompanionProbe,
  type PiInputDeps,
} from "./input.js";
import { isSamePiSessionRef } from "./session-path.js";
import { detectPiScreenDraft } from "./screen-draft.js";
import { expandPiSkill, type PiSkillDeps } from "./skill-expansion.js";
import { isPiReload, PI_RELOAD_REFUSAL, refusePiPromptTemplate } from "./unsupported-commands.js";
import { checkFallbackScreenState, hasVisiblePiPanelMarker, isPiCompactingScreen, piResendCheck, readPiVisibleScreenText } from "./fallback-screen.js";
import { hasPiPanelMarker } from "./panel-markers.js";
import { formatLexicalRejection } from "../prompt-guards.js";

export { detectPiScreenDraft };

const BACKEND_INSTANCE_PREFIX = "backend:";

/**
 * A pane whose backend declares pre-write guarded writes (`guardedWrite !== "none"`) can fall back to
 * degraded backend prompt delivery and `/reload` when the Pi input companion is not active (without
 * companion draft/dialog guards or live configure).
 */
function supportsBackendFallback(capabilities: BackendCapabilities | undefined): boolean {
  return capabilities !== undefined && capabilities.guardedWrite !== "none";
}

/**
 * A pane on another machine (`hc:<machine>/…`, `rex:<host>/…`). Its Pi companion socket, if any, lives on that machine, so a
 * local socket probe with its pid is meaningless (and could hit an unrelated local Pi); input always goes through the backend.
 */
function isRemotePane(pane: { paneId?: string; terminalId?: string } | undefined): boolean {
  return [pane?.terminalId, pane?.paneId].some((id) => id !== undefined && remoteHostOf(id) !== null);
}

function isBackendInstance(instanceId: string | undefined): boolean {
  return Boolean(instanceId?.startsWith(BACKEND_INSTANCE_PREFIX));
}

const PI_PLAIN_OR_OVERFLOW_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const PI_POPUP_OR_PANEL_BELOW_RE = /^[→›❯]|^\/[a-z0-9:_-]+\s{2,}\S|(?:enter\s+to\s+select|escape\/ctrl\+c|esc\s+to\s+cancel)/i;
const PI_TRAILING_CURSOR_RE = /[█▏▎▍▌▋▊▉\s]+$/u;
const PI_POST_ENTER_SCREEN = { source: "visible", strip_ansi: true } as const;
const PI_AUTOCOMPLETE_SETTLE_MS = 150;

interface PiTwoEnterSlashCommand {
  readonly kind: "model" | "thinking";
  readonly arg: string;
  readonly normalizedCommand: string;
}

/**
 * Pi 1.10.0 opens an argument-autocomplete popup for `/model <arg>` and `/thinking <arg>` where
 * Enter #1 only accepts the completion and leaves the command unsubmitted in the editor.
 */
function parsePiTwoEnterSlashCommand(text: string): PiTwoEnterSlashCommand | null {
  const trimmed = text.trim();
  if (/[\r\n]/.test(trimmed)) return null;
  const match = /^\/(model|thinking)\s+(.+)$/.exec(trimmed);
  if (!match) return null;
  const kind = match[1] as "model" | "thinking";
  const arg = match[2]!.trim();
  if (!arg) return null;
  return { kind, arg, normalizedCommand: `/${kind} ${arg}` };
}

/**
 * Extract the exact text sitting inside Pi's idle editor box after Enter #1, refusing whenever
 * an autocomplete popup or panel hint is still visible below the editor border.
 */
function extractPiEditorBoxForSubmit(screenText: string): { ok: true; candidates: readonly string[] } | { ok: false } {
  const rawLines = stripAnsi(screenText).split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return { ok: false };

  const tailStart = Math.max(0, rawLines.length - 25);
  const ruleIndices: number[] = [];
  for (let i = tailStart; i < rawLines.length; i++) {
    if (PI_PLAIN_OR_OVERFLOW_RULE_RE.test(rawLines[i]!.trim())) {
      ruleIndices.push(i);
    }
  }
  if (ruleIndices.length < 2) return { ok: false };
  const bottomIdx = ruleIndices[ruleIndices.length - 1]!;
  const topIdx = ruleIndices[ruleIndices.length - 2]!;
  if (bottomIdx - topIdx < 2 || bottomIdx - topIdx > 16) return { ok: false };

  const below = rawLines
    .slice(bottomIdx + 1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (below.length > 3 || below.some((line) => PI_POPUP_OR_PANEL_BELOW_RE.test(line))) {
    return { ok: false };
  }

  const nonEmpty = rawLines
    .slice(topIdx + 1, bottomIdx)
    .map((line) => line.replace(PI_TRAILING_CURSOR_RE, ""))
    .filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return { ok: false };

  if (nonEmpty.length === 1) {
    return { ok: true, candidates: [nonEmpty[0]!.trim()] };
  }
  const joinedNoSpace = nonEmpty.map((line, index) => (index === 0 ? line.trimStart() : line)).join("");
  const joinedWithSpace = nonEmpty.map((line) => line.trim()).join(" ");
  return { ok: true, candidates: [joinedNoSpace, joinedWithSpace] };
}

const PI_PANEL_OPEN_MESSAGE = "A panel or dialog is open in the terminal; close it there, then send again.";

function piPanelOpenRejection(): PromptRejection {
  return {
    type: "rejected",
    message: PI_PANEL_OPEN_MESSAGE,
    reason: "terminal_panel_open",
  };
}

const PI_RELOAD_POLL_MS = 150;
const PI_RELOAD_TIMEOUT_MS = 4000;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function reloadPiCompanion(
  target: { terminalId: string; paneId: string; pid: number; ref: AgentSessionRef | null },
  ctx: {
    request: BackendRequestFn;
    capabilities?: (paneId?: string) => BackendCapabilities;
    signal: AbortSignal;
  },
  opts?: {
    probe?: (pid: number, ref: AgentSessionRef | null, signal?: AbortSignal) => Promise<PiCompanionProbe>;
    pollMs?: number;
    timeoutMs?: number;
  },
): Promise<{ status: "reloaded" | "skipped" | "failed"; reason?: string }> {
  if (isRemotePane(target)) {
    return { status: "skipped", reason: "Remote panes cannot be reloaded locally." };
  }
  if (!supportsBackendFallback(ctx.capabilities?.(target.paneId))) {
    return { status: "skipped", reason: "This terminal backend cannot deliver /reload." };
  }
  const probeFn = opts?.probe ?? probePiCompanion;
  const initial = await probeFn(target.pid, target.ref, ctx.signal);
  if (initial.reachable) {
    if (initial.current) return { status: "reloaded" };
    if (initial.hasDraft === true) return { status: "skipped", reason: "Pi has an unsent draft in its terminal." };
    if (initial.dialogActive === true) return { status: "skipped", reason: "Pi is showing a dialog in its terminal." };
    if (initial.idle === false || initial.hasPendingMessages === true) return { status: "skipped", reason: "Pi is busy." };
    if (await hasVisiblePiPanelMarker(ctx.request, target.paneId, ctx.signal)) {
      return { status: "skipped", reason: "Pi is showing a panel in its terminal." };
    }
  } else {
    const screenCheck = await checkFallbackScreenState(ctx.request, target.paneId, ctx.signal);
    if (screenCheck === "panel") {
      return { status: "skipped", reason: "Pi is showing a panel in its terminal." };
    }
    if (screenCheck === "draft") {
      return { status: "skipped", reason: "Pi has an unsent draft in its terminal." };
    }
    if (screenCheck === "read_failed") {
      return { status: "skipped", reason: "Could not read Pi's terminal screen." };
    }
  }

  const expectation = {
    terminalId: target.terminalId,
    sessionRef: null,
    accepts: (kind: string | null | undefined) => kind === "pi",
  };
  let delivery: PromptDelivery;
  try {
    delivery = classifyPromptDelivery(
      await ctx.request(
        "agent.prompt",
        {
          target: target.paneId,
          text: "/reload",
          ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
        },
        { signal: ctx.signal, confirmBeforeResend: piResendCheck(ctx.request, target.paneId, ctx.signal, true) },
      ),
      undefined,
      expectation,
    );
  } catch (error) {
    delivery = classifyPromptDelivery(undefined, error, expectation);
  }
  if (delivery.type === "rejected") {
    return { status: "skipped", reason: delivery.message };
  }
  if (delivery.type === "written_not_submitted") {
    return { status: "failed", reason: delivery.message };
  }

  const pollMs = opts?.pollMs ?? PI_RELOAD_POLL_MS;
  const deadline = Date.now() + (opts?.timeoutMs ?? PI_RELOAD_TIMEOUT_MS);
  while (!ctx.signal.aborted) {
    const live = await probeFn(target.pid, target.ref, ctx.signal);
    if (live.current) return { status: "reloaded" };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepWithSignal(Math.min(pollMs, remaining), ctx.signal);
  }
  return { status: "failed", reason: "Sent /reload, but the companion did not connect yet." };
}

function requireRef(ref: AgentSessionRef | null): AgentSessionRef {
  if (!ref) throw new Error("Pi requires a native session ref.");
  return ref;
}

function checkPiCompanionLiveState(live: {
  idle: boolean;
  hasDraft?: boolean | null;
  dialogActive?: boolean;
  hasPendingMessages?: boolean;
}): PromptRejection | null {
  if (live.hasDraft === true) {
    return {
      type: "rejected",
      message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
    };
  }
  if (live.hasDraft !== false) {
    return {
      type: "rejected",
      message: "Pi's editor state is unavailable; the terminal draft has not been changed.",
    };
  }
  if (live.dialogActive === true) {
    return {
      type: "rejected",
      message: "Pi is showing a dialog; answer it in the terminal first.",
      reason: "terminal_panel_open",
    };
  }
  if (!live.idle || live.hasPendingMessages === true) {
    return {
      type: "rejected",
      message: "Pi is working; wait until it is idle.",
    };
  }
  return null;
}

export async function checkPiResetInput(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  { signal, request }: Pick<PromptDeliveryContext, "signal" | "request">,
  opts?: { inputDeps?: PiInputDeps },
): Promise<PromptRejection | null> {
  if (signal.aborted) {
    return { type: "rejected", message: "Command was aborted before input was sent." };
  }
  const inputDeps = opts?.inputDeps;
  if (!isRemotePane(target) && !isBackendInstance(target.instanceId) && (await piInputReachable(target.pid, inputDeps))) {
    let companionState: {
      idle: boolean;
      hasDraft?: boolean | null;
      dialogActive?: boolean;
      hasPendingMessages?: boolean;
    } | null = null;
    if (target.ref) {
      companionState = await inspectPiInput(target.pid, target.ref, signal, inputDeps).catch(() => null);
    } else {
      const probe = await probePiCompanion(target.pid, null, signal, inputDeps);
      if (probe.reachable && probe.current) {
        companionState = {
          idle: probe.idle === true,
          hasDraft: probe.hasDraft,
          dialogActive: probe.dialogActive,
          hasPendingMessages: probe.hasPendingMessages,
        };
      }
    }
    if (companionState) {
      const companionRefusal = checkPiCompanionLiveState(companionState);
      if (companionRefusal) return companionRefusal;
      if (await hasVisiblePiPanelMarker(request, target.paneId, signal)) {
        return piPanelOpenRejection();
      }
      if (signal.aborted) {
        return { type: "rejected", message: "Command was aborted before input was sent." };
      }
      return null;
    }
  }
  if (signal.aborted) {
    return { type: "rejected", message: "Command was aborted before input was sent." };
  }
  const screenCheck = await checkFallbackScreenState(request, target.paneId, signal);
  if (screenCheck === "panel") {
    return piPanelOpenRejection();
  }
  if (screenCheck === "draft") {
    return {
      type: "rejected",
      message: "Pi appears to have an unsent draft in its terminal editor. Send or clear the draft in the terminal first.",
    };
  }
  if (screenCheck === "unknown" || screenCheck === "read_failed") {
    return {
      type: "rejected",
      message: "Could not verify that Pi's terminal editor is empty; check the terminal before sending this command.",
    };
  }
  return null;
}

async function submitPiConfigureSlashCommand(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string; ref: AgentSessionRef },
  command: PiTwoEnterSlashCommand,
  signal: AbortSignal,
  inputDeps?: PiInputDeps,
): Promise<PromptDelivery> {
  if (command.kind === "thinking") {
    if (/\s/.test(command.arg)) {
      return {
        type: "rejected",
        message: `Invalid thinking level "${command.arg}". Specify a single thinking level (for example /thinking low).`,
      };
    }
    const result = await configurePi(
      target.pid,
      target.ref,
      target.instanceId,
      { thinkingLevel: command.arg.toLowerCase() },
      signal,
      inputDeps,
    );
    return result.type === "configured"
      ? { type: "accepted" }
      : {
          type: result.type,
          message: result.message,
          ...(result.type === "rejected" && result.code === "dialog_active" ? { reason: "terminal_panel_open" as const } : {}),
        };
  }

  if (/\s/.test(command.arg)) {
    return {
      type: "rejected",
      message: `Invalid model "${command.arg}". Specify provider/model (for example /model provider/model-id) without spaces.`,
    };
  }

  let resolvedModel = command.arg;
  if (!command.arg.includes("/")) {
    let config: HarnessConfig;
    try {
      config = await readPiConfig(target.pid, target.ref, target.instanceId, signal, inputDeps);
    } catch (error) {
      return {
        type: "rejected",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const matches = config.models.filter((model) => {
      if (model.id === command.arg) return true;
      const slashIdx = model.id.indexOf("/");
      return slashIdx >= 0 && model.id.slice(slashIdx + 1) === command.arg;
    });
    if (matches.length === 0) {
      return { type: "rejected", message: `Pi has no available model ${command.arg}.` };
    }
    if (matches.length > 1) {
      const shown = matches.slice(0, 4).map((model) => model.id).join(", ");
      const suffix = matches.length > 4 ? ", …" : "";
      return {
        type: "rejected",
        message: `Multiple providers offer "${command.arg}" (${shown}${suffix}). Specify provider/model (for example /model ${matches[0]!.id}).`,
      };
    }
    resolvedModel = matches[0]!.id;
  }

  const result = await configurePi(
    target.pid,
    target.ref,
    target.instanceId,
    { model: resolvedModel },
    signal,
    inputDeps,
  );
  return result.type === "configured"
    ? { type: "accepted" }
    : {
        type: result.type,
        message: result.message,
        ...(result.type === "rejected" && result.code === "dialog_active" ? { reason: "terminal_panel_open" as const } : {}),
      };
}

async function submitPiTwoEnterViaBackend(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  command: PiTwoEnterSlashCommand,
  {
    signal,
    request,
    capabilities,
    promptSettleMs,
  }: Pick<PromptDeliveryContext, "signal" | "request" | "capabilities" | "promptSettleMs">,
): Promise<PromptDelivery> {
  const firstWrite = await submitPiViaBackendPrompt(
    target,
    command.normalizedCommand,
    { signal, request, delivery: "auto" },
    target.ref,
  );
  if (firstWrite.type !== "accepted") {
    return firstWrite;
  }

  const settleMs = promptSettleMs ?? PI_AUTOCOMPLETE_SETTLE_MS;
  await sleepWithSignal(settleMs, signal);
  if (signal.aborted) {
    return {
      type: "uncertain",
      message: `Sent ${command.normalizedCommand} to Pi, but delivery was aborted before confirming execution; check the terminal.`,
    };
  }

  let postScreen: string;
  try {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(1500)]);
    const parsed = PaneReadResultSchema.safeParse(
      await request("pane.read", { pane_id: target.paneId, ...PI_POST_ENTER_SCREEN }, { signal: readSignal }),
    );
    if (!parsed.success) {
      return {
        type: "uncertain",
        message: `Sent ${command.normalizedCommand} to Pi, but could not read the terminal screen to confirm execution; check the terminal.`,
      };
    }
    postScreen = parsed.data.read.text;
  } catch {
    return {
      type: "uncertain",
      message: `Sent ${command.normalizedCommand} to Pi, but could not read the terminal screen to confirm execution; check the terminal.`,
    };
  }

  const screenState = detectPiScreenDraft(postScreen);
  if (screenState === "empty") {
    return { type: "accepted" };
  }
  if (screenState !== "draft") {
    return {
      type: "uncertain",
      message: `Sent ${command.normalizedCommand} to Pi, but could not verify whether it executed; check the terminal.`,
    };
  }

  const box = extractPiEditorBoxForSubmit(postScreen);
  if (!box.ok || !box.candidates.includes(command.normalizedCommand)) {
    return {
      type: "written_not_submitted",
      message: `${command.normalizedCommand} is sitting in Pi's terminal input, unsent — autocomplete did not match the exact command. Submit or clear it in the terminal.`,
    };
  }

  const caps = capabilities?.(target.paneId) ?? target.capabilities;
  if (caps !== undefined && caps.guardedWrite === "none") {
    return {
      type: "written_not_submitted",
      message: `${command.normalizedCommand} is sitting in Pi's terminal input, unsent — Paseo cannot send a guarded second Enter on this backend. Submit or clear it in the terminal.`,
    };
  }

  const expectedScreenHash = hashGuardedScreen(postScreen);
  try {
    const rawWrite = await request(
      "pane.guarded_send_keys",
      {
        pane_id: target.paneId,
        keys: ["enter"],
        expected_screen_hash: expectedScreenHash,
        ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
        screen: PI_POST_ENTER_SCREEN,
      },
      { signal },
    );
    const parsedWrite = GuardedSendKeysResultSchema.safeParse(rawWrite);
    if (!parsedWrite.success) {
      return {
        type: "uncertain",
        message: `${command.normalizedCommand} was typed into Pi, but confirming the second Enter failed: unexpected pane.guarded_send_keys reply. Check the terminal.`,
      };
    }
    if (parsedWrite.data.type === "rejected") {
      const detail = parsedWrite.data.message || "the terminal changed before the second Enter could be sent";
      return {
        type: "written_not_submitted",
        message: `${command.normalizedCommand} is sitting in Pi's terminal input, unsent — ${detail}. Submit or clear it in the terminal.`,
      };
    }
    return { type: "accepted" };
  } catch (error) {
    if (error instanceof BackendError && DEFINITE_PRE_WRITE_ERRORS.has(error.code)) {
      return {
        type: "written_not_submitted",
        message: `${command.normalizedCommand} is sitting in Pi's terminal input, unsent — ${error.message}. Submit or clear it in the terminal.`,
      };
    }
    return {
      type: "uncertain",
      message: `${command.normalizedCommand} was typed into Pi, but confirming the second Enter failed: ${error instanceof Error ? error.message : String(error)}. Check the terminal.`,
    };
  }
}

async function submitPiTwoEnterSlashCommand(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  command: PiTwoEnterSlashCommand,
  ctx: Pick<PromptDeliveryContext, "signal" | "request" | "capabilities" | "promptSettleMs">,
  opts?: { inputDeps?: PiInputDeps },
): Promise<PromptDelivery> {
  const inputDeps = opts?.inputDeps;
  if (
    !isRemotePane(target) &&
    !isBackendInstance(target.instanceId) &&
    target.ref !== null &&
    (await piInputReachable(target.pid, inputDeps))
  ) {
    return submitPiConfigureSlashCommand(
      { ...target, ref: target.ref },
      command,
      ctx.signal,
      inputDeps,
    );
  }
  return submitPiTwoEnterViaBackend(target, command, ctx);
}

async function submitPiViaBackendPrompt(
  target: InputTarget & { paneId: string; terminalId: string },
  text: string,
  { signal, request, delivery }: Pick<PromptDeliveryContext, "signal" | "request" | "delivery">,
  sessionRef: AgentSessionRef | null,
): Promise<PromptDelivery> {
  const expectation = {
    terminalId: target.terminalId,
    sessionRef,
    adapter: { sameSessionRef: isSamePiSessionRef },
    accepts: (kind: string | null | undefined) => kind === "pi",
  };
  try {
    return classifyPromptDelivery(
      await request(
        "agent.prompt",
        {
          target: target.paneId,
          text,
          ...(delivery === "steer" ? { allowWorking: true } : {}),
          ...(typeof target.pid === "number" && Number.isFinite(target.pid) ? { expected_pid: target.pid } : {}),
        },
        { signal, confirmBeforeResend: piResendCheck(request, target.paneId, signal, text.startsWith("/")) },
      ),
      undefined,
      expectation,
    );
  } catch (error) {
    return classifyPromptDelivery(undefined, error, expectation);
  }
}

export async function submitPiInProcessReset(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  ctx: PromptDeliveryContext,
): Promise<PromptDelivery> {
  return submitPiViaBackendPrompt(target, "/new", { signal: ctx.signal, request: ctx.request, delivery: "auto" }, null);
}

export async function inspectPiPaneInput(
  { pid, ref, pane, processIdentity, capabilities }: InputTarget,
  signal?: AbortSignal,
): Promise<{
  pid: number;
  instanceId: string;
  degraded?: { title?: string; description: string };
}> {
  const canFallback = supportsBackendFallback(capabilities);
  const isRemote = processIdentity?.remote === true || isRemotePane(pane);
  if (isRemote) {
    // Never read local /proc, ps, or local companion socket with a remote pid (#16).
    if (processIdentity) {
      if (!processIdentity.supported || !processIdentity.instanceId || processIdentity.pid !== pid) {
        throw new InputValidationFreezeError(
          "remote_unsupported",
          "Remote pane cannot be validated locally",
          processIdentity.reason ?? "Remote Pi pane cannot be validated without remote process identity",
        );
      }
      if (!canFallback) {
        throw new InputValidationFreezeError(
          "remote_unsupported",
          "Input companion unavailable",
          "Remote Pi pane requires a local input companion, which is unavailable on remote hosts",
        );
      }
      return {
        pid,
        instanceId: `${BACKEND_INSTANCE_PREFIX}${processIdentity.instanceId}`,
        degraded: {
          title: "Remote Pi uses backend input",
          description:
            "This Pi runs on another machine, so Paseo delivers prompts through the backend instead of the Pi input companion. " +
            "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo.",
        },
      };
    }
    if (!canFallback) {
      throw new InputValidationFreezeError(
        "remote_unsupported",
        "Input companion unavailable",
        "Remote Pi pane requires a local input companion, which is unavailable on remote hosts",
      );
    }
    const host = remoteHostOf(pane?.terminalId ?? "") ?? remoteHostOf(pane?.paneId ?? "");
    return {
      pid,
      instanceId: `${BACKEND_INSTANCE_PREFIX}remote:${host}:${pid}`,
      degraded: {
        title: "Remote Pi uses backend input",
        description:
          "This Pi runs on another machine, so Paseo delivers prompts through the backend instead of the Pi input companion. " +
          "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo.",
      },
    };
  }
  const localDegradedIdentity = async () => {
    const localInstanceId =
      processIdentity?.supported && !processIdentity.remote && processIdentity.instanceId && processIdentity.pid === pid
        ? processIdentity.instanceId
        : await processInstanceId(pid);
    return {
      pid,
      instanceId: `${BACKEND_INSTANCE_PREFIX}${localInstanceId}`,
      degraded: {
        title: "Pi input companion is not active (degraded fallback)",
        description:
          "This Pi process is using degraded backend keystroke delivery because the Pi input companion is not connected. " +
          "Terminal draft and dialog guards, exact Stop, and live model switching are unavailable — unsent text in Pi's terminal could be combined with prompts from Paseo. " +
          "Ensure the companion is installed, run /reload in a Pi TUI inside herdr-core, Rex, or tmux (or restart it), and reopen this chat from the Mux screen.",
      },
    };
  };
  if (canFallback && !(await piInputReachable(pid))) {
    return localDegradedIdentity();
  }
  if (!ref) {
    const probe = await probePiCompanion(pid, null, signal);
    if (probe.transientFailure) {
      throw new Error(probe.errorMessage ?? "Pi input companion probe failed transiently.");
    }
    if (!probe.reachable && canFallback) {
      // Stale unlistening socket left on disk: no live companion is listening, so degrade instead of freezing.
      return localDegradedIdentity();
    }
    if (probe.reachable && !probe.current) {
      throw new InputValidationFreezeError(
        "companion_incompatible",
        "Input companion unavailable",
        `The running Pi input companion differs from this plugin's version; this session is read-only. To update it, ${COMPANION_UPDATE_STEP}, then run /reload in Pi and reopen it from the Mux screen.`,
      );
    }
    throw new InputValidationFreezeError(
      probe.reachable ? "session_mismatch" : "companion_unavailable",
      "Input companion unavailable",
      "Pi requires a native session ref.",
    );
  }
  const { instanceId } = await inspectPiInput(pid, ref, signal);
  return { pid, instanceId };
}

/** Text Pi's editor would not take as a message: `!` runs the rest in a shell, and an unknown `/word` another command. */
function refuseTypedText(text: string, listedCommands: readonly HarnessCommand[] | undefined): PromptRejection | null {
  if (text.trimStart().startsWith("!")) {
    return { type: "rejected", message: formatLexicalRejection("Pi", { kind: "leading_bang", token: "!" }) };
  }
  return refuseUnknownPiCommand(text, listedCommands);
}

/**
 * A message sent while Pi compacts. The companion would answer "accepted" and Pi drop it: its extension API takes no
 * prompt until the compaction ends. Typed into the editor, Pi queues it and sends it afterwards.
 */
async function queueDuringCompaction(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  text: string,
  { signal, request }: Pick<PromptDeliveryContext, "signal" | "request">,
  listedCommands: readonly HarnessCommand[] | undefined,
  inputDeps: PiInputDeps | undefined,
): Promise<PromptDelivery> {
  const unsafe = refuseTypedText(text, listedCommands);
  if (unsafe) return unsafe;
  const live = await inspectPiInput(target.pid, requireRef(target.ref), signal, inputDeps);
  // Busy is expected here; a draft, an unreadable editor or a dialog still refuses.
  const refusal = checkPiCompanionLiveState({ ...live, idle: true, hasPendingMessages: false });
  if (refusal) return refusal;
  return submitPiViaBackendPrompt(target, text, { signal, request, delivery: "steer" }, target.ref);
}

export async function submitPiPrompt(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  text: string,
  { signal, request, delivery, capabilities, promptSettleMs, cwd, listedCommands }: PromptDeliveryContext,
  opts?: { inputDeps?: PiInputDeps; skillDeps?: PiSkillDeps; companionInstalled?: () => Promise<boolean> },
): Promise<PromptDelivery> {
  const inputDeps = opts?.inputDeps;
  const slashEffect = classifyPiSlashInput(text);
  if (
    isPiReload(text) &&
    !isRemotePane(target) &&
    ((await piInputReachable(target.pid, inputDeps)) || (await (opts?.companionInstalled ?? piCompanionInstalled)()))
  ) {
    return PI_RELOAD_REFUSAL;
  }
  if (slashEffect === "local" || slashEffect === "session") {
    const preCheck = await checkPiResetInput(target, { signal, request }, opts);
    if (preCheck) return preCheck;
    if (slashEffect === "local") {
      const twoEnter = parsePiTwoEnterSlashCommand(text);
      if (twoEnter) {
        return submitPiTwoEnterSlashCommand(
          target,
          twoEnter,
          { signal, request, capabilities, promptSettleMs },
          opts,
        );
      }
    }
    return submitPiViaBackendPrompt(
      target,
      text,
      { signal, request, delivery: "auto" },
      slashEffect === "session" ? null : target.ref,
    );
  }
  const canFallback = supportsBackendFallback(capabilities?.(target.paneId) ?? target.capabilities);
  if (
    isBackendInstance(target.instanceId) ||
    (canFallback && (isRemotePane(target) || !(await piInputReachable(target.pid, inputDeps))))
  ) {
    const unsafe = refuseTypedText(text, listedCommands);
    if (unsafe) return unsafe;
    const screenCheck = await checkFallbackScreenState(request, target.paneId, signal);
    if (screenCheck === "panel") {
      return piPanelOpenRejection();
    }
    if (screenCheck === "draft") {
      return {
        type: "rejected",
        message:
          "Pi appears to have an unsent draft in its terminal editor (degraded backend fallback without the Pi input companion). " +
          "Send or clear the draft in the terminal, or reload Pi with the input companion so Paseo can protect drafts automatically.",
      };
    }
    if (screenCheck === "read_failed") {
      return {
        type: "rejected",
        message: "Could not read Pi's terminal screen; input was not sent.",
      };
    }
    return submitPiViaBackendPrompt(target, text, { signal, request, delivery }, target.ref);
  }
  const template = isRemotePane(target) ? null : await refusePiPromptTemplate(text, listedCommands, cwd);
  if (template) return template;
  // Only here: Pi expands a typed `/skill:` itself, and a remote pane's files are not on this machine. Before the panel
  // check, which stays next to the write.
  const sent = isRemotePane(target) ? text : await expandPiSkill(text, { pid: target.pid, ref: target.ref, cwd, listedCommands }, opts?.skillDeps);
  if (typeof sent !== "string") return sent;
  const screen = await readPiVisibleScreenText(request, target.paneId, signal);
  if (screen !== null && hasPiPanelMarker(screen)) {
    return piPanelOpenRejection();
  }
  if (signal.aborted) {
    return { type: "rejected", message: "Prompt delivery was aborted before input was sent." };
  }
  if (delivery === "steer") {
    if (screen !== null && !isRemotePane(target) && isPiCompactingScreen(screen)) {
      return queueDuringCompaction(target, text, { signal, request }, listedCommands, inputDeps);
    }
    return steerPiInput(target.pid, requireRef(target.ref), target.instanceId, sent, signal, inputDeps);
  }
  return submitPiInput(target.pid, requireRef(target.ref), target.instanceId, sent, signal, inputDeps);
}

export async function interruptPi(
  { pid, ref, instanceId }: InputTarget & { instanceId: string },
  signal?: AbortSignal,
): Promise<InterruptResult> {
  if (isBackendInstance(instanceId)) {
    return { type: "fallback", keys: ["esc"] };
  }
  return abortPi(pid, requireRef(ref), instanceId, signal);
}

export function readPiPaneConfig(
  { pid, ref, instanceId }: ConfigTarget,
  signal?: AbortSignal,
): Promise<HarnessConfig> {
  if (isBackendInstance(instanceId)) {
    return Promise.reject(new Error("Pi input companion is not active for this process (degraded backend fallback)."));
  }
  return readPiConfig(pid, ref, instanceId, signal);
}

export async function configurePiPane(
  { pid, ref, instanceId }: ConfigureTarget,
  changes: { model?: string; thinkingLevel?: string },
  signal?: AbortSignal,
): Promise<ConfigureResult> {
  if (!ref) {
    return { type: "rejected", code: "disconnected", message: "The native process identity could not be validated" };
  }
  if (isBackendInstance(instanceId)) {
    const installed = await piCompanionInstallStatus().then((status) => status.state === "current", () => false);
    return {
      type: "rejected",
      code: "companion_unavailable",
      message: installed
        ? "The Pi input companion is installed but not active for this Pi process (degraded backend fallback). Run /reload in Pi (or restart Pi in a herdr-core, Rex, or tmux pane with HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE set), then reopen this chat from the Mux screen to change model or thinking level."
        : "Changing model or thinking level requires the Pi input companion (currently in degraded backend fallback). Install or update it from Enable input (or ⋯) on the Pi row on the Mux screen or in Settings → Plugins → Mux → Pi input companion, run /reload in a Pi TUI started inside herdr-core, Rex, or tmux (HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE), then reopen this chat from the Mux screen.",
    };
  }
  return configurePi(pid, ref, instanceId, changes, signal);
}

export async function piInputMode(
  pid: number,
  pane?: { paneId: string; terminalId: string; capabilities?: BackendCapabilities },
): Promise<InputMode | null> {
  // Remote: the local daemon can't see the remote companion, and local remedies (install, /reload) can't change it.
  if (isRemotePane(pane)) return null;
  if (await piInputReachable(pid)) return "companion";
  if (supportsBackendFallback(pane?.capabilities)) return "degraded";
  return "readonly";
}

/**
 * A chat bound via degraded backend fallback (`backend:...`) can never match a live companion socket:
 * `validateAgent` / `validateOnOpen` will always freeze it with `input_identity_changed`.
 * Returns `true` for all other modes so transient probe failures never drop a live binding.
 */
export function isPiOccupantInputModeCompatible(instanceId: string, inputMode: InputMode): boolean {
  return !(isBackendInstance(instanceId) && inputMode === "companion");
}
