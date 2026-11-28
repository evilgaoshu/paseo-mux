# Herdr

Chat with OMP and other agents running in [Herdr](https://herdr.dev) terminal sessions, from Paseo on your desktop or phone. The agent keeps running in its terminal pane. Paseo and the terminal share the same session, and you can type in either one.

This is an alpha release.

## What you get

- A **Herdr** screen in the sidebar that lists your live Herdr agents and terminals, grouped by workspace or as one flat list, with live status. Tap an agent to open its chat or attach one to the running process.
- **Compact** view by default (status badge, name, workspace/tab/pane, one time or warning fact, and one primary button) with a per-screen **Compact / Expanded** toggle saved per host. Expanded view shows full timestamps, an estimated Anthropic prompt-cache countdown marked "est.", raw pane/terminal ids, the `herdr` attach command with **Copy**, and secondary actions (**Open in terminal**, **Restart**, **Archive duplicate chats**, and **Turn on shell input**).
- Sort by Herdr order, last activity, state duration, session start, cache expiry, status, title, harness, model, folder, and more. Quick pickers (**Open existing agent**, **Open existing terminal**) filter your live Herdr panes.
- **OMP (Herdr)** provider with full session transcript sync, model and thinking-level controls, Stop (Escape), and Paseo cards for OMP tool approvals and questions (answer in Paseo or in the terminal; the first answer wins).
- **Generic (Herdr)** provider for other agents detected in Herdr panes, using sampled terminal screen output, turn status, and Stop (Escape; Ctrl+C for opted-in shell panes). Plain shell panes can optionally be opted into shell input (off by default behind a host-wide setting and per-chat opt-in).
- **Open in terminal** attaches to the pane inside Paseo. From any terminal on the host, `herdr agent attach <name>` or `herdr terminal attach <id>` reaches the same pane.

## Requirements

- [Herdr](https://herdr.dev) 0.9.3 or later, with its OMP integration installed (`herdr integration install omp`) for OMP agents.
- OMP (verified with 18.4.12). Run `omp` once on the daemon host before installing so its agent directory exists; the installation step currently requires that directory even if you only plan to use Generic panes.
- Paseo daemon 0.11.1 or later, with plugins enabled.
- `node` on the daemon host's `PATH`, for the companion install step.

## What installation changes

This plugin uses only Paseo's host-provided libraries and Node built-ins, so installation downloads no npm packages.

Its manifest declares one preparation command, `node scripts/install-omp-companion.mjs`, which writes `paseo4herdr-input.ts` into OMP's extensions directory (`$PI_CODING_AGENT_DIR/extensions`, otherwise `~/<$PI_CONFIG_DIR or .omp>/agent/extensions`). This local input companion lets Paseo send prompts and approval answers to a running OMP process over a local Unix socket. It also removes an older `paseo-herdr-input.ts` that a previous version of this plugin wrote. The script prints the target path before writing:

- It fails without writing anything when OMP's agent directory does not exist, which stops plugin installation until `omp` has been run once.
- It never replaces or removes a file it did not write.
- OMP loads extensions only at startup. Agents that were already running show a `read-only` warning until restarted; switch to Expanded view and tap **Restart to enable input** on an idle agent to restart it in place.

Full setup, uninstall, and troubleshooting instructions are in the [repository README](https://github.com/frdminc/paseo4herdr#readme).

## What it reads and sends

The plugin reads Herdr's workspace, agent, and pane lists over Herdr's local Unix socket. For OMP agents it reads OMP's local JSONL session transcripts; for Generic and opt-in shell panes it reads sampled visible pane text from Herdr and inspects local foreground process groups (`/bin/ps` on macOS, `/proc` on Linux) before sending shell input.

The plugin sends nothing to any external service itself. Prompts you send through Paseo are delivered to the running agent in your terminal, which sends prompts and tool results to whatever model provider that agent is configured to use. Message content stays on the daemon host and goes only to Paseo clients you already connect. Your Herdr socket/session target, **Enable OMP agents** toggle, sort/group choice, Compact/Expanded density choice, opt-in **Allow shell input** switch, and shell-notice dismissal preference are stored in host-scoped Paseo plugin settings.

## Limits

- No token streaming. OMP writes complete messages, and Generic/shell chats show sampled visible pane output at turn end.
- Herdr agents also appear in their normal Paseo workspaces; Paseo has no way for a plugin to hide them.
- Import a Herdr OMP agent only through **OMP (Herdr)**. Importing the same session through Paseo's built-in OMP provider (or the separate `omercnet/omp` plugin) starts a second OMP process on the same session file.
- Opt-in shell input is off by default and gives any authorized Paseo client, agent, or schedule that can message that chat command execution as the daemon user. Only single-line plain text up to 1000 UTF-8 bytes is accepted; do not opt in shells using vi key bindings.
- The cache countdown is an estimate from the last message time and Anthropic's default 5-minute lifetime (hidden for other models). State times are approximate to the poll interval and reset when the daemon restarts.
- Refreshing an agent during a running turn stops that turn. `/new` and `/resume` in an OMP terminal freeze the current Paseo chat; open the new conversation from the Herdr screen.
- Stopping the Herdr server stops its agents; open chats go read-only.
- Alpha testing status: verified on desktop and mobile web viewports against throwaway and live Paseo daemons; native iOS/Android clients and real OMP approval cards have had limited testing (the terminal remains available for every decision).
