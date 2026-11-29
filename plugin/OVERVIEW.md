# Herdr

Use Paseo on desktop or phone to chat with Pi and other agents running in [Herdr](https://herdr.dev). The agent stays in its terminal pane. The Herdr screen lists the live panes and opens chats attached to them.

## Setup

The plugin runs on macOS and Linux hosts with Paseo daemon 0.11.1 or later with plugins enabled, Herdr 0.9.3 or later, and Node on the daemon host. Use Pi 1.7.0 with Herdr's Pi integration for the dedicated provider. Generic works without Pi. The plugin uses the agent’s existing model credentials. See the [setup guide](https://github.com/frdminc/paseo4herdr#requirements) for commands and settings.

The plugin's preparation step copies the bundled `paseo4herdr-pi-input.ts` extension into Pi's profile under `~/.pi/agent/extensions` or the profile selected by `PI_CODING_AGENT_DIR`. It skips with a notice and exits successfully when the profile is absent, when `PI_CODING_AGENT_DIR` points inside `~/.omp`, or when a different file already occupies that path (leaving it untouched so Generic keeps working). Run `/reload` or restart Pi after preparing or updating the companion, then reopen any already-open chat from the Herdr screen. The plugin uses host-provided libraries and Node built-ins.

## Chats and terminals

- **Pi (Herdr)** reads Pi's local session transcript. The companion handles prompts, model and thinking settings, and Stop over a local Unix socket. Answer Pi extension dialogs in the terminal.
- **Generic (Herdr)** shows sampled visible output for other detected agents. It uses Herdr for prompt delivery and Stop. Samples appear when the plugin observes a turn finish.
- The **Herdr** screen shows agents and terminals with their status. Compact view shows one main action per row. Expanded view adds session details and actions such as **Open in terminal** and **Restart**.
- **Allow shell input** is off by default and also requires opt-in per chat. It lets any authorized Paseo client, agent, or schedule that can message the chat run commands as the daemon user. It accepts single-line plain text up to 1000 UTF-8 bytes.

## Data and limits

The plugin reads Herdr workspace, agent and pane metadata over Herdr's local Unix socket. It reads Pi's local session files or samples visible pane text. Chat content is available to Paseo clients already connected to your daemon. The plugin sends prompts to the running agent, which can send prompts and tool results to its configured model provider. Settings such as the Herdr target, **Enable Pi agents** and **Allow shell input** are stored by Paseo per host.

Replies appear as Pi writes complete messages or Generic captures a screen sample. Import a running Herdr Pi agent through **Pi (Herdr)** to avoid starting a second process on the same session file. When a Pi session changes (including `/reload`, `/new`, `/resume`, or `/fork`) or the bound agent leaves the pane, its old chat becomes read-only. Open the current session from the Herdr screen.
