# Structured Channels Research & Integration Design (Codex, Antigravity, Claude, Pi)

> **Status**: Research & architecture design (Stage 2 Prep — 2c). No runtime implementation is included with this document.
>
> **Scope**: Evaluates structured non-TUI channels (lifecycle hooks, notification callbacks, passive status hooks, local IPC/daemon protocols, and companion extensions) for **Codex CLI** and **Antigravity CLI (`agy`)**, placed in a unified comparison matrix alongside **Claude Code** and **Pi**, and defines how supported capabilities fit into `paseo-mux` without relaxing core neutrality, backend separation, local-only/no-network guarantees, or fail-closed safety invariants.

---

## 1. Executive Summary

| Finding | Impact on `paseo-mux` |
|---|---|
| **Existing `agy-hooks` config is silently ignored by `agy 1.5.30`** | `plugin/scripts/install-tmux-hooks.mjs` currently writes `{ "paseo-mux-tmux": { "event": "PreInvocation", "command": "..." } }` to `~/.gemini/config/hooks.json`. Verified locally with `agy plugin validate --strict --json`: `agy` treats `"event"` and `"command"` as unknown event names and ignores them. Antigravity binding still works today only because Layer-3 PID presence-lock probing (`readAgyPidSessionId`) and OSC 7577 resume records resolve the session ID. Fixing the schema is a low-risk Phase 0 bugfix. |
| **Codex `0.177.3` has a rich Claude-like hooks engine (14 events, including `PermissionRequest`) — with two major structural blockers** | (1) **Shared managed daemon (`features.daemon_auto_start = true`, default in `0.177.3`)**: hooks run under `codex app-server --managed-daemon`, not under the foreground TUI pane PID, so `ancestors` cannot match the pane and inherited `TMUX_PANE` / `HC_TERMINAL_ID` / `REX_BLOCK` belong to whichever pane started the daemon. (2) **Hook trust (`[hooks.state].trusted_hash`)**: Codex blocks newly installed or modified hooks until the user explicitly reviews and trusts them in TUI (`/hooks`). Hook-based telemetry/enrichment therefore applies **only to embedded non-daemon Codex panes** after explicit user trust. |
| **Antigravity `1.5.30` has 6 synchronous-only hooks and NO `PermissionRequest` event** | `agy` supports `SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse`, and `Stop`, all **synchronous** (blocking the agent loop). Because `agy` has no `PermissionRequest` event and `PreToolUse` fires before `agy` evaluates its own permission/auto-mode rules, hooks **cannot** reliably detect blocked approvals or enrich approval cards. Only lightweight turn-boundary hooks (`SessionStart`, `PreInvocation` gated on `invocationNum === 0`, and `Stop`) are viable; TUI screen reading remains primary for approvals. |
| **Programmatic approval resolution via hooks: feasible only where a dedicated `PermissionRequest` hook exists and process ancestry holds** | **Claude Code** is evaluated separately in `docs/design/approval-hook-decision.md` (synchronous `PermissionRequest` hook over a local Unix socket with fast-return fallback to terminal). **Codex `0.177.3`** has a matching `PermissionRequest` decision schema (`behavior: "allow" \| "deny"`), so the same pattern is *theoretically* portable to **embedded non-daemon** Codex panes after user hook-trust review and live payload verification — but NOT to default daemon-backed Codex panes. **Antigravity `1.5.30`** has **no `PermissionRequest` event** (`PreToolUse` runs before permission evaluation), so hook-based approval resolution is not viable for `agy`. |
| **Alternative structured channels have clear boundaries** | Codex `notify` conflicts with user config and exposes prompt text on `argv`; `agy acp` cannot attach to existing interactive TUIs; `agy` `statusLine` and `OSC 7501` are read-only telemetry; `codex app-server` Unix-socket JSON-RPC is the only structured channel that works across daemon-backed Codex panes, but remains `[experimental]` and unverified for multi-client TUI observation. |

---

## 2. Current State in `paseo-mux`

### 2.1 Existing Hook & Channel Infrastructure

`paseo-mux` currently uses three layers of structured/auxiliary channels alongside terminal screen reading:

1. **Session-ref discovery (`plugin/server/backend/session-ref.ts`)** resolves `AgentSessionInfo` in strict priority order:
   1. Local session hook file (`${XDG_STATE_HOME:-~/.local/state}/paseo-mux/{tmux,hc,rex}-sessions/`) validated via `ancestors` against live foreground PIDs.
   2. Live typed PID session-ref reader (`readPidSessionRef`, e.g. Pi companion socket).
   3. Live process-bound OSC 7577 resume state (`herdr-core` / `Rex`).
   4. Launch-time foreground `argv` resume flags.
   5. Local Layer-3 PID session-ID reader (`readPidSessionId`: open file descriptor / lock-file inspection for Claude, Codex, `agy`).
2. **Claude optional lifecycle hooks (`plugin/scripts/install-tmux-hooks.mjs`, `plugin/server/backend/hook-events.ts`, `plugin/server/tmux/hook-shadow.ts`, `plugin/server/harness/claude/hook-approval-detail.ts`)**:
   - Explicitly installed via `node plugin/scripts/install-tmux-hooks.mjs --optional` (the plugin runtime never edits `~/.claude/settings.json`).
   - Registers synchronous `SessionStart` plus version-gated `async: true` hooks (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop` on Claude `>= 2.1.75`; `StopFailure` on `>= 2.1.78`; `Interrupt` on `>= 2.1.335`; fails closed to `SessionStart` only if `claude --version` is unavailable or unparsable).
   - Writes one immutable `0600` JSON file atomically per event into `0700` `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/{tmux,hc,rex}-events/`. Only `PermissionRequest` may store `toolInput` (8 KiB cap; `toolInputTruncated: true` on overflow; pruned on resolution).
   - Validated via 4 strict rules (`readValidatedHookEvents`): local pane ID match, bound `sessionId` match, non-empty `ancestors` containing a live foreground PID, and `ts > processStartMs` within 30 min TTL (+60 s clock-skew cap).
   - Consumed in two places:
     - **Tmux shadow comparison** (`server/tmux/snapshot.ts` → `server/tmux/hook-shadow.ts`): pure observation-only comparison against screen status, reporting integer-only counters in `mux.diagnostics` (`hookStatusComparison`). Currently hardcodes `entry.detectedKind === "claude"` in `TmuxSnapshotStore.captureSnapshot` and `expectedAgent: "claude"` in `observeHookShadow`.
     - **Approval card enrichment** (`server/harness/claude/hook-approval-detail.ts` → `server/harness/tui-approvals.ts`): injected into `createTuiApprovalSupport` via the already agent-neutral `TuiApprovalHookDetailSource` interface. Display-only enrichment for `Bash` when exactly 1 unhandled `PermissionRequest` matches the live screen command; never relaxes cut-off/truncation Allow refusal.
3. **Pi in-process companion (`plugin/harness-extension/pi.ts`, `plugin/server/harness/pi/input.ts`)**:
   - Full local Unix-socket IPC (`<tmpdir>/pi-input-<pid>/sock`) running inside the Pi TUI process for `inspect`, `submit`, `steer`, `configure`, and `abort`.

### 2.2 Audit of Current `codex-hooks` and `agy-hooks` Install/Uninstall Scripts

Inspected files: `plugin/scripts/install-tmux-hooks.mjs`, `plugin/scripts/uninstall-hooks.mjs`, `plugin/server/uninstall-cleanup-core.mjs`, `plugin/server/uninstall-cleanup.ts`, `plugin/shared/persisted-names.ts`.

| Target | Config File | Current Install Behavior | Current Uninstall Behavior | Gaps / Bugs Identified |
|---|---|---|---|---|
| `codex-hooks` | `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) | Installs `paseo-mux-tmux-session.sh` (extracts `session_id` / `transcript_path`) and registers a single synchronous `SessionStart` entry under `hooks.SessionStart` via `upsertClaudeLikeHookConfig`. Script explicitly aborts (`exit 0`) when any ancestor command contains `--managed-daemon` or `app-server` + `codex`. | `install-tmux-hooks.mjs` (`uninstallEventKeys: ["SessionStart"]`) and `uninstall-cleanup.ts` call `removeClaudeLikeHookConfig(cfg, codexHook, "SessionStart", { removeIfEmpty: true })`, delete script, clean state dirs. | (1) No Codex version detection/gating. (2) No lifecycle event recording (`HOOK_EVENTS_MARKER` is emitted only for `agent === "claude"`). (3) Uninstall hardcodes `"SessionStart"` instead of a shared `CODEX_HOOK_EVENT_KEYS` constant. (4) Does not warn users about Codex hook trust (`[hooks.state].trusted_hash`). |
| `agy-hooks` | `$ANTIGRAVITY_CLI_CONFIG_DIR/hooks.json` (default `~/.gemini/config/hooks.json`) | Installs `paseo-mux-tmux-session.sh` (extracts `conversationId`/`conversation_id`, `transcriptPath`/`transcript_path`, `emitEmptyJson: true`) and writes `cfg["paseo-mux-tmux"] = { event: "PreInvocation", command: hookFile }` via `upsertAgyHookConfig`. | `removeAgyHookConfig` deletes top-level `cfg["paseo-mux-tmux"]` (`LEGACY_HOOKS_ENTRY`), removing the file if empty, then deletes script and cleans state dirs. | **Broken config schema**: `agy 1.5.30` expects event-keyed handler arrays inside the named hook object (`{ "paseo-mux-tmux": { "SessionStart": [{ "type": "command", "command": "..." }], "PreInvocation": [...] } }`), NOT `{ "event": "PreInvocation", "command": "..." }`. Confirmed via `agy plugin validate --strict --json` that `"event"` and `"command"` are logged as unknown events and ignored. |

---

## 3. Unified Four-Agent Structured Channels Matrix

Local CLI versions inspected on this machine (read-only, zero LLM tokens):
- **Codex CLI**: `codex-cli 0.177.3` (`/opt/homebrew/Caskroom/codex/0.177.3/bin/codex`)
- **Antigravity CLI**: `1.5.30` (`/opt/homebrew/bin/agy`)
- **Claude Code**: `2.1.332 (Claude Code)` (`/opt/homebrew/Caskroom/claude-code/2.1.332/claude`)
- **Pi**: `1.10.0` (`/opt/homebrew/Cellar/pi-coding-agent/1.10.0/bin/pi`, `@earendil-works/pi-coding-agent`)

