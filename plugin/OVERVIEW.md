# Mux

Use Paseo on desktop or phone to chat with Claude Code, Codex, Antigravity (`agy`), Pi, and selected other CLI agents running in `herdr-core`, **Rex (Experimental)**, and `tmux` panes. Each agent keeps running in its own terminal pane while Paseo gives you an attached chat and, on backends that support attach, a live terminal tab connected to the same process.

**Rex (Experimental)** and **Generic (Mux · Experimental)** are functional and usable, but feature-frozen (security fixes only), with narrower coverage and lower stability than `herdr-core`, `tmux`, Claude Code, Codex, Antigravity, and Pi.

## How it works

The plugin adds a **Mux** screen and five agent providers (**Claude Code (Mux)**, **Codex (Mux)**, **Antigravity (Mux)**, **Pi (Mux)**, and **Generic (Mux · Experimental)**). In the default Auto backend mode, it connects to all detected terminal backends simultaneously (`herdr-core`, **Rex (Experimental)**, and `tmux`), deduplicates panes seen across more than one backend (`herdr-core` over Rex over `tmux`), and never starts or stops a backend daemon.

For Claude Code, Codex, Antigravity, and Pi, Mux tails each agent's local session transcript to build the Paseo chat timeline and delivers prompts, images, files, steers, and stops back into the live pane. On `herdr-core` and `tmux`, you can also open any agent pane or plain shell pane as a live Paseo terminal; closing the terminal tab only detaches the viewer.

## Setup

Runs on macOS and Linux hosts with:

- Paseo `>= 0.20.0` (daemon `>= 0.19.0`, app `>= 0.20.0` for composer pills and active-reading unread suppression) with plugins enabled.
- Node `^22.13.0 || >=24.3.0` on the daemon host.
- At least one running or available terminal backend (`herdr-core`, `rex`, or `tmux`).

See the [repository README](https://github.com/evilgaoshu/paseo-mux#install) for setup commands and configuration examples.

### Disable Paseo's built-in usage polling

Paseo's daemon usage polling reads agent OAuth credentials. When using consumer subscriptions, disable it by setting `daemon.usage.enabled` to `false` in `$PASEO_HOME/config.json` (default `~/.paseo/config.json`) and restarting the Paseo daemon. Until it is disabled, Mux shows a warning banner with an optional **Disable usage polling** action that backs up your existing config file and updates only that key when you click it.

### Optional session hooks

Optional session hooks improve pane-to-session binding in multi-agent folders, enable Claude Code lifecycle and synchronous approval hooks, and add a Claude `statusLine` quota helper when no custom `statusLine` is configured (leaving any existing custom `statusLine` untouched). Mux never installs or modifies hooks automatically. Open **Hooks** on the **Mux** screen or **Settings → Plugins → Mux → Session hooks**, click **Install hooks**, review the full list of files to create or modify, and click **Confirm install**. Supported hook targets are Claude Code (`>= 1.0.62`), Codex, Antigravity (`agy >= 1.5.22`), and Pi. All hook scripts are bundled or generated locally; nothing is downloaded from the internet.

### Optional Pi input companion

Pi panes work out of the box through degraded backend fallback (visible-screen draft checks and `Esc` for Stop), without exact draft or dialog protection, native abort, or live model and thinking controls. For those features, install the bundled Pi input companion extension into `~/.pi/agent/extensions` (or `$PI_CODING_AGENT_DIR/extensions`). Mux never installs it automatically: click **Install** in **Settings → Plugins → Mux → Pi input companion** (or click **Enable input** on a local Pi row on the **Mux** screen and then **Install**), then reload or restart Pi. It refuses to install if no Pi profile exists, refuses if the path resolves inside `~/.omp`, and leaves an existing non-managed file alone unless you explicitly confirm **Replace file** (or **Replace** in Settings).

## Capabilities and settings

- **Mux screen.** Lists live panes across all active backends and hosts, with grouping and sorting by project, status, host, agent, backend, or activity, inline status filters (**Needs you**, **Finished**, **Working**, **Idle**, **Terminals**), search, host and backend filters, a **Needs you** call-out for blocked agents, cross-device **Finished** unread indicators, and **+ New** to launch local agents or terminals. Tapping a row opens **Chat** or, on `herdr-core` and `tmux`, **Terminal**.
- **Dedicated providers.** **Claude Code (Mux)**, **Codex (Mux)**, and **Antigravity (Mux)** support native transcripts, tool calls, images and file attachments, mid-turn steers, Stop, slash commands, context and quota telemetry, and scoped approval cards. **Pi (Mux)** reads Pi session files and adds live model and thinking controls plus native abort when the Pi input companion is loaded.
- **Generic (Mux · Experimental).** Attach-only screen-sampled support for four allowlisted CLIs (`omp`, `opencode`, `gemini`, `aider`).
- **Settings.** Under **Settings → Plugins → Mux**, you can configure **Backends** (**Backend mode**, **Default launch backend**, custom `herdr-core` socket and Rex binary paths), **Remote host aliases**, enabled **Agents**, **Timeline** (**Compact tool & thinking activity**), **Notifications** (**Native notifications**), **Approvals** (**Hook approval wait (seconds)**), **Experimental** (**Hook-first status detection (Experimental)**, off by default), **Session hooks**, **Pi input companion**, and **Diagnostics** (**Health check** / **Run check** and redacted **Bug report info** / **Copy diagnostics**).

## Approvals and safety

Because Mux types into live terminals, it re-checks the live foreground process identity before every write and refuses to type prompts into a plain shell.

- **Scoped terminal approval cards.** Blocked TUI prompts surface as Paseo approval cards labeled with their exact scope (**Allow once** as the primary action for one-time prompts, optional secondary session and persistent actions when the full dialog and every actionable option fit untruncated on a navigable screen card, **Trust folder** for persistent workspace-trust prompts, and **Deny**). If a terminal dialog is unrecognised, cut off, truncated, or offers no one-time allow or workspace-trust option, the card omits Allow (and suppresses non-once actions whenever any actionable option or command would be truncated). Confirming on the screen path re-verifies the live dialog, option list, exact highlighted option via single-step guarded arrow navigation, and live foreground process identity before sending Enter.
- **Synchronous hook approvals (Claude Code `>= 2.1.332`).** When optional hooks are installed, synchronous `PermissionRequest` hook decisions are enabled by default for local panes and limited to `Bash`, `Edit`, `Write`, and `NotebookEdit`. Hook replies emit a one-time allow only (never persistent permission updates or input rewrites); when a main-thread hook card matches a live, untruncated, navigable terminal dialog, recognised session and persistent secondary actions can release the hook and complete through the verified screen keystroke path (subagent and unmatched hook cards stay one-time allow only). Hooks wait only while someone is actively viewing the bound chat (configurable via **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)**, default 30 seconds, 5 to 120 seconds, or 0 to disable; subagents are capped at 10 seconds), and fail closed to the terminal dialog on any error, timeout, disconnect, oversized tool input (over 8 KiB), or unsupported tool (such as `AskUserQuestion`, `ExitPlanMode`, or MCP and skill tools). Stop sends a hook deny with interrupt when a hook approval is waiting and sends no terminal keys once written. Decided timeline rows show the channel (**via hook** or **via screen**) and confirmation status (**Awaiting confirmation**, **Confirmed**, **Unconfirmed**, or **Not applied**).

