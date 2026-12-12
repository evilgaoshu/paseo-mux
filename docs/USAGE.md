# Using paseo-mux

Setup is in the [README](../README.md); fixes for specific messages are in [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Providers

Each chat belongs to one Mux provider. The provider is picked by the agent the backend detects in the pane.

| Provider | Agent | Timeline | Input and Stop | Extras |
|---|---|---|---|---|
| **Claude Code (Mux)** | `claude` | Claude's JSONL transcript | Typed into the pane; `Esc` stops | Context and quota telemetry, `/` commands, images, steer, `[Allow]`/`[Deny]` cards |
| **Codex (Mux)** | `codex` | Codex rollout file | Typed into the pane; `Esc` stops | Same as Claude Code |
| **Antigravity (Mux)** | `agy` | agy transcript | Typed into the pane; `Esc` stops | Same; quota shows in Context Window (refresh via `/refresh-quota` or Command Center) |
| **Pi (Mux)** | `pi` | Pi session file | Pi input companion UDS; falls back to degraded backend input (best-effort screen draft check; `Esc` stops) | Live model/thinking controls & native abort (with companion) |
| **Generic (Mux)** | anything else | Screen samples | Typed into the pane; `Esc` stops | — |

Every agent keeps running in its herdr-core, Rex or tmux pane. Paseo and the terminal talk to the same process, so you can switch between them at any time.

## The Mux screen

Open **Mux** from Paseo's sidebar, the command center, or the **Mux** pill in any Mux chat's composer (composer pills and active-reading unread suppression require Paseo app `>= 0.20.0`). It refreshes every 10 seconds while in the foreground and active (pausing when backgrounded, unfocused, or idle for 5 minutes on desktop, and refreshing immediately when you return; consecutive fetch errors back off exponentially up to 60 seconds).

- **Header**: refresh, **+ New**, and a one-line backend status (which backends answered, how many are down). Tap the status for details.
- **Needs you**: when an agent is blocked on a dialog or approval, a call-out names it; **Show** filters to those agents.
- **Finished (green dot)**: when a background agent finishes a turn while you are not viewing its pane or chat, a green dot appears on its row and it counts under **Finished**. Opening the pane or its chat clears the dot (stored on the daemon so desktop and phone stay in sync); turns that finish while you are already viewing the chat are not marked unseen. On desktop, viewing requires the Paseo window to be focused (switching apps or locking releases it, and so do 5 minutes without keyboard, pointer or touch input in the focused window; any input takes it back). On the phone there is no idle timeout: an open chat counts as viewed while Paseo is in the foreground and the screen is unlocked.
- **Search and filters**: search matches names, workspace/tab/pane, program and folder. The chips (All, Needs you, Finished, Working, Idle, Terminals) show counts; empty ones are hidden. **All** is every pane, the ones with no agent included.
- **Workspaces** come from the backends, in their own order. Each section lists its agents with status glyph and word, where the pane is, and the last activity or cache countdown (in warning colour when it needs attention). When more than one backend is active, the section shows a backend badge.
- **Harness icon**: each agent row shows Paseo's official icon and the name of the adapter that drives its chat: Claude Code, Codex, Antigravity or Pi. Any other agent shows its program's icon where Paseo has one (opencode, omp), else a robot, with the program name. A chat attached through the generic adapter keeps the robot even if the pane is later detected as Claude Code, because the generic adapter still drives it.
- **Tap a row** to open the agent's chat. If it has none yet, Mux attaches a chat to the running process (nothing new is started) and loads its earlier conversation.
- **Panes with no agent** (a shell, an editor, a build) are listed in each group along with the agents; the **Terminals** chip shows only them. On `tmux` and `herdr-core`, tapping one opens it as a Paseo terminal (Rex blocks are GUI-managed and have no interactive CLI attach command — open them in the Rex app). Mux never types into a plain shell.
- **⋯** on a row opens its details: exact times and ids, the attach command (or `rex block focus` command for Rex) with **Copy**, **Open in terminal** (`tmux` and `herdr-core` only), **Restart** (asks first, local panes only), and **Archive duplicate chats**.
- **Closing a terminal opened from Mux** only detaches. The Paseo terminal runs the backend's attach command (`tmux attach`, `herdr-core attach`), so when Paseo warns that closing will stop the running process, the process it stops is that attach client. The pane and its agent keep running; reopen it from the Mux screen. Paseo shows this warning for every terminal and plugins can't change it.
- **+ New** (header, or **+** on a workspace) picks what to run (Claude Code, Codex, Antigravity, Pi, or a plain **Terminal**) and where (an existing workspace, or a folder, which gets a new workspace). An agent opens in its chat; a terminal opens as a Paseo terminal.

Only backend workspaces and panes are listed. Paseo's own workspaces and chats that aren't bound to a pane never appear here.

Folder fields suggest folders the backends and Paseo already know, then subdirectories as you type. A leading `~` is expanded on the daemon host, using the daemon user's home.

## Chatting

- **Sending.** A message is accepted while the agent is idle. While it is working, Claude Code, Codex, Antigravity and Pi take a **steer** (Paseo's send-while-running) and Mux types it into the running turn. Before writing to Claude Code, Codex or Antigravity, Mux checks the terminal input box (using ANSI attributes on tmux and Rex to tell dim placeholder hints apart from real drafts) and refuses if a draft, shell/bash mode or completion menu is already open — note that `herdr-core`'s `terminal.read` returns plain text without ANSI colors, so single-line drafts on herdr-core are not caught (multi-line drafts, bash mode and open menus are still refused). Mux also runs a lexical pre-check across all backends refusing prompts that end in `@word` or start with `!`; `/command` prompts stay allowed.
- **Images and files.** Images are pasted into Claude Code, Codex and Antigravity the way their TUIs accept them; uploaded files are sent as paths.
- **Approvals.** When Claude Code, Codex or Antigravity stops on a confirmation dialog, Paseo shows `[Allow]`/`[Deny]`. Before pressing anything Mux re-reads the screen: if the dialog changed, or the highlighted option isn't a one-time yes, it refuses and you answer in the terminal. Pi and Generic leave dialogs in the terminal and show a "needs approval" notice.
- **Stop** sends `Esc` (Pi: the companion aborts the turn, or `Esc` in degraded backend fallback). Pi keeps running either way.
- **Delivery.** Before writing to a `tmux` or `Rex` pane for Claude Code, Codex or Antigravity, Mux re-checks that the same agent process still runs in the pane and is not waiting for approval or still starting (if not, it refuses and writes nothing). On a normal message whose input box Mux recognises, it then sends in two steps: it pastes the text, re-reads the screen, and presses Enter only if the input box holds exactly that text and no completion menu or bash mode opened; otherwise the text stays unsent in the terminal for you to submit or clear. A steer on `tmux`/`Rex`, a `tmux`/`Rex` message whose input box Mux cannot recognise, and every Claude Code, Codex or Antigravity message on `herdr-core` go through the backend's own prompt call instead: after the checks above, the backend writes the text and presses Enter without re-reading the screen in between. Whenever submission is refused after pasting or delivery is uncertain, Mux says so and never sends the message again. For **Pi** without the input companion (or on remote panes), Mux runs a best-effort visible-screen check for drafts in Pi's editor before delivering through the backend, without exact dialog guards, native abort, or live model/thinking switching.
- **Terminal to Paseo.** Messages you type in the terminal show up in the chat as the agent records them. Replies arrive a message at a time, not token by token.

### Generic screen samples

Generic chats have no transcript. They show one screen sample on open and at most one fresh sample each time a turn ends, plus the prompts you sent from Paseo. Open the terminal for continuous output.

## Read-only chats

A chat goes read-only when Mux can no longer be sure who it would be typing to. It shows a warning naming the reason, keeps its history, and never sends input again.

| Notice | Cause | What to do |
|---|---|---|
| The bound agent was replaced | Another process took over the pane, or the agent was restarted, `/reload`ed or replaced | Open the current agent from the Mux screen |
| The native session changed | You ran `/new`, `/resume`, `/fork` or similar in the terminal | Open the current conversation from the Mux screen |
| … agent unavailable | The pane closed or the backend restarted | Start a new agent |
| … already open in another conversation | Another live chat owns this agent | Close or archive the other chat |
| This pane is handled by another provider | The backend now detects a different agent kind | Open it again from the Mux screen |
| Input companion unavailable (Pi) | A loaded companion failed handshake (for example outdated or mismatched session), or pane validation failed. *(When no companion is loaded on `herdr-core`, `Rex`, or `tmux`, Pi runs in **degraded** backend fallback rather than freezing read-only.)* | See [Pi is degraded or read-only](TROUBLESHOOTING.md#agent-is-read-only) |

**Restart to enable input** (a row's **⋯**, idle agents only) sends SIGTERM, waits up to 5 s, starts the agent again in the same pane resuming the same session, opens a fresh chat and archives the old one. Archived chats can be restored from Paseo's archive.

If the backend connection drops, input is suspended ("Lost connection to the terminal backend") and resumes on its own. A turn that stays disconnected for 60 s is marked failed; the agent may still be running in the terminal.

## Remote hosts (`herdr-core` & `Rex`)

When `herdr-core` or `Rex` exposes panes running on remote machines (`hc:<machine>/<addr>` or `rex:<host>/block:<uuid>`), Mux lists them alongside local panes under the **Host** filter and supports cross-host chat attach directly from the Mux screen.

- **Remote deployment requirement.** To open or attach Paseo chats for remote panes, the remote machine must run its own **Paseo daemon** with **`paseo-mux` installed** (`npm install -g @getpaseo/cli && paseo plugin install git:evilgaoshu/paseo-mux:plugin`) and a reachable terminal backend (`herdr-core`, `Rex`, or `tmux`), and that daemon must be connected as a host in your Paseo app.
- **Remote host matching & aliases.** Mux resolves the remote `<machine>` / `<host>` name against your other configured Paseo hosts (excluding the current host) with **exact, case-sensitive** matching (no fuzzy matching):
  1. **Explicit remote host alias first.** If you saved an alias mapping `<machine>` -> Paseo `serverId` (host-scoped in Mux settings), Mux uses that target host (`serverId`, not its mutable label) — which also lets `herdr-core` and `Rex` match the same Paseo host simultaneously under different names (for example `homelab` and `user@10.0.0.5`). If an alias points to a host that is no longer configured, or to the current host, Mux treats it as **unmatched** and never falls back to guessing.
  2. **Exact label or `serverId` fallback.** When no alias is set for `<machine>`, Mux checks for a single non-self Paseo host whose **label** or **`serverId`** equals `<machine>`. If more than one non-self host matches (including a label/serverId collision), Mux reports an ambiguous match and refuses to guess.
  - To add an alias without renaming your Paseo host, tap **Map host** on an unmatched remote section, **Map to Paseo host** in a remote pane's **⋯** sheet, or manage aliases in **Settings → Plugins → paseo-mux → Remote host aliases**. Aliases are only saved when you explicitly confirm them. Remote workspace, tab, and pane IDs keep the backend's original `<machine>` / `<host>` name unchanged.
- **Probing & first-attach history delay.** Online matched remote hosts are probed every **30 seconds** while in the active Host/Backend filter scope and while the window is foreground and attended (paused when backgrounded/blurred/idle or when filtered to `tmux`). While a remote host's initial probe is still loading, tapping a row waits rather than falling back to opening a terminal. On the **first cross-host attach**, the client binds via Paseo's core multi-host API (`getPaseoClient`) and cannot call the remote plugin's `mux.chat.ready` RPC directly, so the chat opens immediately and the remote daemon replays prior conversation history after its **5-second** fallback delay (Mux shows a toast: *"Chat attached on the other host. Its history can take a few seconds to appear."*). While you read an open remote chat, Paseo also renews the local active-viewer lease so the local Mux overview suppresses stale **Finished** dots.
- **Machine-qualified IDs & remote limits.** Remote `herdr-core` workspaces and tabs carry the machine prefix (`hc:<machine>/ws:<spaceId>`, `hc:<machine>/tab:<spaceId>:<tabId>`) and remote `Rex` IDs carry the host prefix (`rex:<host>/session:<uuid>`, `rex:<host>/window:<uuid>`, `rex:<host>/block:<uuid>`). Remote panes cannot be restarted or closed from the local daemon, and **+ New** cannot start an agent inside a remote workspace (start it from that host's own Paseo). For `herdr-core` remote panes, **Open in terminal** (`herdr-core attach <machine>/<addr>`) works even without a remote Paseo daemon; `Rex` blocks have no CLI terminal attach.

## Settings

**Settings → Plugins → paseo-mux**, or **Mux settings** from the command center.

| Setting | Effect |
|---|---|
| **Backend mode** | `Auto` (default) lists every backend that answers. A process seen by two backends is listed once, preferring herdr-core, then Rex, then tmux. `herdr-core only`, `Rex only` and `tmux only` restrict discovery and launch. |
| **Enable Pi / Claude Code / Codex / Antigravity** | Off: no new import or launch for that agent. Open chats keep working. |
| **herdr-core socket path** | Empty uses `HC_SOCKET`, else `${XDG_RUNTIME_DIR}/herdr-core/${HC_SESSION:-default}.sock`, else `${XDG_STATE_HOME:-~/.local/state}/herdr-core/${HC_SESSION:-default}/${HC_SESSION:-default}.sock` (macOS / unset `XDG_RUNTIME_DIR`). |
| **Rex binary path** | Empty uses `rex` on the daemon's `PATH`. Rex is only probed with `--autostart=false`. |
| **Remote host aliases** | Explicit, case-sensitive mapping from a remote `herdr-core` or `Rex` machine name to a non-current Paseo host's `serverId` (host-scoped). Overrides exact label matching and lets different backends map to the same Paseo host. |
| **Diagnostics** | Copies a redacted report for bug reports. |

The plugin reads the **daemon's** environment, not your shell's: set `HC_SOCKET`, `HC_SESSION` or `PATH` where the daemon starts. It never starts or stops a backend.

## Session hooks (optional)

`node plugin/scripts/install-tmux-hooks.mjs --optional` installs small hooks that tell Mux exactly which transcript belongs to which pane. Without them Mux matches transcripts by process and folder, which can be ambiguous when several agents share one folder. Restart agents after installing. `node plugin/scripts/uninstall-hooks.mjs` removes every hook, cache and companion the plugin installed.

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

Important semantics:

- **Last value observed by the plugin, not live liveness.** `metadata.mux` is updated when an open chat validates its pane, whenever the session freezes to `"readonly"`, and when `sessionRef` or the bound terminal changes. A closed or archived chat keeps its last value, so `outcome: "active"` alone does not mean a live, bound chat: check Paseo's own agent `status` (and `archivedAt`) for that.
- **No live polled runtime state.** Transient state such as `inputReady` or working/idle status is intentionally excluded to avoid stale or misleading metadata.
- **Best-effort mirroring.** Writing `metadata.mux` requires Paseo host support for entity metadata. A failed write is retried a few times with backoff; if the host does not support it, the session continues unaffected and `metadata.mux` may be absent or stale.

## Limits

- Images, files and text only; no other attachment types.
- Leftover terminal drafts are caught before sending on `tmux` and `Rex`, and both `tmux` and `Rex` verify pasted text before pressing Enter (refusing completion menus or bash mode). On `herdr-core`, `terminal.read` returns plain text without ANSI colors, so single-line drafts cannot be distinguished from placeholder hints and are not blocked (multi-line drafts, bash mode and open menus are still caught); typing in the terminal mid-send can still interleave on `herdr-core` and `Rex`.
- Rex blocks are GUI-managed and have no interactive CLI attach command, so **Open in terminal** is only available for `tmux` and `herdr-core` panes.
- Generic shows screen samples, not a transcript.
- Context-cache estimates are for Anthropic models only and are always marked "est.".
