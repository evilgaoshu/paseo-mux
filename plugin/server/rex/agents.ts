import { sleep } from "../backend/async.js";
import type {
  ClosePaneOptions,
  ResetTerminalOptions,
  SendKeysOptions,
  SendTextOptions,
  StartAgentParams,
} from "../backend/pane-backend.js";
import {
  BackendError,
  isAbortError,
  isAbortedOrRetiredError,
  rethrowAsPreWrite,
  toPreWriteBackendError,
  type AgentPromptParams,
  type RequestOptions,
} from "../backend/types.js";
import type {
  AgentInfo,
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  PaneProcessInfo,
  PaneReadResult,
  TabCreatedResult,
  WorkspaceCreatedResult,
} from "../backend/protocol.js";
import { sightCodexDialog } from "../backend/codex-floating-dialog.js";
import { detectBlockedPromptBeforeEnter } from "../backend/screen-blocked.js";
import {
  DISALLOWED_CONTROL_CHAR_RE,
  expandCursorForward,
  mapAgentExecutable,
  posixQuote,
  sanitizeBracketedText,
  stripAnsi,
} from "../backend/shell-quote.js";
import { assertAgentStillRunsUnderScript } from "../backend/launch-script.js";
import { isPlainShellForeground } from "../shell.js";
import { captureRexViaFormat } from "./capture.js";
import { clearRexSessionHook } from "./hooks.js";
import { parseRexPaneId, parseRexTabId, parseRexWorkspaceId, REX_ID_PREFIX, toRexPaneId, toRexTabId, toRexWorkspaceId } from "./ids.js";
import {
  CAPTURE_MAX_BUFFER_BYTES,
  DEFAULT_CAPTURE_MAX_LINES,
  DEFAULT_VISIBLE_MAX_LINES,
} from "./transport.js";
import {
  asRecord,
  asString,
  mapRexKeyName,
  parseJsonSafe,
  rexPaneWriteBlockReason,
  sliceTailLines,
  type RawRexBlock,
} from "./parse.js";
import type { RexBlockRegistry, RexCoreConfig, RexTransport } from "./core.js";
import type { RexHostSnapshots } from "./snapshot.js";
import { isRexBlockNotFoundError } from "./block-call.js";
import type { RexInspector } from "./session-resolve.js";

/**
 * Typed into an idle shell after an agent was stopped with SIGTERM: leave the alternate screen (`?1049l`), stop
 * focus reporting (`?1004l`) and bracketed paste (`?2004l`), show the cursor, pop every Kitty keyboard level
 * (`<99u`) and turn xterm `modifyOtherKeys` off (`>4;0m`). Plain `printf` (no `reset`/`clear`) keeps scrollback.
 */
export const REX_LEAVE_DIRTY_MODES_COMMAND =
  "printf '\\033[?1049l\\033[?1004l\\033[?2004l\\033[?25h\\033[<99u\\033[>4;0m'";
const REX_RESET_SETTLE_TIMEOUT_MS = 3_000;
const REX_RESET_SETTLE_POLL_MS = 100;

function rootPane(sessionId: string, windowId: string, blockId: string, cwd: string | undefined) {
  const paneId = toRexPaneId(blockId);
  return {
    pane_id: paneId,
    terminal_id: paneId,
    workspace_id: toRexWorkspaceId(sessionId),
    tab_id: toRexTabId(windowId),
    cwd: cwd ?? null,
    foreground_cwd: cwd ?? null,
  };
}

/** Workspace/tab/pane writes and agent interaction of `RexClient`. */
export class RexAgents {
  private readonly config: RexCoreConfig;
  private readonly transport: RexTransport;
  private readonly snapshots: RexHostSnapshots;
  private readonly inspector: RexInspector;
  private readonly blocks: RexBlockRegistry;

  constructor(deps: {
    config: RexCoreConfig;
    transport: RexTransport;
    snapshots: RexHostSnapshots;
    inspector: RexInspector;
    blocks: RexBlockRegistry;
  }) {
    this.config = deps.config;
    this.transport = deps.transport;
    this.snapshots = deps.snapshots;
    this.inspector = deps.inspector;
    this.blocks = deps.blocks;
  }

