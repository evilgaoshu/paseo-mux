import type {
  AgentInfoResult,
  AgentListResult,
  AgentPromptedResult,
  IntegrationListResult,
  PaneListResult,
  PaneProcessIdentityResult,
  PaneProcessInfoResult,
  PaneReadResult,
  PingResult,
  TabListResult,
  WorkspaceListResult,
} from "./protocol.js";
import { BackendError, type RequestOptions } from "./types.js";

/**
 * The request vocabulary every pane backend understands, with its parameters. `request(method, params)`
 * is type-checked against this map; the composite backend routes by it and test fakes answer it.
 */
export interface BackendParams {
  ping: Record<string, never>;
  "integration.list": Record<string, never>;
  "workspace.list": Record<string, never>;
  /** `focus` is accepted for wire compatibility; no current backend changes focus on create. */
  "workspace.create": { cwd?: string; label?: string; focus?: boolean };
  "workspace.close": { workspace_id: string };
  "tab.list": { workspace_id?: string };
  "tab.create": { workspace_id?: string; cwd?: string; label?: string; focus?: boolean };
  "tab.close": { tab_id: string };
  "pane.list": { workspace_id?: string; tab_id?: string };
  "pane.close": { pane_id: string };
  /** `cached`: an overview read that may be served from a backend's short-lived cache; otherwise read live. */
  "pane.process_info": { pane_id: string; cached?: boolean };
  /** `cached`: an overview/dedup probe that may use a backend's short-lived cache; otherwise inspect live. */
  "pane.process_identity": { pane_id: string; cached?: boolean };
  "pane.read": { pane_id: string; source?: string; lines?: number; strip_ansi?: boolean };
  "pane.send_keys": { pane_id: string; keys: readonly string[] };
  "pane.send_text": { pane_id: string; text: string; bracketed?: boolean };
  "agent.list": { terminal_id?: string };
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
    /** Accepted for wire compatibility; current backends report readiness through status, not this timeout. */
    timeout_ms?: number;
  };
  "agent.prompt": { target: string; text: string; allowWorking?: boolean };
}

export type BackendMethod = keyof BackendParams;

/** A type-checked request runner: `request("pane.read", { pane_id, source: "visible" })`. */
export type BackendRequestFn = <M extends BackendMethod>(
  method: M,
  params?: BackendParams[M],
  options?: RequestOptions,
) => Promise<unknown>;

export interface PaneReadOptions {
  source?: string;
  lines?: number;
  stripAnsi: boolean;
}

export interface StartAgentParams {
  kind: string;
  name?: string;
  paneId?: string;
  workspaceId?: string;
  tabId?: string;
  cwd?: string;
  args?: readonly string[];
}

export interface ProcessIdentityCapability {
  /** Backend can supply stable process identity (PID + start/instance token) for local panes. */
  readonly local: boolean;
  /** Backend can supply genuine remote-host-scoped process identity (without local `/proc`) for remote panes. */
  readonly remote: boolean;
}

/** Pre-write verification mode supported for guarded keystroke delivery (prepared for C4). */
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
}

/**
 * Typed operations a terminal multiplexer backend implements (`herdr-core`, Rex, tmux).
 * `request()` on each backend is {@link dispatchBackendRequest} over these methods.
 */
