# Architecture

For contributors. Users should start with the [README](../README.md) and [USAGE.md](USAGE.md); for debugging failures and triage decision trees, see [RUNBOOK.md](RUNBOOK.md). Detailed behaviour lives in the code's doc comments; this page is the map.

```
Paseo daemon
 ├─ client bundle (index.client.tsx): Mux screen, settings, composer pills, decision rows
 └─ server bundle (index.server.ts): providers mux-{pi,claude,codex,agy,generic}, management RPCs, hooks
        │  PaneBackendClient (server/backend/composite.ts)
        ├──▶ herdr-core  JSON-RPC 2.0 over a Unix socket       ids "hc:…"
        ├──▶ Rex         CLI + NDJSON event stream, connect-only ids "rex:…"
        └──▶ tmux        tmux commands + one shared /proc scan   ids "tmux:…"
               │  Pi only: <tmpdir>/pi-input-<pid>/sock ──▶ input companion (harness-extension/pi.ts)
               └─ agent transcripts (JSONL), tailed by the server
```

## Seams

| Seam | What crosses it | Code |
|---|---|---|
| Paseo plugin API | Provider protocol (`session.*`, `timeline.item`, `permission.requested`, `prompt.steer`, `session.usage`/`metrics`), settings, RPCs, screens | `index.server.ts`, `index.client.tsx`, `server/provider.ts`, `server/rpc.ts`, `shared/rpc.ts` |
| Pane backend | `agent.list`, `agent.start`, `agent.prompt`, `pane.list`, `pane.process_info`, `pane.send_text`/`send_keys`/`guarded_send_keys`, `workspace.*`, `tab.*`, `events.subscribe` | `server/backend/`, `server/{herdr-core,rex,tmux}/` |
| Pi companion | `inspect`, `submit`, `steer`, `configure`, `abort` | `server/harness/pi/input.ts`, `harness-extension/pi.ts` |

Every backend implements `PaneBackend` (`server/backend/pane-backend.ts`); `request(method, params)` is type-checked against `BackendParams` and routed by one dispatcher. The composite merges lists from all enabled backends, deduplicates a process seen twice (herdr-core > Rex > tmux), routes by id prefix, and prefers backends declaring `terminalAttach` (`herdr-core` → `tmux` → `Rex`) for unscoped creation.

## Modules

**Neutral core (`server/*.ts`)** — knows no specific agent; `test/core-is-neutral.test.ts` enforces it.

| Module | Role |
|---|---|
| `provider.ts` | One Paseo provider per adapter: catalog, import list, `session.open` (create, bind, reopen), prompt, interrupt, permission, configure |
| `session.ts` | `MuxHarnessSession`: one open chat; binding validation and `freeze` |
| `live-session.ts` | Reconcile loop: backend events, 2 s poll, transcript tail |
| `turns.ts` | `TurnTracker`, a pure turn state machine |
| `prompt.ts` | Admission, delivery, steer, Stop |
| `approvals.ts`, `harness/tui-approvals.ts` | Permission cards; TUI dialog parsing and scoped Allow/Deny |
| `config.ts`, `quota.ts` | Model/thinking selection; context and quota telemetry |
| `submitted-prompt.ts` | Matches a delivered prompt or steer to its transcript user row: exact text first, then with the CLI's own additions undone by `HarnessAdapter.unwrapRecordedPrompt` |
| `binding.ts` | What a chat is attached to, and its persistence |
| `launch.ts`, `restart.ts`, `reset.ts`, `signal-guard.ts` | Start an agent in a new pane; in-place SIGTERM + resume and `/clear`-`/new` reset guarded by live process identity and surviving interactive parent shell verification |
| `rpc.ts` | `mux.*` management RPCs and the overview |
| `finished-unseen.ts`, `rpc-pane-seen.ts` | Finished-unseen dots: edge-triggered turn completion per pane and session (persisted), cleared by `mux.pane.seen`; active-viewer leases held by open chats (`client/chat-viewer.tsx`) |
| `timeline.ts`, `file-tail.ts`, `forks.ts` | Transcript diffing into rows, torn-line-safe tailing, fork detection |

