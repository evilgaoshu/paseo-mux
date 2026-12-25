# Maintainer Runbook

For maintainers and contributors. Use this runbook to localize a production or QA failure to a concrete cause, source file, and regression test within **one hour**.

- End-user symptoms and fixes live in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
- Module layout, turn lifecycle, and delivery contracts live in [ARCHITECTURE.md](ARCHITECTURE.md).

## Before you start: what observability exists today

Collect these three artefacts first:

1. **Redacted diagnostics JSON** (`mux.diagnostics` RPC, or **Settings → Plugins → Mux → Diagnostics → Bug report info → Copy diagnostics**). Allowlisted fields are constructed in `plugin/server/diagnostics.ts` (schema in `plugin/shared/rpc.ts`, handler in `plugin/server/rpc-overview.ts`):
   - `pluginVersion`, `nodeVersion`, `piEnabled`, `enabledHarnesses`
   - `backend`: `{ connected, version, error }` (`error` capped at 300 chars)
   - `backends`: `{ mode, herdrCore?, tmux, rex? }` (`rex` is Experimental) — per backend: `enabled`, `available`, `reason` (`"ready" | "not_installed" | "not_running" | "failed"`), `configured`, `wasAvailable`, `version`, `terminals` / `sessions`, `remoteTerminals` (herdr-core), `error`
   - `companion` and `companions[id]`: `{ state: "current" | "outdated" | "missing" | "foreign" | "unknown", path? }`
   - `sessionHooks[id]`: `{ state: "not_installed" | "current" | "outdated" | "unknown", available }`
   - `paseoUsageGuard`: `{ configPath, usageEnabled, safe, warning }`
   - `cliVersions`, `compatWarnings`
   - `hookStatusComparison` (local tmux + Claude shadow counters only)
   - `hookStatusResolution` (opt-in `preferHookStatus` hit/fallback counters with `fallbackReasons` and `byBackend` totals)
   - `hookDecisions` (live synchronous hook approval broker counters: `active`, `admitted`, `allowed`, `denied`, `fallbacks`, `cancelled`, `expired`, `disconnected`, `uncertain`, `capacityRejected`; omitted when all zero)
   - `observability` (privacy-safe aggregate counters and bounded summaries, omitted when empty; schema in `plugin/shared/observability.ts`, store in `plugin/server/observability.ts`): `delivery`, `sessions` (including up to 10 `recentFreezes` with allowlisted `{ at, paneId, adapter, reason }`), `dedup`, `sessionRef`, `transcript`, `unseen`, `approvals`, and `hookStatus`
   - `agents[]`: `{ paneId, inputReady, inputMode: "companion" | "degraded" | "readonly" | null, blockingSubprocess?: { command, elapsedSec } }` plus optional allowlisted metadata fields (`agent`, `status`, `plain`, `pid`, `tty`, `finishedUnseen`, `sessionRefLayer`)
   - `counts`: `{ agents, inputReady, degraded, readOnly, unknown }`
2. **Plugin logs** (`paseo plugin logs paseo-mux` and `$PASEO_HOME/daemon.log` — the plugin writes no standalone log file and performs no custom log rotation; all output flows through Paseo daemon stdout/stderr capture).
   - **Structured logger (`plugin/server/log.ts`):** emits single-line `key=value` entries prefixed with `[paseo-mux:<subsystem>] level=<level> event=<event> ...`.
     - `debug`, `info`, and `warn` are routed to `console.log` (`stdout`) so routine warnings stay visible without tripping stderr log gates; `error` is routed to `console.error` (`stderr`) and reserved for unexpected errors.
     - `debug` output is opt-in via `PASEO_MUX_DEBUG` (`1`, `true`, `*`, or a comma-separated list of the 13 subsystem names: `approvals`, `backend`, `dedup`, `hook-decision`, `hook-status`, `notify`, `poller`, `prompt`, `session`, `session-ref`, `status`, `transcript`, `unseen`).
     - Built-in per-key rate limiting (default `60_000 ms` window, `5` per window, `512` keys) suppresses repetitive bursts and appends `suppressed=<N>` on the next allowed emission.
     - Hard privacy guard: strips ANSI/control characters, caps string values to 80 chars, redacts forbidden field keys (prompts, screen text, commands, transcripts, tokens, secrets, etc.) to `[redacted]`, and extracts error codes via `extractErrorCode` (never raw `err.message`).
   - **Periodic/on-demand summary lines & legacy `console.*` lines:** `StatePoller` (every 5 min when changed, `plugin/server/rpc-state-poll.ts`) and `mux.diagnostics` (`plugin/server/rpc-overview.ts`) also emit single-line `[paseo-mux] hookStatusComparison: ...` and `[paseo-mux] hookStatusResolution: ...` summaries via `console.log` when samples exist. Three legacy `console.*` lines also remain in `plugin/server/`:
     - `plugin/server/metadata-mirror.ts`: `[paseo-mux] failed to mirror agent metadata for <agentId>: <detail>` (`console.warn`)
     - `plugin/server/rpc-quota.ts`: `[mux-harness] <rpcName> invoked (<adapter.id>)` (`console.log`)
     - `plugin/server/rpc-quota.ts`: `[mux-harness] <rpcName> (<adapter.id>) failed: <detail>` (`console.error`)
   - Check `paseo plugin logs paseo-mux` for structured `[paseo-mux:<subsystem>]` lines, uncaught exceptions, bundle/startup failures, or the legacy lines above, then use `mux.diagnostics` and the backend CLI / state-file probes below.
3. **Exact chat error / notice text and client console** (client `console.warn` only logs `[mux] Reconnect failed for <agentId>: <reason>` in `plugin/client/home.tsx` and `[mux] Couldn't refresh <label> quota: <message>` in `plugin/client/shortcuts.ts`).

---

## 1. Prompt delivery failures (`not_written` / `written_not_submitted` / `delivery_uncertain`)

All failed `session.prompt_result` events carry `PromptErrorCode` (`plugin/server/harness/types.ts`): `"not_written" | "written_not_submitted" | "delivery_uncertain"`. Never retry `written_not_submitted` or `delivery_uncertain` — `PromptController` caches them for up to 64 `clientMessageId` entries per session (`MAX_PROMPT_RESULT_CACHE`, `plugin/server/prompt.ts`), while `not_written` is intentionally uncached so retries proceed once the blocker clears.

### Start here

1. Check `paseo plugin logs paseo-mux` for structured `[paseo-mux:prompt]` log lines (all emitted on `stdout`; zero prompt text, screen contents, commands, tokens, or raw `err.message` are ever logged):
   - **Outcome choke point (`plugin/server/prompt.ts`, `plugin/server/prompt-idempotency.ts`):**
     - `event=delivery_accepted` (`info`): `paneId`, `terminalId`, `adapter`, `delivery`, `outcome` (`turn` / `steer`), optional `pastedCount`
     - `event=delivery_failed` (`warn`): `paneId`, `terminalId`, `adapter`, `delivery`, `code` (`not_written` / `written_not_submitted` / `delivery_uncertain`), `reason`, optional `backendErrorCode`, optional `pastedCount`
     - `event=delivery_uncertain` (`warn`): `paneId`, `terminalId`, `adapter`, `delivery`, `code=delivery_uncertain`, `reason`, optional `backendErrorCode`, optional `pastedCount`
     - `event=classify_delivery_error` (`warn`): `terminalId`, `backendErrorCode`, `outcome` (`rejected` / `uncertain`)
     - `event=classify_delivery_mismatch` (`warn`): `terminalId`, `reason` (`schema_invalid` / `terminal_mismatch` / `agent_kind_mismatch` / `session_ref_mismatch`), `outcome=uncertain`
     - `event=ended_turn_replay` (`warn`): `paneId`, `terminalId`, `adapter`, `delivery`, `code=delivery_uncertain`, `reason=ended_turn_replay`, `turnEndState`
   - **TUI split-verify & pre-send guards (`plugin/server/harness/tui-prompt.ts`):**
     - `event=screen_read_failed` (`warn`): `phase` (`check_input` / `pre_send` / `pre_send_attachments` / `post_paste`), `paneId`, `adapter`, `backendErrorCode` or `reason=schema_invalid`
     - `event=occupant_check_failed` (`warn`): `paneId`, `adapter`, `phase` (`agent_get` / `process_info`), `backendErrorCode` or `reason` (`schema_invalid` / `launch_pending` / `not_occupant` / `agent_blocked` / `foreground_unknown` / `pid_mismatch`)
     - `event=pre_send_guard_rejected` (`warn`): `paneId`, `adapter`, `phase`, `preParsedKind` (`draft` / `bash_mode` / `completion_menu`), optional `hasAttachments`
     - `event=pre_send_lexical_rejected` (`warn`): `paneId`, `adapter`, `phase`, `lexicalHazardKind` (`control_char` / `leading_bang` / `trailing_mention`), optional `hasAttachments`
     - `event=send_text_failed` (`warn`), `event=post_paste_verify_failed` (`warn`, `verifyReason`), `event=guarded_enter_rejected` (`warn`, `guardedCode`), `event=guarded_enter_retried` (`info`, `attempts`; the screen changed before Enter, which was then sent after the input box was verified again), `event=guarded_enter_failed` (`warn`), `event=agent_prompt_failed` (`warn`, `backendErrorCode`)
   - **Image paste & interrupt (`plugin/server/prompt-image-paste.ts`, `plugin/server/prompt-interrupt.ts`):**
     - `event=image_paste_fallback` (`info`), `event=image_paste_aborted` / `image_paste_rejected` / `image_paste_error` / `image_paste_partial_failed` / `image_paste_pre_enter_read_failed` / `image_paste_pre_enter_validate_failed` / `image_paste_pre_enter_refused` / `image_paste_guarded_enter_rejected` / `image_paste_guarded_enter_failed` (`warn`)
     - `event=native_interrupt_downgraded` (`info`, `backendErrorCode=unknown_method`), `event=interrupt_still_working` / `native_interrupt_reply_invalid` / `interrupt_adapter_outcome` / `interrupt_failed` (`warn`), `event=interrupt_watch_reconcile_failed` (`debug`, enable via `PASEO_MUX_DEBUG=prompt`)
   - **Turn reservation lifecycle (`plugin/server/turns.ts`):**
     - `event=pending_uncertain` (`warn`), `event=uncertain_reservation_failed` (`warn`, `reason=foreign_user_entry|idle_settled`, `code=delivery_uncertain`), `event=uncertain_reservation_canceled` (`info`), `event=unknown_status_expired` (`warn`), `event=binding_lost_turn_failed` (`warn`), `event=disconnected_turn_expired` (`warn`, `elapsedMs`)
   - **Pi companion socket (`plugin/server/harness/pi/input.ts`):**
     - `event=pi_companion_call_failed` (`warn`, `op=submit|steer|abort`, `pid`, `failureKind`, `wrote`, `outcome`), `event=pi_companion_refused` (`warn`, `refusalCode`, `wrote=true`), `event=pi_companion_rejected` (`warn`, `reason`, `wrote=false`), `event=pi_companion_uncertain` (`warn`, `reason`, `wrote=true`)
