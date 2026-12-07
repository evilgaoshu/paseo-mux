# Architecture

For contributors. Users should start with the [README](../README.md) and [USAGE.md](USAGE.md).

Version `v0.3.0` connects Paseo to Pi, Claude Code, Codex, Antigravity (`agy`), and other agents running in **`herdr-core` (`hc`), Rex, and/or tmux** panes simultaneously (`backendMode: "auto" | "herdr-core" | "rex" | "tmux"`, default `"auto"`). Dedicated adapters read each agent's local JSONL transcript (for timeline, context window usage, read-only model/thinking display, and slash commands); Pi also loads an in-process input companion for live config, steer, and abort, while Tier-2 adapters (`claude`, `codex`, `agy`) and `generic` use the active backend (`agent.prompt`, `pane.send_text`, `pane.send_keys`) for prompt delivery, mid-turn steering (`prompt.steer`), native remote `[Allow]`/`[Deny]` approval cards (`harness/tui-approvals.ts`), and Stop. `herdr-core`, Rex, or tmux owns every terminal and process.

```
Paseo daemon
 ├─ client bundle (index.client.tsx): Mux screen ([herdr-core]/[Rex]/[tmux] badges, Show shells toggle), settings (backendMode, hc socket, rex bin), Reconnect + model composer pills, timeline row
 └─ server bundle (index.server.ts): providers "herdr-pi", "herdr-claude", "herdr-codex", "herdr-agy", "herdr-generic", management RPCs, hooks
        │  seam 2: CompositeBackendClient (server/backend/composite.ts + observer.ts)
        ├──▶ HerdrCoreClient (server/herdr-core/client.ts, JSON-RPC 2.0 NDJSON, prefix "hc:")      ──▶ herdr-core PTYs
        ├──▶ RexClient (server/rex/client.ts + observer.ts, --autostart=false CLI/NDJSON, "rex:")  ──▶ Rex terminal blocks
        └──▶ TmuxClient (server/tmux/client.ts + observer.ts, IDs prefixed "tmux:")                ──▶ tmux panes
               │                 │  seam 3 (Pi only): <tmpdir>/pi-input-<pid>/sock  (JSON line per request)
               │                 └─ input companion (harness-extension/pi.ts)
               └─ session files (JSONL) ◀── tailed by the server (FileTail / openJsonlTranscript)
```

## The three seams

| Seam | Direction | What crosses it | Code |
|---|---|---|---|
| 1. Paseo plugin API (`@getpaseo/plugin`) | Paseo ⇄ plugin | Provider protocol events (`prompt.steer`, `session.usage`, `session.commands`, `permission.requested`, `session.can_stop_runtime`), settings, RPCs, lifecycle hooks, client screens | `index.server.ts`, `index.client.tsx`, `server/provider.ts`, `server/rpc.ts`, `shared/rpc.ts` |
| 2. Pane backend (`herdr-core` + Rex + tmux composite) | server → `herdr-core` / Rex / tmux | `ping`, `agent.list`, `agent.start`, `agent.prompt` (with `allowWorking` for steer), `pane.list`, `pane.process_info`, `pane.send_text`, `pane.send_keys`, `workspace.list` / `workspace.create`, `tab.list` / `tab.create`, `integration.list`, `events.subscribe` | `server/backend/composite.ts`, `server/backend/observer.ts`, `server/herdr-core/*`, `server/rex/*`, `server/tmux/*` |
| 3. Pi input companion | server → Pi process | `inspect`, `submit`, `steer`, `configure`, `abort` | `server/harness/pi/input.ts`, `harness-extension/pi.ts` |

Every backend implements the typed `PaneBackend` interface (`server/backend/pane-backend.ts`); `request(method, params)` is checked against `BackendParams` at compile time and routed by one shared dispatcher. herdr-core speaks JSON-RPC 2.0 over its Unix socket, Rex is driven through its CLI and NDJSON event stream, and tmux through `tmux` commands plus a shared `/proc` scan per poll for foreground processes. Each backend's event stream reconnects or re-polls and reports gaps. Pi requests use a fresh connection. The protocol checks a nonce, process identity, session reference and companion generation. A write whose outcome is unclear is reported as `uncertain` and is never retried.

