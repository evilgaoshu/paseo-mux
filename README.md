<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**Keep your coding agents in tmux. Chat with them from Paseo, on desktop or phone.**

A [Paseo](https://paseo.sh) plugin (shown as **Mux**) for Claude Code, Codex, Antigravity (`agy`) and [Pi](https://github.com/earendil-works/pi) running in **tmux**, **herdr-core** or **[Rex](https://superlogical.ai/rex)** panes.

**English** · [简体中文](README.zh-CN.md)

[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[Install](#install) · [Screenshots](#screenshots) · [What's supported](#whats-supported) · [Mux or built-in?](#mux-or-paseos-built-in-agents) · [Limitations](#known-limitations) · [Docs](#docs)

</div>

![Terminal panes bridged to Paseo Chat and Live Terminal on desktop and phone](docs/images/hero-banner.svg)

## Why Mux

- **Pick up what is already running.** Agents you started in a terminal, over SSH or from a script show up in Paseo. Mux attaches to the running process instead of starting a new one.
- **Chat and terminal, same process.** Read the full history, send messages and files, steer or stop a turn in Chat. Open the live terminal whenever you want the real thing.
- **Answer from your phone.** See which agent needs you, approve or deny, and carry on the conversation away from your desk.
- **One screen for everything.** Every pane from every backend, including remote `herdr-core` hosts, with **Needs you** and **Finished** at a glance.
- **Local.** The plugin makes no network requests of its own and reads no credentials.

## Install

You need [Paseo](https://paseo.sh) `>= 0.20.0`, Node `^22.13.0 || >=24.3.0`, and `tmux`, `herdr-core` or `rex` on the machine where your agents run.

**1. Install the plugin**

```bash
paseo daemon config set pluginsEnabled true          # plugins are off by default; they run unsandboxed, as your user
paseo plugin install evilgaoshu/paseo-mux
paseo daemon config set daemon.usage.enabled false   # recommended: Paseo's usage polling reads your agent CLIs' OAuth credentials
paseo daemon restart
```

**2. Start an agent in a pane, as you always do** (skip this if one is already running)

```bash
tmux new -s work
claude               # or: agy, pi, codex --no-daemon
```

In `tmux` and Rex, two agents need one extra step before their replies show in Chat: start Codex with `--no-daemon` ([why](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)), and install the [Pi input companion](#optional-extras) for Pi. Starting Codex from **+ New** in Mux adds the flag for you.

**3. Open Mux** from Paseo's sidebar and click **Chat** on the agent's row. To use it from your phone, pair the phone with `paseo daemon pair`.

> [!WARNING]
> **Keep the Paseo daemon local.** Anyone who can reach it can type into your terminals and run commands as you. Leave it on `127.0.0.1`; never bind it to `0.0.0.0` or forward its port to the internet. For remote access, use `paseo daemon pair`, an SSH tunnel or a VPN.

> [!TIP]
> Want a coding agent to install it for you? Point it at [docs/INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md).

<details>
<summary><strong>Update, uninstall, or install from git</strong></summary>

```bash
paseo plugin update paseo-mux     # move to the newest reviewed release
paseo plugin remove paseo-mux     # also removes the hooks, caches and Pi companion it installed
```

The install command above uses the release reviewed for the [Paseo plugin registry](https://paseo.sh/plugins/evilgaoshu/paseo-mux), pinned to its exact commit. To install from git instead, pin a release tag; without `--ref`, Paseo installs whatever is on `main`:

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.6.6
paseo plugin update paseo-mux --ref v0.6.6     # move a git install to another tag
```

</details>

## Screenshots

| Every agent and terminal on one screen | On your phone |
|:---:|:---:|
| ![Mux overview on Paseo Desktop with agents from herdr-core and tmux, a Needs you banner and Chat and Terminal buttons](plugin/assets/showcase-desktop-mux.png) | ![Mux overview and an attached Claude Code chat on a phone](plugin/assets/showcase-mobile.png) |
| **Chat with a running agent** | **The same agent in its live terminal** |
| ![Paseo chat attached to a Claude Code tmux pane, with a tool call and reply](plugin/assets/showcase-desktop-chat.png) | ![Live terminal tab attached to the same Claude Code tmux pane](plugin/assets/showcase-desktop-terminal.png) |

## What's supported

All four agents have full history with tool calls, **+ New** from Paseo, files, mid-turn steering and Stop. They differ here:

| | Claude Code | Codex | Antigravity | Pi |
|---|:---:|:---:|:---:|:---:|
| Images and files | ✅ | ✅ | ✅ | As file paths |
| Approval cards | ✅ | ✅ | ✅ | In terminal |
| Question cards | Single-choice and multi-select | In terminal | Read-only | In terminal |
| Sub-agent timelines | ✅ local | ❌ | ✅ local | ❌ |
| Switch model live | ✅ local | ✅ local | ❌ | 🧩 local |
| Switch thinking live | ❌ | ❌ | ❌ | 🧩 local |
| Switch permission mode live | ✅ local | ✅ local | ❌ | — |
| Plan quota | 🪝 | ✅ | On request | ❌ |

🪝 needs session hooks · 🧩 needs the Pi input companion (both are [optional extras](#optional-extras)) · `omp`, `opencode`, `gemini` and `aider` are listed as terminals, without chat

| | `tmux` | `herdr-core` | Rex (Experimental) |
|---|:---:|:---:|:---:|
| Chat, approvals, Stop, **+ New** | ✅ | ✅ | ✅ |
| Live terminal in Paseo | ✅ | ✅ | ❌ |
| Remote hosts | ❌ | ✅ | ❌ |

Mux uses every backend it finds, all at once, and never starts or stops one. **Experimental** means usable, with narrower coverage and less stability.

## Mux or Paseo's built-in agents?

Built-in agents live inside Paseo. Mux connects Paseo to agents that live in your terminal. You can use both side by side.

| Choose built-in agents when… | Choose Mux when… |
|---|---|
| Work starts and stays in Paseo | You work in `tmux`, `herdr-core` or Rex and want the same agent on your phone |
| You want token-by-token replies, rewind, interactive sub-agents, or Paseo's own tools inside the agent | You want Chat **and** the real terminal on one process |
| You often change model, thinking or permission mode mid-chat | You want to pick up agents started over SSH, by scripts, or before you opened Paseo |

<details>
<summary><strong>Full feature comparison</strong></summary>

![Paseo built-in agents and the Mux Chat + Terminal workflow side by side](docs/images/workflow-comparison.svg)

✅ supported · 🟡 partly, see the note · 🪝 needs the optional [session hooks](#optional-extras) · ❌ not available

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
| Change model mid-chat | ✅ | 🟡 | Mux: local Claude Code (in a cached conversation it asks you to confirm in the terminal) and Codex; local Pi with its [companion](#optional-extras) |
| Change thinking mid-chat | ✅ | 🟡 | Mux: local Pi with its companion |
| Change permission mode mid-chat | ✅ | 🟡 | Mux: local Claude Code started with a permission mode, and local Codex after its first message, while idle; never to Bypass or Full Access |
| Approve or deny from Paseo | ✅ | ✅ | Mux: Claude Code, Codex, Antigravity, through the terminal's own dialog |
| Approve without touching the terminal | ✅ | 🪝 | Mux: Claude Code only |
| Answer the agent's questions | ✅ | 🟡 | Mux: Claude Code single-choice and multi-select questions that are fully visible; Antigravity shows read-only question cards (answered in the terminal) |
| Paseo tools and MCP servers added by Paseo | ✅ | ❌ | With Mux, the agent uses its own MCP config |
| **Usage and overview** | | | |
| Context usage | ✅ | ✅ | |
| Plan quota | ✅ | 🟡 | Mux: Codex automatic, Antigravity on request, Claude Code 🪝. Built-in polling reads your CLI credentials, so [turn it off](#install) |
| One screen for every pane, backend and host | ❌ | ✅ | Groups, filters, **Needs you**, **Finished** |

<sub>Checked against Paseo 0.23.2 and the current `main` of this repo.</sub>

</details>

## Optional extras

Claude Code, Codex and Antigravity chats work without these. Pi needs its companion (or the session hook) to show replies in `tmux` and Rex. Mux never installs either by itself.

| Extra | Install it when | How |
|---|---|---|
| **Session hooks** | You run several agents in one folder, or want Claude Code quota and approvals without keystrokes ([what hooks add](docs/USAGE.md#session-hooks-optional)) | **Mux → Hooks → Install hooks → Confirm install**, then restart running agents |
| **Pi input companion** | You use Pi and want its history in `tmux` or Rex, live model and thinking changes, and exact draft protection | **Enable input** (or **⋯**) → **Install** on a local Pi row in **Mux**, then `/reload` in Pi |

## Safety

Mux types into live terminals, so it checks before it writes:

- **Right process.** It re-checks the live process before every write and refuses to type prompts into a plain shell.
- **No silent resend.** A message is reported as not sent only if nothing was written. If the outcome is unclear, Mux says so and does not retry.
- **No blind approvals.** A card is tied to one request. If the dialog changed, is cut off or is not recognised, Mux does not approve it.

## Known limitations

The main ones: replies appear message by message, not token by token; Rex has no live terminal in Paseo; attachments do not work on remote panes; and some Codex and Pi sessions hide their replies until Mux knows the session.

<details>
<summary><strong>All limitations and what to do about them</strong></summary>

| Area | Limitation | What to do |
|---|---|---|
| **`herdr-core`** | A leftover one-line draft is refused only when Mux can tell it from a grey hint: not while the agent is working or draws without color. Anything typed after the check can mix with the message | Clear the draft first. [Limits](docs/USAGE.md#limits) |
| **Rex** (Experimental) | No live terminal in Paseo; Mux never starts Rex; typing mid-send can mix with the message | Use the Rex app for the terminal. [More](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing) |
| **`tmux`** | Several agents in one folder can be matched to the wrong session without hooks | [Install hooks](#optional-extras). [More](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated) |
| **Claude Code** | Cut-off and free-text questions, prompts with several questions of which one is multi-select, and multi-select or multi-question prompts on remote panes, are read-only in Paseo | Answer them in the terminal |
| **Codex** | Replies stay hidden when Codex uses its shared daemon in `tmux` or Rex, runs with `--yolo` / `-a never`, or is on a remote host, until Mux learns the session ID | Use **+ New** or `codex --no-daemon`. [More](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat) |
| **Antigravity** | Question screens render as read-only question cards in Paseo (no `Allow once` or `Deny`); quota refreshes only when you ask; hooks need `agy >= 1.5.22` because older versions can freeze subagents; sub-agent timelines are read-only, local-only, capped (32 per parent, 200 items / 2 MiB), and `Esc` leaves running sub-agents alive | Answer questions in the terminal; `/refresh-quota` or **Refresh Antigravity quota** in Command Center for quota |
| **Pi** | Without the companion (or session hook) in `tmux` or Rex, with `--no-session`, or on a remote pane: history and replies stay hidden in Chat (messages still run in Pi), with basic draft checks only and `Esc` for Stop | [Install the companion](#optional-extras), run `/reload`, and reopen from Mux (for `--no-session`, restart Pi without it). [More](docs/TROUBLESHOOTING.md#pi-history-and-replies-are-hidden-in-this-chat) |
| **Approvals** | Allow is left out when the dialog is cut off, unrecognised, or has no one-time option. If the screen changes first, nothing is sent | Answer in the terminal, or tap **Deny**. [More](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused) |
| **Attachments** | Images, files and text only, and not on remote panes | Send other assets as a file path |
| **Remote panes** (`herdr-core`) | Chat needs Paseo with this plugin on the remote host; no **+ New** or Restart from here; first history takes about 5 s | Use **Map host**. [More](docs/USAGE.md#remote-hosts-herdr-core) |

</details>

## Docs

- **[Usage](docs/USAGE.md)**: the Mux screen, chatting, remote hosts, settings, hooks
- **[Troubleshooting](docs/TROUBLESHOOTING.md)**: what each notice means and how to fix it
- **[Architecture](docs/ARCHITECTURE.md)** and **[AGENTS.md](AGENTS.md)**: for contributors and their coding agents
- **[Changelog](CHANGELOG.md)**
- **[Report a bug](https://github.com/evilgaoshu/paseo-mux/issues)**: include `paseo plugin logs paseo-mux` and **Settings → Plugins → Mux → Diagnostics → Copy diagnostics**

To work on the plugin: `cd plugin && npm ci && npm run lint && npm run typecheck && npm test`. The smoke and e2e suites are listed in [AGENTS.md](AGENTS.md#commands).

## Credits

Started as a fork of [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr), itself a fork of [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr), which first brought OMP agents running in Herdr into Paseo chats. MIT licensed; the original copyright notice is kept in [LICENSE](LICENSE).

Thanks to everyone whose issues and PRs have improved this project: [@spellyaohui](https://github.com/spellyaohui).