**Adapters (`server/harness/`)** — everything agent-specific sits behind `HarnessAdapter` (`types.ts`); `resolve.ts` maps a backend agent kind to one.

| Adapter | Kinds | Binding | Turn evidence | Input |
|---|---|---|---|---|
| `pi/` | `pi` | native ref (companion at turn 0, or adopted lazily on turn 1) | status until ref, then transcript | companion socket (or degraded backend fallback) |
| `claude/`, `codex/`, `agy/` | `claude`, `codex`, `agy` | native ref, adopted lazily on turn 1 | status, then transcript once idle | backend `agent.prompt` / `send_*` |
| `generic/` | any other | pane | status | backend `agent.prompt` |

Optional adapter members (`launch`, `resumeArgs`, `readConfig`, `configure`, `snapshotApprovals`, `findForks`, `listCommands`, `readQuota`, …) switch features on per adapter.

**Client (`client/`)** — `overview.tsx` composes the Mux screen from `ui/` (rows, workspace sections, the pane, New and Backends sheets, shared styles and primitives); pure, tested helpers live in `view.ts` (filters, search, sections), `helpers.ts`, `row.ts`, `time.ts`; `actions.ts` creates and binds chats and terminals.

**Shared (`shared/`)** — RPC contracts, `contracts.ts` (`agent.metadata.mux` schema and `MUX_BIND_OPTION`, documented in [USAGE.md](USAGE.md#for-orchestrators-identifying-mux-agents)), settings, labels and `persisted-names.ts` (every name written to users' machines). Paseo bundles `shared/` for both client and server, and its plugin builder rejects Node built-ins there, so `shared/` never imports `node:*` or `server/`; Node-only helpers such as `server/uninstall-cleanup-core.mjs` (also used by `scripts/install-tmux-hooks.mjs`) live under `server/`. `test/shared-bundle-purity.test.ts` enforces this.

## Binding and validation

A chat is bound to a backend **terminal** and persisted with the Paseo chat: `harness`, `terminalId`, `agentName`, `sessionRef`, `cwd`, `submittedMessages`, `occupant` (`{pid, tty, instanceId}` once validated), `decisions`.

Chats are **created** (`launchAgent`, then open), **bound** (`muxBind` option: attach to a running agent, replay history once the client calls `mux.chat.ready`), or **reopened** from persistence.

`validateAgent` runs on open, before every prompt, and on every reconcile: it re-lists agents and checks the terminal, agent kind, native session, foreground process and its identity (`processInstanceId`: pid + start time). Only definitive mismatches, confirmed missing agents, or non-recoverable validation errors (`InputValidationFreezeError`, unsupported remote panes) call `freeze`: the chat goes read-only, open cards are withdrawn, one notice is emitted, and no input is ever sent again. Transient failures (backend timeouts, unreadable foreground process info marked `foreground_unknown`, `/proc` or `ps` probe errors, or companion socket timeouts — including during `open()`) never freeze the chat: they leave it `active` with `connected = false` (input paused, zero bytes written) and complete initial validation and resume automatically on the next successful reconcile. A vanished terminal is recovered only if exactly one agent has the same session ref and the chat holds an `occupant`.

## Turn lifecycle

1. **Admission & idempotency** — `PromptController` deduplicates prompts by non-empty `clientMessageId` before admission checks (bounded 64-entry FIFO cache valid only within the same in-memory session instance — not persisted across session reopen/restart, cleared on `close()`, and retained across `freeze()`):
   - A settled cache hit re-emits `session.prompt_result` only (no extra `session.turn` or `session.notice`) without touching the backend. If a cached `turn` or `steer` refers to a turn that has already ended, it does not replay the stale `turnId` (Paseo would wait for a terminal `session.turn` event that will not fire again): a turn that ended `completed` replays `{ type: "completed" }`; one that failed, was canceled, or whose end was not observed replays `failed` with `delivery_uncertain`, so the duplicate neither reads as success nor is resent.
   - Concurrent duplicates arriving while the first call is admitting or delivering coalesce onto the in-flight call and receive the same `session.prompt_result`.
   - A failure that escapes admission still settles through the controller (`emitResult`), so coalesced duplicates get it and a later replay matches it; it is `not_written` only if it happened before the first terminal write, else `delivery_uncertain`. A `session.prompt` dispatch that throws for an open session (outside the controller) is settled by that session's controller too: a known outcome for the id is replayed, otherwise `delivery_uncertain`. Only `Unknown session` is reported directly as `not_written`.
   - Settled outcomes where bytes may have reached the terminal (`turn`, `steer`, and `failed` with `written_not_submitted` or `delivery_uncertain`) are cached. `failed` with `code: "not_written"` is intentionally **not** cached after settling so daemon retries reusing the same `clientMessageId` (`steer` → `auto` fallback, queued `handBack` retries) proceed once the blocker clears.
   - Admission then verifies active, connected, no running turn (or a steer into one), agent idle/done; revalidates, runs any pre-send input check, and reserves a turn.
2. **Delivery & failure codes** — four `PromptDelivery` outcomes: `accepted`, `rejected` (nothing written; turn released), `written_not_submitted` (text or attachments already written to the terminal, Enter refused, turn released, never resent), or `uncertain` (never resent). Every failed `session.prompt_result` sets `ProviderError.code` (`PromptErrorCode`) alongside a self-explanatory `message`:
   - `"not_written"` — nothing was written to the terminal/agent; safe to resend (pre-write validation/state guards, `Unknown session`, pre-send input check rejection/freeze, definite pre-write rejection).
   - `"written_not_submitted"` — text or image paths were written into the terminal input box, but Enter was not sent; do not resend, submit or clear in the terminal (post-paste pre-Enter guards, mixed image+text rejection after paste, `PromptDelivery` `written_not_submitted`).
   - `"delivery_uncertain"` — bytes may have been written or submitted and delivery could not be confirmed; do not resend, check the terminal (steer `uncertain` or post-delivery throw, `bindingLost` while pending after delivery started, uncertain auto turn failure).
   - For TUI adapters (`claude`, `codex`, `agy`), delivery runs three guards:
     - *Pre-send draft check (all backends)*: reads the visible terminal screen with ANSI attributes preserved (`strip_ansi: false`, e.g. `tmux capture-pane -p -e` / `rex capture --format=vt`, tracking SGR state across lines) so dim placeholder suggestions are distinguished from real drafts; rejects if a draft, shell/bash mode, or open completion menu is already present. `herdr-core` `terminal.read` returns plain text without ANSI attributes, so unstyled single-line text returns `unknown` (never blocking blindly on dynamic placeholders; multi-line drafts, bash mode, and open menus are still rejected).
     - *Lexical pre-check (all backends, before writing)*: rejects prompts ending in `@word` or starting with `!` (`claude`, `codex`, `agy`) before any bytes are written; `/command` prompts stay allowed.
     - *Occupant re-check & paste → verify → Enter (`tmux` & `Rex`)*: right before any write on a backend declaring `ansiScreenRead` + `guardedWrite` (`tmux` and `Rex`, both the split path and the `agent.prompt` fallback for steer or an unrecognised box), re-verifies the occupant (`agent.get`: not `blocked`, not `launch_pending`, still the adapter's native kind; live `pane.process_info`: still the bound foreground PID), refusing without writing with `rejected` (or `written_not_submitted` when images were already pasted). For non-steer messages with a recognised input box, it then writes text, settles, re-reads the visible screen, and sends Enter via `pane.guarded_send_keys` (pinned to the post-paste screen hash and expected foreground PID, marking the pane submitted on `ok`) only when the input box holds the exact pasted text (allowing only image attachment chips/paths as prefixes after image paste, and allowing a bare `/command` slash menu only when the uniquely highlighted row matches that exact command or its alias), no other completion menu is visible, and bash/shell mode is not active. When the box chrome is recognised on an unstyled (`NO_COLOR`) pane, it still runs paste → verify → Enter so placeholders are replaced and submitted while real drafts fail with `written_not_submitted`. Any post-paste, post-attachment fallback, or guarded-Enter refusal returns `written_not_submitted` and reports that the text is sitting unsent in the terminal. Mid-turn `steer` and messages with an unrecognised box run the pre-send draft check, lexical pre-check, and pre-write occupant check, then delegate to `agent.prompt` (since steer runs while the terminal screen is actively streaming). `herdr-core` (`ansiScreenRead: false`) receives the pre-send draft check and lexical pre-check, then submits via atomic daemon `terminal.send` (`agent.prompt` with `expected_pid`).
3. **Observation** — backend events + poll + transcript changes trigger `reconcile`, which feeds the tracker and emits changed timeline rows.
4. **End** — transcript evidence: backend idle and a new, known turn end in the transcript. Status evidence: backend idle/done held for the settle window.
5. **Stop** — Pi aborts through the companion; others send `Esc`.
6. **Connectivity** — a lost backend suspends input; after 60 s an in-flight turn fails.

## Pi companion

`harness-extension/pi.ts` is copied into Pi's extensions directory as `paseo-mux-pi-input.ts` (marker first line). The CommonJS server bundle can't read files beside its source, so `server/harness/pi/companion-source.ts` carries the companion text, generated at dev time; the server hashes it to tell a current install from an outdated one. **After changing `pi.ts`, run `npm run sync:companion-source`** (a test fails until you do). The plugin installs the companion only on an explicit **Install** (`mux.companion` RPC, `installPiCompanion`); there is no build step. Both it and `scripts/install-pi-companion.mjs` write atomically, refuse a foreign file unless asked to replace it, and refuse when no Pi profile exists.

## Optional Claude lifecycle hooks & tmux shadow comparison

When explicitly installed via `node plugin/scripts/install-tmux-hooks.mjs --optional` (the plugin itself never edits `~/.claude/settings.json`), the managed Claude hook script registers `SessionStart` (synchronous) plus version-gated `async: true` lifecycle hooks (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop` on Claude `>= 2.1.75`; `StopFailure` on `>= 2.1.78`; `Interrupt` on `>= 2.1.335`; fail-closed to `SessionStart` only when `claude --version` is unavailable/unparsable so Claude never opens a Settings Warning menu).

- **Storage (`server/backend/hook-events.ts`)**: Each lifecycle event writes one immutable `0600` JSON file atomically (no read-modify-write on a shared file) into `0700` directories `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/{tmux,hc,rex}-events/`. Only `PermissionRequest` may store `toolInput` (capped at 8 KiB, explicitly marked `toolInputTruncated: true` if larger, and pruned immediately on resolution events); prompts, tool outputs, errors, and assistant messages are never written. Files expire after 30 minutes and are capped at 24 per pane / 256 per directory.
- **Validation (`server/backend/hook-events.ts`, `server/backend/process-start-time.ts`)**: A record is valid only for a local pane when pane ID, bound `sessionId`, non-empty `ancestors` containing a live foreground PID (no legacy fallback for missing `ancestors`), and `ts > processStartMs` all match. Remote panes never inspect local PIDs or local event files. Missing events always yield `unknown`.
- **Tmux shadow comparison (`server/tmux/hook-shadow.ts`, `server/tmux/snapshot.ts`)**: During `TmuxSnapshotStore.captureSnapshot`, validated hook status is compared against screen-detected status in pure shadow mode (zero effect on `agent_status`, `state_change_seq`, `completion_seq`, turn detection, or keystroke delivery). Aggregate integer-only counters (`agreements`, `noData`, `transientSkew`, `knownDivergences.postApprovalRunning`, and sustained `disagreements` by category) are surfaced through the `server/diagnostics.ts` privacy allowlist as `hookStatusComparison`.
- **Approval card enrichment (`server/harness/claude/hook-approval-detail.ts`, `server/harness/tui-approvals.ts`)**: `claudeAdapter` injects an agent-neutral `TuiApprovalHookDetailSource` into `createTuiApprovalSupport` (Codex and Antigravity do not pass one). On local panes (`tmux`, `herdr-core`, `Rex`) when **exact** 4-rule validation yields **exactly one** unhandled `PermissionRequest` for `Bash` with non-truncated `toolInput.command` that strictly matches the live screen command (exact match when full; contiguous suffix when `screen_cutoff`), the card displays the sanitized hook command (control chars, ANSI escapes, and Unicode bidi/zero-width spoofing codepoints visibly escaped; head+tail with omitted counts when exceeding card budget). Hook detail **only** improves display and never relaxes cut-off/truncation Allow refusal; Allow re-verifies that the exact same single hook record still matches the live screen before sending keys; late arrivals never silently mutate content under an existing `pending.id`; and `overviewSummarySource` isolates overview summaries, diagnostics, timeline rows, and logs from hook command payloads.

## Checks

```bash
cd plugin
npm install --legacy-peer-deps
npm run typecheck   # server + client tsconfigs
npm test            # vitest
```

CI runs both on Node 22 and 24; `plugin/package.json` requires Node `^22.13.0 || >=24.3.0`, the floor set by react-native 0.86 and metro. To try a working copy: `paseo plugin install /abs/path/to/plugin`, install the Pi companion from the Mux screen if you use Pi, then watch `paseo plugin logs paseo-mux`.

`.github/workflows/ci-macos.yml` runs typecheck and unit tests plus the real tmux, Rex (`npm run test:rex-smoke`) and herdr-core (`npm run test:herdr-core-smoke`) smoke tests and the daemon e2e gate on `macos-latest` (arm64), with the Rex and herdr-core releases pinned in `plugin/server/compat.ts` and checked by sha256. On macOS the plugin fills tty and argv from a shared `ps` table instead of `/proc`, so the smokes compare each pane's process-info and identity tty with what the pane's own `tty` prints and check a foreground process's full argv; a null tty there once disabled cross-backend dedup without any error. It is not a merge gate: pull requests run it only when they touch server, shared, script, config or platform-sensitive test paths, and every push to `main` and a nightly run cover the rest.

### Daemon end-to-end gate (`npm run test:e2e:daemon`)

Unit tests run the TypeScript sources; they cannot see how Paseo bundles and loads the plugin. `test/daemon-e2e.integration.ts` starts a real `paseo daemon run` on a Unix socket, installs this directory with `installDirectoryPlugin`, and drives it through `@getpaseo/client` against a real tmux server. It uses no LLM and needs `paseo` (`npm i -g @getpaseo/cli`) and `tmux` on `PATH`; without them it skips, unless `PASEO_MUX_E2E_REQUIRED=1` (set in CI) turns the skip into a failure. It checks:

- the daemon builds and starts the plugin (`running`, no error), and a plugin whose server entry has no default export is rejected (`test/fixtures/e2e-broken-plugin`);
- the catalog's client bundle evaluates as the app loader does it, and every contributed `Component` is a plain function (a `React.memo` export fails here);
- one `mux-*` provider per harness adapter is registered;
- `mux.overview`, `mux.workspace.create` and `mux.pane.create` round-trip through the shared Zod contracts, with the backend pinned to tmux through the `mux-connection` settings RPC;
- `reloadPlugin` keeps settings and the live layout, and the plugin logs show no uncaught errors or schema failures.

Everything lives in one `/tmp/pmx-e2e-*` directory (short, for macOS's 104-byte socket limit): `PASEO_HOME`, the daemon socket, `HOME`, every `XDG_*` dir, `TMUX_TMPDIR` and `HC_SOCKET`; inherited `PASEO_*`, `HC_*`, `HERDR_*`, `REX_*`, `TMUX*` and agent config variables are dropped. `~/.paseo`, the user's tmux server and any running herdr-core or Rex are never touched. Teardown stops the daemon's process group, kills the sandbox tmux server and removes the directory, and fails if any survive.

The same gate runs these files against their own sandboxes:

- `daemon-e2e-catalog`: cold-start model and thinking-level catalogs for `mux-codex`, `mux-claude` and `mux-agy`.
- `daemon-e2e-herdr-core`: real herdr-core and tmux together, `backendMode` `auto` and `herdr-core`, launch routing between them.
- `daemon-e2e-rex`: real Rex, herdr-core and tmux together: Rex workspace/window/block creation and `mux.pane.close`, routing by `muxBackend`, `muxWorkspaceId` and `defaultLaunchBackend: "rex"`, conflicting options, and `backendMode: "rex"`.
- `daemon-e2e-lifecycle`: a fake Claude (`test/support/fake-claude.cjs`) on each of tmux, herdr-core and Rex: bind and send, `clientMessageId` idempotency, queued steers, finished-unseen, in-place `/clear` and `/new`, plugin reload, and the freeze after the foreground process is replaced.

The Rex sandboxes start their own `rex server run` and set `REX_RUNTIME_DIR`: Rex keeps its socket in `/run/user/<uid>/rex` even when `XDG_RUNTIME_DIR` points elsewhere, so without it a test would reach (or create) the user's own Rex server. Each Rex sandbox checks that the CLI resolves to its own socket before starting the server.

### Real-CLI canary (`npm run test:e2e:real-cli`)

`test/real-cli-canary.integration.ts` is an opt-in local / scheduled canary (not run in per-PR CI) that launches real locally installed `claude`, `codex`, `pi`, and `agy` CLIs inside an isolated `/tmp/pmx-canary-*` sandbox with placeholder credentials (zero LLM tokens), verifies Claude workspace-trust Allow (`<= 5s` to input-ready), Codex/Pi/Antigravity cold-start identification & Pi companion socket handshake, and runs `scripts/capture-tui-fixtures.mjs --diff` for upstream TUI drift detection. See [plugin/test/fixtures/tui/README.md](../plugin/test/fixtures/tui/README.md) for prerequisites, isolation details, and drift troubleshooting.

### Frontend end-to-end gate (`npm run test:e2e:frontend`)

`test/frontend-e2e.integration.ts` starts an isolated `paseo daemon run` on an ephemeral TCP port (`127.0.0.1:<port>`) with `PASEO_WEB_UI_ENABLED=true`, installs this plugin (staged without `node_modules`), backs it with isolated `tmux` and `herdr-core`, and drives Paseo's real bundled Web UI (`@getpaseo/server/dist/server/web-ui/`) in headless Playwright Chromium across both `1280×800` desktop and `390×844` mobile viewports. It uses zero LLM tokens (POSIX process stubs, sanitized cold-start catalog fixtures, and Stage 2.1 recorded TUI frames), hard-blocks `:6767` in Playwright, and runs in Linux CI (`e2e-frontend` job in `.github/workflows/ci.yml`, pinned to `@getpaseo/cli@0.21.1` with `PASEO_MUX_E2E_STRICT_VERSION=1` so daemon and frontend never drift). Gating assertions verify DOM state and `boundingBox()` geometry only; review screenshots (Overview, NewSheet, PaneSheet, plugin approval, and native TUI workspace-trust approval card) are uploaded as non-gating artifacts. See [plugin/test/e2e-frontend/README.md](../plugin/test/e2e-frontend/README.md) for prerequisites and environment overrides.

## Conventions

- Server code imports types only from `@getpaseo/plugin`, never `@getpaseo/client` or `@getpaseo/server`.
- User-facing strings say what happened and what to do. TROUBLESHOOTING quotes them; change both together.
- Uncertain outcomes are reported as uncertain and never retried.
- Names written to users' machines live in `shared/persisted-names.ts`. Renaming one, a provider id (`mux-*`), an RPC name or a settings id orphans installed state and needs a migration.
- Approvals never press Enter blindly: cards label Allow with its scope (`Allow once` or `Trust folder`) and omit Allow when the screen is unrecognised, cut off on screen or truncated to fit the card, or offers no one-time allow or workspace-trust option; before sending any key, the screen is re-read and Allow is refused with zero keys sent unless the full live dialog and card scope still match (not cut off or truncated) and the cursor is on a one-time yes (or the workspace-trust answer on a `Trust folder` card).