2. Check `mux.diagnostics`:
   - `observability.delivery`: `{ accepted, notWritten, writtenNotSubmitted, deliveryUncertain, byReason }` (omitted when all counters are zero)
   - `backend.connected` and `backends.<name>.{available, reason, error}`
   - `agents[]` entry for the pane: `inputReady`, `inputMode` (`"companion" | "degraded" | "readonly" | null`), `blockingSubprocess`
   - `companions.pi.state` (for Pi)
3. Inspect the exact `ProviderError.code` and message on the failed prompt or `session.notice` (`id: "prompt-uncertain"`).

### Decision tree

```
Prompt failed
├─ Code is `not_written` (0 bytes reached PTY; safe to retry)
│  ├─ Message says "This pane conversation is read-only..." / "This conversation is read-only..."
│  │  └─ Session is frozen → jump to Section 2. (`plugin/server/prompt.ts`)
│  ├─ Message says "Input is suspended until the terminal backend and the bound native session are reconciled"
│  │  └─ Transient disconnect (`state.connected === false`); check `diagnostics.backends.*` (`plugin/server/prompt.ts`, `plugin/server/live-session.ts`)
│  ├─ Message says "Agent is already working" / "Waiting for approval..." / "The active conversation has an unfinished or unknown turn..." / steer gate message
│  │  └─ Admission or steer state check rejected before write (`plugin/server/prompt.ts`)
│  ├─ Message says "Terminal input shows \"...\", which may be an unsent draft or ... grey suggestion"
│  │  └─ `herdr-core` one-line refusal whose style could not be read; `[paseo-mux:prompt]` `event=draft_style_observed` logs the verdict (`plugin/server/harness/prompt-guard-observe.ts`, `plugin/server/herdr-core/paint.ts`)
│  ├─ Message says "Terminal input already has a draft..." / "...shell/bash mode..." / "...open completion menu..." / "Prompt ends with \"@...\"" / "Prompt starts with \"!\"" / "Prompt contains a control character"
│  │  └─ On `herdr-core`, `event=draft_style_observed` with `reason=draft` means the one-line text was proven to be typed; `not_dim` / `unknown` never refuse an ordinary message
│  │  └─ Pre-send TUI box check or lexical guard (`plugin/server/harness/tui-prompt.ts`, `plugin/server/harness/prompt-guards.ts`, `plugin/server/harness/pi/adapter.ts`)
│  ├─ Message says "Local image and file attachments cannot be sent to a remote terminal pane"
│  │  └─ Remote pane attachment guard (`plugin/server/prompt.ts`)
│  ├─ Message mentions transcript too large / cannot be read safely
│  │  └─ Unreadable transcript gate (`plugin/server/prompt.ts`, `plugin/server/harness/transcript-unreadable.ts`)
│  ├─ Backend returned a `DEFINITE_PRE_WRITE_ERRORS` code (`agent_not_ready`, `agent_blocked`, `agent_not_found`, `pane_not_found`, `process_changed`, `empty_agent_prompt`, `invalid_params`, `ambiguous_agent_target`, `hc_unsupported`, `unknown_method`)
│  │  └─ Check tmux copy-mode/dead pane (`plugin/server/tmux/exec.ts`), Rex password input (`plugin/server/rex/parse.ts`) or multi-line without bracketed paste (`plugin/server/rex/agents.ts`), bare shell foreground (`plugin/server/shell.ts`), or live occupant re-check (`plugin/server/harness/tui-prompt.ts`, `plugin/server/backend/types.ts`)
│  └─ Pi with companion: `wrote === false` (`no_socket`, `connect_refused`, `verifiedToken` mismatch, or companion `type: "rejected"`)
│     └─ Inspect `diagnostics.companions.pi.state` and `pi-input-<pid>/sock` (`plugin/server/harness/pi/input.ts`)
│
├─ Code is `written_not_submitted` (text or image paths ARE in the input box; Enter NOT sent)
│  ├─ TUI non-steer split-verify path on `tmux` or `Rex` (`ansiScreenRead && guardedWrite !== "none"`):
│  │  ├─ "...a completion menu opened after pasting" (`completion_menu`)
│  │  ├─ "...the terminal switched to shell/bash mode after pasting" (`bash_mode`)
│  │  ├─ "...the input box did not match the pasted text" (`mismatch` — hidden draft, dropped chars, or collapsed paste badge count mismatch)
│  │  └─ "...Paseo could not verify the input box after pasting" (`unrecognised` — post-paste `pane.read` failed or box chrome lost; check `[paseo-mux:prompt] event=screen_read_failed phase=post_paste` for `backendErrorCode` / `reason=schema_invalid`)
│  │     └─ `plugin/server/harness/tui-prompt.ts`, `plugin/server/harness/prompt-guards.ts`
│  ├─ `pane.guarded_send_keys(["enter"])` returned `type: "rejected"`:
│  │  ├─ `screen_changed` ("...the terminal screen changed before Enter could be sent")
│  │  ├─ `process_changed` ("...the foreground process changed before Enter could be sent")
│  │  └─ `unavailable` ("...Paseo could not verify the terminal before pressing Enter: <detail>" — e.g. tmux copy-mode, Rex password mode, `foreground_unknown`)
│  │     └─ `plugin/server/backend/guarded-write.ts`, `plugin/server/tmux/client.ts`, `plugin/server/rex/client.ts`
│  └─ Image paste succeeded (`pastedCount > 0`), then validation, occupant check, follow-up text, or guarded Enter failed
│     └─ `plugin/server/prompt.ts`, `plugin/server/harness/tui-prompt.ts`
│
└─ Code is `delivery_uncertain` (bytes may have reached or submitted to the agent; NEVER resent)
   ├─ Notice `id: "prompt-uncertain"` ("Prompt delivery is uncertain"), followed after 15 s (`uncertainSettleMs`) by `session.turn` `state: "failed"` ("Paseo could not confirm the prompt reached the agent; it was not resent. Check the terminal.")
   │  └─ Reservation settled uncertain in `TurnTracker` (`plugin/server/turns.ts`, `plugin/server/session.ts`)
   ├─ Backend/transport error NOT in `DEFINITE_PRE_WRITE_ERRORS` after `deliveryStarted = true` (`hc_timeout` [90 s for `terminal.send`], `hc_unavailable`, `hc_closed`, `aborted`, `client_retired`, `payload_too_large`, malformed `agent.prompt` / `guarded_send_keys` reply)
   │  └─ `plugin/server/prompt.ts`, `plugin/server/harness/tui-prompt.ts`, `plugin/server/herdr-core/transport.ts`
   ├─ Partial image paste failure after `pastedCount > 0`
   │  └─ `plugin/server/prompt.ts`
   ├─ Pi companion failed after `wrote === true` (9 s submit / 5 s steer timeout, `io_error`, `protocol_mismatch`, `malformed_reply`, or companion `type: "uncertain"`)
   │  └─ `plugin/server/harness/pi/input.ts`
   └─ Duplicate `clientMessageId` replayed a previously ended non-completed turn (`endedTurnReplay`)
      └─ `plugin/server/prompt.ts`
```

### How to reproduce

- **`not_written`**: type a word into a `tmux` Claude/Codex input box without pressing Enter and send from Paseo; send `!ls` or `check @foo`; or enter `tmux` copy-mode (`Ctrl-b [`) and send.
- **`written_not_submitted`**: on `tmux` or `Rex`, trigger a screen change or popup during the 120 ms post-paste settle window before `pane.guarded_send_keys(["enter"])`.
- **`delivery_uncertain`**: stop/pause the backend daemon or drop the Pi companion socket mid-write (`wrote === true`).

### Existing tests to consult

- `plugin/test/prompt-delivery-guards.test.ts`
- `plugin/test/prompt-idempotency.test.ts`
- `plugin/test/prompt-image.test.ts`
- `plugin/test/guarded-send-keys.test.ts`
- `plugin/test/turns.test.ts`
- `plugin/test/transient-failure-freeze.test.ts`
- `plugin/test/pi-zero-turn.test.ts`

---

## 2. Chat unexpectedly frozen read-only (`freeze`)

`MuxHarnessSession.freeze(title, description, meta?)` (`plugin/server/session.ts`) is **irreversible**: it logs `[paseo-mux:session] level=warn event=session_frozen`, records the freeze in `observability.sessions`, sets `state.outcome = "readonly"`, sets `state.connected = false`, stops `LiveSession`, withdraws open approval cards, mirrors `outcome: "readonly"` into `agent.metadata.mux`, and emits a single warning `session.notice` (`id: "history-or-agent-unavailable"`).

### Start here

1. Check `paseo plugin logs paseo-mux` for structured `[paseo-mux:session]` lines (plus uncaught exceptions or `[paseo-mux] failed to mirror agent metadata`):
   - `level=warn event=session_frozen` — fields: `paneId`, `terminalId`, `adapter`, `reason` (`remote_unsupported`, `session_changed`, `agent_kind_changed`, `wrong_provider`, `agent_unavailable`, `missing_session_ref`, `transcript_unresolvable`, `occupant_replaced`, `pid_or_tty_changed`, `input_identity_changed`, `already_claimed`, `transcript_oversized`, `transcript_unsafe`, `conversation_branched`, `agent_restarted`, or an `InputValidationFreezeError` code), `prevPid`, `nextPid`, `ttyChanged`, `instanceChanged`, `refChanged`, `hasRef`
   - `level=warn event=session_disconnected` (rate-limited per terminal + reason) — fields: `paneId`, `terminalId`, `adapter`, `reasonCode` (`extractErrorCode(err)`, `observer_disconnected`, `events_lost`, `pane_moved`)
   - `level=info event=session_reconnected` — fields: `paneId`, `terminalId`, `adapter`
   - `level=warn event=foreground_unknown` (rate-limited per pane) — fields: `paneId`, `terminalId`, `adapter`
   - `level=warn event=session_ref_unreadable` (rate-limited per pane) — fields: `paneId`, `terminalId`, `adapter`; a source of the native session could not be read, so the chat disconnects and tries again instead of freezing
   - `level=warn event=pid_session_ref_error` / `event=predict_unresolvable_error` (rate-limited per pane) — fields: `paneId`, `terminalId`, `adapter`, `pid`, `backendErrorCode`
   - `level=info event=input_degraded` — fields: `paneId`, `terminalId`, `adapter`, `pid`
2. Check `mux.diagnostics`:
   - `observability.sessions`: live counts `active`, `readonly`, `connected`, `disconnected`, cumulative `freezes` and `transientDisconnects`, and bounded `recentFreezes` (up to 10 `{ at, paneId, adapter, reason }` entries)
   - `backends.<name>.{available, reason, error}`
   - `agents[]` for the `paneId` (`inputMode: "readonly"` vs missing pane)
   - `companions.pi.state` (for Pi)
3. First confirm whether the chat is **actually frozen** or **transiently disconnected**:
   - **Frozen:** notice `id: "history-or-agent-unavailable"` (permanent read-only).
   - **Transient disconnect (NOT frozen):** notice `id: "connectivity"`, title `Disconnected from <backend>` (delayed 15 s `connectivityNoticeDelayMs`, 5 min cooldown; active turn fails after 60 s `reconnectGiveUpMs` in `plugin/server/turns.ts`, or after 30 s `unknownBindingLossMs` of `"unknown"` status, **without** calling `freeze()`). `foreground_unknown`, `/proc` or `ps` probe errors, backend timeouts, and Pi companion socket `timeout`/`io_error` must stay transient and auto-recover with fast reconnect backoff (`1 s -> 2 s -> 4 s`, then steady-state every 10 s; `RECONCILE_DISCONNECTED_BACKOFF_MS` / `RECONCILE_DISCONNECTED_INTERVAL_MS` in `plugin/server/reconnect-backoff.ts`, re-exported from `plugin/server/live-session.ts`), resetting on recovery.