| Capability | Claude Code (`2.1.332`) | Codex CLI (`0.177.3`) | Antigravity CLI (`1.5.30`) | Pi (`1.10.0`) |
|---|---|---|---|---|
| **Primary structured channel** | Lifecycle hooks (`~/.claude/settings.json`) + `statusLine` | Lifecycle hooks (`~/.codex/hooks.json`) + `app-server` JSON-RPC daemon | Lifecycle hooks (`~/.gemini/config/hooks.json`) + `statusLine` + `OSC 7501` | In-process TypeScript extension API (`pi.on(...)`) + companion Unix socket |
| **Session transcript JSONL** | Yes (`~/.claude/projects/.../<id>.jsonl`) | Yes (`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`) | Yes (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`) | Yes (`~/.pi/agent/sessions/.../*.jsonl`) |
| **Layer-3 PID session probe** | Yes (`readClaudePidSessionId`) | Yes, embedded only (`readCodexPidSessionId`; fails under shared daemon) | Yes (`readAgyPidSessionId` via presence lock FD) | Yes (`discoverPiSessionRef` via companion socket) |
| **Hook config location** | `~/.claude/settings.json` (`hooks.<Event>`) | `$CODEX_HOME/hooks.json` (`hooks.<Event>`) or `config.toml` `[hooks]` | `~/.gemini/config/hooks.json` (`<name>.<Event>`) | Auto-loaded TS modules in `~/.pi/agent/extensions/` |
| **Async hook execution** | Yes (`"async": true`, floor `>= 2.1.75`) | Schema supports `async: true` (`HookExecutionMode: "sync" \| "async"`), but blocking events may run synchronously — see §4.1.3 | **No** (explicitly documented: synchronous only, blocks agent loop) | N/A (in-process JS event loop; non-blocking handlers) |
| **User trust gate on installed hooks** | No (settings.json trusted directly) | **Yes** (`[hooks.state].trusted_hash` / TUI review required for new or modified hooks) | No for user `~/.gemini/config/hooks.json` (workspace `.agents/hooks.json` requires trusted folder) | No (user installs extension explicitly via `mux.companion` RPC) |
| **Hook process ancestry matches pane PID?** | Yes (spawned by TUI process) | **Embedded only** (`--no-daemon`); **NO under default shared daemon** (`daemon_auto_start = true`) | Yes (spawned by CLI process) | Yes (runs inside Pi process) |
| **`SessionStart` event** | Yes (`>= 1.0.62`) | Yes (embedded schema verified) | Yes (flat array; embedded doc verified) | Yes (`session_start`, `session_switch`) |
| **`UserPromptSubmit` / turn start** | Yes (`>= 1.0.54`, async `>= 2.1.75`) | Yes (`UserPromptSubmit`, includes `turn_id`) | Partial (`PreInvocation` fires before **every** LLM call; `invocationNum === 0` marks turn start) | Yes (`input`, `before_agent_start`, `agent_start`, `turn_start`) |
| **`PermissionRequest` event** | Yes (`>= 2.0.45`, async `>= 2.1.75`) | Yes (`PermissionRequest`, includes `tool_name`, `tool_input`, `turn_id`) | **No** (none exists; `PreToolUse` runs before permission evaluation) | No built-in approval dialog; extension UI observed via `ui_prompt_start` / `ui_prompt_end` |
| **`PreToolUse` / `PostToolUse`** | Yes (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`) | `PreToolUse`, `PostToolUse` (**no `PostToolUseFailure`**) | `PreToolUse`, `PostToolUse` (`error` field present on failure; **no `PostToolUseFailure`**) | Yes (`tool_call`, `tool_execution_start`, `tool_execution_end`, `tool_result`) |
| **`Stop` / error / interrupt** | `Stop`, `StopFailure` (`>= 2.1.78`), `Interrupt` (`>= 2.1.335`) | `Stop`, `Interrupt`, `SessionEnd` (**no `StopFailure`**) | `Stop` with `terminationReason` (`NO_TOOL_CALL`, `ERROR`, `USER_CANCELED`, etc.) | Yes (`turn_end`, `agent_end`, `agent_settled`, `session_shutdown`) |
| **Programmatic approval decision via hook** | Yes (`PermissionRequest` stdout JSON; not yet used by `paseo-mux` — designed in `docs/design/approval-hook-decision.md`) | Yes (`PermissionRequest` `decision.behavior: "allow" \| "deny"`; `PreToolUse` deny-only) | `PreToolUse` only (`allow`/`deny`/`ask`/`force_ask`; fires pre-prompt, not on dialog) | `tool_call` extension hook (in-process) |
| **Passive status / terminal protocol** | `statusLine` stdin JSON (quota + session) | `[tui] notifications` (OSC 9 / BEL); `notify` command (argv JSON, unsafe) | `statusLine` stdin JSON (`agent_state`, `tool_confirmation_pending`, quota, context) + `OSC 7501` (`>= 1.4.0`) | `OSC 7501` program status (including `blockedKind`) + companion `inspect` |
| **Local daemon / RPC protocol** | None for attaching to live TUI | `codex app-server` (Unix socket / stdio / WS JSON-RPC 2.0, `[experimental]`) | `agy acp` (stdio JSON-RPC only; spawns own worker, cannot attach to live TUI) | `pi --mode rpc` (stdio only; cannot attach to live TUI) |

---

## 4. Deep Dive: Codex CLI (`codex-cli 0.177.3`)

### 4.1 Lifecycle Hooks (`$CODEX_HOME/hooks.json`)

#### 4.1.1 Configuration Locations & Feature Flag
Verified against local binary `codex-cli 0.177.3` (`codex features list`) and official Codex docs (`https://developers.openai.com/codex/hooks`):
- Feature flag: `hooks` is **`stable` and `true` by default** in `codex-cli 0.177.3` (`codex features list` output: `hooks   stable   true`). Earlier Codex versions required an experimental `codex_hooks = true` feature flag.
- File locations:
  - User-global: `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`), or inline `[hooks]` in `$CODEX_HOME/config.toml`.
  - Project-scoped: `<repo>/.codex/hooks.json` (loaded only for trusted folders).
  - System / MDM managed: `/etc/codex/hooks.json` (macOS/Linux) or `%ProgramData%\OpenAI\Codex\hooks.json` (Windows).
- Schema matches Claude Code's matcher-group shape:
  ```json
  {
    "hooks": {
      "SessionStart": [
        { "hooks": [{ "type": "command", "command": "/path/to/hook.sh" }] }
      ],
      "PermissionRequest": [
        { "matcher": "Bash", "hooks": [{ "type": "command", "command": "/path/to/hook.sh", "timeout": 10 }] }
      ]
    }
  }
  ```
- Handler config keys observed in `codex 0.177.3` binary (`codex_hooks` & `HooksListResponse.json`): `type` (`"command"`, `"mcpTool"`, `"prompt"`, `"agent"`), `command`, `commandWindows`/`command_windows`, `timeout` (`timeoutSec`), `async`, `statusMessage`, `onFailure` (`"block"` requires a synchronous hook that supports blocking; `"continue"`), `additionalContextLimit`.

#### 4.1.2 Exact Supported Lifecycle Events (14 Events)
Extracted directly from `codex 0.177.3` (`codex app-server generate-json-schema` → `v2/HooksListResponse.json` `HookEventName` enum, plus 23 embedded draft-07 JSON schemas in the binary):

| Event | Embedded Input Schema (`required` + key optional fields) | Embedded Output Schema & Blocking / Decision Semantics |
|---|---|---|
| `SessionStart` | `session_id`, `transcript_path` (`string \| null`), `cwd`, `hook_event_name`, `model`, `permission_mode` (`default\|acceptEdits\|plan\|dontAsk\|bypassPermissions`), `source` (`startup\|resume\|clear\|compact\|fork`) | `continue`, `stopReason`, `suppressOutput`, `systemMessage`, `hookSpecificOutput` (`additionalContext`). |
| `SessionEnd` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `reason` (`"other"`) | Observation-only (no output schema embedded). |
| `UserPromptSubmit` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `prompt`, `turn_id`, optional `agent_id`, `agent_type` | `continue`, `decision` (`block`), `reason`, `stopReason`, `suppressOutput`, `systemMessage`, `hookSpecificOutput` (`additionalContext`). Exit code `2` with stderr blocks prompt. |
| `PreToolUse` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `tool_name`, `tool_input`, `tool_use_id`, `turn_id`, optional `agent_id`, `agent_type`, `parent_tool_use_id`, `review_only`, `tool_target_is_remote`, `workspace_cwd` | **Deny-only in `0.177.3`**: schema declares `permissionDecision: "allow" \| "deny" \| "ask"` and `decision: "approve" \| "block"`, **but** runtime strings in `codex 0.177.3` explicitly reject `permissionDecision:allow`, `permissionDecision:ask`, `decision:approve`, `continue:false`, `suppressOutput`, and `stopReason`. Exit code `2` + stderr blocks tool call. Note `review_only: true` fires without executing the tool or emitting `PostToolUse`. |
| `PermissionRequest` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `tool_name`, `tool_input`, `turn_id`, optional `agent_id`, `agent_type` | **Supports programmatic `allow` / `deny`**: `hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" \| "deny", message?: string } }` or exit code `2` with denial reason on stderr. **Fail-closed unsupported fields in `0.177.3`**: `interrupt: true`, `updatedInput`, `updatedPermissions`, `continue: false`, `suppressOutput`, `stopReason`. |
| `PostToolUse` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `tool_name`, `tool_input`, `tool_response`, `tool_use_id`, `turn_id`, optional `agent_id`, `agent_type`, `parent_tool_use_id`, `tool_target_is_remote`, `workspace_cwd` | `continue`, `decision` (`block`), `reason`, `stopReason`, `suppressOutput`, `systemMessage`, `hookSpecificOutput` (`additionalContext`; `updatedMCPToolOutput` rejected as unsupported in `0.177.3`). |
| `Stop` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `last_assistant_message` (`string \| null`), `stop_hook_active` (`boolean`), `turn_id` | `decision: "block"` + `reason` (or exit code `2` + continuation prompt on stderr) forces continuation; otherwise turn ends. |
| `Interrupt` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `turn_id` | `systemMessage` only. |
| `SubagentStart` / `SubagentStop` | `agent_id`, `agent_type`, `session_id`, `transcript_path`, `turn_id`, (+ `agent_transcript_path`, `last_assistant_message`, `stop_hook_active` on stop) | Context injection / `block` continuation on stop. |
| `PreCompact` / `PostCompact` | `session_id`, `transcript_path`, `cwd`, `model`, `trigger`, `turn_id`, optional `agent_id`, `agent_type` | `continue`, `stopReason`, `suppressOutput`, `systemMessage`. |
| `PreModelRequest` / `PostModelRequest` | Present in `HookEventName` enum (`codex_hooks::events::model_request`) | Model-request-level hooks (not needed by `paseo-mux`). |

**Explicitly absent in `codex-cli 0.177.3`**:
- **No `PostToolUseFailure`** (0 matches in binary). Unverified whether a failed tool execution still fires `PostToolUse` with an error `tool_response` — **Unverified (requires LLM tokens — needs maintainer approval)**.
- **No `StopFailure`** (0 matches in binary).

#### 4.1.3 Critical Structural Constraints for Codex Hooks

1. **Shared Managed Daemon (`features.daemon_auto_start = true`)**:
   - In `codex-cli 0.177.3`, `daemon_auto_start` is `stable` and **`true` by default** (`codex features list`).
   - Unless Codex is launched with an embedded-forcing flag (`--no-daemon`, `-c`/`--config`, `--enable`, `--disable`, `--strict-config`, `--oss`, `--dangerously-bypass-hook-trust`; see `plugin/server/harness/codex/session-prediction.ts`), the foreground TUI connects to a shared `codex app-server --managed-daemon` process.
   - Hooks execute as children of that **shared daemon**, not the foreground TUI pane. Consequently:
     - `ancestors` contains the daemon PID, never the pane's foreground TUI PID (fails 4-rule validation).
     - `TMUX_PANE` / `HC_TERMINAL_ID` / `REX_BLOCK` inherited by the daemon belong to whichever pane originally auto-started the daemon, risking cross-pane corruption (`install-tmux-hooks.mjs` lines 413–420 already skip daemon-spawned hooks for this exact reason).
   - **Implication**: Hook-based lifecycle events and approval enrichment for Codex can ONLY operate on **embedded (non-daemon)** Codex panes (such as panes launched via Mux `+ New` with `-c ...`, or user panes started with `codex --no-daemon`). Daemon-backed Codex panes MUST fall back to TUI screen reading (unless a future daemon IPC channel is added).

2. **Hook Trust Gate (`[hooks.state].trusted_hash`)**:
   - Observed directly in `codex 0.177.3` (`HooksListResponse.json` `HookTrustStatus`: `"managed" | "untrusted" | "trusted" | "modified"`, binary strings `"hooks.state."`, `".trusted_hash"`, `"trusted_content_hash"`, `"New hook - review required"`, `"Modified since last trusted - review required"`, `"Continue without trusting (hooks won't run)"`).
   - Whenever `install-tmux-hooks.mjs` creates or updates an entry in `~/.codex/hooks.json`, Codex marks it `untrusted` or `modified` and **will not execute it** until the user explicitly reviews and trusts it in Codex's `/hooks` UI.
   - **Hard security rule**: `paseo-mux` MUST NEVER pass `--dangerously-bypass-hook-trust` on launch and MUST NEVER synthesize or write `[hooks.state].*.trusted_hash` in `~/.codex/config.toml` — doing so would defeat Codex's own user-consent security boundary. The installer must print clear instructions telling the user to trust the hook in Codex, and the runtime must treat absent events as `unknown` (silent fallback to TUI).

3. **`async: true` Execution Semantics**:
   - `HooksListResponse.json` defines `HookExecutionMode = "sync" | "async"` and `async?: boolean` on command handlers, and the binary contains `"running async ... hook synchronously in ..."`, indicating that some events downgrade `async: true` to synchronous execution (and `onFailure: "block"` explicitly requires a synchronous hook).
   - **Unverified (requires LLM tokens — needs maintainer approval)**: Exact set of Codex events that run truly asynchronously vs downgrading to synchronous, and whether Codex prints any TUI warning banner when `async: true` is set on `PermissionRequest` or `UserPromptSubmit`.

4. **Version Gating**:
   - Verified baseline where all 14 events, embedded schemas, and `hooks = true` default exist: **`codex-cli 0.177.3`** (current `codexAdapter.cliVersion.verifiedBaseline` is `0.172.0`).
   - Exact historical minor versions that first introduced `PermissionRequest`, `Interrupt`, `async`, and `trusted_hash` are not published in a single local changelog inside the binary; **fail-closed recommendation**: gate Codex lifecycle hook registration on `codex --version >= 0.177.3` (or the lowest version verified by maintainers before implementation), registering `SessionStart` only when version is below floor or unparsable.

### 4.2 Other Codex Structured Channels

| Channel | Mechanism & Capabilities | Assessment for `paseo-mux` |
|---|---|---|
| **`notify = [...]` in `config.toml`** | Single root-level command executed on `agent-turn-complete` (payload keys: `type`, `thread-id`, `turn-id`, `cwd`, `input-messages`, `last-assistant-message`). | **Rejected**. (1) Single-slot config key conflicts with user notification scripts. (2) Passes full `input-messages` and `last-assistant-message` as a CLI argument (`argv[1]`), exposing prompts and replies in the OS process table (`ps`). (3) Does not fire on `UserPromptSubmit`, `PermissionRequest`, or `Interrupt`. |
| **`[tui] notifications`** | Emits terminal OSC 9 or BEL on `agent-turn-complete`, `approval-requested`, `async-question`. | **Not directly usable as a structured channel**. Unstructured terminal bell/toast; tmux/backends do not preserve structured payload fields. |
| **`codex app-server` (Unix socket JSON-RPC 2.0)** | Local daemon control socket (`unix://...`; `codex app-server daemon` / `proxy`). Generated schemas (`codex app-server generate-json-schema`) expose `thread/list`, `thread/loaded/list`, `thread/read`, `thread/status/changed` (`notLoaded`, `idle`, `systemError`, `active` with `activeFlags: ["waitingOnApproval", "waitingOnUserInput"]`), `turn/started`, `turn/completed`, `turn/steer`, `turn/interrupt`, `hook/started`, `hook/completed`, `hooks/list`, and server-initiated approval requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`, `item/tool/requestUserInput`) with `accept` / `acceptForSession` / `decline` / `cancel` responses. | **Deferred / Future Research Only (Stage 3+ candidate)**. Marked `[experimental]` in `codex --help`. It is the *only* channel that could structurally observe **daemon-backed** Codex panes (`daemon_auto_start = true`) where hooks cannot identify the pane PID. However, key runtime questions are **Unverified (requires LLM tokens — needs maintainer approval)**: (a) whether a second client connecting to the managed daemon Unix socket receives `thread/status/changed` and approval requests for a thread owned by an interactive TUI, (b) whether responding to an approval from a second client cleanly dismisses the TUI dialog without desync, and (c) how to map a Codex `threadId` back to a specific multiplexer pane without cross-pane ambiguity. Any future client would also require adding its file to `NET_ALLOWED` in `plugin/test/no-network.test.ts` (Unix sockets only, zero TCP/WS). |

---

## 5. Deep Dive: Antigravity CLI (`agy 1.5.30`)

### 5.1 Lifecycle Hooks (`~/.gemini/config/hooks.json`)

Verified directly against the embedded official `# Lifecycle Hooks (hooks.json)` documentation in `/opt/homebrew/bin/agy` (`1.5.30`), `agy changelog`, and `agy plugin validate --strict --json`.

#### 5.1.1 Configuration Locations & Exact File Format
- Global user config: `$ANTIGRAVITY_CLI_CONFIG_DIR/hooks.json` (default `~/.gemini/config/hooks.json`; unified in `agy 1.0.8`).
- Workspace config: `<workspace>/.agents/hooks.json` (loaded only after folder trust; fixed in `agy 1.1.1`).
- Top-level JSON object maps **hook name** → **event map** (plus optional `"enabled": boolean`, default `true`):
  ```json
  {
    "paseo-mux-tmux": {
      "enabled": true,
      "SessionStart": [
        { "type": "command", "command": "/abs/path/paseo-mux-tmux-session.sh", "timeout": 5 }
      ],
      "PreInvocation": [
        { "type": "command", "command": "/abs/path/paseo-mux-tmux-session.sh", "timeout": 5 }
      ],
      "Stop": [
        { "type": "command", "command": "/abs/path/paseo-mux-tmux-session.sh", "timeout": 5 }
      ]
    }
  }
  ```
- **Crucial structural rule**:
  - `SessionStart`, `PreInvocation`, `PostInvocation`, `Stop` take a **flat array of handler objects** (`[{ "type": "command", "command": "...", "timeout": 5 }]`). Wrapping them in `{ "matcher": ..., "hooks": [...] }` is invalid.
  - `PreToolUse` and `PostToolUse` require **matcher groups** (`[{ "matcher": "run_command", "hooks": [{ "type": "command", "command": "..." }] }]`).
  - Only `"type": "command"` is supported (run via `sh -c` on Unix, `cmd /c` on Windows; default timeout `30` s; process group killed on timeout/cancel since `1.5.14`).
- **Observed bug in current `paseo-mux`**: `install-tmux-hooks.mjs` writes `{ "paseo-mux-tmux": { "event": "PreInvocation", "command": "..." } }`. Running `agy plugin validate --strict --json` on that payload produces:
  - `warning: hook "paseo-mux-tmux": unknown event "command" is ignored (events: SessionStart, PreInvocation, PostInvocation, Stop, PreToolUse, PostToolUse)`
  - `warning: hook "paseo-mux-tmux": unknown event "event" is ignored (events: SessionStart, PreInvocation, PostInvocation, Stop, PreToolUse, PostToolUse)`

#### 5.1.2 Exact Supported Lifecycle Events (6 Events, Synchronous Only)
All JSON keys use **camelCase** (protojson). Output on stdout is parsed strictly with protojson — hooks that do not modify behavior **must emit `{}`** (`emitEmptyJson: true`), and unknown top-level keys fail deserialization (user/workspace hooks log and fail open).

Common stdin fields across all 6 events:
`conversationId`, `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`, `lastUserInput`, `hookEventName` (added `1.5.4`), `cwd` (added `1.5.4`), and `rootConversationId` (fixed for subagents in `1.5.22`).

| Event | Trigger Semantics | Extra Input Fields | Output Contract & Control Semantics |
|---|---|---|---|
| `SessionStart` | Once when a new conversation session starts. | Common fields only. | `{}` or `{ "injectSteps": [...] }`. |
| `PreInvocation` | Before **every** LLM call in a turn (`invocationNum: 0` at turn start, then `1`, `2`, ... after each tool round). Runs synchronously on the critical path of every model call. | `invocationNum` (int), `initialNumSteps` (int). | `{}` or `{ "injectSteps": [...], "terminationBehavior": "" \| "terminate" }`. Strict `PreInvocationHookResult` schema. |
| `PostInvocation` | After tool calls / model invocation finishes. | Same as `PreInvocation`. | `{}` or `{ "injectSteps": [...], "terminationBehavior": "" \| "force_continue" \| "terminate" }`. |
| `PreToolUse` | Before a matched tool executes (matcher regex on lowercased tool name without `CORTEX_STEP_TYPE_`, e.g. `run_command`). **Fires BEFORE `agy` evaluates its own permission/auto-mode rules.** | `toolCall: { id, name, args }`, `stepIdx`. | `{}` (defaults to `"allow"` since `1.5.30`; **prior to `1.5.30`, `{}` could wrongly deny!**) or `{ "decision": "allow" \| "deny" \| "ask" \| "force_ask", "reason"?, "permissionOverrides"?, "overwrite"? }`. User/workspace hooks fail open on error (`>= 1.5.25`); org-required hooks fail closed. |
| `PostToolUse` | After a matched tool completes (success or error). | `toolCall: { id, name, args }`, `stepIdx`, `error` (non-empty on tool failure). | `{}` or `{ "overwriteResult": "..." }`. |
| `Stop` | When the execution loop terminates (including normal completion, error, or user cancel). | `executionNum`, `terminationReason` (`NO_TOOL_CALL`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `ERROR`, `USER_CANCELED`, `TERMINAL_STEP_TYPE`, `TERMINAL_CUSTOM_HOOK`, `INJECTED_RESPONSE`), `error`, `fullyIdle`, `continuationActive` (added `1.5.6`). | `{ "decision": "" }` or `{}` to allow stop; `{ "decision": "continue", "reason": "..." }` to force continuation. |

#### 5.1.3 Critical Limitations of `agy` Hooks

1. **No `PermissionRequest` event**: `agy 1.5.30` has no hook that fires specifically when an approval dialog is displayed to the user. `PreToolUse` fires on *every* tool call regardless of whether `agy` will auto-approve it or prompt the user. Therefore:
   - `PreToolUse` **cannot** tell `paseo-mux` that a pane is `blocked` on approval.
   - `PreToolUse` **cannot** safely feed `TuiApprovalHookDetailSource` (a burst of auto-approved `run_command` calls or an auto-approved call followed by a prompted call would produce false pending records or ambiguous queues).
2. **Synchronous execution only (no `async: true`)**: The embedded doc explicitly states: *"Hooks run synchronously and block the agent loop (no async execution)."* Registering `PreToolUse` / `PostToolUse` would spawn a shell + Python interpreter synchronously on every single tool call, adding noticeable latency to every agent step. Even `PreInvocation` fires before *every* model call in a multi-step turn, so a shell hook on `PreInvocation` must fast-exit when `invocationNum > 0` (once session ID is already recorded) or keep total runtime under a few milliseconds.
3. **Pre-`1.5.30` `PreToolUse` empty-JSON bug**: `agy 1.5.30` changelog documents a fix where `PreToolUse` hooks exiting `0` with `{}` previously denied tool calls instead of defaulting to `"allow"`. This is another strong reason **never** to register `PreToolUse` for `agy`.
4. **Version floors verified from `agy changelog`**:
   - `>= 1.0.8`: `~/.gemini/config/hooks.json` shared path.
   - `>= 1.1.10`: `Stop` hook ordering fixed.
   - `>= 1.4.0`: `OSC 7501` terminal status.
   - `>= 1.5.4`: `hookEventName`, `cwd`, and `toolCall.id` added to stdin JSON (**minimum floor for any multi-event hook script**).
   - `>= 1.5.22`: `rootConversationId` added to stdin JSON (**minimum floor for safe subagent filtering**).
   - `>= 1.5.28`: `statusLine` `tool_confirmation_pending` includes subagents/swarms/workflows.
   - `>= 1.5.30`: `PreToolUse` `{}` defaults to `"allow"`.

### 5.2 Other Antigravity Structured Channels

| Channel | Mechanism & Capabilities | Assessment for `paseo-mux` |
|---|---|---|
| **Custom `statusLine` command (`~/.gemini/config/settings.json`)** | Command invoked by `agy` with a JSON `StatusLineData` payload on stdin containing `agent_state`, `tool_confirmation_pending` (includes child/subagent/swarm approvals since `1.5.28`), `conversation_title`, `subagents[].status`, `context_window`, and `quota` buckets (`remaining_amount`, `remaining_fraction`, omitted when unavailable since `1.5.28`). Supports `stack_with_default` (`>= 1.0.6`). | **Optional passive telemetry only (not primary)**. Same single-slot constraint as Claude's `statusLine` — must never overwrite a user's custom `statusLine`. Does NOT carry pending command text or accept approval decisions. Could optionally provide passive quota caching (reducing manual `agy usage` calls) or shadow status signals in a future opt-in phase, but exact `StatusLineData` JSON schema (including `session_id` / `conversation_id` presence and firing cadence) is **Unverified (requires LLM tokens — needs maintainer approval)**. |
| **`OSC 7501` terminal status (`>= 1.4.0`)** | Terminal escape sequence emitted by `agy` (and `pi`) reporting `working`, `waiting` (blocked on approval/question), `done`, or `failed` (`AGY_CLI_OSC7501=on\|off`, `AGY_CLI_OSC7501_MESSAGES=brief`). | **Backend-level signal, not adapter-level**. `herdr-core` and `Rex` own PTY parsing and already surface backend `agent_status`; `tmux` does not natively parse OSC 7501 into pane metadata. No adapter change required, though `paseo-mux` must not disable `AGY_CLI_OSC7501`. |
| **`agy acp` (Agent Client Protocol)** | Stdio JSON-RPC server (`agy acp --stdio`, `--process-per-session`). Supports `session/prompt`, `session/resume`, `session/fork`, multimodal inputs, and saved `settings.json` permissions. | **Out of scope for terminal attachment**. `agy acp` runs its own headless worker process and cannot attach to an existing interactive `agy` TUI pane. |

---

## 6. Proposed Integration Architecture (Design Only)

### 6.1 Architectural Principles & Hard Constraints

Any extension of structured channels to Codex or Antigravity MUST preserve all invariants in `AGENTS.md` and `docs/ARCHITECTURE.md`:

1. **Core neutrality (`plugin/test/core-is-neutral.test.ts`)**: `index.server.ts`, `server/*.ts` (except `uninstall-cleanup.ts`), `server/harness/{types,resolve,jsonl-tail,process-identity,tui-approvals}.ts`, and `server/harness/kit/*.ts` must contain zero imports from `server/harness/{pi,claude,codex,agy}` and zero agent-name string literals.
2. **Backend separation (`plugin/test/core-is-neutral.test.ts`)**: `server/{backend,herdr-core,rex,tmux}/` must never import `server/harness/*`, directly or transitively. Backends receive agent capabilities only through the neutral `AgentProbeTable` (`server/backend/agent-probes.ts`) populated at wiring time (`server/harness/registry.ts`).
3. **No network requests of its own (`plugin/test/no-network.test.ts`)**: Hook channels communicate strictly via local `0600` files under `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/`. Any future Unix-socket IPC (e.g. `codex app-server`) must connect strictly to local `path` sockets and be allowlisted in `NET_ALLOWED`.
4. **Fail-closed semantics**:
   - Missing, unreadable, expired, untrusted, remote, or daemon-owned hook records ALWAYS yield `unknown` (never `idle`, `done`, `gone`, or `approved`), transparently falling back to TUI screen reading.
   - Hook data **never** relaxes approval Allow refusal on `screen_cutoff`, `card_truncated`, unrecognized options, or cursor mismatch.
   - `freeze` is never called due to missing or stale hook events.

### 6.2 Neutral `HarnessAdapter` & `AgentProbeTable` Extensions

No new agent-specific branches are needed in core or backend code. Instead, generalize the existing Claude seam using two minimal, optional, agent-neutral interfaces:

```ts
// 1. In server/harness/types.ts (optional member on HarnessAdapter)
export interface HookLifecycleCapability {
  /** Whether this adapter's installed optional hooks emit v1 lifecycle events into `{tmux,hc,rex}-events/`. */
  readonly emitsLifecycleEvents: true;
  /** Optional check confirming the current host has the adapter's lifecycle-event hook installed. */
  isInstalled?(host?: HarnessHostContext): Promise<boolean>;
}

