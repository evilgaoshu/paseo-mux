# Architecture

For contributors. Users should start with the [README](../README.md) and [USAGE.md](USAGE.md); for debugging failures and triage decision trees, see [RUNBOOK.md](RUNBOOK.md). Detailed behaviour lives in the code's doc comments; this page is the map.

```
Paseo daemon
 ├─ client bundle (index.client.tsx): Mux screen, settings, sidebar, composer pills, timeline rows
 └─ server bundle (index.server.ts): providers mux-{pi,claude,codex,agy,generic}, management RPCs, hooks
        │  PaneBackendClient (server/backend/composite.ts)
        ├──▶ herdr-core  JSON-RPC 2.0 over Unix socket                  ids "hc:…"
        ├──▶ Rex         (Experimental) CLI + NDJSON events, no attach  ids "rex:…"
        └──▶ tmux        tmux CLI + /proc (Linux) or shared ps (macOS)  ids "tmux:…"
               │  Pi only: $XDG_RUNTIME_DIR / <tmpdir> pi-input-<pid>/sock ──▶ companion (harness-extension/pi.ts)
               └─ agent transcripts (JSONL), tailed by the server
```

## Seams

| Seam | What crosses it | Code |
|---|---|---|
| Paseo plugin API | Provider protocol (`session.*`, `timeline.item`, `permission.requested`, `prompt.steer`, `session.usage`/`metrics`), settings, RPCs & subscriptions, screens, timeline renderers | [`index.server.ts`](../plugin/index.server.ts), [`index.client.tsx`](../plugin/index.client.tsx), [`server/provider.ts`](../plugin/server/provider.ts) (`provider-*.ts`), [`server/rpc.ts`](../plugin/server/rpc.ts) (`rpc-*.ts`), [`shared/rpc.ts`](../plugin/shared/rpc.ts) |
| Pane backend | `agent.{list,get,start,prompt,rename}`, `pane.{list,read,process_info,process_identity,send_text,send_keys,guarded_send_keys,interrupt,close}`, `workspace.*`, `tab.*`, `integration.list`, `events.subscribe` | [`server/backend/`](../plugin/server/backend/), [`server/herdr-core/`](../plugin/server/herdr-core/), [`server/rex/`](../plugin/server/rex/), [`server/tmux/`](../plugin/server/tmux/) |
| Pi companion | `inspect`, `submit`, `steer`, `configure`, `abort` | [`server/harness/pi/input.ts`](../plugin/server/harness/pi/input.ts), [`server/harness/pi/input-routing.ts`](../plugin/server/harness/pi/input-routing.ts), [`harness-extension/pi.ts`](../plugin/harness-extension/pi.ts) |
| Hook decision socket | Local NDJSON `PermissionRequest` wait/decision (`allow`, `deny`, `fallback`, `cancelled`) over `0600` Unix socket | [`server/hook-decision-server.ts`](../plugin/server/hook-decision-server.ts), [`server/hook-decision-broker.ts`](../plugin/server/hook-decision-broker.ts), [`server/harness/claude/hook-approval-decision.ts`](../plugin/server/harness/claude/hook-approval-decision.ts), [`scripts/install-tmux-hooks.mjs`](../plugin/scripts/install-tmux-hooks.mjs) |

Every backend implements `PaneBackend` ([`server/backend/pane-backend.ts`](../plugin/server/backend/pane-backend.ts)); `request(method, params)` is type-checked against `BackendParams` and routed by one dispatcher. The composite ([`server/backend/composite.ts`](../plugin/server/backend/composite.ts), `composite-{merge,health}.ts`) merges lists from enabled backends, deduplicates a process seen twice (`herdr-core > Rex > tmux`), routes by id prefix, and prefers backends declaring `terminalAttach` (`herdr-core` → `tmux` → `Rex`) for unscoped creation.

## Modules

Paths below are relative to `plugin/`.