## Module map

### `plugin/server/`

| Module | Role |
|---|---|
| `provider.ts` | `createMuxProvider(adapter, getSocketPath, hooks)`: one Paseo provider per harness (`herdr-<id>`). Handles `catalog`, `sessions` (import list), `session.open` (create, bind, reopen), `session.prompt`, `session.interrupt`, `session.permission`, `session.configure`, `session.close`, and provider `status()`. |
| `session.ts` | `MuxHarnessSession`: one open chat. Owns `SessionState`, `create` / `bind` / `open`, `validateAgent`, `freeze`. |
| `live-session.ts` | `LiveSession`: the reconcile loop (2 s poll, Herdr event notifications, transcript tail), early-abort detection, deadline timers. |
| `turns.ts` | `TurnTracker`: pure turn lifecycle state machine. No I/O. |
| `prompt.ts` | `PromptController`: prompt admission and delivery, Stop. |
| `approvals.ts` | `ApprovalController`: Neutral permission and decision plumbing for adapters that expose those capabilities. The registered Pi and Generic adapters leave dialogs in the terminal. |
| `config.ts` | `ConfigController`, `ModelCache`: model and thinking level selection. |
| `forks.ts` | `ForkWatcher`: scans for sibling session files forked from the bound one. |
| `binding.ts` | `Binding` (what a chat is attached to), persistence encode and parse, `sameRef`. |
| `discovery.ts` | Builds the Import session list from `agent.list`. |
| `launch.ts` | `launchAgent`: workspace or tab creation, `agent.start`, readiness polling, cleanup on failure. |
| `restart.ts` | `restartAgent`: in-place SIGTERM and resume for "Restart to enable input". |
| `rpc.ts` | `registerManagementRpcs`: `herdr.target`, `herdr.overview`, `herdr.diagnostics`, `herdr.agent.restart`, `herdr.chat.ready`, `herdr.duplicates.archive` (compare-and-archive: re-reads the owner chat, never starts Herdr), `herdr.workspace.create`, `herdr.folders.suggest`; chat reconciliation per terminal. |
| `folders.ts` | Folder suggestion and `~` expansion. |
| `timeline.ts` | Stable-id diffing of transcript snapshots into `timeline.item` rows. |
| `file-tail.ts` | `FileTail`: incremental, torn-line-tolerant reads of a growing file. |
| `bound-sessions.ts`, `pane-claims.ts` | Registry of bound chats awaiting `herdr.chat.ready`; one active chat per terminal. |
| `host.ts` | `PaseoHost`: keeps the Paseo API handle captured from a lifecycle hook, for answering permissions. |
| `herdr-commands.ts` | Builds `herdr agent attach` and `pane read` commands. |
| `backend/` | Multi-backend composite seam: `composite.ts` (`PaneBackendClient`, `createCompositeBackend`, `isHerdrCoreBackendId`, `isRexBackendId`, `isTmuxBackendId`, simultaneous `herdr-core` + Rex + tmux list merging, live PID / `(pid, tty)` deduplication preferring `herdr-core` > `rex` > `tmux`, `hc:`/`rex:`/`tmux:` prefix routing, creation fallback `herdr-core` → `rex` → `tmux`, `checkHealth()`), `observer.ts` (`mergeSubscriptions` multiplexing multiple `BackendSubscription` streams), `pane-backend.ts` (`BackendParams` request vocabulary, type-checked `BackendRequestFn`, the `PaneBackend` operation interface each backend implements, and the shared `dispatchBackendRequest`), `protocol.ts` (zod wire schemas), `types.ts` (`BackendError`, `RequestOptions`, subscription types), `status.ts` (`checkBackendStatus`), `targets.ts` (`listPaneTargets`). |
| `herdr/` | Legacy target scope only (`target.ts` `resolveTarget`, `socket-path.ts`), which still keys pane claims and the diagnostics target. The legacy Herdr socket client lives in `test/support/` and drives `test/fake-herdr.ts`; it is not shipped. |
| `herdr-core/` | The `herdr-core` (`hc`) backend seam implementing `PaneBackendClient`: `client.ts` (`createHerdrCoreClient`, native JSON-RPC 2.0 NDJSON over Unix socket, `hello { generation: 1 }`, `terminal.*`, `doc.get`, human workspace/tab label parsing, `allowWorking` steer support, live `events.subscribe` translation), `ids.ts` (`hc:` namespace helpers & safe `hcAttachArgs`), `session-resolve.ts` (3-layer session ref resolution: hook file → foreground `argv` flags → `terminals.json` `resume.words`). |
| `rex/` | The Superlogical Rex backend seam implementing `PaneBackendClient`: `client.ts` (`createRexClient`, strict `--autostart=false` + `REX_AUTOSTART=0`, Perl `(R)?ex` rejection, exit-code-4 server-stopped handling, OSC 7501 `program_status`, 4-layer session ref resolution via `$REX_BLOCK` hook / argv / Claude PID / OSC 7577), `observer.ts` (`rex events --all --json` push NDJSON stream), `ids.ts` (`rex:` namespace helpers & safe `rexFocusArgs`), `hooks.ts` (`~/.local/state/paseo4herdr/rex-sessions/`). |
| `tmux/` | The tmux backend seam implementing `PaneBackendClient`: `client.ts` (`createTmuxClient`, `TmuxClient`, pre-validated `agent.prompt` with `allowWorking` steer support), `observer.ts` (`createTmuxObserver` polling stream), `ids.ts` (`tmux:` namespace helpers and injection-safe `tmuxAttachArgs`/`tmuxAttachCommand`), `process.ts` (`/proc` + `ps` foreground inspection), `detect.ts` (agent occupant & screen status detection + `TmuxStateTracker`), `hooks.ts` (optional lightweight session-ID hook state store). |
| `harness/` | The adapter contract and routing. `types.ts` (`HarnessAdapter`, `PromptDeliveryContext`, `SessionRefTiming`, `TranscriptLineFolder`), `registry.ts` (Pi, Claude Code, Codex, Antigravity, Generic), `resolve.ts` (kind to adapter), `jsonl-tail.ts` (`openJsonlTranscript`, `parseJsonlRecords`), `process-identity.ts` (`processInstanceId`: pid plus start time), `tui-approvals.ts` (native Paseo remote `[Allow]`/`[Deny]` approval cards for `blocked` Tier-2 TUI panes). |
| `harness/pi/` | Tier-1 Pi adapter (`herdr-pi`, `nativeKinds: ["pi"]`, `herdrIntegration: "pi"`): `adapter.ts`, `input.ts` (companion client), `transcript.ts`, `to-provider-items.ts`, `session-path.ts`, `forks.ts`, `companion-install.ts`, `companion-hash.ts` (generated). |
| `harness/claude/` | Tier-2 Claude Code adapter (`herdr-claude`, `nativeKinds: ["claude"]`, `herdrIntegration: "claude"`, `sessionRefTiming: "lazy"`): `adapter.ts`, `paths.ts` (`kind: "id"` resolution under `$CLAUDE_CONFIG_DIR/projects/`), `transcript.ts`, `to-provider-items.ts`, `activity.ts`. |
| `harness/codex/` | Tier-2 Codex adapter (`herdr-codex`, `nativeKinds: ["codex"]`, `herdrIntegration: "codex"`, `sessionRefTiming: "lazy"`): `adapter.ts`, `paths.ts` (bounded newest-first rollout scan under `$CODEX_HOME/sessions/` + `archived_sessions/`), `transcript.ts`, `to-provider-items.ts`, `activity.ts`. |
| `harness/agy/` | Tier-2 Antigravity adapter (`herdr-agy`, `nativeKinds: ["agy"]`, `herdrIntegration: "antigravity-cli"`, `sessionRefTiming: "lazy"`): `adapter.ts`, `paths.ts` (`$AGY_DATA_DIR/brain/<id>/.system_generated/logs/transcript_full.jsonl` with `transcript.jsonl` fallback), `transcript.ts`, `to-provider-items.ts` (FIFO `PLANNER_RESPONSE`/`GENERIC` pairing), `activity.ts`. |
| `harness/generic/` | Tier-3 generic adapter (`herdr-generic`, `nativeKinds: "any"`) for any Herdr-detected kind without a dedicated adapter: `adapter.ts` (`agent.prompt` submit, shell refusal, identity), `screen.ts` (completed-turn screen samples and an in-memory prompt ledger). |
| `paseo-usage-guard.ts` | Read-only check of `$PASEO_HOME/config.json` verifying `daemon.usage.enabled === false`, surfaced in `herdr.diagnostics` and `herdr.overview` (`paseoUsageGuard`). |

