# Using paseo-mux

Setup is in the [README](../README.md); fixes for specific messages are in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Providers

Each chat belongs to one Mux provider. The provider is picked by the agent the backend detects in the pane.

| Provider | Agent | Timeline | Input and Stop | Extras |
|---|---|---|---|---|
| **Claude Code (Mux)** | `claude` | Claude's JSONL transcript | Typed into the pane; `Esc` stops | Context and quota telemetry, `/` commands, images, steer, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Codex (Mux)** | `codex` | Codex rollout file | Typed into the pane; `Esc` stops | Same as Claude Code |
| **Antigravity (Mux)** | `agy` | agy transcript | Typed into the pane; `Esc` stops | Same; quota shows in Context Window (refresh via `/refresh-quota` or Command Center) |
| **Pi (Mux)** | `pi` | Pi session file | Pi input companion UDS; falls back to degraded backend input (best-effort screen draft check; `Esc` stops) | Live model/thinking controls & native abort (with companion) |
| **Generic (Mux · Experimental)** | allowlisted generic CLIs (`omp`, `opencode`, `gemini`, `aider`) | Screen samples | Typed into the pane; `Esc` stops | Attach-only (no launch, restart, or approval cards); unknown programs stay plain terminals |

Every agent keeps running in its herdr-core, Rex (Experimental) or tmux pane. Paseo and the terminal talk to the same process, so you can switch between them at any time.

> **Experimental backends & adapters:** **Rex** and **Generic** are marked **Experimental** — both are functional and usable, but have narrower coverage and lower stability than `tmux` / `herdr-core` and Claude Code / Codex / Antigravity / Pi, and their interfaces may change.

## The Mux screen

Open **Mux** from Paseo's sidebar, the command center, or the **Mux** pill in any Mux chat's composer (composer pills and active-reading unread suppression require Paseo app `>= 0.20.0`). On Paseo hosts that support plugin subscriptions, the overview receives live push updates while in the foreground and active; otherwise it refreshes every 10 seconds (pausing when backgrounded, unfocused, or idle for 5 minutes on desktop, and refreshing immediately when you return; consecutive fetch errors back off exponentially up to 60 seconds). When the current Paseo host disconnects or the overview subscription is reconnecting for more than 1.5 seconds while showing cached data, the header switches to a non-green **Reconnecting… · updated …** status and temporarily disables **Close pane** and **Restart** (viewing details and opening chats stay enabled). As soon as the host comes back online in the foreground, Mux resets retry backoff and immediately re-syncs the overview and active-viewer unread leases (rate-limited against rapid flapping).

- **Header**: refresh, **+ New**, and a one-line backend status (which backends answered, and how many expected or failing backends are down; in **Auto** mode, unconfigured backends that are simply not installed or not running stay muted and do not count as `down`). Tap the status for details.
- **Needs you**: when an agent is blocked on a dialog or approval, a call-out names it; **Show** filters to those agents and **Next** jumps to the next blocked pane.
- **Finished (green dot)**: when a background agent finishes a turn while you are not viewing its pane or chat, a green dot appears on its row and it counts under **Finished**. Opening the pane or its chat clears the dot (stored on the daemon so desktop and phone stay in sync); turns that finish while you are already viewing the chat are not marked unseen. On desktop, viewing requires the Paseo window to be focused (switching apps or locking releases it, and so do 5 minutes without keyboard, pointer or touch input in the focused window; any input takes it back). On the phone there is no idle timeout: an open chat counts as viewed while Paseo is in the foreground and the screen is unlocked.
- **Search and filters**: search matches names, project, host, backend, workspace/tab/pane, harness, program, folder, and pane id. A single horizontal row of **Status** pills (All, Needs you, Finished, Working, Idle, Terminals) shows counts; empty ones are hidden. **All** is every pane, the ones with no agent included. Use the **Filter** button beside search to open **Filter panes** for **Host** and **Backend** filters (active non-All filters show `Filter · N` and a dismissible `×` pill in the status row).
- **Grouping and sorting**: by default, panes are grouped by **Project** (`A → Z`, local and matched Paseo hosts prioritized ahead of unmatched remote hosts), using a meaningful workspace name, else the repository or folder name from the working directory (normalizing `.worktrees/<name>` paths to the parent repo), else the fallback workspace label (fallback groups sort last). Each section lists its panes with status indicator on the agent icon, where the pane is, and last activity or cache countdown (in warning colour when it needs attention). Under **Project**, section headers show backend badges (and a host badge when remote or multi-host) plus **+** to start a new agent or terminal; empty workspaces remain visible under **Project** when filtering **All** with no search. Tap the sort button beside the search box to open **Sort & group** (per-host filters, search, and sort persist in memory for the current session):
  - **Project** (*Workspace or repo folder*) — default `A → Z` (`A → Z` / `Z → A`).
  - **Host** (*Local machine and remote peers*) — default `Local first (A → Z)` (`Local first (A → Z)` / `Remote first (Z → A)`).
  - **Agent** (*Harness or terminal*) — default `A → Z` (`A → Z` / `Z → A`; plain **Terminals** always last).
  - **Backend** (*herdr-core, Rex (Experimental), tmux*) — default `Default order` (`herdr-core`, `Rex (Experimental)`, `tmux`) or `Reverse order` (unknown **Other** always last).
  - **Activity** (*Recency of last activity*) — default `Newest first` (`Newest first` / `Oldest first`). Buckets: `Active now` (working agents or activity ≤ 15 min), `Last hour`, `Today`, `Earlier`, and `No recent activity` (always last).
  - Within each section, rows sort by status urgency (`Blocked` → unseen `Finished` → `Working` → `Idle`/`Done` → `Unknown` → plain terminals), then most recent activity, then name, then backend order (when grouped by **Activity**, rows sort by activity timestamp first).