**Neutral core** (`server/*.ts`, `server/harness/{types,resolve,jsonl-tail,process-identity,tui-approval*,kit/}`) — knows no specific agent; enforced by [`test/core-is-neutral.test.ts`](../plugin/test/core-is-neutral.test.ts).

| Module family | Role |
|---|---|
| [`provider.ts`](../plugin/server/provider.ts), `provider-{open,catalog,origin}.ts` | One Paseo provider per adapter: catalog, import list, `session.open` (create, bind, reopen), prompt, interrupt, permission, configure |
| [`session.ts`](../plugin/server/session.ts), `session-{validation,effects,telemetry,types}.ts`, [`live-session.ts`](../plugin/server/live-session.ts), [`binding.ts`](../plugin/server/binding.ts) | `MuxHarnessSession` lifecycle, binding persistence, live validation/`freeze`, event + 2 s poll + transcript reconcile loop |
| [`turns.ts`](../plugin/server/turns.ts), [`prompt.ts`](../plugin/server/prompt.ts), `prompt-{idempotency,content,image-paste,interrupt}.ts`, [`pending-steers.ts`](../plugin/server/pending-steers.ts), [`submitted-prompt.ts`](../plugin/server/submitted-prompt.ts) | Pure `TurnTracker` state machine, prompt admission/idempotency/delivery/image-paste/Stop, steer queue, transcript user-row correlation |
| [`approvals.ts`](../plugin/server/approvals.ts), `approvals-{cards,summary}.ts`, [`harness/tui-approvals.ts`](../plugin/server/harness/tui-approvals.ts), `harness/tui-approval-{detail,dialog,hook,resolve}.ts`, [`harness/kit/hook-text-sanitize.ts`](../plugin/server/harness/kit/hook-text-sanitize.ts) | Permission cards (`via hook` / `via screen`), TUI dialog parsing, optional hook enrichment, scoped Allow/Deny, hook text sanitization |
| [`hook-decision-server.ts`](../plugin/server/hook-decision-server.ts), [`hook-decision-broker.ts`](../plugin/server/hook-decision-broker.ts), `hook-decision-protocol.ts`, `hook-socket-path.mjs` | Agent-neutral local Unix domain socket server and exactly-once pending-request broker for synchronous hook approvals |
| [`timeline.ts`](../plugin/server/timeline.ts), [`compact-timeline.ts`](../plugin/server/compact-timeline.ts), [`file-tail.ts`](../plugin/server/file-tail.ts), [`stat-watch.ts`](../plugin/server/stat-watch.ts), [`forks.ts`](../plugin/server/forks.ts), [`activity.ts`](../plugin/server/activity.ts) | Transcript diffing, compact activity grouping, torn-line-safe tailing, file watching, fork detection |
| [`config.ts`](../plugin/server/config.ts), [`quota.ts`](../plugin/server/quota.ts), [`discovery.ts`](../plugin/server/discovery.ts) | Model/thinking selection, context/quota telemetry, session import discovery |
| [`launch.ts`](../plugin/server/launch.ts), [`restart.ts`](../plugin/server/restart.ts), [`reset.ts`](../plugin/server/reset.ts), [`signal-guard.ts`](../plugin/server/signal-guard.ts), [`shell.ts`](../plugin/server/shell.ts), [`pane-close-verify.ts`](../plugin/server/pane-close-verify.ts) | Guarded launch, in-place SIGTERM + resume, `/clear`-`/new` reset, bare-shell and pane-close checks |
| [`rpc.ts`](../plugin/server/rpc.ts), `rpc-{attach,backend,chats,context,overview,overview-sub,pane-seen,panes,probes,quota,reconnect,state-poll,support}.ts`, [`finished-unseen.ts`](../plugin/server/finished-unseen.ts), `finished-unseen-{identity,leases,persistence}.ts` | `mux.*` management RPCs, overview/viewer subscriptions, persisted finished-unseen dots, active-viewer leases |
| [`backend-registry.ts`](../plugin/server/backend-registry.ts), [`host.ts`](../plugin/server/host.ts), [`metadata-mirror.ts`](../plugin/server/metadata-mirror.ts), [`bound-sessions.ts`](../plugin/server/bound-sessions.ts), [`pane-claims.ts`](../plugin/server/pane-claims.ts), [`diagnostics.ts`](../plugin/server/diagnostics.ts), [`compat.ts`](../plugin/server/compat.ts), [`cli-versions.ts`](../plugin/server/cli-versions.ts), [`notifications.ts`](../plugin/server/notifications.ts), [`paseo-usage-guard.ts`](../plugin/server/paseo-usage-guard.ts), [`uninstall-cleanup.ts`](../plugin/server/uninstall-cleanup.ts) | Backend lifecycle, `agent.metadata.mux` mirroring, single-owner pane claims, redacted diagnostics & compat baselines, notifications, uninstall cleanup |

