# Mux (`paseo-mux`)

Use Paseo on desktop or phone to chat with Claude Code, Codex, Antigravity (`agy`), Pi, and other agents running in **`herdr-core`**, **Rex**, and **tmux** terminal panes. Each agent stays in its terminal pane while the **Mux** screen lists live panes across all active backends and opens chats attached to them.

## Setup

The plugin runs on macOS and Linux hosts with Paseo daemon 0.11.1 or later (0.19.x recommended) with plugins enabled, at least one terminal backend (`herdr-core`, `rex`, or `tmux`), and Node on the daemon host. Disable Paseo's built-in daemon usage polling (`"daemon": { "usage": { "enabled": false } }` in `~/.paseo/config.json`) when using consumer subscriptions. See the [setup guide](https://github.com/evilgaoshu/paseo-mux#install) for commands and settings.

The optional preparation step copies the bundled Pi input companion into Pi's profile under `~/.pi/agent/extensions` (or `$PI_CODING_AGENT_DIR/extensions`). It skips with a notice when the profile is absent or when a foreign file already occupies that path.

## Chats and terminals

- **Claude Code (Mux)**, **Codex (Mux)**, and **Antigravity (Mux)** tail local JSONL session transcripts, deliver prompts, images, and mid-turn steers through `herdr-core`, Rex, or tmux, send `Esc` for Stop, surface context window and quota telemetry (passive local files/hooks for Claude & Codex; manual-only `Quota` pill for Antigravity), and show native Paseo `[Allow]`/`[Deny]` cards for blocked TUI confirmations (Allow only confirms a one-time yes, and only for the exact dialog the card shows).
- **Pi (Mux)** reads Pi's local session transcript and uses the Pi input companion for prompts, model/thinking controls, and Stop (falling back to the active backend when needed).
- **Generic (Mux)** shows sampled visible output for other detected agents.
- The **Mux** screen shows live agents across all active backends grouped by workspace, with search, status filters and a call-out for agents that need you. Tapping a row opens its chat or terminal; **⋯** holds details and secondary actions.
- Panes with no detected agent are listed and open as Paseo terminals; Mux never types into a plain shell.

## Data and limits

The plugin reads workspace, pane, and process metadata over `herdr-core`'s local Unix socket, Rex's connect-only CLI/NDJSON (`--autostart=false`), and local `tmux`, and tails local agent session transcripts. No background vendor OAuth API polling is performed. When an agent's native session changes or leaves the pane, its old chat becomes read-only; open the current session from the **Mux** screen.
