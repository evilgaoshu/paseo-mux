# paseo-mux

Forked from [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr) (originally [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)).

A [Paseo](https://paseo.sh) plugin (`paseo-mux`, UI name **Mux**) for chatting with Claude Code, Codex, Antigravity (`agy`), [Pi](https://github.com/earendil-works/pi), and other agents running in **`herdr-core` (`hc`)**, **[Rex](https://superlogical.ai/rex)**, and/or **tmux** terminal panes simultaneously.

The agent keeps running in its `herdr-core`, Rex, or tmux pane. By default (`backendMode: "auto"`), **`herdr-core`, Rex, and tmux are all enabled simultaneously** with automatic live PID / `(pid, tty)` deduplication (preferring `herdr-core` > `rex` > `tmux`) and graceful partial availability when only a subset of backends is running (Rex is probed strictly connect-only with `--autostart=false` and `REX_AUTOSTART=0`).

The **Mux** screen lists live agents across all active backends (hiding plain shells by default behind a **Show shells (N)** chip, and showing clean workspace/tab labels plus `[herdr-core]` / `[Rex]` / `[tmux]` badges):
- **Claude Code (Mux)**, **Codex (Mux)**, and **Antigravity (Mux)** tail each agent's local JSONL transcript for structured timeline replay, tool calls, context window usage (`session.usage`), quota & runtime telemetry (`session.metrics`), read-only model/thinking pills, and slash commands (`prompt.command`); submit prompts, bracketed-paste images, and mid-turn steers (`prompt.steer`) via `herdr-core`, Rex, or tmux; send `Esc` for Stop; and surface native Paseo remote approval cards (`[Allow]` = Enter, `[Deny]` = Esc) when a pane is `blocked` on a confirmation prompt (including startup trust dialogs).
- **Pi (Mux)** replays Pi's JSONL session transcript and supports remote prompts, mid-turn steering (`prompt.steer`), live model and thinking controls, context window telemetry, slash commands, and companion Stop (falling back to backend delivery when the companion is not installed).
- **Generic (Mux)** uses sampled visible terminal output for other detected agents (and opt-in shell panes).

> Please [open an issue](https://github.com/evilgaoshu/paseo-mux/issues) with the output of `paseo plugin logs paseo-mux` when something breaks.

## Supported agents & tiers

| Provider ID | Display Name | Tier | Transcript / Timeline | Prompts, Steer & Stop | Model/Thinking, Quota & Approvals |
|---|---|---|---|---|---|
| `herdr-claude` | **Claude Code (Mux)** | Tier 2 (Transcript + Backend) | `~/.claude/projects/<cwd>/<id>.jsonl` + context usage & slash commands | `herdr-core` / Rex / tmux prompt, `prompt.steer`, bracketed-paste images, `Esc` | Read-only model/thinking pill; passive 5h/weekly quota via official `statusLine` hook; native Paseo `[Allow]`/`[Deny]` approval cards |
| `herdr-codex` | **Codex (Mux)** | Tier 2 (Transcript + Backend) | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` + context usage & slash commands | `herdr-core` / Rex / tmux prompt, `prompt.steer`, bracketed-paste images, `Esc` | Read-only model/thinking pill; passive 5h/weekly quota from local rollout JSONL; native Paseo `[Allow]`/`[Deny]` approval cards |
| `herdr-agy` | **Antigravity (Mux)** | Tier 2 (Transcript + Backend) | `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` + context usage & slash commands | `herdr-core` / Rex / tmux prompt, `prompt.steer`, bracketed-paste images, `Esc` | Read-only model/thinking pill; manual-only `Quota` composer pill (60s cooldown, never polled); native Paseo `[Allow]`/`[Deny]` approval cards |
| `herdr-pi` | **Pi (Mux)** | Tier 1 (Companion) | Pi JSONL session file + context usage & slash commands | Pi input companion (`submit` / `steer` / `abort`) or backend fallback | Live model/thinking config; terminal-only dialogs |
| `herdr-generic` | **Generic (Mux)** | Tier 3 (Fallback) | Turn-end visible pane snapshot | Backend `agent.prompt` / `Esc` (or opt-in shell) | Terminal-only |

*(Internal provider IDs `herdr-*` and RPC method names `herdr.*` are retained for backward compatibility with existing persisted Paseo chats.)*

## Mandatory Paseo ToS safety config

Paseo's daemon enables usage polling by default (`daemon.usage.enabled !== false`), which reads local agent OAuth credentials to query vendor usage endpoints. Before running Paseo alongside consumer subscriptions, **disable Paseo daemon usage polling** in `$PASEO_HOME/config.json` (default `~/.paseo/config.json`):

```json
{
  "daemon": {
    "usage": {
      "enabled": false
    }
  }
}
```

`paseo-mux` checks this file read-only (`paseoUsageGuard` in diagnostics and overview) and displays a warning banner whenever `daemon.usage.enabled` is not explicitly `false`. Quota display inside `paseo-mux` itself makes **zero** background OAuth/vendor API calls (Claude uses its official local `statusLine` hook, Codex reads local rollout JSONL files, and Antigravity runs `agy -p "/usage" --output-format json` strictly on manual user tap with a 60s server-side cooldown).

## How it works

1. The plugin discovers agents through a composite backend (`backendMode: "auto" | "herdr-core" | "rex" | "tmux"`, default `"auto"`) combining **`herdr-core` (`hc`)**'s JSON-RPC 2.0 Unix socket, **[Rex](https://superlogical.ai/rex)** (`rex --autostart=false` + `REX_AUTOSTART=0` CLI/NDJSON), and local **`tmux`** sessions simultaneously. Panes use explicit prefixes (`hc:<addr>`, `rex:<block>`, `tmux:%<id>`), and live processes are deduplicated with priority `herdr-core` > `rex` > `tmux`.
2. Dedicated adapters (`herdr-claude`, `herdr-codex`, `herdr-agy`, `herdr-pi`) tail each agent's local JSONL session transcript into Paseo's structured timeline, reporting context window usage (`session.usage`), quota & runtime metrics (`session.metrics`), read-only model/thinking badges, and slash commands (`prompt.command`). `herdr-generic` samples visible terminal output at the end of observed turns for any other detected agent.
3. Prompts, images, and mid-turn steers (`prompt.steer`) to Claude Code, Codex, and Antigravity go through `herdr-core` (`terminal.send`), Rex (`input`), or `tmux send-keys`, strictly refusing `blocked` panes. Pi prompts pass through the Pi input companion Unix socket when installed (or fall back to the active backend).
4. **Stop** tells the verified Pi process to abort its current turn, or sends `Esc` via `herdr-core` / Rex / `tmux` for Tier-2 and Generic agents. When a Tier-2 agent is `blocked` on a TUI confirmation prompt, Paseo renders a native `[Allow]` / `[Deny]` approval card (sending Enter / Esc); complex multi-choice dialogs can still be answered directly in the terminal.

## Quick start

1. Install optional lightweight session-ID & Claude `statusLine` hooks so `claude`/`codex`/`agy`/`pi` running in `herdr-core` (`$HC_TERMINAL_ID`), Rex (`$REX_BLOCK`), or `tmux` (`$TMUX_PANE`) bind transcripts automatically:
   ```bash
   node plugin/scripts/install-tmux-hooks.mjs --optional
   ```
2. Set `"daemon": { "usage": { "enabled": false } }` in `~/.paseo/config.json` (see [Mandatory Paseo ToS safety config](#mandatory-paseo-tos-safety-config)).
3. [Install](#install) the plugin, then run `/reload` in any Pi agent that was already running, or restart it.
4. Open **Mux** in Paseo's sidebar and select a live agent from `herdr-core`, Rex, and/or `tmux`. Sending a prompt uses the same pane you can attach to from the terminal.
5. To launch a new agent from Paseo, use **Start a chat** on the **Mux** screen (or choose **Antigravity (Mux)**, **Claude Code (Mux)**, **Codex (Mux)**, or **Pi (Mux)**). Each adapter, the **Backend mode** (`Auto (herdr-core + Rex + tmux)`, `herdr-core only`, `Rex only`, `tmux only`), optional **herdr-core socket path**, and optional **Rex binary path** can be configured under **Settings → Plugins → paseo-mux**.

## Documentation

| Doc | For |
|---|---|
| [`docs/USAGE.md`](docs/USAGE.md) | Day-to-day use: the Mux screen, importing and starting agents, terminal dialogs, Stop, settings |
| [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) | Symptoms, fixes, logs, companion verification and uninstall |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Contributors: module map, the three seams, turn lifecycle, companion install, running the tests |
| [`plugin/OVERVIEW.md`](plugin/OVERVIEW.md) | The short description Paseo shows for the plugin, with its current limits |

## Requirements

| | Version |
|---|---|
| Paseo daemon | 0.11.1 or later (0.19.x recommended for `session.metrics` & `prompt.steer`) |
| `herdr-core` / Rex / tmux | `herdr-core` (`hc`), Superlogical `rex`, and/or `tmux` on `PATH` (at least one backend must be running) |
| Pi (optional) | 1.7.0 for the dedicated Pi companion provider |
| Node | on the daemon host's `PATH` (runs the install step) |

## Install

1. Turn on **Enable plugins** under **Settings → Plugins** on your Paseo daemon. Plugins run unsandboxed with your user's access, so only install plugins you trust.
2. Install from Git or a local clone:

   ```bash
   paseo plugin install git:evilgaoshu/paseo-mux:plugin
   ```

   Or from a local checkout:

   ```bash
   paseo plugin install /absolute/path/to/paseo-mux/plugin
   ```

3. If using Pi, run `/reload` or restart already-running Pi agents.
4. Open **Mux** in Paseo's sidebar and select an agent.

### What the install writes & uninstall cleanup

Paseo runs `node scripts/install-pi-companion.mjs --optional` on install and update, copying the bundled extension to `$PI_CODING_AGENT_DIR/extensions/paseo4herdr-pi-input.ts` (or `~/.pi/agent/extensions/paseo4herdr-pi-input.ts`). If the Pi profile is absent or a foreign file already occupies that path, the build step prints a notice and exits cleanly.

To remove all installed hooks, quota caches, state directories, and the Pi input companion manually, run from `plugin/`:

```bash
node scripts/uninstall-hooks.mjs
```

Running `paseo plugin remove paseo-mux` while the plugin is enabled also triggers fail-closed automatic cleanup of all managed hooks, quota caches, and companions (leaving pre-existing user hooks untouched, and never wiping hooks on `paseo plugin reload`, `disable`, or daemon restart).

## Update

```bash
paseo plugin update paseo-mux
```

## Configure

**Settings → Plugins → paseo-mux** sets the **Backend mode** (`auto` = `herdr-core` + Rex + tmux simultaneously, `herdr-core` = herdr-core only, `rex` = Rex only, `tmux` = tmux only), optional **herdr-core socket path** (default: `HC_SOCKET` or `${XDG_RUNTIME_DIR}/herdr-core/${HC_SESSION:-default}.sock`), optional **Rex binary path** (default: `rex` on `PATH`, strictly probed with `--autostart=false` and `REX_AUTOSTART=0`), per-harness toggles (`pi`, `claude`, `codex`, `agy`), and the global **Allow shell input** gate. See [`docs/USAGE.md`](docs/USAGE.md#settings).

## Develop

```bash
cd plugin
npm install --legacy-peer-deps
npm run typecheck
npm test
```

Install a working copy with `paseo plugin install /absolute/path/to/plugin`, then run `npm run install:pi-companion` yourself; directory installs don't run the install step. After changing `harness-extension/pi.ts`, run `npm run sync:companion-hash`.

## Upstream / prior art

- Forked from [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr) (originally [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)).
- Terminal backends: [`herdr-core`](https://github.com/herdrdev/herdr), [Superlogical Rex](https://superlogical.ai/rex), and [tmux](https://github.com/tmux/tmux).

## License

[MIT](LICENSE)