**Shared TUI harness helpers** (`server/harness/`) — [`tui-prompt.ts`](../plugin/server/harness/tui-prompt.ts), [`prompt-guards.ts`](../plugin/server/harness/prompt-guards.ts) (`prompt-guard-{ansi,box,overlays,parsers,verify}.ts`), and [`approval-options.ts`](../plugin/server/harness/approval-options.ts) implement guarded prompt delivery and approval-option parsing shared by `claude/`, `codex/`, and `agy/`.

**Backends** (`server/backend/`, `server/{herdr-core,rex,tmux}/`) — never import `server/harness/*` or each other (`test/core-is-neutral.test.ts`).

| Directory | Role |
|---|---|
| [`server/backend/`](../plugin/server/backend/) | `pane-backend.ts` contract/dispatcher, `protocol.ts`, `composite*.ts`, `guarded-write.ts`, `approval-anchor.ts` (box-border single source of truth), `hook-events.ts`/`hook-store.ts`, `observer*.ts`, `process-{identity,instance,start-time}.ts`, `ps-table-cache.ts`, `agent-probes.ts` |
| [`server/herdr-core/`](../plugin/server/herdr-core/) | Unix-socket JSON-RPC driver (`terminalAttach: true`, `ansiScreenRead: false`, `nativeInterrupt: true`, local `liveSessionRef`) |
| [`server/rex/`](../plugin/server/rex/) *(Experimental)* | Rex CLI + NDJSON event observer (`client.ts`, `snapshot*.ts`, `block-*.ts`, `parse*.ts`; `terminalAttach: false`, `ansiScreenRead: true`, supports workspace/tab/pane creation and close) |
| [`server/tmux/`](../plugin/server/tmux/) | tmux CLI + `/proc` or macOS `ps` scan (`client.ts`, `snapshot.ts`, `detect.ts`, `pane-{io,process}.ts`, `layout.ts`, `hook-shadow.ts`; `terminalAttach: true`, `ansiScreenRead: true`) |

**Adapters** (`server/harness/`) — everything agent-specific sits behind `HarnessAdapter` ([`types.ts`](../plugin/server/harness/types.ts)); [`resolve.ts`](../plugin/server/harness/resolve.ts) and [`registry.ts`](../plugin/server/harness/registry.ts) map a backend agent kind to an adapter.

| Adapter | Kinds | Binding | Turn evidence | Input |
|---|---|---|---|---|
| [`pi/`](../plugin/server/harness/pi/) | `pi` | native ref (companion at turn 0, or adopted lazily on turn 1) | status until ref, then transcript | companion socket (or degraded backend fallback) |
| [`claude/`](../plugin/server/harness/claude/), [`codex/`](../plugin/server/harness/codex/), [`agy/`](../plugin/server/harness/agy/) | `claude`, `codex`, `agy` | native ref, adopted lazily on turn 1 | status, then transcript once idle | `tui-prompt.ts` (`agent.prompt` / guarded `send_*`) |
| [`generic/`](../plugin/server/harness/generic/) *(Experimental)* | any other | pane | status | backend `agent.prompt` |