### Decision tree (by exact freeze notice title)

```
Chat emitted `session.notice` (`id: "history-or-agent-unavailable"`)
├─ "The bound agent was replaced"
│  ├─ Description: "The foreground process is not the bound harness; input is disabled."
│  │  └─ Agent exited to shell or another program took foreground (`!pid || !adapter.isOccupant(process)`). Check `pane.process_info` (`plugin/server/session.ts`, `plugin/server/shell.ts`)
│  ├─ Description: "The foreground process identity changed; no input will be sent to the replacement."
│  │  └─ Local PID or non-null TTY changed, or remote `procIdentity.pid !== pid` (`plugin/server/session.ts`)
│  ├─ Description: "The process-local input identity changed; no input will be sent to the replacement."
│  │  └─ `inspectInput` reported a different PID or `instanceId` (start time / companion token) (`plugin/server/session.ts`)
│  └─ Agent kind changed on the same terminal (`plugin/server/session.ts`)
│
├─ "The native session changed"
│  └─ Same agent kind, different `sessionRef` (e.g. user ran `/new`, `/clear`, or `/resume` in the terminal) (`plugin/server/session.ts`)
│
├─ "The bound agent was restarted"
│  └─ In-place restart replaced the PID via `pane-claims` (`plugin/server/pane-claims.ts`, `plugin/server/rpc-panes.ts`)
│
├─ "This <label> agent is already open in another conversation"
│  └─ Another live Paseo chat already holds the claim for this pane (`plugin/server/session.ts`)
│
├─ "This pane is handled by another provider"
│  └─ Pane resolved to a different `mux-*` adapter on initial validation (`plugin/server/session.ts`)
│
├─ "<label> agent unavailable" ("The bound agent is no longer present or recovery is ambiguous...")
│  └─ Bound terminal vanished and recovery by `sessionRef` found 0 or >1 matching agents, or the chat never held an `occupant` (`plugin/server/session.ts`)
│
├─ "Remote pane cannot be validated locally"
│  └─ Remote pane whose backend does not support remote process identity (`buildRemoteProcessIdentity` returns `supported: false` in `plugin/server/backend/process-identity.ts`; frozen in `plugin/server/session.ts`)
│
├─ "History unavailable"
│  └─ Missing `sessionRef` for non-lazy `native-ref` adapter, `resolveTranscript` returned `null` on open, or deferred reader failed (`plugin/server/session.ts`, `plugin/server/live-session.ts`) → also see Section 5
│
├─ "The <label> transcript is too large for Mux to follow" / "The <label> transcript cannot be read safely"
│  └─ Transcript exceeded caps (>64 MiB / 50k lines or >4 MiB line) or failed `O_NOFOLLOW` / symlink / regular-file check (`plugin/server/live-session.ts`, `plugin/server/harness/transcript-unreadable.ts`, `plugin/server/file-tail.ts`)
│
├─ "The native conversation branched"
│  └─ Transcript snapshot no longer extends the previous snapshot (`!snapshot.extendsPrevious(previous)`, e.g. Pi tree branch) (`plugin/server/live-session.ts`, `plugin/server/forks.ts`)
│
└─ Pi-specific `InputValidationFreezeError` (caught in `session.ts`, `live-session.ts`, `prompt.ts`, `config.ts`)
   └─ `companion_unavailable`, `companion_incompatible` (SHA-256 mismatch — check `diagnostics.companions.pi.state`), `session_mismatch` (`ref_mismatch`), `process_replaced` (`identity_mismatch`), `remote_unsupported`, `non_interactive` (`plugin/server/harness/pi/input.ts`, `plugin/server/harness/pi/adapter.ts`)
```

> **Bug signal:** If a chat froze during a backend timeout, `foreground_unknown`, `session_ref_unreadable`, `/proc`/`ps` error, or temporary companion socket timeout, that violates the freeze safety invariant in `AGENTS.md` — check whether a transient error was mistakenly wrapped in `InputValidationFreezeError` or treated as a definitive mismatch in `validateAgent` (`plugin/server/session.ts`).

### How to reproduce

- **Expected freeze:** exit the agent to a bare shell (`"The bound agent was replaced"`), run `/new` in the terminal (`"The native session changed"`), or branch a Pi session (`"The native conversation branched"`).
- **Regression check (must NOT freeze):** pause or stop `tmux`/`herdr-core`/`Rex` briefly and verify `Disconnected from <backend>` appears and recovers without freezing.

### Existing tests to consult

- `plugin/test/transient-failure-freeze.test.ts`
- `plugin/test/connectivity-notice.test.ts`
- `plugin/test/provider-lifecycle.test.ts`
- `plugin/test/restart.test.ts`
- `plugin/test/forks.test.ts`
- `plugin/test/session-metadata.test.ts`

---

## 3. Approval card shows only `[Deny]`, or `Allow` is refused

TUI approval support (`createTuiApprovalSupport` in `plugin/server/harness/tui-approvals.ts`) is wired for `claude` (plus optional `claudeHookApprovalDetailSource` and synchronous hook approval decisions on Claude `>= 2.1.332`), `codex`, and `agy`. `pi` and `generic` *(Experimental)* do not implement `snapshotApprovals`/`resolveApproval`.

### Start here

1. Check `paseo plugin logs paseo-mux` for structured `[paseo-mux:approvals]` and `[paseo-mux:hook-decision]` lines (all emitted on `stdout`; zero `tool_input`, command content, screen text, prompt text, option labels, or card titles/descriptions are ever logged):
   - **Synchronous hook decision lifecycle (`[paseo-mux:hook-decision]`, `plugin/server/hook-decision-server.ts`, `hook-decision-broker.ts`, `harness/claude/hook-approval-decision.ts`, `hook-approval-log.ts`):**
     - `event=server_started` (`info`, `source`), `event=server_start_failed` (`warn`, `reason`, optional `errorCode`), `event=socket_error` (`warn`, rate-limited, `errorCode`), `event=connection_fallback` (`debug`/`warn`, `reason` = `server_stopping` / `capacity_exceeded` / `read_timeout` / `request_too_large`), `event=protocol_error` (`warn`, rate-limited, `reason` = `malformed_json` / `invalid_envelope` / `unsupported_version` / `invalid_nonce`), `event=handler_error` (`warn`, rate-limited, `errorCode`), `event=response_too_large` (`warn`, `bytes`)
     - `event=request_received` (`info`): `adapter`, `tool` (allowlisted tool name or `other`), `isSubagent`, `inputTruncated`
     - `event=request_fallback` (`info` for expected fallbacks `no_active_viewer` / `session_not_bound` / `session_disconnected` / `no_active_session` / `unsupported_tool` / `unsupported_agent` / `unsupported_event` / `disabled` / `remote_pane`; `warn` for validation/internal failures `session_mismatch` / `process_changed` / `ancestry_mismatch` / `identity_mismatch` / `stale_timestamp` / `invalid_ancestors` / `invalid_timestamp` / `tool_input_truncated` / `invalid_tool_input` / `invalid_pane` / `process_info_unavailable` / `identity_probe_failed` / `start_time_unavailable` / `internal_error`): `adapter`, `reason`, optional `paneId`, `tool`, `isSubagent`, `errorCode`
     - `event=wait_started` (`info`): `requestId`, `paneId`, `waitMs`, `allowScope`, `truncated`, `isSubagent`; `event=admit_rejected` (`info`/`warn`): `paneId`, `reason` (`broker_stopped` / `connection_closed` / `capacity_exceeded`)
     - `event=decision_delivered` (`info`): `requestId`, `paneId`, `action` (`allow` / `deny` / `deny_interrupt`), `durationMs`, `isSubagent`
     - `event=decision_rejected` (`warn`): `requestId`, optional `paneId`, `action`, `code`, optional `reason`, `errorCode`; `event=decision_uncertain` (`warn`): `requestId`, `paneId`, `action`, `errorCode`, `durationMs`
     - `event=wait_timeout` / `client_disconnected` / `request_cancelled` (`info`): `requestId`, `paneId`, `durationMs`, plus `action` & `reason` on cancel; `event=cancelled_external` (`info`): `adapter`, `requestId`, `paneId`, `source` (`PostToolUse` / `PostToolUseFailure` / `Stop` / `screen_watch`)
     - `event=confirmation_pending` (`info`) & `event=confirmation_settled` (`info` for `confirmed`, `warn` for `unconfirmed` / `contradicted`): `adapter`, `requestId`, `paneId`, `action`, `tool`, `confirmation`, optional `durationMs`
     - `event=hook_interrupt` (`info`/`warn`): `adapter`, `paneId`, `outcome` (`interrupted` / `rejected` / `uncertain`), `count`; `event=process_info_failed` (`warn`, rate-limited): `adapter`, `paneId`, `errorCode`
   - **Screen approval degradation, polling & hook detail enrichment (`[paseo-mux:approvals]`, `plugin/server/approvals.ts`, `harness/tui-approvals.ts`, `harness/tui-approval-hook.ts`, `harness/claude/hook-approval-detail.ts`):**
     - `event=card_degraded` (`warn`, logged on new card / state change only, rate-limited): `paneId`, `adapter`, `channel=screen`, `requestId`, `allowScope=none`, `reason` (`anchor_none` / `anchor_superseded` / `anchor_unclear` / `screen_cutoff` / `card_truncated` / `mixed_once_and_trust` / `ambiguous_cursor` / `grants_beyond_once` / `unrecognized_options` / `no_options`), optional `truncationReason`, `optionCount`, `ambiguousCursor`
     - `event=card_ambiguous_cursor` (`warn`, rate-limited): `paneId`, `adapter`, `channel=screen`, `requestId`, `allowScope`, `optionCount`
     - `event=screen_read_failed` (`warn`, rate-limited): `paneId`, `adapter`, `phase` (`snapshot` / `hook_wait_refresh`), `errorCode`; `event=snapshot_failed` (`warn`, rate-limited): `paneId`, `adapter`, `errorCode`, `identityTrouble`
     - `event=hook_detail_skipped` (`debug`/`info` for `none`, `warn` for `ambiguous` / `unavailable`, rate-limited per `paneId + reason`): `paneId`, `adapter`, `detailStatus`, `reason` (`remote_pane` / `unsupported_pane` / `session_mismatch` / `pid_mismatch` / `process_info_failed` / `foreground_unknown` / `no_live_pids` / `lookup_error` / `multiple_pending` / `no_pending_event` / `non_bash` / `tool_input_truncated` / `missing_command` / `command_not_on_screen`), optional `count`, `hooksInstalled`, `errorCode`
   - **Screen approval resolution & controller refusals (`[paseo-mux:approvals]`, `plugin/server/harness/tui-approval-resolve.ts`, `plugin/server/approvals.ts`):**
     - `event=screen_resolve_ok` (`info`): `paneId`, `adapter`, `channel=screen`, `requestId`, `action`, optional `optionScope`, `mode`
     - `event=screen_resolve_refused` (`warn`): `paneId`, `adapter`, `channel=screen`, `requestId`, `action`, `code` (`unsafe_selection` / `truncated_dialog` / `dialog_changed` / `identity_mismatch` / `already_resolved` / `not_pending` / `unavailable` / `invalid_decision`), optional `reason`, `guardedCode` (`screen_changed` / `process_changed` / `unavailable`), `errorCode`, `mode`
     - `event=screen_resolve_uncertain` (`warn`): `paneId`, `adapter`, `channel=screen`, `requestId`, `action`, `reason` (`malformed_guarded_reply` / `guarded_send_error`), optional `errorCode`
     - `event=decision_refused` (`warn`), `event=resolve_error` (`warn`), `event=uncertain_reemitted` (`warn`), `event=hook_interrupt_error` (`warn`)
