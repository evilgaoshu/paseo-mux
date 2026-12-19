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

[Why paseo-mux](#why-paseo-mux) · [Showcase](#showcase) · [Providers](#supported-agents--backends) · [Mux vs. Built-in](#mux-or-paseos-built-in-agents) · [Safety](#safety-by-design) · [Limitations](#known-limitations) · [Install](#install) · [Architecture](#architecture)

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
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi` · `Generic / Others`**

Dedicated adapters read native JSONL transcripts with tool calls, diffs, context/quota telemetry, scoped terminal approval cards, Codex live session-scoped model switching, and Pi live model & thinking controls — plus **Generic (Mux · Experimental)** discovery for additional CLI agents (`omp`, `opencode`, `gemini`, `aider`).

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

![Real Paseo Desktop running the Mux Overview screen with Needs you banner, Status filters, Antigravity, Claude Code, Codex, and Chat + Terminal actions](plugin/assets/showcase-desktop-mux.png)

### 2. Full Agent Chat — Native Transcript, Tool Calls & Steer

Click **Chat** on any agent row to open a running multiplexer agent as a Paseo chat — with native conversation history and tool calls, clickable file links, scoped approval cards (`[Allow once]` / `[Trust folder]` / `[Deny]`), images/files, mid-turn Steer, Stop (`Esc`), and context/quota telemetry (see [Known limitations](#known-limitations) for per-adapter details). The composer also includes a live **Terminal** pill to jump straight to the underlying pane, and surfaces the active session's model, thinking level, and (for Claude Code, Codex, and Antigravity) permission mode directly in Paseo's native composer selectors.

![Real Paseo Desktop Agent Chat attached to a live Claude Code tmux pane with tool call, structured markdown response, and Mux composer pill](plugin/assets/showcase-desktop-chat.png)

### 3. Live Terminal — Same Process, Zero Context Switch

Click **Terminal** on a row (or in the chat composer / sibling terminal tab) to interact directly with the **exact same live `tmux` / `herdr-core` pane** inside Paseo. Closing a terminal tab only detaches the attach client — your pane and agent keep running untouched.

![Real Paseo Desktop Live Terminal tab attached to the exact same Claude Code tmux pane showing the identical reply in Claude Code TUI](plugin/assets/showcase-desktop-terminal.png)

### 4. On the Go — Mobile Overview & Attached Chat

Watch running panes, respond to blocked approvals, and chat with your desktop or remote-host agents straight from your phone — with unread **Finished** badges synced across devices.

![Real Paseo Mobile screenshots showing the compact Mux Overview and attached Claude Code chat side by side](plugin/assets/showcase-mobile.png)

---

## Chat & Terminal Capabilities

| Workflow | What you can do in Paseo |
|---|---|
| **Full Agent Chats** | Attach to running agents with prior history or launch fresh ones via **+ New**. Read native transcripts and tool calls, send prompts/images/files, **Steer** mid-turn, hit **Stop** (`Esc` or Pi companion abort), answer scoped approval cards (`[Allow once]` / `[Trust folder]` / `[Deny]`), inspect context & quota telemetry, switch local Codex models live, and switch Pi models/thinking live. |
| **Live Terminals** | Open any `tmux` or `herdr-core` agent pane (**Terminal** on the row or composer) or plain shell/editor/build pane (**Terminals** chip) as a native Paseo terminal. Closing a terminal tab only detaches the attach client — your pane and agent keep running untouched. Mux never types into a plain shell. |
| **Multi-Host & Multi-Backend** | Aggregate `herdr-core`, `Rex` (**Experimental**), and `tmux` panes in one view; group & sort by **Project** (desktop default, local and matched hosts first), **Status** (compact/mobile default), **Host**, **Agent**, **Backend**, or **Activity**; filter inline by **Status** (`Needs you`, `Finished`, `Working`, `Idle`, `Terminals`), or open **Filter** for **Host** (`local` + remote `herdr-core` & `Rex` machines with cross-host chat attach) and **Backend**. |
| **Cross-Device Sync** | Blocked agents trigger a top **Needs you** call-out, sidebar/workspace attention badges, and optional native notifications; turns that finish while you are away get a green **Finished** dot stored on the daemon so desktop and phone stay in sync. |

---

## Supported Agents & Backends

| Provider | Timeline Source | Chat Input & Stop | Extras |
|---|---|---|---|
| **Claude Code (Mux)** | Local JSONL transcript | Prompts, images, files & mid-turn steers via pane; `Esc` stops (or hook interrupt during pending hook approval) | Context & quota telemetry, `/` commands, read-only sub-agent timelines (live & replay, nested), scoped approval cards (`Allow once` / `Trust folder` / `Deny`), synchronous hook approvals on `>= 2.1.332` (with optional hooks) |
| **Codex (Mux)** | Local rollout JSONL | Prompts, images, files & mid-turn steers via pane; `Esc` stops | Live session-scoped model switching (local panes), context & quota telemetry, `/` commands, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Antigravity (Mux)** | Local `agy` transcript | Prompts, images, files & mid-turn steers via pane; `Esc` stops | Read-only sub-agent timelines (live & replay, nested), manual quota refresh, `/` commands, scoped approval cards (`Allow once` / `Trust folder` / `Deny`) |
| **Pi (Mux)** | Pi session file | Pi input companion UDS (or backend fallback + `Esc` stop) | Live model & thinking-level controls and native abort (with companion) |
| **Generic (Mux · Experimental)** | Visible screen samples | Pane input; `Esc` stops | Attach-only discovery for allowlisted CLIs (`omp`, `opencode`, `gemini`, `aider`) |

**Supported Backends:** `herdr-core` (JSON-RPC 2.0 Unix socket, local & remote hosts, Chat + Live Terminal) · **[Rex](https://superlogical.ai/rex)** (**Experimental** — connect-only CLI, polled, local only, Chat) · **tmux** (CLI + shared `/proc` scan + optional exact-binding hooks, Chat + Live Terminal).

> **Experimental** (**Rex** and **Generic**) means functional, but with narrower coverage and lower stability than `tmux` / `herdr-core` and Claude Code / Codex / Antigravity (`agy`) / Pi, and interfaces or behavior may change. **Rex** is a supported backend for the core scenarios (agent discovery and status, chat, sending messages, approvals and Stop, `+ New` and close, reconnect), and bugs in them get fixed. **Generic** is best-effort and feature-frozen (security fixes only). See [Known limitations](#known-limitations) for details.

---

## Mux or Paseo's Built-in Agents?

Paseo can run Claude Code, Codex, Antigravity, Pi and others as daemon-managed subprocesses (chat only). **Mux** is for the terminal-native workflow: the agent stays in a pane you own, while Paseo gives you **both** full Chat and live Terminal access to that exact process.

![Comparison between Paseo built-in agents and Mux Chat + Terminal workflow](docs/images/workflow-comparison.svg)

<details>
<summary><strong>Detailed feature-by-feature comparison</strong></summary>

| | Paseo Built-in Agent | Through Mux |
|---|---|---|
| **Who starts the agent** | Paseo daemon, when you start a chat | You, in a `herdr-core`, Rex or `tmux` pane (or **+ New** on the Mux screen) |
| **Use from terminal too** | No, lives only in Paseo | Yes — native terminal, Paseo Chat, and Paseo Terminal (`herdr-core` / `tmux`) all drive the same process |
| **Agents started elsewhere** | Not visible | Listed and attachable (SSH, scripts, existing multiplexer sessions), with prior history loaded once the session is identified (see [Known limitations](#known-limitations) for Codex, Pi, and Generic) |
| **Timeline** | Streamed from the agent | Read from the agent's native transcript, tool calls included |
| **Sending & Stop** | Through the agent's API | Guarded delivery into the pane; Stop sends `Esc` (Pi uses its input companion when installed) |
| **Approvals** | Paseo permission prompts | Terminal's own dialog surfaced as a scoped card (`[Allow once]` / `[Trust folder]` / `[Deny]`) |
| **Model, mode, thinking** | Picked in Paseo profiles | Set in the terminal (local Codex: live model switching; Pi with companion: live model and thinking controls in Paseo) |
| **Overview** | Paseo workspaces | **Mux** screen: every pane across backends & hosts, who needs you, grouping/sorting, search, filters, and shortcuts |

</details>

Use **built-in agents** when work starts and stays in Paseo. Use **Mux** when you live in a terminal multiplexer and want full Chat + Terminal control over those same agents from desktop or phone.

---

## Safety by Design

Typing into live terminals requires strict guardrails. `paseo-mux` verifies process identity, terminal state, and delivery at every step:

![Four-stage safety pipeline: Identity Check, Pre-Send Guards, Verified Delivery, and Safe Approvals](docs/images/safety-pipeline.svg)

For backend-specific delivery differences, draft-guard boundaries, and approval card fallbacks, see [Known limitations](#known-limitations).

---

## Known limitations

| Backend / Adapter | Limitation | Why | Workaround / Details |
|---|---|---|---|
| **`herdr-core`** | Single-line leftover terminal drafts are not blocked before sending (multi-line drafts, bash mode, and open menus are still caught). Prompts are sent in a single backend call without re-verifying pasted text against the screen hash before Enter, and typing in the terminal mid-send can interleave. | `herdr-core`'s `terminal.read` strips ANSI color attributes, so single-line drafts cannot be distinguished from dim placeholder hints; delivery uses `herdr-core`'s single-step prompt call rather than two-step paste + hash verification (which `tmux` and `Rex` perform). | Clear single-line drafts in the terminal first and avoid typing mid-send. See [Messages from Paseo are refused](docs/TROUBLESHOOTING.md#messages-from-paseo-are-refused) and [Limits](docs/USAGE.md#limits). |
| **`Rex`** (**Experimental**) | Chat only — no **Terminal** / **Open in terminal** attach in Paseo; connect-only (never auto-started). Although leftover drafts are caught via ANSI colors and pasted text is verified against the screen hash before Enter, typing in the terminal mid-send can still interleave. | Rex blocks are GUI-managed with no interactive CLI attach command; Mux always probes Rex with `--autostart=false` and cannot lock out concurrent terminal typing during send. | Use the Rex app for direct terminal access and ensure the Rex server is running. See [Terminal / Open in terminal is missing](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing) and [No terminal backend is reachable](docs/TROUBLESHOOTING.md#no-terminal-backend-is-reachable). |
| **`tmux`** | Multi-agent folders without session hooks rely on process/folder matching; daemon-mode Codex without `--no-daemon` cannot report its session ID in `tmux`. | Without optional session hooks, multiple agents in one directory can be ambiguous; `tmux` does not set `OSC7577_TOKEN` or capture OSC 7577 resume sequences. | Install hooks from **Mux → Hooks** or **Settings → Plugins → Mux → Session hooks** (**Install hooks**); start Codex via **+ New** or `codex --no-daemon`. See [Session hook missing or outdated](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated) and [Codex replies are hidden in this chat](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat). |
| **`Claude Code`** | Prior history requires session identification (multi-agent folders without hooks may be ambiguous); model, mode, and thinking are set in the terminal; multi-question, multi-select, truncated, and free-text (`Type something else`) `AskUserQuestion` prompts stay read-only in Paseo. | Mux reads Claude's local JSONL transcript without replacing its TUI controls; single-choice `AskUserQuestion` prompts are answered from Paseo only when fully visible, navigable, and uniquely matched to the active local transcript (using the same single-step guarded arrow + Enter verification as approvals). | Install optional session hooks from **Mux → Hooks** or **Settings → Plugins → Mux → Session hooks** (**Install hooks**) for multi-agent folders and version-gated Claude Code lifecycle hooks. On Claude Code `>= 2.1.332`, synchronous `PermissionRequest` hook decisions (`Bash`, `Edit`, `Write`, `NotebookEdit`) are **enabled by default** once hooks are installed, wait only while someone is actively viewing the bound chat (10 s cap for subagents), and can be tuned or disabled (`0`) in **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)**; opt-in **Hook-first status detection (Experimental)** (`preferHookStatus`, default off) is under **Settings → Plugins → Mux → Experimental**. Change model/mode or answer multi-question/free-text prompts in the terminal. See [Session hooks (optional)](docs/USAGE.md#session-hooks-optional). |
| **`Codex`** | Some externally started sessions lack prior history and hide replies in Chat until a session ID is identified (notably daemon-mode Codex without `--no-daemon` in `tmux` or `Rex`, with bypass flags like `--yolo` / `-a never`, or on remote `herdr-core`). Reasoning effort and permission mode stay in the terminal (live model switching is supported on local panes between turns without modifying `config.toml`). | With `daemon_auto_start`, a shared background daemon holds rollout JSONL files and locks instead of the foreground TUI process, and Mux never guesses transcripts by folder or timestamp. | Launch Codex via **+ New** (passes `--no-daemon`), start with `codex --no-daemon` / `codex resume <id>`, or run standard `codex` in local `herdr-core`. See [Codex replies are hidden in this chat](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat). |
| **`Antigravity (agy)`** | Quota is not polled automatically in the background; model/mode stay in the terminal; optional session hooks require `agy >= 1.5.22`; sub-agent timelines are read-only, local-only, and capped (32 per parent, 200 items / 2 MiB each), and `Esc` interrupts the parent without canceling running sub-agents. | `paseo-mux` makes no background vendor API calls of its own (refreshing `agy` quota runs the CLI only on explicit user action), older `agy` versions can freeze subagents when hooks are installed, and `agy` keeps spawned sub-agents running independently of parent `Esc`. | Refresh quota manually via `/refresh-quota`, Command Center, or `Mod+Shift+U`; install optional hooks (`~/.gemini/config/hooks.json`, flat `SessionStart`/`PreInvocation` handlers with fast-exit pre-filter) on `agy >= 1.5.22`. See [Providers](docs/USAGE.md#providers), [Session hooks (optional)](docs/USAGE.md#session-hooks-optional), and [Keyboard shortcuts](docs/USAGE.md#keyboard-shortcuts). |
| **`Pi`** | Without the optional Pi input companion (or on remote panes), Pi runs in degraded backend fallback: no automatic session-file discovery (unless started with `--session` or a session hook), only best-effort visible-screen draft checks and `Esc` Stop, and no exact draft/dialog protection, native abort, or live model/thinking controls. Approval dialogs stay in the terminal. | Automatic session discovery, exact draft/dialog guards, native abort, and live model/thinking controls require the local Pi companion Unix socket, which Mux never installs automatically. | Click **Install companion** in **Mux** (or **Install** in **Settings → Plugins → Mux → Pi input companion**), then run `/reload` in Pi or restart it. See [Agent is read-only](docs/TROUBLESHOOTING.md#agent-is-read-only) and [Pi input companion](docs/TROUBLESHOOTING.md#pi-input-companion). |
| **`Generic (Mux · Experimental)`** | Screen-sampled only (no native transcript or prior conversation history); attach-only for allowlisted CLIs (`omp`, `opencode`, `gemini`, `aider`); no `+ New` launch, restart, images/files, mid-turn Steer, or approval cards. | Generic CLIs have no dedicated transcript parser or TUI protocol adapter; Mux captures one screen sample on open and at most one per completed turn. | Open the pane's **Terminal** for continuous output, approvals, or interactive controls. See [Generic (Experimental) screen samples](docs/USAGE.md#generic-experimental-screen-samples). |
| **Approvals (All)** | Approval cards fall back to **`[Deny]`-only** (omitting Allow) when a terminal dialog is unrecognised, cut off above the visible screen, truncated to fit the card, or offers no one-time allow or workspace-trust option. Recognised session and persistent options are offered as explicit secondary buttons only when the full dialog, warning preface, and every actionable option fit untruncated (and are suppressed otherwise). Any screen, dialog, or process change before sending refuses Allow with zero keys sent. On Claude Code's synchronous hook path, hook replies stay one-time allow only (`behavior: "allow"`); main-thread hook cards bound to a verified matching live terminal dialog can still offer recognised session/persistent secondary buttons that release the hook and complete via the verified screen path, while subagent/unmatched hook cards stay one-time allow only, and unsupported tools (including `AskUserQuestion`, `ExitPlanMode`, MCP/skill tools), oversized inputs (> 8 KiB), timeouts, disconnects, or an unviewed chat fall back cleanly to the terminal dialog. | Safety invariant: Mux keeps **`Allow once`** primary (or **`Trust folder`** on workspace-trust dialogs), verifies live process identity (`processInstanceId`), screen hash, and exact `(index, label, scope)` highlight via single-step guarded arrow navigation before Enter, and latches `uncertain` after the first key write; decided rows display their option scope, transport (`via hook` / `via screen`), and confirmation status (`Awaiting confirmation` / `Confirmed` / `Unconfirmed` / `Not applied`). | Inspect and answer the prompt directly in the terminal, or tap **Deny**. See [Allow or Deny was refused](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused). |
| **Attachments (All)** | Attachments support images, files, and text only (images/files on Claude Code, Codex, and Antigravity); no other attachment types. | Prompts are delivered into terminal TUIs, which only accept text, pasted images, or file paths. | Pass other assets as local file paths. See [Limits](docs/USAGE.md#limits). |
| **Remote panes (`herdr-core`)** | Cross-host chat attach requires a remote Paseo daemon with `paseo-mux` installed and matched by an explicit alias or exact case-sensitive host label. Remote panes cannot be restarted or launched (`+ New`) from the local daemon (closing a remote `herdr-core` pane is supported with live verification); Rex (Experimental) lists local panes only, and first cross-host attach history takes ~5 s to appear. | The local daemon never guesses remote hosts or runs remote restarts/launches; on first cross-host attach, Paseo's multi-host client cannot call `mux.chat.ready` directly, so the remote daemon flushes history after its 5 s fallback delay. | Map hosts via **Map host** / **Remote host aliases**; restart or launch remote panes from that host's own Paseo (`herdr-core` **Open in terminal** works without a remote daemon). See [Remote host chats can't attach](docs/TROUBLESHOOTING.md#remote-host-chats-cant-attach) and [Remote hosts (`herdr-core`)](docs/USAGE.md#remote-hosts-herdr-core). |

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
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.5.0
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

- **Exact transcript binding per pane & Claude Code lifecycle hooks (recommended for multi-agent folders):**
  Open **Hooks** on the Mux screen or **Settings → Plugins → Mux → Session hooks** and click **Install hooks** → **Confirm install** (or **Remove hooks** → **Confirm remove** to uninstall) — covering Claude Code (`>= 1.0.62`), Codex, Antigravity (`agy >= 1.5.22`), and Pi. Mux lists every file to create, update, modify, or remove for explicit confirmation before touching disk, and never modifies hooks automatically. On Claude Code `>= 2.1.332`, this also registers a synchronous `PermissionRequest` approval hook (**enabled by default**, `hookApprovalWaitSeconds = 30`, waiting only while someone is actively viewing the bound chat, 10 s cap for subagents; tune or set to `0` to disable in **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)**, with fail-closed fallback to the terminal dialog). Opt-in **Hook-first status detection (Experimental)** (`preferHookStatus`, off by default) can be enabled under **Settings → Plugins → Mux → Experimental** after checking **Hook status comparison** in **Settings → Plugins → Mux → Diagnostics → Run check**. See [Session hooks (optional)](docs/USAGE.md#session-hooks-optional).
- **Using Pi?** Pi works out of the box via backend fallback; to enable automatic session-file discovery, exact draft/dialog protection, native abort, and live model/thinking controls, click **Install companion** in **Mux** (or **Install** in **Settings → Plugins → Mux → Pi input companion**; never installed automatically).

<details>
<summary><strong>Update & Uninstall</strong></summary>

```bash
# Review and apply available updates (a registry install moves to the newest reviewed release)
paseo plugin update paseo-mux
# Move a git install to another release tag (registry installs do not take --ref)
paseo plugin update paseo-mux --ref v0.5.0

# Remove plugin + all hooks, caches, and Pi companion it installed
paseo plugin remove paseo-mux
```

To remove only optional session hooks while keeping the plugin installed, use **Mux → Hooks** or **Settings → Plugins → Mux → Session hooks** (**Remove hooks**).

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
| **[USAGE.md](docs/USAGE.md)** | Mux screen walkthrough, chatting, terminals, remote `herdr-core` hosts, read-only freeze reasons, settings, and `agent.metadata.mux` contract |
| **[TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | Fixes for specific notices, connection issues, and companion setup |
| **[INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md)** | Step-by-step install instructions for a coding agent, with safety rules and checks |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | Contributor map, module seams, turn lifecycle, and delivery failure codes |
| **[AGENTS.md](AGENTS.md)** | Commands, hard constraints, and safety invariants for coding agents working on this repo |
| **[Issues](https://github.com/evilgaoshu/paseo-mux/issues)** | Report bugs — include output from `paseo plugin logs paseo-mux` (set `PASEO_MUX_DEBUG=1` on the daemon for debug logs) and **Settings → Plugins → Mux → Diagnostics → Copy diagnostics** |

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
node ../scripts/record-rex-fixtures.mjs --allow-mutating --diff   # re-record & diff Rex golden fixtures
node ../scripts/capture-tui-fixtures.mjs --diff                   # re-capture & diff real TUI fixtures in isolated tmux
```

Linux CI runs all of these except the fixture scripts. macOS CI (`ci-macos.yml`, arm64, not a merge gate) runs the unit tests, the tmux, Rex and herdr-core smokes and the daemon e2e gate.

</details>

---

## Credits

Started as a fork of [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr), itself a fork of [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr), which first brought OMP agents running in Herdr into Paseo chats. MIT licensed; the original copyright notice is kept in [LICENSE](LICENSE).