Optional `HarnessAdapter` members (`launch`, `resumeArgs`, `readConfig`, `configure`, `snapshotApprovals`, `findForks`, `listCommands`, `readQuota`, …) switch features on per adapter.

**Client** (`client/`, `client/ui/`) — [`overview.tsx`](../plugin/client/overview.tsx) (`overview-*.ts(x)`) composes the Mux screen from `client/ui/` (rows, workspace sections, `pane-sheet*.tsx`, `new-sheet.tsx`, `backends-sheet.tsx`, `filter-sheet.tsx`, `sort-sheet.tsx`, `remote-hosts*.ts`, shared styles/primitives/hooks) backed by pure tested helpers in [`view.ts`](../plugin/client/view.ts) (`view-*.ts`), [`helpers.ts`](../plugin/client/helpers.ts) (`helpers-*.ts`), [`row.ts`](../plugin/client/row.ts), [`time.ts`](../plugin/client/time.ts), and [`actions.ts`](../plugin/client/actions.ts). Settings live in [`settings.tsx`](../plugin/client/settings.tsx) (`settings-*.ts(x)`); chat/composer contributions live in [`chat-viewer.tsx`](../plugin/client/chat-viewer.tsx), `cross-host-viewer*.ts`, [`home.tsx`](../plugin/client/home.tsx), [`pending-steers-pill.tsx`](../plugin/client/pending-steers-pill.tsx), [`decision-row.tsx`](../plugin/client/decision-row.tsx), [`activity-group-row.tsx`](../plugin/client/activity-group-row.tsx), [`sidebar.tsx`](../plugin/client/sidebar.tsx), [`shortcuts.ts`](../plugin/client/shortcuts.ts), and [`notifications.ts`](../plugin/client/notifications.ts).

