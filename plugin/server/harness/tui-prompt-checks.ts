import { sleep } from "../backend/async.js";
import type { BackendRequestFn } from "../backend/pane-backend.js";
import {
  AgentInfoResultSchema,
  PaneProcessInfoResultSchema,
  PaneReadResultSchema,
} from "../backend/protocol.js";
import { stripAnsi } from "../backend/shell-quote.js";
import { createLogger, extractErrorCode } from "../log.js";
import { formatWrittenNotSubmitted, type GuardedPromptHarnessId } from "./prompt-guards.js";
import type { InputTarget, PromptDelivery } from "./types.js";

const log = createLogger("prompt");

export type ScreenReadPhase = "check_input" | "pre_send" | "pre_send_attachments" | "post_paste" | "overlay_check";

export async function readVisibleScreen(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
  plain: boolean,
  meta: { phase: ScreenReadPhase; adapter: string },
): Promise<string | null> {
  try {
    const raw = await request(
      "pane.read",
      { pane_id: paneId, source: "visible", strip_ansi: plain },
      { signal },
    );
    const parsed = PaneReadResultSchema.safeParse(raw);
    if (!parsed.success) {
      log.warn("screen_read_failed", {
        phase: meta.phase,
        paneId,
        adapter: meta.adapter,
        reason: "schema_invalid",
      });
      return null;
    }
    return parsed.data.read.text;
  } catch (err) {
    log.warn("screen_read_failed", {
      phase: meta.phase,
      paneId,
      adapter: meta.adapter,
      backendErrorCode: extractErrorCode(err),
    });
    return null;
  }
}

/** True when a styled read and a plain one show the same text, row for row. */
export function sameRows(styled: string, plain: string): boolean {
  const rows = (text: string) => text.split(/\r\n?|\n/).map((row) => row.trimEnd()).join("\n").trimEnd();
  return rows(stripAnsi(styled)) === rows(plain);
}

/** A counter that ticks once a second repaints within this: a screen that stays the same for so long is not ticking. */
const NEXT_REPAINT_WAIT_MS = 1_200;
const NEXT_REPAINT_POLL_MS = 50;

/**
 * After guarded `Enter` was refused because the screen changed (no key written): wait for its next change, so that the
 * pass started then has as long as possible before the one after. A pass that takes much of a second would otherwise
 * keep straddling the ticks of a counter on screen (Claude Code's `◎ /goal active (Ns)`). Reads only, and never past
 * `until`, not even for a read that hangs; a screen that does not change, or cannot be read, ends the wait.
 */
