import type {
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  AgentStartedResult,
  GuardedSendKeysResult,
  IntegrationListResult,
  OkResult,
  PaneInterruptResult,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfoResult,
  PaneReadResult,
  PaneStyledScreenResult,
  PingResult,
  TabCreatedResult,
  TabListResult,
  WorkspaceCreatedResult,
  WorkspaceListResult,
} from "./protocol.js";
import type { BackendKind } from "../../shared/rpc.js";
import { isGuardedScreenHashMode, type GuardedScreenHashMode } from "./guarded-write.js";
import { BackendError, type RequestOptions } from "./types.js";

/**
 * The request vocabulary every pane backend understands, with its parameters. `request(method, params)`
 * is type-checked against this map; the composite backend routes by it and test fakes answer it.
 */
export interface BackendParams {
  ping: Record<string, never>;
  "integration.list": Record<string, never>;
  "workspace.list": Record<string, never>;
  /** `focus` is accepted for wire compatibility; no current backend changes focus on create. `backend` routes strictly in the composite backend. */
  "workspace.create": { cwd?: string; label?: string; focus?: boolean; backend?: BackendKind };
  "workspace.close": { workspace_id: string };
  "tab.list": { workspace_id?: string };
  "tab.create": { workspace_id?: string; cwd?: string; label?: string; focus?: boolean };
  "tab.close": { tab_id: string };
  /** `backend` scopes listing to a single backend in the composite backend without fan-out or cross-backend dedup. `fresh`: bypass short-lived snapshot caches and list live. `pane_id`: narrow a live existence/mapping check to one pane instead of inspecting every pane on every host. */
  "pane.list": { workspace_id?: string; tab_id?: string; pane_id?: string; backend?: BackendKind; fresh?: boolean };
  /** `expected_pid`: refuse (`process_changed`) unless the target pane's live foreground process group matches this PID immediately before closing. */
  "pane.close": { pane_id: string; expected_pid?: number };
  /** `cached`: an overview read that may be served from a backend's short-lived cache; otherwise read live. */
  "pane.process_info": { pane_id: string; cached?: boolean };
  /** `cached`: an overview/dedup probe that may use a backend's short-lived cache; otherwise inspect live. */
  "pane.process_identity": { pane_id: string; cached?: boolean };
  "pane.read": { pane_id: string; source?: string; lines?: number; strip_ansi?: boolean };
  /**
   * One styled look at the visible screen (SGR kept) on a backend whose `pane.read` is plain text, without typing,
   * resizing or changing the terminal. `screen` is `null` whenever a complete, understood screen was not obtained.
   */
  "pane.observe_styled": { pane_id: string };
  /**
   * Send keystrokes to a pane. Default (`check_writable` omitted/false and `expected_pid` omitted)
   * preserves raw keystroke delivery (e.g. sending `q`/`Esc` to exit copy-mode or `Ctrl+C` at a prompt).
   * Pass `check_writable: true` for automated writes so backends refuse copy-mode, dead/finished panes,
   * and hidden password prompts (`agent_not_ready` / `pane_not_found`) before sending any keys, and
   * `expected_pid` to re-verify the live foreground process group PID (`process_changed`).
   * With `keys: []` and either guard set, backends run the live guard check without sending any keys.
   */
  "pane.send_keys": {
    pane_id: string;
    keys: readonly string[];
    check_writable?: boolean;
    expected_pid?: number;
  };
  /**
   * Reset dirty terminal emulator modes (e.g. alternate screen, Kitty keyboard protocol,
   * bracketed paste) on an idle shell pane after an occupant exited without cleanup.
   * `expected_pid`: refuse (`process_changed`) unless the target pane's live foreground
   * process group is this PID and is a plain interactive shell.
   */
  "pane.reset_terminal": {
    pane_id: string;
    expected_pid?: number;
  };
  /**
   * Native backend interrupt (e.g. `herdr-core` `terminal.interrupt`, which chooses `esc` for
   * status-reporting programs or `ctrl+c` otherwise and reports the observed outcome).
   * `expected_pid`: refuse (`process_changed`) unless the target pane's live foreground process
   * group matches this PID immediately before interrupting.
   */
  "pane.interrupt": {
    pane_id: string;
    expected_pid?: number;
    timeout_ms?: number;
  };
  "pane.guarded_send_keys": {
    pane_id: string;
    keys: readonly string[];
    /** SHA-256 hex digest from `hashGuardedScreen` captured at preview/check time. */
    expected_screen_hash: string;
    /** Optional expected foreground process group PID to re-verify before sending keys. */
    expected_pid?: number;
    /** Screen read options matching how `expected_screen_hash` was computed. */
    screen?: { source?: string; lines?: number; strip_ansi?: boolean };
    /** Screen hashing mode matching how `expected_screen_hash` was computed (defaults to `"raw"`). */
    screen_hash_mode?: GuardedScreenHashMode;
    /** When true and the guarded write succeeds, record prompt submission in backend state tracking (e.g. tmux). */
    mark_prompt_submitted?: boolean;
  };
  /**
   * Type text; no Enter is appended. `bracketed: true` strips embedded paste markers and NUL, rejects remaining
   * disallowed control characters (`invalid_params`), and wraps the text in a bracketed paste. Non-bracketed text
   * is literal and rejects disallowed control characters (`invalid_params`); `herdr-core` also rejects `\r`/`\n`
   * in literal mode (`invalid_params`), while `tmux` and `Rex` deliver literal bytes verbatim (so callers sending
   * newlines must pass `bracketed: true` or use `pane.send_keys`).
   *
   * `expected_pid`: refuse (`process_changed` on mismatch, `unavailable` when live foreground cannot be verified)
   * unless the target pane's live foreground process group is this PID. Enforced before writing by herdr-core, Rex,
   * and tmux; backends without it must reject (`invalid_params`) rather than ignore it.
   */
  "pane.send_text": { pane_id: string; text: string; bracketed?: boolean; expected_pid?: number };
  /** `terminal_id`: live validation of one pane (may fall back to full host for moved-session recovery unless `pane_only: true`). */
  "agent.list": { terminal_id?: string; pane_only?: boolean };
  "agent.get": { target: string };
  "agent.rename": { target: string; name: string | null };
  "agent.start": {
    kind: string;
    name?: string;
    pane_id?: string;
    workspace_id?: string;
    tab_id?: string;
    cwd?: string;
    args?: readonly string[];
    /** Optional expected foreground shell PID to re-verify live before writing into an existing pane. */
    expected_pid?: number;
    /** Accepted for wire compatibility; current backends report readiness through status, not this timeout. */
    timeout_ms?: number;
  };
  /**
   * `expected_pid`: refuse (`process_changed`) unless the target pane's live foreground process group is this PID.
   * Enforced before writing by herdr-core, Rex, and tmux; backends without it must reject (`invalid_params`) rather than ignore it.
   * `bracketed`: deliver the text as one bracketed paste on backends that would otherwise type it (tmux).
   */
  "agent.prompt": { target: string; text: string; allowWorking?: boolean; expected_pid?: number; bracketed?: boolean };
}

