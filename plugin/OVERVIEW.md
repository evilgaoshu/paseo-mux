# Mux (`paseo-mux`)

Use Paseo on desktop or phone to chat with Claude Code, Codex, Antigravity (`agy`), Pi, and other agents running in **`herdr-core`**, **Rex**, and **tmux** terminal panes. Each agent stays in its terminal pane while the **Mux** screen lists live panes across all active backends and opens chats attached to them.

## Setup

The plugin runs on macOS and Linux hosts with Paseo 0.20.0 or later (app `>= 0.20.0` for composer pills and active-reading unread suppression; daemon `>= 0.19.0`) with plugins enabled, at least one terminal backend (`herdr-core`, `rex`, or `tmux`), and Node on the daemon host. Disable Paseo's built-in daemon usage polling (`"daemon": { "usage": { "enabled": false } }` in `~/.paseo/config.json`) when using consumer subscriptions. See the [setup guide](https://github.com/evilgaoshu/paseo-mux#install) for commands and settings.

Pi agents support a small optional input companion, an extension Pi loads, for exact terminal draft/dialog guards, native companion abort, and live model/thinking controls. The plugin never installs it by itself: the Mux screen and the plugin's settings show an **Install companion** button that copies the bundled file into Pi's profile under `~/.pi/agent/extensions` (or `$PI_CODING_AGENT_DIR/extensions`). It refuses when Pi isn't set up yet, and leaves a file it didn't write alone unless you choose **Replace file**. Without the companion, Pi panes on `herdr-core`, `Rex`, and `tmux` still accept prompts via degraded backend fallback (with best-effort visible-screen draft checks and `Esc` for Stop, but without dialog protection, native abort, or live model/thinking switching); a Pi chat becomes read-only only if companion handshake or pane validation fails.

## Chats and terminals

- **Claude Code (Mux)**, **Codex (Mux)**, and **Antigravity (Mux)** tail local JSONL session transcripts, deliver prompts, images, and mid-turn steers through `herdr-core`, Rex, or tmux, send `Esc` for Stop, surface context window and quota telemetry in Context Window (passive local files/hooks for Claude & Codex; manual-only refresh via `/refresh-quota` or Command Center for Antigravity), and show native Paseo `[Allow]`/`[Deny]` cards for blocked TUI confirmations (Allow only confirms a one-time yes, and only for the exact dialog the card shows).
- **Pi (Mux)** reads Pi's local session transcript and uses the Pi input companion when loaded for exact draft/dialog guards, live model/thinking controls, and native abort — or falls back to degraded backend delivery (best-effort visible-screen draft checks and `Esc` for Stop) when no companion is active.
- **Generic (Mux)** shows sampled visible output for other detected agents.
- The **Mux** screen shows live agents across all active backends grouped by project by default (with grouping and sorting by project, host, agent, backend, or activity), plus search, status/host/backend filters, keyboard shortcuts, and a call-out for agents that need you. Tapping a row opens its chat or (`herdr-core`/`tmux`) terminal; **⋯** holds details and secondary actions.
- Panes with no detected agent are listed and, on `herdr-core` and `tmux`, open as Paseo terminals (Rex blocks have no interactive CLI attach command); Mux never types into a plain shell.

## Data, permissions and limits

- **Where data goes.** The plugin makes no network requests of its own. Prompts and images you send are typed into the agent running in the pane, and that agent sends them to its own provider (Anthropic, OpenAI, Google, or whatever Pi is configured for), exactly as if you had typed them in the terminal.
- **What it reads.** Workspace, pane and process metadata from `herdr-core`'s local Unix socket, Rex's connect-only CLI (`--autostart=false`) and local `tmux`; agent session transcripts under `~/.claude`, `~/.codex`, `~/.pi` and Antigravity's data directory, and Codex's local rate-limit data.
- **What it writes.** Its own state under `~/.local/state/paseo-mux` (image attachments, quota caches and pane-to-session maps), the Pi input companion when you press **Install companion**, and, only if you run the optional hooks script from the setup guide, small session-reporting hooks for Claude Code (including a status line hook), Codex, Antigravity and Pi. The uninstall script in the setup guide removes all of them.
- **What it runs.** `tmux` and `rex` commands, and requests over `herdr-core`'s socket, to list panes and send keys to them. It runs `agy -p /usage` only when you run `/refresh-quota` or **Refresh Antigravity quota** from Command Center. It never types into a pane without a detected agent.
- **Approvals.** **Allow** on an approval card confirms only the exact terminal dialog the card shows, once.
- **Limits.** When an agent's native session changes or leaves the pane, its old chat becomes read-only; open the current session from the **Mux** screen.