export interface PaneBackend {
  capabilities(paneId?: string): BackendCapabilities;
  ping(options?: RequestOptions): Promise<PingResult>;
  integrationList(options?: RequestOptions): Promise<IntegrationListResult>;
  listWorkspaces(options?: RequestOptions): Promise<WorkspaceListResult>;
  createWorkspace(params: { cwd?: string; label?: string }, options?: RequestOptions): Promise<unknown>;
  closeWorkspace(workspaceId: string, options?: RequestOptions): Promise<unknown>;
  listTabs(options?: RequestOptions): Promise<TabListResult>;
  createTab(params: { workspaceId?: string; cwd?: string; label?: string }, options?: RequestOptions): Promise<unknown>;
  closeTab(tabId: string, options?: RequestOptions): Promise<unknown>;
  listPanes(options?: RequestOptions): Promise<PaneListResult>;
  /** Optional: backends without a pane-close primitive reject `pane.close` as unknown. */
  closePane?(paneId: string, options?: RequestOptions): Promise<unknown>;
  paneProcessInfo(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessInfoResult>;
  inspectProcessIdentity(paneId: string, options?: RequestOptions, cached?: boolean): Promise<PaneProcessIdentityResult>;
  readPane(paneId: string, read: PaneReadOptions, options?: RequestOptions): Promise<PaneReadResult>;
  paneSendKeys(paneId: string, keys: readonly string[], options?: RequestOptions): Promise<unknown>;
  sendText(paneId: string, text: string, options?: RequestOptions, bracketed?: boolean): Promise<unknown>;
  /** `terminalId`: a session validating its bound pane; a backend may read that pane's host live and strictly. */
  agentList(options?: RequestOptions, terminalId?: string): Promise<AgentListResult>;
  agentGet(target: string, options?: RequestOptions): Promise<AgentInfoResult>;
  renameAgent(target: string, name: string | null, options?: RequestOptions): Promise<unknown>;
  startAgent(params: StartAgentParams, options?: RequestOptions): Promise<unknown>;
  agentPrompt(
    params: { target: string; text: string; allowWorking?: boolean },
    options?: RequestOptions,
  ): Promise<AgentPromptedResult>;
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/**
 * Route one `request(method, params)` call to the matching typed {@link PaneBackend} operation.
 * Params arrive untyped at runtime (composite fan-out, wire replies), so each field is coerced defensively.
 */
export function dispatchBackendRequest(
  backend: PaneBackend,
  backendName: string,
  method: string,
  params: Record<string, unknown> = {},
  options: RequestOptions = {},
): Promise<unknown> {
  switch (method) {
    case "ping":
      return backend.ping(options);
    case "integration.list":
      return backend.integrationList(options);
    case "workspace.list":
      return backend.listWorkspaces(options);
    case "workspace.create":
      return backend.createWorkspace({ cwd: str(params.cwd), label: str(params.label) }, options);
    case "workspace.close":
      return backend.closeWorkspace(String(params.workspace_id ?? ""), options);
    case "tab.list":
      return backend.listTabs(options);
    case "tab.create":
      return backend.createTab(
        { workspaceId: str(params.workspace_id), cwd: str(params.cwd), label: str(params.label) },
        options,
      );
    case "tab.close":
      return backend.closeTab(String(params.tab_id ?? ""), options);
    case "pane.list":
      return backend.listPanes(options);
    case "pane.close":
      if (!backend.closePane) break;
      return backend.closePane(String(params.pane_id ?? ""), options);
    case "pane.process_info":
      return backend.paneProcessInfo(String(params.pane_id ?? ""), options, params.cached === true);
    case "pane.process_identity":
      return backend.inspectProcessIdentity(String(params.pane_id ?? ""), options, params.cached === true);
    case "pane.read":
      return backend.readPane(
        String(params.pane_id ?? ""),
        {
          source: str(params.source),
          lines: typeof params.lines === "number" ? params.lines : undefined,
          stripAnsi: typeof params.strip_ansi === "boolean" ? params.strip_ansi : true,
        },
        options,
      );
    case "pane.send_keys":
      return backend.paneSendKeys(
        String(params.pane_id ?? ""),
        Array.isArray(params.keys) ? params.keys.map(String) : [],
        options,
      );
    case "pane.send_text":
      return backend.sendText(String(params.pane_id ?? ""), String(params.text ?? ""), options, params.bracketed === true);
    case "agent.list":
      return backend.agentList(options, str(params.terminal_id));
    case "agent.get":
      return backend.agentGet(String(params.target ?? ""), options);
    case "agent.rename":
      return backend.renameAgent(String(params.target ?? ""), str(params.name) ?? null, options);
    case "agent.start":
      return backend.startAgent(
        {
          name: str(params.name),
          kind: String(params.kind ?? ""),
          paneId: str(params.pane_id),
          workspaceId: str(params.workspace_id),
          tabId: str(params.tab_id),
          cwd: str(params.cwd),
          args: Array.isArray(params.args) ? params.args.map(String) : [],
        },
        options,
      );
    case "agent.prompt":
      return backend.agentPrompt(
        {
          target: String(params.target ?? ""),
          text: String(params.text ?? ""),
          ...(params.allowWorking === true ? { allowWorking: true } : {}),
        },
        options,
      );
  }
  return Promise.reject(new BackendError("unknown_method", `${backendName} backend does not implement method: ${method}`));
}