export type BackendMethod = keyof BackendParams;

/**
 * Typed reply payload for every {@link BackendMethod}, mapped 1-to-1 with {@link BackendParams}.
 */
export interface BackendResults {
  ping: PingResult;
  "integration.list": IntegrationListResult;
  "workspace.list": WorkspaceListResult;
  "workspace.create": WorkspaceCreatedResult;
  "workspace.close": OkResult;
  "tab.list": TabListResult;
  "tab.create": TabCreatedResult;
  "tab.close": OkResult;
  "pane.list": PaneListResult;
  "pane.close": OkResult;
  "pane.process_info": PaneProcessInfoResult;
  "pane.process_identity": PaneProcessIdentityResult;
  "pane.read": PaneReadResult;
  "pane.observe_styled": PaneStyledScreenResult;
  "pane.send_keys": OkResult;
  "pane.reset_terminal": OkResult;
  "pane.interrupt": PaneInterruptResult;
  "pane.guarded_send_keys": GuardedSendKeysResult;
  "pane.send_text": OkResult;
  "agent.list": AgentListResult;
  "agent.get": AgentInfoResult;
  "agent.rename": AgentInfoResult;
  "agent.start": AgentStartedResult;
  "agent.prompt": AgentPromptedResult;
}

/** A type-checked request runner: `request("pane.read", { pane_id, source: "visible" })`. */
export type BackendRequestFn = <M extends BackendMethod>(
  method: M,
  params?: BackendParams[M],
  options?: RequestOptions,
) => Promise<BackendResults[M]>;

export interface PaneReadOptions {
  source?: string;
  lines?: number;
  stripAnsi: boolean;
}

export interface ClosePaneOptions extends RequestOptions {
  /** Optional expected foreground process group PID to re-verify live immediately before closing. */
  expectedPid?: number;
}