- **Harness icon**: each agent row shows Paseo's official icon and the name of the adapter that drives its chat: Claude Code, Codex, Antigravity or Pi. Any other agent (driven by the **Generic (Experimental)** adapter) shows its program's icon where Paseo has one (opencode, omp), else a robot, with the program name and an **Experimental** tag. A chat attached through the generic adapter keeps the robot even if the pane is later detected as Claude Code, because the generic adapter still drives it.
- **Tap a row (or click Chat)** to open the agent's chat. If it has none yet, Mux attaches a chat to the running process (nothing new is started) and loads its earlier conversation.
- **Panes with no agent** (a shell, an editor, a build) are listed in each group along with the agents; the **Terminals** chip shows only them. On `tmux` and `herdr-core`, tapping **Terminal** opens the pane as a Paseo terminal (also reachable via the **Terminal** pill in any Mux chat composer; Rex (Experimental) blocks are GUI-managed and have no interactive CLI attach command — open them in the Rex app). Mux never types into a plain shell.
- **⋯** on a row opens its details (`PaneSheet`): exact times and ids (`Process` PID/TTY and unified `Pane ID`), the attach command (or quoted `rex` focus command) with **Copy**, **Open in terminal** (`tmux` and `herdr-core` only), **Restart** (asks first, local panes only), **Close pane** (asks first, local panes only), and **Archive duplicate chats**. Before closing a pane, the daemon re-verifies live (uncached) that `terminalId` and `paneId` still match and that the pane still runs the same agent/session or process instance (PID + start time); for a plain interactive shell, running a command that finishes and returns to the same shell prompt still matches, while a running foreground program or restarted shell counts as changed. If the pane changed, nothing is closed or archived and the overview refreshes; if live process inspection fails, Mux reports why and asks for an explicit **Close anyway** confirmation.
- **Closing a terminal opened from Mux** only detaches. The Paseo terminal runs the backend's attach command (`tmux attach`, `herdr-core attach`), so when Paseo warns that closing will stop the running process, the process it stops is that attach client. The pane and its agent keep running; reopen it from the Mux screen. Paseo shows this warning for every terminal and plugins can't change it.
- **+ New** (header, or **+** on a workspace) picks what to run (Claude Code, Codex, Antigravity, Pi, or a plain **Terminal**) and where (an existing workspace from the grouped radio card, or **New folder…** at the bottom). An agent opens in its chat; a terminal opens as a Paseo terminal (`tmux` / `herdr-core` only).

Only backend workspaces and panes are listed. Paseo's own workspaces and chats that aren't bound to a pane never appear here.

