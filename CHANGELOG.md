# Changelog

All notable changes to `paseo-mux` are documented in this file.

## Unreleased

### Changes

- Cut the Experimental Rex backend down to its local core (`server/rex` 7,669 -> 3,819 lines). Rex is now polled through the shared poll observer like tmux instead of a `rex events` child; it lists local blocks only (no `rex -S <host>`; a chat bound to a remote Rex pane from an older version reports the pane as gone); session refs come from hook files, PID refs and argv instead of OSC 7577 resume records (`liveSessionRef: false`, so daemon-mode Codex on Rex needs `--no-daemon` like tmux); and a screen read makes one bounded `format` call plus at most one tail `blob_read` (#463, #464, #465, #466).
- Changed the Rex support policy: Rex is no longer feature-frozen and is a supported backend for the core scenarios alongside `tmux` and `herdr-core`. It keeps the **Experimental** label for now, and the Generic adapter stays feature-frozen.
- Claude Code chats now show the recap that Claude Code writes while you are away, as a notice in the timeline.

### Fixes

- Fixed `Restart` and `/clear` failing after `SIGTERM` left bracketed-paste, Kitty keyboard, `modifyOtherKeys`, or alternate-screen modes active in `/bin/sh` (and `/bin/zsh -f`) panes across `herdr-core`, Rex, and `tmux` (`extended-keys on` + `csi-u`/`xterm`). Relaunches now send raw shell line-clear + launch bytes (`\x05\x15<cmd>\r`) instead of key-encoded `ctrl+e`/`ctrl+u`/`enter` or paste-wrapped input, and on Rex the idle shell first prints the leave-alternate-screen / pop-Kitty / disable-paste sequences (`pane.reset_terminal`; Rex's own `reset` is not used because it deletes the pane's scrollback). A brief foreground change before the relaunch write (for example a prompt hook running `git status`) is retried for up to 3 s instead of failing the relaunch; nothing is ever retried after a byte was written (#498, #501).
- Claude Code and Antigravity (`agy`): a chat whose session could not be found after turn 1 (a remote `herdr-core` pane started without `--resume` / `--session-id` / `--conversation`, a `CLAUDE_CONFIG_DIR` or `AGY_DATA_DIR` that differs from the Paseo daemon's, or `lsof` failing on macOS) no longer stays silently blank. Mux now shows an `unresolved-session-ref` warning that explains why history and replies are hidden and what to do, and dismisses it if the session is found later (#509).
- tmux: `+ New` no longer reports an agent as ready before it takes terminal input. A CLI that exited early (for example on a configuration error) could leave the first prompt to be run by the shell; the launch now fails with the CLI's own output instead.
- Codex on tmux and Rex: prompts are sent as a real paste. Codex took fast typing for a paste and swallowed the Enter that followed, leaving the prompt unsent in the composer.
- A chat could become read-only for good although nothing had changed, when Mux read the agent's session file or open files at a moment they could not be read (seen with Claude Code, which rewrites its session file in place). Mux now pauses the chat and tries again.
- tmux and Rex: a message sent while something else on the screen repainted, such as Claude Code's startup logo animation, could stay unsent in the input box. Mux now verifies the input box again and presses Enter.
- A Claude Code Deny or Stop row could keep reading `Awaiting confirmation` (`Deny sent to Claude Code via hook`) for good when the chat was closed, frozen or reloaded before the 15 s confirmation window ended. Such a row now settles to `Unconfirmed` (never to success), and a reopened chat still takes the hook's own result if it arrives in time (#505).
- Codex: when Codex itself refuses a model switch (for example an unavailable model), the message no longer adds that the change "may have been applied". That sentence now appears only when the outcome is really unknown. Pi no longer repeats it twice (#505).
- Health check: the Paseo row is now called **Paseo CLI (on PATH)**. It shows the version of the `paseo` command found on `PATH`, which can differ from the running daemon; the plugin API gives no way to read the daemon's own version (#505).
- Fixed the Context window of Claude models with a native 1M window (Opus 4.7+, Sonnet 5+, Haiku 5.5, Fable) showing a 200k limit. Claude Code chats now count against the auto-compact window like `/context`, and Pi chats prefer the window from Pi's live model list over one guessed from the model name (#489).
- The button in an empty workspace ("No agents running here.") is now labelled **New…**: it opens the `+ New` sheet, not a terminal, and is no longer called **Terminal** on tmux, herdr-core and Rex alike (#505).
- herdr-core: pressing **Terminal** again on a pane reuses the Paseo terminal tab that is already attached to it instead of opening another one. tmux still opens a new terminal each time, because every client of a tmux session shares its current window and pane (#505).
- Phone layout (#505): the backend status pill wraps instead of ending in "…" with three backends, the search hint is short enough to read, Status/Host/Backend pills are 44 pt tall, and the `+ New` workspace list shows whole rows.
- Fixed the Context window still showing the size from before a compaction until the next reply, most visibly after Claude Code compacts while idle. Claude Code chats now show an estimate marked `~`, and Pi chats show no size, until then.
- Pi: chats opened without an active Pi input companion, optional session hook, or live session ref (for example on `tmux` or Rex) no longer appear silently blank after turns run in the terminal; Mux now displays an actionable `unresolved-session-ref` warning explaining that history and replies are hidden and how to install, update, replace, or `/reload` the companion and reopen from Mux. The warning also names `--no-session`, which Mux cannot see because a running Pi rewrites its command line (#502).

## 0.5.0 (2026-12-14)

### Features

- Added synchronous Claude Code `PermissionRequest` hook approvals over a local plugin-owned Unix domain socket (Claude Code `>= 2.1.332`), complete with a neutral decision broker, installer support, and approval-card/timeline transport and confirmation states (`pending`, `confirmed`, `unconfirmed`, `contradicted`) (#346, #356, #362, #366, #376, #377).
- Added in-app Session Hooks inspection, installation, and removal in **Settings → Plugins → Mux → Session hooks** and the Mux Overview **Hooks** modal/outdated-hooks banner, backed by a shared installer core and `mux.hooks` RPC (#380).
- Added opt-in hook-first status detection (`preferHookStatus`, default off) across local tmux, herdr-core, and Rex panes, paired with Claude lifecycle event recording, shadow status comparison, and fallback-reason diagnostics (#289, #363, #367, #374).
- Added structured observability logging, privacy-safe counters, and diagnostics across prompt delivery, session validation/freezes, cross-backend deduplication, layered session-ref resolution, transcript reads, finished-unseen/viewer-lease tracking, approvals, and hook-first status (#361, #365, #368, #369, #372, #373, #378, #379, #381).
- Surfaced live model and thinking-level state directly in Paseo's native composer picker, migrated composer pills to `addComposerPillItem`, and added provider metadata, `request.cancel`, and reactive `settings.subscribe()` (#210, #240, #321).
- Added Paseo native notifications, sidebar attention badges, keyboard shortcuts, and push-based overview and viewer-lease subscriptions (#223, #245).
- Redesigned the Mux overview and `PaneSheet` with Paseo-native styling and Lucide icons, a status-first compact mobile layout, pending-decision and last-reply summaries, persistent filters, backend health checks, and remote pane close (#204, #205, #207, #239, #270, #283, #284, #287, #293, #294).
- Added a one-click Paseo usage-guard fix banner and `mux.usage-guard.disable` RPC that disables daemon usage polling with an automatic `config.json` backup (#323).
- Added explicit `remoteHostAliases` settings to map remote machine names to Paseo host `serverId` values (#266).
- Enriched Claude Code Bash approval cards with verified command details from lifecycle hooks (#292).
- Added native `terminal.interrupt` and dedicated `mux-app` document subscriptions for herdr-core, plus event-driven incremental updates, bounded capture, write-time mode guards, and persistent block rename for Rex (#222, #227, #230).
- Reduced background resource usage via incremental file-tail deltas, shared directory `fs.watch` handles, targeted herdr-core/agy/tmux process probing, POSIX `sh` fast-exit for `agy` subagent/PreInvocation hooks, and bounded in-memory caches (#217, #219, #220, #224, #371).
- Added a blocking release gate with the real-CLI canary, nightly upstream compatibility tracking, macOS smoke/e2e CI, PR screenshot previews, runtime import-cycle/no-network/file-size-ratchet guards, and maintainer docs (`AGENTS.md`, `docs/RUNBOOK.md`, `docs/QA-CHECKLIST.md`, PR template) (#225, #226, #231, #232, #234, #235, #236, #237, #238, #243, #244, #291, #297, #298, #299, #302, #303, #307, #308).
- Prepared the Paseo plugin registry listing: manifest `media` screenshots and `zh-CN` translations, registry-style `OVERVIEW.md` and `OVERVIEW.zh-CN.md`, an aligned `plugin/LICENSE`, development and CI scripts moved out of the shipped `plugin/` folder to the repository-root `scripts/`, and a README install command pinned to the release tag (#400, #401, #402, #403, #404).

### Security & Fixes

- Hardened terminal-write and process-identity guards across backends and adapters, refusing tmux writes in copy-mode or dead panes, guarding `startAgent`, `pane.send_keys`, and `send_text` with `expected_pid`, preventing resends on uncertain image paste, and protecting `SIGTERM` restarts against direct-launch panes and PID reuse (#196, #197, #209, #262, #276, #277).
- Hardened approval dialog validation to refuse Allow when the prompt is not the live dialog or is cut off/truncated, prevent blind cards from silently upgrading, fix spinner screen-hash livelocks and horizontal-rule border truncation, label action scopes, and emit opening approval cards before `session.ready` (#198, #212, #229, #273, #275, #286, #288).
- Prevented false permanent freezes on transient validation failures, Rex local layout listing errors, and tmux screen-capture failures, while fixing Claude turn locks, paste-wrapper prompt correlation, post-freeze interrupt completion, and zero-turn lazy Pi sessions (#228, #256, #258, #265, #278, #344, #353, #374).
- Migrated Antigravity (`agy`) hooks to the updated flat-array schema (`agy >= 1.5.22`) with `agy`/`codex` subagent guards, scoped `PostToolUse` permission pruning with flapping-watcher fallback polling, and restricted `install-tmux-hooks --uninstall` cleanup to hook state (#254, #295, #364).
- Fixed cross-backend and cross-host local logic defects, routed prefixed `tab.list`/`pane.list` to the owning backend, gated overview attach, companionless launch, and Pi degraded fallback on `BackendCapabilities`, keyed `catalogInFlight` by `cwd`, and passed `deps.host` to passive quota and command publishing (#213, #345, #351, #352, #355, #360, #370).
- Hardened Codex daemon-mode session resolution and launch/timeline parsing (`--no-daemon`, Braille splash, injected context, null exit codes), recovered stale Pi UDS directories, fixed macOS/Linux process and TTY enrichment, bounded Rex stale remote facts and close latency, and fixed allowlisted generic CLI agent discovery across backends (#203, #218, #259, #260, #261, #268, #282, #348, #350, #357).
- Fixed issues found in pre-release QA against real CLIs: a Claude Code prompt stopped before any reply no longer leaves the chat busy or freezes it as a branch, hook Deny confirmation correlates PostToolUse events by a session-salted tool-input hash instead of tool name alone, hook confirmation stops at turn boundaries, frozen chats no longer hold their pane in the Mux overview (so Chat opens a fresh writable chat), delayed Turn-1 transcripts no longer duplicate the user bubble, and Rex hook-approval takeover sends no screen keys (#375, #383, #384, #386, #387, #388, #390, #392, #396, #397, #398).
- Fixed Paseo structured `ProviderContent` prompt attachments, background notification sampling and live-chat deduplication, stale-overview recovery on reconnect, mobile layout and accessibility labels/states, unfocused polling, and model popover capability copy (#200, #202, #208, #257, #264, #267, #269, #274, #285, #290, #296).

### Behavior Changes

- Claude Code synchronous `PermissionRequest` hook approvals are **enabled by default** (when optional hooks are installed on Claude Code `>= 2.1.332`), with `hookApprovalWaitSeconds` defaulting to `30` seconds (valid values: `0`, or `5`–`120`; waits only while someone is actively viewing the bound chat, with subagent prompts capped at 10 s); set `hookApprovalWaitSeconds` to `0` under **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** to disable synchronous hook decisions and use terminal-screen fallback only (#362, #366).
- Hook-first status detection (`preferHookStatus`) is opt-in and **disabled by default** (`false`) under **Settings → Plugins → Mux → Experimental → Hook-first status detection (Experimental)**, keeping terminal screen detection as the default until explicitly enabled (#363, #367).
- Live model and thinking-level controls moved into Paseo's native composer picker, replacing the removed top-level model pill (#210, #321).
- Plain terminal panes are now included under the `Status: All` filter in the Mux overview (#199).
- Removed `@getpaseo/plugin@0.11.2` compatibility shims and declared `requirements.app >= 0.20.0` in `plugin/paseo-plugin.json` (#201).
- Transient backend or session validation failures now mark a chat disconnected for automatic recovery rather than permanently freezing it read-only (#278, #353).

### Experimental

- Marked the **Rex** backend and **Generic** adapter as **Experimental** and feature-frozen: both receive security fixes only, will not add new features, and are not required targets for new plugin capabilities (#315, #316).
- Shipped hook-first status detection (`preferHookStatus`, default `false`) as an **Experimental** opt-in setting for local panes while shadow-comparison diagnostics validate hook-vs-screen parity (#363, #367, #374).