## Data, permissions, and local access

- **Where data goes.** The plugin makes no outbound network requests of its own and reads no credential files, API keys, OAuth tokens, or system keychains. Prompts, images, and files you send are delivered to the agent running in the pane, which sends them to its own configured provider just as if you typed them in the terminal. Storing plugin state locally does not keep agent traffic on the host.
- **What it reads.**
  - Workspace, pane, and process metadata from `herdr-core`'s local Unix socket (and its local `terminals.json`), connect-only `rex` CLI output, local `tmux`, `/proc` on Linux, and `/bin/ps` and `/usr/sbin/lsof` on macOS.
  - Local agent transcripts, model and config metadata, commands and skills, and lock files under `~/.claude` (or `$CLAUDE_CONFIG_DIR`), `~/.codex` (or `$CODEX_HOME`, including Codex rollout rate-limit data), `~/.gemini/antigravity-cli` (or `$AGY_DATA_DIR`, plus `~/.gemini/config` or `$ANTIGRAVITY_CLI_CONFIG_DIR` for Antigravity hooks and `~/.gemini/config/skills` for skills), and `~/.pi/agent` (or `$PI_CODING_AGENT_DIR` and `$PI_CODING_AGENT_SESSION_DIR`), plus project-local command, skill, workflow, and Pi settings directories (`.claude`, `.agents`, `.agent`, `.pi`) and folder listings for workspace directory suggestions.
  - Its own state and hook maps under `${XDG_STATE_HOME:-~/.local/state}/paseo-mux`.
  - Only `daemon.usage.enabled` and the `paseo-mux` plugin entry from `$PASEO_HOME/config.json` (default `~/.paseo/config.json`).
