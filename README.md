<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**Full Agent Chats + Live Terminals for your multiplexer panes — on desktop and phone.**

A [Paseo](https://paseo.sh) plugin (UI name **Mux**) for chatting with and controlling Claude Code, Codex, Antigravity (`agy`), [Pi](https://github.com/earendil-works/pi), generic agents, and plain terminals running in **herdr-core**, **[Rex](https://superlogical.ai/rex)**, or **tmux** panes.

**English** · [简体中文](README.zh-CN.md)

[![Backends](https://img.shields.io/badge/Backends-tmux%20%C2%B7%20herdr--core%20%C2%B7%20Rex-20744A?style=flat-square)](#supported-agents--backends)
[![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20agy%20%C2%B7%20Pi%20%C2%B7%20More-4CC38A?style=flat-square)](#supported-agents--backends)
[![Modes](https://img.shields.io/badge/Modes-Chat%20%2B%20Terminal-2F664B?style=flat-square)](#why-paseo-mux)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[Why paseo-mux](#why-paseo-mux) · [Showcase](#showcase) · [Providers](#supported-agents--backends) · [Mux vs. Built-in](#mux-or-paseos-built-in-agents) · [Safety](#safety-by-design) · [Install](#install) · [Architecture](#architecture)

</div>

<br />

![paseo-mux hero banner: Terminal panes bridged to Paseo Chat and Live Terminal on desktop and phone](docs/images/hero-banner.svg)

> [!NOTE]
> **Local-only · Zero background vendor API calls.** `paseo-mux` runs all detected backends together by default (`Backend mode: Auto`), never starts or stops a backend, and makes no network requests of its own.

---

## Why paseo-mux?

<table>
<tr>
<td width="33%" valign="top">

### 1. Three Backends, One View
**`tmux` · `herdr-core` · `Rex`**

Runs all three simultaneously (`Auto` mode) with deterministic cross-backend deduplication (`herdr-core > Rex > tmux`). Lists both **local** panes and **remote `herdr-core` & `Rex` hosts** with cross-host chat attach — including sessions started over SSH or scripts.

</td>
<td width="33%" valign="top">

### 2. All Major CLI Agents
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi` · `Generic / Others`**

Dedicated adapters read native JSONL transcripts (tool calls, diffs, context/quota telemetry, scoped terminal approval cards, Pi live model & thinking controls), while **Generic (Mux)** discovers allowlisted generic CLI agents (`omp`, `opencode`, `gemini`, `aider`) for attach-only screen-sample chats.

</td>
<td width="33%" valign="top">

### 3. Both `Chat` & `Terminal`
**Full Paseo Chat + Live Terminal**

Not limited to terminal mirroring or chat-only wrappers: every agent pane opens as a **Paseo Chat** (with transcript history where the session is identified, plus images/files, mid-turn Steer, Stop, and approvals on supported adapters; screen samples for Generic), and every **`herdr-core` / `tmux`** pane also opens as a **live Terminal** (plus plain shells/editors/builds) on desktop & phone — driving the exact same process. *(Rex blocks are GUI-managed and have no CLI terminal attach.)*

</td>
</tr>
</table>

---

## Showcase

All screenshots below are live captures from Paseo running `paseo-mux`.

### 1. Mux Overview — Every Agent & Terminal in One Dashboard

Open **Mux** from Paseo's sidebar, the command center, or the **Mux** pill in any chat composer. Every agent row gives you one-click access to its full Paseo **Chat** (attaching automatically on demand if no chat exists yet), and `tmux` / `herdr-core` rows also offer their live **Terminal**, while plain `tmux` / `herdr-core` shells open directly as Paseo terminals.

![Real Paseo Desktop running the Mux Overview screen with Needs you banner, Status filters, Antigravity, Claude Code, Codex, and Chat + Terminal actions](docs/images/showcase-desktop-mux.png)

### 2. Full Agent Chat — Native Transcript, Tool Calls & Steer

Click **Chat** on any agent row to open a running multiplexer agent as a Paseo chat — with native conversation history and tool calls once its session is identified (see [below](#mux-or-paseos-built-in-agents) for Codex/Pi/Generic caveats), file links, scoped approval cards (`[Allow once]` / `[Trust folder]` / `[Deny]`), images/files, mid-turn Steer, Stop (`Esc`), and context/quota telemetry. The composer also shows a live **Terminal** pill (`tmux` / `herdr-core`) to jump straight to the underlying pane, and surfaces the active session's model and thinking level directly in Paseo's native composer selectors.

![Real Paseo Desktop Agent Chat attached to a live Claude Code tmux pane with tool call, structured markdown response, and Mux composer pill](docs/images/showcase-desktop-chat.png)

### 3. Live Terminal — Same Process, Zero Context Switch

Click **Terminal** on a row (or in the chat composer / sibling terminal tab) to interact directly with the **exact same live `tmux` / `herdr-core` pane** inside Paseo. Closing a terminal tab only detaches the attach client — your pane and agent keep running untouched. *(Rex blocks have no interactive CLI attach command; use the Rex app for direct terminal access.)*

![Real Paseo Desktop Live Terminal tab attached to the exact same Claude Code tmux pane showing the identical reply in Claude Code TUI](docs/images/showcase-desktop-terminal.png)

### 4. On the Go — Mobile Overview & Attached Chat

Watch running panes, respond to blocked approvals, and chat with your desktop or remote-host agents straight from your phone — with unread **Finished** badges synced across devices.

![Real Paseo Mobile screenshots showing the compact Mux Overview and attached Claude Code chat side by side](docs/images/showcase-mobile.png)

---

## Chat & Terminal Capabilities

| Workflow | What you can do in Paseo |
|---|---|
| **Full Agent Chats** | Attach to running agents (loading prior history when the session is identified; Generic is screen-sampled only) or launch fresh ones via **+ New**. Read native transcripts with tool calls on supported adapters, send prompts/images/files, **Steer** mid-turn, hit **Stop** (`Esc` or Pi companion abort), answer scoped approval cards (`[Allow once]` / `[Trust folder]` / `[Deny]`; `[Deny]`-only when unrecognised or no one-time/trust option exists), inspect context & quota telemetry, and switch Pi models/thinking live. |
| **Live Terminals** | Open any `tmux` or `herdr-core` agent pane (**Terminal** on the row or composer) or plain shell/editor/build pane (**Terminals** chip) as a native Paseo terminal. Closing a terminal tab only detaches the attach client — your pane and agent keep running untouched. Mux never types into a plain shell. *(Rex blocks are GUI-managed and don't support CLI terminal attach.)* |
| **Multi-Host & Multi-Backend** | Aggregate `herdr-core`, `Rex`, and `tmux` panes in one view; group & sort by **Project** (default, local and matched hosts first), **Host**, **Agent**, **Backend**, or **Activity**; filter inline by **Status** (`Needs you`, `Finished`, `Working`, `Idle`, `Terminals`), or open **Filter** for **Host** (`local` + remote `herdr-core` & `Rex` machines with cross-host chat attach) and **Backend**. |
| **Cross-Device Sync** | Blocked agents trigger a top **Needs you** call-out, sidebar/workspace attention badges, and optional native notifications; turns that finish while you are away get a green **Finished** dot stored on the daemon so desktop and phone stay in sync. |

---

## Supported Agents & Backends

| Provider | Timeline Source | Chat Input & Stop | Extras |
|---|---|---|---|
| **Claude Code (Mux)** | Local JSONL transcript | Prompts, images, files & mid-turn steers via pane; `Esc` stops | Context & quota telemetry, `/` commands, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Codex (Mux)** | Local rollout JSONL | Prompts, images, files & mid-turn steers via pane; `Esc` stops | Context & quota telemetry, `/` commands, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Antigravity (Mux)** | Local `agy` transcript | Prompts, images, files & mid-turn steers via pane; `Esc` stops | Manual quota refresh, `/` commands, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Pi (Mux)** | Pi session file | Pi input companion UDS; falls back to backend input with best-effort screen draft check & `Esc` stop | Live model & thinking-level controls and native abort (with companion) |
| **Generic (Mux)** | Visible screen samples | Pane input; `Esc` stops | Attach-only discovery for allowlisted CLIs (`omp`, `opencode`, `gemini`, `aider`); no launch, restart, or approval cards |

**Supported Backends:** `herdr-core` (JSON-RPC 2.0 Unix socket, local & remote hosts, Chat + Live Terminal) · **[Rex](https://superlogical.ai/rex)** (connect-only CLI + NDJSON stream, local & remote hosts, Chat only — no CLI terminal attach) · **tmux** (CLI + shared `/proc` scan + optional exact-binding hooks, Chat + Live Terminal).

---

## Mux or Paseo's Built-in Agents?

Paseo can run Claude Code, Codex, Antigravity, Pi and others as daemon-managed subprocesses (chat only). **Mux** is for the terminal-native workflow: the agent stays in a pane you own, while Paseo gives you **both** full Chat and live Terminal access to that exact process.

![Comparison between Paseo built-in agents and Mux Chat + Terminal workflow](docs/images/workflow-comparison.svg)

<details>
<summary><strong>Detailed feature-by-feature comparison</strong></summary>

| | Paseo Built-in Agent | Through Mux |
|---|---|---|
| **Who starts the agent** | Paseo daemon, when you start a chat | You, in a `herdr-core`, Rex or `tmux` pane (or **+ New** on the Mux screen) |
| **Use from terminal too** | No, lives only in Paseo | Yes — terminal, Paseo Chat, and (`herdr-core`/`tmux`) Paseo Terminal all drive the same process |
| **Agents started elsewhere** | Not visible | Listed and attachable (SSH, scripts, existing tmux sessions). Prior history loads when the session is identified — reliably on Claude Code & Antigravity; Pi needs the companion (or `--session`/hook); some externally started Codex sessions lack history until identified (e.g. daemon mode without `--no-daemon`, see [Troubleshooting](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)); Generic is screen-sampled only |
| **Timeline** | Streamed from the agent | Read from the agent's own transcript once the session is identified, tool calls included (Generic: screen samples) |
| **Sending & Stop** | Through the agent's API | Typed into the pane; Stop sends `Esc` (Pi: via input companion, or degraded backend fallback + `Esc`) |
| **Approvals** | Paseo permission prompts | Terminal's own dialog as a scoped card (`[Allow once]` / `[Trust folder]` / `[Deny]`; `[Deny]`-only when unrecognised or no one-time/trust option exists) |
| **Model, mode, thinking** | Picked in Paseo profiles | Set in the terminal (Pi: live model and thinking controls in Paseo) |
| **Overview** | Paseo workspaces | **Mux** screen: every pane across backends & hosts, who needs you, grouping/sorting, search, filters, and shortcuts |

</details>

Use **built-in agents** when work starts and stays in Paseo. Use **Mux** when you live in a terminal multiplexer and want full Chat + Terminal control over those same agents from desktop or phone.

---

## Safety by Design

Typing into live terminals requires strict guardrails. `paseo-mux` verifies process identity, terminal state, and delivery at every step:

![Four-stage safety pipeline: Identity Check, Pre-Send Guards, Verified Delivery, and Safe Approvals](docs/images/safety-pipeline.svg)

> [!IMPORTANT]
> **Known backend caveats:** Leftover terminal drafts are caught before sending on `tmux` and `Rex` (using ANSI color attributes to distinguish dim placeholders from real drafts), and both `tmux` and `Rex` verify pasted text against the screen hash before pressing Enter. On `herdr-core`, `terminal.read` strips ANSI colors, so single-line drafts cannot be distinguished from placeholder hints and are not blocked (multi-line drafts, bash mode, and open menus are still caught). Typing in the terminal mid-send can still interleave on `herdr-core`/`Rex`. Attachments support images, files, and text only.

---

## Install

**Prerequisites:** [Paseo](https://paseo.sh) `>= 0.20.0` (app `>= 0.20.0` for composer pills and active-reading unread suppression; daemon `>= 0.19.0`) with **Settings → Plugins → Enable plugins** turned on, Node (`^22.13.0 || >=24.3.0`) on the daemon host, and at least one of `herdr-core`, `rex`, or `tmux`. *(Plugins run unsandboxed as your user.)*

### 1. Install the plugin

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin
```

### 2. Disable Paseo's built-in usage polling

Paseo's own daemon usage polling reads agent OAuth credentials; disable it in `~/.paseo/config.json` (the Mux screen warns until you do):

```json
{
  "daemon": {
    "usage": {
      "enabled": false
    }
  }
}
```

### 3. Optional extras

- **Exact transcript binding per pane (recommended for multi-agent folders):**
  ```bash
  node plugin/scripts/install-tmux-hooks.mjs --optional
  ```
- **Using Pi?** Pi panes on `herdr-core`, `Rex`, and `tmux` work out of the box via degraded backend fallback (with best-effort visible-screen draft checks and `Esc` Stop). Open **Mux** in the sidebar (or **Settings → Plugins → Mux**) and click **Install companion** to enable automatic session-file discovery, exact draft/dialog protection, native companion abort, and live model/thinking controls. The plugin never installs it automatically.

<details>
<summary><strong>Update & Uninstall</strong></summary>

```bash
# Update to the latest version
paseo plugin update paseo-mux

# Remove plugin + all hooks, caches, and Pi companion it installed
paseo plugin remove paseo-mux
# Or clean up hooks/caches standalone:
node plugin/scripts/uninstall-hooks.mjs
```

</details>

---

## Architecture

![paseo-mux layered architecture: Paseo Client, Server Core, Composite PaneBackend, and Backends](docs/images/architecture-diagram.svg)

- **Neutral core (`plugin/server/`)** — Agent-agnostic binding validation, `TurnTracker`, idempotent prompt delivery, TUI approval parsing, and single-flight snapshot caching.
- **Harness adapters (`plugin/server/harness/`)** — Isolated adapters for `claude`, `codex`, `agy`, `pi`, and `generic`.
- **Composite backend (`plugin/server/backend/`)** — Runs `herdr-core`, `Rex`, and `tmux` together with deterministic deduplication and prefix routing (`hc:`, `rex:`, `tmux:`).

---

## Docs

| Guide | What's inside |
|---|---|
| **[USAGE.md](docs/USAGE.md)** | Mux screen walkthrough, chatting, terminals, remote hosts (`herdr-core` & `Rex`), read-only freeze reasons, settings, and `agent.metadata.mux` contract |
| **[TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | Fixes for specific notices, connection issues, and companion setup |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | Contributor map, module seams, turn lifecycle, and delivery failure codes |
| **[AGENTS.md](AGENTS.md)** | Commands, hard constraints, and safety invariants for coding agents working on this repo |
| **[Issues](https://github.com/evilgaoshu/paseo-mux/issues)** | Report bugs — include output from `paseo plugin logs paseo-mux` |

---

## Develop

```bash
cd plugin && npm install --legacy-peer-deps && npm run typecheck && npm test
```

> After modifying `plugin/harness-extension/pi.ts`, run `npm run sync:companion-source`.

<details>
<summary><strong>Real-backend smoke tests & golden fixture scripts</strong></summary>

Run from `plugin/`:

```bash
npm run test:tmux-smoke                                # real tmux integration smoke
npm run test:herdr-core-smoke                          # real herdr-core smoke (skips if not on PATH)
npm run test:rex-smoke                                 # real Rex smoke on a private `rex server run` (skips if not on PATH)
npm run test:e2e:daemon                                # isolated paseo daemon + real tmux e2e gate (skips if paseo/tmux not on PATH)
node scripts/record-rex-fixtures.mjs --allow-mutating --diff   # re-record & diff Rex golden fixtures
node scripts/capture-tui-fixtures.mjs --diff                   # re-capture & diff real TUI fixtures in isolated tmux
```

Linux CI runs all of these except the fixture scripts. macOS CI (`ci-macos.yml`, arm64, not a merge gate) runs the unit tests, the tmux, Rex and herdr-core smokes and the daemon e2e gate.

</details>

---

## Credits

Started as a fork of [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr), itself a fork of [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr), which first brought OMP agents running in Herdr into Paseo chats. MIT licensed; the original copyright notice is kept in [LICENSE](LICENSE).
