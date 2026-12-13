# Design: Claude Code Approvals via Synchronous `PermissionRequest` Hook Decision

Status: **Stage 2 Prep (Design & Verification)** — awaiting maintainer sign-off before implementation and before any `AGENTS.md` change.

## 1. Motivation & Context

Today, `paseo-mux` approves Claude Code tool calls on local panes by reading the terminal screen (`pane.read`), parsing the rendered TUI dialog (`server/harness/tui-approvals.ts`), and sending `enter` / `esc` via `pane.guarded_send_keys` pinned to the live `approval_dialog` screen hash and foreground PID. Optional async lifecycle hooks (`scripts/install-tmux-hooks.mjs --optional`) enrich truncated `Bash` cards with the full sanitized command (`server/harness/claude/hook-approval-detail.ts`), but **never** make approval decisions or relax cut-off/truncation Allow refusal.

That screen-keystroke design is safe and harness-neutral, but has structural limits for Claude Code:

1. **Multi-option / cursor fragility**: If the user moves the TUI cursor off a one-time `Yes`, or if a terminal resize/spinner redraw shifts the dialog, `guarded_send_keys` rightly refuses.
2. **Cut-off / narrow terminals**: Long commands or diffs whose top frame scrolls off-screen (`screen_cutoff`) cannot be allowed from Paseo even when the hook captured the full `tool_input`.
3. **Structured tool coverage**: Non-`Bash` tools (file edits, MCP tools, `WebFetch`) and subagent permission prompts must be inferred from arbitrary TUI layout text rather than structured `{ tool_name, tool_input }`.

Claude Code supports returning a structured JSON decision directly from a synchronous `PermissionRequest` hook (`hookSpecificOutput.decision`). This document verifies Claude Code's `PermissionRequest` behavior, specifies a fail-closed, local-only Unix domain socket architecture that keeps the existing TUI screen-keystroke path as a complete fallback, defines the Stage 2e UI indicators (`via hook` vs `via screen`), proposes the exact `AGENTS.md` and `docs/ARCHITECTURE.md` updates, and splits implementation into small, testable PRs.

---

## 2. Verification of Claude Code `PermissionRequest` Behavior (Questions 1–5)

### Methodology & Evidence Boundaries

All verification below spent **zero LLM tokens** and made **zero vendor API calls**:

- **Official documentation & changelogs**: `https://code.claude.com/docs/en/hooks`, `https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md`, and public Claude Code GitHub issues.
- **Local CLI static inspection (read-only, offline)**: Inspected the locally installed Claude Code binary at `/opt/homebrew/Caskroom/claude-code/2.1.332/claude` (`claude --version` → `2.1.332 (Claude Code)`), matching `claudeAdapter.cliVersion.verifiedBaseline` in `plugin/server/harness/claude/adapter.ts`. No `claude` session or model invocation was executed.

Each question explicitly separates **Confirmed from docs / local CLI `2.1.332`** from **Unverified (needs real-CLI token-spending test)**.

---

### Q1: Concurrent Terminal Dialog, Terminal-User Response, and Running Hook Fate

**Confirmed from local `claude 2.1.332` binary and public Claude Code behavior:**

Claude Code `2.1.332` has **two distinct execution paths** for `PermissionRequest` hooks, controlled by `awaitAutomatedChecksBeforeDialog`:

1. **Main interactive session (`awaitAutomatedChecksBeforeDialog` is falsy):**
   - In the interactive permission dialog orchestrator (`to()` → `ht()` + `wo()`), Claude Code launches `r.runHooks(...)` in an **unawaited async IIFE concurrently** with `wo()`, which immediately mounts the terminal permission dialog.
   - Both the terminal dialog and the synchronous `PermissionRequest` hook race on a single one-shot latch (`wts()` exposing `claim()`, `isResolved()`, `resolve()`): **first answer wins**.
   - **A terminal user can answer immediately in the terminal** while the hook is still running — the hook does **not** lock out the terminal user on the main thread.
   - **Fate of the running hook process when the terminal user answers first:**
     - `r.runHooks(...)` passes the **turn-level** `toolUseContext.abortController.signal` into `executePermissionRequestHooks` (`vdt()`), *not* a per-dialog `AbortController`.
     - When the terminal user **Allows** in the terminal (or denies with custom feedback that continues the turn), `Ro()` runs `notifyBridgeAndTeardown()` (cleaning up IDE diff tabs, bridge relays, and channel listeners) **without aborting `toolUseContext.abortController`**. Consequently, **Claude Code does NOT send `SIGTERM`/`SIGKILL` to the still-running `PermissionRequest` hook process**; the hook keeps running until it exits or hits its timeout, at which point `if (!H || !_()) return;` silently discards its late output.
     - When the terminal user **Denies/Cancels** without feedback on the main thread, `cancelAndAbort()` aborts `toolUseContext.abortController`, which *does* abort the hook's signal and kills the subprocess.
2. **Subagents / coordinator / background paths (`awaitAutomatedChecksBeforeDialog === true`):**
   - Before mounting any terminal dialog, Claude Code runs `await JZo(...)` (which awaits `r.runHooks(...)`). If the hook returns a decision, the terminal dialog is never shown; if the hook returns no decision (empty stdout) or times out, Claude proceeds to display the interactive dialog (or fails closed in headless contexts).
   - **In this path, a waiting hook DOES delay the terminal dialog** until it finishes or times out.

**Design consequences of Q1:**
- Because Claude Code does **not** kill the hook when a main-thread terminal user clicks Allow, the plugin **must actively cancel** the waiting hook over the Unix socket (`{ action: "cancelled" }` + socket close) as soon as external resolution is detected (`PostToolUse` / `PostToolUseFailure` / `Stop` / `Interrupt`, backend status leaving `blocked`, or screen change), preventing orphaned sleeping hook processes from piling up.
- Because `awaitAutomatedChecksBeforeDialog === true` holds back subagent dialogs while the hook runs, the hook must **never wait** unless an active Paseo responder is reachable, and must use a short bounded wait timeout (with an optional stricter cap for subagents).
- Because main-thread sessions render the terminal dialog simultaneously, the plugin must **suppress duplicate TUI screen-parsed cards** while an active main-thread hook card is live, then seamlessly fall back to the TUI card if the hook falls back/times out.

---

### Q2: Hook Timeout (Default, Per-Hook `timeout`, and Timeout Behavior)

**Confirmed from `code.claude.com/docs/en/hooks` and local `claude 2.1.332` binary:**

- **Default timeout**: **`600` seconds (10 minutes)** for `command`, `http`, and `mcp_tool` hooks (`var im = 600000` ms in `claude 2.1.332`). *(Prompt hooks default to 30 s; agent hooks default to 60 s; historical older Claude Code releases defaulted command hooks to 60 s.)*
- **Configurable per hook**: **Yes.** Each command hook object in `settings.json` accepts `"timeout": <positive integer seconds>` (converted internally via `hook.timeout * 1000` ms; schema in `2.1.332`: `timeout: z.number().positive().optional().describe("Timeout in seconds for this specific command")`).
- **Behavior when a hook times out**:
  - Claude Code aborts the hook's `AbortSignal`, kills the subprocess (`_i.kill()`), and yields `{ outcome: "cancelled", message: hook_cancelled(timedOut: true) }` with **no `permissionRequestResult`** (unless `onFailure: "block"` is explicitly configured, which `paseo-mux` will **not** set).
  - `runHooks()` sees no `permissionRequestResult` and returns `null`, falling back cleanly to the normal interactive terminal dialog.
  - However, hitting Claude's own timeout emits a `hook_cancelled` / timeout diagnostic message in Claude's UI.