// On HarnessAdapter:
readonly hookLifecycle?: HookLifecycleCapability;
```

- **Backend shadow comparison (`server/backend/agent-probes.ts` + `server/tmux/snapshot.ts`)**:
  - Add a neutral `supportsHookLifecycle(kind: string): boolean` predicate to `AgentProbeTable`, populated from adapters declaring `hookLifecycle?.emitsLifecycleEvents === true` in `server/harness/registry.ts`.
  - Replace `entry.detectedKind === "claude"` in `TmuxSnapshotStore.captureSnapshot` (`server/tmux/snapshot.ts`) and `expectedAgent: "claude"` in `observeHookShadow` (`server/tmux/snapshot.ts`) with `probes.supportsHookLifecycle(entry.detectedKind)` and `expectedAgent: entry.detectedKind`.
  - Keep `TmuxHookShadowTracker` pure observation-only (zero mutation of `agent_status`, `state_change_seq`, `completion_seq`, or delivery). Optionally partition counters by agent kind (or retain aggregate totals) in `HookStatusComparison` while preserving strict integer-only privacy.
- **Approval card enrichment (`server/harness/tui-approvals.ts`)**:
  - `TuiApprovalHookDetailSource` (`readPendingCommand(query)`) is **already 100% agent-neutral**!
  - `codexAdapter` can inject `createCodexHookApprovalDetailSource()` (inside `server/harness/codex/hook-approval-detail.ts`) into `createTuiApprovalSupport({ label: "Codex", harness: "codex", hookDetailSource })` once live verification confirms Codex's `PermissionRequest` `tool_name` and `tool_input` format.
  - `agyAdapter` intentionally does **not** pass a `hookDetailSource` (no `PermissionRequest` event exists in `agy`).
- **Unified event normalization in hook script (`plugin/scripts/install-tmux-hooks.mjs`)**:
  - Keep the on-disk v1 schema in `server/backend/hook-events.ts` unchanged (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `Interrupt`) so `readValidatedHookEvents` and `deriveHookStatus` require zero agent-specific logic:
    - **Codex** maps 1:1 on `UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `Stop`, `Interrupt` (recording `agent: "codex"`, `sessionId: payload.session_id`, optional `agentId: payload.agent_id`).
    - **Antigravity (`agy`)** (if Phase 1b is adopted) maps:
      - `PreInvocation` → `UserPromptSubmit` **only** when `payload.invocationNum === 0` and not a subagent (`!rootConversationId || rootConversationId === conversationId`). (For `invocationNum > 0`, skip event-file write completely to keep synchronous hook latency minimal.)
      - `Stop` → `Stop` (when `terminationReason === "NO_TOOL_CALL"` or `"TERMINAL_STEP_TYPE"` or `"INJECTED_RESPONSE"`), `Interrupt` (when `"USER_CANCELED"`), or `StopFailure` (when `"ERROR"`, `"MAX_INVOCATIONS"`, `"MAX_FORCED_INVOCATIONS"`, `"MAX_TOKEN_BUDGET_EXCEEDED"`, `"TERMINAL_CUSTOM_HOOK"`).