2. Check `mux.diagnostics`:
   - `observability.approvals` (omitted when all counters are zero): `{ blindCards, degradedByReason?, screenRefusals: { total, byCode? }, hookRequests, hookDecisions: { allow, deny, uncertain }, hookFallbacks: { total, byReason? }, hookConfirmations: { confirmed, unconfirmed, contradicted } }`
   - `hookDecisions` (live broker counters: `active`, `admitted`, `allowed`, `denied`, `fallbacks`, `cancelled`, `expired`, `disconnected`, `uncertain`, `capacityRejected`)
   - `sessionHooks.claude.state` (if checking Claude hook detail enrichment)
   - `backends.<name>.{available, error}`
   - `compatWarnings`
3. Capture the live terminal screen (`tmux capture-pane -p -e -t <pane>` or `rex capture`) while the dialog is visible, and inspect the exact card preface or refusal `session.notice` (`approval-not-sent`, `approval-dialog-changed`, `approval-agent-changed`, `approval-no-longer-pending`, `approval-confirming`, `approval-uncertain`).

### Decision tree A — Card shows only `[Deny]` (`effectiveApprovalAllowScope === "none"`)

`toolActions` (`plugin/server/approvals.ts`) omits Allow whenever `effectiveApprovalAllowScope(entry) === "none"` (`entry.truncated ? "none" : entry.allowScope`), computed by `computeAllowScope(dialog)` (`plugin/server/harness/tui-approvals.ts`):

```
Card omits Allow button (only [Deny] shown)
├─ Card preface: "Answer this prompt in the terminal..., or tap Deny below."
│  └─ Dialog unrecognised (`dialog.key === null`) for 3 consecutive blocked polls (`UNRECOGNIZED_BLIND_CARD_POLLS = 3`).
│     `locateApprovalDialog` returned `null`, `"superseded"` (quoted/earlier dialog), or `"unclear"` (unexplained text below options) — often upstream TUI drift (`plugin/server/backend/approval-anchor.ts`, `plugin/server/harness/tui-approvals.ts`)
├─ Card preface: "Incomplete dialog: part of this request is cut off in the terminal..."
│  └─ `truncationReason === "screen_cutoff"`: `isApprovalDialogScreenCutOff` saw a missing top boundary, unmatched closing border `╰──╯`, `Reason:` without header, unmatched dashed divider, or scroll-overflow line (`↑ N more lines` / `↓ N more lines`). Note: Claude hook enrichment NEVER relaxes `screen_cutoff` (`plugin/server/backend/approval-anchor.ts`, `plugin/server/harness/tui-approvals.ts`)
├─ Card preface: "Truncated preview: part of this request was shortened to fit this card..."
│  └─ `truncationReason === "card_truncated"`: dialog exceeded `MAX_DIALOG_LINES = 15`, `MAX_DIALOG_CHARS = 1200`, or Claude hook `commandBudget` (`plugin/server/harness/tui-approvals.ts`)
└─ Dialog parsed cleanly and not truncated, yet still Deny-only
   ├─ Options only grant beyond once (`grantsBeyondOnce` qualifiers like `session`, `always`, `don't ask`, `remember`, `permanent`, `auto-approve`, `accept edits`, `bypass`, `trust`) or non-plain trust prompt (`trustDialogKind === "other"`, e.g. enabling MCP servers) → all affirmatives marked `readOnly: true` (`plugin/server/harness/approval-options.ts`)
   ├─ Unrecognised option wording (`scope: null`), empty options, or `harness === null` (`plugin/server/harness/approval-options.ts`)
   └─ Dialog ambiguously contains BOTH a `once` and a `workspaceTrust` option (`plugin/server/harness/tui-approvals.ts`)
```

### Decision tree B — Clicking `Allow` is refused (zero keys sent)

```
User clicked Allow (`Allow once` or `Trust folder`) and it was refused
├─ Notice `id: "approval-not-sent"` ("Your decision was not sent") — card re-emitted
│  ├─ Card itself had `effectiveApprovalAllowScope === "none"` (`plugin/server/approvals.ts`)
│  ├─ `truncated_dialog`: `active.truncated || live.truncated` on re-read (`plugin/server/harness/tui-approvals.ts`)
│  ├─ `unsafe_selection`:
│  │  ├─ Highlighted option is `session` or `persistent` (user or CLI moved cursor onto option 2 / "always")
│  │  ├─ Highlighted option is Deny/unrecognised on a `once` card, or two-step workspace-trust arrow nav failed to land on trust
│  │  └─ `!live.highlightedOption` (including `ambiguousCursor`: >1 cursor glyph `❯›>▶➤→` in scan region) (`plugin/server/harness/approval-options.ts`, `plugin/server/harness/tui-approvals.ts`)
│  └─ `unavailable`: `agent.get` / `pane.process_info` / `pane.read` failed, `foreground_unknown`, `tmux` copy-mode or dead pane, or `Rex` hidden password mode (`plugin/server/backend/guarded-write.ts`, `plugin/server/tmux/client.ts`, `plugin/server/rex/client.ts`)
├─ Notice `id: "approval-dialog-changed"` — card withdrawn
│  ├─ `dialog_changed`: live `pane.read` produced a different `dialog.key`, card/live scope (`once` vs `trust`) changed, OR `pane.guarded_send_keys` returned `screen_changed` (SHA-256 of `normalizeGuardedApprovalScreen` changed between read and write) (`plugin/server/harness/tui-approvals.ts`, `plugin/server/backend/guarded-write.ts`)
│  └─ Claude hook-enriched card failed Check #3c: `claudeHookApprovalDetailSource` no longer returned the exact same single `PermissionRequest` (`none`/`ambiguous`/`recordId`/`command` mismatch or `matchesHookCommandOnScreen` failed) (`plugin/server/harness/claude/hook-approval-detail.ts`, `plugin/server/harness/tui-approvals.ts`)
├─ Notice `id: "approval-agent-changed"` — card withdrawn + reconcile triggered
│  └─ `identity_mismatch`: live `foreground_process_group_id !== target.pid`, or `pane.guarded_send_keys` returned `process_changed` (`plugin/server/harness/tui-approvals.ts`, `plugin/server/approvals.ts`)
├─ Notice `id: "approval-no-longer-pending"` — card withdrawn
│  └─ `already_resolved` (`liveAgent.agent_status !== "blocked"`) or `not_pending` (`plugin/server/approvals.ts`, `plugin/server/harness/tui-approvals.ts`)
└─ Notice `id: "approval-confirming"` → after 2 polls (`UNCERTAIN_POLLS = 2`), `id: "approval-uncertain"`
   └─ `pane.guarded_send_keys` threw or returned a malformed reply; keys may have been sent (`plugin/server/approvals.ts`, `plugin/server/harness/tui-approvals.ts`)
```

### Decision tree C — Synchronous Claude hook approval fell back or did not confirm

Synchronous Claude `PermissionRequest` hook decisions are **enabled by default** once hooks are installed on Claude Code `>= 2.1.332` (`CLAUDE_PERMISSION_DECISION_MIN_VERSION`, `timeout: 150` s in `plugin/server/hooks-targets.mjs`; setting `hookApprovalWaitSeconds` defaults to `30`, valid `5`–`120`, `0` disables; subagents cap at `SUBAGENT_MAX_HOOK_WAIT_MS = 10_000` ms; test-only env `PASEO_MUX_HOOK_WAIT_MS` accepts `100`–`120_000` ms).

```
Expected `Via hook` card fell back to terminal/screen, or hook decision did not confirm
├─ Card opened `Via screen` (or only in terminal) instead of `Via hook`
│  ├─ Hook not registered synchronously?
│  │  └─ Check `sessionHooks.claude.state` and `~/.claude/settings.json`: Claude `< 2.1.332` or undetected `claude --version` keeps `PermissionRequest` async/omitted. Re-install via UI (**Hooks** / **Settings → Plugins → Mux → Session hooks**) or `node plugin/scripts/install-tmux-hooks.mjs --optional`.
│  ├─ Check `[paseo-mux:hook-decision] event=request_fallback` and `observability.approvals.hookFallbacks.byReason`:
│  │  ├─ `disabled` → `hookApprovalWaitSeconds === 0` in Settings → Approvals.
│  │  ├─ `no_active_viewer` / `session_not_bound` / `session_disconnected` → hook only holds open when an active, connected bound chat has an unexpired active-viewing lease (`finishedUnseen.hasActiveViewerLease`, 45 s TTL via `mux.pane.seen` or `mux.pane.viewing`).
│  │  ├─ `unsupported_tool` / `tool_input_truncated` / `remote_pane` → only local allowlisted tools (`Bash`, `Edit`, `Write`, `NotebookEdit`, `tool_input <= 8 KiB`, non-`mcp_skill`) use hooks; interactive tools (`AskUserQuestion`, `ExitPlanMode`, `EnterPlanMode`, `EnterWorktree`, `ExitWorktree`) always fall back.
│  │  └─ `session_mismatch` / `process_changed` / `ancestry_mismatch` / `identity_mismatch` / `stale_timestamp` → failed live 4-rule + fresh `processInstanceId(pid, { fresh: true })` check (`plugin/server/harness/claude/hook-approval-format.ts`).
│  └─ No `request_received` logged at all?
│     └─ Check `[paseo-mux:hook-decision] event=server_start_failed` and socket path (`PASEO_MUX_HOOK_SOCKET`, else `<stateBase>/hook/s`, else `/tmp/pmx-hk-<uid>-<hash8>/s` when > 100 UTF-8 bytes; must be non-symlink `0700` dir + `0600` socket owned by daemon UID, `plugin/server/hook-socket-path.mjs`, `plugin/server/hook-decision-server.ts`).
│
├─ Decision row stays `Awaiting confirmation`, becomes `Unconfirmed`, or shows `Not applied`
│  ├─ `pending` (`Allow/Deny sent to … via hook`) → waiting up to `DEFAULT_HOOK_CONFIRM_WINDOW_MS = 15_000` ms for lifecycle evidence (`PostToolUse`/`PostToolUseFailure` for Allow; leaving `blocked` without matching `PostToolUse` or indistinguishable `PostToolUseFailure` while lifecycle dir is readable for Deny, correlated by `toolInputHash` when present). If the controller stops watching first (chat closed, frozen, or reopened after a reload), `ApprovalController` settles the row itself to `unconfirmed`: on freeze at once, on reopen when the row is older than `PENDING_CONFIRMATION_MAX_MS = 30_000` ms (`plugin/server/approvals.ts`, `plugin/server/approvals-pending.ts`).
│  ├─ `unconfirmed` (`Sent via hook; … did not confirm. Check the terminal`) → 15 s elapsed without confirmation, `{tmux,hc,rex}-events/` unreadable, or an indistinguishable post-write `PostToolUseFailure` arrived after Deny (`plugin/server/harness/claude/hook-confirmation.ts`).
│  └─ `contradicted` (`The terminal answered first; Paseo's choice was not applied`) → matching lifecycle event predated write start or matching `PostToolUse` ran after Deny.
│
└─ Stop pressed during a waiting hook approval
   └─ `PromptInterruptController` calls `approvals.interruptPendingHook()` (`deny` + `interrupt: true`) first; once written (or if `uncertain`), Stop sends zero terminal keys (`plugin/server/prompt-interrupt.ts`).