### `plugin/client/` and `plugin/index.client.tsx`

| Module | Role |
|---|---|
| `overview.tsx` | The Herdr screen: workspace cards, agent rows, restart and more sheets, new chat and new workspace forms, connection card. Polls `herdr.overview` every 4 s. |
| `folder-field.tsx` | Folder input with `herdr.folders.suggest` suggestions. |
| `settings.tsx` | Settings screen and the effective-target readout. |
| `actions.ts` | `createHerdrChat` (create a pane through `herdr.workspace.create` or `herdr.pane.create`, then bind; it never launches a process), `bindNewPane`, and `bindHerdrChat` (attach to a running agent or, with `allowShell`, a plain pane, then `herdr.chat.ready`). |
| `home.ts` | The composer pill that leads back to the Herdr screen in every `herdr-*` chat. |
| `catalog.ts` | Refreshes a provider's model list when a chat reports a model the list lacks. |
| `decision-row.tsx` | Renders the timeline row for a decided approval or question. |
| `sidebar.tsx`, `helpers.ts` | Sidebar entry; pure helpers (labels, target description, folder rules). |

### `plugin/shared/`

Code imported by both server and client: `rpc.ts` (RPC contracts and wire types for the overview), `settings.ts` (`herdrSettings`, setting id `herdr-connection`), `decision.ts` (decision row schema), `labels.ts`, `model.ts` (`NATIVE_DEFAULT_MODEL`, the `herdrBind` option key).