### 6.3 Phased Rollout Plan

| Phase | Target | Scope | Prerequisites / Risk | Live Verification Status (2026-12-13, `codex 0.177.3`, `agy 1.5.30`) |
|---|---|---|---|---|
| **Phase 0** | `agy` + `codex` session hooks (`install-tmux-hooks.mjs`) | Fix broken `agy-hooks` schema in `~/.gemini/config/hooks.json` from `{ "event": "PreInvocation", "command": ... }` to valid `agy` format (`{ "paseo-mux-tmux": { "SessionStart": [{ "type": "command", "command": ... }], "PreInvocation": [{ "type": "command", "command": ... }] } }`). **Mandatory guards in the same PR**: (1) add `agy` subagent guard (`rootConversationId && rootConversationId !== conversationId` → exit `0`) so fixing `hooks.json` cannot let subagents overwrite `*-sessions/pane-N.json` and trigger a false permanent `freeze` in `validateAgent`; (2) add `PreInvocation` `invocationNum > 0` fast-exit before `parent_chain` / `ps` so multi-step turns do not incur synchronous `ps` + disk-write overhead on every LLM step; (3) add `agent_id` subagent guard on Codex `SessionStart` (matching Claude's `install-tmux-hooks.mjs:330` guard). | Fixes an existing silent no-op without introducing subagent-freeze regressions. Existing `removeAgyHookConfig` already deletes `"paseo-mux-tmux"` cleanly for both formats. | **Satisfied**: `agy` Phase 0 schema validated (`agy plugin validate --strict --json` exit `0`) and fires live in both `~/.gemini/config/hooks.json` and `<ws>/.agents/hooks.json`; `agy` subagent `rootConversationId !== conversationId` confirmed mandatory (subagents fire `SessionStart` + `PreInvocation`); embedded `codex` and `agy` hooks include foreground pane PID in `ancestors` and inherit `TMUX_PANE`; default-daemon `codex` confirmed outside pane ancestry with stale foreign pane env.<br>**NEEDS DESIGN UPDATE**: (1) **macOS latency**: `python3` startup alone is ~28 ms median even on immediate fast-exit (`invocationNum > 0`) — implement the `PreInvocation` (`invocationNum > 0`) and subagent fast-exit in pure POSIX `sh` *before* spawning `python3` (~8.8–9.7 ms median); (2) **Lazy `SessionStart`**: both `codex 0.177.3` and `agy 1.5.30` fire `SessionStart` on **first prompt submission**, not at idle TUI launch (fresh idle panes will not have a hook session file yet). *(Codex subagent `agent_id` on `SessionStart` was not triggered in this pass; keep the defensive guard.)* |
| **Phase 1a** | Codex (`>= 0.177.3`, embedded panes only) | Add version-gated Codex lifecycle hooks (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `Stop`, `Interrupt`) in `install-tmux-hooks.mjs`, generalize `TmuxSnapshotStore.observeHookShadow` via `AgentProbeTable`, and collect shadow-mode parity counters. Print clear post-install instructions reminding users to trust hooks in Codex `/hooks`. | Requires live verification of `async: true` behavior and subagent `agent_id` fields (see §8). Shared daemon panes remain skipped by design. | **Satisfied**: All 5 events execute **truly asynchronously** with `async: true` (zero sync downgrade, zero `logs_2.sqlite` warnings, zero noisy TUI completion banners); embedded ancestry vs shared-daemon isolation confirmed; approved failing `Bash` commands do fire `PostToolUse`; `~/.codex/hooks.json` trust gate and `/hooks` UX fully observed.<br>**NEEDS DESIGN UPDATE**: (1) **`Interrupt` ~1 s `SIGKILL` cap**: `async: true` `Interrupt` hooks are hard-killed (`SIGKILL`) at ~900–1000 ms (other 4 events ran 2.5–5 s to completion) — hook script must finish well under 1 s and rely on atomic write-and-rename; (2) **Denied `PermissionRequest` never fires `PostToolUse`**: TUI Deny emits `Interrupt` (no `Stop`) while hook-level Deny emits `Stop` (no `Interrupt`), making `Interrupt` mandatory in Phase 1a to clear denied approvals immediately; (3) **Trust & upgrade re-trust docs**: document the immediate startup modal (`Hooks need review`), `/hooks` → `t` → `Esc`, and that modifying any handler property (e.g. upgrading script path or toggling `async: true`) invalidates `[hooks.state]` hashes (`Modified since last trusted`). *(Codex subagent `agent_id` on lifecycle events was not triggered in this pass; keep defensive handling.)* |
| **Phase 1b** | `agy` (`>= 1.5.22`, optional) | Add version-gated `Stop` + `PreInvocation` (`invocationNum === 0`) lifecycle event emission in the existing synchronous `agy` hook script for shadow-mode `working`/`idle` comparison. Explicitly **exclude** `PreToolUse` and `PostToolUse` (too slow synchronously; cannot detect approval dialogs). | Requires live verification of `rootConversationId` and `invocationNum` across main vs subagent turns and benchmark confirming ~10 ms `sh` fast-exit overhead (~50 ms full flow). | **Satisfied**: `SessionStart`, `PreInvocation` (`invocationNum: 0` at turn start, `1+` after tool calls), and `Stop` (`terminationReason`, `fullyIdle`) fire under the Phase 0 format in interactive TUI; `ancestors` contains foreground `agy` PID; `rootConversationId` vs `conversationId` cleanly separates main vs subagent.<br>**NEEDS DESIGN UPDATE**: (1) **Latency budget**: `< 10 ms` is unachievable with `python3` on macOS (~28 ms fast-exit, ~50 ms full; pure `sh` fast-exit ~8.8–9.7 ms, pure `sh` full ~20.7 ms) — fast-exit `invocationNum > 0` / subagents in pure POSIX `sh` and relax turn-boundary latency expectations (~20 ms pure `sh` or ~50 ms `python3`); (2) **Subagent `Stop` guard**: subagents fire `Stop` with `fullyIdle: true` and `rootConversationId !== conversationId` — §6.2 & §7.1 MUST guard `Stop` too (not just `SessionStart` / `PreInvocation`); (3) **Main `Stop` with `fullyIdle: false` mid-turn**: main agent emits `Stop` (`terminationReason: "NO_TOOL_CALL"`, `fullyIdle: false`) while waiting on a running subagent, then re-enters `PreInvocation(0)` and ends with `Stop(fullyIdle: true)` — Phase 1b MUST ignore `Stop` when `fullyIdle === false`; (4) **Interactive `Esc` interrupt gap**: pressing `Esc` in interactive TUI does **not** fire `Stop` (`USER_CANCELED` never emitted), leaving `PreInvocation(0)` active (`working`) until next prompt or 30-min TTL — document this gap for shadow comparison. |
| **Phase 2** | Codex (`>= 0.177.3`, embedded panes only) | Implement `server/harness/codex/hook-approval-detail.ts` (`TuiApprovalHookDetailSource`) for display-only shell approval command enrichment, mirroring `claudeHookApprovalDetailSource` (single pending `PermissionRequest`, exact 4-rule validation, strict `matchesHookCommandOnScreen`, sanitized + head/tail display, never relaxes Allow refusal). | Blocked until live verification confirms Codex's exact `tool_name` and `tool_input` schema on shell `PermissionRequest` events (see §8). | **Satisfied**: Shell `PermissionRequest` confirmed as `tool_name: "Bash"` with `tool_input: { command: string, description?: string }` (matches Claude Code); approved failing `Bash` fires `PostToolUse` immediately.<br>**NEEDS DESIGN UPDATE**: (1) **`apply_patch` shares `tool_input.command`**: file-edit approvals also fire `PermissionRequest` with `tool_name: "apply_patch"` and `tool_input: { command: "*** Begin Patch..." }` — `createCodexHookApprovalDetailSource` MUST strictly gate on `tool_name === "Bash"` and `typeof tool_input?.command === "string"` (never keying on `tool_input.command` alone), and handle missing `tool_use_id` via FIFO matching; (2) **`Interrupt` required for TUI Deny pruning**: TUI Deny emits `Interrupt` without `PostToolUse` or `Stop`, so `Interrupt` must be registered alongside `PermissionRequest`. |
| **Explicitly Deferred (Stage 3+)** | `codex app-server` Unix-socket IPC; `agy` optional `statusLine` cache | Research-only until `codex app-server` leaves `[experimental]` and multi-client TUI thread observation + pane-to-thread identity binding are proven safe. | Do not implement in Stage 2. | `codex app-server` (item 7) intentionally skipped in Stage 2c. `agy` `statusLine` (item 6) live-verified: populates `conversation_id`, `session_id`, `agent_state`, `tool_confirmation_pending`, `quota` (`remaining_fraction`, `reset_time`, `reset_in_seconds`; no `remaining_amount`), `context_window`, and `subagents` (~300 ms throttled event-driven updates). **Caveats for future Stage 3+**: `statusLine.transcript_path` is buggy in `agy 1.5.30` (omits `-cli` → nonexistent path), and `agent_state` drops to `"idle"` during subagent wait (must also check `subagents[].status === "running"`). |

### 6.4 Explicitly Unsupported Capabilities (TUI Screen Reading Remains Primary)

To prevent fragile assumptions, the following are explicitly **unsupported** via hooks and MUST remain on TUI screen reading / `pane.guarded_send_keys`:

1. **Programmatic approval resolution via hooks for `agy` and daemon-backed Codex panes**: `agy 1.5.30` has no `PermissionRequest` hook (only pre-policy `PreToolUse`), and daemon-backed Codex panes (`features.daemon_auto_start = true`) run hooks outside the pane's process ancestry. (Synchronous `PermissionRequest` hook decisions over a local Unix socket for **Claude Code** are designed separately in `docs/design/approval-hook-decision.md`; porting that mechanism to **embedded non-daemon** Codex panes is deferred until Phase 2 confirms Codex's live `PermissionRequest` contract and hook-trust UX.)
2. **Approval detection & command enrichment for `agy`**: `agy 1.5.30` has no `PermissionRequest` hook. All `agy` approval detection, dialog parsing, and scoped Allow/Deny remain 100% TUI-based.
3. **Daemon-backed Codex panes (`features.daemon_auto_start = true`)**: Hooks run under the shared daemon process without pane PID ancestry or pane-local env vars. All status and approval handling for daemon-backed Codex panes remain TUI-based (and session-ref binding continues to rely on `predictCodexUnresolvableSessionRef` + OSC 7577 / `--no-daemon` guidance).
4. **Untrusted Codex hooks**: If the user has not approved the hook in Codex `/hooks`, zero events arrive; `paseo-mux` treats hook status as `unknown` and uses TUI screen reading without error.
5. **Remote panes (`herdr-core` / `Rex` remote hosts)**: Remote panes never consult local PID tables or local hook event directories (`remoteHostOf(paneId) !== null` → immediate `[]` / `unavailable`).