export interface SendKeysOptions extends RequestOptions {
  /** Verify the pane is writable (not dead/finished, in copy-mode, or at a hidden password prompt) before writing. */
  checkWritable?: boolean;
  /** Optional expected foreground process group PID to re-verify live immediately before writing. */
  expectedPid?: number;
  /** Last check, run after the `expectedPid` probe and right before the write command; throwing means no key is sent. */
  confirmBeforeWrite?: () => Promise<void>;
}

export interface ResetTerminalOptions extends RequestOptions {
  /** Optional expected foreground process group PID to re-verify live immediately before resetting. */
  expectedPid?: number;
}

export interface InterruptPaneOptions extends RequestOptions {
  /** Optional expected foreground process group PID to re-verify immediately before interrupting. */
  expectedPid?: number;
  /** Optional observation timeout in ms forwarded to backends with native interrupt observation. */
  timeoutMs?: number;
}

export interface GuardedSendKeysOptions extends RequestOptions {
  /** Optional expected foreground process group PID to re-verify immediately before writing. */
  expectedPid?: number;
  /** Screen read options matching how `expectedScreenHash` was computed. */
  screen?: PaneReadOptions;
  /** Screen hashing mode matching how `expectedScreenHash` was computed (defaults to `"raw"`). */
  screenHashMode?: GuardedScreenHashMode;
  /** When true and the guarded write succeeds, mark the pane as having submitted a prompt. */
  markPromptSubmitted?: boolean;
}

export interface SendTextOptions extends RequestOptions {
  /** Optional expected foreground process group PID to re-verify live immediately before writing. */
  expectedPid?: number;
}

export interface StartAgentParams {
  kind: string;
  name?: string;
  paneId?: string;
  workspaceId?: string;
  tabId?: string;
  cwd?: string;
  args?: readonly string[];
  /** Optional expected foreground shell PID to re-verify live before writing into an existing pane. */
  expectedPid?: number;
}

export interface ProcessIdentityCapability {
  /** Backend can supply stable process identity (PID + start/instance token) for local panes. */
  readonly local: boolean;
  /** Backend can supply genuine remote-host-scoped process identity (without local `/proc`) for remote panes. */
  readonly remote: boolean;
}

/** Pre-write verification mode supported for guarded keystroke delivery (`guardedSendKeys`). */
export type GuardedWriteCapability = "atomic" | "best-effort" | "none";

/**
 * Capability descriptor reported by a pane backend (or resolved for a specific `paneId` by a composite backend).
 */
export interface BackendCapabilities {
  /** Backend supports closing an individual pane (`pane.close`). */
  readonly closePane: boolean;
  /** Process identity verification support for local vs. remote panes. */
  readonly processIdentity: ProcessIdentityCapability;
  /** Pre-write verification mode supported for guarded keystroke delivery. */
  readonly guardedWrite: GuardedWriteCapability;
  /** Backend supports interactive CLI terminal attach (e.g. `herdr-core attach`, `tmux attach-session`). */
  readonly terminalAttach: boolean;
  /**
   * Backend preserves ANSI/VT styling attributes on `pane.read({ strip_ansi: false })`
   * (e.g. tmux `capture-pane -e`, Rex `capture --format=vt`), enabling dim-placeholder
   * distinction and split post-paste screen verification before guarded Enter.
   */
  readonly ansiScreenRead: boolean;
  /**
   * Backend without `ansiScreenRead` can still answer `pane.observe_styled`. Only used to prove that one-line text in
   * the input box is a dim suggestion or a typed draft; it never stands in for `pane.read` or enables the split-paste path.
   */
  readonly styledObservation?: boolean;
  /**
   * Backend implements native structured interrupt (`pane.interrupt`, e.g. `herdr-core`
   * `terminal.interrupt`), which picks the stop key based on OSC 7501 status reporting and
   * returns an observed outcome instead of blind raw keystrokes.
   */
  readonly nativeInterrupt?: boolean;
  /**
   * Backend needs `pane.reset_terminal` after a SIGTERM stop returns a pane to an idle shell (Rex: the verified shell
   * prints the leave-alternate-screen / pop-Kitty / paste / modifyOtherKeys-off sequences so `agent.start`'s
   * alternate-screen guard passes). It must keep the scrollback: never use a backend's own terminal reset.
   */
  readonly resetTerminal?: boolean;
  /**
   * Backend can report a live session reference for this pane (e.g. via OSC 7577 resume records)
   * without relying on local open-FD inspection. `false` means the pane deterministically lacks a
   * live session-ref channel; `true` means one is available (or assumed available when status is
   * unknown); `undefined` means unknown.
   */
  readonly liveSessionRef?: boolean;
  /**
   * Backend submits directly (without ANSI split paste-verify-Enter) and requires a recognised
   * TUI input box before writing (`herdr-core` `terminal.send`). When true, an unrecognised
   * screen (no input-box chrome) or failed screen read refuses with `not_written` instead of
   * typing into an open TUI panel or dialog.
   */
  readonly requireRecognisedInputBox?: boolean;
}