### `plugin/harness-extension/` and `plugin/scripts/`

`harness-extension/pi.ts` is a single self-contained extension copied into Pi's extensions directory. It runs in the Pi TUI. The plugin server uses the socket protocol and does not load Pi at runtime.

`scripts/install-pi-companion.mjs` installs, updates and removes the Pi input companion; `scripts/install-tmux-hooks.mjs` installs, inspects, or removes optional lightweight session-ID hooks for Claude, Codex, Antigravity, and Pi when running in `herdr-core` (`HC_TERMINAL_ID`) or `tmux` (`TMUX_PANE`) (no-ops when `HERDR_ENV=1`); `scripts/sync-companion-hash.mjs` regenerates `server/harness/pi/companion-hash.ts`. `paseo-plugin.json` runs the Pi installer as the plugin's build step.

### Tests: `plugin/test/`

Vitest. `fake-herdr.ts` is an in-process fake of Herdr's JSON API over a real Unix socket (seam 2), `fake-harness.ts` is a fake adapter, and `fixtures/pi/` holds Pi session files. `core-is-neutral.test.ts` drives the neutral session, binding, timeline and discovery code with the fake adapter, independently of Pi. `provider-permission.test.ts` exercises the neutral permission seam with the fake harness.

## The adapter contract

Everything harness-specific sits behind `HarnessAdapter` (`server/harness/types.ts`): which Herdr agent kinds it claims, how to launch and resume it, how to find and read its transcript, how to submit a prompt, interrupt, read configuration, and read and resolve approvals. Optional members (`launch`, `readConfig`, `snapshotApprovals`, `findForks`, and so on) switch features on and off per adapter. The neutral modules (`session`, `live-session`, `turns`, `prompt`, `approvals`, `config`, `launch`, `restart`) call only this interface.