---

## 7. Security, Privacy & Migration Invariants

Any implementation following this design MUST enforce every invariant below:

1. **4-rule validation & process-identity binding (`server/backend/hook-events.ts`)**:
   - Accept an event record ONLY when: (1) pane is local and pane/address/block ID + `agent` match, (2) bound `sessionId` matches, (3) non-empty `ancestors` contains a live foreground PID (never falling back to missing `ancestors`), and (4) `ts > processStartMs` within the 30-minute TTL and 60-second future skew cap.
   - For Codex, keep the ancestor daemon guard (`--managed-daemon` or `app-server` + `codex` → immediate `exit 0` before writing any file) for **both** `SessionStart` and all lifecycle events, and skip subagent `SessionStart` records (`payload.agent_id` present → exit `0`, matching Claude) so subagents never overwrite the main pane's bound session file.
   - For Antigravity (`agy`), enforce the subagent guard (`rootConversationId && rootConversationId !== conversationId` → exit `0`) on `SessionStart` and `PreInvocation` (and fast-exit `PreInvocation` when `invocationNum > 0` before spawning `ps` or writing state) so subagents can never overwrite `*-sessions/` and trigger a false `freeze` in `validateAgent`.
2. **Data minimization (no prompt/secret leakage to disk)**:
   - Never persist `prompt` (Codex `UserPromptSubmit`), `lastUserInput` (`agy`), `tool_response` (Codex `PostToolUse`), `error` (`agy` `PostToolUse`/`Stop`), or `last_assistant_message` (Codex `Stop`).
   - Only `PermissionRequest` (Claude and Codex) may store `toolInput`, strictly capped at 8 KiB (`toolInputTruncated: true` on overflow; never silently truncated) and immediately unlinked on resolving events (`PostToolUse`, `Stop`, `Interrupt`, `UserPromptSubmit`).
   - Any hook-enriched approval card MUST sanitize control/ANSI/bidi/zero-width characters (`sanitizeHookCommand`) and populate `overviewSummarySource` so raw hook command text never leaks into overview rows, diagnostics, timeline rows, or logs.
