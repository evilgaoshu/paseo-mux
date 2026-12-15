import { PaneReadResultSchema, type AgentSessionRef } from "../../backend/protocol.js";
import type { BackendCapabilities, BackendRequestFn } from "../../backend/pane-backend.js";
import { classifyPromptDelivery } from "../../prompt.js";
import { COMPANION_INSTALL_STEP } from "../../../shared/companion.js";
import { remoteHostOf } from "../../../shared/remote.js";
import { processInstanceId } from "../process-identity.js";
import {
  InputValidationFreezeError,
  type ConfigTarget,
  type ConfigureResult,
  type HarnessConfig,
  type InputMode,
  type InputTarget,
  type InterruptResult,
  type PromptDelivery,
  type PromptDeliveryContext,
} from "../types.js";
import { classifyPiSlashInput } from "./commands.js";
import { piCompanionInstallStatus } from "./companion-install.js";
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
} from "./input.js";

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

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "");
}

const PI_EDITOR_RULE_RE = /^[─━═]{8,}$|^[─━═]{3,}\s*[↑↓]\s*\d+\s*more\s*[─━═]{3,}$/;
const CURSOR_ONLY_RE = /^[█▏▎▍▌▋▊▉\s]*$/;
const EMPTY_PROMPT_RE = /^(?:pi>|[❯›>])\s*[█▏▎▍▌▋▊▉\s]*$/;
const DRAFT_PROMPT_RE = /^(?:pi>|[❯›])\s+\S/;

/**
 * Best-effort draft check over a visible Pi TUI screen when running in degraded backend fallback
 * (without the Pi input companion). Returns `"draft"` when unsent text is visible in Pi's editor
 * box or prompt line, `"empty"` when the editor box is clearly empty, or `"unknown"` otherwise.
 */
export function detectPiScreenDraft(screenText: string): "draft" | "empty" | "unknown" {
  const rawLines = stripAnsi(screenText).split(/\r?\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1]!.trim() === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) return "unknown";

  const tailStart = Math.max(0, rawLines.length - 25);
  const ruleIndices: number[] = [];
  for (let i = tailStart; i < rawLines.length; i++) {
    if (PI_EDITOR_RULE_RE.test(rawLines[i]!.trim())) {
      ruleIndices.push(i);
    }
  }
  if (ruleIndices.length >= 2) {
    const bottomIdx = ruleIndices[ruleIndices.length - 1]!;
    const topIdx = ruleIndices[ruleIndices.length - 2]!;
    // No limit on lines below the box: Pi draws slash/@file autocomplete under the editor, above the footer.
    if (bottomIdx - topIdx >= 2 && bottomIdx - topIdx <= 16) {
      const interior = rawLines.slice(topIdx + 1, bottomIdx);
      const hasDraft = interior.some((line) => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !CURSOR_ONLY_RE.test(trimmed) && !EMPTY_PROMPT_RE.test(trimmed);
      });
      return hasDraft ? "draft" : "empty";
    }
  }

  const lastLine = rawLines[rawLines.length - 1]!.trim();
  if (DRAFT_PROMPT_RE.test(lastLine)) return "draft";
  if (EMPTY_PROMPT_RE.test(lastLine)) return "empty";
  return "unknown";
}

async function checkFallbackScreenDraft(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
): Promise<"draft" | "empty" | "unknown"> {
  if (signal.aborted) return "unknown";
  try {
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
    const parsed = PaneReadResultSchema.safeParse(
      await request("pane.read", { pane_id: paneId, source: "visible", lines: 25, strip_ansi: true }, { signal: readSignal }),
    );
    if (!parsed.success) return "unknown";
    return detectPiScreenDraft(parsed.data.read.text);
  } catch {
    return "unknown";
  }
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
  } else {
    const draftCheck = await checkFallbackScreenDraft(ctx.request, target.paneId, ctx.signal);
    if (draftCheck === "draft") {
      return { status: "skipped", reason: "Pi has an unsent draft in its terminal." };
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
        { signal: ctx.signal },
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

export async function checkPiResetInput(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  { signal, request }: PromptDeliveryContext,
): Promise<{ type: "rejected"; message: string } | null> {
  if (!isRemotePane(target) && target.ref && (await piInputReachable(target.pid))) {
    const live = await inspectPiInput(target.pid, target.ref, signal).catch(() => null);
    if (live) {
      if (live.hasDraft === true) {
        return {
          type: "rejected",
          message: "Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed.",
        };
      }
      if (live.dialogActive === true) {
        return {
          type: "rejected",
          message: "Pi is showing a dialog; answer it in the terminal first.",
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
  }
  const draftCheck = await checkFallbackScreenDraft(request, target.paneId, signal);
  if (draftCheck === "draft") {
    return {
      type: "rejected",
      message: "Pi appears to have an unsent draft in its terminal editor. Send or clear the draft in the terminal first.",
    };
  }
  return null;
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
        { signal },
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
        `The running Pi input companion differs from this plugin's version; this session is read-only. To update it, ${COMPANION_INSTALL_STEP}, then run /reload in Pi and reopen it from the Mux screen.`,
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

export async function submitPiPrompt(
  target: InputTarget & { instanceId: string; paneId: string; terminalId: string },
  text: string,
  { signal, request, delivery, capabilities }: PromptDeliveryContext,
): Promise<PromptDelivery> {
  const slashEffect = classifyPiSlashInput(text);
  if (slashEffect === "local" || slashEffect === "session") {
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
    (canFallback && (isRemotePane(target) || !(await piInputReachable(target.pid))))
  ) {
    const draftCheck = await checkFallbackScreenDraft(request, target.paneId, signal);
    if (draftCheck === "draft") {
      return {
        type: "rejected",
        message:
          "Pi appears to have an unsent draft in its terminal editor (degraded backend fallback without the Pi input companion). " +
          "Send or clear the draft in the terminal, or reload Pi with the input companion so Paseo can protect drafts automatically.",
      };
    }
    return submitPiViaBackendPrompt(target, text, { signal, request, delivery }, target.ref);
  }
  if (delivery === "steer") {
    return steerPiInput(target.pid, requireRef(target.ref), target.instanceId, text, signal);
  }
  return submitPiInput(target.pid, requireRef(target.ref), target.instanceId, text, signal);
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
  { pid, ref, instanceId }: ConfigTarget,
  changes: { model?: string; thinkingLevel?: string },
  signal?: AbortSignal,
): Promise<ConfigureResult> {
  if (isBackendInstance(instanceId)) {
    const installed = await piCompanionInstallStatus().then((status) => status.state === "current", () => false);
    return {
      type: "rejected",
      code: "companion_unavailable",
      message: installed
        ? "The Pi input companion is installed but not active for this Pi process (degraded backend fallback). Run /reload in Pi (or restart Pi in a herdr-core, Rex, or tmux pane with HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE set), then reopen this chat from the Mux screen to change model or thinking level."
        : "Changing model or thinking level requires the Pi input companion (currently in degraded backend fallback). Install or update it via the Mux screen or Settings → Plugins → Mux, run /reload in a Pi TUI started inside herdr-core, Rex, or tmux (HC_TERMINAL_ID, REX_BLOCK, or TMUX_PANE), then reopen this chat from the Mux screen.",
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