```

### How to reproduce

- **`[Deny]`-only**: shrink the pane height so the dialog's top border scrolls off (`screen_cutoff`), run a >15-line / >1200-char command (`card_truncated`), or capture upstream TUI drift with `node scripts/capture-tui-fixtures.mjs --diff`.
- **Allow refused**: trigger a normal `[Allow once]` card, press `Down` in the terminal to highlight a session/always option, then click `Allow once` in Paseo (`unsafe_selection`); or enter `tmux` copy-mode before clicking Allow (`unavailable`).
- **Hook approval fallback**: set `hookApprovalWaitSeconds` to `0`, close/unfocus the chat to drop the active-viewing lease (`no_active_viewer`), or trigger an `AskUserQuestion` / `ExitPlanMode` prompt (`unsupported_tool`).

### Existing tests to consult

- `plugin/test/tui-approvals.test.ts`
- `plugin/test/tui-fixtures.test.ts`
- `plugin/test/provider-permission.test.ts`
- `plugin/test/claude-approval-hook-detail.test.ts`
- `plugin/test/claude-hook-approval-decision.test.ts`
- `plugin/test/hook-decision-broker.test.ts`
- `plugin/test/hook-decision-server.test.ts`
- `plugin/test/guarded-send-keys.test.ts`

---

## 4. Duplicate panes, wrongly merged panes, or panes missing from Overview

### Start here

1. Check `paseo plugin logs paseo-mux` for structured dedup and backend warnings (enable `PASEO_MUX_DEBUG=dedup,backend` for debug-level events):
   - `[paseo-mux:dedup]`:
     - `level=warn event=dedup_probe_failed` (`paneId`, `backend`, `reason="probe_timeout"|"probe_error"`, `backendErrorCode`) — identity probe failed during multi-backend merge.
     - `level=warn event=dedup_kept_duplicate` (`paneId`, `backend`, `reason="probe_timeout"|"probe_error"|"tty_null"|"identity_mismatch"`, plus `backendErrorCode` / `pid` / `remote` / `otherPaneId` as applicable) — cross-backend dedup failed open and kept a potential duplicate.
     - `level=debug event=dedup_merged` (`droppedPaneId`, `keptPaneId`, `backend`, `pid`) — lower-priority duplicate merged away.
   - `[paseo-mux:backend]`:
     - `level=warn event=backend_partial_list_failed` (`method`, `backend`, `backendErrorCode`, `succeededCount`) — one backend's list RPC failed while >=1 other backend succeeded.
     - `level=warn event=hc_spaces_fetch_failed` (`backendErrorCode`) — `herdr-core` `mux-app` spaces document fetch failed.
     - `level=debug` events: `targeted_list_fallback` (`backend`, `backendErrorCode`), `hc_tty_resolve_failed` (`paneId`, `pid`, `backendErrorCode`), `tmux_pane_stale_foreground_unknown` (`paneId`, `preservedAgent`), `tmux_capture_pane_failed` (`paneId`, `backendErrorCode`).
2. Check `mux.diagnostics`:
   - `backends.mode` (`auto`, `herdr-core`, `tmux`, `rex`)
   - `backends.{herdrCore, tmux, rex}`: `enabled`, `available`, `reason` (`"ready" | "not_installed" | "not_running" | "failed"`), `configured`, `wasAvailable`, `terminals` / `sessions`, `remoteTerminals` (herdr-core), `error`
   - `enabledHarnesses`
   - `observability.dedup`: `{ merged, keptTtyNull, keptProbeTimeout, keptProbeError, keptIdentityMismatch, partialListFailures }`
   - `agents[]` (lists non-plain targets only, with `{ paneId, inputReady, inputMode, blockingSubprocess?, agent, status, plain, pid?, tty? }` — `pid` and `tty` come from cached process info without extra subprocesses; `tty: null` flags panes that cannot deduplicate)
3. Run the backend CLIs directly as the daemon user: `tmux ls`, `hc` / socket check, `rex --autostart=false server status`.

### Decision tree

```
Overview pane list is wrong
├─ Duplicate rows for the same running agent (e.g. both `hc:...` and `tmux:...`)
│  └─ Cross-backend dedup (`mergeDeduplicatedItems`, priority `herdr-core > rex > tmux`, `plugin/server/backend/composite-merge.ts`) is fail-open by design.
│     `sameProcessIdentity` requires `remote`, `host`, `pid` match, matching `instanceId` if both non-null, AND `a.tty !== null && b.tty !== null && a.tty === b.tty`.
│     Check `observability.dedup` and `[paseo-mux:dedup] event=dedup_kept_duplicate`:
│     1. `keptTtyNull` / `reason=tty_null`: one backend returned `tty: null` (e.g. `/proc/<pid>/fd/0` failed in `plugin/server/herdr-core/snapshot.ts` → check debug `hc_tty_resolve_failed`, macOS `ps` tty lookup failed, or remote backend omitted tty).
│     2. `keptProbeTimeout` / `keptProbeError` / `event=dedup_probe_failed`: `probeProcessIdentity` exceeded `PROC_PROBE_TIMEOUT_MS = 1500` ms or threw (duplicate kept).
│     3. `keptIdentityMismatch` / `reason=identity_mismatch`: two backends disagreed on `instanceId`, `tty`, `pid` (shell PID vs foreground pgrp PID), or `host` strings.
│     (Note: duplicate *Paseo chats* bound to one `terminalId` are reconciled separately in `reconcileChats` in `plugin/server/rpc-chats.ts` → `duplicateChatIds` in `plugin/server/rpc-overview.ts`.)
│
├─ Panes appear wrongly merged or open on the wrong host
│  ├─ Visually grouped under one section in Overview?
│  │  └─ Check sort mode: default wide sort is `DEFAULT_OVERVIEW_SORT = { by: "project", dir: "asc" }` (`plugin/client/view.ts`), which groups distinct panes/workspaces sharing a derived project name.
│  └─ Same ID colliding across hosts?
│     └─ Check remote ID prefixes in `plugin/shared/remote.ts` and `plugin/server/herdr-core/ids.ts`:
│        `herdr-core` remote ids MUST carry `<machine>/` (`hc:<machine>/<addr>`, `hc:<machine>/ws:<space>`, `hc:<machine>/tab:<space>:<tab>`). Rex is local-only (`rex:block:<uuid>`). Also check `resolveRemoteHost()` (`plugin/shared/remote.ts`) for `"ambiguous"` or `"offline"` alias/label matches.
│
└─ Panes are missing from Overview (or Import picker)
   ├─ Missing from **Import picker** only, still visible in Overview?
   │  └─ `plugin/server/discovery.ts` intentionally excludes plain panes, all remote panes, other adapters (`resolver.select(agent.agent) !== adapter`), and mismatched `cwd`.
   ├─ Missing in UI, present in backend CLI (`tmux ls` / `hc` / `rex`)?
   │  ├─ Check active client filters persisted in `OverviewPersistedState` (`filter`, `hostFilter`, `backendFilter`, `search` in `plugin/client/overview-state.ts`).
   │  ├─ Check `diagnostics.backends.*`:
   │  │  ├─ `enabled: false` → `backendMode` excludes it (`plugin/server/backend-registry.ts`).
   │  │  ├─ `reason: "not_installed"` / `"not_running"` / `"failed"` → check exact backend health error (`plugin/server/herdr-core/client.ts`, `plugin/server/rex/client.ts`, `plugin/server/tmux/client.ts`, `plugin/client/backend-health.ts`). Note: Rex requires Superlogical `rex` (`rex version --json`) and never auto-starts (`--autostart=false`).
   │  │  └─ `available: true` yet panes from one backend vanish while another backend works:
   │  │     `requestCompositeListWithSources` (`plugin/server/backend/composite-merge.ts`) uses `Promise.allSettled` and logs `[paseo-mux:backend] level=warn event=backend_partial_list_failed` + increments `observability.dedup.partialListFailures` when a backend fails while >=1 other backend succeeds, while health is cached for `DEFAULT_HEALTH_CACHE_TTL_MS = 10_000` ms (`mux.diagnostics` passes `recheckUnavailable: true`, `mux.overview` does not).
   │  ├─ **Rex (Experimental)** agent rows flip to `stale` or vanish?
   │  │  └─ A failed block probe reuses the block's previous state, marked `stale`, for up to `MAX_STALE_PROBE_FAILURES = 3` consecutive failures (`plugin/server/rex/block-inspect.ts`); then the agent row is dropped until a probe succeeds. Rex lists local blocks only.
   │  ├─ Pane appears in Overview with no chat action / `harness: null`?
   │  │  └─ Harness is disabled in `diagnostics.enabledHarnesses` (`plugin/server/rpc-overview.ts`), or pane is a plain shell (`plain: true`, `plugin/server/backend/targets.ts`).
   │  └─ Whole Overview stuck stale or stopped updating?
   │     └─ Overview subscription hub closes after `DEFAULT_MAX_OVERVIEW_BUILD_FAILURES = 4` (`"Overview snapshot failed after N consecutive attempts: ..."`), caps at `MAX_OVERVIEW_SUBSCRIPTIONS = 32` / `MAX_OVERVIEW_SUBSCRIPTIONS_PER_CLIENT = 4` (`plugin/server/rpc-overview-sub.ts`); client shows stale notice after `RECONNECT_GRACE_MS = 1_500` ms (`plugin/client/overview-freshness.ts`).
   └─ Snapshot freshness lag?
      └─ Backend `SnapshotCache` TTLs (`plugin/server/backend/snapshot-cache.ts`): `herdr-core` 1200 ms, `tmux` 1500 ms, `rex` 1500 ms; overview push coalesce 250 ms / safety snapshot 30 000 ms.