`resolve.ts` maps a Herdr agent kind to an adapter for new work (`select`) and validates an existing binding (`adapterAcceptsKind`). Dedicated adapters claim their Herdr kinds (`pi`, `claude`, `codex`, `agy`); Generic is the `"any"` fallback for other detected agents. A disabled dedicated adapter still reserves its kind in the live runtime (`enablePi`, `enableClaude`, `enableCodex`, `enableAgy` in `shared/settings.ts`). Native-ref adapters whose Herdr hook populates `agent_session` lazily on turn 1 (`sessionRefTiming: "lazy"`, used by `agy`, `codex`, and `claude`) open active in status-evidence mode, allow turn-1 prompts, adopt and persist the first non-null `agent_session` without freezing, attach their transcript reader lazily, and graduate to `"transcript"` mode once idle. Core neutrality (zero imports or hardcoded IDs for specific agents in `index.server.ts`, `server/*.ts`, and `server/harness/{types,resolve,jsonl-tail,process-identity}.ts`) is enforced by `test/core-is-neutral.test.ts`. The contract also has a pane-bound binding mode (`binding: "pane"`), a status-based turn-evidence mode (`turnEvidence: "status"`) and a fallback adapter kind (`nativeKinds: "any"`); `listPaneTargets` is the single place that decides which panes can be bound. An adapter that serves several kinds can give per-kind Stop keys with the optional `interruptKeysFor(kind)`; an empty list refuses Stop. `listPaneTargets` adds `pane.list` plain-shell panes (synthetic entries with `agent: null`, status `unknown`, label "shell (runs as commands)") only when called with `includeShells`, which only a binding with `allowShell` does; the default listing is `agent.list` alone.

### The generic adapter

Generic binds panes with a Herdr-detected agent outside Pi's dedicated route. It uses Herdr for prompts, status and screen reads.

- **Timeline.** An initial read can show the visible pane in a fenced block. Observed turn ends publish at most one new sample under a distinct row ID. The in-memory prompt ledger records delivered Paseo prompts. A failed read can be retried while idle before another turn begins.
- **Prompts.** `agent.prompt` through `classifyPromptDelivery`. A timeout or any error not proven to precede the write is uncertain and is never resent. Admission is the core's: Herdr `idle` or `done` only.
- **Turns.** Herdr status counters plus idle-settle (`turnEvidence: "status"`).
- **Identity.** pid plus process start time (`processInstanceId`). A `ps` failure means "cannot validate": the prompt is rejected, the chat is not frozen as replaced.
- **Refusals.** A shell or multiplexer as the foreground leader (`isOccupant` false), and, on first bind, a kind another adapter owns. A binding with `allowShell` is the one exception (next section).
- **Stop.** `esc` for a detected kind. Approvals stay in the terminal (Herdr `blocked` raises the "needs approval" notice).

### Shell opt-in (`allowShell`)

A third piece of the adapter contract, `HarnessAdapter.shell` (`ShellSupport`: `isShell`, `submit`, `interruptKeys`, `notice`), is implemented by the generic adapter. It is used only by a binding whose persisted `allowShell` is true; everything else is the paragraph above, unchanged.

