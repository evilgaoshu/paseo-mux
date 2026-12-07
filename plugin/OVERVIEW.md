# Mux (`paseo-mux`)

Use Paseo on desktop or phone to chat with Claude Code, Codex, Antigravity (`agy`), Pi, and other agents running in **`herdr-core`**, **Rex**, and **tmux** terminal panes. Each agent stays in its terminal pane while the **Mux** screen lists live panes across all active backends and opens chats attached to them.

## Setup

The plugin runs on macOS and Linux hosts with Paseo 0.13.0 or later (0.19 or later recommended; older versions show plain icons instead of the official agent icons) with plugins enabled, at least one terminal backend (`herdr-core`, `rex`, or `tmux`), and Node on the daemon host. Disable Paseo's built-in daemon usage polling (`"daemon": { "usage": { "enabled": false } }` in `~/.paseo/config.json`) when using consumer subscriptions. See the [setup guide](https://github.com/evilgaoshu/paseo-mux#install) for commands and settings.

Pi agents need a small input companion, an extension Pi loads, before they can take prompts from Paseo. The plugin never installs it by itself: the Mux screen and the plugin's settings show an **Install companion** button that copies the bundled file into Pi's profile under `~/.pi/agent/extensions` (or `$PI_CODING_AGENT_DIR/extensions`). It refuses when Pi isn't set up yet, and leaves a file it didn't write alone unless you choose **Replace file**. Without it, Pi chats are read-only.

## Chats and terminals

- **Claude Code (Mux)**, **Codex (Mux)**, and **Antigravity (Mux)** tail local JSONL session transcripts, deliver prompts, images, and mid-turn steers through `herdr-core`, Rex, or tmux, send `Esc` for Stop, surface context window and quota telemetry in Context Window (passive local files/hooks for Claude & Codex; manual-only refresh via Backends or Command Center for Antigravity), and show native Paseo `[Allow]`/`[Deny]` cards for blocked TUI confirmations (Allow only confirms a one-time yes, and only for the exact dialog the card shows).
- **Pi (Mux)** reads Pi's local session transcript and uses the Pi input companion for prompts, model/thinking controls, and Stop (falling back to the active backend when needed).
- **Generic (Mux)** shows sampled visible output for other detected agents.
- The **Mux** screen shows live agents across all active backends grouped by workspace, with search, status filters and a call-out for agents that need you. Tapping a row opens its chat or terminal; **⋯** holds details and secondary actions.
- Panes with no detected agent are listed and open as Paseo terminals; Mux never types into a plain shell.

## Data, permissions and limits

- **Where data goes.** The plugin makes no network requests of its own. Prompts and images you send are typed into the agent running in the pane, and that agent sends them to its own provider (Anthropic, OpenAI, Google, or whatever Pi is configured for), exactly as if you had typed them in the terminal.
- **What it reads.** Workspace, pane and process metadata from `herdr-core`'s local Unix socket, Rex's connect-only CLI (`--autostart=false`) and local `tmux`; agent session transcripts under `~/.claude`, `~/.codex`, `~/.pi` and Antigravity's data directory, and Codex's local rate-limit data.
- **What it writes.** Its own state under `~/.local/state/paseo-mux` (image attachments, quota caches and pane-to-session maps), the Pi input companion when you press **Install companion**, and, only if you run the optional hooks script from the setup guide, small session-reporting hooks for Claude Code (including a status line hook), Codex, Antigravity and Pi. The uninstall script in the setup guide removes all of them.
- **What it runs.** `tmux` and `rex` commands, and requests over `herdr-core`'s socket, to list panes and send keys to them. It runs `agy -p /usage` only when you press **Refresh quota**. It never types into a pane without a detected agent.
- **Approvals.** **Allow** on an approval card confirms only the exact terminal dialog the card shows, once.
- **Limits.** When an agent's native session changes or leaves the pane, its old chat becomes read-only; open the current session from the **Mux** screen.