**Shared** (`shared/`) — RPC & subscription schemas ([`rpc.ts`](../plugin/shared/rpc.ts), [`pending-steers.ts`](../plugin/shared/pending-steers.ts)), external contracts ([`contracts.ts`](../plugin/shared/contracts.ts) — `agent.metadata.mux` and `MUX_BIND_OPTION`, documented in [USAGE.md](USAGE.md#for-orchestrators-identifying-mux-agents)), timeline payloads ([`decision.ts`](../plugin/shared/decision.ts), [`activity-group.ts`](../plugin/shared/activity-group.ts)), settings/labels/flags ([`settings.ts`](../plugin/shared/settings.ts), [`labels.ts`](../plugin/shared/labels.ts), [`experimental.ts`](../plugin/shared/experimental.ts), [`remote.ts`](../plugin/shared/remote.ts), [`notifications.ts`](../plugin/shared/notifications.ts), [`companion.ts`](../plugin/shared/companion.ts), [`model.ts`](../plugin/shared/model.ts)), and [`persisted-names.ts`](../plugin/shared/persisted-names.ts). Paseo bundles `shared/` for both client and server and rejects Node built-ins there, so `shared/` never imports `node:*` or `server/` (enforced by [`test/shared-bundle-purity.test.ts`](../plugin/test/shared-bundle-purity.test.ts)); Node-only helpers such as [`server/uninstall-cleanup-core.mjs`](../plugin/server/uninstall-cleanup-core.mjs) live under `server/`.

## Binding and validation

A chat is bound to a backend **terminal** and persisted with the Paseo chat (`harness`, `terminalId`, `agentName`, `sessionRef`, `cwd`, `submittedMessages`, `occupant`, `decisions` — see [`server/binding.ts`](../plugin/server/binding.ts)). Chats are **created** (`launchAgent`, then open), **bound** (`muxBind` attaches to a running agent and replays history once the client calls `mux.chat.ready`), or **reopened** from persistence ([`server/provider-open.ts`](../plugin/server/provider-open.ts), [`server/session.ts`](../plugin/server/session.ts)).

`validateAgent` runs on open, before every prompt, and on every reconcile: it checks the terminal, agent kind, native session, foreground process, and `processInstanceId` (pid + start time). Only definitive mismatches, confirmed missing agents, or non-recoverable errors call `freeze` (read-only permanently, cards withdrawn, one notice emitted). Transient failures (`foreground_unknown`, backend/probe/companion timeouts) leave the chat `active` with `connected = false` (input paused, zero bytes written) and auto-resume on the next healthy reconcile; a vanished terminal recovers only on a unique `sessionRef` match when an `occupant` is recorded. Full rules live in [`server/session-validation.ts`](../plugin/server/session-validation.ts) and [`server/session.ts`](../plugin/server/session.ts).

## Turn lifecycle

1. **Admission & idempotency** — `PromptController` deduplicates prompts by non-empty `clientMessageId` before admission (bounded in-memory FIFO cache, in-flight coalescing, ended-turn projection, and uncached `not_written` so safe retries proceed), then verifies active/connected/idle state, revalidates the binding, runs pre-send checks, and reserves a turn. See [`server/prompt-idempotency.ts`](../plugin/server/prompt-idempotency.ts), [`server/prompt.ts`](../plugin/server/prompt.ts), and [`server/provider.ts`](../plugin/server/provider.ts).
2. **Delivery & failure codes** — Adapters return one of four `PromptDelivery` outcomes (`accepted`, `rejected`, `written_not_submitted`, `uncertain`) and failed `session.prompt_result` events carry `ProviderError.code` (`PromptErrorCode`: `not_written` safe to retry; `written_not_submitted` and `delivery_uncertain` never resent). TUI adapters (`claude`, `codex`, `agy`) run three guards before/around writes: ANSI-aware pre-send draft/mode/menu check, pre-write lexical hazard check, and live occupant re-check plus split paste → verify → `pane.guarded_send_keys` Enter on backends declaring `ansiScreenRead` + `guardedWrite`. Full contracts and guard details live in [`server/harness/types.ts`](../plugin/server/harness/types.ts), [`server/prompt.ts`](../plugin/server/prompt.ts), [`server/prompt-image-paste.ts`](../plugin/server/prompt-image-paste.ts), [`server/harness/tui-prompt.ts`](../plugin/server/harness/tui-prompt.ts), and [`server/harness/prompt-guards.ts`](../plugin/server/harness/prompt-guards.ts) (`prompt-guard-*.ts`).
3. **Observation** — Backend events, the 2 s poll, and transcript changes trigger `reconcile`, which updates `TurnTracker` and emits changed timeline rows ([`server/live-session.ts`](../plugin/server/live-session.ts), [`server/timeline.ts`](../plugin/server/timeline.ts), [`server/turns.ts`](../plugin/server/turns.ts)).
4. **End** — Transcript evidence completes on backend idle plus a new known turn end in the transcript; status evidence completes once backend idle/done holds for the settle window ([`server/turns.ts`](../plugin/server/turns.ts)).
5. **Stop** — Pi aborts through the companion; other adapters send `Esc` (or backend native interrupt) and watch for settlement ([`server/prompt-interrupt.ts`](../plugin/server/prompt-interrupt.ts)).
6. **Connectivity** — A lost backend suspends input; after 60 s an in-flight turn fails ([`server/live-session.ts`](../plugin/server/live-session.ts), [`server/turns.ts`](../plugin/server/turns.ts)).

## Pi companion

[`harness-extension/pi.ts`](../plugin/harness-extension/pi.ts) is copied into Pi's extensions directory as `paseo-mux-pi-input.ts` (marker first line). Because the CommonJS server bundle cannot read sibling files, [`server/harness/pi/companion-source.ts`](../plugin/server/harness/pi/companion-source.ts) embeds the generated source and [`server/harness/pi/companion-hash.ts`](../plugin/server/harness/pi/companion-hash.ts) hashes it to detect outdated installs. **After changing `pi.ts`, run `npm run sync:companion-source`** (`test/pi-companion-install.test.ts` fails until you do). Installs happen only on explicit user action (`mux.companion` RPC via [`server/harness/pi/companion-install.ts`](../plugin/server/harness/pi/companion-install.ts), or [`scripts/install-pi-companion.mjs`](../plugin/scripts/install-pi-companion.mjs)): atomic write, refuses foreign files unless told to replace, and refuses when no Pi profile exists.

## Optional Claude lifecycle hooks & tmux shadow comparison

When explicitly installed via `node plugin/scripts/install-tmux-hooks.mjs --optional` (the plugin never edits `~/.claude/settings.json`), the managed hook registers synchronous `SessionStart`, a version-gated synchronous `PermissionRequest` hook with explicit `timeout` (on Claude `>= 2.1.332`; `2.1.75`–`2.1.331` keep the async display-only entry), plus version-gated `async: true` lifecycle hooks, failing closed to `SessionStart` only if `claude --version` is unavailable ([`scripts/install-tmux-hooks.mjs`](../plugin/scripts/install-tmux-hooks.mjs)).

- **Storage & validation** — Each event writes one immutable `0600` JSON file into `0700` `{tmux,hc,rex}-events/` with data minimization (only `PermissionRequest` may store `toolInput`, capped at 8 KiB) and 30 min TTL; reads enforce local-only 4-rule validation (pane ID, bound `sessionId`, live foreground PID in `ancestors`, `ts > processStartMs`) and treat missing events as `unknown` ([`server/backend/hook-events.ts`](../plugin/server/backend/hook-events.ts), [`server/backend/process-start-time.ts`](../plugin/server/backend/process-start-time.ts)).
- **Tmux shadow comparison** — `TmuxSnapshotStore.captureSnapshot` compares validated hook status against screen-detected status with zero behavioural effect and exposes integer-only counters as `hookStatusComparison` through the diagnostics allowlist ([`server/tmux/hook-shadow.ts`](../plugin/server/tmux/hook-shadow.ts), [`server/tmux/snapshot.ts`](../plugin/server/tmux/snapshot.ts), [`server/diagnostics.ts`](../plugin/server/diagnostics.ts)).
- **Approval card enrichment** — For local Claude panes, a single validated `Bash` `PermissionRequest` matching the live screen command enriches card display with sanitized text without ever relaxing cut-off/truncation Allow refusals, re-verifies before Allow sends keys, avoids silently mutating existing cards, and isolates overview/diagnostics/logs via `overviewSummarySource` ([`server/harness/claude/hook-approval-detail.ts`](../plugin/server/harness/claude/hook-approval-detail.ts), [`server/harness/tui-approval-hook.ts`](../plugin/server/harness/tui-approval-hook.ts), [`server/harness/tui-approvals.ts`](../plugin/server/harness/tui-approvals.ts)).
- **Synchronous approval decisions** — On local panes with an active connected bound chat and an unexpired active-viewing lease, the synchronous `PermissionRequest` hook connects to the plugin's private `0600` Unix socket (`<stateBase>/hook/s` in a `0700` dir, or a short deterministic `/tmp/pmx-hk-<uid>-<hash8>/s` fallback if > 100 UTF-8 bytes) and waits up to the configured bounded timeout (30 s main thread, 10 s subagents) for an explicit one-time `allow` (never `updatedPermissions` or `updatedInput`) or `deny` decision bound 1:1 to a unique `requestId`, verified against live foreground PID ancestry, `processInstanceId(pid, { fresh: true })`, and `session_id`. Only allowlisted tools (`Bash`, `Edit`, `Write`, `NotebookEdit`) use this path; tools requiring `updatedInput` or interactive choices (`AskUserQuestion`, `ExitPlanMode`, etc.), remote panes, unbound/unviewed panes, timeouts, and any socket/validation error fail closed by exiting `0` with empty stdout, falling back to the terminal dialog and the legacy TUI screen + `guarded_send_keys` flow ([`server/hook-decision-server.ts`](../plugin/server/hook-decision-server.ts), [`server/hook-decision-broker.ts`](../plugin/server/hook-decision-broker.ts), [`server/harness/claude/hook-approval-decision.ts`](../plugin/server/harness/claude/hook-approval-decision.ts)).

## Checks

```bash
cd plugin
npm ci
npm run lint        # Biome (--error-on-warnings)
npm run typecheck   # server, client, and e2e-frontend tsconfigs
npm test            # Vitest unit suites
```

PR CI (`.github/workflows/ci.yml`) runs `lint`, `typecheck`, and `test` on Node 22 and 24 (`plugin/package.json` requires Node `^22.13.0 || >=24.3.0`). To try a working copy: `paseo plugin install /abs/path/to/plugin`, install the Pi companion from the Mux screen if you use Pi, then watch `paseo plugin logs paseo-mux`.

- **macOS smokes (`.github/workflows/ci-macos.yml`)** — Non-gating PR workflow (path-filtered, plus every `main` push and nightly) running unit tests, real `tmux`, Rex (`test:rex-smoke`), and herdr-core (`test:herdr-core-smoke`) smokes, and the daemon e2e gate on `macos-latest` (arm64). Versions come from [`plugin/server/compat.ts`](../plugin/server/compat.ts) (via `scripts/read-compat.mjs`), verifying macOS `ps`-table tty/argv fidelity for cross-backend dedup.
- **Daemon e2e (`npm run test:e2e:daemon`)** — Starts a real `paseo daemon run` on a Unix socket and loads the bundled plugin against real `tmux`, `herdr-core`, and `rex` in isolated `/tmp/pmx-e2e-*` sandboxes (short path for macOS's 104-byte socket limit; sets `REX_RUNTIME_DIR` so Rex tests never touch the user's server; skips when tools are missing unless `PASEO_MUX_E2E_REQUIRED=1`). Covers bundling/component checks (`daemon-e2e`), cold-start catalogs (`daemon-e2e-catalog`), `herdr-core` (`daemon-e2e-herdr-core`), Rex (`daemon-e2e-rex`), fake-Claude lifecycle across all backends (`daemon-e2e-lifecycle`), and Pi zero-turn recovery (`daemon-e2e-pi-zero-turn`).
- **Frontend e2e (`npm run test:e2e:frontend`)** — Runs Paseo's real Web UI in headless Playwright Chromium across desktop (`1280×800`) and mobile (`390×844`) viewports (`test/frontend-e2e.integration.ts` and `test/frontend-e2e-mobile.integration.ts`), with zero LLM tokens and `@getpaseo/cli` pinned via `server/compat.ts`. See [plugin/test/e2e-frontend/README.md](../plugin/test/e2e-frontend/README.md).
- **Real-CLI canary (`npm run test:e2e:real-cli`)** — Opt-in local / scheduled canary (`test/real-cli-canary.integration.ts`) launching real `claude`, `codex`, `pi`, and `agy` CLIs in an isolated `/tmp/pmx-canary-*` sandbox (zero LLM tokens) plus `scripts/capture-tui-fixtures.mjs --diff` drift detection. See [plugin/test/fixtures/tui/README.md](../plugin/test/fixtures/tui/README.md).

## Conventions

- Server code imports types only from `@getpaseo/plugin`, never `@getpaseo/client` or `@getpaseo/server`.
- User-facing strings say what happened and what to do. [TROUBLESHOOTING.md](TROUBLESHOOTING.md) quotes them; change both together.
- Uncertain outcomes are reported as uncertain and never retried.
- Names written to users' machines live in [`shared/persisted-names.ts`](../plugin/shared/persisted-names.ts). Renaming one, a provider id (`mux-*`), an RPC name, or a settings id orphans installed state and needs a migration.
- Approvals never press Enter blindly: cards label Allow with its scope (`Allow once` / `Trust folder`), omit Allow when unrecognised, cut off, or truncated, and re-verify the live dialog, scope, and cursor before `pane.guarded_send_keys` sends any key ([`server/harness/tui-approvals.ts`](../plugin/server/harness/tui-approvals.ts), [`server/harness/tui-approval-resolve.ts`](../plugin/server/harness/tui-approval-resolve.ts)).