3. **Atomic private filesystem hygiene**:
   - Event and state directories created `0700`; per-event immutable JSON files written via `mkstemp` + `chmod 0o600` + `os.replace` (never read-modify-write on a shared file); `lstat` symlink refusal on both writer and reader; bounded retention (30 min TTL, max 24 files/pane, max 256 files/dir).
4. **No security-control bypass**:
   - Never pass `--dangerously-bypass-hook-trust` to Codex.
   - Never write `trusted_hash` / `trusted_content_hash` into `~/.codex/config.toml`.
   - Never overwrite a user's existing custom `statusLine` in Claude or `agy` settings, and never overwrite foreign hook scripts unless `--force` is explicitly passed.
5. **Install/uninstall migration (`shared/persisted-names.ts`, `server/uninstall-cleanup-core.mjs`, `server/uninstall-cleanup.ts`, `scripts/install-tmux-hooks.mjs`)**:
   - **Codex**: Define a shared `CODEX_HOOK_EVENT_KEYS` constant (covering `SessionStart` plus every managed Codex lifecycle event) in `shared/persisted-names.ts` and `uninstall-cleanup-core.mjs`, and pass it to `removeClaudeLikeHookConfig` in both `install-tmux-hooks.mjs` and `uninstall-cleanup.ts` (`removeIfEmpty: true`). Otherwise upgrading/uninstalling would orphan newly added event keys in `~/.codex/hooks.json`.
   - **Antigravity (`agy`)**: Keep the top-level named hook key `"paseo-mux-tmux"` (`LEGACY_HOOKS_ENTRY`) in `~/.gemini/config/hooks.json` when migrating from `{ event, command }` to `{ SessionStart: [...], PreInvocation: [...], ... }`. Because `removeAgyHookConfig` removes the entire `LEGACY_HOOKS_ENTRY` key (and deletes `hooks.json` if empty), uninstall automatically cleans both legacy broken installs and migrated installs.
   - **Outdated-hook detection**: Use per-agent or versioned comment markers (e.g. `HOOK_EVENTS_MARKER` already in `shared/persisted-names.ts`) so `is*LifecycleHookInstalled` fails closed on older scripts.

---

## 8. Open Questions & Verification Checklist

Items below require live execution against an LLM/model tool call and were **not** executed during this research pass (zero-token constraint):

1. **Codex `PermissionRequest` live payload shape** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - What exact `tool_name` string(s) (e.g., `"Bash"`, `"shell"`, `"exec_command"`, `"local_shell"`, `"apply_patch"`) and `tool_input` JSON field names (e.g., `command` as `string` vs `string[]` vs `cmd`) does `codex 0.177.3` emit in `PermissionRequest` when prompting for shell approval in TUI? (Required before implementing Phase 2 `createCodexHookApprovalDetailSource`.)
2. **Codex `async: true` per-event behavior** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - Which Codex hook events (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `Stop`, `Interrupt`) execute asynchronously when `"async": true` is configured vs logging a warning and downgrading to synchronous execution (`"running async ... hook synchronously in ..."`)? Does Codex render any noisy UI banner on completion?
3. **Codex `PostToolUse` on failed/denied tools** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - Since Codex `0.177.3` has no `PostToolUseFailure` event, does a denied `PermissionRequest` or failed shell command emit `PostToolUse` (so pending `PermissionRequest` files are pruned immediately), or does the pending permission remain until `Stop` / `Interrupt` / `UserPromptSubmit`?
4. **Codex user-global `~/.codex/hooks.json` trust prompt UX** — *Unverified (requires LLM tokens / interactive TUI session — needs maintainer approval)*:
   - Confirm whether `~/.codex/hooks.json` (user scope) triggers the interactive trust review gate on first startup after `install-tmux-hooks.mjs` edits it, and verify the exact UX flow in `/hooks` to document in `docs/USAGE.md` and `docs/TROUBLESHOOTING.md`.
5. **Antigravity `agy 1.5.30` hook payload & latency check** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - Verify on a live multi-step turn with subagents that `SessionStart`, `PreInvocation` (`invocationNum === 0`, `rootConversationId`), and `Stop` (`terminationReason`) fire under the fixed `hooks.json` format, that `ancestors` contains the foreground `agy` PID, and that synchronous hook execution stays under `< 10 ms`.
6. **Antigravity `statusLine` stdin schema** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - Capture an actual `agy 1.5.30` custom `statusLine` stdin JSON payload to verify whether `conversation_id` / `agent_state` / `tool_confirmation_pending` / `quota` are populated and whether `statusLine` is worth considering for passive quota caching in a later stage.
7. **Codex `app-server` multi-client TUI attachment (Stage 3+ only)** — *Unverified (requires LLM tokens — needs maintainer approval)*:
   - Verify whether a second JSON-RPC client connected to `codex app-server --managed-daemon`'s Unix socket can observe `thread/status/changed` for a thread actively attached to a TUI pane, and whether `threadId` can be unambiguously mapped to a multiplexer pane.