**Design consequence of Q2:**
- Explicitly configure `"timeout"` on the managed `PermissionRequest` entry in `~/.claude/settings.json` (e.g. `150` seconds, safely above the maximum configurable wait timeout of `120` s, and immune to older 60 s defaults).
- Enforce a strictly shorter internal wait deadline inside both the plugin broker (default `30` s) and the Python hook script (`serverWait + 5 s`, hard-capped below Claude's `timeout`), so normal timeouts exit with **exit code `0` and empty stdout** (`outcome: "success"`, zero Claude timeout banners).

---

### Q3: Subagent `PermissionRequest` Hooks & Distinguishing Fields

**Confirmed from `code.claude.com/docs/en/hooks` and local `claude 2.1.332` binary (`D()` & `gK` Zod schemas):**

- **Yes**, subagent tool calls that require permission trigger `PermissionRequest`.
- **Exact stdin JSON payload fields verified in `claude 2.1.332`:**
  - **Common hook envelope (`D()`):**
    - `session_id` (`string`, required)
    - `transcript_path` (`string`, required)
    - `cwd` (`string`, required)
    - `prompt_id` (`string`, optional)
    - `permission_mode` (`string`, optional)
    - `agent_id` (`string`, optional) — **canonical subagent discriminator** (introduced in `v2.1.69`). Schema description in `2.1.332`: *"Present only when the hook fires from within a subagent (e.g., a tool called by an AgentTool worker). Absent for the main thread, even in `--agent` sessions. Use this field (not `agent_type`) to distinguish subagent calls from main-thread calls."*
    - `agent_type` (`string`, optional) — present alongside `agent_id` in subagents, or on the main thread when launched with `--agent` (without `agent_id`).
    - `effort` (`{ level: string }`, optional)
  - **`PermissionRequest`-specific fields (`gK`):**
    - `hook_event_name`: `"PermissionRequest"`
    - `tool_name` (`string`)
    - `tool_input` (`unknown` / object)
    - `permission_suggestions` (`array`, optional)
    - `mcp_server` (`object`, optional)
    - `tool_kind` (`"mcp_skill"`, optional) and `mcp_skill` (`object`, optional)
- **Important schema finding — NO `tool_use_id`**: Unlike `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, and `PermissionDenied`, the `PermissionRequest` stdin schema (`gK`) does **not** include `tool_use_id`.
- **Design consequence of Q3**:
  - Distinguish subagent requests strictly by non-empty `agent_id` (displaying `agent_type` as optional UI context only).
  - Mint a fresh server-generated opaque `requestId` per incoming socket connection (`hook-approval:<uuid>`).
  - Correlate external resolution (`PostToolUse` / `PostToolUseFailure` / `Stop` / `Interrupt`) using `(paneId, sessionId, agentId ?? "", toolName, ts)` FIFO matching, mirroring `listPendingHookPermissions` in `plugin/server/backend/hook-events.ts`.

---

### Q4: Exit `0` with No Output (Empty Stdout)

**Confirmed from `code.claude.com/docs/en/hooks` and local `claude 2.1.332` binary:**

- Exiting with status `0` and empty stdout (`""`) parses to `{ json: undefined, plainText: "", validationError: undefined }` with `outcome: "success"` and no `permissionRequestResult`.
- `runHooks()` yields `null`. Claude Code treats this as **"no decision / abstain"** — **never** default-allow, **never** default-deny, and **no** UI error banner:
  - In main interactive sessions, the already-displayed terminal dialog stays live.
  - In `awaitAutomatedChecksBeforeDialog` sessions (subagents/coordinator), Claude immediately displays the normal interactive terminal dialog.
- **Never use non-zero exit codes for fallback**: Non-zero exits emit `hook_non_blocking_error` diagnostics in Claude's UI (and block if `onFailure: "block"` or restricted personal-config policies are active). Every fail-closed fallback in our hook **must** exit `0` with zero bytes written to stdout and stderr.
- **Interactive tool guard confirmed in `2.1.332`**: Inside `r.runHooks(...)`, Claude Code itself rejects `behavior: "allow"` without `updatedInput` when `tool.requiresUserInteraction?.()` is true (`AskUserQuestion`, `ExitPlanMode`, onboarding/plugin/task prompts, etc.), returning `null`. Our hook and server explicitly bypass these tools immediately so they never stall waiting on a socket.

---

### Q5: Minimum Claude Code Version & Relevant Milestones

**Confirmed from `plugin/scripts/install-tmux-hooks.mjs`, Claude Code changelogs, and docs:**

| Claude Code Version | Milestone Relevant to `PermissionRequest` Decisions |
|---|---|
| `1.0.62` | `SessionStart` hook introduced (always registered synchronously by `install-tmux-hooks.mjs`). |
| **`2.0.45`** (Nov 18, 2025) | **`PermissionRequest` hook event introduced**, with synchronous `hookSpecificOutput.decision` (`{ behavior: "allow" \| "deny", ... }`) support from initial release. |
| `~2.1.0` | `async: true` hook flag and `PostToolUseFailure` introduced. |
| `2.1.69` | `agent_id` and `agent_type` added to common hook stdin payload. |
| `2.1.72` | Fixed stdin delivery for `async: true` hooks. |
| **`2.1.75`** | Suppressed noisy async hook completion messages by default — **current `paseo-mux` lifecycle hook version floor** (`CLAUDE_LIFECYCLE_HOOK_SPECS`). |
| `2.1.78` | `StopFailure` hook event introduced. |
| `2.1.288` | Patched fail-open edge cases in `PreToolUse` / `PermissionRequest` rule validation. |
| `2.1.295` | `onFailure: "block"` added for command/HTTP hooks. |
| `2.1.300` | Strict `updatedInput` schema validation (drops unknown keys; denies invalid shapes). |
| `2.1.332` | Locally inspected binary (`claudeAdapter.cliVersion.verifiedBaseline`). |
| `2.1.335` | `Interrupt` hook event introduced. |

- **Recommended minimum version gate**: **`>= 2.1.75`** (same floor as the existing lifecycle hooks). Although `2.0.45` introduced `PermissionRequest` decisions, gating at `>= 2.1.75` guarantees that:
  1. `agent_id` / `agent_type` (`>= 2.1.69`) are present for subagent disambiguation.
  2. Companion async `PostToolUse`, `PostToolUseFailure`, and `Stop` hooks (`>= 2.1.75`) are also installed so the plugin can promptly cancel waiting hooks when the terminal user answers first.
  3. Unknown or unparsable `claude --version` **fails closed** to `SessionStart` only (never registering `PermissionRequest` or any lifecycle hook, avoiding Claude's startup Settings Warning menu).

---

### Summary Table: Verified vs. Verification Requiring Maintainer Approval (Spends Tokens)

| Question | Confirmed Offline (Docs + Local `claude 2.1.332` Binary) | Needs Real-CLI Token-Spending Verification (Requires Maintainer Approval) |
|---|---|---|
| **Q1** (Concurrent dialog & orphan hook) | Main session races hook & terminal dialog concurrently (first answer wins); terminal Allow does NOT kill the hook process; terminal Esc/Cancel aborts turn signal. Subagents (`awaitAutomatedChecksBeforeDialog`) await hook before showing dialog. | Live PTY check: verify clean terminal redraw when fast hook returns `allow`/`deny` (no leftover ANSI/cursor corruption), verify exact terminal Allow vs Esc behavior in a real tmux pane, and observe live subagent wait behavior. |
| **Q2** (Timeout) | Default command hook timeout is `600` s (`im = 600000` ms); per-hook `timeout` (seconds) supported; timeout kills subprocess and falls back to dialog with a `hook_cancelled` notice. | Live check that exiting `0` with empty stdout before `timeout` produces zero Claude UI warnings, and spot-check if any older version (`2.1.75`–`2.1.287`) differs. |
| **Q3** (Subagents) | Subagents fire `PermissionRequest` with `agent_id` (canonical discriminator) + `agent_type`; `tool_use_id` is absent from `PermissionRequest` stdin schema. | Live check of a real subagent tool call in an interactive session to confirm `PermissionRequest` fires (public GitHub issues report some multi-agent/teammate paths occasionally bypass `PermissionRequest`, which safely falls back to TUI). |
| **Q4** (Empty stdout / exit 0) | Exit `0` + empty stdout yields `outcome: "success"` with no `permissionRequestResult` → clean abstain & fallback to terminal dialog with zero warnings. `requiresUserInteraction()` tools ignore `allow` without `updatedInput`. | Live check of empty-stdout exit `0` fallback across `Bash`, `Edit`, `AskUserQuestion`, and `ExitPlanMode` confirming zero spurious notices. |
| **Q5** (Min version) | `PermissionRequest` + `decision` added in `2.0.45`; `agent_id` in `2.1.69`; quiet async hooks in `2.1.75`; fail-safe validation fixes in `2.1.288`; local binary verified at `2.1.332`. | Testing on an older pinned Claude CLI if maintainer wishes to support `< 2.1.332` below `2.1.288` with live canary assurance. |

---

## 3. Architecture & Detailed Design (Requirements 1–9)

### High-Level Data Flow

```
Claude Code (local pane: tmux / herdr-core / Rex)
  │  (1) Tool requires approval → spawns synchronous PermissionRequest hook
  ▼
paseo-mux-tmux-session.sh (Python 3 helper)
  │  (2) Fast local filters: HERDR_ENV!=1, valid local pane env, non-empty session_id,
  │      tool NOT in interactive/updatedInput bypass list, tool_input <= 8 KiB
  │  (3) Collects parent PID chain (`ancestors`) + start timestamp (`ts_ms`)
  │  (4) Verifies private 0700 dir + 0600 Unix socket, connects (<= 500 ms connect timeout)
  │      sends NDJSON request line → awaits NDJSON reply line (<= maxWait + 5 s)
  ▼
Local Unix Socket (`<stateBase>/hook/s` or short `/tmp/pmx-hk-<uid>-<h8>/s`, 0600 in 0700 dir)
  ▼
HookDecisionServer (server/hook-decision-server.ts, agent-neutral core)
  │  (5) Dispatches to registered harness validator (server/harness/claude/hook-approval-decision.ts)
  │  (6) Validates: local pane, active connected bound Paseo session, bound session_id,
  │      tool allowlist/denylist, live pane.process_info foreground PID ancestry,
  │      live processInstanceId(pid, { fresh: true }) (PID + start time), ts > processStartMs
  │  (7) Any check fails or no active bound chat → immediately replies {"action":"fallback"}
  │  (8) Otherwise registers unique requestId in HookDecisionBroker, calls ApprovalController.wake()
  ▼
ApprovalController (server/approvals.ts) ──▶ Paseo `session.permission` card ("via hook")
  │                                            (suppresses duplicate TUI card while main hook waits)
  ├── User taps "Allow once" ──▶ live re-check (still waiting, fresh processInstanceId unchanged,
  │                              not truncated, no PostToolUse/Stop) ──▶ sends {"action":"allow"}
  │                              ──▶ hook prints {"hookSpecificOutput":{"hookEventName":"PermissionRequest",
  │                                  "decision":{"behavior":"allow"}}} & exits 0
  ├── User taps "Deny"       ──▶ sends {"action":"deny","message":"...","interrupt":false}
  │                              ──▶ hook prints {"hookSpecificOutput":{...,"decision":{"behavior":"deny",...}}} & exits 0
  ├── Terminal user answers  ──▶ broker detects via PostToolUse/Stop/status/screen → sends {"action":"cancelled"}
  │   (main thread race)         & closes socket → hook exits 0 silently (no stale perm file), card withdrawn
  └── Wait timeout / error   ──▶ broker sends {"action":"fallback"} & closes socket, records explicit timeout
      / plugin shutdown          handoff outcome & wakes ApprovalController → hook writes legacy perm event file
                                 & exits 0 silently → Claude keeps/shows terminal dialog → existing TUI flow
```

### Module Boundaries & Hard Constraints Compliance

Every hard constraint in `AGENTS.md` is respected:

| Constraint | How This Design Complies |
|---|---|
| **No network requests** (`test/no-network.test.ts`) | Uses local `node:net` Unix domain socket (`listen({ path })`) ONLY. Zero TCP/HTTP/DNS/`fetch`. `server/hook-decision-server.ts` is added to `NET_ALLOWED` in `test/no-network.test.ts` with a `{ path }` object literal. |
| **Neutral core** (`test/core-is-neutral.test.ts`) | `server/hook-decision-server.ts`, `server/hook-decision-broker.ts`, and `server/harness/kit/hook-text-sanitize.ts` (auto-scanned under `server/harness/kit/*.ts`) contain **zero** agent names and **zero** imports from `server/harness/{claude,codex,agy,pi}/*`. All Claude-specific payload rules (`PermissionRequest`, tool allowlist/denylist, `hookSpecificOutput`, session ID validation) live in `server/harness/claude/hook-approval-decision.ts`. |
| **Backends stay separate** | `server/backend/*`, `server/{herdr-core,rex,tmux}/*` never import `server/harness/*` or the hook decision server. |
| **Shared bundle purity** (`test/shared-bundle-purity.test.ts`) | Only pure Zod schemas, constants, and `ApprovalTransport` types go into `shared/decision.ts`, `shared/persisted-names.ts`, and `shared/settings.ts`. No `node:*` imports. |
| **File size ratchet** (`test/file-size-ratchet.json`) | `server/prompt.ts` (1143 lines), `server/harness/tui-approvals.ts` (1855 lines), and `client/settings.tsx` (1152 lines) are ratcheted and **cannot grow** (`server/approvals.ts` was already split into `approvals.ts` / `approvals-cards.ts` / `approvals-summary.ts` and stays under the 900-line limit). All new logic lives in new focused modules (`server/harness/kit/hook-text-sanitize.ts`, `server/hook-decision-server.ts`, `server/hook-decision-broker.ts`, `server/harness/claude/hook-approval-decision.ts`, and extracted settings/prompt helpers where needed); PR 1 shrinks `tui-approvals.ts` first. |
| **Plain-function client components** (`test/client-contributions.test.ts`) | `DecisionRow` stays a plain function export wrapping an internal `memo` component. |

---

### Requirement 1: Local-Only Communication & Unix Domain Socket Path

#### Socket Path Resolution & macOS 104-Byte `sun_path` Limit

macOS enforces `sizeof(sockaddr_un.sun_path) == 104` bytes (103 UTF-8 bytes + NUL); Linux enforces 108 bytes. Because `XDG_STATE_HOME` or long `$HOME` paths can exceed 103 bytes, both the plugin server (`server/hook-decision-server.ts`) and the Python hook script resolve the socket path deterministically with an explicit 100-byte UTF-8 ceiling:

1. **Explicit override (tests/sandboxes)**: `PASEO_MUX_HOOK_SOCKET` env var, if non-empty. (Must still be `<= 100` UTF-8 bytes and fail closed if not.)
2. **Primary location**: `<stateBase>/hook/s`, where `stateBase = ${XDG_STATE_HOME:-~/.local/state}/paseo-mux` (same base as `pluginStateBase()` in `server/quota.ts`), used whenever `utf8Bytes("<stateBase>/hook/s") <= 100`.
   - Typical macOS path: `/Users/alice/.local/state/paseo-mux/hook/s` = 42 bytes (well within 100 bytes).
   - Using a dedicated `hook/` subdirectory avoids breaking existing installations whose `~/.local/state/paseo-mux` parent was created at `0755` by `os.makedirs(".../paseo-mux/tmux-sessions", mode=0o700)` in `install-tmux-hooks.mjs` (which only applies `0700` to the leaf directory).
3. **Short deterministic fallback (when primary > 100 bytes)**:
   - Standardize the short fallback root strictly on **`/tmp`** (NOT `XDG_RUNTIME_DIR`): (a) `server/uninstall-cleanup-core.mjs` places `"/run"` in `FORBIDDEN_SYSTEM_SUBTREES`, so `isSafeStateDir` rejects Linux `/run/user/<uid>/...` paths on uninstall; (b) `launchd`/`systemd` daemons and interactive shell/tmux panes frequently disagree on whether `XDG_RUNTIME_DIR` is set (cf. `server/harness/pi/input.ts`). `/tmp` is consistent across daemon and panes and is already permitted under `tempRoots` in `uninstall-cleanup-core.mjs`.
   - Compute `hash8 = sha256(canonicalStateBase).hexdigest()[:8]`, where `canonicalStateBase` resolves the **deepest existing ancestor** via `realpath` and appends any non-existent trailing path segments (identical algorithm in both Node and Python), and `HookDecisionServer.start()` creates `stateBase` before computing the hash — preventing macOS `/tmp` vs `/private/tmp` divergence between Python `os.path.realpath` and Node `fs.realpathSync` when `stateBase` does not yet exist.
   - Path: `/tmp/pmx-hk-<uid>-<hash8>/s` (e.g. `/tmp/pmx-hk-501-a1b2c3d4/s` = 26 bytes). Including both `uid` and `hash8` guarantees zero collision between users or isolated E2E sandboxes.
4. **Fail closed**: If even the fallback path exceeds 100 UTF-8 bytes, the server logs a warning without starting the socket listener, and the hook exits `0` immediately (falling back to terminal TUI).

#### Directory & Socket Hardening

- **Server startup (`HookDecisionServer.start()`)**:
  - Prepares the dedicated socket directory (`<stateBase>/hook` or `/tmp/pmx-hk-<uid>-<hash8>`) mirroring `ensurePrivateDir` / `verifyPrivateDir` in `server/attachments.ts`: creates it with `mode: 0o700`, checks `lstat` is a real directory (not a symlink) owned by `process.getuid()`, and if existing permissions are broader than `0o700` (e.g. from umask or prior manual creation), runs `chmod(dirPath, 0o700)` and re-`lstat`s to confirm `(mode & 0o777) === 0o700`. Any symlink, UID mismatch, or failed `chmod` fails closed (refuses to listen).
  - If an existing entry sits at `socketPath`, inspects via `lstat`: if it is a regular file, directory, or symlink, **refuses** to unlink or bind. If it is a socket (`isSocket()`), probes with a short connect; only unlinks if `ECONNREFUSED` (stale socket from prior crash).
  - Binds via `net.createServer().listen({ path: socketPath })` and immediately calls `chmod(socketPath, 0o600)`. Because the parent directory is `0700` owned by the same UID, no other local user can traverse to the socket even in the window between `bind()` and `chmod()`.
  - On `stop()` (plugin unload, reload, or daemon exit): immediately cancels all in-flight waiting connections with `{ action: "fallback", reason: "server_stopping" }`, closes the server, and unlinks `socketPath` (verifying `lstat().isSocket()`).
- **Hook client pre-connect checks (Python)**:
  - `os.lstat(parent_dir)`: must be `S_ISDIR`, `not S_ISLNK`, `st_uid == os.getuid()`, `(st_mode & 0o077) == 0`.
  - `os.lstat(socket_path)`: must be `S_ISSOCK`, `not S_ISLNK`, `st_uid == os.getuid()`, `(st_mode & 0o077) == 0`.
  - Connects via `socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)` with `connect` timeout `0.5 s` and reads with a bounded deadline.

#### NDJSON Wire Protocol (v1)

One short-lived Unix-socket connection per `PermissionRequest` invocation; strictly one request JSON line (`\n`-terminated, capped at 32 KiB) and at most one response JSON line (`\n`-terminated, capped at 8 KiB).

**Hook → Server (single line):**
```json
{
  "v": 1,
  "nonce": "a7f3c912d84e40b1",
  "agent": "claude",
  "event": "PermissionRequest",
  "pane": { "tmux": "%7" },
  "sessionId": "550e8400-e29b-41d4-a716-446655440000",
  "ts": 1765611781234,
  "pid": 41234,
  "ancestors": [41234, 41200, 41190],
  "agentId": "subagent_abc123",
  "agentType": "general-purpose",
  "toolName": "Bash",
  "toolInput": { "command": "npm test" },
  "toolInputTruncated": false,
  "maxWaitMs": 30000
}
```
*(Fields: `pane` carries one or more validated local identifiers `{ tmux?, hc?, rex? }`; `agentId` and `agentType` are omitted for main-thread calls; `toolInput` is omitted when `toolInputTruncated: true`, along with `toolInputBytes`.)*

**Server → Hook (single line, then EOF):**

| `action` | Fields | Hook Behavior |
|---|---|---|
| `"allow"` | `v: 1, nonce, requestId` | Print `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\n` to stdout and exit `0`. (Never writes `perm` file to disk.) |
| `"deny"` | `v: 1, nonce, requestId, message?: string, interrupt?: boolean` | Print `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny", ...message?, ...interrupt?}}}\n` to stdout and exit `0`. (Never writes `perm` file to disk.) |
| `"fallback"` | `v: 1, nonce, reason: string` | Write the legacy immutable `0600` `perm` event file (for PR C enrichment & tmux shadow comparison), print **nothing** to stdout, and exit `0`. |
| `"cancelled"` | `v: 1, nonce, reason: string` | Do **not** write a stale `perm` file (request already ended externally in terminal / `PostToolUse` / `Stop`), print **nothing** to stdout, and exit `0`. |

---

### Requirement 2: Fail-Closed Fallback to Terminal (Never Default-Allow)

Every error, ambiguity, or unexpected condition results in the hook exiting **`0` with empty stdout** (and empty stderr):

| Failure / Edge Condition | Where Handled | Result |
|---|---|---|
| Socket missing (`ENOENT`) or plugin stopped (`ECONNREFUSED`) | Hook script | Write legacy `perm` file, exit `0`, empty stdout → TUI fallback. |
| Parent dir or socket fails `0700`/`0600`/UID/non-symlink check | Hook script | Write legacy `perm` file, exit `0`, empty stdout → TUI fallback. |
| Socket connect > 500 ms or write error | Hook script | Write legacy `perm` file, exit `0`, empty stdout → TUI fallback. |
| Plugin wait timeout expires | Server broker | Replies `{"action":"fallback","reason":"timeout"}` → hook writes `perm` file, exits `0`, empty stdout → TUI fallback. |
| Hook client wait deadline expires (`maxWait + 5 s`) | Hook script | Closes socket, writes `perm` file, exits `0`, empty stdout → TUI fallback. |
| Socket EOF without reply (plugin crash/reload mid-wait) | Hook script | Writes `perm` file, exits `0`, empty stdout → TUI fallback. |
| Malformed JSON, wrong `v`, mismatched `nonce`, unknown `action` | Hook script | Writes `perm` file, exits `0`, empty stdout → TUI fallback. |
| `tool_input` > 8 KiB (`toolInputTruncated: true`) or unserializable | Hook script & Server | Immediately skips socket (or replies `"fallback"`) → writes truncated `perm` marker, exits `0`, empty stdout → TUI fallback (Deny-only if screen cut off). |
| Unsupported / interactive tool (`AskUserQuestion`, `ExitPlanMode`, etc.) | Hook script & Server | Immediately skips socket (or replies `"fallback"`), exits `0`, empty stdout → terminal dialog handles it. |
| Remote pane (`remoteHostOf !== null`), missing/mismatched `session_id`, failed ancestry/`processInstanceId` check, no active bound Paseo chat | Server broker | Immediately replies `{"action":"fallback","reason":"..."}` (< 5 ms) → hook writes `perm` file (if local), exits `0`, empty stdout. |
| Plugin reload / shutdown while request is pending | Server `stop()` | Replies `{"action":"fallback","reason":"server_stopping"}` to all waiting sockets before closing → hooks exit `0` immediately; existing TUI dialogs stay live. |
| Old Claude version or `claude --version` unknown/unparsable | Installer (`install-tmux-hooks.mjs`) | Does NOT register synchronous `PermissionRequest`; stays on `SessionStart` only → legacy TUI path. |

**Invariant**: There is **no code path** in the hook script or server that emits `"allow"` without an explicit, live-verified user click on the matching `requestId`.

---

### Requirement 3: Never Lock Out the Terminal User

1. **Reachability gate before waiting**:
   - The server holds a `PermissionRequest` socket open **only** when **all** of the following are true:
     - Hook decision handling is enabled in `mux-connection` settings (`hookApprovalWaitSeconds > 0`).
     - The pane resolves to a local terminal ID (`tmux:%N`, `hc:<addr>`, `rex:block:<uuid>`).
     - `openSessions.activeForTerminal(terminalId)` contains an **active, connected, non-frozen** `MuxHarnessSession` bound to that exact `sessionId` and foreground `occupant`, with `session.approvals.enabled !== "off"`.
   - If the pane has **no active connected bound Paseo chat** (e.g., user is working purely in the terminal without opening Paseo, or the chat is frozen/disconnected/closed), the server replies `{"action":"fallback","reason":"no_active_chat"}` immediately (< 5 ms).
   - *(Note on unbound panes with notifications enabled)*: Because an unbound pane has no open `MuxHarnessSession` to emit `session.permission` to, waiting for the user to tap a push notification, open Overview, and bind a chat would delay subagent dialogs unnecessarily without an active card. Unbound panes therefore fall back immediately to the terminal dialog, where `MuxNotifier` still sends the blocked notification and the user can bind + decide via the TUI path (see Maintainer Decisions #5).

2. **Short, bounded, configurable wait timeout**:
   - New setting in `shared/settings.ts` (`mux-connection`):
     - `hookApprovalWaitSeconds`: integer, default **`30`**, allowed values **`0`** (disabled — server immediately returns `"fallback"` without editing `~/.claude/settings.json`) or **`5..120`** seconds. *(For fast deterministic daemon E2E tests, an explicit test-only env override `PASEO_MUX_HOOK_WAIT_MS` — honored only when `>= 100` ms and `<= 120_000` ms — lets tests use a short wait such as `2000` ms without loosening the user-facing setting floor.)*
   - **Subagent wait cap**: Because Claude Code awaits `PermissionRequest` hooks *before* showing the terminal dialog for subagents (`awaitAutomatedChecksBeforeDialog === true`, Q1), subagent requests (`Boolean(agentId)`) use `Math.min(configuredWaitSeconds, 15)` seconds (default `15` s) so a subagent never stalls long waiting for Paseo when the user is sitting at the terminal.
   - The hook script reads the server-negotiated `maxWaitMs` (or uses its own hard ceiling of `125` s) while `~/.claude/settings.json` sets `"timeout": 150` on `PermissionRequest`, guaranteeing clean exit-0 fallback before Claude's kill timer.

3. **Terminal-user interactivity & live external cancellation**:
   - **Main thread**: As verified in Q1, Claude Code shows the terminal dialog **simultaneously** with the running hook. A terminal user can press Enter / Esc immediately without waiting.
   - **Prompt hook cleanup**: While any hook request is waiting for a session, the broker watches three cancellation signals:
     1. Arrival of a validated `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, or `Interrupt` lifecycle event for that `(paneId, sessionId, agentId ?? "")`.
     2. Backend status leaving `blocked` (reported by `LiveSession` / backend event stream).
     3. Live 1 s screen poll while a main-thread hook card is open detecting that the terminal dialog has disappeared or changed, OR foreground PID replacement.
   - When any cancellation signal fires, the broker immediately sends `{"action":"cancelled","reason":"resolved_in_terminal"}` on the waiting socket and closes it so the Python hook process terminates cleanly (preventing orphaned processes on main-thread terminal Allows).
   - **UI hints**: Hook-backed cards show clear copy in `description` indicating the active wait window and that main-thread requests can also be answered directly in the terminal (e.g., *"Direct hook approval · one-time allow only · falls back to terminal after 30s. You can also decide in the terminal."*).

---

### Requirement 4: One-Time Allow Only, `updatedInput` Bypass, and Deny Semantics

1. **Allow payload — strictly one-time, zero mutations**:
   ```json
   {
     "hookSpecificOutput": {
       "hookEventName": "PermissionRequest",
       "decision": {
         "behavior": "allow"
       }
     }
   }
   ```
   - **NEVER** emits `updatedPermissions` (no persistent allow rules, no session allow rules, no `setMode`).
   - **NEVER** emits `updatedInput` (no argument rewriting).

2. **Tool eligibility & `updatedInput` bypass**:
   - **Explicit interactive/denylist bypass** (enforced in *both* the Python hook script for zero-latency short-circuit and the server adapter as defense in depth):
     - `AskUserQuestion`
     - `ExitPlanMode`
     - `EnterPlanMode`
     - `EnterWorktree`
     - `ExitWorktree`
     - Any request with `tool_kind === "mcp_skill"`
   - **Recommended allowlist (fail-closed against future interactive Claude tools)**:
     - In `claude 2.1.332`, additional internal/MCP tools also declare `requiresUserInteraction() === true` (e.g. onboarding/plugin/task prompts). A pure denylist risks intercepting a newly added interactive tool in a future Claude release.
     - Therefore, the server validates `toolName` against an explicit **known non-interactive tool allowlist** (recommended default: `Bash`, `Edit`, `Write`, `NotebookEdit`, `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, plus `mcp__*` when `tool_kind !== "mcp_skill"`). Any unrecognized tool name immediately returns `{"action":"fallback","reason":"unsupported_tool"}`. *(Listed in Maintainer Decisions #3 in case the maintainer prefers starting even narrower, e.g. `Bash`/`Edit`/`Write`/`WebFetch`, or using denylist-only.)*

3. **Deny vs. Deny + Interrupt (`interrupt: true`)**:
   - **Standard `Deny`** (user taps **Deny** on the card):
     ```json
     {
       "hookSpecificOutput": {
         "hookEventName": "PermissionRequest",
         "decision": {
           "behavior": "deny",
           "message": "Denied by user in Paseo."
         }
       }
     }
     ```
     - Omits `interrupt` (equivalent to `interrupt: false`), so the single tool call is rejected and Claude receives the refusal message without forcibly killing the turn.
     - If Paseo supplies optional deny feedback (`decision.feedback`), sanitize it (strip control/bidi chars, cap at 500 chars) and pass it in `message`.
   - **Explicit Stop (`interrupt: true`)**:
     - `interrupt: true` is attached **only** when the user explicitly requests stopping the turn:
       - When the user clicks Paseo's **Stop** button (`session.interrupt()`) while a hook `PermissionRequest` is pending for that session, the pending hook request(s) are resolved with `behavior: "deny", message: "Stopped by user in Paseo.", interrupt: true` **before** falling back to `Esc` keys.
       - *Codebase wiring note*: `claudeAdapter` does not currently implement `HarnessAdapter.interrupt()`, and `server/prompt.ts` currently invokes `adapter.interrupt({ pid, ref, instanceId, agentKind }, signal)` without `terminalId`/`paneId`. Because `server/prompt.ts` is ratcheted at `1143` lines (`file-size-ratchet.json`), PR 3 should either pass `terminalId` in `InputTarget` (extracting a small helper from `prompt.ts` so line count does not grow) and implement `claudeAdapter.interrupt()` returning `{ type: "fallback", keys: ["esc"] }` when no hook request is pending, or route Stop-on-pending-hook through `ApprovalController.interruptPendingHook()` before `prompt.ts` sends `Esc`.
       - Optionally, the card may also offer a third action button (`Deny & stop`, `behavior: "deny"`, `selectedActionId: "deny_stop"` — see Maintainer Decisions #4). If chosen, PR 3 extends `Decision` (`{ type: "deny"; feedback?: string; interrupt?: boolean }` in `server/harness/types.ts`) and `decisionOf()` (`server/approvals-cards.ts`, mapping `response.selectedActionId === "deny_stop"` → `interrupt: true`).

---

### Requirement 5: 1:1 Card-to-Request Binding, Sanitization, Privacy Isolation, and Refusal on Expiry

1. **Unique opaque `requestId`**:
   - Server generates `hook-approval:<randomUUID()>` on every accepted socket request.
   - Disjoint from `tui-approval:<seq>:<hash>` IDs so `ApprovalController` and adapter routing unambiguously dispatch `resolveApproval()` to the hook broker vs. TUI keystroke path.

2. **Display formatting & sanitization**:
   - Extract `sanitizeHookCommand` and `formatHeadTailCommand` from `server/harness/tui-approvals.ts` into a shared neutral module **`server/harness/kit/hook-text-sanitize.ts`** (automatically covered by `test/core-is-neutral.test.ts`'s `server/harness/kit/*.ts` scan; exports `sanitizeHookText` + `sanitizeHookCommand` alias).
   - Every string displayed from `tool_name` and `tool_input` passes through `sanitizeHookText`:
     - Normalizes `\r\n` → `\n`; visibly escapes bare `\r` (`\r`), C0 controls (`\x00`..`\x1f` except `\n`/`\t`), DEL (`\x7f`), 8-bit C1 controls (`\u0080`..`\u009f`, neutralizing ANSI/CSI/OSC), Unicode bidi/zero-width spoofing codepoints (`U+061C`, `U+200B..U+200F`, `U+2028..U+202E`, `U+2060`, `U+2066..U+2069`, `U+FEFF`), and lone UTF-16 surrogates.
   - Per-tool structured `ProviderToolCallDetail` mapping (bounded by `MAX_DIALOG_CHARS = 1200` via `formatHeadTailCommand` with explicit `[N chars, M lines omitted]` counts):
     - `Bash` (`tool_input.command`): `{ type: "shell", command: formatted.text }` (plus optional sanitized `description` header).
     - `Edit` / `Write` / `NotebookEdit`: `{ type: "plain_text", label: toolName, text: "<sanitized file_path>\n<formatted diff/content>" }`.
     - `WebFetch` / `WebSearch` / `mcp__*` / other allowed tools: `{ type: "plain_text", label: toolName, text: formattedJson }`.
   - **Truncation invariant**: If `formatHeadTailCommand` had to shorten the payload (`formatted.truncated === true`), the card sets `truncated: true, truncationReason: "card_truncated"` and `allowScope: "none"` (Deny-only; Allow is hidden on the card AND refused in `resolveApproval` with `code: "truncated_dialog"` and zero bytes sent to the hook). Users must inspect truncated payloads in the terminal.
   - **Privacy isolation**:
     - `PendingApproval.overviewSummarySource` is ALWAYS set to a payload-free summary (e.g., `{ detail: { type: "plain_text", label: sanitizedToolName, text: `${sanitizedToolName} approval requested` }, reason: null }`), so raw `tool_input` commands, file contents, URLs, or secrets **never** appear on the Mux overview screen, blocked banners, or notifications.
     - Raw `tool_input` is **never** written to `DecisionRowData` (persisted timeline rows record only outcome, source, transport, title, and timestamp), daemon logs, error messages, or `server/diagnostics.ts` (diagnostics may expose only aggregate integer counters, e.g. `hookDecisions: { allowed, denied, fallbacks, cancelled, timeouts }`).

3. **1:1 resolution & expiry refusal**:
   - `resolveApproval(target, id, decision)` looks up the exact `id` (`requestId`) in `HookDecisionBroker`.
   - Before writing a decision byte onto the socket, the broker verifies:
     1. `requestId` exists and is in state `"waiting"` (not expired, cancelled, disconnected, or already resolving/resolved).
     2. For `allow`: `entry.truncated` is `false` and `entry.allowScope === "once"`.
     3. The socket is still open and writable (`!socket.destroyed && socket.writable`).
     4. **Live re-verification**: `pane.process_info` still reports `foreground_process_group_id === target.pid`, `liveForegroundPids` still intersects `entry.ancestors`, and live `processInstanceId(target.pid, { fresh: true })` (explicitly bypassing macOS's 500 ms `ps` table cache) still equals `target.instanceId`. A transient `ProcessInstanceError` fails closed to `rejected` / `fallback` (zero decision bytes sent) and **never** calls `freeze` (`AGENTS.md` Identity invariant).
     5. No resolving lifecycle event (`PostToolUse` / `PostToolUseFailure` / `Stop` / `StopFailure` / `Interrupt`) for `(paneId, sessionId, agentId ?? "")` with `ts >= entry.ts` has arrived.
   - If any check fails: **zero decision bytes are sent**; the broker returns `{ type: "rejected", code: "not_pending" | "already_resolved" | "identity_mismatch" | "truncated_dialog", ... }`, cancels/closes the socket if open, and `ApprovalController` immediately withdraws the card.

4. **ApprovalController wakeup seam, deduplication with TUI screen cards, & timeout handoff**:
   - **Explicit `ApprovalController.wake()` seam**: Currently `ApprovalController` only starts polling when `observeStatus("blocked")` fires (`startLoop()` and `pollSerial()` are private). For subagent requests (`awaitAutomatedChecksBeforeDialog === true`, Q1), Claude Code does **not** render a terminal dialog while the hook is running, so backend `agent_status` stays `"working"` and `observeStatus("blocked")` never fires! PR 3 adds a public `ApprovalController.wake(): void` method (calling `pollSerial()` and ensuring the poll loop stays active while hook cards are open) invoked by `HookDecisionBroker` whenever a hook request is accepted, expired, or cancelled.
   - **Deduplication (main thread vs. subagents)**: Claude's `snapshotApprovals` composes `HookDecisionBroker` + `createTuiApprovalSupport`:
     - All active hook requests for `(terminalId, sessionId)` are returned as `PendingApproval` entries with `transport: "hook"`.
     - If an active **main-thread** (`!agentId`) hook request is waiting for this session, TUI screen-card emission is **suppressed** for that poll (so the user never sees duplicate hook + screen cards for the same prompt).
     - The TUI screen is **still read** at low cost during blocked polls when a main-thread hook is waiting, purely to detect if the terminal dialog vanished/changed (confirming terminal-side resolution even if an async `PostToolUse` file is delayed!).
     - If **only subagent** hook request(s) are waiting (`agentId` present), a concurrent main-thread TUI dialog (e.g., an excluded `AskUserQuestion` or trust dialog) is still allowed to surface via `tui-approvals.ts`.
   - **Explicit hook-timeout / fallback handoff (no same-poll `supersedes` assumption)**: In `server/approvals.ts`, `apply()` only suppresses the generic `"Decided in the terminal; details were not retained"` note when a replacement card with `supersedes: hookCardId` arrives in the **exact same poll**, and `SUPERSEDED_WITHDRAW_NOTE` hardcodes `"Replaced by a card with full dialog details"`. For subagent hook timeouts, Claude only draws the fallback terminal dialog *after* the hook process exits, so the replacement `tui-approval:...` card arrives asynchronously on a subsequent poll. Therefore, when a hook request expires or falls back, `HookDecisionBroker` records an explicit withdrawal outcome (`outcome: "withdrawn"`, `source: "system"`, `note: "Hook approval timed out; falling back to terminal dialog"`) in `ApprovalSnapshot.outcomes` and wakes `ApprovalController` — cleanly withdrawing the hook card with accurate copy while the subsequent poll emits the fresh `tui-approval:...` (`transport: "screen"`) card.

---

### Requirement 6: Process Identity Verification & Local-Only Scope

1. **Local panes only**:
   - Remote panes (`remoteHostOf(paneId) !== null || remoteHostOf(terminalId) !== null`) are rejected immediately; remote PIDs are never looked up in the local process table (`AGENTS.md` Identity invariant).
   - Supported local backends: `tmux` (`TMUX_PANE` / `PASEO_MUX_TMUX_PANE` → `tmux:%N`), `herdr-core` (`HC_TERMINAL_ID` → `hc:<addr>`), and `Rex` (`REX_BLOCK` → `rex:block:<uuid>`).

2. **Live 4-rule + `processInstanceId` validation (on both arrival and decision delivery)**:
   - **Rule 1 (Local pane match)**: Hook's validated pane identifier maps to a local terminal ID that has an active, connected bound `MuxHarnessSession`.
   - **Rule 2 (Bound session match)**: `request.sessionId` strictly equals `resolveClaudeHookSessionId(session.state.binding.sessionRef)` (non-empty, validated UUID/session ID; placeholder `pending:*` refs fail closed to terminal).
   - **Rule 3 (Live foreground ancestry)**: Query live `pane.process_info` (**never cached**; `cached` omitted/false). Reject if `foreground_unknown` is true. Require `request.ancestors` to be a non-empty array of `<= 64` positive safe integers intersecting `liveForegroundPids(procInfo)` AND containing the bound `occupant.pid`.
   - **Rule 4 (Process start time & timestamp bounds)**:
     - Verify live `processInstanceId(occupant.pid, { fresh: true })` (bypassing macOS's 500 ms `ps` cache) equals `session.state.binding.occupant.instanceId` (PID + start time, defeating PID reuse). Any `ProcessInstanceError` (transient `/proc` or `ps` probe failure) fails closed to `fallback` / `rejected` and **never** triggers `freeze`.
     - Verify `readLocalProcessStartTimeMs(occupant.pid)` returns a non-null `startMs` with `request.ts > startMs`, and `|Date.now() - request.ts| <= 60_000` ms.

3. **Socket peer-credential & permission notes**:
   - Directory `0700` + socket `0600` restricts Unix socket access to the same local UID on both macOS and Linux (matching `herdr-core` and Pi companion sockets).
   - Node.js `node:net` does not expose `SO_PEERCRED` / `LOCAL_PEERCRED` without native C++ addons, and `paseo-mux` ships zero native addons. Same-UID isolation is enforced by `0700`/`0600` filesystem ACLs, and cross-pane / cross-session / reused-PID spoofing within the same UID is prevented by the live 4-rule + `processInstanceId` + `session_id` check above.

---

### Requirement 7: Exactly-Once Delivery & Concurrent Requests

1. **Per-request state machine (`HookPendingRequest`):**
   ```
   waiting ──(resolve requested)──▶ verifying ──(checks pass, write starts)──▶ delivering ──(flushed)──▶ resolved
     │                                 │                                          │
     │                                 ├──(pre-write check failed)──▶ cancelled / rejected (0 bytes written)
     │                                 │                                          └──(write/socket error)──▶ uncertain (never resent!)
     ├──(wait timer expires)──────────▶ expired   (send "fallback", close)
     ├──(PostToolUse / Stop / term)───▶ cancelled (send "cancelled", close)
     └──(client EOF / server stop)────▶ disconnected
   ```
2. **Double-click & race deduplication**:
   - Transitioning `waiting → verifying` occurs **synchronously** before the first `await` in `resolveApproval()`. Any concurrent second click or duplicate RPC for the same `requestId` immediately observes `state !== "waiting"` and returns `{ type: "rejected", code: "already_resolved" | "not_pending" }` with zero socket writes.
   - Transitioning `verifying → delivering` occurs immediately before calling `socket.write(decisionLine)`. Once `delivering` is entered, any socket error or unexpected close returns `{ type: "uncertain", message: "..." }` — **never** `rejected` and **never** retried (`AGENTS.md` delivery invariant).
3. **Concurrent hook requests (parallel subagents)**:
   - `HookDecisionBroker` stores pending requests in `Map<string, HookPendingRequest>` keyed by unique `requestId`, supporting multiple concurrent pending approvals per session without clobbering.
   - `ApprovalController` (`server/approvals.ts`) already manages `Map<string, Card>` and emits independent `session.permission` cards per `PendingApproval.id`.
   - Subagent cards include a concise scope tag in the title (e.g., `Claude Code (subagent · code-reviewer): Allow Bash` or `Claude Code (subagent): Allow Bash`) so concurrent cards are visually distinct.
   - Capacity caps: max **8** concurrent waiting hook requests per pane and **64** globally; requests beyond capacity receive `{"action":"fallback","reason":"capacity_exceeded"}` immediately.

---

### Requirement 8: Legacy TUI Path Kept as Complete Fallback

The existing TUI screen-reading + `pane.guarded_send_keys` flow (`server/harness/tui-approvals.ts`) remains **100% intact and unchanged** for:

- Users without hooks installed (or with legacy `async: true` hooks)
- Claude Code versions below the minimum threshold (or unknown `claude --version`)
- Hook wait timeouts, socket unreachable, or `hookApprovalWaitSeconds === 0`
- Excluded / `requiresUserInteraction` tools (`AskUserQuestion`, `ExitPlanMode`, etc.) and startup workspace-trust dialogs (which do not trigger `PermissionRequest`)
- Remote panes (`hc:<machine>/<addr>`, remote tmux/Rex)
- Codex, Antigravity (`agy`), Pi, and Generic adapters

---

### Requirement 9: Installation, Migration, and Uninstallation

1. **Persisted names (`shared/persisted-names.ts`, mirrored in `scripts/install-tmux-hooks.mjs`, `server/uninstall-cleanup-core.mjs`, verified by `test/persisted-names.test.ts`)**:
   - Add `HOOK_APPROVAL_DECISION_MARKER = "paseo-mux hook supports permission decisions"`
   - Add `HOOK_DECISION_SOCKET_SUBDIR = "hook"` and `HOOK_DECISION_SOCKET_NAME = "s"`
   - Keep all existing constants (`HOOK_SCRIPT_NAME`, `TMUX_HOOK_MARKER`, `HOOK_PID_ANCESTRY_MARKER`, `HOOK_EVENTS_MARKER`, `CLAUDE_HOOK_EVENT_KEYS`, etc.) unchanged so existing installs and uninstalls continue working without stranding files.

2. **Installer & idempotent async → sync migration (`scripts/install-tmux-hooks.mjs`)**:
   - Update `CLAUDE_LIFECYCLE_HOOK_SPECS` for `PermissionRequest`:
     ```js
     Object.freeze({ eventKey: "PermissionRequest", minVersion: "2.1.75", async: false, timeout: 150 }),
     ```
     *(All other lifecycle events — `UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `Interrupt` — remain `async: true`.)*
   - Extend `upsertClaudeLikeHookConfig()` to handle `spec.timeout` alongside `spec.async`:
     - Existing managed `PermissionRequest` entry `{ type: "command", command: hookCommand, async: true }` is **upgraded in-place** by deleting `async` and setting `timeout: 150`.
     - Re-running the installer when already upgraded is a no-op (`"unchanged"`).
     - Foreign hooks inside `settings.json` (even on `PermissionRequest`) are never touched or reordered; symlinks are refused; file mode is preserved via atomic temp+rename write.
   - **Version gating (fail-closed)**:
     - Uses `detectClaudeVersion(env)` + `compareSemver(version, floor) >= 0`.
     - When `claude --version` is missing, times out, fails, or returns an unparsable string, `selectClaudeHookEvents(null)` registers **`SessionStart` only** (zero `PermissionRequest` entry, zero lifecycle entries).
   - **Backwards compatibility for un-upgraded hooks**:
     - If a user upgrades the plugin without re-running `install-tmux-hooks.mjs --optional`, their old `async: true` script continues writing `perm` files for PR C enrichment and TUI approvals with zero breakage. Diagnostics/overview can surface an informational hint when `HOOK_EVENTS_MARKER` is present without `HOOK_APPROVAL_DECISION_MARKER`.

3. **Uninstallation (`scripts/uninstall-hooks.mjs`, `install-tmux-hooks.mjs --uninstall`, `server/uninstall-cleanup.ts`, `server/uninstall-cleanup-core.mjs`)**:
   - `removeClaudeLikeHookConfig()` already matches by `isManagedHookCommand(hook.command, hookCommand)` regardless of `async` or `timeout`, so it cleanly removes **both** old `async: true` and new synchronous `{ timeout: 150 }` `PermissionRequest` entries while preserving all user hooks.
   - **Important `uninstall-cleanup-core.mjs` socket cleanup fix**: Currently `cleanupStateDirs()` skips non-regular files (`if (!stat.isFile()) continue;`). Update `cleanupStateDirs()` to clean the dedicated `<stateBase>/hook` directory and any deterministic `/tmp/pmx-hk-<uid>-<hash8>` fallback directory (computing `hash8` with the same deepest-existing-ancestor `realpath` rule) by explicitly unlinking `HOOK_DECISION_SOCKET_NAME` (`s`) when `stat.isSocket()` (never following symlinks, never unlinking unknown sockets or FIFOs), then `tryRmdirIfEmpty`, so `paseo plugin remove paseo-mux` and `uninstall-hooks.mjs` leave zero leftover files or directories.

---

## 4. Stage 2e UI Indicator Design (`via hook` vs `via screen`)

Users should immediately see *how* an approval card will be (or was) delivered, without adding clutter or leaking sensitive payloads.

### Shared Neutral Types (`plugin/shared/decision.ts` & `plugin/server/harness/types.ts`)

```ts
export const ApprovalTransportSchema = z.enum(["hook", "screen", "companion"]);
export type ApprovalTransport = z.infer<typeof ApprovalTransportSchema>;
```

- Uses strictly agent-neutral transport names (`"hook"`, `"screen"`, `"companion"`) so `shared/` and `server/*.ts` remain 100% agent-neutral (`test/core-is-neutral.test.ts`).
- Add optional `transport?: ApprovalTransport` to:
  - `PendingApproval` (`server/harness/types.ts`)
  - `DecisionRecord` (`server/harness/types.ts`)
  - `DecisionRowSchema` (`shared/decision.ts` — optional field keeps `DECISION_ROW_VERSION = 1` backwards-compatible with persisted rows!)
  - `ProviderPermissionRequest.metadata.mux.transport` (`server/approvals-cards.ts`)

### Live Permission Card Presentation (`server/approvals-cards.ts`)

Paseo's host UI renders the live `ProviderPermissionRequest` card from `title`, `description`, `detail`, `actions`, and `metadata`. Because `paseo-mux` does not control the host card's custom React layout, the transport indicator is communicated cleanly in both structured `metadata.mux.transport` and the card's preface line in `description`:

- **`transport === "hook"` (main thread)**:
  - `description` preface: `"Via hook · one-time allow only · falls back to terminal in 30s (or decide in the terminal)."`
  - `title`: `Claude Code: Allow Bash` (or `Claude Code: Allow Edit`, etc.)
- **`transport === "hook"` (subagent)**:
  - `description` preface: `"Via hook (subagent) · one-time allow only · falls back to terminal in 15s."`
  - `title`: `Claude Code (subagent · <agentType>): Allow <toolName>` (or `Claude Code (subagent): Allow <toolName>`)
- **`transport === "screen"`**:
  - When `allowScope === "once"` or `"trust"`, concise preface or metadata line: `"Via screen · sends a guarded terminal keystroke."` (omitted when redundant with truncation/terminal-only prefaces, or appended as `"Channel: via screen"`).

### Settled Decision Timeline Row (`plugin/client/decision-row.tsx` & `plugin/client/decision.ts`)

`paseo-mux` directly renders settled decision timeline rows via `DecisionRow`:

- **Component export rule**: Keep `export function DecisionRow(props)` as a plain function wrapping internal `MemoDecisionRow` (never `React.memo` on the export — enforced by `test/client-contributions.test.ts`).
- **Visual presentation**:
  - When `data.source === "paseo"` and `data.transport` is `"hook"` or `"screen"`, render a compact, muted transport pill/label beside the timestamp or inline after the summary:
    - `"hook"` → icon (`Link2` or `Zap`) + text **`via hook`**
    - `"screen"` → icon (`Monitor` or `Terminal`) + text **`via screen`**
    - `"companion"` → **`via companion`** (optional; omitted if Pi rows should stay unchanged)
    - Absent (legacy persisted rows or `source === "terminal"` / `"system"`) → no badge rendered.
  - Always pair icon + text label (never color alone, matching `client/decision.ts` accessibility rules).
- **Accessibility**:
  - Include the transport phrase in `accessibilityLabel`, e.g. `"Approved in Paseo via hook, 2:14 PM, Claude Code: Allow Bash"`.
- **Privacy**:
  - Neither `DecisionRow` nor `BlockedBanner` displays raw hook `tool_input`.

---

## 5. Proposed `AGENTS.md` & `docs/ARCHITECTURE.md` Updates

> **Note**: Per Stage 2 Prep boundaries, neither file is modified in this design PR. The exact diffs below require maintainer approval and should be applied when implementation begins (or in the first implementation PR that introduces the hook decision path).

### 5.1 Proposed Exact Diff for `AGENTS.md` ("Safety invariants → Approvals")

```diff
 **Approvals**
-- Allow sends keys only when the live dialog is the one on the card and the cursor is on a one-time yes; the workspace-trust answer is the one exception. Anything unrecognised, cut off or ambiguous refuses with zero keys sent.
-- Send keys through `pane.guarded_send_keys` with the screen hash and PID. The `approval_dialog` hash may ignore spinners and text outside the dialog, never the question, command, options or cursor.
-- The box-border patterns and predicates (`BOX_TOP_BORDER_RE`, `BOX_BOTTOM_BORDER_RE`, `BOX_INNER_SEPARATOR_RE`, `HORIZONTAL_RULE_RE`, `isDialogFrameBoundary`, `hasMatchingBoxBottom`) live in `server/backend/approval-anchor.ts` as the single source of truth; `server/harness/approval-options.ts` imports and re-exports them (`isDialogFrameBoundary` as `isDialogBoundary`), because backend files cannot import harness ones.
+- Both approval paths (synchronous hook decision and TUI screen keystroke) enforce one-time Allow only (workspace-trust on the screen path is the sole persistent exception), 1:1 card-to-request binding, refusal with zero side effects when unrecognised, cut off, truncated, expired or ambiguous, and strict isolation of hook `tool_input` payloads from overview summaries, diagnostics, timeline rows and logs.
+- **Synchronous hook decision path (local panes only, fail-closed fallback):**
+  - Communicates strictly over a plugin-owned local Unix domain socket (`0600` inside a `0700` private directory, <= 100 UTF-8 bytes for macOS `sun_path`); never TCP or network I/O.
+  - Any error, missing/unverified socket, timeout, disconnect, unsupported Claude version, or excluded tool MUST exit `0` with empty stdout so the CLI falls back to the terminal dialog (never default-allow).
+  - Hold a hook connection open only while an active, connected bound Paseo chat is reachable for that local pane and within the bounded wait timeout; immediately cancel waiting hooks when the request resolves externally in the terminal or via `PostToolUse`/`Stop`.
+  - Allow emits ONLY `behavior: "allow"` — never `updatedPermissions` and never `updatedInput`. Tools requiring `updatedInput` or interactive user choices (`AskUserQuestion`, `ExitPlanMode`, etc.) bypass hook decisions and fall back to the terminal. Deny attaches `interrupt: true` only on an explicit user Stop.
+  - Validate live foreground PID ancestry, `processInstanceId` (PID + start time), bound `session_id`, and local pane match before accepting and again before delivering a decision; deliver at most once per unique `requestId`, and never resend after writing begins (`uncertain` on post-write error).
+- **TUI screen keystroke path (fallback and non-hook harnesses):**
+  - Allow sends keys only when the live dialog is the one on the card and the cursor is on a one-time yes; the workspace-trust answer is the one exception. Anything unrecognised, cut off or ambiguous refuses with zero keys sent.
+  - Send keys through `pane.guarded_send_keys` with the screen hash and PID. The `approval_dialog` hash may ignore spinners and text outside the dialog, never the question, command, options or cursor.
+  - The box-border patterns and predicates (`BOX_TOP_BORDER_RE`, `BOX_BOTTOM_BORDER_RE`, `BOX_INNER_SEPARATOR_RE`, `HORIZONTAL_RULE_RE`, `isDialogFrameBoundary`, `hasMatchingBoxBottom`) live in `server/backend/approval-anchor.ts` as the single source of truth; `server/harness/approval-options.ts` imports and re-exports them (`isDialogFrameBoundary` as `isDialogBoundary`), because backend files cannot import harness ones.
```

### 5.2 Planned Updates for `docs/ARCHITECTURE.md`

```diff
@@ Seams table @@
 | Pi companion | `inspect`, `submit`, `steer`, `configure`, `abort` | `server/harness/pi/input.ts`, `harness-extension/pi.ts` |
+| Hook decision socket | Local NDJSON `PermissionRequest` wait/decision (`allow`, `deny`, `fallback`, `cancelled`) over `0600` Unix socket | `server/hook-decision-server.ts`, `server/hook-decision-broker.ts`, `server/harness/claude/hook-approval-decision.ts`, `scripts/install-tmux-hooks.mjs` |

@@ Modules table (Neutral core) @@
-| `approvals.ts`, `harness/tui-approvals.ts` | Permission cards; TUI dialog parsing and scoped Allow/Deny |
+| `approvals.ts`, `harness/tui-approvals.ts`, `harness/kit/hook-text-sanitize.ts` | Permission cards (`via hook` / `via screen`); TUI dialog parsing and scoped Allow/Deny; hook text sanitization |
+| `hook-decision-server.ts`, `hook-decision-broker.ts` | Agent-neutral local Unix domain socket server and exactly-once pending-request broker for synchronous hook approvals |

@@ Optional Claude lifecycle hooks & tmux shadow comparison @@
-When explicitly installed via `node plugin/scripts/install-tmux-hooks.mjs --optional` (the plugin itself never edits `~/.claude/settings.json`), the managed Claude hook script registers `SessionStart` (synchronous) plus version-gated `async: true` lifecycle hooks (`UserPromptSubmit`, `PermissionRequest`, `PostToolUse`, `PostToolUseFailure`, `Stop` on Claude `>= 2.1.75`; `StopFailure` on `>= 2.1.78`; `Interrupt` on `>= 2.1.335`; fail-closed to `SessionStart` only when `claude --version` is unavailable/unparsable so Claude never opens a Settings Warning menu).
+When explicitly installed via `node plugin/scripts/install-tmux-hooks.mjs --optional` (the plugin itself never edits `~/.claude/settings.json`), the managed Claude hook script registers `SessionStart` (synchronous), a version-gated synchronous `PermissionRequest` hook with explicit `timeout` (on Claude `>= 2.1.75`), plus version-gated `async: true` lifecycle hooks (`UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure`, `Stop` on `>= 2.1.75`; `StopFailure` on `>= 2.1.78`; `Interrupt` on `>= 2.1.335`; fail-closed to `SessionStart` only when `claude --version` is unavailable/unparsable so Claude never opens a Settings Warning menu).
...
+- **Synchronous approval decisions (`server/hook-decision-server.ts`, `server/hook-decision-broker.ts`, `server/harness/claude/hook-approval-decision.ts`)**: On local panes with an active connected bound chat, the synchronous `PermissionRequest` hook connects to the plugin's private `0600` Unix socket (`<stateBase>/hook/s` in a `0700` dir, or a short deterministic `/tmp/pmx-hk-<uid>-<hash8>/s` fallback if > 100 UTF-8 bytes) and waits up to the configured bounded timeout for an explicit one-time `allow` (never `updatedPermissions` or `updatedInput`) or `deny` decision bound 1:1 to a unique `requestId`, verified against live foreground PID ancestry + `processInstanceId(pid, { fresh: true })` + `session_id`. Tools requiring `updatedInput` (`AskUserQuestion`, `ExitPlanMode`, etc.), remote panes, unbound panes, timeouts, and any socket/validation error fail closed by exiting `0` with empty stdout, falling back to the terminal dialog and the legacy TUI screen + `guarded_send_keys` flow.
```

Also update `docs/TROUBLESHOOTING.md` and `README.md` / `README.zh-CN.md` in the installer PR (per `AGENTS.md` "Files to keep in sync") to document the upgraded synchronous `PermissionRequest` hook, the `hookApprovalWaitSeconds` setting, and troubleshooting for fallback behavior.

---

## 6. PR Breakdown & Test Plan

Implementation is split into 6 small, independently reviewable PRs respecting "one thing per PR", `file-size-ratchet.json`, `core-is-neutral.test.ts`, and `no-network.test.ts`:

| PR | Scope | Affected Files | Key Verification |
|---|---|---|---|
| **PR 1: Prep refactor & shared transport types** | Extract `sanitizeHookCommand` / `formatHeadTailCommand` out of `tui-approvals.ts` into `server/harness/kit/hook-text-sanitize.ts` (auto-scanned by `core-is-neutral.test.ts`; shrinks `tui-approvals.ts` and lowers `file-size-ratchet.json`); add neutral `ApprovalTransport` (`"hook" \| "screen" \| "companion"`) to shared/harness types. | `server/harness/kit/hook-text-sanitize.ts` (new), `server/harness/tui-approvals.ts`, `shared/decision.ts`, `server/harness/types.ts`, `test/file-size-ratchet.json` | `lint`, `typecheck`, `test` (existing sanitization & decision tests pass unchanged; ratchet shrinks). |
| **PR 2: Neutral Unix socket server & decision broker** | Implement `HookDecisionServer` (`<stateBase>/hook/s` with `ensurePrivateDir` `0700`/`0600`, macOS <= 100-byte `/tmp/pmx-hk-<uid>-<hash8>/s` fallback using deepest-existing-ancestor `realpath`, NDJSON protocol, clean reload/shutdown fallback) and `HookDecisionBroker` (per-request state machine, exactly-once delivery, concurrency caps, external cancellation). Add socket cleanup to `uninstall-cleanup-core.mjs` and persisted names. | `server/hook-decision-server.ts` (new), `server/hook-decision-broker.ts` (new), `shared/persisted-names.ts`, `server/uninstall-cleanup-core.mjs`, `test/no-network.test.ts`, `test/persisted-names.test.ts`, `test/hook-decision-server.test.ts` (new), `test/hook-decision-broker.test.ts` (new) | `lint`, `typecheck`, `test` including `no-network.test.ts`, `core-is-neutral.test.ts`, `persisted-names.test.ts`, `uninstall-cleanup.test.ts`. |
| **PR 3: Claude hook decision adapter, `ApprovalController.wake()` & TUI coexistence** | Implement `server/harness/claude/hook-approval-decision.ts` (4-rule + fresh `processInstanceId(pid, { fresh: true })` verification, tool allowlist + `updatedInput` denylist, `tool_input` sanitization & truncation guard, privacy-isolated `overviewSummarySource`, Stop → `interrupt: true`, main-thread TUI card dedup & explicit timeout-handoff withdrawal). Add `ApprovalController.wake()` (keeping `approvals.ts` < 900 lines and extracting a small helper if needed to keep `prompt.ts` <= 1143). Wire into `claudeAdapter`, `index.server.ts`, and `AGENTS.md` / `docs/ARCHITECTURE.md`. | `server/harness/claude/hook-approval-decision.ts` (new), `server/harness/claude/adapter.ts`, `server/approvals.ts`, `server/approvals-cards.ts` (if `deny_stop` is chosen), `server/prompt.ts` (if passing `terminalId` for Stop), `server/harness/types.ts`, `index.server.ts`, `server/diagnostics.ts`, `AGENTS.md`, `docs/ARCHITECTURE.md`, `test/claude-hook-approval-decision.test.ts` (new) | `lint`, `typecheck`, `test`, `test:e2e:daemon` (verifying bundling with new server entry wiring and ratchets). |
| **PR 4: Installer migration, Python socket client, settings & docs** | Upgrade `scripts/install-tmux-hooks.mjs` (sync `PermissionRequest` with `timeout: 150`, idempotent async→sync migration, `HOOK_APPROVAL_DECISION_MARKER`, Python Unix socket client + fallback `perm` writer), add `hookApprovalWaitSeconds` to `shared/settings.ts` and a dedicated extracted settings subcomponent (keeping ratcheted `client/settings.tsx` <= 1152 lines), update `README.md`, `README.zh-CN.md`, `docs/TROUBLESHOOTING.md`. | `scripts/install-tmux-hooks.mjs`, `shared/settings.ts`, `client/settings.tsx`, `client/ui/hook-approval-setting.tsx` (new extracted section), `README.md`, `README.zh-CN.md`, `docs/TROUBLESHOOTING.md`, `test/install-tmux-hooks.test.ts` | `lint`, `typecheck`, `test` (migration, version gate, unknown version fail-closed, uninstall both old async & new sync forms, live Python script tests against `HookDecisionServer`, ratchet). |
| **PR 5: Daemon E2E (`fake-claude.cjs`)** | Extend `test/support/fake-claude.cjs` to invoke a synchronous `PermissionRequest` hook when triggered (e.g. `PERM_HOOK:<tool>:<payload>` prompt command), verify hook stdout JSON decision vs. fallback to rendered terminal approval dialog. Add daemon E2E test suite. | `test/support/fake-claude.cjs`, `test/daemon-e2e-hook-approval.integration.ts` (new, or cases in `daemon-e2e-lifecycle.integration.ts`) | `test:e2e:daemon` across tmux (and herdr-core / Rex where available), zero LLM tokens, clean daemon log gate. |
| **PR 6: Stage 2e UI indicators (`via hook` vs `via screen`)** | Surface transport preface in `toolRequest()` (`server/approvals-cards.ts`) and `via hook` / `via screen` badge + accessible label in `client/decision-row.tsx` + `client/decision.ts`. | `server/approvals-cards.ts`, `server/approvals.ts`, `client/decision-row.tsx`, `client/decision.ts`, `test/decision-row.test.ts` (new/updated), `test/approvals.test.ts` | `lint`, `typecheck`, `test`, `test:e2e:daemon`, `test:e2e:frontend`. |

### Unit Test Plan (Mandatory Matrix)

Every failure and security invariant must have a dedicated test (and follow `AGENTS.md`: undo/break the guard to prove the test catches the bug):

1. **Unix socket transport & security (`test/hook-decision-server.test.ts`)**:
   - Bind succeeds in dedicated `0700` `<stateBase>/hook` dir (even when parent `<stateBase>` is `0755`) with `0600` `s` socket; hardens a pre-existing `0755` `hook/` dir via `chmod(0o700)` + re-`lstat`; refuses symlinked dir or symlinked/regular-file socket path; cleans up stale `ECONNREFUSED` socket; refuses to overwrite active socket.
   - macOS > 100-byte primary path automatically selects deterministic short fallback `/tmp/pmx-hk-<uid>-<hash8>/s`; deepest-existing-ancestor `realpath` hashing agrees between Node and Python (including macOS `/tmp` → `/private/tmp`); two distinct `XDG_STATE_HOME` values get distinct fallback paths.
   - Protocol validation: malformed JSON, oversized line (> 32 KiB), wrong `v`, missing `nonce` all close cleanly with `"fallback"`.
   - `server.stop()` (plugin reload/shutdown) immediately sends `{"action":"fallback","reason":"server_stopping"}` to all waiting sockets before closing.
2. **Fail-closed fallback paths (`test/install-tmux-hooks.test.ts` running the real generated Python hook script)**:
   - Missing socket, `ECONNREFUSED`, wrong socket permissions (`0644`), symlinked socket, connect timeout, wait timeout, abrupt EOF (simulated plugin crash/reload), malformed server JSON, mismatched `nonce`, unknown `action` → **every case** exits `0` with **empty stdout and empty stderr**, and writes the fallback `perm` file.
   - `{"action":"cancelled"}` → exits `0` with empty stdout and does **NOT** write a stale `perm` file.
   - `{"action":"allow"}` → prints exact `hookSpecificOutput.decision = { behavior: "allow" }` with NO `updatedPermissions` and NO `updatedInput`, exits `0`.
   - `{"action":"deny","message":"..."}` → prints `behavior: "deny"` with `interrupt` omitted unless `interrupt: true`.
3. **Exactly-once, expiry, concurrency & double-clicks (`test/hook-decision-broker.test.ts`)**:
   - Double-click / two concurrent `resolve(id, allow)` calls: first delivers once, second rejected with `already_resolved` / `not_pending`, socket receives exactly one JSON line.
   - Expired / timed-out / disconnected / externally cancelled request: Allow is refused with zero bytes written and card withdrawn.
   - Post-write socket error returns `uncertain` (never `rejected`, never retried).
   - Multiple concurrent subagent requests (`agentId: "a1"`, `"a2"`) tracked independently without clobbering; answering `a1` leaves `a2` pending; exceeding per-pane cap (8) falls back cleanly.
4. **Identity, tool filtering, sanitization & privacy (`test/claude-hook-approval-decision.test.ts`)**:
   - Rejects (falls back) on: remote pane (`hc:box/t1`), missing/placeholder/mismatched `session_id`, empty/missing `ancestors`, `ancestors` not intersecting live `pane.process_info`, `foreground_unknown: true`, `processInstanceId` mismatch (reused PID with different start time), `ts <= processStartMs`, future skew > 60 s, no active connected bound chat, frozen chat.
   - Re-checks live foreground PID + `processInstanceId(target.pid, { fresh: true })` immediately before delivering `allow`; refuses with zero bytes written if occupant changed while card was open, and fails closed to `rejected`/`fallback` (never `freeze`) on `ProcessInstanceError`.
   - Interactive / `updatedInput` tools (`AskUserQuestion`, `ExitPlanMode`, `EnterPlanMode`, `tool_kind: "mcp_skill"`) and non-allowlisted tools bypass immediately with `"fallback"`.
   - Sanitization: C0, bare `\r`, DEL, C1/ANSI escapes, bidi/zero-width (`\u202e`, `\u200b`, `\ufeff`), lone UTF-16 surrogates visibly escaped in both `tool_name` and `tool_input`; payloads > `MAX_DIALOG_CHARS` use head+tail with omitted counts AND set `truncated: true, allowScope: "none"` (Allow refused with `truncated_dialog`).
   - Privacy isolation: `overviewSummarySource` never contains raw `tool_input` / command text; `DecisionRowData` and diagnostics never contain `tool_input`.
   - Main-thread TUI dedup, `ApprovalController.wake()`, & timeout handoff: subagent hook arrival wakes `ApprovalController` even while backend status stays `"working"`; active main-thread hook suppresses duplicate screen card; timeout/fallback emits an explicit hook-timeout withdrawal outcome (not `"Decided in the terminal"`), wakes `ApprovalController`, and hands off to the fresh screen card; external terminal resolution cancels hook socket and withdraws card.
5. **Migration, version gating, uninstall & architecture guards**:
   - `install-tmux-hooks.test.ts`: upgrades existing `PermissionRequest` `async: true` → synchronous with `timeout: 150` while preserving foreign hooks; idempotent on re-run; unknown `claude --version` or `< 2.1.75` fails closed to `SessionStart` only; `--uninstall` removes both old async and new sync entries + `<stateBase>/hook/s` (and short `/tmp/pmx-hk-*` fallback dir if present).
   - `uninstall-cleanup.test.ts`: removes both old async and new sync entries + `<stateBase>/hook/s` (`isSocket()`) and `/tmp/pmx-hk-*` fallback socket while skipping symlinked/foreign sockets.
   - `core-is-neutral.test.ts`, `no-network.test.ts`, `persisted-names.test.ts`, `shared-bundle-purity.test.ts`, `client-contributions.test.ts`, `file-size-ratchet.test.ts`.

### Daemon E2E Plan (`plugin/test/support/fake-claude.cjs`)

Extend `fake-claude.cjs` (zero LLM tokens, deterministic, isolated sandbox) to support a synthetic tool-approval trigger (e.g. prompt `APPROVE_HOOK:<toolName>:<command>`):

1. Reads `<CLAUDE_CONFIG_DIR>/settings.json` for a configured synchronous `PermissionRequest` command hook.
2. Spawns the hook command synchronously with genuine `PermissionRequest` stdin JSON (`hook_event_name: "PermissionRequest"`, `session_id`, `transcript_path`, `cwd`, `tool_name`, `tool_input`, optional `agent_id`), honoring the entry's `timeout` (and mirroring main-thread concurrent dialog rendering so the real terminal dialog is ALSO visible during wait).
3. Logs the hook outcome (`hook_decision_received` / `hook_fallback_to_tui`) to `FAKE_CLAUDE_EVENT_LOG`:
   - **Case A (Card Allow → hook receives allow)**: Paseo emits `session.permission` (`metadata.mux.transport === "hook"`); test responds `allow`; `fake-claude` receives exact `hookSpecificOutput.decision.behavior === "allow"` (asserting no `updatedPermissions` and no `updatedInput`), completes the tool & turn, and emits a `DecisionRow` with `transport: "hook"`.
   - **Case B (Card Deny → hook receives deny)**: Test responds `deny`; `fake-claude` receives `behavior === "deny"` without `interrupt: true`, logs denial, and completes cleanly.
   - **Case C (Timeout / fallback → terminal dialog + screen flow)**: Set test env override `PASEO_MUX_HOOK_WAIT_MS=2000` (2 s); test waits for hook fallback (`exit 0`, empty stdout); `fake-claude` keeps the TUI approval dialog on screen; Paseo withdraws the hook card with the explicit timeout-handoff note and surfaces the screen-based card (`metadata.mux.transport === "screen"`); test approves via screen card (`guarded_send_keys` sends `enter`); `fake-claude` completes the turn cleanly.
   - **Case D (Terminal user answers first → hook cancelled cleanly)**: While hook card is open, test sends `Enter` directly to the tmux pane; `fake-claude` completes the tool, emits async `PostToolUse`, the plugin cancels the waiting hook socket (asserting zero lingering `python3` hook processes), and withdraws the Paseo card.

---

## 7. Maintainer Decisions Needed

Please confirm the following before PR 1–6 implementation begins:

1. **Default wait timeout & configurable range (`hookApprovalWaitSeconds`)**:
   - **Proposed**: Default **`30` s**, allowed user setting values **`0`** (disabled) or **`5..120` s** in `mux-connection` settings (with an explicit test-only `PASEO_MUX_HOOK_WAIT_MS` env override for fast deterministic E2E timeout tests), a stricter **`15` s** cap for subagent requests (`awaitAutomatedChecksBeforeDialog === true` delays subagent terminal dialogs while waiting), and Claude `settings.json` hook `timeout: 150`.
   - *Decision needed*: Approve `30s` main / `15s` subagent defaults and `0` or `5..120s` range, or prefer a shorter/longer default (e.g. `15s` / `60s`)?
2. **Minimum Claude Code version threshold**:
   - **Proposed**: **`>= 2.1.75`** (matches existing lifecycle hook floor; guarantees `agent_id` from `2.1.69` and quiet async `PostToolUse`/`Stop` cancellation hooks from `2.1.75`; unknown/unparsable `claude --version` fails closed to `SessionStart` only).
   - *Alternative*: Gate higher at `>= 2.1.288` (includes Claude's fail-open hook validation fixes) or `>= 2.1.300`.
3. **Tool eligibility policy (allowlist vs. denylist)**:
   - **Proposed**: Explicit **allowlist** of known non-interactive tools (`Bash`, `Edit`, `Write`, `NotebookEdit`, `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, and `mcp__*` when `tool_kind !== "mcp_skill"`) PLUS explicit denylist of `AskUserQuestion`, `ExitPlanMode`, `EnterPlanMode`, `EnterWorktree`, `ExitWorktree` — failing closed to terminal for any new/unknown interactive tool.
   - *Alternative*: Start narrower in v1 (e.g. `Bash`, `Edit`, `Write` only) or use denylist-only.
4. **Deny vs. Deny + Interrupt (`interrupt: true`) UX**:
   - **Proposed**: Card's **Deny** button sends `{ behavior: "deny", message: "..." }` **without** `interrupt: true` (rejects only the tool call); Paseo's **Stop** button sends `interrupt: true` if a hook approval is pending.
   - *Decision needed*: Should the approval card also include a third `"Deny & stop"` action button (`interrupt: true`), or keep the two-button (`Allow once` / `Deny`) card and rely on Stop for `interrupt: true`?
5. **Responder reachability scope**:
   - **Proposed**: Wait **only** when an active, connected bound Paseo chat exists for that local pane (`openSessions.activeForTerminal(terminalId)`). Unbound panes fall back immediately (< 5 ms) to the terminal dialog (push notifications still fire via `MuxNotifier`).
   - *Decision needed*: Confirm active-bound-chat-only policy.
6. **Real-CLI token-spending verification before shipping PR 3–4**:
   - **Proposed**: After PR 1–4 pass unit tests and `fake-claude` daemon E2E, run a single short, maintainer-approved manual real-CLI smoke test (spending minimal tokens on one `Bash` tool call + one `AskUserQuestion` / subagent call) to confirm the remaining live-TUI items from Section 2 (clean terminal redraw on fast hook allow, live terminal-wins cancellation, zero Claude UI warnings on empty-stdout exit 0).
   - *Decision needed*: Approve running that targeted real-CLI verification before merging PR 4, or defer to the nightly/release real-CLI canary?
7. **`AGENTS.md` Safety Invariants update**:
   - *Decision needed*: Sign off on the exact `AGENTS.md` "Safety invariants → Approvals" diff in Section 5.1 before PR 3 applies it.