/**
 * Typed operations a terminal multiplexer backend implements (`herdr-core`, Rex, tmux).
 * `request()` on each backend is {@link dispatchBackendRequest} over these methods.
 */
export interface PaneBackend {
  capabilities(paneId?: string): BackendCapabilities;
  request<M extends BackendMethod>(
    method: M,
    params?: BackendParams[M],
    options?: RequestOptions,
  ): Promise<BackendResults[M]>;
  ping(options?: RequestOptions): Promise<PingResult>;
  integrationList(options?: RequestOptions): Promise<IntegrationListResult>;
  listWorkspaces(options?: RequestOptions): Promise<WorkspaceListResult>;
  createWorkspace(params: { cwd?: string; label?: string }, options?: RequestOptions): Promise<WorkspaceCreatedResult>;
  closeWorkspace(workspaceId: string, options?: RequestOptions): Promise<OkResult>;
  listTabs(options?: RequestOptions): Promise<TabListResult>;
  createTab(params: { workspaceId?: string; cwd?: string; label?: string }, options?: RequestOptions): Promise<TabCreatedResult>;
  closeTab(tabId: string, options?: RequestOptions): Promise<OkResult>;
  listPanes(options?: RequestOptions, fresh?: boolean, paneId?: string): Promise<PaneListResult>;
  /** Optional: backends without a pane-close primitive reject `pane.close` as unknown. */
  closePane?(paneId: string, options?: ClosePaneOptions): Promise<OkResult>;
  paneProcessInfo(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessInfoResult>;
  inspectProcessIdentity(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessIdentityResult>;
  readPane(paneId: string, read: PaneReadOptions, options?: RequestOptions): Promise<PaneReadResult>;
  /** Optional: backends whose `pane.read` keeps styling reject `pane.observe_styled` as unknown. */
  observeStyledScreen?(paneId: string, options?: RequestOptions): Promise<PaneStyledScreenResult>;
  paneSendKeys(paneId: string, keys: readonly string[], options?: SendKeysOptions): Promise<OkResult>;
  /** Optional: backends without a terminal-mode reset primitive reject `pane.reset_terminal` as unknown. */
  resetTerminal?(paneId: string, options?: ResetTerminalOptions): Promise<OkResult>;
  /** Optional: backends without a native interrupt primitive reject `pane.interrupt` as unknown. */
  interruptPane?(paneId: string, options?: InterruptPaneOptions): Promise<PaneInterruptResult>;
  guardedSendKeys(
    paneId: string,
    expectedScreenHash: string,
    keys: readonly string[],
    options?: GuardedSendKeysOptions,
  ): Promise<GuardedSendKeysResult>;
  sendText(paneId: string, text: string, options?: SendTextOptions, bracketed?: boolean): Promise<OkResult>;
  /** `terminalId`: a session validating its bound pane; a backend may read that pane's host live and strictly. `paneOnly`: skip full-host fallback when the target pane has no agent. */
  agentList(options?: RequestOptions, terminalId?: string, paneOnly?: boolean): Promise<AgentListResult>;
  agentGet(target: string, options?: RequestOptions): Promise<AgentInfoResult>;
  renameAgent(target: string, name: string | null, options?: RequestOptions): Promise<AgentInfoResult>;
  startAgent(params: StartAgentParams, options?: RequestOptions): Promise<AgentStartedResult>;
  agentPrompt(
    params: { target: string; text: string; allowWorking?: boolean },
    options?: RequestOptions,
  ): Promise<AgentPromptedResult>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * Route one `request(method, params)` call to the matching typed {@link PaneBackend} operation.
 * Params may arrive untyped at runtime (composite fan-out, wire replies), so each field is coerced defensively.
 */
export function dispatchBackendRequest<M extends BackendMethod>(
  backend: PaneBackend,
  backendName: string,
  method: M,
  params?: BackendParams[M],
  options: RequestOptions = {},
): Promise<BackendResults[M]> {
  const raw = (params ?? {}) as Record<string, unknown>;
  const dispatch = (): Promise<BackendResults[BackendMethod]> => {
    switch (method) {
      case "ping":
        return backend.ping(options);
      case "integration.list":
        return backend.integrationList(options);
      case "workspace.list":
        return backend.listWorkspaces(options);
      case "workspace.create":
        return backend.createWorkspace({ cwd: str(raw.cwd), label: str(raw.label) }, options);
      case "workspace.close":
        return backend.closeWorkspace(String(raw.workspace_id ?? ""), options);
      case "tab.list":
        return backend.listTabs(options);
      case "tab.create":
        return backend.createTab(
          { workspaceId: str(raw.workspace_id), cwd: str(raw.cwd), label: str(raw.label) },
          options,
        );
      case "tab.close":
        return backend.closeTab(String(raw.tab_id ?? ""), options);
      case "pane.list": {
        const paneId = str(raw.pane_id);
        return paneId !== undefined
          ? backend.listPanes(options, raw.fresh === true, paneId)
          : backend.listPanes(options, raw.fresh === true);
      }
      case "pane.close": {
        if (!backend.closePane) break;
        let expectedPid: number | undefined;
        if (raw.expected_pid !== undefined) {
          if (
            typeof raw.expected_pid !== "number" ||
            !Number.isSafeInteger(raw.expected_pid) ||
            raw.expected_pid <= 0
          ) {
            return Promise.reject(
              new BackendError("invalid_params", `Invalid expected_pid: ${String(raw.expected_pid)}`),
            );
          }
          expectedPid = raw.expected_pid;
        }
        return backend.closePane(
          String(raw.pane_id ?? ""),
          expectedPid !== undefined ? { ...options, expectedPid } : options,
        );
      }
      case "pane.process_info":
        return backend.paneProcessInfo(String(raw.pane_id ?? ""), options, raw.cached === true);
      case "pane.process_identity":
        return backend.inspectProcessIdentity(String(raw.pane_id ?? ""), options, raw.cached === true);
      case "pane.read":
        return backend.readPane(
          String(raw.pane_id ?? ""),
          {
            source: str(raw.source),
            lines: typeof raw.lines === "number" ? raw.lines : undefined,
            stripAnsi: typeof raw.strip_ansi === "boolean" ? raw.strip_ansi : true,
          },
          options,
        );
      case "pane.observe_styled":
        if (!backend.observeStyledScreen) break;
        return backend.observeStyledScreen(String(raw.pane_id ?? ""), options);
      case "pane.send_keys": {
        const checkWritable = raw.check_writable === true ? true : undefined;
        const expectedPid =
          typeof raw.expected_pid === "number" && Number.isFinite(raw.expected_pid) && raw.expected_pid > 0
            ? raw.expected_pid
            : undefined;
        return backend.paneSendKeys(
          String(raw.pane_id ?? ""),
          Array.isArray(raw.keys) ? raw.keys.map(String) : [],
          checkWritable || expectedPid !== undefined
            ? {
                ...options,
                ...(checkWritable ? { checkWritable: true } : {}),
                ...(expectedPid !== undefined ? { expectedPid } : {}),
              }
            : options,
        );
      }
      case "pane.reset_terminal": {
        if (!backend.resetTerminal) break;
        let expectedPid: number | undefined;
        if (raw.expected_pid !== undefined) {
          if (
            typeof raw.expected_pid !== "number" ||
            !Number.isSafeInteger(raw.expected_pid) ||
            raw.expected_pid <= 0
          ) {
            return Promise.reject(
              new BackendError("invalid_params", `Invalid expected_pid: ${String(raw.expected_pid)}`),
            );
          }
          expectedPid = raw.expected_pid;
        }
        return backend.resetTerminal(
          String(raw.pane_id ?? ""),
          expectedPid !== undefined ? { ...options, expectedPid } : options,
        );
      }
      case "pane.interrupt": {
        if (!backend.interruptPane) break;
        const expectedPid =
          typeof raw.expected_pid === "number" && Number.isFinite(raw.expected_pid) ? raw.expected_pid : undefined;
        const timeoutMs =
          typeof raw.timeout_ms === "number" && Number.isFinite(raw.timeout_ms) && raw.timeout_ms > 0
            ? raw.timeout_ms
            : undefined;
        return backend.interruptPane(String(raw.pane_id ?? ""), {
          ...options,
          ...(expectedPid !== undefined ? { expectedPid } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
      }
      case "pane.guarded_send_keys": {
        const screenParam =
          raw.screen && typeof raw.screen === "object" && !Array.isArray(raw.screen)
            ? (raw.screen as Record<string, unknown>)
            : undefined;
        const screen: PaneReadOptions | undefined = screenParam
          ? {
              source: str(screenParam.source),
              lines: typeof screenParam.lines === "number" ? screenParam.lines : undefined,
              stripAnsi: typeof screenParam.strip_ansi === "boolean" ? screenParam.strip_ansi : true,
            }
          : undefined;
        const expectedPid =
          typeof raw.expected_pid === "number" && Number.isFinite(raw.expected_pid) ? raw.expected_pid : undefined;
        const rawHashMode = raw.screen_hash_mode;
        if (rawHashMode !== undefined && !isGuardedScreenHashMode(rawHashMode)) {
          return Promise.reject(
            new BackendError("invalid_params", `Invalid screen_hash_mode: ${String(rawHashMode)}`),
          );
        }
        return backend.guardedSendKeys(
          String(raw.pane_id ?? ""),
          String(raw.expected_screen_hash ?? ""),
          Array.isArray(raw.keys) ? raw.keys.map(String) : [],
          {
            ...options,
            ...(expectedPid !== undefined ? { expectedPid } : {}),
            ...(screen ? { screen } : {}),
            ...(rawHashMode !== undefined ? { screenHashMode: rawHashMode } : {}),
            ...(raw.mark_prompt_submitted === true ? { markPromptSubmitted: true } : {}),
          },
        );
      }
      case "pane.send_text": {
        let expectedPid: number | undefined;
        if (raw.expected_pid !== undefined) {
          if (
            typeof raw.expected_pid !== "number" ||
            !Number.isSafeInteger(raw.expected_pid) ||
            raw.expected_pid <= 0
          ) {
            return Promise.reject(
              new BackendError("invalid_params", `Invalid expected_pid: ${String(raw.expected_pid)}`),
            );
          }
          expectedPid = raw.expected_pid;
        }
        return backend.sendText(
          String(raw.pane_id ?? ""),
          String(raw.text ?? ""),
          expectedPid !== undefined ? { ...options, expectedPid } : options,
          raw.bracketed === true,
        );
      }
      case "agent.list":
        return raw.pane_only === true
          ? backend.agentList(options, str(raw.terminal_id), true)
          : backend.agentList(options, str(raw.terminal_id));
      case "agent.get":
        return backend.agentGet(String(raw.target ?? ""), options);
      case "agent.rename":
        return backend.renameAgent(String(raw.target ?? ""), str(raw.name) ?? null, options);
      case "agent.start": {
        let expectedPid: number | undefined;
        if (raw.expected_pid !== undefined) {
          if (
            typeof raw.expected_pid !== "number" ||
            !Number.isSafeInteger(raw.expected_pid) ||
            raw.expected_pid <= 0
          ) {
            return Promise.reject(
              new BackendError("invalid_params", `Invalid expected_pid: ${String(raw.expected_pid)}`),
            );
          }
          expectedPid = raw.expected_pid;
        }
        return backend.startAgent(
          {
            name: str(raw.name),
            kind: String(raw.kind ?? ""),
            paneId: str(raw.pane_id),
            workspaceId: str(raw.workspace_id),
            tabId: str(raw.tab_id),
            cwd: str(raw.cwd),
            args: Array.isArray(raw.args) ? raw.args.map(String) : [],
            ...(expectedPid !== undefined ? { expectedPid } : {}),
          },
          options,
        );
      }
      case "agent.prompt":
        return backend.agentPrompt(
          {
            target: String(raw.target ?? ""),
            text: String(raw.text ?? ""),
            ...(raw.allowWorking === true ? { allowWorking: true } : {}),
            ...(raw.bracketed === true ? { bracketed: true } : {}),
            ...(typeof raw.expected_pid === "number" && Number.isFinite(raw.expected_pid)
              ? { expectedPid: raw.expected_pid }
              : {}),
          },
          options,
        );
    }
    return Promise.reject(
      new BackendError("unknown_method", `${backendName} backend does not implement method: ${String(method)}`),
    );
  };
  // The backends' `request()` used to be `async`, so a coercion that throws (e.g. `String()` on a
  // null-prototype object) surfaced as a rejection; keep that contract for callers such as composite fan-out.
  try {
    return dispatch() as Promise<BackendResults[M]>;
  } catch (error) {
    return Promise.reject(error);
  }
}