### Live verification (2026-12-13, codex 0.177.3, agy 1.5.30)

Executed locally against `codex-cli 0.177.3` (model `gpt-6-luna`, `-c model_reasoning_effort="low"` on embedded turns, **10** short interactive turns) and `agy 1.5.30` (`--model gemini-4-hydrogen-low --effort low`, **5** short turns) inside disposable temporary git/workspace directories and isolated tmux panes with standalone temporary Python/shell logger hooks. Item 7 (`codex app-server`, Stage 3+) was intentionally not run.

**Isolation & global config restoration**: Zero credential files were copied or moved; `plugin/scripts/install-tmux-hooks.mjs` was never run; `--dangerously-bypass-hook-trust` was never passed. Temporary global files created for user-scope verification (`~/.codex/hooks.json`, `~/.gemini/config/hooks.json`) were deleted immediately after testing, and `~/.codex/config.toml` (backed up `0600` before testing) was restored byte-for-byte (`cmp` exit `0`, identical SHA-256). `agy` `statusLine` used session-only `--settings <tmp>` without modifying `~/.gemini/config/config.json` or `settings.json`.

| Item | Document inference (§4–§5, §8) | Observed result | Evidence summary |
|---|---|---|---|
| **1a. Codex `PermissionRequest` — shell approval** | Expected `PermissionRequest` with `tool_name` (unverified exact string) and `tool_input` command field (unverified name/type) in embedded mode (§4.1.2, §8.1). | **Match.** Fires with `tool_name: "Bash"` and `tool_input.command: string` (plus `tool_input.description: string`); `tool_use_id` is absent. | Embedded tmux run (`codex --no-daemon -m gpt-6-luna -a on-request -s read-only`; note `-a untrusted` is rejected in `0.177.3`). Captured 9 top-level keys (`session_id`, `turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `tool_name`, `tool_input`) with `tool_name: "Bash"`, `tool_input: { command: "echo hello_2c_test > /tmp/<TMP>/shell_test.txt", description: "..." }`. |
| **1b. Codex `PermissionRequest` — `apply_patch` / file edits** | Expected possible `apply_patch` approval payload; shape unverified (§8.1). | **Partial match — NEEDS DESIGN UPDATE (Phase 2).** `apply_patch` fires `PermissionRequest` with `tool_name: "apply_patch"` and **also stores the raw patch body under `tool_input.command`** (no `description`). | Under `-a on-request -s read-only`, editing `sample.txt` fired `PermissionRequest` with `tool_name: "apply_patch"`, `tool_input: { command: "*** Begin Patch\n*** Update File: sample.txt\n..." }`, followed after Allow by `PostToolUse` (`tool_name: "apply_patch"`, `tool_target_is_remote: false`). Phase 2 enrichment MUST strictly gate on `tool_name === "Bash"`. |
| **1c. Codex process ancestry (embedded vs default daemon) & `SessionStart` timing** | Embedded (`--no-daemon`) hooks should include pane foreground `codex` PID in `ancestors`; default daemon (`daemon_auto_start = true`) hooks should run under `codex app-server --managed-daemon` without pane PID and with stale pane env (§1, §4.1.3). | **Match on ancestry; nuance on `SessionStart` — NEEDS DESIGN UPDATE (Phase 0/1a).** Ancestry & stale-env risk live-confirmed; however, `SessionStart` fires **lazily on first prompt submission**, not at idle TUI startup. | Embedded (`--no-daemon`): `ancestors` = `[hook -> codex --no-daemon (pane fg PID) -> -zsh -> tmux -> launchd]`, `TMUX_PANE="%0"`. Default daemon (no `--no-daemon`, no `-c`): `ancestors` = `[hook -> codex app-server ... --managed-daemon -> codex app-server daemon pid-update-loop -> launchd]` — foreground `codex` PID absent, `TMUX_PANE` absent, and hook inherited a **stale foreign `HC_TERMINAL_ID`** from whichever pane started the daemon. In both modes `SessionStart` fired ~40–60 ms before `UserPromptSubmit`. |
| **2. Codex `async: true` per-event behavior** | Binary string `"running async ... hook synchronously in ..."` suggested some events might downgrade `async: true` to sync or emit noisy TUI completion banners (§4.1.3, §8.2). | **Differs — NEEDS DESIGN UPDATE (Phase 1a).** All 5 events (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `Stop`, `Interrupt`) ran **truly asynchronously** with zero sync-downgrade warnings and zero TUI completion banners — **but `async: true` `Interrupt` hooks are hard-killed via `SIGKILL` after ~900–1000 ms**. | With 2.5 s hook sleep (and 5 s on `UserPromptSubmit`), `logs_2.sqlite` had zero `"running async ... synchronously"` entries and TUI captures showed zero banners. LLM sampling started while `UserPromptSubmit` was still sleeping; `PostToolUse` started 2.3 s before `PermissionRequest` finished; `Stop` started 842 ms before `PostToolUse` finished and TUI returned idle 2.55 s before `Stop` ended. On `Interrupt`, TUI returned idle immediately, but a 200 ms heartbeat probe with `SIGTERM`/`SIGINT`/`SIGHUP`/`SIGPIPE` handlers logged ticks at `+240`, `+441`, `+650`, `+855 ms` and vanished without catching a signal (`SIGKILL` cap ~1 s). |
| **3. Codex `PostToolUse` on denied or failed tools** | No `PostToolUseFailure` exists; unverified whether denied or failed tools fire `PostToolUse` or wait for `Stop` / `Interrupt` (§4.1.2, §8.3). | **Clarified — NEEDS DESIGN UPDATE (Phase 1a/2).** **Failed** approved `Bash` runs (non-zero exit) and sandbox-rejected `Bash` runs **do** fire `PostToolUse` immediately. **Denied** `PermissionRequest` **never** fires `PostToolUse`: TUI Deny emits `Interrupt` (no `Stop`), while hook-level Deny emits `Stop` (no `Interrupt`). | Approved `sh -c 'echo fail_2c; exit 7'` fired `PostToolUse` (`tool_response: "fail_2c\n"`, plain string without exit-code wrapper) → `Stop`. Sandbox-rejected `Bash` fired `PostToolUse` (`tool_response: "zsh:1: operation not permitted: ...\n"`). TUI Deny (`Esc` / option 3) emitted `UserPromptSubmit` → `PermissionRequest` → `Interrupt` only. Hook Deny (`behavior: "deny"`) emitted `UserPromptSubmit` → `PermissionRequest` → `Stop` only (`• Blocked by hook`). Thus `Interrupt` is required to prune TUI-denied permissions immediately. |
| **4. Codex `~/.codex/hooks.json` trust gate & `/hooks` UX** | New/modified user-global hooks should be blocked until user trusts them via `/hooks`, writing `[hooks.state].*.trusted_hash` (§4.1.3, §8.4). | **Match — exact UX captured (NEEDS DESIGN UPDATE for Phase 1a docs).** Blocking `Hooks need review` modal appears immediately on startup; choosing `3` / `Esc` leaves hooks silently inactive (no persistent banner). `/hooks` → `t` trusts all immediately; editing any handler property invalidates its hash (`Modified since last trusted`). | Startup modal: `Hooks need review / N hooks are new or changed. / 1. Review hooks / 2. Trust all and continue / 3. Continue without trusting (hooks won't run)`. Zero hooks fired while untrusted. `/hooks` shows `Event \| Installed \| Active \| Review \| Description` (`t trust all · enter review · esc close`; `Enter` opens per-event detail with `Source: User config - ~/.codex/hooks.json`, `Mode: Sync\|Async`, `Timeout: 600s`, `Trust: New hook - review required`). Pressing `t` writes `[hooks.state."<HOME>/.codex/hooks.json:<snake_event>:<group>:<idx>"].trusted_hash = "sha256:..."` to `~/.codex/config.toml`; adding `"async": true` to 5 hooks invalidated only those 5 hashes while keeping `SessionStart` active. |
| **5a. `agy 1.5.30` Phase 0 hooks: schema, firing, ancestry, subagents & cancel** | Phase 0 flat-array schema should fire `SessionStart`, `PreInvocation` (`invocationNum === 0`, `rootConversationId`), and `Stop` (`terminationReason` incl. `USER_CANCELED`); `ancestors` should contain foreground `agy` PID; subagents should have `rootConversationId !== conversationId` (§5.1, §6.2, §8.5). | **Partial match — 3 NEEDS DESIGN UPDATE items (Phase 0/1b).** Schema, firing (both `~/.gemini/config/hooks.json` and `<ws>/.agents/hooks.json`), `ancestors` (`ppid === pane_pid` + `TMUX_PANE`), `invocationNum` (`0 → 1`), and subagent `rootConversationId !== conversationId` all confirmed. **Discrepancies**: (1) `SessionStart` fires on first prompt, not idle launch; (2) **subagents fire `Stop` with `fullyIdle: true`**; (3) **main emits `Stop` (`NO_TOOL_CALL`, `fullyIdle: false`) mid-turn while waiting for a running subagent**; (4) **pressing `Esc` in interactive TUI does NOT fire `Stop` (`USER_CANCELED` never emitted)**. | Subagent turn (9 events; main `a78e...`, subagent `e0b4...`): `#5–6` main `PreInvocation(0, 1)` → `#7–8` subagent `SessionStart` + `PreInvocation(0)` (`conv !== root`) → `#9` main `Stop(NO_TOOL_CALL, fullyIdle=false)` while subagent still active → `#10` subagent `PreInvocation(1)` → `#11` main `PreInvocation(0)` → `#12` subagent `Stop(NO_TOOL_CALL, fullyIdle=true, conv !== root)` → `#13` main `Stop(NO_TOOL_CALL, fullyIdle=true)`. Cancel turn: `PreInvocation(0)` fired (#14), pressed `Esc` → TUI showed `Interrupted · What should Antigravity CLI do instead?`, `statusLine` went `working → idle`, zero `Stop` event emitted. `ancestors`: `[hook -> agy (pane_pid) -> tmux]`. |
| **5b. `agy 1.5.30` synchronous hook latency (`< 10 ms` target)** | Synchronous hook execution should stay `< 10 ms` (§6.3 Phase 1b, §8.5). | **Does not match with `python3` — NEEDS DESIGN UPDATE (Phase 0/1b).** `< 10 ms` is only met by pure POSIX `sh` fast-exit (~8.8–9.7 ms median); spawning `python3` on macOS costs ~28 ms median even on immediate exit and ~50 ms for full `ps` + atomic write. | Benchmarked via `sh -c <hook>` (N = 25, real `agy 1.5.30` stdin JSON on macOS): pure `sh` fast-exit (`inv=1`) **8.19 / 9.65 / 11.40 / 11.99 ms** (min/med/p95/max; `8.82 ms` med variant); `sh` + `python3` fast-exit **26.44 / 27.96 / 30.22 / 30.63 ms**; `sh` + `python3` full (3 `ps` hops + atomic write) **47.96 / 49.73 / 52.87 / 53.77 ms**; pure `sh` full (2 `ps` hops + atomic write) **19.38 / 20.71 / 24.15 / 24.23 ms**. Live back-to-back `SessionStart → PreInvocation(0)` wall-clock gap: **45–49 ms**. |
| **6. `agy 1.5.30` custom `statusLine` stdin payload** | Expected `StatusLineData` with `conversation_id`, `agent_state`, `tool_confirmation_pending`, `quota` (`remaining_amount`, `remaining_fraction`), `context_window`, `subagents` (§5.2, §8.6). | **Mostly match (2 caveats for Stage 3+).** All key fields populated (20 top-level keys) at event-driven ~300 ms throttled cadence via `--settings` (`{"statusLine": {"type": "command", "command": "...", "stack_with_default": true}}`). `remaining_amount` is absent (`remaining_fraction`, `reset_time`, `reset_in_seconds` present). | Captured 43 payloads across startup + 3 turns (`ppid === pane_pid`, `TMUX_PANE` inherited). Observed `conversation_id`/`session_id` (`""` pre-prompt → UUID), `agent_state` (`"authenticating"`, `"idle"`, `"working"`, `"tool_use"`), `tool_confirmation_pending: true` (omitted when false) during shell approval dialog, live `quota` buckets (`3p-5h`, `3p-weekly`, `gemini-5h`, `gemini-weekly`), `context_window`, `subagents: [{name, role, model, status}]`. **Caveats**: (1) `transcript_path` has a path bug (`~/.gemini/antigravity/brain/.../transcript.jsonl`, missing `-cli`, nonexistent on disk, whereas hooks emit real `antigravity-cli/.../transcript_full.jsonl`); (2) `agent_state` drops to `"idle"` during subagent wait even while `subagents[0].status === "running"`. |

#### Summary of `NEEDS DESIGN UPDATE` Items Before Implementing Phases 0, 1a, 1b, and 2

1. **Phase 0 & 1b (`agy` sync latency)**: Pure POSIX `sh` must handle `PreInvocation` (`invocationNum > 0`) and subagent fast-exits *before* spawning `python3` (~9 ms vs ~28 ms on macOS), and turn-boundary sync hook budgets should be revised from `< 10 ms` to ~20 ms (pure `sh`) or ~50 ms (`python3`).
2. **Phase 0 & 1a (Lazy `SessionStart`)**: Both `codex 0.177.3` and `agy 1.5.30` fire `SessionStart` on first prompt submission rather than idle TUI launch.
3. **Phase 1a (`codex` `Interrupt` `async: true` ~1 s `SIGKILL` cap)**: Keep the Codex hook script fast (well under 1 s) and strictly atomic (`mkstemp` + `os.replace`) so mid-flight `SIGKILL` cannot corrupt event files.
4. **Phase 1a & 2 (`codex` denied `PermissionRequest` never fires `PostToolUse`)**: TUI Deny emits `Interrupt` (no `Stop`) and hook Deny emits `Stop` (no `Interrupt`); `Interrupt` is therefore mandatory in Codex's hook set to clear TUI-denied pending permissions immediately.
5. **Phase 1a (`codex` hook trust & upgrade re-trust docs)**: Document the immediate `Hooks need review` startup modal, `/hooks` → `t` → `Esc`, and that hook upgrades changing command/flags trigger `Modified since last trusted` in `USAGE.md` and `TROUBLESHOOTING.md`.
6. **Phase 1b (`agy` subagent `Stop` guard)**: Enforce `rootConversationId && rootConversationId !== conversationId` on `Stop` as well as `SessionStart` / `PreInvocation`.
7. **Phase 1b (`agy` mid-turn main `Stop` with `fullyIdle: false`)**: Ignore `agy` `Stop` events when `fullyIdle === false` so waiting on a subagent does not falsely mark the pane idle.
8. **Phase 1b (`agy` interactive `Esc` cancel gap)**: `Esc` in interactive TUI does not emit `Stop` (`USER_CANCELED`); Phase 1b shadow comparison cannot expect hook-driven `Interrupt` events on `agy` TUI cancel.
9. **Phase 2 (`codex` `apply_patch` shares `tool_input.command`)**: `createCodexHookApprovalDetailSource` MUST gate strictly on `tool_name === "Bash"` and `typeof tool_input?.command === "string"` (and match without `tool_use_id`), never inferring a shell command from `tool_input.command` alone.

---

## 9. Evidence & Authoritative Sources

### 9.1 Local CLI & Binary Evidence (Read-Only, Zero LLM Tokens)
- `codex --version` → `codex-cli 0.177.3` (`/opt/homebrew/Caskroom/codex/0.177.3/bin/codex`)
- `codex features list` → confirmed `hooks: stable (true)`, `daemon_auto_start: stable (true)`, `guardian_approval: stable (true)`, `write_stdin_approval: stable (true)`, `tui_extensions_statusline: experimental (false)`.
- `codex app-server generate-json-schema --out <scratch>` → confirmed `v2/HooksListResponse.json` (`HookEventName` 14-event enum, `HookExecutionMode`, `HookTrustStatus`), `v2/ThreadStatusChangedNotification.json`, `v2/HookStartedNotification.json`, `v2/HookCompletedNotification.json`, `CommandExecutionRequestApproval{Params,Response}.json`.
- Embedded draft-07 JSON schemas inside `codex 0.177.3` binary (23 schemas) → confirmed exact stdin/stdout contracts for `session-start`, `session-end`, `user-prompt-submit`, `pre-tool-use`, `permission-request`, `post-tool-use`, `pre-compact`, `post-compact`, `subagent-start`, `subagent-stop`, `stop`, and `interrupt`, plus runtime rejection strings for unsupported `PreToolUse` / `PermissionRequest` fields and `[hooks.state].*.trusted_hash`.
- `agy --version` → `1.5.30` (`/opt/homebrew/bin/agy`)
- `agy changelog` → verified exact version milestones (`1.0.6`, `1.0.8`, `1.1.1`, `1.1.10`, `1.4.0`, `1.5.4`, `1.5.6`, `1.5.14`, `1.5.22`, `1.5.25`, `1.5.28`, `1.5.30`).
- Embedded `# Lifecycle Hooks (hooks.json)` documentation in `agy 1.5.30` binary → confirmed exact 6 events, flat vs matcher-grouped structure, camelCase protojson I/O contracts, synchronous-only execution, and fail-open user-hook error handling.
- `agy plugin validate <scratch-dir> --strict --json` → proved that `{ "paseo-mux-tmux": { "event": "PreInvocation", "command": "./scripts/noop.sh" } }` fails strict validation with `unknown event "event"` / `unknown event "command"`, while `{ "paseo-mux-tmux": { "PreInvocation": [{ "type": "command", "command": "./scripts/noop.sh" }] } }` passes with exit code `0`.
- `claude --version` → `2.1.332 (Claude Code)` (`/opt/homebrew/Caskroom/claude-code/2.1.332/claude`).
- `pi --version` → `1.10.0` (`@earendil-works/pi-coding-agent` `dist/core/extensions/types.d.ts` inspected for exact `pi.on(...)` event list and `OSC 7501` `blockedKind`).

### 9.2 Official Documentation URLs
- **OpenAI Codex CLI**:
  - Hooks: `https://developers.openai.com/codex/hooks`
  - App Server protocol: `https://developers.openai.com/codex/app-server`
  - Advanced configuration (`config.toml`, `notify`): `https://developers.openai.com/codex/config-advanced`
  - Repository: `https://github.com/openai/codex`
- **Google Antigravity CLI (`agy`)**:
  - Documentation portal: `https://antigravity.google/docs` (embedded CLI Hooks Guide verified directly in `agy 1.5.30`)
- **Anthropic Claude Code**:
  - Hooks reference: `https://code.claude.com/docs/en/hooks` (also `https://docs.anthropic.com/en/docs/claude-code/hooks`)
  - Version floors verified in `plugin/scripts/install-tmux-hooks.mjs` against `anthropics/claude-code` `CHANGELOG.md`.

### 9.3 Inspected `paseo-mux` Files
- `docs/ARCHITECTURE.md`
- `plugin/scripts/install-tmux-hooks.mjs`
- `plugin/scripts/uninstall-hooks.mjs`
- `plugin/server/uninstall-cleanup-core.mjs`
- `plugin/server/uninstall-cleanup.ts`
- `plugin/shared/persisted-names.ts`
- `plugin/server/backend/hook-events.ts`
- `plugin/server/backend/session-ref.ts`
- `plugin/server/tmux/hook-shadow.ts`
- `plugin/server/tmux/snapshot.ts`
- `plugin/server/harness/types.ts`
- `plugin/server/harness/tui-approvals.ts`
- `plugin/server/harness/claude/adapter.ts` & `plugin/server/harness/claude/hook-approval-detail.ts`
- `plugin/server/harness/codex/adapter.ts`, `plugin/server/harness/codex/paths.ts`, & `plugin/server/harness/codex/session-prediction.ts`
- `plugin/server/harness/agy/adapter.ts` & `plugin/server/harness/agy/paths.ts`
- `plugin/server/harness/pi/adapter.ts` & `plugin/harness-extension/pi.ts`
- `plugin/test/core-is-neutral.test.ts` & `plugin/test/no-network.test.ts`