Folder fields suggest folders the backends and Paseo already know, then subdirectories as you type. A leading `~` is expanded on the daemon host, using the daemon user's home.

### Sidebar and workspace status badges

- **Mux sidebar row**: shows live attention count pills across all Mux workspaces (matching the Mux screen): a warning badge (`!` icon + count) for **Blocked** agents (**Needs you**) and a success badge (`✓` icon + count) for agents with unseen **Finished** turns. Badges are hidden when their count is zero.
- **Paseo workspace rows**: on Paseo's own sidebar workspace list (when the host supports workspace row badges), Mux shows matching warning (**Blocked**) and success (**Finished**) count badges for **local** Mux panes whose working directory belongs to that Paseo workspace. Matching uses the longest matching workspace directory prefix without crossing a `.worktrees` segment below the workspace root (so a worktree checkout never bleeds into its parent repo's workspace, while a workspace rooted inside `.worktrees/<name>` still matches its own subdirectories). Remote panes are always excluded.

### Keyboard shortcuts

Mux registers actions and default keybindings in Paseo (`Mod` is `Cmd` on macOS and `Ctrl` on Linux/Windows; requires Paseo app `>= 0.20.0`, while older `0.19.x` hosts fall back to command center entries for **Open Mux home** and **Refresh Antigravity quota**):

| Shortcut | Command Center action | Scope | Effect |
|---|---|---|---|
| `Mod+Shift+M` | **Open Mux home** | Global | Opens the Mux screen |
| `Mod+Shift+J` | **Jump to next blocked Mux agent** | Global | Cycles through blocked panes (skipping ones already viewed when starting a cycle); opens a local bound chat directly, or opens the Mux screen focused on the pane |
| `R` | **Refresh Mux overview** | Mux screen (`mux-overview`) | Refreshes the local overview and in-scope remote hosts |
| `Mod+Shift+U` | **Refresh Antigravity quota** | Global | Runs an explicit Antigravity (`agy`) quota refresh |

## Chatting