- **What it writes and deletes.**
  - Runtime state under `${XDG_STATE_HOME:-~/.local/state}/paseo-mux` (`0700` directories, `0600` files): pasted image attachments (pruned after a 24 hour TTL), manual Antigravity quota cache (`agy-quota.json`), Claude `statusLine` quota cache (`claude-quota.json`), finished-unread state (`finished-unseen.json`), pane-to-session maps (`{tmux,hc,rex}-sessions/`), Claude lifecycle hook events (`{tmux,hc,rex}-events/`, 30 minute TTL with automatic pruning and immediate deletion of resolved permission payloads), and the `0600` local Unix hook decision socket (`hook/s`, or `/tmp/pmx-hk-<uid>-<hash8>/s` when the primary path exceeds 100 bytes).
  - On explicit click of **Disable usage polling**: backs up an existing valid `$PASEO_HOME/config.json` as `config.json.paseo-mux-backup-<timestamp>` and atomically sets only `daemon.usage.enabled` to `false` (creates a minimal `0600` file if absent, and refuses without writing if the file is invalid JSON or not a regular file).
  - Only after explicit user action: optional session hook scripts and hook config entries under `~/.claude` (including the `statusLine` helper when no custom `statusLine` is configured), `~/.codex`, `~/.gemini/config`, and `~/.pi/agent/extensions` (two-step file-list confirmation), plus the optional Pi input companion at `~/.pi/agent/extensions/paseo-mux-pi-input.ts` (explicit click to install or update, two-step confirmation to replace a non-managed file; opens a `0600` local Unix socket under `$XDG_RUNTIME_DIR` or the temp directory while Pi runs).
  - **Removal and uninstall.** Clicking **Remove hooks** and **Confirm remove** removes managed hook scripts, managed hook and `statusLine` config entries, hook state directories, and `claude-quota.json` while keeping custom hooks, custom `statusLine` settings, the Pi input companion, attachments, `agy-quota.json`, `finished-unseen.json`, and `$PASEO_HOME/config.json`. Removing the plugin from Paseo automatically removes those managed hooks and configs along with the marker-verified Pi input companion and plugin state files under `${XDG_STATE_HOME:-~/.local/state}/paseo-mux` (and the fallback hook socket directory), while leaving `$PASEO_HOME/config.json`, config backups, custom hooks, and non-managed files untouched.
- **What it runs.** Local `tmux` commands, connect-only `rex` commands (`--autostart=false`, `REX_AUTOSTART=0`), local CLI version checks (`paseo`, `herdr-core`, `rex`, `tmux`, and enabled agent CLIs), `/bin/ps` and `/usr/sbin/lsof` on macOS, requests over `herdr-core`'s local Unix socket, and agent launch or restart commands you trigger inside panes. It runs `agy models` on demand when Paseo requests the Antigravity model catalog, and runs `agy -p /usage --output-format json` only when you explicitly run `/refresh-quota`, **Refresh Antigravity quota** in Command Center, or `Mod+Shift+U` (never polled in the background). When optional hooks are installed, Claude Code, Codex, and Antigravity run the installed POSIX `/bin/sh` and `python3` hook scripts, and Pi loads its installed TypeScript hook extension.
- **Logs and diagnostics.** Mux writes no separate log file. Structured single-line `[paseo-mux:<subsystem>]` entries go to Paseo's daemon logs (`PASEO_MUX_DEBUG=1` enables debug logs) with redaction of prompts, commands, transcripts, and secrets. **Copy diagnostics** exports an allowlisted JSON summary with home paths shortened to `~`.

## Known limits

- **Read-only freeze on session change.** When a bound agent's native session changes, branches, restarts, or leaves the pane, or when a transcript is oversized or unsafe, its Paseo chat becomes permanently read-only. Open the current session from **Mux**.
- **`herdr-core` draft guard.** `herdr-core` strips ANSI styling when reading screens, so unrecognized single-line leftover drafts in the terminal are not blocked before sending (multi-line drafts and open menus are still caught).
- **Rex (Experimental).** Chat only, with no interactive terminal attach inside Paseo; connect-only and never auto-started.
- **Codex daemon mode.** Manually started Codex sessions running against its shared background daemon on `tmux` (or started with approval-bypass flags) cannot report their session ID, hiding replies in Chat; launch via **+ New** (which passes `--no-daemon`) or start with `codex --no-daemon`.
- **Remote panes.** Interactive chats for remote `herdr-core` and **Rex (Experimental)** panes require Paseo with `paseo-mux` installed on that remote host, matched by exact host name or **Remote host aliases**. Remote panes cannot be launched, restarted, or sent local attachments from the local daemon.
- **Pi without companion.** Falls back to degraded backend delivery without exact draft and dialog guards, native abort, or live model and thinking controls.
- **Generic (Mux · Experimental).** Attach-only screen samples with no native transcripts, **+ New** launch, attachments, mid-turn steers, or approval cards.
- **Attachments.** Supports images (PNG, JPEG, WEBP, GIF up to 10 MiB each, 8 per prompt), uploaded files, and structured text attachments (up to 128 KiB each) on local panes only.