- **Flag and gate.** `Binding.allowShell` and `Binding.allowShellEpoch`, default absent, persisted (`persistenceOf` omits them when the flag is off). Set at bind time by `allowShell` in the `herdrBind` option (refused when Herdr detects an agent in the pane) and toggled by `herdr.chat.allow-shell {agentId, enabled}` through `OpenSessions` (keyed by the `PASEO_AGENT_ID` of the session's env). The flag acts only while the host-scoped plugin setting `allowShell` (`shared/settings.ts`, default off) is on. The settings UI stores a new `allowShellEpoch` (a ms timestamp) in the same save as every move of the switch, on and off (`withShellSwitch`), so a later write that only flips the boolean to true holds an epoch no binding has; the plugin's RPCs and bind option never write the setting, but Paseo's generic settings API can, so it guards against accidental opt-in, not a hostile Paseo client. `SessionDeps.shellEpoch` returns the epoch while the setting is on with a nonzero epoch, else null (read, closed), and rejects when the setting cannot be read; it is read on every validation and before the first write of each prompt. `createShellEpochCache` (`server/shell-epoch-cache.ts`) backs it and `SessionDeps.shellEpochNow`, the synchronous view used between the last foreground look and each write: it holds an epoch, `null` (read, closed) or `"unknown"` (before the first read or notification, after a failed read, after an `invalid` notification), fed by the settings subscription and by every read. The session reads three states (`gateVerdict`): armed (the binding's epoch), revoke (read, closed or another epoch) and unknown. Unknown refuses without revoking: `validateAgent` returns the `unknown` status and sets `shellSettingUnreadable` (the prompt fails with a message that the settings could not be read, not that shell input is off), `shellAllowedNow` and `shellStillAllowed` return false, and the flag, epoch and persisted copy stay, so a transient read failure never forgets an opt-in. The RPC and bind option refuse with the same distinction. A binding records the epoch it opted in under (bind option, `allow-shell {enabled:true}`) and `validateAgent` treats a missing or different epoch (read successfully) as flag-off: flag and epoch deleted and persisted, shell occupant frozen. Turning the setting off and on again therefore re-arms nothing, closed chats included. Migration: a persisted `allowShell` with no epoch counts as off, and a setting that is on with epoch 0 keeps the gate closed. Off by RPC freezes synchronously (`setAllowShell`), which bumps the generation so an in-flight prompt stops before its next write (a synchronous `allowedNow` check, no I/O, sits before each write and before Enter; if it fails after the text was typed the delivery is `uncertain` and Enter is not pressed). An RPC off that matches no open session records the revocation and throws "nothing was stopped now" (never `applied: false`); a revocation for a closed chat is remembered in `OpenSessions.revoked` (in memory) and clears the flag at the next open, because the plugin cannot rewrite Paseo's stored persistence.
- **Identity.** The occupant is the shell itself: pid = Herdr's `shell_pid`, start time from `ps` (Linux: `/proc/<pid>/stat`), `occupant.shell = true`. `shellForeground` (`shell.ts`) reads `pane.process_info`: `idle` = the foreground group is the shell's own pid, every listed foreground process is that pid, the leader is a command shell by kernel name (`COMMAND_SHELLS`; multiplexers and `login` are only in the not-an-agent list), its argv is present and has no operand (a value-taking option such as `zsh -o vi` or `bash --rcfile F` reads as an operand: `exec`, fail closed), and the process listing (`processGroupMembers`, via `ShellSupport.groupMembers`; `checkedShellForeground`) shows the shell as the only pid with that pgid. The listing is `/bin/ps -A -o pid=,pgid=` on macOS and a scan of `/proc/[0-9]*/stat` field 5 on Linux (parsed after the last `)` like `linuxStartTime`; world-readable unless `/proc` is mounted with `hidepid` or `subset=pid`, so no `ps` binary is required; `/proc/self/mountinfo` is read first and such a mount throws, as does a scan over 2 s, so the shell counts as unknown; a pid that vanishes mid-scan is skipped, any other read error, an unparseable stat or an empty `/proc` throws). The cost is one listing per idle shell chat per 2 s poll and two per prompt (about 0.2 s of `ps` each on a loaded Mac); nothing shares a listing between sessions. Herdr on macOS drops root and setuid processes from `foreground_processes`, so `sudo vim` in the shell's group would otherwise read as the shell alone; `busy` = another group, or another process in the shell's group, holds the foreground; `exec` = the shell's pid now runs a non-shell or a script, `unknown` = not enough data: no shell pid or group, a leader with no argv, or a listing failure or unparseable listing. A changed shell pid or tty, a changed start time, `exec`, an exited shell or a detected agent freeze the binding (`exec zsh` or `exec bash` keeps the pid and start time and so keeps the binding); a `ps` or `pane.process_info` failure is `unknown` (prompts refused, nothing ends early; the reported counters are the tracker's own). On the first validation with no occupant, a pane with no detected agent that is not at an idle prompt freezes instead of binding the foreground program. The shell track and the `unknown` status write both apply only for a validation that is not older than the last commit (`seq >= committedSeq`).
- **Turns (`turnEvidence` "process").** The session derives a status for the tracker: `idle` while the shell holds the foreground, `working` while a child does, with counters that move on each change and on each return. The tracker's process mode ends a turn the moment the foreground returns after a child was seen; a shell that stayed idle ends it after `processNoActivitySettleMs` (1.5 s) without the agent-style "no activity" notice. Polling is the existing 2 s reconcile: a `pane.process_info` plus, for a flagged binding, a `pane.list` (`includeShells`) and a plugin-setting read per validation. A prompt that starts an interactive child keeps the turn working until the child exits (fails closed).
- **Submit.** One line only, at most 1000 UTF-8 bytes (no newline or control character: rejected, nothing written). Order: `ctx.stillAllowed()` first (the one async read of the plugin setting and its epoch, plus generation and flag); then the foreground is re-read (`pane.process_info` + `ps` group check) and `ctx.allowedNow()` (synchronous: generation, flag, the cached setting; a read-and-closed cache revokes, an unknown one only refuses) is checked; then `pane.send_keys ["ctrl+e","ctrl+u"]` (clear the line editor; a vi keymap is unsupported), the foreground is re-read again and `allowedNow()` re-checked, then `pane.send_text`, `allowedNow()` once more (a failure returns `uncertain` without Enter), and `pane.send_keys ["enter"]`. A failed clear is a rejection (nothing typed). An error or timeout after the text or Enter writes is uncertain, never resent, and sets the session's `shellUncertain`: shell prompts are then refused, whatever Stop or the settle window does to the turn, until the conversation is reopened (the user-facing message says so) or `herdr.chat.shell-acknowledge` is called (RPC only). A delivered prompt is recorded in the generic prompt ledger. The notice "Prompt text runs as shell commands." shows when the conversation opens with the flag on and with every delivered prompt.
- **Stop.** `ctrl+c` only while a child holds the foreground; nothing when the shell is idle or unknown.

