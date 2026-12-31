import type { SendKeysOptions, SendTextOptions, StartAgentParams } from "../backend/pane-backend.js";
import {
  BackendError,
  isAbortError,
  rethrowAsPreWrite,
  toPreWriteBackendError,
  type AgentPromptParams,
  type RequestOptions,
} from "../backend/types.js";
import type { AgentInfo, AgentInfoResult, AgentPromptedResult, PaneReadResult } from "../backend/protocol.js";
import type { AgentProbeTable } from "../backend/agent-probes.js";
import { assertAgentStillRunsUnderScript, type LaunchScriptDeps } from "../backend/launch-script.js";
import { sightCodexDialog } from "../backend/codex-floating-dialog.js";
import { detectBlockedPromptBeforeEnter } from "../backend/screen-blocked.js";
import {
  DISALLOWED_CONTROL_CHAR_RE,
  mapAgentExecutable,
  posixSingleQuote,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { isPlainShellForeground, isShellProcess } from "../shell.js";
import { detectTmuxAgentKind, type TmuxStateTracker } from "./detect.js";
import { parseTmuxPaneId, toTmuxPaneId, toTmuxTabId, toTmuxWorkspaceId } from "./ids.js";
import type { TmuxProcessInspector } from "./process.js";
import { isNoServerError, safeRawListPanes, tmuxPaneWriteBlockReason, type TmuxExecFn } from "./exec.js";
import type { TmuxLayout } from "./layout.js";
import { isAgentUnderShellWrapper, type TmuxLiveProcess, type TmuxPaneProcesses } from "./pane-process.js";
import type { TmuxSnapshotStore } from "./snapshot.js";

function mapKeyToTmux(key: string): string {
  const trimmed = key.trim();
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "esc":
    case "escape":
      return "Escape";
    case "enter":
    case "return":
      return "Enter";
    case "tab":
      return "Tab";
    case "shift+tab":
      return "BTab";
    case "space":
      return "Space";
    case "backspace":
      return "BSpace";
    case "delete":
    case "del":
      return "DC";
    case "up":
      return "Up";
    case "down":
      return "Down";
    case "left":
      return "Left";
    case "right":
      return "Right";
    case "home":
      return "Home";
    case "end":
      return "End";
    case "pageup":
    case "pgup":
      return "PPage";
    case "pagedown":
    case "pgdn":
      return "NPage";
    case "minus":
      return "-";
    case "plus":
      return "+";
  }
  const ctrlMatch = /^(?:ctrl|control)\+(.+)$/i.exec(trimmed);
  if (ctrlMatch) return `C-${ctrlMatch[1]}`;
  const altMatch = /^(?:alt|meta)\+(.+)$/i.exec(trimmed);
  if (altMatch) return `M-${altMatch[1]}`;
  if (/^f([1-9]|1[0-2])$/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

export interface TmuxPaneIoDeps {
  execTmux: TmuxExecFn;
  /**
   * Best-effort `delete-buffer` cleanup callback (independent of the client dispose signal, bounded by its own
   * short timeout). Defaults to running `deleteTmuxBuffer` via `execTmux`.
   */
  deleteBuffer?: (bufName: string) => Promise<void>;
  tracker: TmuxStateTracker;
  snapshots: TmuxSnapshotStore;
  layout: TmuxLayout;
  processes: TmuxPaneProcesses;
  inspectProcess: TmuxProcessInspector;
  getProbes: () => AgentProbeTable;
  launchScript?: LaunchScriptDeps;
  promptEnterDelayMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const NEW_PANE_SHELL_READY_TIMEOUT_MS = 2_000;
const NEW_PANE_SHELL_POLL_MS = 50;
const NEW_PANE_SHELL_MAX_ATTEMPTS = Math.ceil(NEW_PANE_SHELL_READY_TIMEOUT_MS / NEW_PANE_SHELL_POLL_MS);
/**
 * Text payloads up to this UTF-8 byte length go as a positional argument (`set-buffer` or `send-keys -l`);
 * larger payloads stream over stdin via `load-buffer -b <name> -` so they never hit tmux's 16 KiB `imsg`
 * command ceiling (`command too long`) or Linux's 128 KiB per-argument `MAX_ARG_STRLEN` (`E2BIG`).
 */
export const TMUX_ARGV_TEXT_MAX_BYTES = 8 * 1024;
/** Short bounded timeout for best-effort `delete-buffer` cleanup after a failed, aborted, or disposed paste. */
export const TMUX_BUFFER_CLEANUP_TIMEOUT_MS = 1_500;

/**
 * Best-effort `tmux delete-buffer -b <name>` bounded by its own short timeout and fresh `AbortController`
 * (independent of the client lifecycle signal) so a buffer staged right before `dispose()` is still removed
 * without hanging or leaving a subprocess behind.
 */
export async function deleteTmuxBuffer(
  execTmux: TmuxExecFn,
  bufName: string,
  timeoutMs = TMUX_BUFFER_CLEANUP_TIMEOUT_MS,
): Promise<void> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });
  try {
    await Promise.race([
      execTmux(["delete-buffer", "-b", bufName], { signal: ac.signal, timeoutMs }).then(
        () => undefined,
        () => undefined,
      ),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** `verifyLive` re-checks the live foreground on the reads `expectedPid` already makes before the first byte. */
type TmuxSendTextOptions = SendTextOptions & { verifyLive?: (live: TmuxLiveProcess) => void };

/** Pane reads and writes: screen capture, keys, text, agent launch, prompt delivery and renaming. */
export class TmuxPaneIo {
  private readonly execTmux: TmuxExecFn;
  private readonly deleteBuffer: (bufName: string) => Promise<void>;
  private readonly tracker: TmuxStateTracker;
  private readonly snapshots: TmuxSnapshotStore;
  private readonly layout: TmuxLayout;
  private readonly processes: TmuxPaneProcesses;
  private readonly inspectProcess: TmuxProcessInspector;
  private readonly getProbes: () => AgentProbeTable;
  private readonly launchScript?: LaunchScriptDeps;
  private readonly promptEnterDelayMs: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private bufferSeq = 0;

  constructor(deps: TmuxPaneIoDeps) {
    this.execTmux = deps.execTmux;
    this.deleteBuffer = deps.deleteBuffer ?? ((bufName) => deleteTmuxBuffer(deps.execTmux, bufName));
    this.tracker = deps.tracker;
    this.snapshots = deps.snapshots;
    this.layout = deps.layout;
    this.processes = deps.processes;
    this.inspectProcess = deps.inspectProcess;
    this.getProbes = deps.getProbes;
    this.launchScript = deps.launchScript;
    this.promptEnterDelayMs = deps.promptEnterDelayMs;
    this.sleep = deps.sleep;
  }

  async renameAgent(
    target: string,
    name: string | null,
    options: RequestOptions = {},
  ): Promise<AgentInfoResult> {
    const found = await this.snapshots.getAgent(target, options);
    if (!found) throw new BackendError("agent_not_found", `tmux agent not found: ${target}`);
    const rawPane = parseTmuxPaneId(found.pane_id);
    if (!rawPane) throw new BackendError("agent_not_found", `invalid tmux pane: ${found.pane_id}`);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", name ?? ""], { signal: options.signal });
    this.tracker.setName(found.pane_id, name);
    this.snapshots.invalidate();
    return {
      type: "agent_info",
      agent: { ...found, name, revision: found.revision + 1 },
    };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const args = ["capture-pane", "-p", ...(params.stripAnsi === false ? ["-e"] : []), "-t", rawPane];
    if (params.source === "recent" || params.source === "recent-unwrapped") {
      const lineCount = Math.max(1, Math.min(params.lines ?? 80, 2000));
      args.push("-S", `-${lineCount}`);
      if (params.source === "recent-unwrapped") args.push("-J");
    }
    try {
      const { stdout } = await this.execTmux(args, { signal: options.signal });
      const text = params.stripAnsi === false ? stdout : stripAnsi(stdout);
      const nsPaneId = toTmuxPaneId(rawPane);
      if (!params.source || params.source === "visible") {
        this.tracker.observeVisiblePanel(nsPaneId, text, this.getProbes());
      }
      return { type: "pane_read", read: { pane_id: nsPaneId, text } };
    } catch (error) {
      if (isNoServerError(error)) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
      throw error;
    }
  }

  async paneSendKeys(
    paneId: string,
    keys: readonly string[],
    options: SendKeysOptions = {},
  ): Promise<{ type: "ok" }> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`, { preWrite: true });
    if (options.checkWritable || options.expectedPid !== undefined || options.confirmBeforeWrite) {
      try {
        if (options.expectedPid !== undefined) {
          const live = await this.processes.getLiveProcess(paneId, options);
          if (options.checkWritable) {
            const blockReason = tmuxPaneWriteBlockReason(toTmuxPaneId(rawPane), {
              paneInMode: live.paneInMode,
              paneDead: live.paneDead,
            });
            if (blockReason) {
              throw new BackendError("agent_not_ready", blockReason, { preWrite: true });
            }
          }
          if (live.proc.foreground_unknown) {
            throw new BackendError("unavailable", `Could not verify the foreground process for tmux pane ${paneId}`, {
              preWrite: true,
            });
          }
          if (live.proc.foreground_process_group_id !== options.expectedPid) {
            throw new BackendError("process_changed", "The foreground process in the terminal changed", {
              preWrite: true,
            });
          }
          await assertAgentStillRunsUnderScript(live.proc, this.getProbes(), this.launchScript);
        } else if (options.checkWritable) {
          await this.assertPaneWritable(paneId, rawPane, options);
        }
        await options.confirmBeforeWrite?.();
      } catch (error) {
        if (isAbortError(error)) throw error;
        throw toPreWriteBackendError(error, "Could not verify tmux pane before sending keys");
      }
    }
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapKeyToTmux);
    await this.execTmux(["send-keys", "-t", rawPane, "--", ...mapped], { signal: options.signal });
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  private async assertPaneWritable(
    paneId: string,
    rawPane: string,
    options: TmuxSendTextOptions,
  ): Promise<void> {
    if (options.expectedPid !== undefined) {
      const live = await this.processes.getLiveProcess(paneId, options);
      const { proc, paneInMode, paneDead } = live;
      const blockReason = tmuxPaneWriteBlockReason(toTmuxPaneId(rawPane), { paneInMode, paneDead });
      if (blockReason) {
        throw new BackendError("agent_not_ready", blockReason);
      }
      if (proc.foreground_process_group_id !== options.expectedPid) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      options.verifyLive?.(live);
      await assertAgentStillRunsUnderScript(proc, this.getProbes(), this.launchScript);
      return;
    }
    const rawPanes = await safeRawListPanes(this.execTmux, options);
    const pane = rawPanes.find((p) => p.id === rawPane);
    if (!pane) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);
    const blockReason = tmuxPaneWriteBlockReason(toTmuxPaneId(pane.id), pane);
    if (blockReason) {
      throw new BackendError("agent_not_ready", blockReason);
    }
  }

  private async pasteViaNamedBuffer(
    rawPane: string,
    payload: string,
    options: {
      bracketed: boolean;
      useStdin: boolean;
      signal?: AbortSignal;
      verifyBeforePaste?: () => Promise<void>;
    },
  ): Promise<void> {
    const notStaged = rethrowAsPreWrite("Could not stage the text in a tmux buffer");
    const bufName = `p4h-${process.pid}-${++this.bufferSeq}`;
    // Literal mode uses `-r` (raw: no LF->CR rewrite) and omits `-p` (no bracketed paste wrappers), matching
    // `send-keys -l` byte-for-byte even when the pane has enabled DECSET 2004.
    const pasteArgs = options.bracketed
      ? ["paste-buffer", "-p", "-d", "-b", bufName, "-t", rawPane]
      : ["paste-buffer", "-d", "-r", "-b", bufName, "-t", rawPane];
    try {
      if (options.useStdin) {
        await this.execTmux(["load-buffer", "-b", bufName, "-"], {
          stdin: payload,
          signal: options.signal,
        }).catch(notStaged);
      } else {
        await this.execTmux(["set-buffer", "-b", bufName, "--", payload], { signal: options.signal }).catch(notStaged);
      }
      if (options.verifyBeforePaste) {
        await options.verifyBeforePaste();
      }
      await this.execTmux(pasteArgs, { signal: options.signal });
    } catch (error) {
      await this.deleteBuffer(bufName);
      throw error;
    }
  }

  async sendText(
    paneId: string,
    text: string,
    options: TmuxSendTextOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    if (
      options.expectedPid !== undefined &&
      (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
    }
    if (!text) return { type: "ok" };
    const assertWritable = () =>
      this.assertPaneWritable(paneId, rawPane, options).catch(rethrowAsPreWrite("Could not verify tmux pane before sending text"));
    if (bracketed) {
      const safeText = sanitizeBracketedText(text);
      if (!safeText) return { type: "ok" };
      // Paste markers and NUL are stripped above; any other non-whitespace C0/DEL byte would reach the TUI raw
      // when it has not enabled bracketed-paste mode, so refuse it like the literal path below.
      if (DISALLOWED_CONTROL_CHAR_RE.test(safeText)) {
        throw new BackendError(
          "invalid_params",
          "Bracketed pane text must not contain control characters; use pane.send_keys for keys",
        );
      }
      await assertWritable();
      const useStdin = Buffer.byteLength(safeText, "utf8") > TMUX_ARGV_TEXT_MAX_BYTES;
      await this.pasteViaNamedBuffer(rawPane, safeText, {
        bracketed: true,
        useStdin,
        signal: options.signal,
        verifyBeforePaste: useStdin ? assertWritable : undefined,
      });
      this.snapshots.invalidate();
      return { type: "ok" };
    }
    if (DISALLOWED_CONTROL_CHAR_RE.test(text)) {
      throw new BackendError(
        "invalid_params",
        "Literal pane text must not contain control characters; use pane.send_keys for keys",
      );
    }
    await assertWritable();
    if (Buffer.byteLength(text, "utf8") > TMUX_ARGV_TEXT_MAX_BYTES) {
      await this.pasteViaNamedBuffer(rawPane, text, {
        bracketed: false,
        useStdin: true,
        signal: options.signal,
        verifyBeforePaste: assertWritable,
      });
    } else {
      await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", text], { signal: options.signal });
    }
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  async startAgent(
    params: StartAgentParams,
    options: RequestOptions = {},
  ): Promise<{ type: "agent_started"; agent: AgentInfo }> {
    if (
      params.expectedPid !== undefined &&
      (!Number.isSafeInteger(params.expectedPid) || params.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(params.expectedPid)}`);
    }
    const extraArgs = params.args ?? [];
    const argv = mapAgentExecutable(params.kind, extraArgs, { backendLabel: "tmux", codexNoDaemon: true });
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f\u0080-\u009f]/.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }

    const reusingPane = Boolean(params.paneId);
    let paneId = params.paneId;
    if (!paneId) {
      const created = await this.layout.createTab(
        { workspaceId: params.workspaceId, cwd: params.cwd, label: params.name ?? params.kind },
        options,
      );
      paneId = created.root_pane.pane_id;
    }

    const rawPane = parseTmuxPaneId(paneId);
    if (!rawPane) throw new BackendError("pane_not_found", `Invalid tmux pane_id: ${paneId}`);
    const probes = this.getProbes();

    // When `startAgent` created a fresh pane itself (`!reusingPane`), there is no caller-side `agent_pane_busy`
    // retry loop and the new shell's initial process probe can briefly be empty or unknown. Re-probe live
    // within a short bounded window, still refusing to write unless a genuine plain interactive shell is verified.
    // Existing-pane callers (`launchAgent`, `restartAgent`, `resetAgentInPane`) already retry `agent_pane_busy`.
    const startedProbeAt = Date.now();
    const notStarted = rethrowAsPreWrite("Could not verify tmux pane before starting the agent");
    let pane: Awaited<ReturnType<typeof safeRawListPanes>>[number] | undefined;
    for (let attempt = 0; ; attempt += 1) {
      const rawPanes = await safeRawListPanes(this.execTmux, options).catch(notStarted);
      pane = rawPanes.find((p) => p.id === rawPane);
      if (!pane) throw new BackendError("pane_not_found", `tmux pane not found: ${paneId}`);

      const blockReason = tmuxPaneWriteBlockReason(toTmuxPaneId(pane.id), pane);
      if (blockReason) {
        throw new BackendError("agent_not_ready", blockReason);
      }

      const proc = await this.inspectProcess(
        {
          paneId: toTmuxPaneId(pane.id),
          panePid: pane.pid,
          paneTty: pane.tty,
          paneCurrentCommand: pane.command,
          paneCurrentPath: pane.cwd,
          paneDead: pane.paneDead,
        },
        { fresh: true },
      ).catch(notStarted);
      if (params.expectedPid !== undefined) {
        if (proc.foreground_unknown || proc.foreground_process_group_id !== params.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
      }
      if (!proc.foreground_unknown && detectTmuxAgentKind(proc, probes) !== null) {
        throw new BackendError("agent_pane_busy", `tmux pane ${paneId} is not at an idle shell prompt`);
      }
      if (!proc.foreground_unknown && isPlainShellForeground(proc)) {
        break;
      }
      const canRetryNewPane =
        !reusingPane &&
        attempt + 1 < NEW_PANE_SHELL_MAX_ATTEMPTS &&
        Date.now() - startedProbeAt < NEW_PANE_SHELL_READY_TIMEOUT_MS;
      if (!canRetryNewPane) {
        if (proc.foreground_unknown) {
          throw new BackendError("agent_pane_busy", `tmux pane ${paneId} foreground process could not be verified`);
        }
        throw new BackendError("agent_pane_busy", `tmux pane ${paneId} is not at an idle shell prompt`);
      }
      await this.sleep(NEW_PANE_SHELL_POLL_MS, options.signal).catch(notStarted);
    }

    // Use `env` with a whole-token single-quoted assignment so non-POSIX shells (csh, tcsh, fish, nu, pwsh)
    // execute it cleanly without failing on POSIX `VAR=... cmd` syntax or keeping literal mid-token quotes.
    const commandLine = `env ${posixSingleQuote(`PASEO_MUX_TMUX_PANE=${rawPane}`)} ${argv.map(posixSingleQuote).join(" ")}`;
    const agentName = params.name ?? `${params.kind}-${rawPane.slice(1)}`;
    const nsPaneId = toTmuxPaneId(rawPane);

    const tracked = this.tracker.beginLaunch(nsPaneId, agentName, params.kind);
    await this.execTmux(["select-pane", "-t", rawPane, "-T", agentName], { signal: options.signal }).catch(
      () => undefined,
    );
    if (reusingPane) {
      // Clear any leftover buffered shell line input with raw 0x05 (Ctrl-E) + 0x15 (Ctrl-U) hex bytes
      // so tmux extended-keys / CSI-u / modifyOtherKeys cannot encode C-e/C-u as escape sequences (never C-c).
      await this.execTmux(["send-keys", "-H", "-t", rawPane, "05", "15"], { signal: options.signal });
    }
    await this.execTmux(["send-keys", "-l", "-t", rawPane, "--", commandLine], { signal: options.signal });
    // Submit via raw 0x0d (CR) so extended-keys / Kitty flag 8 never encodes Enter as CSI-u.
    await this.execTmux(["send-keys", "-H", "-t", rawPane, "0d"], { signal: options.signal });
    this.snapshots.invalidate();

    const agent: AgentInfo = {
      terminal_id: nsPaneId,
      name: agentName,
      agent: null,
      title: agentName,
      terminal_title: agentName,
      terminal_title_stripped: agentName,
      display_agent: params.kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      workspace_id: toTmuxWorkspaceId(pane.sessionId),
      tab_id: toTmuxTabId(pane.windowId),
      pane_id: nsPaneId,
      focused: pane.active,
      launch_pending: tracked.launchPending,
      interactive_ready: false,
      state_change_seq: tracked.stateChangeSeq,
      completion_seq: tracked.completionSeq,
      cwd: pane.cwd || params.cwd || null,
      foreground_cwd: pane.cwd || params.cwd || null,
      revision: tracked.revision,
    };

    return { type: "agent_started", agent };
  }

  /**
   * Safe prompt delivery matching the backend's `agent.prompt` pre-write validation contract:
   * - Rejects empty prompt (`empty_agent_prompt`)
   * - Rejects missing target (`agent_not_found`)
   * - Rejects blocked dialog (`agent_blocked`) BEFORE sending any keystrokes (both cached and live screen check)
   * - Rejects (`agent_not_ready`) when the live screen cannot be read
   * - Rejects pane whose foreground process is a shell or non-agent (`agent_not_ready`)
   * - With `expectedPid`, rejects (`process_changed`) when the pane's live foreground process group is not that PID, so a
   *   caller can verify its bound occupant in this one call instead of a separate `agent.get` + `pane.process_info`
   * - Writes into a running turn (`agent_status === "working"`, cached or live) only with `allowWorking: true`, for
   *   mid-turn steering (still refusing `blocked` and shells)
   * - Sends plain single-line text up to `TMUX_ARGV_TEXT_MAX_BYTES` via `send-keys -l -- <text>`, longer plain text via a
   *   named buffer (`load-buffer` + `paste-buffer -d -r`), and text with CR/LF/Tab or `bracketed` as one bracketed paste
   *   (`set-buffer` / `load-buffer` + `paste-buffer -p -d`), waits settle delay, then presses `Enter` once.
   */
  async agentPrompt(
    params: AgentPromptParams & { allowWorking?: boolean },
    options: RequestOptions = {},
  ): Promise<AgentPromptedResult> {
    const allowWorking = params.allowWorking === true;
    if (!params.text) {
      throw new BackendError("empty_agent_prompt", "agent prompt must not be empty");
    }
    if (DISALLOWED_CONTROL_CHAR_RE.test(params.text)) {
      throw new BackendError("invalid_params", "agent prompt must not contain control characters");
    }
    const notSent = rethrowAsPreWrite(`Could not verify agent ${params.target}; the prompt was not sent`);
    const agent = await this.snapshots.getAgent(params.target, options).catch(notSent);
    if (!agent) {
      throw new BackendError("agent_not_found", `tmux agent not found: ${params.target}`);
    }
    const rawPane = parseTmuxPaneId(agent.pane_id);
    if (!rawPane) {
      throw new BackendError("agent_not_found", `invalid tmux pane: ${agent.pane_id}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
    }
    if ((agent.agent_status === "working" && !allowWorking) || agent.launch_pending || !agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
    }

    // Re-verify foreground occupant and pane mode right before writing so we never type a prompt into a shell,
    // copy-mode, or dead pane.
    const probes = this.getProbes();
    const live = await this.processes.getLiveProcess(agent.pane_id, options).catch(notSent);
    const { proc, paneCurrentCommand, paneInMode, paneDead } = live;
    const blockReason = tmuxPaneWriteBlockReason(agent.pane_id, { paneInMode, paneDead });
    if (blockReason) {
      throw new BackendError("agent_not_ready", blockReason);
    }
    // tmux reads `pane_current_command` from the tty's foreground group at this very moment: a shell there means the
    // agent has exited, whatever the process scan says, unless it is the wrapper script the agent is running under.
    const wrapped =
      isShellProcess({ name: paneCurrentCommand }) && isAgentUnderShellWrapper(live, agent.agent, probes, params.expectedPid);
    if (isShellProcess({ name: paneCurrentCommand }) && !wrapped) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    if (proc.foreground_unknown) {
      if (params.expectedPid !== undefined) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      throw new BackendError("agent_not_ready", `Could not verify the foreground process for agent ${params.target}`);
    }
    const liveKind = detectTmuxAgentKind(proc, probes);
    if (!liveKind || liveKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    if (params.expectedPid !== undefined && proc.foreground_process_group_id !== params.expectedPid) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }

    // Re-check live screen right before writing in case an approval dialog or running turn just appeared.
    let liveScreen: PaneReadResult;
    try {
      liveScreen = await this.readPane(agent.pane_id, { source: "visible", stripAnsi: true }, options);
    } catch (error) {
      if (error instanceof BackendError && error.code === "pane_not_found") throw error;
      // A failed read is unknown, never idle. Nothing is written yet, so every failure here, an abort included,
      // stays a definite pre-write refusal (`aborted` would be reported as uncertain).
      throw new BackendError(
        "agent_not_ready",
        `Could not read the terminal screen for agent ${params.target}; the prompt was not sent`,
        { cause: error, preWrite: true },
      );
    }
    const liveStatus = this.tracker.observe(agent.pane_id, liveKind, liveScreen.read.text, { probes }).state.status;
    if (liveStatus === "blocked") {
      throw new BackendError("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
    }
    if (liveStatus === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is not ready for input`);
    }

    // A literal newline acts as Enter (submitting the first line early) and a literal Tab can trigger
    // completion or mode toggles: send prompts containing CR/LF/Tab as one bracketed paste, then press Enter once.
    // Harnesses that mistake fast typing for a paste ask for a real one through `bracketed`.
    // Always route through `sendText` (including short single-line prompts) so `assertPaneWritable` re-checks the
    // live foreground process and pane mode right before the first byte is written.
    const expectedPid =
      params.expectedPid ??
      (typeof proc.foreground_process_group_id === "number" &&
      Number.isSafeInteger(proc.foreground_process_group_id) &&
      proc.foreground_process_group_id > 0
        ? proc.foreground_process_group_id
        : undefined);
    const sendTextOptions: TmuxSendTextOptions = expectedPid !== undefined ? { ...options, expectedPid } : options;
    // A wrapper keeps its PID after the agent exits, so the PID re-check alone would not notice: look for the agent again.
    if (wrapped) {
      sendTextOptions.verifyLive = (next) => {
        if (!isAgentUnderShellWrapper(next, liveKind, probes, expectedPid)) {
          throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
        }
      };
    }
    if (params.bracketed === true || /[\r\n\t]/.test(params.text)) {
      await this.sendText(agent.pane_id, params.text, sendTextOptions, true);
    } else {
      await this.sendText(agent.pane_id, params.text, sendTextOptions, false);
    }
    if (this.promptEnterDelayMs > 0) {
      await this.sleep(this.promptEnterDelayMs, options.signal);
    }
    // Text has already been written: re-verify live occupant, pane mode, and non-blocked screen before sending Enter,
    // and never report a definite pre-write error code on failure.
    await this.verifyBeforeEnter(agent.pane_id, params, liveKind, expectedPid, probes, options);
    await this.execTmux(["send-keys", "-t", rawPane, "Enter"], { signal: options.signal });

    this.tracker.markPromptSubmitted(agent.pane_id);
    this.snapshots.invalidate();
    const updated = this.tracker.get(agent.pane_id);
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: updated?.status ?? "working",
        state_change_seq: updated?.stateChangeSeq ?? agent.state_change_seq + 1,
        revision: updated?.revision ?? agent.revision + 1,
      },
    };
  }

  private async verifyBeforeEnter(
    paneId: string,
    { target, text }: AgentPromptParams,
    expectedKind: string,
    expectedPid: number | undefined,
    probes: AgentProbeTable,
    options: RequestOptions,
  ): Promise<void> {
    try {
      const live = await this.processes.getLiveProcess(paneId, options);
      const { proc, paneCurrentCommand, paneInMode, paneDead } = live;
      const blockReason = tmuxPaneWriteBlockReason(paneId, { paneInMode, paneDead });
      if (blockReason) {
        throw new Error(blockReason);
      }
      if (isShellProcess({ name: paneCurrentCommand }) && !isAgentUnderShellWrapper(live, expectedKind, probes, expectedPid)) {
        throw new Error(`agent ${target} is no longer the pane foreground process`);
      }
      if (proc.foreground_unknown) {
        throw new Error(`could not verify the foreground process for agent ${target}`);
      }
      const currentKind = detectTmuxAgentKind(proc, probes);
      if (!currentKind || currentKind !== expectedKind) {
        throw new Error(`agent ${target} is no longer the pane foreground process`);
      }
      if (expectedPid !== undefined && proc.foreground_process_group_id !== expectedPid) {
        throw new Error("the foreground process in the terminal changed");
      }
      await assertAgentStillRunsUnderScript(proc, probes, this.launchScript);
      const postWriteScreen = await this.readPane(paneId, { source: "visible", stripAnsi: true }, options);
      let screen = stripAnsi(postWriteScreen.read.text);
      // What may be a Codex dialog needs the styled screen to tell.
      if (expectedKind === "codex" && sightCodexDialog(screen) === "unstyled") {
        screen = (await this.readPane(paneId, { source: "visible", stripAnsi: false }, options)).read.text;
      }
      if (detectBlockedPromptBeforeEnter(expectedKind, screen, text) !== null) {
        throw new Error(`agent ${target} is now showing a blocking dialog`);
      }
    } catch (error) {
      this.snapshots.invalidate();
      if (isAbortError(error)) throw error;
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\.+$/, "");
      throw new BackendError(
        "written_not_submitted",
        `Prompt text was typed in the terminal, but Enter was not sent: ${detail}. Submit or clear it in the terminal.`,
        { cause: error },
      );
    }
  }
}