```

### How to reproduce

- **Duplicates:** run an agent in `tmux` inside a `herdr-core` or `Rex` terminal with one backend returning `tty: null` or timing out (>1500 ms) on `pane.process_identity`.
- **Missing panes:** switch `backendMode` to a single backend, stop `herdr-core`/`Rex`, or leave a chip/host/backend/search filter active in the Overview.

### Existing tests to consult

- `plugin/test/composite-backend.test.ts`
- `plugin/test/snapshot-cache-and-dedup.test.ts`
- `plugin/test/observability-dedup.test.ts`
- `plugin/test/backend-health-reasons.test.ts`
- `plugin/test/server-health-diagnostics.test.ts`
- `plugin/test/rex-stale-facts.test.ts`
- `plugin/test/remote-pid-isolation.test.ts`
- `plugin/test/overview-subscription.test.ts`
- `plugin/test/client-view.test.ts`

---

## 5. History not loaded (session not identified / unresolved)

`claude`, `codex`, `agy`, and `pi` all use `binding: "native-ref"`, `sessionRefTiming: "lazy"`, `turnEvidence: "transcript"`. A pane can open with `sessionRef === null` in `"status"` mode and lazily adopt its native `sessionRef` on turn 1 (`commitValidated` in `plugin/server/session.ts` → `attachDeferredReader` in `plugin/server/live-session.ts`).

### Start here

1. Check `paseo plugin logs paseo-mux` for structured `[paseo-mux:session-ref]` entries (rate-limited per pane/key, 60 s window; enable verbose resolution traces with `PASEO_MUX_DEBUG=session-ref`) and `[paseo-mux:transcript]` entries (documented under *Transcript & bind-history logs and diagnostics* below; enable `PASEO_MUX_DEBUG=transcript` for debug stat/scan errors):
   - `level=info event=session_ref_live_resume_suppressed paneId=... agent=... reason=osc_cleared|osc_ambiguous` — Layer 3 OSC 7577 suppressed stale argv (`osc_cleared`) or refused to guess across conflicting records (`osc_ambiguous`).
   - `level=warn event=hook_session_rejected reason=hook_unsafe_or_oversized|hook_invalid_json|hook_target_mismatch|hook_ancestors_mismatch|hook_invalid_value|hook_read_error id=... agent=... errno=...` — Layer 1 hook file existed but was rejected (missing `ENOENT` stays quiet).
   - `level=warn event=hc_terminals_file_unreadable reason=unsafe_or_oversized|invalid_json|read_error errno=...` — `herdr-core` `terminals.json` existed but could not be read safely.
   - `level=warn event=pi_session_ref_miss pid=... reason=companion_sha_mismatch|pid_mismatch` — Layer 2 Pi companion rejected due to outdated hash or PID replacement (`PASEO_MUX_DEBUG=session-ref` also logs `non_tui_mode`, `process_identity_error`, and `socket_unavailable` with `failureKind`).
   - `level=warn event=claude_pid_session_rejected reason=unsafe_or_oversized|pid_mismatch|invalid_session_id|read_error pid=... errno=...` — Layer 5 Claude `<pid>.json` existed but was rejected.
   - `level=warn event=lsof_failed adapter=codex|agy pid=... reason=lsof_timeout|lsof_error errno=...` — Layer 5 macOS `lsof` timed out (2 s) or failed.
   - With `PASEO_MUX_DEBUG=session-ref`: `session_ref_resolved` (`paneId`, `agent`, `layer`, `refKind`), `session_ref_unresolved` (`paneId`, `agent`, `pid`), `hc_resume_state` (`paneId`, `agent`, `state=cleared|ambiguous|stale`, `stale`), `rex_resume_records` (`paneId`, `agent`, `reason=unsupported|failed|cleared|ambiguous`, `backendErrorCode`), and `proc_fd_unreadable` (`adapter`, `pid`, `errno`).
2. Check `mux.diagnostics`:
   - `observability.sessionRef.resolvedByLayer`: `{ hook, pidRef, liveResume, argv, pidId, fallback }` — cumulative resolution hits per layer.
   - `observability.sessionRef.misses`: bounded reason-code counts (e.g. `osc_cleared`, `osc_ambiguous`, `unresolved`, `hook_ancestors_mismatch`, `hook_invalid_json`, `hook_unsafe_or_oversized`, `hook_target_mismatch`, `hook_invalid_value`, `hook_read_error`, `hc_terminals_unreadable`, `companion_sha_mismatch`, `pid_mismatch`, `non_tui_mode`, `process_identity_error`, `socket_unavailable`, `claude_pid_unsafe_or_oversized`, `claude_pid_pid_mismatch`, `claude_pid_invalid_session_id`, `claude_pid_read_error`, `lsof_timeout`, `lsof_error`).
   - `observability.transcript`: `{ unusableUnsafe, unusableOversized, parseErrors, scanBudgetHits, deferredAttachFailures, bindFallbackFlushes }` (omitted when all counters are zero).
   - `sessionHooks.<adapter>.state` (`"not_installed" | "current" | "outdated" | "unknown"`)
   - `companions.pi.state` (for Pi)
   - `agents[]`: `inputMode` (`"companion" | "degraded" | "readonly"`) and `sessionRefLayer` (`"hook" | "pidRef" | "liveResume" | "argv" | "pidId" | "fallback" | null`)
3. Check the chat for notices (`id: "unresolved-session-ref"`, `id: "degraded-input"`, or freeze `id: "history-or-agent-unavailable"`).

### Decision tree

```
Chat opened, but prior history is empty or new replies do not appear in timeline
├─ Chat shows notice `id: "unresolved-session-ref"` ("Codex replies are hidden in this chat" or "Pi history and replies are hidden in this chat")
│  ├─ Codex: started with `daemon_auto_start` enabled in `config.toml` on a backend without `capabilities.liveSessionRef` (e.g. `tmux` or `Rex` without `--no-daemon`), OR launched with `--yolo` / `--dangerously-bypass-approvals-and-sandbox` / `-a never`.
│  │  In daemon mode the foreground Codex PID does not hold the rollout/lock FDs, so `/proc/<pid>/fd` and `lsof` cannot find it (`plugin/server/harness/codex/session-prediction.ts`, `plugin/server/harness/codex/paths.ts`, `plugin/server/session.ts`).
│  └─ Pi: running without an active Pi input companion, optional Pi session hook (`paseo-mux-tmux-session.ts`), or live OSC 7577 ref (local `tmux`/`Rex`, remote panes, or `--no-session`, which Mux cannot see because a running Pi retitles itself `pi` and so hides its argv; every notice names it). Pi closes its `.jsonl` FD after each write and writes no PID/lock file, so Mux never guesses by cwd/mtime (`plugin/server/harness/pi/session-prediction.ts`, `plugin/server/harness/pi/adapter.ts`). Install/update the companion, run `/reload` in Pi (or restart it), and reopen the chat from Mux (reloading the companion freezes the old degraded chat with `input_identity_changed`).
│
├─ Bound chat stayed empty for ~5 s, then suddenly loaded
│  └─ `bind()` holds `pendingHistory` until the client sends `mux.chat.ready({ terminalId })` (`plugin/server/session.ts`, `plugin/server/rpc-reconnect.ts`; logs `[paseo-mux:transcript] level=info event=bind_history_ready terminalId=... flushed=...`) or `BIND_HISTORY_FALLBACK_MS = 5000` ms fires (logs `[paseo-mux:transcript] level=warn event=bind_history_fallback_flushed paneId=... terminalId=... adapter=... delayMs=...` and increments `observability.transcript.bindFallbackFlushes`; always hits the 5 s fallback for cross-host binds; `plugin/client/ui/remote-open.ts`).
│
├─ `sessionRef` was NEVER resolved (`agent_session` null) — walk the 6-layer chain (`resolveLayeredSessionRef`, `plugin/server/backend/session-ref.ts`):
│  ├─ Layer 1 — Local hook file (`~/.local/state/paseo-mux/{tmux,hc,rex}-sessions/{pane,addr,block}-*.json`, `plugin/server/backend/hook-store.ts`; managed via `mux.hooks` RPC in `plugin/server/rpc-hooks.ts` or `plugin/scripts/install-tmux-hooks.mjs`, both sharing `plugin/server/hooks-installer-core.mjs`)
│  │  ├─ Missing (check `diagnostics.sessionHooks`), >64 KiB, symlink, wrong `PASEO_MUX_*_STATE_DIR` / `XDG_STATE_HOME`, or `ancestors` PID list does not overlap `liveForegroundPids(proc)`.
│  │  └─ Antigravity (`agy`): requires `agy >= 1.5.22` (`AGY_MIN_HOOK_VERSION`; older versions report `unsupported`); writes flat `SessionStart` and `PreInvocation` handler arrays under `"paseo-mux-tmux"` in `${ANTIGRAVITY_CLI_CONFIG_DIR:-~/.gemini/config}/hooks.json` (`timeout: 5` s) and uses a fail-closed pure-POSIX `sh` fast-exit pre-filter (`plugin/server/hooks-agy-fast-exit.mjs`) to skip subagents (`rootConversationId != conversationId`) and `PreInvocation` `invocationNum > 0` without spawning `python3`.
│  ├─ Layer 2 — Live PID session ref reader (Pi only: `discoverPiSessionRef`, `plugin/server/harness/pi/input.ts`)
│  │  └─ Missing `pi-input-<pid>/sock`, unsafe dir/socket perms (must be owned `0o600`/`0o700`), `mode !== "tui"`, `COMPANION_SHA256` mismatch (`diagnostics.companions.pi.state === "outdated"`), or `processInstanceId` changed.
│  ├─ Layer 3 — Live OSC 7577 resume record (`herdr-core` `~/.local/state/herdr-core/<session>/terminals.json`, `plugin/server/herdr-core/session-resolve.ts`)
│  │  └─ Returned `"cleared"` (after `/new` — intentionally suppresses stale launch argv), `"ambiguous"`, or `"absent"`.
│  ├─ Layer 4 — Foreground CLI argv (`extractSessionRefFromArgv`, `plugin/server/backend/session-ref.ts`)
│  │  └─ Agent launched without `--resume` / `--session-id` / `--conversation` / `--session` (or skipped because Layer 3 returned `"cleared"`).
│  ├─ Layer 5 — Native PID session-ID reader (local only):
│  │  ├─ Claude (`plugin/server/harness/claude/paths.ts`): `${CLAUDE_CONFIG_DIR:-~/.claude}/sessions/<pid>.json` missing, >64 KiB, symlink, or `record.pid !== pid`.
│  │  ├─ Codex (`plugin/server/harness/codex/paths.ts`): `/proc/<pid>/fd/*` or macOS `/usr/sbin/lsof` (2 s timeout) found no rollout or `thread-writer-locks/<id>.lock` (fails in daemon mode).
│  │  └─ Antigravity (`plugin/server/harness/agy/paths.ts`): `/proc/<pid>/fd/*` or cached macOS `lsof` (10 s hit / 2 s miss TTL) found no `${AGY_DATA_DIR:-~/.gemini/antigravity-cli}/presence/<id>.lock`.
│  └─ Layer 6 — Backend fallback (`readFallback`).
│
├─ `sessionRef` IS resolved, but transcript file could not be found or read
│  ├─ Freeze notice: "History unavailable" / "The <label> transcript is too large..." / "The <label> transcript cannot be read safely"
│  │  ├─ Symlink or non-regular file: `FileTail` opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (`plugin/server/file-tail.ts`; logs `transcript_unusable` `reason=unsafe` and increments `observability.transcript.unusableUnsafe`); Pi `safePathState()` (`plugin/server/harness/pi/session-path.ts`; logs `transcript_path_unsafe`) additionally rejects ANY symlinked ancestor directory (`realpath(current) !== current`).
│  │  ├─ Size / line cap hit: `DEFAULT_MAX_LINE_BYTES = 4 MiB` (`file-tail.ts`; logs `transcript_unusable` `reason=oversized` and increments `observability.transcript.unusableOversized`); legacy `parseSnapshot` caps at 64 MiB / 50 000 lines; Pi caps at `MAX_PI_TRANSCRIPT_BYTES = 64 MiB` (logs `transcript_oversized`), `MAX_PI_HEADER_BYTES = 1 MiB`, `MAX_PI_ENTRIES = 50_000`.
│  │  └─ Env / scan budget miss (logs `transcript_scan_budget_hit` / `transcript_scan_error` / `transcript_resolve_failed` and increments `observability.transcript.scanBudgetHits`):
│  │     - Claude: wrong `CLAUDE_CONFIG_DIR` or >`MAX_PROJECT_SCAN = 2048` project dirs (`plugin/server/harness/claude/paths.ts`)
│  │     - Codex: wrong `CODEX_HOME` or >`MAX_SCANNED_DIRS = 400` date dirs (`plugin/server/harness/codex/paths.ts`)
│  │     - Antigravity: wrong `AGY_DATA_DIR` (`plugin/server/harness/agy/paths.ts`; deterministic path, no directory scan)
│  │     - Pi: >`MAX_SCAN_ENTRIES = 4096`, >`MAX_SCAN_MS = 1500` ms, bad header, or duplicate session ID (`plugin/server/harness/pi/session-path.ts`)
│  └─ Partial/missing tail rows without freeze
│     └─ Incomplete trailing JSONL line is held in `partial` until `\n`; malformed JSON lines are skipped (`plugin/server/harness/jsonl-tail.ts`; logs rate-limited `transcript_jsonl_parse_errors` `count=<N>` without raw line text and increments `observability.transcript.parseErrors`).
│
└─ Generic adapter *(Experimental)* (`plugin/server/harness/generic/adapter.ts`)
   └─ Uses `binding: "pane"` and `openScreenReader` (screen sample only — never loads native transcript history).
