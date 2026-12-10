# Troubleshooting paseo-mux

Find the message or symptom below. Normal behaviour is described in [USAGE.md](USAGE.md).

## No terminal backend is reachable

The Mux screen or a provider status lists each enabled backend with its error, for example `herdr-core: …; Rex: …; tmux: …`. With **Backend mode** `Auto`, one answering backend is enough.

| Backend | Check, as the daemon's user |
|---|---|
| herdr-core | `hc` is running and its socket exists (setting, else `HC_SOCKET`, else `${XDG_RUNTIME_DIR}/herdr-core/${HC_SESSION:-default}.sock`, else `${XDG_STATE_HOME:-~/.local/state}/herdr-core/${HC_SESSION:-default}/${HC_SESSION:-default}.sock`) |
| Rex | `rex --autostart=false status` succeeds. Mux never starts Rex. |
| tmux | `tmux ls` works and `tmux` is on the daemon's `PATH` |

The daemon uses its own environment, not your shell's. "Lost connection to the terminal backend" in a chat is not a freeze: input resumes when the backend answers.

## A chat went read-only

See the table in [USAGE.md](USAGE.md#read-only-chats). In short: open the agent again from the Mux screen. Don't import a Pi session through Paseo's built-in Pi provider; that starts a second Pi process on the same file.

## Messages from Paseo are refused

| Message | Fix |
|---|---|
| Agent is already working | Wait, steer, or press **Stop** |
| The active conversation has an unfinished or unknown turn; finish it in the terminal | The backend still shows the agent busy; finish or abort in the terminal |
| Waiting for approval — tap Allow or Deny … | Answer the card, or the dialog in the terminal |
| Input is suspended until the terminal backend and the bound native session are reconciled | Wait a few seconds |
| Pi has a terminal draft … / Pi is showing a dialog … | Send, clear or answer it in the terminal. Mux never overwrites a draft. |
| Terminal input already has a draft ("…"); clear or send it in the terminal before sending from Paseo. | Nothing was written. Clear or send the draft in the terminal, then send again. *(Note: on `herdr-core`, `terminal.read` returns plain text without ANSI color, so single-line drafts cannot be distinguished from placeholder hints and are not caught; multi-line drafts, bash mode, and open menus are still refused.)* |
| Terminal input is in shell/bash mode ("…"); exit shell mode or clear it in the terminal before sending from Paseo. / Terminal input is in shell/bash mode; exit shell mode in the terminal before sending from Paseo. | Nothing was written. Exit shell/bash mode or clear the input in the terminal, then send again. |
| Terminal input has an open completion menu ("…"); dismiss or clear it in the terminal before sending from Paseo. / Terminal input has an open completion menu; dismiss it in the terminal before sending from Paseo. | Nothing was written. Dismiss the completion menu or clear the input in the terminal, then send again. |
| Prompt ends with "@…", which can open \<Agent\>'s completion menu and swallow Enter; rephrase or send it directly in the terminal. | Nothing was written. Rephrase so the prompt doesn't end with `@word`, or send it directly in the terminal. |
| Prompt starts with "!", which switches \<Agent\> into bash/shell mode; rephrase or send it directly in the terminal. | Nothing was written. Rephrase without a leading `!`, or send it directly in the terminal. |
| Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal. | Dismiss the completion menu and submit or clear the pasted text in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal. | Exit shell/bash mode and clear or submit the pasted text in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal. | Check for interleaved typing or a partial paste, then submit or clear it in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear it in the terminal. | The input box wasn't recognisable after pasting; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear it in the terminal. | Output or typing changed the screen between paste and Enter; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear it in the terminal. | Another process took the foreground before Enter; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter…. Submit or clear it in the terminal. | Mux could not re-verify the pane before sending Enter; check the terminal and submit or clear it there. Nothing is resent. |
| Images were pasted into the terminal, … / … after images were pasted; Enter was not sent | Check the terminal and submit or clear the pasted images there; nothing is resent (`written_not_submitted`). |
| The conversation changed while steering was being delivered | The chat went read-only while a steer was being sent, so Mux can't tell whether it reached the agent. Check the terminal; nothing is resent (`delivery_uncertain`). To continue, see [A chat went read-only](#a-chat-went-read-only). |
| This message was already handled and its turn failed / was canceled / ended with an unknown outcome… It was not sent again. | Paseo retried a message whose turn already ended without completing. Check the terminal and send a new message if needed; nothing is resent (`delivery_uncertain`). |
| Prompt delivery is uncertain (notice) | Check the terminal; nothing is resent |
| Interrupt could not be delivered / has not ended the turn | Press `Esc` in the terminal |

## Allow or Deny was refused

`dialog_changed`: the terminal dialog no longer matches the card (it redrew or moved on). `unsafe_selection`: the highlighted option is not a one-time yes (for example "always allow"). Mux won't press it; answer in the terminal.

## Session hook missing or outdated

> Optional tmux session hook for "claude" is not installed …

Hooks are optional; without them Mux matches transcripts by process and folder. Run `node plugin/scripts/install-tmux-hooks.mjs --optional` (it also updates outdated hooks), then restart the agent.

## Agent is read-only

Shown as **read-only** on the Mux screen. For Pi, the running process hasn't loaded the current input companion.

1. Make sure the companion is current ([below](#pi-input-companion)).
2. Run `/reload` in Pi, then reopen the agent from the Mux screen. An already-open chat stays read-only.
3. Or, on an idle agent, open **⋯** and choose **Restart to enable input**.

## Pi input companion

The **Pi (Mux)** provider status and a warning on the Mux screen report the companion state:

| Status | Fix |
|---|---|
| not installed | Choose **Install companion** on the Mux screen or **Install** in **Settings → Plugins → Mux**, then run `/reload` in Pi or restart it |
| outdated | Same button, labelled **Update** |
| A different file exists at … | A file Mux didn't write is in the way. Inspect it; if it's safe to lose, choose **Replace file**. A directory is never replaced. |
| Pi isn't set up yet: no Pi profile at … | Pi isn't set up for the daemon's user. Run Pi once, or set `PI_CODING_AGENT_DIR` for the daemon if Pi uses a non-default profile (default `~/.pi/agent`). |

Nothing installs the companion automatically; it is written only when you press one of those buttons. To run the installer by hand instead, from the installed plugin directory (the DIRECTORY column of `paseo plugin ls`, or `plugin/` in a clone):

```bash
node scripts/install-pi-companion.mjs              # install or update
node scripts/install-pi-companion.mjs --force      # replace a file it didn't write
node scripts/install-pi-companion.mjs --print-path
node scripts/install-pi-companion.mjs --uninstall
```

Installing from a directory (`paseo plugin install /path`) skips this step; run it yourself.

## Restart to enable input fails

| Message | Fix |
|---|---|
| Only an idle or finished agent can be restarted | Wait until it is idle |
| … reports no saved session … | Nothing to resume; restart the agent by hand |
| The pane's foreground process isn't … | The pane runs something else now; refresh |
| … didn't exit within 5 s; nothing was started | Quit it in the terminal |
| … stopped, but starting it again failed: … | Run the command shown in the pane |
| … input couldn't be verified after 30 s | Pi: check the companion is current |

## Starting a new agent fails

| Message | Fix |
|---|---|
| Working directory must be an absolute path / does not exist | Use an existing absolute folder (`~` expands on the daemon host) |
| The terminal backend started the pane in … instead of … | Check the folder's permissions; Mux closed what it created |
| … exited right after starting. Last pane output: … | Run the agent in that folder yourself to see why |
| … is turned off in the Mux plugin settings | Turn the agent back on in settings |
| Pi input companion is not installed / outdated | See [Pi input companion](#pi-input-companion) |

A failed launch names what it created and the backend command to inspect it.

**Couldn't open a chat: …** on a row means attaching to the running agent failed. Use **Import it instead**, then Paseo's **Import session** in that workspace.

## Open in terminal is missing

The button runs the backend's own attach command (`herdr-core attach`, `tmux attach-session … ; select-pane`). It is hidden when the daemon can't find that CLI on its `PATH`. Rex blocks can't be attached from a terminal; use the Rex app.

## Uninstall

```bash
node plugin/scripts/uninstall-hooks.mjs   # hooks, caches and the Pi companion
paseo plugin remove paseo-mux
```

Then `/reload` or restart Pi. Agents keep running; they only lose the Paseo side.

## Bug reports

Open an issue at <https://github.com/evilgaoshu/paseo-mux/issues> with:

1. **Settings → Plugins → paseo-mux → Diagnostics → Copy diagnostics**. It holds versions, backend and companion state and per-agent input readiness. It never includes prompts, titles, folders or transcript text, but error text and paths outside your home directory are shown as they are, so read it before posting.
2. What you did, what you expected, and the exact message.
3. `paseo plugin logs paseo-mux` and the relevant part of `$PASEO_HOME/daemon.log`.
4. Paseo, backend and agent versions, and your **Backend mode**.