  async createWorkspace(
    params: { cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<WorkspaceCreatedResult> {
    const args = ["new"];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--json");

    const { stdout } = await this.transport.run(args, { signal: options.signal });
    this.snapshots.invalidate({ structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const rawSessionId = asString(created?.session_id) ?? asString(created?.id);
    if (!rawSessionId) {
      throw new BackendError("rex_error", `Unexpected 'rex new --json' output: ${stdout.trim()}`);
    }
    const sessionId = rawSessionId.startsWith("session:") ? rawSessionId : `session:${rawSessionId}`;

    const initialWindows = Array.isArray(created?.initial_windows) ? created.initial_windows : [];
    const firstInitWin = asRecord(initialWindows[0]);
    let windowId = asString(created?.window_id) ?? asString(firstInitWin?.window_id);
    let blockId =
      asString(created?.block_id) ??
      (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined) ??
      (Array.isArray(firstInitWin?.block_ids) ? asString(firstInitWin.block_ids[0]) : undefined);

    if (!windowId || !blockId) {
      const { windows, blocks } = await this.snapshots.rawListSessionLayout(sessionId, options);
      windowId = windowId ?? windows[0]?.id;
      blockId = blockId ?? blocks[0]?.id;
    }
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Created Rex session ${sessionId} without initial window/block`);
    }

    const root = rootPane(sessionId, windowId, blockId, params.cwd);
    return {
      type: "workspace_created",
      workspace: { workspace_id: root.workspace_id },
      tab: { tab_id: root.tab_id },
      root_pane: root,
    };
  }

  async closeWorkspace(workspaceId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const sessionId = parseRexWorkspaceId(workspaceId);
    if (!sessionId) throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${workspaceId}`);
    await this.transport.run(["kill", sessionId], { signal: options.signal });
    this.snapshots.invalidate({ structural: true });
    return { type: "ok" };
  }

  async createTab(
    params: { workspaceId?: string; cwd?: string; label?: string },
    options: RequestOptions = {},
  ): Promise<TabCreatedResult> {
    let sessionId: string | null = null;
    if (params.workspaceId) {
      sessionId = parseRexWorkspaceId(params.workspaceId);
      if (!sessionId) {
        throw new BackendError("invalid_params", `Invalid Rex workspace_id: ${params.workspaceId}`);
      }
    }
    if (!sessionId) {
      const sessions = await this.snapshots.rawListSessions(options);
      if (sessions.length === 0) {
        const created = await this.createWorkspace({ cwd: params.cwd, label: params.label ?? "paseo" }, options);
        return {
          type: "tab_created",
          tab: { tab_id: created.tab.tab_id, workspace_id: created.workspace.workspace_id },
          root_pane: created.root_pane,
        };
      }
      sessionId = sessions[0]!.id;
    }

    const args = ["window", "new", "-s", sessionId];
    const label = params.label?.trim();
    if (label && !label.startsWith("-")) args.push(label);
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--focus=false", "--json");

    const { stdout } = await this.transport.run(args, { signal: options.signal });
    this.snapshots.invalidate({ structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id) ?? asString(created?.id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex window new --json' output: ${stdout.trim()}`);
    }
    const root = rootPane(sessionId, windowId, blockId, params.cwd);
    return { type: "tab_created", tab: { tab_id: root.tab_id, workspace_id: root.workspace_id }, root_pane: root };
  }

  async closeTab(tabId: string, options: RequestOptions = {}): Promise<{ type: "ok" }> {
    const windowId = parseRexTabId(tabId);
    if (!windowId) throw new BackendError("invalid_params", `Invalid Rex tab_id: ${tabId}`);
    const windows = await this.snapshots.rawListWindows(options);
    const match = windows.find((w) => w.id === windowId);
    if (!match) throw new BackendError("tab_not_found", `Rex window not found: ${tabId}`);
    await this.transport.run(["window", "close", "-s", match.sessionId, windowId], {
      signal: options.signal,
    });
    this.snapshots.invalidate({ structural: true });
    return { type: "ok" };
  }

  async closePane(paneId: string, options: ClosePaneOptions = {}): Promise<{ type: "ok" }> {
    if (
      options.expectedPid !== undefined &&
      (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
    }
    const block = await this.inspector.resolveBlockTarget(paneId, options, false);
    if (options.expectedPid !== undefined) {
      const nsPaneId = toRexPaneId(block.id);
      const proc = await this.inspector.inspectLiveForegroundProcess(block, options);
      if (proc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not verify the foreground process for Rex pane ${nsPaneId}`);
      }
      if (proc.foreground_process_group_id !== options.expectedPid) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
    }
    await this.transport.run(["block", "close", "-s", block.sessionId, block.id], {
      signal: options.signal,
    });
    this.blocks.evictBlock(toRexPaneId(block.id));
    this.snapshots.invalidate({ structural: true });
    await clearRexSessionHook(block.id, this.config.hookOpts);
    return { type: "ok" };
  }

  async readPane(
    paneId: string,
    params: { source?: string; lines?: number; stripAnsi?: boolean } = {},
    options: RequestOptions = {},
  ): Promise<PaneReadResult> {
    const block = await this.inspector.resolveBlockTarget(paneId, options);
    const format: "text" | "vt" = params.stripAnsi === false ? "vt" : "text";
    const isVisible = params.source === "visible";
    const unwrap = params.source === "recent-unwrapped";

    const [formatted, size] = await Promise.all([
      captureRexViaFormat(this.transport, block, { format, unwrap }, options),
      isVisible ? this.inspector.inspectBlockSize(block, options) : Promise.resolve(null),
    ]);

    let rawText = formatted;
    if (rawText === null) {
      const captureArgs = ["capture", "-s", block.sessionId, "-b", block.id, `--format=${format}`, "--trim"];
      if (unwrap) captureArgs.push("--unwrap");
      const { stdout } = await this.transport.run(captureArgs, {
        signal: options.signal,
        maxBuffer: CAPTURE_MAX_BUFFER_BYTES,
      });
      rawText = stdout;
    }

    const cap = isVisible
      ? Math.min(size?.rows ?? DEFAULT_VISIBLE_MAX_LINES, DEFAULT_CAPTURE_MAX_LINES)
      : DEFAULT_CAPTURE_MAX_LINES;
    const maxLines = params.lines && params.lines > 0 ? Math.min(params.lines, cap) : cap;
    const text =
      params.stripAnsi === false
        ? expandCursorForward(sliceTailLines(rawText, maxLines))
        : sliceTailLines(stripAnsi(rawText), maxLines);
    return { type: "pane_read", read: { pane_id: toRexPaneId(block.id), text } };
  }

  async paneSendKeys(paneId: string, keys: readonly string[], options: SendKeysOptions = {}): Promise<{ type: "ok" }> {
    const guarded = Boolean(options.checkWritable || options.expectedPid !== undefined);
    let block: Awaited<ReturnType<RexInspector["resolveBlockTarget"]>>;
    try {
      block = await this.inspector.resolveBlockTarget(paneId, options, guarded);
      if (guarded) {
        const nsPaneId = toRexPaneId(block.id);
        const [inputMode, liveProc] = await Promise.all([
          options.checkWritable ? this.inspector.inspectInputMode(block, options) : null,
          options.expectedPid !== undefined ? this.inspector.inspectLiveForegroundProcess(block, options) : null,
        ]);
        const blockReason = options.checkWritable ? rexPaneWriteBlockReason(nsPaneId, inputMode) : null;
        if (blockReason) {
          throw new BackendError("agent_not_ready", blockReason, { preWrite: true });
        }
        if (liveProc?.foreground_unknown) {
          throw new BackendError("unavailable", `Could not verify the foreground process for Rex pane ${nsPaneId}`, {
            preWrite: true,
          });
        }
        if (liveProc && liveProc.foreground_process_group_id !== options.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed", {
            preWrite: true,
          });
        }
        if (liveProc) await this.assertNotAtScript(liveProc);
      }
      await options.confirmBeforeWrite?.();
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw toPreWriteBackendError(error, "Could not verify Rex block before sending keys");
    }
    if (!keys.length) return { type: "ok" };
    const mapped = keys.map(mapRexKeyName).filter(Boolean);
    if (!mapped.length) return { type: "ok" };
    // `--` only when needed: a key starting with `-` must not be parsed as a CLI flag; plain key lists keep the original argv.
    const separator = mapped.some((key) => key.startsWith("-")) ? ["--"] : [];
    await this.transport.run(["send-key", "-s", block.sessionId, "-b", block.id, ...separator, ...mapped], {
      signal: options.signal,
    });
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  async resetTerminal(paneId: string, options: ResetTerminalOptions = {}): Promise<{ type: "ok" }> {
    if (
      options.expectedPid !== undefined &&
      (!Number.isSafeInteger(options.expectedPid) || options.expectedPid <= 0)
    ) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(options.expectedPid)}`);
    }
    const notReset = rethrowAsPreWrite("Could not verify Rex block before resetting the terminal");
    const block = await this.inspector.resolveBlockTarget(paneId, options, true).catch(notReset);
    const nsPaneId = toRexPaneId(block.id);
    const [proc, inputMode] = await Promise.all([
      this.inspector.inspectLiveForegroundProcess(block, options, { enrichArgv: true }),
      this.inspector.inspectInputMode(block, options),
    ]).catch(notReset);
    if (proc.foreground_unknown) {
      throw new BackendError("unavailable", `Could not verify the foreground process for Rex pane ${nsPaneId}`);
    }
    if (options.expectedPid !== undefined && proc.foreground_process_group_id !== options.expectedPid) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }
    if (!isPlainShellForeground(proc)) {
      throw new BackendError("agent_pane_busy", `Rex block ${nsPaneId} is not at an idle shell prompt`);
    }
    const blockReason = rexPaneWriteBlockReason(nsPaneId, inputMode);
    if (blockReason) {
      throw new BackendError("agent_not_ready", blockReason);
    }
    // Rex's own `reset` also deletes the scrollback, so never call it. Instead the verified idle shell prints
    // the standard "leave alternate screen / pop Kitty keyboard / disable bracketed paste, focus reporting and
    // modifyOtherKeys" sequences itself: history survives, and it works in sh, zsh and fish (`printf` is a builtin
    // in all of them and `\033` is an octal escape in the single-quoted format). `rex send` writes raw bytes
    // (`\x05\x15` clears a stale line, `\r` submits), so the dirty keyboard/paste modes cannot re-encode them.
    try {
      await this.transport.run(["send", "-s", block.sessionId, "-b", block.id], {
        stdin: `\x05\x15${REX_LEAVE_DIRTY_MODES_COMMAND}\r`,
        signal: options.signal,
      });
    } catch (error) {
      if (isAbortedOrRetiredError(error)) throw error;
      if (isRexBlockNotFoundError(error)) {
        throw new BackendError("pane_not_found", `Rex block not found: ${paneId}`);
      }
      throw error;
    }
    this.snapshots.invalidate();
    // The command is now in the shell's input and the outcome is no longer a pre-write fact: wait (bounded) until
    // the emulator reports the primary screen again so `agent.start`'s alternate-screen guard sees the clean state.
    const deadline = Date.now() + REX_RESET_SETTLE_TIMEOUT_MS;
    for (;;) {
      // The command is sent: a block that is gone by now is no "nothing written" outcome either.
      const modes = await this.inspector.inspectGuardModes(block, options).catch((error: unknown) => {
        if (isAbortedOrRetiredError(error)) throw error;
        return "unknown" as const;
      });
      if (modes !== "unknown" && modes?.screen !== "alternate") return { type: "ok" };
      if (Date.now() >= deadline) {
        throw new BackendError(
          "rex_error",
          modes === "unknown"
            ? `Could not read the terminal modes of Rex block ${nsPaneId} after the shell was asked to leave the alternate screen`
            : `Rex block ${nsPaneId} is still in alternate screen mode after the shell was asked to leave it`,
        );
      }
      await sleep(REX_RESET_SETTLE_POLL_MS, options.signal);
    }
  }

  async sendText(
    paneId: string,
    text: string,
    options: SendTextOptions = {},
    bracketed = false,
  ): Promise<{ type: "ok" }> {
    if (!parseRexPaneId(paneId)) {
      throw new BackendError("pane_not_found", `Invalid Rex pane_id: ${paneId}`);
    }
    const expectedPid = options.expectedPid;
    if (expectedPid !== undefined && (!Number.isSafeInteger(expectedPid) || expectedPid <= 0)) {
      throw new BackendError("invalid_params", `Invalid expected_pid: ${String(expectedPid)}`);
    }
    // Bracketed text loses paste markers and NUL; any other control character is refused for both kinds, so it can
    // never reach the TUI raw (for example when bracketed-paste mode is not active).
    const payload = bracketed ? sanitizeBracketedText(text) : text;
    if (!payload) return { type: "ok" };
    if (DISALLOWED_CONTROL_CHAR_RE.test(payload)) {
      throw new BackendError(
        "invalid_params",
        `${bracketed ? "Bracketed" : "Literal"} pane text must not contain control characters; use pane.send_keys for keys`,
      );
    }
    const notSent = rethrowAsPreWrite("Could not verify Rex block before sending text");
    const block = await this.inspector.resolveBlockTarget(paneId, options, expectedPid !== undefined).catch(notSent);
    const nsPaneId = toRexPaneId(block.id);
    const [{ inputMode, modes }, liveProc] = await Promise.all([
      bracketed
        ? this.inspector.inspectWriteState(block, options)
        : this.inspector.inspectInputMode(block, options).then((mode) => ({ inputMode: mode, modes: null })),
      expectedPid !== undefined ? this.inspector.inspectLiveForegroundProcess(block, options) : null,
    ]).catch(notSent);
    if (liveProc) {
      if (liveProc.foreground_process_group_id !== expectedPid) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      await this.assertNotAtScript(liveProc);
    }
    const blockReason = rexPaneWriteBlockReason(nsPaneId, inputMode);
    if (blockReason) {
      throw new BackendError("agent_not_ready", blockReason);
    }
    if (bracketed && modes?.bracketedPaste !== false) {
      // `block.event` with `type: "paste"` delivers a genuine bracketed paste (without Enter) when the TUI enables mode 2004.
      const eventJson = JSON.stringify({ block_id: block.id, event: { type: "paste", payload: { text: payload } } });
      await this.transport.callBlockEvent(block, eventJson, options.signal);
    } else {
      if (bracketed && /[\r\n]/.test(payload)) {
        throw new BackendError(
          "agent_not_ready",
          `Rex pane ${nsPaneId} does not have bracketed paste enabled; multi-line paste was not sent`,
        );
      }
      // `rex send` sends exact UTF-8 text from stdin without adding a newline.
      await this.transport.run(["send", "-s", block.sessionId, "-b", block.id], { stdin: payload, signal: options.signal });
    }
    this.snapshots.invalidate();
    return { type: "ok" };
  }

  /**
   * With `terminalId` (a session validating its bound pane) the list is read live, bypassing the overview cache. A
   * Rex id this version cannot route (a remote `rex:<host>/…` id from an older version) yields no agents. An id that is
   * not Rex's names no block, so every block is listed, as on the other backends (a chat may find its session here).
   */
  async agentList(options: RequestOptions = {}, terminalId?: string, paneOnly = false): Promise<AgentListResult> {
    if (terminalId) {
      const blockId = parseRexPaneId(terminalId);
      if (blockId) return { type: "agent_list", agents: await this.liveAgentsFor(blockId, options, paneOnly) };
      if (paneOnly || terminalId.startsWith(REX_ID_PREFIX)) return { type: "agent_list", agents: [] };
      return { type: "agent_list", agents: (await this.snapshots.fetchSnapshot(options, { live: true })).agents };
    }
    const { agents } = await this.snapshots.snapshotState(options);
    return { type: "agent_list", agents };
  }

  /**
   * Live agents for a validation or prompt check: the target block alone when it still holds an agent, otherwise all
   * blocks (so a moved or restarted agent can be recovered by its native ref) unless `paneOnly` is set. Never cached.
   */
  private async liveAgentsFor(
    blockId: string,
    options: RequestOptions,
    paneOnly = false,
    strictForeground = true,
  ): Promise<AgentInfo[]> {
    const block = (await this.snapshots.rawListBlocks(options)).find((b) => b.id === blockId);
    if (block) {
      const item = await this.inspector.inspectBlock(block, options, { live: true });
      if (strictForeground && item?.proc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not inspect foreground process for Rex pane ${toRexPaneId(block.id)}`);
      }
      if (item?.agent) {
        // A status change seen here, between two polls, must reach subscribers soon: wake a backed-off poll.
        const polled = this.snapshots.freshSnapshot()?.agents.find((a) => a.pane_id === item.pane.pane_id);
        if (polled && polled.state_change_seq !== item.agent.state_change_seq) this.snapshots.wake();
        return [item.agent];
      }
      if (item?.proc.foreground_unknown) {
        throw new BackendError("unavailable", `Could not inspect foreground process for Rex pane ${toRexPaneId(block.id)}`);
      }
    }
    if (paneOnly) return [];
    return (await this.snapshots.fetchSnapshot(options, { live: true })).agents;
  }

  async agentGet(target: string, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const blockId = parseRexPaneId(target);
    // Prompt readiness checks (working/blocked) read live state, never the overview cache.
    const agents = blockId
      ? await this.liveAgentsFor(blockId, options, false, false)
      : target.startsWith("rex:")
        ? []
        : (await this.snapshots.snapshotState(options)).agents;
    const nsTarget = blockId ? toRexPaneId(blockId) : target;
    const found = agents.find((a) => a.pane_id === nsTarget || a.terminal_id === nsTarget || a.name === target);
    if (!found) throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
    return { type: "agent_info", agent: found };
  }

  async renameAgent(target: string, name: string | null, options: RequestOptions = {}): Promise<AgentInfoResult> {
    const { agent } = await this.agentGet(target, options);
    const trimmed = name?.trim() || null;
    if (trimmed !== null) {
      if (/[\x00-\x1f\x7f]/.test(trimmed) || DISALLOWED_CONTROL_CHAR_RE.test(trimmed)) {
        throw new BackendError("invalid_params", "Rex block label must not contain control characters");
      }
      if (trimmed.length > 128) {
        throw new BackendError("invalid_params", "Rex block label must be at most 128 characters");
      }
    }
    const block = await this.inspector.resolveBlockTarget(agent.pane_id, options);
    const payload = JSON.stringify({ session_id: block.sessionId, block_id: block.id, label: trimmed ?? "" });
    try {
      await this.transport.run(["api", "call", "-s", block.sessionId, "session.set_block_label", payload],
        { signal: options.signal },
      );
    } catch (error) {
      if (error instanceof BackendError) throw error;
      if (isRexBlockNotFoundError(error)) {
        throw new BackendError("agent_not_found", `Rex agent not found: ${target}`);
      }
      throw error;
    }
    this.blocks.customNames.set(agent.pane_id, trimmed);
    this.blocks.customNameBaseLabel.set(agent.pane_id, block.label);
    this.snapshots.invalidate();
    return { type: "agent_info", agent: { ...agent, name: trimmed, revision: this.blocks.nextRevision(agent.pane_id) } };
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
    if (extraArgs.some((arg) => /[\x00-\x1f\x7f]/.test(arg) || DISALLOWED_CONTROL_CHAR_RE.test(arg))) {
      throw new BackendError("invalid_params", "Agent launch arguments must not contain control characters");
    }
    const argv = mapAgentExecutable(params.kind, extraArgs, {
      backendLabel: "Rex",
      codexNoDaemon: true,
      allowAliases: true,
    });

    // When `paneId` is provided (standard `launchAgent` contract), launch in-place inside that existing
    // shell block so the shell inherits login PATH and no duplicate orphan block is created.
    if (params.paneId) {
      const notStarted = rethrowAsPreWrite("Could not verify Rex block before starting the agent");
      const block = await this.inspector.resolveBlockTarget(params.paneId, options, true).catch(notStarted);
      const [inspected, inputMode, modes] = await Promise.all([
        this.inspector.inspectBlock(block, options, { live: true }),
        this.inspector.inspectInputMode(block, options),
        this.inspector.inspectGuardModes(block, options),
      ]).catch(notStarted);
      if (!inspected) {
        throw new BackendError("pane_not_found", `Rex block not found: ${params.paneId}`);
      }
      const { pane, proc } = inspected;
      const paneId = toRexPaneId(block.id);
      if (params.expectedPid !== undefined) {
        if (proc.foreground_unknown || proc.foreground_process_group_id !== params.expectedPid) {
          throw new BackendError("process_changed", "The foreground process in the terminal changed");
        }
      }
      if (pane.agent !== null || !isPlainShellForeground(proc)) {
        throw new BackendError("agent_pane_busy", `Rex block ${params.paneId} is not at an idle shell prompt`);
      }
      const blockReason = rexPaneWriteBlockReason(paneId, inputMode);
      if (blockReason) {
        throw new BackendError("agent_not_ready", blockReason);
      }
      if (modes === "unknown") {
        throw new BackendError(
          "agent_pane_busy",
          `Could not read the terminal modes of Rex block ${params.paneId}; nothing was started`,
        );
      }
      if (modes?.screen === "alternate") {
        throw new BackendError(
          "agent_pane_busy",
          `Rex block ${params.paneId} is in alternate screen mode and not at an idle shell prompt`,
        );
      }
      const agentName = params.name?.trim() || `${params.kind}-${block.id}`;
      this.blocks.customNames.set(paneId, agentName);
      this.blocks.customNameBaseLabel.set(paneId, block.label);
      if (agentName.length <= 128 && !/[\x00-\x1f\x7f]/.test(agentName) && !DISALLOWED_CONTROL_CHAR_RE.test(agentName)) {
        const labelPayload = JSON.stringify({ session_id: block.sessionId, block_id: block.id, label: agentName });
        await this.transport
          .run(["api", "call", "-s", block.sessionId, "session.set_block_label", labelPayload], {
            signal: options.signal,
          })
          .catch(() => undefined);
      }
      // Prepend raw Ctrl+E Ctrl+U (\x05\x15) to clear any leftover shell buffer and submit with raw \r
      // in one `rex send` (`com.superlogical.terminal.write`) call, avoiding Kitty CSI-u encoding of
      // `ctrl+e`/`ctrl+u`/`enter` (flag 8) and multi-write split uncertainty.
      const commandLine = argv.map(posixQuote).join(" ");
      await this.transport.run(["send", "-s", block.sessionId, "-b", block.id], {
        stdin: `\x05\x15${commandLine}\r`,
        signal: options.signal,
      });
      this.blocks.pendingLaunches.set(paneId, { name: agentName, kind: params.kind, startedAt: Date.now() });
      this.snapshots.invalidate();
      return this.launchedAgent(rootPane(block.sessionId, block.windowId, block.id, params.cwd), params.kind, {
        name: agentName,
        title: agentName,
        terminal_title: pane.terminal_title ?? null,
        terminal_title_stripped: pane.terminal_title_stripped ?? null,
        focused: block.focused,
        cwd: pane.cwd ?? params.cwd ?? null,
        foreground_cwd: pane.foreground_cwd ?? pane.cwd ?? params.cwd ?? null,
      });
    }

    let sessionId = params.workspaceId ? parseRexWorkspaceId(params.workspaceId) : null;
    const targetWindowId = params.tabId ? parseRexTabId(params.tabId) : null;
    if (!sessionId && targetWindowId) {
      const wins = await this.snapshots.rawListWindows(options);
      sessionId = wins.find((w) => w.id === targetWindowId)?.sessionId ?? null;
    }
    if (!sessionId) {
      const sessions = await this.snapshots.rawListSessions(options);
      if (sessions.length > 0) {
        sessionId = sessions[0]!.id;
      } else {
        const ws = await this.createWorkspace({ cwd: params.cwd, label: "paseo" }, options);
        sessionId = parseRexWorkspaceId(ws.workspace.workspace_id)!;
      }
    }

    const args = ["run", "-s", sessionId];
    if (params.cwd) args.push("--cwd", params.cwd);
    args.push("--keep-open", "--focus=false", "--json", "--", ...argv);

    const { stdout } = await this.transport.run(args, { signal: options.signal });
    this.snapshots.invalidate({ structural: true });
    const created = asRecord(parseJsonSafe(stdout));
    const windowId = asString(created?.window_id);
    const blockId =
      asString(created?.block_id) ?? (Array.isArray(created?.block_ids) ? asString(created.block_ids[0]) : undefined);
    if (!windowId || !blockId) {
      throw new BackendError("rex_error", `Unexpected 'rex run --json' output: ${stdout.trim()}`);
    }

    const root = rootPane(sessionId, windowId, blockId, params.cwd);
    const name = params.name?.trim() || null;
    if (name) this.blocks.customNames.set(root.pane_id, name);
    return this.launchedAgent(root, params.kind, {
      name,
      title: name || params.kind,
      terminal_title: null,
      terminal_title_stripped: null,
      focused: false,
      cwd: params.cwd ?? null,
      foreground_cwd: params.cwd ?? null,
    });
  }

  /** The `launch_pending` agent row returned right after a launch, with a fresh launch sequence and revision. */
  private launchedAgent(
    root: ReturnType<typeof rootPane>,
    kind: string,
    fields: Pick<AgentInfo, "name" | "title" | "terminal_title" | "terminal_title_stripped" | "focused" | "cwd" | "foreground_cwd">,
  ): { type: "agent_started"; agent: AgentInfo } {
    const seqState = this.blocks.blockStates.recordLaunch(root.pane_id);
    const agent: AgentInfo = {
      ...fields,
      terminal_id: root.pane_id,
      pane_id: root.pane_id,
      workspace_id: root.workspace_id,
      tab_id: root.tab_id,
      agent: null,
      display_agent: kind,
      agent_status: "unknown",
      screen_detection_skipped: false,
      state_labels: {},
      tokens: {},
      agent_session: null,
      launch_pending: true,
      interactive_ready: false,
      state_change_seq: seqState.stateChangeSeq,
      completion_seq: seqState.completionSeq,
      revision: this.blocks.nextRevision(root.pane_id),
    };
    return { type: "agent_started", agent };
  }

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
    const notSent = rethrowAsPreWrite(`Could not verify Rex agent ${params.target}; the prompt was not sent`);
    const { agent } = await this.agentGet(params.target, options).catch(notSent);
    if (!agent.agent) {
      throw new BackendError("agent_not_found", `No active coding agent in Rex pane: ${params.target}`);
    }
    if (agent.agent_status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (agent.agent_status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    // Always re-verify the live foreground process, status, input_mode, and terminal modes right before writing
    // (bypassing snapshot cache) so a stale snapshot, forged/stale OSC 7501 status, exited agent, PID change,
    // or hidden password prompt never receives prompt text.
    const block = await this.inspector.resolveBlockTarget(agent.pane_id, options, true).catch(notSent);
    const [live, writeState] = await Promise.all([
      this.inspector.inspectLiveForeground(block, options),
      this.inspector.inspectWriteState(block, options),
    ]).catch(notSent);
    if (live.proc.foreground_unknown) {
      if (params.expectedPid !== undefined) {
        throw new BackendError("process_changed", "The foreground process in the terminal changed");
      }
      throw new BackendError("agent_not_ready", `Could not verify the foreground process for agent ${params.target}`);
    }
    if (isPlainShellForeground(live.proc) || !live.agentKind || live.agentKind !== agent.agent) {
      throw new BackendError("agent_not_ready", `agent ${params.target} is no longer the pane foreground process`);
    }
    if (params.expectedPid !== undefined && live.proc.foreground_process_group_id !== params.expectedPid) {
      throw new BackendError("process_changed", "The foreground process in the terminal changed");
    }
    if (live.status === "blocked") {
      throw new BackendError("agent_blocked", `Rex agent ${params.target} is blocked and requires interactive approval`);
    }
    if (live.status === "working" && !allowWorking) {
      throw new BackendError("agent_not_ready", `Rex agent ${params.target} is currently working`);
    }
    const nsPaneId = toRexPaneId(block.id);
    const blockReason = rexPaneWriteBlockReason(nsPaneId, writeState.inputMode);
    if (blockReason) {
      throw new BackendError("agent_not_ready", blockReason);
    }
    await this.assertNotAtScript(live.proc);
    const safeText = sanitizeBracketedText(params.text);
    if (writeState.modes?.bracketedPaste === false) {
      if (/[\r\n]/.test(params.text)) {
        throw new BackendError(
          "agent_not_ready",
          `Rex pane ${nsPaneId} does not have bracketed paste enabled; multi-line prompt was not sent`,
        );
      }
      await this.transport.run(["send", "-s", block.sessionId, "-b", block.id], {
        stdin: params.text,
        signal: options.signal,
      });
    } else {
      const eventJson = JSON.stringify({
        block_id: block.id,
        event: { type: "paste", payload: { text: safeText } },
      });
      await this.transport.callBlockEvent(block, eventJson, options.signal);
    }
    await sleep(this.config.promptEnterDelayMs, options.signal);
    // Text has already been written: re-verify live occupant, password mode, OSC status, and non-blocked screen
    // before sending Enter, and never report a definite pre-write error code on failure.
    await this.verifyBeforeEnter(block, nsPaneId, params, agent.agent, allowWorking, options);
    await this.transport.run(["send-key", "-s", block.sessionId, "-b", block.id, "enter"], {
      signal: options.signal,
    });
    this.snapshots.invalidate();
    const seqState = this.blocks.blockStates.recordPromptSubmitted(agent.pane_id, agent.state_change_seq);
    return {
      type: "agent_prompted",
      agent: {
        ...agent,
        agent_status: "working",
        state_change_seq: seqState.stateChangeSeq,
        completion_seq: seqState.completionSeq,
        revision: this.blocks.nextRevision(agent.pane_id),
      },
    };
  }

  private assertNotAtScript(proc: PaneProcessInfo): Promise<void> {
    return assertAgentStillRunsUnderScript(proc, this.config.getProbes(), this.config.launchScript);
  }

  private async captureVisiblePlain(block: RawRexBlock, options: RequestOptions): Promise<string> {
    const [formatted, size] = await Promise.all([
      captureRexViaFormat(this.transport, block, { format: "text", unwrap: false }, options),
      this.inspector.inspectBlockSize(block, options),
    ]);
    let rawText = formatted;
    if (rawText === null) {
      const { stdout } = await this.transport.run(
        ["capture", "-s", block.sessionId, "-b", block.id, "--format=text", "--trim"],
        { signal: options.signal, maxBuffer: CAPTURE_MAX_BUFFER_BYTES },
      );
      rawText = stdout;
    }
    const maxLines = Math.min(size?.rows ?? DEFAULT_VISIBLE_MAX_LINES, DEFAULT_CAPTURE_MAX_LINES);
    return sliceTailLines(stripAnsi(rawText), maxLines);
  }

  private async verifyBeforeEnter(
    block: RawRexBlock,
    nsPaneId: string,
    { target, text, expectedPid }: AgentPromptParams,
    expectedKind: string,
    allowWorking: boolean,
    options: RequestOptions,
  ): Promise<void> {
    try {
      const [postLive, postInputMode, postScreen] = await Promise.all([
        this.inspector.inspectLiveForeground(block, options),
        this.inspector.inspectInputMode(block, options),
        this.captureVisiblePlain(block, options),
      ]);
      if (postLive.proc.foreground_unknown) {
        throw new Error(`could not verify the foreground process for agent ${target}`);
      }
      if (isPlainShellForeground(postLive.proc) || !postLive.agentKind || postLive.agentKind !== expectedKind) {
        throw new Error(`agent ${target} is no longer the pane foreground process`);
      }
      if (expectedPid !== undefined && postLive.proc.foreground_process_group_id !== expectedPid) {
        throw new Error("the foreground process in the terminal changed");
      }
      await this.assertNotAtScript(postLive.proc);
      if (postLive.status === "blocked") {
        throw new Error(`Rex agent ${target} is blocked and requires interactive approval`);
      }
      if (postLive.status === "working" && !allowWorking) {
        throw new Error(`Rex agent ${target} is currently working`);
      }
      const blockReason = rexPaneWriteBlockReason(nsPaneId, postInputMode);
      if (blockReason) {
        throw new Error(blockReason);
      }
      // What may be a Codex dialog needs the styled screen to tell.
      const screen =
        expectedKind === "codex" && sightCodexDialog(postScreen) === "unstyled"
          ? (await this.readPane(nsPaneId, { source: "visible", stripAnsi: false }, options)).read.text
          : postScreen;
      if (detectBlockedPromptBeforeEnter(expectedKind, screen, text) !== null) {
        throw new Error(`Rex agent ${target} is now showing a blocking dialog`);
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