```

#### Transcript & bind-history logs and diagnostics (`[paseo-mux:transcript]`)

- **Structured logs** (`paseo plugin logs paseo-mux`, privacy-safe — never logs raw JSONL lines, raw file paths, or `err.message`):
  - `transcript_unusable` (`warn`, rate-limited, once per unusable transition): `{ reason: "unsafe" | "oversized", cause: "not_regular_file" | "max_bytes" | "unsafe_open" | "max_line_bytes" | "max_lines", errno?, bytes?, lines?, fileHash }` (`plugin/server/file-tail.ts`) or `{ adapter: "pi", reason: "unsafe" | "oversized", cause: "unsafe_path" | "max_bytes" | "header_too_large" | "too_many_lines", fileHash }` (`plugin/server/harness/pi/transcript-reader.ts`)
  - `transcript_read_failed` (`warn`, rate-limited, non-`ENOENT`/non-abort): `{ phase: "stat" | "open" | "read", errno, fileHash }` (`plugin/server/file-tail.ts`)
  - `transcript_stat_failed` (`debug`, rate-limited, requires `PASEO_MUX_DEBUG=transcript` or `*`): `{ errno, fileHash }` (`plugin/server/file-tail.ts`) or `{ adapter: "pi", errno, fileHash }` (`plugin/server/harness/pi/transcript-reader.ts`)
  - `transcript_jsonl_parse_errors` (`warn`, rate-limited): `{ count }` (`plugin/server/harness/jsonl-tail.ts`)
  - `transcript_discover_failed` (`warn`, rate-limited, non-`ENOENT`): `{ errno }` (`plugin/server/harness/jsonl-tail.ts`)
  - `transcript_scan_budget_hit` (`warn`, rate-limited): `{ adapter: "claude" | "codex", limit }` or `{ adapter: "pi", reason: "max_entries" | "max_ms" }` (`claude/paths.ts`, `codex/paths.ts`, `pi/session-path.ts`)
  - `transcript_scan_error` (`warn` for `claude`, `debug` for `codex`, rate-limited, non-`ENOENT`): `{ adapter, errno }`
  - `transcript_path_unsafe` (`warn`, rate-limited): `{ adapter: "pi", reason: "unsafe_file_path" | "unsafe_session_root" }` (`pi/session-path.ts`)
  - `transcript_oversized` (`warn`, rate-limited): `{ adapter: "pi" }` (`pi/session-path.ts`)
  - `transcript_resolve_failed` (`warn`, rate-limited): `{ adapter: "pi", reason: "bad_header" | "duplicate_session_id" | "unexpected_error", errno? }` (`pi/session-path.ts`)
  - `deferred_reader_attach_failed` (`warn`, rate-limited): `{ paneId, terminalId, adapter, mode: "pane" | "lazy_ref", backendErrorCode }` (`plugin/server/live-session.ts`)
  - `bind_history_ready` (`info`): `{ terminalId, flushed }` (`plugin/server/rpc-reconnect.ts`)
  - `bind_history_fallback_flushed` (`warn`): `{ paneId, terminalId, adapter, delayMs }` (`plugin/server/session.ts`)
- **Diagnostics counters (`mux.diagnostics` → `observability.transcript`):**
  - `unusableUnsafe`, `unusableOversized`, `parseErrors`, `scanBudgetHits`, `deferredAttachFailures`, `bindFallbackFlushes`

### How to reproduce

- Start `codex` (daemon mode) inside `tmux` without `--no-daemon` and bind it from Mux.
- Point a transcript file or Pi session parent directory through a symlink.
- Delete or stale-PID `~/.local/state/paseo-mux/tmux-sessions/pane-*.json` for an externally started Claude session.
- Append a >4 MiB JSONL line to a transcript fixture.

### Existing tests to consult

- `plugin/test/codex-daemon-session-ref.test.ts`
- `plugin/test/observability-session-ref.test.ts`
- `plugin/test/hook-pid-ancestry.test.ts`
- `plugin/test/transcript-unreadable.test.ts`
- `plugin/test/file-tail.test.ts`
- `plugin/test/jsonl-tail.test.ts`
- `plugin/test/claude-paths.test.ts`
- `plugin/test/codex-paths.test.ts`
- `plugin/test/agy-paths.test.ts`
- `plugin/test/agy-hook-fast-exit.test.ts`
- `plugin/test/session-hooks-rpc.test.ts`
- `plugin/test/pi-transcript.test.ts`
- `plugin/test/provider-bind.test.ts`
- `plugin/test/observability-transcript.test.ts`

---

## 6. `Finished` or `Needs you` badge wrong

### Start here

1. Check `paseo plugin logs paseo-mux` (set `PASEO_MUX_DEBUG=unseen,poller,notify,status,hook-status` or `PASEO_MUX_DEBUG=1` to enable `debug` lines):
   - **`[paseo-mux:unseen]`** (`plugin/server/finished-unseen.ts`, `plugin/server/rpc-pane-seen.ts`):
     - `info event=finished_unseen_marked terminalId=<id> trigger=<statusCompleted|seqCompleted|assistantCompleted|markTurnCompleted>` (plus `status`, `prevStatus` from `observePane`)
     - `debug event=finished_unseen_suppressed terminalId=<id> trigger=<...> reason=active_viewer` (rate-limited)
     - `debug event=finished_unseen_cleared terminalId=<id> cleared=true`
     - `warn event=finished_unseen_overflow_evicted count=<N>` and `warn event=finished_unseen_notify_failed errorCode=<code>` (rate-limited)
     - `debug event=pane_seen_negative_cache_hit keyHash=<8-hex>` / `debug event=pane_seen_negative_cache_miss keyHash=<8-hex> misses=<N> ttlMs=<ms>` (rate-limited)
     - `debug event=pane_seen_owner_mismatch terminalId=<id>` (rate-limited)
     - `warn event=pane_viewing_limit_reached scope=<global|client> active=<N> limit=<N>` and `warn event=pane_seen_chats_failed|pane_viewing_chats_failed|pane_viewing_push_failed errorCode=<code>` (rate-limited)
   - **`[paseo-mux:poller]`** (`plugin/server/rpc-state-poll.ts`):
     - `info event=state_poller_mode mode=<foreground|background|stopped> prevMode=<...> activeLeases=<N>`
     - `warn event=state_poll_failed phase=<list_panes|on_sampled|sample|sync_settings> errorCode=<code>` (rate-limited)
   - **`[paseo-mux:notify]`** (`plugin/server/notifications.ts`):
     - `info event=notification_dispatched kind=<blocked|finished> terminalId=<id> agentKind=<kind>` (never logs `title` or `body`)
     - `debug event=notification_blocked_armed terminalId=<id> agentKind=<kind>`
     - `debug event=notification_suppressed kind=<blocked|finished> terminalId=<id> reason=<disabled|viewing|handled_by_host|no_sender>` (rate-limited)
     - `warn event=notification_send_failed kind=<blocked|finished> terminalId=<id> errorCode=<code>` (rate-limited)
   - **`[paseo-mux:status]`** (`plugin/server/tmux/detect.ts`, `plugin/server/herdr-core/observer.ts`, `plugin/server/rex/core.ts`):
     - `debug event=tmux_status_classified|hc_status_classified|rex_status_classified paneId=<id> prevStatus=<...> status=<...> rule=<static_rule_id>` (logged on status transitions only, rate-limited; never logs screen lines or matched text)
   - **`[paseo-mux:hook-status]`** (`plugin/server/backend-registry.ts`, `plugin/server/backend/hook-status.ts`, `plugin/server/backend/hook-events.ts`, `plugin/server/tmux/hook-shadow.ts`; all emitted on `stdout`, transition-cached and/or rate-limited over 60 s windows; zero `toolInput`, commands, screen text, prompts, session IDs, or raw event JSON):
     - `info event=prefer_hook_status_config phase=<startup|changed> enabled=<bool> backendMode=<mode>` (optional `previous=<bool>`) and `info event=prefer_hook_status_invalidated enabled=<bool> invalidatedClients=<N>`
     - `info event=hook_applied paneId=<id> backend=<tmux|herdr-core|rex> hookStatus=<status> fallbackStatus=<status> fallbackSource=<screen|osc> eventKind=<event|none>` (optional `agent=<kind>`)
     - `info|warn event=hook_fallback paneId=<id> backend=<tmux|herdr-core|rex> reason=<noEvents|expired|sessionMismatch|ancestorsMismatch|processStartMismatch|idOrAgentMismatch|parseOrReadError|timeout|missingSessionId|foregroundUnknown|stalePane|remotePane|fallbackBlockedGuard|derivedUnknown> fallbackStatus=<status> fallbackSource=<screen|osc>` (optional `agent=<kind>`; `warn` for mismatch/error/timeout/blocked-guard/foreground-unknown reasons)
     - `warn event=hook_status_read_timeout|hook_status_read_failed paneId=<id> agent=<kind> timeoutMs=<ms>|errorCode=<code>` and `warn event=hook_events_list_timeout|hook_events_list_failed dir=<basename> timeoutMs=<ms>|errorCode=<code>`
     - `warn event=hook_event_rejected` (`debug` for `expired_ttl`, 1/min per pane+reason): `paneId`, `agent`, `reason` (`symlink_or_unsafe` / `oversized` / `parse_error` / `expired_ttl` / `future_skew` / `pane_mismatch` / `agent_mismatch` / `session_mismatch` / `pid_ancestry_mismatch` / `predates_process_start` / `process_start_unknown` / `read_failed`), `file` (sanitized basename), optional `errorCode`; plus `warn event=hook_events_dir_read_failed dir=<basename> errorCode=<code>` (non-`ENOENT` only)
     - `info|warn event=shadow_sustained_disagreement` (1/min per pane+category; `info` for `group=known` [`postApprovalRunning`], `warn` for `group=disagreement`): `paneId`, `group`, `category` (`hookBlockedScreenIdle` / `hookWorkingScreenIdle` / `hookWorkingScreenBlocked` / `hookIdleScreenWorking` / `hookIdleScreenBlocked` / `postApprovalRunning` / `other`), `hookStatus`, `fallbackStatus`, `eventKind`, `streakPolls`, `elapsedMs`; plus `debug event=shadow_transient_skew paneId=<id> category=<group:key> streakPolls=<N>`
2. Check `mux.diagnostics`:
   - `observability.unseen`: `pollerMode` (`"foreground" | "background" | "stopped"`), `activeViewerLeases`, `activeSubscriptionLeases`, `unseenCount`, `negativeCacheHits`, `negativeCacheSize`, and `triggers.{statusCompleted, seqCompleted, assistantCompleted, markTurnCompleted}`.
   - `observability.hookStatus` (omitted when all counters are zero): `{ applied, fallbacks, fallbacksByReason?, validationRejections?, sustainedDisagreements? }` (bounded to 32 allowlisted codes per map).
   - `hookStatusResolution` (opt-in `preferHookStatus` aggregate counters): `{ total, hookHit, fallback, fallbackReasons, byBackend?: { tmux?, herdrCore?, rex? } }`.
   - `agents[]`: per-pane `status` and `finishedUnseen` alongside `paneId`, `inputReady`, `inputMode`, `blockingSubprocess`, `agent`, `plain`, `pid`, and `tty`.
   - `hookStatusComparison` (local `tmux` + Claude only; omitted if 0 samples or tmux inactive): `agreements`, `noData`, `transientSkew`, `knownDivergences.postApprovalRunning`, `disagreements.{total, hookBlockedScreenIdle, hookWorkingScreenIdle, hookWorkingScreenBlocked, hookIdleScreenWorking, hookIdleScreenBlocked, other}`.
   - `backends.<name>.{available, error}`
   - `sessionHooks.claude.state`
3. Inspect persisted unseen state on disk: `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/finished-unseen.json` (`plugin/shared/persisted-names.ts`, `plugin/server/finished-unseen.ts`).

### Decision tree A — `Finished` (green unseen dot / pill / sidebar `✓` badge) is wrong

`FinishedUnseenStore` (`plugin/server/finished-unseen.ts`) keys entries by `paneSessionKey(terminalId, sessionRef)` (max `MAX_FINISHED_UNSEEN_ENTRIES = 256`). UI shows the badge only when `!plain && finishedUnseen && (status === "idle" || status === "done")` (`plugin/client/helpers.ts`, `plugin/client/badges.ts`).

```
`Finished` badge is wrong
├─ Badge APPEARED when it should NOT have (false positive)
│  ├─ User dismissed a blocked prompt back to `idle` on `tmux` or `Rex`?
│  │  └─ `statusCompleted` ignores `blocked -> idle`, BUT `TmuxStateTracker.observe` (`plugin/server/tmux/detect.ts`) and `RexBlockRegistry.observe` (`plugin/server/rex/core.ts`) both increment `completionSeq` on `blocked -> idle`, firing `seqCompleted` in `observePane` (`plugin/server/finished-unseen.ts`).
│  ├─ Chat WAS open on Desktop, yet badge still fired?
│  │  ├─ Desktop window was unfocused, hidden, or had no input for >5 min (`WINDOW_IDLE_MS = 5 * 60_000`, checked every 10 s in `plugin/client/ui/window-focus.ts`), or the chat DOM sentinel was off-screen (`IntersectionObserver` in `plugin/client/chat-viewer.tsx`), releasing the active-viewer lease.
│  │  └─ `mux.pane.viewing` subscription dropped (limit 128 global / 32 per client, `plugin/server/rpc-pane-seen.ts`) or unary `mux.pane.seen` renewal (20 s `CHAT_VIEWER_RENEW_MS`) missed the 45 s `DEFAULT_VIEWER_LEASE_TTL_MS` (`plugin/server/finished-unseen.ts`).
│  └─ Badge stuck after opening chat?
│     └─ Check `paneSeenNegativeCache` (`plugin/server/rpc-pane-seen.ts`: 15 s initial TTL, exponential backoff up to 90 s on repeated misses) or stale `sessionRef` mismatch between `finished-unseen.json` key and open session.
│
└─ Badge DID NOT appear when a turn finished (false negative)
   ├─ First sight after daemon restart?
   │  └─ Intentional: `!prev` in `observePane` (`plugin/server/finished-unseen.ts`) seeds the baseline and never marks unseen on first sight.
   ├─ Unbound pane finished while nobody had Overview open?
   │  └─ `StatePoller` (`plugin/server/rpc-state-poll.ts`) polls every 5 s (`STATE_POLL_MS`) for 60 s (`DEFAULT_STATE_POLL_LEASE_MS`) or while `mux.overview.subscribe` is active, then downgrades to 30 s (`DEFAULT_BACKGROUND_STATE_POLL_MS`) ONLY if `notificationsEnabled && server.notifications?.send`; otherwise background polling stops.
   ├─ Pane is `plain`, `stale: true`, or backend reported out-of-order older `stateChangeSeq`?
   │  └─ Intentionally ignored in `observePane` (`plugin/server/finished-unseen.ts`).
   ├─ Pane is remote and you are checking a **workspace row** badge?
   │  └─ Workspace row badges in `plugin/client/badges.ts` intentionally exclude remote panes (`remoteHostOf !== null`) and match local panes by longest-prefix directory without crossing `.worktrees`.
   └─ Another device (e.g. Desktop or Mobile) still held an active viewer lease (`mux.pane.viewing` / `mux.pane.seen`), suppressing unseen on completion (`plugin/server/finished-unseen.ts`).
