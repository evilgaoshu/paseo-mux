# paseo4herdr

Forked from https://github.com/sdananjay/paseo-herdr

A [Paseo](https://paseo.sh) plugin for chatting with [Pi](https://github.com/earendil-works/pi) and other agents running in [Herdr](https://herdr.dev) terminal sessions.

The agent keeps running in its Herdr pane. The **Herdr** screen lists live agents and terminals. **Pi (Herdr)** replays Pi's conversation and supports remote prompts, model and thinking controls, and Stop. **Generic (Herdr)** uses sampled terminal output for other detected agents.

> **Alpha.** Expect rough edges. Please [open an issue](https://github.com/frdminc/paseo4herdr/issues) with the output of `paseo plugin logs herdr-harness` when something breaks.

## How it works

1. The plugin discovers agents through Herdr's local socket. For Pi it reads the agent's JSONL session file. For other agents it samples visible terminal output at the end of observed turns.
2. Prompts to Pi pass through a local Unix socket to the Pi input companion. The companion checks the process, session and installed version before sending the prompt. Prompts entered in the terminal appear in Paseo as Pi writes them to its session file.
3. **Stop** tells the verified Pi process to abort its current turn. Answer Pi extension dialogs in its terminal. Generic uses Herdr for input and Stop.

## Quick start

1. For Pi, set up Pi 1.7.0 on the Herdr host and run `herdr integration install pi`.
2. [Install](#install) the plugin, then run `/reload` in any Pi agent that was already running, or restart it. Its chat is read-only until Paseo can verify the companion.
3. Open **Herdr** in Paseo's sidebar and select a live agent. Sending a prompt uses the same pane you can attach to from the terminal.
4. To launch Pi from Paseo's agent form, choose **Pi (Herdr)**. The Herdr screen's workspace and pane actions open panes you can use from Paseo.

## Documentation

| Doc | For |
|---|---|
| [`docs/USAGE.md`](docs/USAGE.md) | Day-to-day use: the Herdr screen, importing and starting agents, terminal dialogs, Stop, settings |
| [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) | Symptoms, fixes, logs, companion verification and uninstall |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Contributors: module map, the three seams, turn lifecycle, companion install, running the tests |
| [`plugin/OVERVIEW.md`](plugin/OVERVIEW.md) | The short description Paseo shows for the plugin, with its current limits |

## Requirements

| | Version |
|---|---|
| Paseo daemon | 0.11.1 or later |
| Herdr | 0.9.3 or later. For Pi, run `herdr integration install pi`. |
| Pi | 1.7.0 for the dedicated Pi provider. Generic works without Pi. |
| Node | on the daemon host's `PATH` (runs the install step) |

To use Pi, run `pi` once on the daemon host to initialize its agent directory before installing.

## Install

1. Turn on **Enable plugins** under **Settings → Plugins** on your Paseo daemon. Plugins run unsandboxed with your user's access, so only install plugins you trust.
2. Install from the [Paseo plugin catalog](https://paseo.sh/plugins/frdminc/herdr-harness):

   ```bash
   paseo plugin install frdminc/herdr-harness
   ```

   You can also browse **Settings → Plugins** or paste `frdminc/herdr-harness` into **Settings → Plugins → Plugin source**. To track this repository's `main` branch directly instead of the pinned catalog release, use `git:frdminc/paseo4herdr:plugin`.

3. In Pi agents that were already running, run `/reload` or restart them. The Herdr screen's Expanded view also offers **Restart to enable input** for idle agents with a saved session.
4. Open **Herdr** in Paseo's sidebar and select an agent.

### What the install writes

Paseo runs `node scripts/install-pi-companion.mjs --optional` on install and update. The script copies the bundled extension to `$PI_CODING_AGENT_DIR/extensions/paseo4herdr-pi-input.ts`, or `~/.pi/agent/extensions/paseo4herdr-pi-input.ts` by default. If the Pi profile is absent, points inside `~/.omp`, or a different file already occupies that path, the build step prints a notice and exits successfully so Generic remains available. After setting up Pi, rerun the installer, run `/reload` in Pi (or restart it), and reopen any already-open chat from the Herdr screen. Install logs are in `$PASEO_HOME/daemon.log`.

To remove the companion, run this from the installed plugin directory (from a clone, `plugin/`):

```bash
node scripts/install-pi-companion.mjs --uninstall
```

## Update

```bash
paseo plugin update herdr-harness
```

Catalog installs follow published releases; Git installs follow this repository's default branch. After an update, use `/reload` or restart your Pi agents so they load the new companion, then reopen any already-open chat from the Herdr screen.

If Paseo reports the input companion as missing or outdated, `paseo plugin update herdr-harness` reruns the install step. To run it directly, use `node scripts/install-pi-companion.mjs` from the installed plugin directory; a Git install has no `npm run` script. See [Companion missing, outdated or foreign](docs/TROUBLESHOOTING.md#companion-missing-outdated-or-foreign).

## Configure

**Settings → Plugins → herdr-harness** sets which Herdr session to use, shows the effective target, and turns the Pi harness on or off. Without settings, the plugin resolves the Herdr socket in this order, reading the daemon's environment:

1. the **Herdr socket path** setting,
2. `HERDR_SOCKET_PATH`,
3. the **Herdr session** setting,
4. `HERDR_SESSION`,
5. Herdr's default session (`$XDG_CONFIG_HOME/herdr/herdr.sock`, else `~/.config/herdr/herdr.sock`).

A named session lives at `sessions/<name>/herdr.sock` in the same directory. Only a **Herdr session** setting that names a non-default session, with no socket path setting and no `HERDR_SOCKET_PATH`, lets Paseo start that Herdr session when it isn't running; every other target is connect-only. See [`docs/USAGE.md`](docs/USAGE.md#settings).

## Develop

```bash
cd plugin
npm install --legacy-peer-deps
npm run typecheck
npx vitest run test/<file>.test.ts
```

Install a working copy with `paseo plugin install /absolute/path/to/plugin`, then run `npm run install:pi-companion` yourself; directory installs don't run the install step. After changing `harness-extension/pi.ts`, run `npm run sync:companion-hash`.

## Upgrading from v0.1.x

Version `v0.2.0-alpha.1` replaces the `herdr-omp` provider with `herdr-pi`. Existing bindings keep their original provider ID. They cannot reconnect through the new providers. Keep any saved history you need and open a separate chat for the current Pi session.

If your stored settings had `enableOmp: false`, **Enable Pi agents** stays off until you turn it on. An explicit `enablePi` setting takes precedence. The Pi installer leaves previous companions and `~/.omp` untouched.

## Upstream / prior art

1. Forked from [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr).
2. Upstream Herdr: [herdrdev/herdr](https://github.com/herdrdev/herdr).


## Related djbclark Herdr repos

| Repo | Role |
| --- | --- |
| [djbclark/herdr](https://github.com/djbclark/herdr) | Fork of [herdrdev/herdr](https://github.com/herdrdev/herdr) |
| [herdr-plain-line](https://github.com/djbclark/herdr-plain-line) | Local plugin: plain-English popup for tab/workspace rename and create |
| [herdr-sleeper](https://github.com/djbclark/herdr-sleeper) | Plugin: sleep idle agent panes, wake later |
| [herdr4paseo](https://github.com/djbclark/herdr4paseo) | Terminal UI to watch/steer a Paseo agent from a pane |
| [paseo4herdr](https://github.com/frdminc/paseo4herdr) | Paseo plugin mirroring Pi agents that run in Herdr |


## License

[MIT](LICENSE)
