# paseo-mux

A [Paseo](https://paseo.sh) plugin (UI name **Mux**) for chatting, from desktop or phone, with Claude Code, Codex, Antigravity (`agy`), [Pi](https://github.com/earendil-works/pi) and other agents that keep running in **herdr-core**, **[Rex](https://superlogical.ai/rex)** or **tmux** panes.

| Provider | Timeline | Input & Stop | Extras |
|---|---|---|---|
| **Claude Code / Codex / Antigravity (Mux)** | Local JSONL transcript | Prompts, images and steers via the pane; `Esc` stops | Context & quota telemetry, `[Allow]`/`[Deny]` cards for terminal approvals |
| **Pi (Mux)** | Pi session file | Pi input companion (backend fallback) | Live model / thinking controls |
| **Generic (Mux)** | Screen samples | Pane input | — |

All backends run at once by default (`Backend mode: Auto`); a process seen by two of them is listed once. The plugin never starts or stops a backend, and makes no background calls to vendor APIs.

## Mux or Paseo's built-in agents?

Paseo can run Claude Code, Codex, Antigravity, Pi and others itself: the daemon starts the agent as its own subprocess and the chat is the only way in. Mux is for the other way of working: the agent runs as its normal terminal app in a pane you own, and Paseo attaches to it.

| | Paseo built-in agent | Through Mux |
|---|---|---|
| Who starts the agent | The Paseo daemon, when you start a chat | You, in a herdr-core, Rex or tmux pane (or **+ New** on the Mux screen) |
| Use it from a terminal too | No, it lives only in Paseo | Yes: the terminal and Paseo drive the same process, so you can switch at any time |
| Agents started elsewhere | Not visible | Listed and attachable, from SSH, scripts or an old tmux session, with the earlier conversation loaded |
| Timeline | Streamed from the agent | Read from the agent's own transcript, tool calls included (Generic agents: screen samples) |
| Sending and Stop | Through the agent's API | Typed into the pane; Stop sends `Esc` (Pi: through its companion) |
| Approvals | Paseo's permission prompts | The terminal's own dialog as an `[Allow]`/`[Deny]` card; Allow confirms one time only |
| Model, mode, thinking | Picked in Paseo, saved in agent profiles | Set in the terminal (Pi: live model and thinking controls) |
| Overview | Paseo's workspaces | The **Mux** screen: every pane across backends, who needs you, search and filters |
| Caveats | | Leftover terminal drafts are caught before sending on tmux and Rex (on herdr-core, `terminal.read` strips ANSI colors so single-line drafts can't be distinguished from placeholder hints and are not blocked — multi-line drafts, bash mode and open menus are still caught), and tmux verifies pasted text before pressing Enter; typing mid-send can still interleave on herdr-core/Rex; images, files and text only |

Use the built-in agents when the work starts and stays in Paseo. Use Mux when you live in a terminal multiplexer and want to watch, answer and steer those same agents from your desktop or phone.

## Install

Requires Paseo ≥ 0.19.0 with **Settings → Plugins → Enable plugins** on, Node on the daemon host, and at least one of `herdr-core`, `rex` or `tmux`. Plugins run unsandboxed as your user.

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin
node plugin/scripts/install-tmux-hooks.mjs --optional   # optional: exact transcript binding per pane
```

Then disable Paseo's own usage polling, which reads agent OAuth credentials, in `~/.paseo/config.json`: `{ "daemon": { "usage": { "enabled": false } } }` (the plugin warns until you do). Open **Mux** in the sidebar. If you use Pi, choose **Install companion** there (or in **Settings → Plugins → Mux**) so Pi agents can take input; the plugin never installs it by itself.

Update with `paseo plugin update paseo-mux`. To remove every hook, cache and companion the plugin installed, run `node plugin/scripts/uninstall-hooks.mjs`; `paseo plugin remove paseo-mux` does the same while the plugin is enabled.

## Docs

[USAGE](docs/USAGE.md) · [TROUBLESHOOTING](docs/TROUBLESHOOTING.md) · [ARCHITECTURE](docs/ARCHITECTURE.md) · Bugs: [open an issue](https://github.com/evilgaoshu/paseo-mux/issues) with `paseo plugin logs paseo-mux`.

## Develop

```bash
cd plugin && npm install --legacy-peer-deps && npm run typecheck && npm test
```

Real-backend smoke tests and golden fixture maintenance (from `plugin/`):

```bash
npm run test:tmux-smoke                                # real tmux integration smoke
npm run test:herdr-core-smoke                          # real herdr-core integration smoke (skips if herdr-core not on PATH)
npm run test:e2e:daemon                                # isolated paseo daemon + real tmux end-to-end gate (skips if paseo/tmux not on PATH)
node scripts/record-rex-fixtures.mjs --allow-mutating --diff   # re-record & diff Rex golden fixtures on a host with Rex
node scripts/capture-tui-fixtures.mjs --diff                   # re-capture & diff real agent TUI fixtures in isolated tmux
```

After changing `harness-extension/pi.ts`, run `npm run sync:companion-source`.

## Credits

Started as a fork of [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr), itself a fork of [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr), which first brought OMP agents running in Herdr into Paseo chats. MIT licensed; the original copyright notice is kept in [LICENSE](LICENSE).
