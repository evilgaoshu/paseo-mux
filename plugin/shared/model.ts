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
