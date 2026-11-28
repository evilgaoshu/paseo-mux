# Using paseo4herdr

This guide covers day-to-day use. For installation see the [README](../README.md); when something goes wrong see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## The Herdr screen

Open it from **Herdr** in Paseo's sidebar, from the command center (**Open Herdr home**), or from the **Herdr** button in the composer of any Herdr chat. It refreshes every 4 seconds, and **Refresh** reloads it at once.

The screen shows, top to bottom:

| Element | What it is |
|---|---|
| **Herdr unavailable: …** | Red line when the plugin can't reach Herdr. The text names the socket it tried. See [Herdr is unavailable](TROUBLESHOOTING.md#herdr-is-unavailable). |
| Workspace cards | One card per Herdr workspace, titled with the workspace's name, with its folder (the first pane's working directory) and every terminal in it, agents and plain shells alike. A workspace with none shows "No terminals in this workspace." |
| Terminal rows | One row per Herdr pane in the workspace's tabs. See below. |
| **New agent in this workspace** | At the bottom of a workspace card that has a folder. Creates a new pane in that Herdr workspace (a shell, nothing is launched) and binds a Paseo chat to it. See [Starting a chat](#importing-an-agent-or-starting-one). |
| **Open existing agent** | At the top. A picker of Herdr agents only (panes with a detected agent), filterable by text; each entry shows its workspace, tab and pane names. Picking one opens its chat, or attaches a chat to the running agent first when it has none. |
| **Open existing terminal** | At the top. A picker of Herdr terminals only (panes with no agent), filterable the same way. Picking one opens it as a Paseo terminal running `herdr terminal attach`. |
| **Start a chat** | A folder field plus **New agent**, for a folder that has no workspace yet. It opens a new Herdr workspace in that folder and works on its first pane, like **New agent in this workspace**. Hidden when Herdr is unreachable. |
| **New workspace** | A folder field, an optional label, and **Create workspace**. Creates an empty Herdr workspace (not focused in Herdr); the label defaults to the folder's name. |
| **Connection** | The effective Herdr target (socket, session, whether auto-start is on), the Herdr version when connected, and "(auto-started by Paseo)" when Paseo started the Herdr server. |

### Agent rows

The screen defaults to **Compact** view so every pane fits on a short row: its status badge (symbol and word on wide screens; symbol beside the title with the status word in the place line on phones), name (plus harness on wide screens), where it is (`api-server › tests`, plus a pane name or `pane 2` when the tab holds several panes), one time fact (`read-only` in warning tone when input is unavailable, or a cooling prompt-cache alert if blocked, else last activity, time in state, or session start), and its main button.

Switch to **Expanded** using the **Compact / Expanded** toggle beside **Sort** and **Grouped / Flat** to show all inline times and model, the details block (exact times with their source, folder, raw pane id such as `w2:p1`, raw terminal id, and the attach command with **Copy**), and the secondary actions (**Open in terminal**, **New agent in this pane**, **Restart**, **Archive N duplicate chats**, and **Turn on shell input**). The name is the terminal title with the prompt glyph removed, else the Herdr agent name.

Time in state counts from when the plugin first saw the agent, so right after a daemon restart it reads `≥ 52m`. A time the plugin can't know is left out; prompt-cache estimates apply to Anthropic models only and are always marked "est.".

The row above the cards sets the order and density: **Sort** picks the field (Herdr order by default, last activity, state changed, cache cold at, session started, status, title, harness, model, workspace, tab, pane, folder, has chat, input ready, duplicates), the arrow reverses it, **Grouped / Flat** switches between one card per workspace and one list, and **Compact / Expanded** switches every row on the screen at once (no per-row expand). Picking a field resets the direction to its natural one (newest first for times). Agents with no value for the field go last. Both choices are saved per host (`herdr-overview-view` and `herdr-overview-density`).

Status is Herdr's own: **Idle**, **Working**, **Blocked** (waiting for a decision), **Done** or **Unknown**.

A pane with no agent (a plain shell, vim, a build) is listed too. Its state reads **Shell** or the program's name, never an agent status, and it has no times, no cache estimate and no transcript. It sorts after every agent in the status sort. Its row has **Open existing terminal**, which opens a Paseo terminal running `herdr terminal attach`. In **Expanded** view, a shell with shell input off also shows **Turn on shell input** (see [Shell input](#shell-input-is-off-by-default)).

Actions are buttons in the row; nothing sits behind a per-row menu. **Compact** view shows only the row's single main button; switch to **Expanded** for the secondary actions, details and **Copy**.

| Button | On | What it does |
|---|---|---|
| **Open existing agent** | An agent that has a Paseo chat | Opens that chat. When several live chats are bound to one agent, the newest owns the row. |
| **Open agent** | An agent with no chat yet | Creates a chat attached to the running agent (no new process), loads its earlier conversation, and opens it. Tapping the row's text does the same. |
| **Open existing terminal** | A pane with no agent | Opens a Paseo terminal named `Herdr: <name>` in the pane's folder, running `herdr terminal attach <terminal id>`. |
| **Open in terminal** | An agent (Expanded only, unless it has no chat action) | Opens a Paseo terminal running `herdr agent attach`. Shown only when the daemon can find `herdr` on its `PATH` and the `herdr` CLI would reach the same socket by session name; a custom socket path that the session name wouldn't reach hides it. |
| **New agent in this pane** | A shell with no chat, shell input on (Expanded only, unless terminal attach is unavailable) | Binds a chat to that shell. |
| **Restart agent** / **Restart to enable input** | A restartable agent (Expanded only) | The restart described in [Read-only agents](#read-only-agents-and-restart-to-enable-input). It fails with a message unless the agent is idle or done. |
| **Archive N duplicate chats** | An agent with extra chats bound to it (Expanded only) | Archives them; the row's own chat is kept. |
| **Import it instead** | After "Couldn't open a chat" | Opens the folder's workspace; use Paseo's **Import session** there and pick the agent by the name and pane shown in the toast. |
| **Copy** | Every row (Expanded only) | Copies the attach command to run in any terminal on the same computer. |

- In **Expanded** view, "No Paseo provider handles this agent kind." means Herdr reports the agent as something other than OMP. Only OMP agents have full support.
- If creating the chat fails, the row shows "Couldn't open a chat: …".

## Only Herdr items are listed

The screen, both pickers and the folder suggestions show Herdr's own workspaces, tabs and panes. Paseo's workspaces, tabs and chats that are not bound to a Herdr pane are never listed or offered. The two creation forms, **Start a chat** and **New workspace**, make Herdr workspaces; neither makes a plain Paseo workspace or chat. (Herdr chats still appear in Paseo's own sidebar, which a plugin can't hide.)

## Importing an agent or starting one

**Import** an agent that is already running in Herdr by tapping it on the Herdr screen, or through Paseo's own **Import session** with the **OMP (Herdr)** provider. Import agents only through **OMP (Herdr)**. Importing the same session through Paseo's built-in OMP provider as well starts a second OMP process on the same session file.

An imported chat takes its title from the first message in its history. When the history has none (every freshly imported Generic chat), the plugin adds one message row whose first line is the title (terminal title for detected agents, else transcript title, else agent name, else harness and pane; plain shell panes skip live terminal titles so shell command lines are not saved to history) and which says that nothing was sent to the pane.

**Start** a chat from the Herdr screen. The plugin never launches an agent process. It binds a Paseo chat to a Herdr pane:

1. **New agent in this pane** (on a row) binds a chat to that existing pane.
2. **New agent in this workspace** (on a workspace card) first creates a new tab with one shell pane in that Herdr workspace (not focused in Herdr), then binds a chat to it.
3. **Start a chat** (folder field) opens a new Herdr workspace in that folder and does the same on its first pane.

A new pane is a plain shell. Chatting with a plain shell needs the shell setting on. With it off (the default) the new pane opens as a Paseo terminal and the screen goes straight to it, so you can type in it and start whatever should run there. If the daemon can't open the terminal (it can't find `herdr`), a dialog explains and offers **OK** and **Don't show this again**; after the second, the same text appears as a toast three times as long. That choice is the host-scoped plugin setting `herdr-overview-notices`.

### Shell input is off by default

Shell input lets a Paseo chat type your messages into a plain shell as commands, so it is off until you turn it on. Turn it on in either of two ways:

- Tap **Turn on shell input** on a shell row (in **Expanded** view) or in the new-terminal dialog. It saves the same plugin setting as the next route; the explanation sits next to the button.
- Open **Settings > Plugins > herdr-harness > Allow shell input** and switch it on.

Nothing turns it on for you. Each move of the switch stores a new enable epoch, so chats that opted in earlier stay disarmed; see [Shell input](#shell-input-opt-in-off-by-default) below for the whole model.

### Folder fields

The folder fields suggest as you type (after a 150 ms pause), with a label for where each suggestion came from:

| Label | Source |
|---|---|
| **Herdr** | A folder one of Herdr's agents or panes is in |
| **Paseo** | A folder of one of Paseo's workspaces |
| (none) | A directory found on the daemon's disk |

An empty field lists up to 15 known folders; a typed path lists up to 20 matches. Typing a path lists its matching subdirectories; hidden directories appear only when what you typed after the last `/` starts with `.`. Choosing a suggestion fills the field with the path and a trailing `/`, so you can keep descending.

A leading `~` or `~/` is expanded by the daemon, using the daemon user's home directory, which is not necessarily the home of the machine you are looking at. The path must end up absolute and must exist as a directory.

## Chatting from Paseo and from the terminal

The agent is one OMP process in one Herdr pane. You can use both ends, one at a time:

- **Paseo to OMP.** A message is delivered to OMP through the input companion. Paseo refuses to send while OMP is working ("Agent is already working"), while the terminal has an unsent draft in its input box ("OMP has a terminal draft…"), or while a previous turn is unfinished. Clear or send the draft in the terminal first.
- **Terminal to Paseo.** Anything you type in the terminal is written to OMP's session file; the plugin follows that file and shows new messages and replies in the Paseo chat.
- **Granularity.** Replies arrive as OMP writes complete messages to its session file, not token by token.
- **Model and thinking level.** Changes in Paseo's pickers apply to the running OMP session, but only while OMP is idle. A model switched in the terminal shows up in Paseo.
- **Stop.** **Stop** in Paseo sends Escape to the pane, the same as pressing Esc in OMP. OMP keeps running. If the turn hasn't ended 10 seconds later, a warning notice says so. If Paseo can't tell whether a prompt arrived, **Stop** doesn't send a key and doesn't resend anything.

If you open a conversation in OMP's `/new` or `/resume` from the terminal, the Paseo chat freezes read-only ("The native session changed"). Open the new conversation from the Herdr screen.

## Approvals and questions

When OMP asks to run a tool, or asks you a question, the plugin shows it as a card in the Paseo chat:

- **Tool approvals** show the tool, OMP's reason and the arguments (long arguments are cut at 2,048 characters), with **Allow** and **Deny**.
- **Questions** show OMP's question and options. You can pick an option, type your own answer, or choose **Chat instead** to dismiss the question and answer in the conversation.

The first answer wins, whether it comes from Paseo or from the terminal. Either way the chat gets a line such as "Approved in Paseo", "Denied in the terminal", "Answered in Paseo: …" or "Timed out in OMP (default option used)". These lines are saved with the chat and survive a plugin reload.

Things you may see:

| Message | Meaning |
|---|---|
| Your decision was not sent | The agent refused it before anything was written, and the card comes back. |
| Your decision may not have reached the agent | Delivery was uncertain. The card returns if the agent still shows the request. Decide again, or decide in the terminal. |
| The agent changed | The agent was replaced or the session changed; the card is withdrawn. Decide in the terminal. |
| That answer could not be used | A question was answered with nothing selected. It is shown again. |
| Paseo shows a generic outcome for a terminal decision | Paseo's own permission record may differ from what was decided; the chat line is accurate. |

If the plugin can't read approvals from the agent, it falls back to a "Needs approval in the terminal" notice while the agent is blocked. Run `herdr agent attach <name>` and decide there.

## Read-only agents and Restart to enable input

OMP loads extensions only when it starts. An OMP process that started before the input companion was installed has no input endpoint, so Paseo can show its conversation but can't send to it. The Herdr screen marks the row **read-only** in warning tone in Compact view, and in **Expanded** view shows:

> Read-only: it started before the input companion was installed.

In **Expanded** view, **Restart to enable input** appears when the agent is idle or done. (While it is working, the row says "Restart is available once it's idle.") The confirmation says exactly what happens: OMP is sent SIGTERM, then started again in the same pane with `--resume` on the same session, and anything typed in its terminal but not sent is lost. The plugin waits up to 5 seconds for OMP to exit and up to 30 seconds for the restarted agent to prove its input works. It never force-kills and never starts twice.

The old chat stays read-only. If the agent had a chat, the plugin opens a fresh one on the same conversation after the restart and archives the old one; archived chats can be restored from Paseo's archive.

A chat can also freeze while it is open, with a warning notice naming the reason:

| Notice | Cause |
|---|---|
| Input companion unavailable | The agent has no input companion, or its identity didn't match. Restart it, as above. |
| The bound agent was replaced | Another process took over the pane, or the OMP process was replaced. Input is never sent to a replacement. |
| The native session changed / The native conversation branched | The conversation in the pane is no longer the one this chat followed. Open the current one from the Herdr screen. |
| OMP agent unavailable | The agent is gone from Herdr, or can't be recovered unambiguously. |
| This OMP agent is already open in another conversation | Another live Paseo chat owns this agent; the other one keeps control. |
| History unavailable | The agent has no readable session file. |

A separate, non-freezing warning, "Conversation continued in another process", appears when another OMP process continues the same conversation in a separate copy. The copy isn't followed; the chat stays on the original file.

## Herdr and OMP going away

If the plugin loses its connection to Herdr, the chat shows "Lost connection to Herdr" and input is suspended. Input resumes when the connection is restored. If a turn was running for more than 60 seconds of outage it is marked failed ("the agent may still be running in the terminal").

If an agent disappears from Herdr (for example, the pane is closed or Herdr restarts and the agent isn't recovered), its chat goes read-only with the notice "OMP agent unavailable". Tapping an agent that replaces it on the Herdr screen opens a new chat.

## Settings

Open **Herdr settings** from the command center, or use **Settings → Plugins → herdr-harness**.

| Setting | Effect |
|---|---|
| **Enable OMP agents** | On by default. Off: no new OMP discovery, import or launch, and **New agent** is hidden. Chats that are already open keep working and can finish or stop. |
| **Herdr session** | A named Herdr session; empty means the default session. |
| **Herdr socket path** | An explicit socket path. Overrides everything else when set. |

Press **Save** after editing the two text fields. The **Effective target** section shows the socket, the session, whether auto-start is on and, when it is off, why.

### How the Herdr socket is chosen

The first match wins:

| Order | Source | Auto-start |
|---|---|---|
| 1 | **Herdr socket path** setting | Off. Paseo only connects. |
| 2 | `HERDR_SOCKET_PATH` in the daemon's environment | Off |
| 3 | **Herdr session** setting (non-default name) | **On** |
| 4 | `HERDR_SESSION` in the daemon's environment | Off |
| 5 | The default session | Off. The default Herdr session is never started automatically. |

Sockets are looked up under `$XDG_CONFIG_HOME/herdr`, else `~/.config/herdr`: `herdr.sock` for the default session and `sessions/<name>/herdr.sock` for a named one. `HERDR_SESSION=default` and a **Herdr session** of `default` both mean the default session.

Auto-start runs `herdr --session <name> server` detached, and waits up to 10 seconds for it to answer. It only happens when the socket is absent or refusing connections, never because of a version or protocol error. Paseo never stops Herdr.

The plugin reads the environment of the Paseo daemon, not of your shell. Set `HERDR_SOCKET_PATH` or `HERDR_SESSION` where the daemon is started.

### One Herdr session at a time

A chat remembers the Herdr session it was created on. After you change settings to another session, new operations use the new target, but reopening a chat that belongs to the old session fails with "This conversation belongs to Herdr session …, but the Herdr plugin now targets …". Change the settings back to reopen it. Open chats are never moved to another Herdr.

## Shell input (opt-in, off by default)

By default a plain shell pane is refused. A conversation can be opted into **shell input**, which makes what you type in Paseo run as commands in that shell. Treat it like giving the chat a terminal.

- **Plugin setting (the global gate).** Shell input works only while the plugin setting **Allow shell input** is on. It is off by default. Switch it on at Settings > Plugins > herdr-harness > Allow shell input, or with **Turn on shell input** on the Herdr screen (the same setting, one tap, never done for you). The plugin's own RPCs and bind option never change it, but Paseo's generic settings API can: treat the gate as a guard against an accidental opt-in, not against a hostile Paseo client. While it is off every conversation is treated as if it had not opted in, persisted ones included: opening one clears its flag and freezes it, an open one freezes at its next check, and `allowShell` at bind and `herdr.chat.allow-shell {enabled: true}` are refused. Each time the settings screen moves the switch, on or off, it stores a new **enable epoch** in the same settings document; a conversation records the epoch it opted in under and counts as opted in only while the setting still holds that epoch. So turning the setting off and on again re-arms nothing, closed conversations included: opt in again. A later write that only flips `allowShell` back to true (a script using Paseo's generic settings API) keeps the epoch the off-save stored, which no conversation holds, so it re-arms nothing either. Restoring a whole settings file saved while the switch was on is different: it brings back that epoch, and with it the opt-in of every conversation made under it that stayed closed while the switch was off. A setting that **cannot be read right now** (a failed or invalid read, or not read yet) is not "off": prompts are refused with a message saying the settings could not be read, the status shows unknown, and no conversation's opt-in is forgotten; when the read works again the same conversation types again. Only a successful read of a setting that is off or holds another epoch clears the opt-in. Migration: a persisted flag with no epoch (stored before epochs existed) is treated as off and cleared at the next open, and a setting that is on without an epoch (not written by the settings screen switch) keeps the gate closed; turn the switch off and on once in the settings screen.
- **Turn it on at bind time** by passing `allowShell: true` in the `herdrBind` provider option together with the shell pane's `terminalId`. Herdr must list the pane without a detected agent, and the shell must be at an idle prompt when the chat opens; a busy or non-shell foreground at open freezes the conversation. A pane where Herdr detects an agent is refused.
- **Turn it on or off later** with the management RPC `herdr.chat.allow-shell` with `{ "agentId": "<Paseo agent id>", "enabled": true | false }`. On reaches only a conversation that is open in the plugin and records the current enable epoch. Off is a kill switch: the conversation goes read-only at once, a prompt that is still being delivered is stopped before anything is typed (and if Enter has not been pressed yet, it is not pressed: the text stays on the command line), and nothing more is typed. Off for an agent id that matches no open conversation is an error saying nothing was stopped now (a conversation that is open but has no Paseo agent id in its environment cannot be reached this way; turn off **Allow shell input** instead); for a closed conversation the plugin remembers the revocation until it restarts and clears the flag at the next open (Paseo owns the stored flag; the plugin setting is the durable switch). On is refused while the conversation is open and bound to an agent. The flag is saved with the chat. The Herdr screen has no control for it: this is RPC only.
- **What happens.** The notice "Prompt text runs as shell commands." shows when the chat opens and with every prompt. A prompt must be one line of plain text (no newline or control character) of at most 1000 UTF-8 bytes. Text that breaks that rule types nothing (even if the shell is busy): the chat shows an error row with the reason and returns to idle, so `paseo send` exits `0` (read `paseo logs` for the `[Error]` line). Other refusals (shell input off, read-only chat, busy shell with valid text) still fail the prompt. For an accepted prompt, Paseo first clears the shell's command line (Ctrl+E, Ctrl+U), then types the text and presses Enter. The plugin accepts a command only while the shell itself holds the foreground alone. **Sending another message is not a safe busy-command probe:** Paseo core can interrupt the current turn before delivering the new prompt to the plugin. In the live trial on Paseo 0.16.0-beta.2, this sent Ctrl+C, killed the running command, and then ran the new command once the shell was idle. A direct prompt reaching the plugin while it is busy is refused, but that check cannot undo an earlier core interrupt. **Stop** also sends Ctrl+C to a running foreground command. Wait for completion before sending another message; use the terminal to inspect a command you need to preserve. The turn ends when the shell has its prompt back. Delivered prompts show as your messages in the conversation. A prompt that starts an interactive program (`ssh`, `python`, `vim`, a nested shell) keeps the turn open until that program exits; Ctrl+C from Stop does not exit most of them.
- **If delivery is uncertain.** When typing or Enter fails or times out, text may be sitting on the command line or may have run. Paseo never sends it again, and it also refuses further shell prompts in that conversation, even after Stop or the idle window, until you check the terminal and then reopen the conversation. (`herdr.chat.shell-acknowledge {agentId}` releases it too; it is RPC only, the screen has no control for it.)
- **Authority and interruption.** Shell input gives any authorized Paseo client, agent, schedule or relay peer that can send to this chat command execution as the daemon user. The opt-in and foreground checks reduce accidental input; they do not isolate commands or guarantee that a running command survives a new message. The plugin cannot distinguish a deliberate Stop from a core interrupt preceding a replacement prompt. Automated callers (`paseo send`, schedules, scripts) sending to a shell chat should check `paseo logs` for `[Error]` rows rather than relying solely on exit code `0`, because malformed-text refusals complete with an error row so the chat stays idle.
- **Safety checks.** Before each prompt Paseo re-checks the pane, the shell's process, its start time, the plugin setting and the flag. The shell must hold the foreground **alone**: another process in its group (job control off) counts as busy. Herdr's own list of the foreground group omits processes it cannot read (on macOS: root and setuid ones such as `sudo` and `su`), so Paseo also lists every process of the machine and requires the shell to be the only one in its group (macOS: `/bin/ps -A -o pid=,pgid=`; Linux: it reads field 5 of every `/proc/<pid>/stat`, so no `ps` binary is needed, and a process that exits during the scan is skipped; if `/proc` is mounted with `hidepid` (other than `0`/`off`) or `subset=pid`, other users' processes are invisible, so the shell counts as unknown and is refused; a scan taking over 2 s counts as unknown too); if the listing fails or cannot be parsed (any other `/proc` read error included), or Herdr gives no argv for the shell, the shell counts as unknown and prompts are refused. If the shell exits, is replaced, runs another program in place (`exec vim`, `exec tmux`, `exec login`) or runs a script or `-c` command, the conversation goes read-only. `exec zsh` or `exec bash` keeps the same pid and start time, so the conversation continues into the replacement shell (it is still an interactive command shell). A multiplexer (tmux, screen, zellij) or `login` is never treated as a shell. If Paseo cannot read the pane's processes it refuses new prompts without ending a running turn. Each idle shell conversation runs one process listing per two-second poll and two more per prompt (about 0.2 s of `ps` each on a busy Mac); many idle shell conversations add up.
- **Limits.** Typing in the terminal at the same moment can interleave with a prompt; Paseo cannot see keystrokes you type yourself, and the window between the last foreground check and the write is a few requests wide, not zero. The shell is recognised by the kernel process name only (bash, zsh, fish, sh, dash, ash, ksh, csh, tcsh, nu, pwsh, xonsh, elvish) and Herdr's own shell pid. **Do not opt in a shell that uses vi key bindings** (`set -o vi`, `bindkey -v`): in command mode the prompt is read as editing commands, and Enter may run a recalled history line instead of your text (macOS `/bin/bash` 3.2 has no bracketed paste to prevent it). Clearing the command line uses emacs-style keys, which behave per shell: in bash and zsh emacs keymaps Ctrl+E goes to the end of the line and Ctrl+U kills the line; in a vi keymap Ctrl+E is a literal or unbound and Ctrl+U may kill only back to the cursor; in canonical-mode shells (dash, plain `sh`) Ctrl+U erases the line. A multi-line continuation (an open `for` loop or here-document) is not detected, so later prompts join it. A shell started with an option that takes a value (`zsh -o vi`, `bash --rcfile FILE`, `bash -O extglob`) is read as running a script, because its value looks like a script operand: the conversation goes read-only (fail closed); start the shell without such options, or put them in its rc file. Any builtin or shell loop that runs without starting a program looks idle (`read`, `select`, `wait`, `while :; do …; done`, a builtin `sleep` in ksh93): a prompt sent then is queued as typeahead and runs when it finishes. `;`, `&&` and `$(...)` in a prompt run several commands; that is your own text. Shell panes are not listed in the Herdr screen or Paseo's import list.

## Known limits

- Replies appear a message at a time, not token by token.
- Only agents Herdr lists as agents are supported. OMP has full support; any other detected agent opens as a "Generic" chat: history replay can show an initial pane-screen sample, followed by at most one fresh sample per observed turn end and the prompts you send, and approvals, model changes, restart and forks are not available. Plain shell panes are listed, but a chat can type into one only if you opt a conversation into shell input (next section).
- Only plain-text messages can be sent from Paseo.
- If an agent disappears from Herdr, its chat goes read-only; a new chat is needed for any agent that replaces it.

### Generic screen samples

A Generic or shell chat shows sampled visible pane output, not a native transcript or a streaming terminal.
Initial history replay can show one screen sample. While the chat is open, screen repaints do not add rows:
Herdr's observed turn end publishes at most one fresh screen sample, under a distinct row id. Completed,
canceled and failed turns use the same rule, including turns started in the terminal and observed by Herdr.
The sample is read after the end is observed; it is not an exact capture at the instant a command exited.

If the screen cannot be read at turn end, the plugin retries on later reconciles while idle. It does not
publish the last cached partial screen as final output. Starting another observed turn discards that pending
sample. Disconnects, reconnects and idle repaints alone add no sample. A turn that ends while disconnected
can only produce a sample if the turn tracker recognizes its end after reconnecting. Freezing or closing a
chat stops reads; it does not manufacture a final screen. Reopening starts a new sampling lifetime; existing
Paseo history is not rewritten or deduplicated. Open the terminal for continuous output or an unobserved turn.