## Session binding

A chat is bound to a Herdr terminal, not to a pane id, and the binding is persisted with the Paseo chat (`persistenceOf` in `binding.ts`, version 1):

| Field | Meaning |
|---|---|
| `harness`, `herdrSession` | Adapter id; the named Herdr session (null = default). |
| `terminalId`, `agentName` | The Herdr terminal and agent name. |
| `sessionRef` | The native session (`path` or `id`), as Herdr reports it. |
| `cwd` | Working directory. |
| `submittedMessages` | Maps transcript user entries to Paseo message ids (capped at 256). |
| `occupant` | `{ pid, tty, instanceId }` of the validated Pi process, set on first successful validation. |
| `decisions` | Decided approval rows, capped at 64. |

Three ways to get a bound session: **create** (`session.create`: `launchAgent`, then open), **bind** (`session.open` with the `herdrBind` option from `bindHerdrChat`: attach to a running agent, then re-send its history as live rows once the client calls `herdr.chat.ready`, because Paseo drops rows sent before it subscribes), and **reopen** from persistence after a reload.

`validateAgent` runs before every prompt and on every reconcile. It re-lists agents, checks the terminal, its kind, the native session, and the foreground process via `pane.process_info`, then asks the companion to `inspect`. Any mismatch calls `freeze`, which makes the session read-only, withdraws open approval cards and emits one warning notice. Input is never sent after a freeze. If the terminal id has vanished, the session recovers only when exactly one agent has the same native session ref and the chat already holds retained process evidence (`occupant`); otherwise it freezes. `paneClaims` ensures only one active chat controls a terminal; a read-only chat doesn't block a fresh one.

A persisted chat reopens against its original provider and Herdr session (`provider.ts`, `session.open` with persistence). The upgrade from `v0.1.x` preserves the old `herdr-omp` ID in saved bindings, with no registered provider to reconnect them. The unchanged settings ID accepts stored `enableOmp: false` when there is no explicit `enablePi` value.

## Turn lifecycle