- **Sending.** A message is accepted while the agent is idle. While it is working, Claude Code, Codex, Antigravity and Pi take a **steer** (Paseo's send-while-running) and Mux types it into the running turn. Before writing to Claude Code, Codex or Antigravity, Mux checks the terminal input box (using ANSI attributes on tmux and Rex to tell dim placeholder hints apart from real drafts) and refuses if a draft, shell/bash mode or completion menu is already open — note that `herdr-core`'s `terminal.read` returns plain text without ANSI colors, so single-line drafts on herdr-core are not caught (multi-line drafts, bash mode and open menus are still refused). Mux also runs a lexical pre-check across all backends refusing prompts that end in `@word` or start with `!`; `/command` prompts stay allowed.
- **Images and files.** Images are pasted into Claude Code, Codex and Antigravity the way their TUIs accept them; uploaded files are sent as paths.
- **Approvals.** When Claude Code, Codex or Antigravity stops on a confirmation dialog, Paseo shows a scoped approval card: `[Allow once]` / `[Deny]` when the dialog offers a one-time yes, `[Trust folder]` / `[Deny]` for persistent workspace-trust prompts (explicitly prefaced as saved for the folder), or `[Deny]` only (omitting Allow) when the screen is unrecognised, cut off on screen or truncated to fit the card, or offers no one-time allow or workspace-trust option (for example only session/persistent/deny options). When optional Claude Code lifecycle hooks are installed on a local pane and a single validated `PermissionRequest` for `Bash` matches the live terminal dialog, the approval card displays the full sanitized command (with control, ANSI escape, and Unicode bidi characters visibly escaped, and head+tail with omitted counts when too long for the card) while keeping cut-off/truncated Allow refusal and overview privacy unchanged. Before pressing anything Mux re-reads the screen (and re-verifies the matching hook record when a card is hook-backed): if the dialog, hook record, or scope changed, is cut off or truncated, or the highlighted option isn't a one-time yes (or the workspace-trust answer on a `[Trust folder]` card), Allow is refused with zero keys sent so you inspect and answer in the terminal (Deny / `Esc` still works). Pi and Generic (Experimental) leave dialogs in the terminal and show a "needs approval" notice.
- **Stop** re-verifies the foreground process and pane writability (refusing copy-mode, dead panes, and hidden password prompts without sending keys) and sends `Esc` once (never auto-resends, so consecutive `Esc` never opens Claude Code's rewind UI), then watches briefly and warns (`Interrupt has not ended the turn`) if the agent keeps working across `herdr-core`, `Rex`, and `tmux` (Pi: the companion aborts the turn, or `Esc` in degraded backend fallback). Pi keeps running either way.
- **Delivery.** Before writing to a `tmux` or `Rex` pane for Claude Code, Codex or Antigravity, Mux re-checks that the same agent process still runs in the pane and is not waiting for approval or still starting (if not, it refuses and writes nothing). On a normal message whose input box Mux recognises, it then sends in two steps: it pastes the text, re-reads the screen, and presses Enter only if the input box holds exactly that text and no completion menu or bash mode opened; otherwise the text stays unsent in the terminal for you to submit or clear. A steer on `tmux`/`Rex`, a `tmux`/`Rex` message whose input box Mux cannot recognise, and every Claude Code, Codex or Antigravity message on `herdr-core` go through the backend's own prompt call instead: after the checks above, the backend writes the text and presses Enter without re-reading the screen in between. Whenever submission is refused after pasting or delivery is uncertain, Mux says so and never sends the message again. For **Pi** without the input companion (or on remote panes), Mux runs a best-effort visible-screen check for drafts in Pi's editor before delivering through the backend, without exact dialog guards, native abort, or live model/thinking switching.
- **Terminal to Paseo.** Messages you type in the terminal show up in the chat as the agent records them. Replies arrive a message at a time, not token by token.

### Generic (Experimental) screen samples

Generic (Experimental) chats have no transcript. They show one screen sample on open and at most one fresh sample each time a turn ends, plus the prompts you sent from Paseo. Open the terminal for continuous output.

## Read-only chats

A chat goes read-only when Mux can no longer be sure who it would be typing to. It shows a warning naming the reason, keeps its history, and never sends input again.

| Notice | Cause | What to do |
|---|---|---|
| The bound agent was replaced | Another process took over the pane, or the agent was restarted, `/reload`ed or replaced | Open the current agent from the Mux screen |
| The native session changed | You ran `/new`, `/resume`, `/fork` or similar in the terminal | Open the current conversation from the Mux screen |
| … agent unavailable | The pane closed or the backend restarted | Start a new agent |
| … already open in another conversation | Another live chat owns this agent | Close or archive the other chat |
| This pane is handled by another provider | The backend now detects a different agent kind | Open it again from the Mux screen |
| Input companion unavailable (Pi) | A loaded companion failed handshake with a non-recoverable error (for example outdated, insecure socket, or non-interactive session). *(When no companion is loaded on `herdr-core`, `Rex`, or `tmux`, Pi runs in **degraded** backend fallback rather than freezing read-only; transient companion or backend timeouts pause input temporarily without freezing.)* | See [Pi is degraded or read-only](TROUBLESHOOTING.md#agent-is-read-only) |

**Restart to enable input** (a row's **⋯**, idle agents only) sends SIGTERM, waits up to 5 s, starts the agent again in the same pane resuming the same session, opens a fresh chat and archives the old one. Archived chats can be restored from Paseo's archive.

If the backend connection drops or a backend, process-check, or companion timeout happens (including while opening a chat), the chat stays active with input paused ("Disconnected from …") rather than freezing read-only, sends nothing while disconnected, and resumes on its own once validation succeeds. A turn that stays disconnected for 60 s is marked failed; the agent may still be running in the terminal.

## Remote hosts (`herdr-core` & `Rex (Experimental)`)

When `herdr-core` or `Rex` (Experimental) exposes panes running on remote machines (`hc:<machine>/<addr>` or `rex:<host>/block:<uuid>`), Mux lists them alongside local panes under the **Host** filter and supports cross-host chat attach directly from the Mux screen.

- **Remote deployment requirement.** To open or attach Paseo chats for remote panes, the remote machine must run its own **Paseo daemon** with **`paseo-mux` installed** (`npm install -g @getpaseo/cli && paseo plugin install git:evilgaoshu/paseo-mux:plugin`) and a reachable terminal backend (`herdr-core`, `Rex`, or `tmux`), and that daemon must be connected as a host in your Paseo app.
- **Remote host matching & aliases.** Mux resolves the remote `<machine>` / `<host>` name against your other configured Paseo hosts (excluding the current host) with **exact, case-sensitive** matching (no fuzzy matching):
  1. **Explicit remote host alias first.** If you saved an alias mapping `<machine>` -> Paseo `serverId` (host-scoped in Mux settings), Mux uses that target host (`serverId`, not its mutable label) — which also lets `herdr-core` and `Rex` match the same Paseo host simultaneously under different names (for example `homelab` and `user@10.0.0.5`). If an alias points to a host that is no longer configured, or to the current host, Mux treats it as **unmatched** and never falls back to guessing.
  2. **Exact label or `serverId` fallback.** When no alias is set for `<machine>`, Mux checks for a single non-self Paseo host whose **label** or **`serverId`** equals `<machine>`. If more than one non-self host matches (including a label/serverId collision), Mux reports an ambiguous match and refuses to guess.
  - To add an alias without renaming your Paseo host, tap **Map host** on an unmatched remote section, **Map to Paseo host** in a remote pane's **⋯** sheet, or manage aliases in **Settings → Plugins → Mux → Remote host aliases**. Aliases are only saved when you explicitly confirm them. Remote workspace, tab, and pane IDs keep the backend's original `<machine>` / `<host>` name unchanged.
- **Probing & first-attach history delay.** Online matched remote hosts are probed every **30 seconds** while in the active Host/Backend filter scope and while the window is foreground and attended (paused when backgrounded/blurred/idle or when filtered to `tmux`). While a remote host's initial probe is still loading, tapping a row waits rather than falling back to opening a terminal. On the **first cross-host attach**, the client binds via Paseo's core multi-host API (`getPaseoClient`) and cannot call the remote plugin's `mux.chat.ready` RPC directly, so the chat opens immediately and the remote daemon replays prior conversation history after its **5-second** fallback delay (Mux shows a toast: *"Chat attached on the other host. Its history can take a few seconds to appear."*). While you read an open remote chat, Paseo also renews the local active-viewer lease so the local Mux overview suppresses stale **Finished** dots.
- **Machine-qualified IDs & remote limits.** Remote `herdr-core` workspaces and tabs carry the machine prefix (`hc:<machine>/ws:<spaceId>`, `hc:<machine>/tab:<spaceId>:<tabId>`) and remote `Rex` IDs carry the host prefix (`rex:<host>/session:<uuid>`, `rex:<host>/window:<uuid>`, `rex:<host>/block:<uuid>`). Remote panes cannot be restarted or closed from the local daemon, and **+ New** cannot start an agent inside a remote workspace (start it from that host's own Paseo). For `herdr-core` remote panes, **Open in terminal** (`herdr-core attach <machine>/<addr>`) works even without a remote Paseo daemon; `Rex` blocks have no CLI terminal attach.

## Settings

**Settings → Plugins → Mux**, or **Mux settings** from the command center.

| Setting | Default | Effect |
|---|---|---|
| **Backend mode** | `Auto (herdr-core + Rex (Experimental) + tmux)` | Lists every backend that answers. A process seen by two backends is listed once, preferring `herdr-core`, then `Rex (Experimental)`, then `tmux`. `herdr-core only`, `Rex (Experimental) only` and `tmux only` restrict discovery and launch to that backend. |
| **Default launch backend** | `Auto (herdr-core → Rex (Experimental) → tmux)` | Shown only when **Backend mode** is `Auto`. Picks the default target backend for **+ New** (`Auto`, `herdr-core`, `Rex (Experimental)`, or `tmux`). Under `Auto`, reusing an existing local workspace at the same folder checks `herdr-core` → `Rex` → `tmux`, while creating a new workspace prefers backends with interactive terminal attach (`herdr-core` → `tmux` → `Rex`). Ignored under single-backend modes. |
| **herdr-core socket path** | Empty (`auto`) | Explicit Unix socket path for `herdr-core` (`hc`). Empty uses `HC_SOCKET`, else `${XDG_RUNTIME_DIR}/herdr-core/${HC_SESSION:-default}.sock`, else `${XDG_STATE_HOME:-~/.local/state}/herdr-core/${HC_SESSION:-default}/${HC_SESSION:-default}.sock` (macOS / unset `XDG_RUNTIME_DIR`). When edited or stale, **Apply paths → Save** appears automatically. |
| **Rex binary path (Experimental)** | Empty (`auto`) | Explicit path to the Superlogical `rex` CLI (Rex is experimental; `~` expands to the daemon user's home). Empty searches the daemon's `PATH`, `~/.local/bin/rex`, and standard install locations (`~/Library/Application Support/com.superlogical.rex/.../Rex Server.app`, `/Applications/Rex.app`, `/opt/homebrew/bin/rex`, `/usr/local/bin/rex`, `/usr/bin/rex`), showing the detected path & version inline. Rex is always probed with `--autostart=false` (`REX_AUTOSTART=0`) and never auto-started. When edited or stale, **Apply paths → Save** appears automatically. |
| **Remote host aliases** | Empty (`{}`) | Explicit, case-sensitive mapping from a remote `herdr-core` or `Rex (Experimental)` machine name to a non-current Paseo host's `serverId` (host-scoped). Overrides exact label matching and lets different backends map to the same Paseo host. |
| **Agents: Claude Code / Codex / Antigravity (agy) / Pi** | On (each) | Off: no new discovery, import or launch for that agent. Open chats keep working. |
| **Compact tool & thinking activity** | On | Collapses consecutive thinking, shell, and read steps into one expandable row. File edits keep native diff cards. Applies to newly opened or reloaded chats. |
| **Native notifications** | On | Notifies when a Mux agent needs approval or finishes a turn while you are not viewing its chat. While no client is watching the Mux screen, the daemon samples backends every **30 seconds** in the background (stopping completely with zero background sampling when turned off). Because background sampling runs every 30 seconds, a very short turn that starts and finishes between two samples can be missed. For local panes with a running Paseo chat session that Paseo already notifies for, Mux skips duplicate notifications; unbound panes, unloaded chats (for example after a daemon restart), adapters without native approval cards, and remote panes still notify via Mux. Opening a notification focuses the pane with a direct **Open chat** action and explains if the state has since changed, is unknown, or the pane closed — without ever sending keys or approvals. |
| **Approvals: Hook approval wait (seconds)** | `30` | Configures how long Claude Code's synchronous `PermissionRequest` hook waits for a Paseo decision before falling back to the terminal dialog. Set to `0` to disable synchronous hook decisions (always fall back immediately to the terminal dialog), or an integer `5`–`120` seconds (subagent prompts are capped at `10` s). |
| **Session hooks** | — | Inspects optional session hook status for Claude Code, Codex, Antigravity (agy), and Pi, and provides explicit **Install hooks** and **Remove hooks** actions (also accessible from **Hooks** on the Mux screen). Every write or removal lists the exact files to create, update, modify, or remove for confirmation before touching disk; hooks are never modified automatically. |
| **Pi input companion** | — | Shown when **Pi** is enabled. Reports companion state and provides explicit **Install**, **Update**, or **Replace** actions. |
| **Diagnostics** (**Health check → Run check**, **Bug report info → Copy diagnostics**) | — | On-demand health check (never auto-run or polled) showing Environment (plugin, Paseo, and Node versions), Terminal backends, Agents (enabled state, CLI version, compatibility warnings, input companion status with Install/Update/Replace actions, and optional session hook status with copyable setup command), and Configuration (Paseo usage polling check), plus a redacted JSON report for bug reports. |

The plugin reads the **daemon's** environment, not your shell's: set `HC_SOCKET`, `HC_SESSION` or `PATH` where the daemon starts. It never starts or stops a backend.

## Session hooks (optional)

Optional session hooks tell Mux exactly which transcript belongs to which pane (without them Mux matches transcripts by process and folder, which can be ambiguous when several agents share one folder). Hooks are strictly opt-in and are **never installed, updated, or removed automatically**.

Install or remove them in either of two ways:
- **In Paseo:** open **Hooks** on the Mux screen or go to **Settings → Plugins → Mux → Session hooks**, then click **Install hooks** or **Remove hooks**. Before touching disk, Mux displays an inline confirmation banner listing every file that will be created, updated, modified, or removed (preserving custom user hooks and foreign files).
- **From the CLI:** run `node plugin/scripts/install-tmux-hooks.mjs --optional` (or `--uninstall` to remove).

For Claude Code, the installer version-gates hook registrations while preserving any existing user hooks on the same events:
- **Claude Code `>= 2.1.332`**: registers a **synchronous** `PermissionRequest` hook (`timeout: 150`, upgrading any prior `async: true` entry in-place) alongside the `async: true` lifecycle hooks (`UserPromptSubmit`, `PostToolUse`, `PostToolUseFailure`, `Stop` on `>= 2.1.75`; `StopFailure` on `>= 2.1.78`; `Interrupt` on `>= 2.1.335`).
- **Claude Code `2.1.75`–`2.1.331`**: keeps `PermissionRequest` as `async: true` (display-only enrichment; downgrades a synchronous entry back to `async: true`) alongside the `>= 2.1.75` / `>= 2.1.78` async lifecycle hooks.
- **Claude Code `< 2.1.75` or unknown `claude --version`**: registers `SessionStart` only (fail-closed so Claude never opens a Settings Warning menu).

Only `Bash`, `Edit`, `Write`, and `NotebookEdit` use the local private `0600` Unix socket (`${XDG_STATE_HOME:-~/.local/state}/paseo-mux/hook/s`, or `/tmp/pmx-hk-<uid>-<hash8>/s` when the primary path exceeds 100 UTF-8 bytes) for synchronous `PermissionRequest` decisions. Every other tool (including interactive tools such as `AskUserQuestion` and `ExitPlanMode`), oversized `tool_input` (> 8 KiB), and any unreachable socket, timeout, or error condition exits `0` with empty stdout and falls back to the terminal dialog (writing the legacy `perm` event file on fallback, never on `cancelled`). Allow emits one-time `behavior: "allow"` only (never `updatedPermissions` or `updatedInput`). Control the wait window in **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** (default `30`, `0` to disable or `5`–`120` seconds; subagent prompts are capped at `10` s). Restart agents after installing.

- **What hook data is stored locally** (all under `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/`, directory mode `0700`, file mode `0600`):
  - `{tmux,hc,rex}-sessions/`: one JSON file per pane/block recording the pane ID, agent kind, native session ID/path, parent PID ancestry, and timestamp.
  - `{tmux,hc,rex}-events/`: immutable per-event JSON files for Claude lifecycle hooks recording pane ID, agent kind, event name, `sessionId`, hook start timestamp, parent PID ancestry, optional `agentId` (for subagent approval prompts), optional `toolName` / `toolUseId`, and `toolInput` **only** on `PermissionRequest` (capped at 8 KiB; oversized inputs are flagged `toolInputTruncated: true` without storing partial input). Prompt text, tool output, error text, and assistant replies are **never** stored.
  - `hook/s` (or `/tmp/pmx-hk-<uid>-<hash8>/s` fallback when the primary path exceeds 100 UTF-8 bytes): local `0600` Unix domain socket in a `0700` directory used by the synchronous Claude `PermissionRequest` hook.
  - `claude-quota.json` (when the optional Claude statusLine helper is installed and no custom user statusLine exists): rate-limit percentages and reset timestamps.
- **How long it is kept (TTL & automatic cleanup)**:
  - `PermissionRequest` event files (and their `toolInput`) are deleted automatically as soon as the request is resolved by a subsequent `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `Interrupt`, or `UserPromptSubmit` event (or scrubbed on read if async hooks completed out of order).
  - All lifecycle event files expire after **30 minutes** and are capped at **24 files per pane** and **256 files per backend directory** (oldest files pruned automatically).
- **How to delete it**:
  - Open **Hooks** on the Mux screen or **Settings → Plugins → Mux → Session hooks**, click **Remove hooks**, and confirm the listed files (or run `node plugin/scripts/install-tmux-hooks.mjs --uninstall`). Both remove all managed hook registrations (including all 8 Claude hook events and both legacy `async: true` and synchronous `PermissionRequest` entries), managed hook scripts, and hook-written state (`*-sessions/`, `*-events/`, `claude-quota.json`, plus the `hook/` socket directory and any `/tmp/pmx-hk-*` fallback) while preserving your own hooks and unrelated files.
  - `node plugin/scripts/uninstall-hooks.mjs` (or `paseo plugin remove paseo-mux`) removes every hook, event/session cache, hook socket directory (`hook/` and `/tmp/pmx-hk-*` fallback), attachment cache, and Pi companion the plugin installed.
  - You can also delete `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/{tmux,hc,rex}-events/` manually at any time.

## For orchestrators: identifying Mux agents

External orchestrators and scripts inspecting Paseo agents (for example via `paseo.agents.list()`) can identify Mux-backed chats from `agent.metadata.mux`.

The plugin writes under the top-level `"mux"` key (`MUX_METADATA_KEY`) with schema `version: 1` (`MUX_METADATA_VERSION`), defined in `plugin/shared/contracts.ts`. Check `agent.metadata?.mux?.version === 1` before reading fields.

| Field | Type | Meaning |
|---|---|---|
| `version` | `1` | Schema version (`MUX_METADATA_VERSION`) |
| `backend` | `"herdr-core" \| "rex" \| "tmux"` | Terminal backend owning the pane |
| `terminalId` | `string` | Backend-prefixed terminal id (`hc:…`, `hc:<machine>/…`, `rex:…`, `rex:<host>/block:…`, `tmux:…`) |
| `paneId` | `string \| null` | Backend-prefixed pane id (for example `hc:…`, `rex:block:…`, `tmux:%0`), or `null` when unavailable |
| `workspaceId` | `string \| null` | Backend-prefixed mux workspace id (for example `hc:ws:…`, `hc:<machine>/ws:…`, `rex:session:…`, `tmux:ws:$0`), or `null` — **not** Paseo's `workspaceId` |
| `harness` | `string` | Mux adapter id (`claude`, `codex`, `agy`, `pi`, `generic`, …) |
| `outcome` | `"active" \| "readonly"` | `"active"` once the chat validated its pane; `"readonly"` after the chat froze. Closing or archiving the chat leaves the last value |
| `sessionRef` | `{ kind: string; value: string } \| null` | Native agent session reference when known, else `null` |
| `canConfigureModel` | `boolean` *(optional)* | Whether this validated session supports live model/thinking switching from Paseo (`true` only for active sessions on an adapter with live configuration and a non-degraded local control channel, currently local Pi with an active companion; `false` for terminal-only adapters, degraded fallback, remote panes, or `"readonly"` chats; omitted by older plugin versions) |

Important semantics:

- **Last value observed by the plugin, not live liveness.** `metadata.mux` is updated when an open chat validates its pane, whenever the session freezes to `"readonly"`, and when `sessionRef` or the bound terminal changes. A closed or archived chat keeps its last value, so `outcome: "active"` alone does not mean a live, bound chat: check Paseo's own agent `status` (and `archivedAt`) for that.
- **No live polled runtime state.** Transient state such as `inputReady` or working/idle status is intentionally excluded to avoid stale or misleading metadata.
- **Best-effort mirroring.** Writing `metadata.mux` requires Paseo host support for entity metadata. A failed write is retried a few times with backoff; if the host does not support it, the session continues unaffected and `metadata.mux` may be absent or stale.

## Limits

- Images, files and text only; no other attachment types.
- Leftover terminal drafts are caught before sending on `tmux` and `Rex`, and both `tmux` and `Rex` verify pasted text before pressing Enter (refusing completion menus or bash mode). On `herdr-core`, `terminal.read` returns plain text without ANSI colors, so single-line drafts cannot be distinguished from placeholder hints and are not blocked (multi-line drafts, bash mode and open menus are still caught); typing in the terminal mid-send can still interleave on `herdr-core` and `Rex`.
- Rex (Experimental) blocks are GUI-managed and have no interactive CLI attach command, so **Terminal** (`Open in terminal` in **⋯** details) is only available for `tmux` and `herdr-core` panes.
- Generic (Experimental) shows screen samples, not a transcript.
- Context-cache estimates are for Anthropic models only and are always marked "est.".
- Custom or proxy models whose context window size is not reported in the transcript or local model cache show used tokens (`Context: … tokens`) in the Context Window details without fabricating a limit or percentage (Paseo's circular context meter only fills when both used and max tokens are known).
