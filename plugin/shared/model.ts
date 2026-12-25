/** Launch selection for using the harness's own configured model, even before discovery. */
export const NATIVE_DEFAULT_MODEL = "native-default";

/** `config.options` key on a create that binds an existing backend agent instead of launching one: `{ terminalId, paneId? }`. */
export const MUX_BIND_OPTION = "muxBind";

/**
 * Internal `config.options` (`providerOptions`) key emitted by a validated Mux session so Paseo's
 * client-side `/clear` and `/new` (`buildDraftAgentSetup`, which clones `agent.options` into the
 * replacement draft before archiving the old agent) preserve which pane to reset in place:
 * `{ terminalId, paneId?, agentId }`.
 */
export const MUX_ORIGIN_OPTION = "muxOrigin";

/** `config.options` / `providerOptions` key selecting the target backend on a new launch: `"auto" | "herdr-core" | "rex" | "tmux"`. */
export const MUX_BACKEND_OPTION = "muxBackend";

/** `config.options` / `providerOptions` key targeting an existing backend workspace id on a new launch (creates a tab directly in that workspace). */
export const MUX_WORKSPACE_OPTION = "muxWorkspaceId";

/**
 * One-shot `config.options` / `providerOptions` key on a new launch: the id of a saved session of this agent and folder to
 * resume, as `mux.sessions.list` reported it. The server looks it up again; it is never used as a path or command text.
 */
export const MUX_RESUME_OPTION = "muxResume";