1. **Admission** (`prompt.ts`): reject unless the session is active and connected, no turn is running, the agent is idle or done, the transcript shows no unfinished turn, and the message is plain text. Revalidate the agent, reserve a turn in the tracker, then submit through the companion. The companion refuses when Pi is working, has queued messages or a terminal draft, or is showing a dialog.
2. **Delivery result.** Pi acknowledges `accepted` after it records the matching user message. A definite refusal is `rejected`. When delivery cannot be confirmed, the outcome is `uncertain` and the prompt is never resent.
3. **Observation** (`live-session.ts`): Herdr `events.subscribe` notifications for the pane, plus a 2 s poll and transcript file changes, trigger `reconcile`. Each reconcile validates the agent, feeds the tracker Herdr's `agent_status`, reads the transcript, and emits only the timeline rows whose content hash changed (`timeline.ts`).
4. **End of turn**: for Pi (`turnEvidence: "transcript"`) a turn ends when Herdr shows idle or done and the transcript's last turn entry is new and known (completed, aborted, error). A turn started in the terminal has no Paseo prompt and is synthesised from Herdr `working` or a new user entry.
5. **Stop.** Pi sends `abort` over the companion socket, bound to the verified instance and native session. The companion calls Pi's `ctx.abort()`. Generic sends its configured key through Herdr, and opted-in plain shells send Ctrl+C while a foreground child is running.
6. **Connectivity**: a lost Herdr connection suspends input and emits a notice; after 60 s of outage an in-flight turn is failed instead of left open.

## Companion install, hash and migration

The companion file, `harness-extension/pi.ts`, exists in three forms that must agree:

| Form | Where | Used for |
|---|---|---|
| Source | `plugin/harness-extension/pi.ts` | What the installer copies. |
| Installed | `<Pi agent dir>/extensions/paseo4herdr-pi-input.ts` | What Pi loads. First line is the marker `// paseo4herdr Pi input companion.` |
| Hash | `server/harness/pi/companion-hash.ts` (`COMPANION_SHA256`) | What the server compares the installed file against. |

The server can't read the source at runtime because Paseo bundles plugin server code as CommonJS, where `import.meta.url` is empty; so the hash is generated at development time. After any change to `harness-extension/pi.ts`, run `cd plugin && npm run sync:companion-hash` and commit the regenerated file.

The installer and `piCompanionInstallStatus()` resolve the same profile directory, `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. The status check classifies the target as current when the hash matches, outdated when its marker matches but its hash differs, foreign when it contains unrelated content or is a non-regular file, and missing when the target is absent. The running companion reports its own hash during the handshake.

The installer skips a missing Pi profile with exit status zero. It writes the bundled extension atomically and preserves a foreign target unless explicitly forced. It leaves the previous provider's files alone. Use `/reload` or restart Pi after installation.

## Running the checks

```bash
cd plugin
npm install --legacy-peer-deps
npm run typecheck          # tsc for server/shared/tests, then the client config
npm test                   # vitest run
npx vitest run test/<file>.test.ts
```

`npm run typecheck` runs `tsc --noEmit` and `tsc --noEmit -p tsconfig.client.json`. CI (`.github/workflows/ci.yml`) runs both and the full suite on Node 22 and 24 for every push and pull request to `main`.

To try a working copy in Paseo, run `paseo plugin install /absolute/path/to/plugin`, then `npm run install:pi-companion` (directory installs don't run the build step), then `paseo plugin logs paseo-mux` while you exercise it.

## Conventions

- Server code never imports from `@getpaseo/client` or `@getpaseo/server`; types come from `@getpaseo/plugin`, because the plugin compiler can't resolve other packages in an install without `node_modules`.
- Anything a user can read is written for them: error and notice strings name what happened and what to do. The docs ([TROUBLESHOOTING.md](TROUBLESHOOTING.md)) quote those strings; change both together.
- Uncertain outcomes are reported as uncertain, and never retried.
- Names already written to users' machines (state dir, hook script names, hook JSON keys, the Pi companion and its markers) live in `shared/persisted-names.ts` and keep their inherited `paseo4herdr` spelling on purpose; renaming one strands installed hooks. Provider ids (`herdr-*`), `herdr.*` RPC names, settings ids and the `herdrSession` / `herdrBind` fields are kept for the same reason: they key persisted chats and settings.
- Terminal approvals never press Enter blindly: before writing, `harness/tui-approvals.ts` re-reads the screen, refuses when the dialog differs from the card (`dialog_changed`) and refuses Allow unless the cursor is on a one-time yes (`unsafe_selection`).