```

### Decision tree B — `Needs you` (`blocked`) badge or notification is wrong

```
`Needs you` badge is wrong
├─ Backend is `tmux`
│  ├─ Check `diagnostics.hookStatusComparison.disagreements` (local Claude with optional hooks installed; sustained requires >=2 polls and >=1500 ms, `plugin/server/tmux/hook-shadow.ts`):
│  │  ├─ `hookIdleScreenBlocked` / `hookWorkingScreenBlocked` rising → screen scraper false positive.
│  │  │  Check `detectTmuxScreenStatus` and `looksLikeSelectionMenu` (`plugin/server/tmux/detect.ts`): ANY cursor glyph `[❯›>▶➤→]` on `\d+[.)]` with >=2 numbered options in the bottom 12 lines classifies `"blocked"` (e.g. `/model`, `/resume`, or numbered output with a leading arrow).
│  │  └─ `hookBlockedScreenIdle` rising → screen scraper missed an approval dialog (likely upstream CLI wording/UI drift; run `node scripts/capture-tui-fixtures.mjs --diff`).
│  └─ Non-Claude agent (`codex`, `agy`, `pi`): capture `tmux capture-pane -p -t <pane>` and test against per-agent bottom-line rules in `plugin/server/tmux/detect.ts`.
│
├─ Backend is `herdr-core`
│  └─ Status comes directly from OSC 7501 `term.status.state` (`mapHcStatusState`, `plugin/server/herdr-core/parse.ts`, `plugin/server/herdr-core/snapshot.ts`). Inspect `hc` terminal status directly. `working` with the message `N shell(s) still running` maps to `idle` (also on Rex): the turn is over and only background commands run.
│
├─ Backend is `Rex` *(Experimental)*
│  └─ Status comes from OSC 7501 `program_status` (`mapRexProgramStatus`, `plugin/server/rex/parse.ts`). Note: `state === "error"` with a truthy `status.kind` ALSO maps to `"blocked"`.
│
├─ Opt-in hook-first status (`preferHookStatus`, default `false` under **Settings → Plugins → Mux → Experimental → Hook-first status detection (Experimental)**)
│  ├─ Before enabling: check `diagnostics.hookStatusComparison` (or **Settings → Plugins → Mux → Diagnostics → Run check → Configuration → Hook status comparison**):
│  │  ├─ Verify `comparedSamples > 0` and high `agreementRatePct` (Health Check marks `>= 95%` green, `< 95%` warning), low `noData`, and zero unexplained sustained `disagreements.*`.
│  │  └─ `knownDivergences.postApprovalRunning` and `transientSkew` (<2 polls or <1500 ms) are expected and do not count as disagreements.
│  └─ After enabling: check `diagnostics.hookStatusResolution` (`hookHit`/`total`, `fallbackReasons.*`, `byBackend.{tmux,herdrCore,rex}`), `observability.hookStatus`, and `[paseo-mux:hook-status]` logs (`hook_applied`, `hook_fallback`, `hook_event_rejected`):
│     ├─ `fallbackBlockedGuard` rising → hook reported `idle`/`working` while screen/OSC reported `blocked`; safety invariant kept `blocked` (never downgrades `blocked`).
│     └─ `noEvents` / `expired` / `missingSessionId` / `ancestorsMismatch` / `processStartMismatch` / `timeout` (500 ms read cap) → inspect `hook_event_rejected` and verify hooks are current and agents were restarted after install (`plugin/server/backend/hook-status.ts`, `plugin/server/backend/hook-events.ts`).
│
├─ Overview shows `Needs you` badge, but no `pendingDecision` preview?
│  └─ `pendingDecision` (`plugin/server/rpc-overview.ts`) is populated ONLY for local, non-plain, `blocked` panes with an open, active, connected `MuxHarnessSession` whose `approvals.currentPendingDecision()` is non-null.
│
└─ Chat notice "Needs approval in the terminal" (`id: "blocked"`, `plugin/server/turns.ts`) missing, or push notification missing/duplicate?
   ├─ Chat notice is intentionally suppressed when interactive approvals are `"on"` (`plugin/server/session.ts`, `plugin/server/approvals.ts`).
   └─ Push notifications (`plugin/server/notifications.ts`) fire on `non-blocked -> blocked`, or after 2 consecutive `blocked` samples for a newly appearing pane in a baselined scope.
      The wording follows `blocked_on` (OSC 7501 `kind` on `herdr-core` and Rex, the dialog on screen on `tmux`): `needs approval`, `has a question`, or `needs you` when the backend cannot tell. It never changes the key or whether a notification is sent.
```

### How to reproduce

- **False-positive `Needs you` on `tmux`**: open `/model` or print a 2-item numbered list prefixed with `❯ 1.` at the bottom of a `tmux` agent pane.
- **False-positive `Finished`**: dismiss a blocked approval prompt to `idle` on `tmux` or `Rex`, or leave a Desktop browser tab idle for >5 minutes (`WINDOW_IDLE_MS`) before a turn finishes.
- **Missing `Finished`**: disable notifications, close the Overview screen for >60 s so `StatePoller` stops, and complete a turn in an unbound pane.

### Existing tests to consult

- `plugin/test/finished-unseen.test.ts`
- `plugin/test/observability-unseen.test.ts`
- `plugin/test/pane-seen-negative-cache.test.ts`
- `plugin/test/client-chat-viewer.test.ts`
- `plugin/test/client-badges-shortcuts.test.ts`
- `plugin/test/server-notifications.test.ts`
- `plugin/test/background-notifications.test.ts`
- `plugin/test/poll-lease-and-health-cache.test.ts`
- `plugin/test/claude-hook-events.test.ts`
- `plugin/test/hook-first-status.test.ts`
- `plugin/test/observability-hook-status.test.ts`
- `plugin/test/tmux-process-detect.test.ts`
- `plugin/test/cross-host-viewer.test.ts`
