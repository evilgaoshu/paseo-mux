# paseo-mux

A [Paseo](https://paseo.sh) plugin (UI name **Mux**) for chatting, from desktop or phone, with Claude Code, Codex, Antigravity (`agy`), [Pi](https://github.com/earendil-works/pi) and other agents that keep running in **herdr-core**, **[Rex](https://superlogical.ai/rex)** or **tmux** panes. Forked from [frdminc/paseo-mux](https://github.com/frdminc/paseo-mux).

| Provider | Timeline | Input & Stop | Extras |
|---|---|---|---|
| **Claude Code / Codex / Antigravity (Mux)** | Local JSONL transcript | Prompts, images and steers via the pane; `Esc` stops | Context & quota telemetry, `[Allow]`/`[Deny]` cards for terminal approvals |
| **Pi (Mux)** | Pi session file | Pi input companion (backend fallback) | Live model / thinking controls |
| **Generic (Mux)** | Screen samples | Pane input | — |

All backends run at once by default (`Backend mode: Auto`); a process seen by two of them is listed once. The plugin never starts or stops a backend, and makes no background calls to vendor APIs.

## Install

Requires a Paseo daemon ≥ 0.11.1 with **Settings → Plugins → Enable plugins** on, Node on the daemon host, and at least one of `herdr-core`, `rex` or `tmux`. Plugins run unsandboxed as your user.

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

After changing `harness-extension/pi.ts`, run `npm run sync:companion-source`. MIT licensed.