export async function waitForNextRepaint(
  request: BackendRequestFn,
  paneId: string,
  signal: AbortSignal,
  adapter: string,
  until: number,
): Promise<void> {
  const end = Math.min(until, Date.now() + NEXT_REPAINT_WAIT_MS);
  const read = () => readVisibleScreen(request, paneId, signal, true, { phase: "post_paste", adapter });
  const watch = async () => {
    const refused = await read();
    while (refused !== null && !signal.aborted && Date.now() < end) {
      await sleep(NEXT_REPAINT_POLL_MS, signal);
      if ((await read()) !== refused) return;
    }
  };
  await Promise.race([watch(), sleep(end - Date.now(), signal)]);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why the pre-write occupant check refused to write: `process_changed` when the foreground process is no longer `target.pid`. */
export type OccupantCheckFailure = { readonly code: "process_changed" | "unavailable"; readonly message: string };

/** Whether the agent is idle with an artifact to review (`review_pending`); a failed read counts as no. */
export async function isReviewPending(request: BackendRequestFn, paneId: string, signal: AbortSignal): Promise<boolean> {
  try {
    const parsed = AgentInfoResultSchema.safeParse(await request("agent.get", { target: paneId }, { signal }));
    return parsed.success && parsed.data.agent.review_pending === true;
  } catch {
    return false;
  }
}

/**
 * Re-verifies the bound occupant immediately before writing text on ANSI-capable split-verify backends (both
 * the split path and the `agent.prompt` fallback used for steer / unrecognised boxes): the pane must still host
 * a ready (not `launch_pending`), unblocked agent of `nativeKind`, and its foreground process group must still
 * be `target.pid`. Reads only; never writes. Any failure to verify counts as unsafe.
 *
 * With `checkProcess` the PID is read here (live `pane.process_info`); the `agent.prompt` fallback skips that read and
 * passes `expected_pid` instead, so the backend checks the PID inside the same call that writes.
 */
export async function verifyOccupantBeforeWrite(
  request: BackendRequestFn,
  target: InputTarget & { paneId: string },
  options: { readonly harness: GuardedPromptHarnessId; readonly label: string; readonly nativeKind: string },
  signal: AbortSignal,
  checkProcess: boolean,
  refuseWorking = false,
): Promise<OccupantCheckFailure | null> {
  let rawAgent: unknown;
  try {
    rawAgent = await request("agent.get", { target: target.paneId }, { signal });
  } catch (error) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      backendErrorCode: extractErrorCode(error),
    });
    return { code: "unavailable", message: `Could not verify ${options.label} in the terminal before writing: ${errorText(error)}` };
  }
  const parsedAgent = AgentInfoResultSchema.safeParse(rawAgent);
  if (!parsedAgent.success) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      reason: "schema_invalid",
    });
    return {
      code: "unavailable",
      message: `Could not verify ${options.label} in the terminal before writing: unexpected agent.get reply`,
    };
  }
  const agent = parsedAgent.data.agent;
  if (agent.launch_pending || !agent.agent) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      reason: agent.launch_pending ? "launch_pending" : "not_occupant",
    });
    return { code: "unavailable", message: `${options.label} is not ready for input yet` };
  }
  if (agent.agent !== options.nativeKind) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      reason: "not_occupant",
    });
    return { code: "process_changed", message: `The terminal no longer runs ${options.label}` };
  }
  if (agent.agent_status === "blocked") {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      reason: "agent_blocked",
    });
    return { code: "unavailable", message: `${options.label} is waiting for approval in the terminal` };
  }
  if (refuseWorking && agent.agent_status === "working") {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "agent_get",
      reason: "agent_busy",
    });
    return { code: "unavailable", message: `${options.label} is already working` };
  }
  if (!checkProcess) return null;

  let rawProcess: unknown;
  try {
    rawProcess = await request("pane.process_info", { pane_id: target.paneId }, { signal });
  } catch (error) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "process_info",
      backendErrorCode: extractErrorCode(error),
    });
    return { code: "unavailable", message: `Could not verify the terminal process before writing: ${errorText(error)}` };
  }
  const parsedProcess = PaneProcessInfoResultSchema.safeParse(rawProcess);
  if (!parsedProcess.success) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "process_info",
      reason: "schema_invalid",
    });
    return {
      code: "unavailable",
      message: "Could not verify the terminal process before writing: unexpected pane.process_info reply",
    };
  }
  if (parsedProcess.data.process_info.foreground_unknown) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "process_info",
      reason: "foreground_unknown",
    });
    return { code: "unavailable", message: "Could not verify the terminal process before writing" };
  }
  if (parsedProcess.data.process_info.foreground_process_group_id !== target.pid) {
    log.warn("occupant_check_failed", {
      paneId: target.paneId,
      adapter: options.harness,
      phase: "process_info",
      reason: "pid_mismatch",
    });
    return { code: "process_changed", message: "The foreground process in the terminal changed" };
  }
  return null;
}

/** A failed occupant check: nothing of the text was written (`written_not_submitted` when images already were). */
export function refuseOccupant(failure: OccupantCheckFailure, hasAttachments: boolean): PromptDelivery {
  return hasAttachments
    ? { type: "written_not_submitted", message: formatWrittenNotSubmitted(failure.code, failure.message, "images") }
    : { type: "rejected", message: `${failure.message}; input was not sent` };
}
