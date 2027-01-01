<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**Full Agent Chats + Live Terminals for your multiplexer panes — on desktop and phone.**

A [Paseo](https://paseo.sh) plugin (UI name **Mux**) for chatting with and controlling Claude Code, Codex, Antigravity (`agy`), [Pi](https://github.com/earendil-works/pi), and plain terminals running in **herdr-core**, **[Rex](https://superlogical.ai/rex)**, or **tmux** panes.

**English** · [简体中文](README.zh-CN.md)

[![Backends](https://img.shields.io/badge/Backends-tmux%20%C2%B7%20herdr--core%20%C2%B7%20Rex-20744A?style=flat-square)](#supported-agents--backends)
[![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20agy%20%C2%B7%20Pi-4CC38A?style=flat-square)](#supported-agents--backends)
[![Modes](https://img.shields.io/badge/Modes-Chat%20%2B%20Terminal-2F664B?style=flat-square)](#why-paseo-mux)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[Why paseo-mux](#why-paseo-mux) · [Showcase](#showcase) · [Providers](#supported-agents--backends) · [Mux vs. Built-in](#mux-or-paseos-built-in-agents) · [Hooks](#what-needs-hooks) · [Safety](#safety-by-design) · [Limitations](#known-limitations) · [Install](#install) · [Architecture](#architecture)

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

Runs all three simultaneously (`Auto` mode) with deterministic cross-backend deduplication (`herdr-core > Rex > tmux`). Lists both **local** panes and **remote `herdr-core` hosts** with cross-host chat attach — including sessions started over SSH or scripts.

</td>
<td width="33%" valign="top">

### 2. All Major CLI Agents
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi`**

Dedicated adapters read native JSONL transcripts with tool calls, diffs, context/quota telemetry, scoped terminal approval cards, Claude Code and Codex live session-scoped model switching, and Pi live model & thinking controls. Other CLI agents (`omp`, `opencode`, `gemini`, `aider`) are listed as terminals.

</td>
<td width="33%" valign="top">

### 3. Both `Chat` & `Terminal`
**Full Paseo Chat + Live Terminal**

Not limited to terminal mirroring or chat-only wrappers: open agent panes as full **Paseo Chats** (history, images/files, mid-turn Steer, Stop, and approvals) and jump straight into their **live Terminal** (plus plain shells, editors, and builds) on desktop & phone — driving the exact same process. See [Known limitations](#known-limitations) for per-backend and per-adapter boundaries.

</td>
</tr>
</table>

---

## Showcase

All screenshots below are live captures from Paseo running `paseo-mux`.

### 1. Mux Overview — Every Agent & Terminal in One Dashboard

Open **Mux** from Paseo's sidebar, the command center, or the **Mux** pill in any chat composer. Every agent row gives you one-click access to its full Paseo **Chat** (attaching automatically on demand if no chat exists yet) and, on backends with terminal attach, its live **Terminal** — while plain shells open directly as Paseo terminals.

![Real Paseo Desktop running the Mux Overview screen with herdr-core and tmux backends, Needs you banner, status filters, Claude Code, Codex, Antigravity, Pi, plain shell, and Chat + Terminal actions](plugin/assets/showcase-desktop-mux.png)

### 2. Full Agent Chat — Native Transcript, Tool Calls & Steer

Click **Chat** on any agent row to open a running multiplexer agent as a Paseo chat — with native conversation history and tool calls, clickable file links, scoped approval cards (`[Allow once]` / `[Trust folder]` / `[Deny]`), images/files, mid-turn Steer, Stop (`Esc`), and context/quota telemetry (see [Known limitations](#known-limitations) for per-adapter details). The composer also includes a live **Terminal** pill to jump straight to the underlying pane (for Claude Code it reads `Terminal · 2 shells` or `Terminal · 4 background tasks` while background work runs; the count also appears in the row's Details, read-only from the terminal footer), shows a goal pill (**Goal active**, **Goal paused**, **Goal blocked**, or **Goal limit reached**) while a local Claude Code or Codex session records a `/goal` (its condition, last check, and **Clear goal**), displays the pane's terminal backend next to the selectors, and surfaces the active session's model, thinking level, and (for Claude Code, Codex, and Antigravity) permission mode directly in Paseo's native composer selectors.

![Real Paseo Desktop Agent Chat attached to a live Claude Code tmux pane with an expanded file read tool call, structured markdown reply, Mux and Terminal composer pills, and backend selector bar](plugin/assets/showcase-desktop-chat.png)

### 3. Live Terminal — Same Process, Zero Context Switch

Click **Terminal** on a row (or in the chat composer / sibling terminal tab) to interact directly with the **exact same live `tmux` / `herdr-core` pane** inside Paseo. Closing a terminal tab only detaches the attach client — your pane and agent keep running untouched.

![Real Paseo Desktop Live Terminal tab attached to the exact same Claude Code tmux pane showing the identical prompt, file read, and reply inside the live xterm view](plugin/assets/showcase-desktop-terminal.png)

### 4. On the Go — Mobile Overview & Attached Chat

Watch running panes, respond to blocked approvals, and chat with your desktop or remote-host agents straight from your phone — with unread **Finished** badges synced across devices.

![Real Paseo Mobile screenshots side by side showing the compact Mux Overview with all four agents and shell on the left and the attached Claude Code chat on the right](plugin/assets/showcase-mobile.png)

---

## Supported Agents & Backends

### Agents

| | Claude Code | Codex | Antigravity | Pi |
|---|:---:|:---:|:---:|:---:|
| Full transcript with tool calls | ✅ | ✅ | ✅ | ✅ |
| **+ New** from Paseo | ✅ | ✅ | ✅ | ✅ |
| Images and files | ✅ | ✅ | ✅ | As file paths |
| Steer a running turn | ✅ | ✅ | ✅ | ✅ |
| Stop | ✅ | ✅ | ✅ | ✅ |
| Approval cards | ✅ | ✅ | ✅ | In terminal |
| Question cards | Single-choice | In terminal | Read-only | In terminal |
| Sub-agent timelines | ✅ local | ❌ | ✅ local | ❌ |
| Switch model live | ✅ local | ✅ local | ❌ | 🧩 local |
| Switch thinking live | ❌ | ❌ | ❌ | 🧩 local |
| Switch permission mode live | ✅ local | ✅ local | ❌ | — |
| Plan quota | 🪝 | ✅ | On request | ❌ |

🪝 needs [session hooks](#what-needs-hooks) · 🧩 needs the [Pi input companion](#pi-input-companion) · Other CLI agents (`omp`, `opencode`, `gemini`, `aider`) are listed as terminals, without chat

### Backends

| | `tmux` | `herdr-core` | [Rex](https://superlogical.ai/rex) (Experimental) |
|---|:---:|:---:|:---:|
| Chat, approvals, Stop, **+ New** | ✅ | ✅ | ✅ |
| Live terminal in Paseo | ✅ | ✅ | ❌ |
| Remote hosts | ❌ | ✅ | ❌ |
| Catches a leftover one-line draft before sending | ✅ | ✅ [(limits)](#known-limitations) | ✅ |

> **Experimental** means usable, but with narrower coverage and less stability. **Rex** is supported for the core scenarios, and bugs there get fixed.

---

## Mux or Paseo's Built-in Agents?

Paseo can already run Claude Code, Codex, Antigravity and Pi itself, as processes that live inside Paseo. **Mux** connects Paseo to agents that live in your terminal panes.

![Comparison between Paseo built-in agents and Mux Chat + Terminal workflow](docs/images/workflow-comparison.svg)

| Choose built-in agents when… | Choose Mux when… |
|---|---|
| Work starts and stays in Paseo | You work in `tmux`, `herdr-core` or Rex and want the same agent on your phone |
| You want token-by-token replies, rewind, interactive sub-agents, or Paseo's own tools inside the agent | You want Chat **and** the real terminal on one process |
| You change model, thinking or permission mode mid-chat | You want to pick up agents started over SSH, by scripts, or before you opened Paseo |

You can use both side by side.

### Feature comparison

✅ supported · 🟡 partly, see the note · 🪝 needs the optional [session hooks](#what-needs-hooks) · ❌ not available

| | Built&#8209;in | Mux | Notes |
|---|:---:|:---:|---|
| **Where the agent runs** | | | |
| Chat and your own terminal drive the same process | ❌ | ✅ | |
| Attach to an agent that is already running | ❌ | ✅ | Built-in can import a saved session, which starts a new process; Mux resumes saved sessions in a new pane via **+ New** → **Session**, Paseo's **Import session**, or sending in a reopened chat |
| Open the agent's live terminal in Paseo | ❌ | 🟡 | `tmux` and `herdr-core`; Rex is chat only |
| Start a new agent from Paseo | ✅ | ✅ | Mux: **+ New** |
| **Chat** | | | |
| History, tool calls, diffs, plans | ✅ | ✅ | Mux reads the agent's own transcript |
| Replies stream token by token | ✅ | ❌ | Mux shows each message once the agent records it |
| Images and files | ✅ | 🟡 | Mux: local panes only; Pi receives file paths |
| Slash commands and Stop | ✅ | ✅ | |
| Steer a running turn | 🟡 | ✅ | Built-in Antigravity takes follow-ups after the turn ends |
| Rewind the conversation | 🟡 | ❌ | Built-in: Claude Code, Codex, Pi. With Mux, rewind in the terminal |
| Subagents track | 🟡 | 🟡 | Built-in: Claude Code, Codex, Antigravity. Mux: local Claude Code and Antigravity (read-only) |
| **Control** | | | |
| Pick model, thinking and permission mode at launch | ✅ | ✅ | Pi has no permission modes |
| Change model mid-chat | ✅ | 🟡 | Mux: local Claude Code (in a cached conversation it asks you to confirm in the terminal) and Codex; local Pi with its [companion](#pi-input-companion) |
| Change thinking mid-chat | ✅ | 🟡 | Mux: local Pi with its companion |
| Change permission mode mid-chat | ✅ | 🟡 | Mux: local Claude Code started with a permission mode, and local Codex after its first message, while idle; never to Bypass or Full Access |
| Approve or deny from Paseo | ✅ | ✅ | Mux: Claude Code, Codex, Antigravity, through the terminal's own dialog |
| Approve without touching the terminal | ✅ | 🪝 | Mux: Claude Code only |
| Answer the agent's questions | ✅ | 🟡 | Mux: Claude Code single-choice questions that are fully visible; Antigravity shows read-only question cards (answered in the terminal) |
| Paseo tools and MCP servers added by Paseo | ✅ | ❌ | With Mux, the agent uses its own MCP config |
| **Usage and overview** | | | |
| Context usage | ✅ | ✅ | |
| Plan quota | ✅ | 🟡 | Mux: Codex automatic, Antigravity on request, Claude Code 🪝. Built-in polling reads your CLI credentials, so [turn it off](#2-disable-paseos-built-in-usage-polling) |
| One screen for every pane, backend and host | ❌ | ✅ | Groups, filters, **Needs you**, **Finished** |

<sub>Checked against Paseo 0.23.2 and the current `main` of this repo.</sub>

---

## What Needs Hooks?

**Nothing in the core needs hooks.** Finding agents, chat, sending, Stop, approval cards, **+ New** and the live terminal all work right after install. Hooks add precision, plus a few Claude Code extras:

| With hooks you get | Agents | Without hooks |
|---|---|---|
| The exact transcript for each pane, even with several agents in one folder | Claude Code `>= 1.0.62`, Codex, Antigravity `>= 1.5.22`, Pi | Matched by process and folder, which can be ambiguous |
| 5-hour and weekly quota | Claude Code on Pro, Max or Ultra | Not shown |
| The full `Bash` command on approval cards | Claude Code `>= 2.1.75` | Only what fits on the terminal screen |
| Approvals sent straight to Claude, with no keystrokes | Claude Code `>= 2.1.332`, for `Bash`, `Edit`, `Write`, `NotebookEdit` | A guarded keystroke in the terminal dialog |
| Proof that a hook decision took effect (**Confirmed** / **Unconfirmed** / **Not applied**) | Claude Code `>= 2.1.332` | Not shown |

**Install:** **Mux → Hooks → Install hooks → Confirm install**, then restart running agents. Mux lists every file first, keeps your own hooks and `statusLine`, and never changes hooks by itself. **Remove hooks** undoes it. Each agent's row can also install, update or remove just that agent's hooks. Details: [Session hooks](docs/USAGE.md#session-hooks-optional).

### Pi input companion

Pi uses a separate add-on, not a hook. Without it Pi still chats. With it you also get live model and thinking changes, native abort, automatic session discovery, and exact draft and dialog protection. Install it by clicking **Enable input** (or **⋯**) on a local Pi row in **Mux** and pressing **Install** — or pressing **Install** in **Settings → Plugins → Mux → Pi input companion** — then run `/reload` in Pi.

---

## Safety by Design

Typing into live terminals requires strict guardrails. `paseo-mux` verifies process identity, terminal state, and delivery at every step:

![Four-stage safety pipeline: Identity Check, Pre-Send Guards, Verified Delivery, and Safe Approvals](docs/images/safety-pipeline.svg)

For backend-specific delivery differences, draft-guard boundaries, and approval card fallbacks, see [Known limitations](#known-limitations).

---

## Known limitations

| Area | Limitation | What to do |
|---|---|---|
| **`herdr-core`** | A leftover one-line draft is refused only when Mux can tell it from a grey hint: not while the agent is working or draws without color. Anything typed after the check can mix with the message | Clear the draft first. [Limits](docs/USAGE.md#limits) |
| **Rex** (Experimental) | No live terminal in Paseo; Mux never starts Rex; typing mid-send can mix with the message | Use the Rex app for the terminal. [More](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing) |
| **`tmux`** | Several agents in one folder can be matched to the wrong session without hooks | [Install hooks](#what-needs-hooks). [More](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated) |
| **Claude Code** | Multi-select, cut-off and free-text questions, and multi-question prompts on remote panes, are read-only in Paseo | Answer them in the terminal |
| **Codex** | Replies stay hidden when Codex uses its shared daemon in `tmux` or Rex, runs with `--yolo` / `-a never`, or is on a remote host, until Mux learns the session ID | Use **+ New** or `codex --no-daemon`. [More](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat) |
| **Antigravity** | Question screens render as read-only question cards in Paseo (no `Allow once` or `Deny`); quota refreshes only when you ask; hooks need `agy >= 1.5.22` because older versions can freeze subagents; sub-agent timelines are read-only, local-only, capped (32 per parent, 200 items / 2 MiB), and `Esc` leaves running sub-agents alive | Answer questions in the terminal; `/refresh-quota` or **Refresh Antigravity quota** in Command Center for quota |
| **Pi** | Without the companion (or session hook) in `tmux` or Rex, with `--no-session`, or on a remote pane: history and replies stay hidden in Chat (messages still run in Pi), with basic draft checks only and `Esc` for Stop | [Install the companion](#pi-input-companion), run `/reload`, and reopen from Mux (for `--no-session`, restart Pi without it). [More](docs/TROUBLESHOOTING.md#pi-history-and-replies-are-hidden-in-this-chat) |
| **Approvals** | Allow is left out when the dialog is cut off, unrecognised, or has no one-time option. If the screen changes first, nothing is sent | Answer in the terminal, or tap **Deny**. [More](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused) |
| **Attachments** | Images, files and text only, and not on remote panes | Send other assets as a file path |
| **Remote panes** (`herdr-core`) | Chat needs Paseo with this plugin on the remote host; no **+ New** or Restart from here; first history takes about 5 s | Use **Map host**. [More](docs/USAGE.md#remote-hosts-herdr-core) |

---

## Install

**Prerequisites** (*plugins run unsandboxed as your user*):
- [Paseo](https://paseo.sh) `>= 0.20.0` (app `>= 0.20.0` for composer pills and active-reading unread suppression; daemon `>= 0.19.0`) with **Settings → Plugins → Enable plugins** turned on (or `paseo daemon config set pluginsEnabled true`, then `paseo daemon restart`)
- Node `^22.13.0 || >=24.3.0` on the daemon host
- At least one of `herdr-core`, `rex`, or `tmux`

> [!WARNING]
> **Keep the Paseo daemon local.** Mux types into your terminals and answers approval prompts, so anyone who can reach your Paseo daemon can run commands as you. Leave the daemon on its default `127.0.0.1` listen address. Never bind it to `0.0.0.0` or a public IP, and never forward its port to the internet. To use Paseo from your phone or another machine, pair it with `paseo daemon pair`, or go through a private network you control, such as an SSH tunnel or a VPN.

> [!TIP]
> **Installing with a coding agent?** Point it at [docs/INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md). It gives step-by-step commands with checks, and lists the changes the agent must ask you about first.

### 1. Install the plugin

```bash
paseo plugin install evilgaoshu/paseo-mux
```

This installs the release reviewed for the [Paseo plugin registry](https://paseo.sh/plugins/evilgaoshu/paseo-mux), pinned to its exact commit. To install from git instead, pin a release tag with `--ref`; without it, Paseo installs whatever is on `main` right now:

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.6.5
```

### 2. Disable Paseo's built-in usage polling

> [!IMPORTANT]
> Paseo's own daemon usage polling reads your agent CLIs' OAuth credentials. Turn it off. Until you do, the Mux screen shows a warning with a **Disable usage polling** button, which backs up `config.json` and then changes only this key.

```bash
paseo daemon config set daemon.usage.enabled false
paseo daemon restart
```

Or set it in `~/.paseo/config.json` and restart the daemon:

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

| Extra | Install it when | How |
|---|---|---|
| **Session hooks** | You run several agents in one folder, or want Claude Code quota and direct approvals ([full list](#what-needs-hooks)) | **Mux → Hooks → Install hooks → Confirm install**, then restart running agents |
| **Pi input companion** | You use Pi ([what it adds](#pi-input-companion)) | **Enable input** (or **⋯**) → **Install** on a local Pi row in **Mux**, or **Install** in **Settings → Plugins → Mux → Pi input companion**, then `/reload` in Pi |

Neither is ever installed automatically. Direct approvals wait up to 30 s, and only while someone is viewing the chat; change that or set it to `0` in **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)**.

<details>
<summary><strong>Update & Uninstall</strong></summary>

```bash
# Review and apply available updates (a registry install moves to the newest reviewed release)
paseo plugin update paseo-mux
# Move a git install to another release tag (registry installs do not take --ref)
paseo plugin update paseo-mux --ref v0.6.5

# Remove plugin + all hooks, caches, and Pi companion it installed
paseo plugin remove paseo-mux
```

To remove only optional session hooks while keeping the plugin installed, use **Mux → Hooks** or **Settings → Plugins → Mux → Session hooks** (**Remove hooks**).

</details>

---

## Architecture

![paseo-mux layered architecture: Paseo Client, Server Core, Composite PaneBackend, and Backends](docs/images/architecture-diagram.svg)

- **Neutral core (`plugin/server/`)** — Agent-agnostic binding validation, `TurnTracker`, idempotent prompt delivery, TUI approval parsing, and single-flight snapshot caching.
- **Harness adapters (`plugin/server/harness/`)** — Isolated adapters for `claude`, `codex`, `agy`, and `pi`.
- **Composite backend (`plugin/server/backend/`)** — Runs `herdr-core`, `Rex`, and `tmux` together with deterministic deduplication and prefix routing (`hc:`, `rex:`, `tmux:`).

---

## Docs

| Guide | What's inside |
|---|---|
| **[USAGE.md](docs/USAGE.md)** | Mux screen walkthrough, chatting, terminals, remote `herdr-core` hosts, read-only freeze reasons, settings, and `agent.metadata.mux` contract |
| **[TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | Fixes for specific notices, connection issues, and companion setup |
| **[INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md)** | Step-by-step install instructions for a coding agent, with safety rules and checks |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | Contributor map, module seams, turn lifecycle, and delivery failure codes |
| **[AGENTS.md](AGENTS.md)** | Commands, hard constraints, and safety invariants for coding agents working on this repo |
| **[Issues](https://github.com/evilgaoshu/paseo-mux/issues)** | Report bugs — include output from `paseo plugin logs paseo-mux` (set `PASEO_MUX_DEBUG=1` on the daemon for debug logs) and **Settings → Plugins → Mux → Diagnostics → Copy diagnostics** |

---

## Develop

```bash
cd plugin && npm ci && npm run lint && npm run typecheck && npm test
```

> After modifying `plugin/harness-extension/pi.ts`, run `npm run sync:companion-source`.

<details>
<summary><strong>Real-backend smoke tests & golden fixture scripts</strong></summary>

Run from `plugin/`:

```bash
npm run test:tmux-smoke                                # real tmux integration smoke
npm run test:herdr-core-smoke                          # real herdr-core smoke (skips if not on PATH)
npm run test:rex-smoke                                 # real Rex smoke on a private `rex server run` (skips if not on PATH)
npm run test:e2e:daemon                                # isolated paseo daemon + real tmux, herdr-core & Rex e2e gate
npm run test:e2e:frontend                              # isolated paseo daemon + Playwright Chromium desktop/mobile e2e gate
npm run test:e2e:fake-model                            # real Claude Code against a local fake model (zero tokens)
npm run test:e2e:real-cli                              # real CLIs startup/control-plane canary + TUI fixture diff (zero tokens)
node ../scripts/record-rex-fixtures.mjs --allow-mutating --diff   # re-record & diff Rex golden fixtures
node ../scripts/capture-tui-fixtures.mjs --diff                   # re-capture & diff real TUI fixtures in isolated tmux
```

Linux CI runs all of these except the fixture scripts. macOS CI (`ci-macos.yml`, arm64, not a merge gate) runs the unit tests, the tmux, Rex and herdr-core smokes and the daemon e2e gate.

</details>

---

## Credits

Started as a fork of [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr), itself a fork of [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr), which first brought OMP agents running in Herdr into Paseo chats. MIT licensed; the original copyright notice is kept in [LICENSE](LICENSE).

Thanks to everyone whose issues and PRs have improved this project: [@spellyaohui](https://github.com/spellyaohui).
