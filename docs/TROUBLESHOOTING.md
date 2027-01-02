# Troubleshooting paseo-mux

Find the message or symptom below. Normal behaviour is described in [USAGE.md](USAGE.md).

## No terminal backend is reachable

The Mux screen or a provider status lists each enabled backend with its error, for example `herdr-core: …; Rex: …; tmux: …`. With **Backend mode** `Auto`, one answering backend is enough. The header shows a separate warning pill ending in `down` (and **Backends** and **Diagnostics** warn) for a backend that **Failed** (timeout, permission error, connection refused, or unparsable output), for one you explicitly configured (single-backend mode, socket/binary path, default launch backend, or `HC_SOCKET`), and for `herdr-core` once it has answered during the current plugin run and then stops. Other backends that are simply **Not installed** or **Not running** stay muted, including Rex and tmux that were connected earlier. If no backend is reachable at all, the header shows **No backend reachable** in red.

If you stopped `herdr-core` on purpose, its warning stays until `herdr-core` answers again or the plugin restarts (`paseo plugin reload paseo-mux`, or a Paseo daemon restart). Setting **Backend mode** to `tmux only` or `Rex (Experimental) only` also hides it, because only that backend stays enabled. If `herdr-core` is explicitly configured, a restart does not clear the warning; remove that setting too.

| Backend | Check, as the daemon's user |
|---|---|
| herdr-core | `hc` is running and its socket exists (setting, else `HC_SOCKET`, else `${XDG_RUNTIME_DIR}/herdr-core/${HC_SESSION:-default}.sock`, else `${XDG_STATE_HOME:-~/.local/state}/herdr-core/${HC_SESSION:-default}/${HC_SESSION:-default}.sock`) |
| Rex | Experimental. `rex --autostart=false server status` succeeds. Mux never starts Rex. |
| tmux | `tmux ls` works and `tmux` is on the daemon's `PATH` |

The daemon uses its own environment, not your shell's. "Disconnected from …" (for example `Disconnected from herdr-core`, `Disconnected from Rex`, `Disconnected from tmux`, or `Disconnected from terminal backend`) in a chat is not a freeze — including when a backend, process-check, or companion timeout happens while opening a chat: input is paused with nothing sent while Mux retries automatically (backing off 1 s, 2 s, 4 s, then every 10 s), the warning only appears if the outage lasts 15 s or longer, and the chat resumes automatically when the backend answers.

## A chat went read-only

See the table in [USAGE.md](USAGE.md#read-only-chats). In short: **Open current chat** above the chat input, or the agent on the Mux screen when that button is not there (the pane is closed, runs something else, or could not be checked), opens what the terminal is running now. If that is not this conversation, continue it with **+ New** → **Session** on the Mux screen. A chat you reopen after its agent is gone, or after its terminal moved on to another conversation, may say that sending a message resumes it, and [does so](USAGE.md#resume-a-chat-whose-agent-is-gone); if that is refused, the message was not sent and the reason says what to close or check. Don't import a Pi session through Paseo's built-in Pi provider; that starts a second Pi process on the same file.

## Reconnect failed

When a Mux chat enters an error or closed-with-error state, the composer shows a **Reconnect** pill (auto-retrying once silently). If the daemon still holds an active session for that chat (for example after a failed or stuck turn), the pill switches to **Sync status** to re-read live backend and transcript state without reloading the chat, while **Reconnect** remains for disconnected chats. A [read-only](#a-chat-went-read-only) chat shows neither, because neither can change it. Tapping **Reconnect** or **Sync status** shows the reason in a toast and pill tooltip if it fails:

| Message | Fix |
|---|---|
| `Reconnect failed: chat is already connected` | Older daemon without `mux.chat.resync`: the daemon already has an active session for this chat; refresh or reopen the chat if the UI hasn't updated yet. |
| `Reconnect failed: reconnect is already in progress` / `reconnect was just attempted; try again in a moment` | Wait a moment for the in-flight reload or cooldown to finish, then tap again if still disconnected. |
| `Reconnect failed: terminal backend is unavailable` | Start or restore the configured backend ([above](#no-terminal-backend-is-reachable)). |
| `Reconnect failed: pane or agent is no longer available` | The bound pane exited or was replaced, or the chat is archived; open the running agent again from the Mux screen. |
| `Reconnect failed: failed to reload the chat` | Reload the chat or open it again from the Mux screen. |
| `Reconnect failed: Mux plugin is stopping` | Wait for the plugin reload/restart to finish, then try again. |
| `Sync status failed: turn state is still unknown; check the terminal.` | Live backend or transcript inspection could not confirm whether the agent is idle or working; inspect the terminal, then tap **Sync status** again. |
| `Sync status failed: chat is read-only.` | The session is read-only but Paseo does not show that yet, so the pill was still there; see [above](#a-chat-went-read-only) for how to continue. |
| `Sync status failed: Mux plugin is stopping.` | Wait for the plugin reload/restart to finish, then try again. |

## Messages from Paseo are refused

Text left unsent in the terminal input blocks every later message, and Mux never clears it for you. You do not have to go back to the computer:

- On `tmux` and `herdr-core`, tap **Terminal** above the chat input, then submit or clear the text there.
- On Rex, or if that does not help, open the pane's **⋯** on the Mux screen and choose **Restart agent**. It quits the agent and resumes the same conversation in the same pane, and the unsent text is lost. This works only for a local, idle agent with a saved session. Mux then opens a new chat on that conversation and archives the old one.

| Message | Fix |
|---|---|
| The terminal is still starting, so the message was not typed | Nothing was written. `herdr-core` only: it does not type into a young terminal whose output has not settled, and Mux already tried twice. Wait a few seconds and send again. |
| Agent is already working | Wait, steer, or press **Stop**. If you already pressed **Stop** and saw **Interrupt has not ended the turn**, the turn is still running: check the terminal and stop it there. |
| Stop is still finishing for the current turn; nothing was sent. Try again in a moment. | Nothing was written. Wait a moment for the previous **Stop** to finish settling, then send again. If **Stop** does not end the turn, Mux warns **Interrupt has not ended the turn** and later messages get **Agent is already working** until the turn ends. |
| A panel is open in the terminal; click Close panel or close it in the terminal, then send again. | Nothing was written. An interactive panel (such as `/config`, `/settings`, `/model`, or `/diff`) is open in the terminal. Click **Close panel** above the chat input to send one guarded `Esc`; if the toast reports `Sent Esc, but the panel is still open. Click Close panel again if it needs another Esc, or close it in the terminal.`, click **Close panel** once more for two-`Esc` panels or close external editors (such as `vi`) directly in the terminal. |
| A panel may still be open in the terminal (the screen could not be read); click Close panel or check the terminal before sending. | Nothing was written. The terminal screen could not be read to confirm whether the panel closed. Click **Close panel** to send one guarded `Esc` or check the terminal before sending again. If a press reports `Sent Esc, but the terminal screen could not be read; check the terminal.`, inspect and close the panel in the terminal. |
| The active conversation has an unfinished or unknown turn; finish it in the terminal | Nothing was written. Either the backend still shows the agent busy: finish or abort the turn in the terminal. Or the agent is idle, but its last turn has no recorded end: a message stopped before the first reply while no chat was open on that agent, or in Antigravity (`agy`) with a plugin or daemon restart after the Stop. **Sync status** does not clear these. In the terminal, clear any restored text, send a short message and let the agent finish its reply. |
| Waiting for approval — tap Allow or Deny … | Answer the card, or the dialog in the terminal |
| Input is suspended until the terminal backend and the bound native session are reconciled | Wait a few seconds |
| Pi has a terminal draft. … / Pi is showing a dialog; … | Send, clear or answer it in the terminal. Mux never overwrites a draft. |
| Could not read which session Pi is running | Nothing was written. The same Pi process still runs in the pane, but neither its input companion nor the backend says which session it has. Check that the [companion is current](#pi-input-companion); if this stays, open the agent again from the Mux screen. |
| Mux could not load this skill the way Pi would (…), so nothing was sent. Run it in the terminal instead. | Nothing was written. With the Pi input companion, Mux expands `/skill:name` itself and only from a file it is sure Pi would load; the reason in brackets says what stopped it (see [Chatting](USAGE.md#chatting)). Type the same command in Pi's terminal. |
| Mux cannot run the Pi prompt template \<command\>, so nothing was sent. Run it in the terminal instead. | Nothing was written. With the Pi input companion, Pi takes a message from Mux literally, so the template would not be filled in. Type the same command in Pi's terminal. |
| /reload restarts the Pi input companion, which would make this chat read-only, so nothing was sent. Run it in the terminal, then use Open current chat. | Nothing was written. A chat stays bound to the companion it was opened with. Run `/reload` in Pi's terminal; the chat then turns read-only, and **Open current chat** in it opens a new chat on the same session. |
| The message is too large for the Pi input companion, so nothing was sent. | The companion takes up to 1 MiB. Shorten the message, or type it in Pi's terminal. |
| Pi appears to have an unsent draft in its terminal editor (degraded backend fallback without the Pi input companion). … | Nothing was written. Clear or send the draft in the terminal, or install/reload the Pi input companion for exact draft and dialog protection. |
| Could not verify that Pi's terminal editor is empty; check the terminal before sending this command. | Nothing was written. Pi's terminal screen was unreadable or showed an active panel/dialog; inspect the terminal before resending the slash command. |
| Mux does not know \<command\> as a Pi command, so nothing was sent: without the Pi input companion, Pi's autocomplete could run a different command. Run it in the terminal instead. | Nothing was written. Without the companion Mux types into Pi's editor, where a mistyped command runs the closest match, so a `/word` without arguments must be a Pi built-in Mux knows or a command of yours that Mux lists under `/` (see [Chatting](USAGE.md#chatting)). Check the spelling, or type it in Pi's terminal. |
| \<command\> is sitting in Pi's terminal input, unsent — …. Submit or clear it in the terminal. | On backends without the Pi input companion, Pi's `/model <arg>` or `/thinking <arg>` autocomplete did not match the exact command or the guarded second Enter could not be sent. Submit or clear it in the terminal; nothing is resent (`written_not_submitted`). |
| Terminal input already has a draft ("…"); clear or send it in the terminal before sending from Paseo. | Nothing was written. Clear or send the draft in the terminal, then send again. *(Note: on `herdr-core`, `terminal.read` returns plain text without ANSI color. For unrecognised single-line text Mux takes one extra watch-only look at the styled screen. Plain prompts are refused only when it proves the text is a draft, so grey suggestions do not block normal chats; when Mux cannot tell, the message is sent and joins a draft that is there. Slash commands (`/...`, including the `/clear` or `/new` that a new chat runs) treat the text as a draft unless the look proves it is a grey suggestion. Multi-line drafts, bash mode, and open menus are always refused.)* |
| Terminal input shows "…", which may be an unsent draft or \<Agent\>'s grey suggestion. Send or clear a draft in the terminal, then send again; if it is a suggestion, type your command or message in the terminal instead (typing replaces it). | Nothing was written. `herdr-core` only: Mux could not read the style of that one-line text (the styled look timed out, the screen was too dense, or it was not one Mux recognises). Send or clear a draft. A suggestion cannot be dismissed with a key, because it comes back whenever the input is empty: type the command or message in the terminal instead. To stop Claude Code suggesting prompts, turn off Prompt suggestions in its `/config`. When a new chat hits this, the message ends with the command that attaches to the pane. |
| Terminal input is in shell/bash mode ("…"); exit shell mode or clear it in the terminal before sending from Paseo. / Terminal input is in shell/bash mode; exit shell mode in the terminal before sending from Paseo. | Nothing was written. Exit shell/bash mode or clear the input in the terminal, then send again. |
| Terminal input has an open completion menu ("…"); dismiss or clear it in the terminal before sending from Paseo. / Terminal input has an open completion menu; dismiss it in the terminal before sending from Paseo. | Nothing was written. Dismiss the completion menu or clear the input in the terminal, then send again. |
| Prompt ends with "@…", which can open \<Agent\>'s completion menu and swallow Enter; rephrase or send it directly in the terminal. | Nothing was written. Rephrase so the prompt doesn't end with `@word`, or send it directly in the terminal. |
| Prompt starts with "!", which switches \<Agent\> into bash/shell mode; rephrase or send it directly in the terminal. | Nothing was written. Rephrase without a leading `!`, or send it directly in the terminal. |
| Prompt ends with "\", which makes Enter start a new line in Pi instead of sending; rephrase or send it directly in the terminal. | Nothing was written. Add a character after the backslash, or send it directly in the terminal. |
| Prompt text is sitting in the terminal input, unsent — a completion menu opened after pasting. Submit or clear it in the terminal. | Dismiss the completion menu and submit or clear the pasted text in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the terminal switched to shell/bash mode after pasting. Submit or clear it in the terminal. | Exit shell/bash mode and clear or submit the pasted text in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the input box did not match the pasted text. Submit or clear it in the terminal. | Check for interleaved typing or a partial paste, then submit or clear it in the terminal. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — Paseo could not verify the input box after pasting. Submit or clear it in the terminal. | The input box wasn't recognisable after pasting; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the terminal screen changed before Enter could be sent. Submit or clear it in the terminal. | Output or typing kept changing the screen between paste and Enter, or the agent started working; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — the foreground process changed before Enter could be sent. Submit or clear it in the terminal. | Another process took the foreground before Enter; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text is sitting in the terminal input, unsent — Paseo could not verify the terminal before pressing Enter…. Submit or clear it in the terminal. | Mux could not re-verify the pane before sending Enter; check the terminal and submit or clear it there. Nothing is resent. |
| Prompt text was typed in the terminal, but Enter was not sent: …. Submit or clear it in the terminal. | tmux and Rex: after typing, the pane check before Enter failed, for example a dialog is showing, the foreground process changed, the pane entered copy-mode or a password prompt, or the screen could not be read. Check the terminal, answer any dialog, then submit or clear the text there. Nothing is resent (`written_not_submitted`). |
| Images were pasted into the terminal, … / … after images were pasted; Enter was not sent | Check the terminal and submit or clear the pasted images there; nothing is resent (`written_not_submitted`). |
| Image paste could not be confirmed: … / Image paste partially failed after … | Image paste failed after bytes may have entered the terminal (e.g. timeout, disconnect, or mid-paste failure). Check the terminal and clear or send manually; nothing is resent (`delivery_uncertain`). |
| The conversation changed while steering was being delivered | The chat went read-only while a steer was being sent, so Mux can't tell whether it reached the agent. Check the terminal; nothing is resent (`delivery_uncertain`). To continue, see [A chat went read-only](#a-chat-went-read-only). |
| This message was already handled and its turn failed / was canceled / ended with an unknown outcome… It was not sent again. | Paseo retried a message whose turn already ended without completing. Check the terminal and send a new message if needed; nothing is resent (`delivery_uncertain`). |
| Prompt delivery is uncertain (notice) | Check the terminal; nothing is resent |
| Interrupt could not be delivered / has not ended the turn | Check the notice reason (for example copy-mode, dead pane, hidden password prompt, or foreground process changed); exit copy-mode or cancel the prompt and press `Esc` in the terminal. For Antigravity `/swarm` sessions, `Esc` only interrupts the coordinator's current turn — message the coordinator to stop or kill swarm workers, or check the attached terminal. |

## Changing the permission mode is refused

Mux can switch the permission mode of an idle local Claude Code session by pressing `Shift+Tab` in the terminal, one checked key at a time, and of an idle local Codex session by choosing it in the `/permissions` menu. Antigravity sessions are switched in the terminal, or by starting a new chat with the mode you want.

| Message | Cause and fix |
|---|---|
| The permission mode of a running terminal session can only be changed in the terminal | The agent (Antigravity) has no mode switching from Paseo. Switch it in the terminal, or start a new chat with the desired mode. |
| This session's Shift+Tab cycle may include Bypass, which skips approvals, so Mux does not switch its mode | Claude Code was started without an explicit `--permission-mode`, or with Bypass available, so pressing `Shift+Tab` might turn approvals off. Nothing was pressed. Switch the mode in the terminal, or start Claude Code through **+ New** with a permission mode picked under **Model and mode** (or with `claude --permission-mode default`). |
| A permission mode that skips approvals can only be turned on in the terminal | Mux never switches to Bypass or Full Access. |
| Codex records its permission mode only after the first message, so send one before changing it | Mux confirms the switch from the Codex session file, which has no permission record before the first message. Nothing was typed. |
| The session is in Full Access; leave that mode in the terminal / The session uses custom permissions; change them in the terminal | Mux does not switch a Codex session that skips approvals or whose permissions match none of the four modes. Use `/permissions` in the terminal. |
| Mux does not recognise the /permissions menu | Codex shows other options than the ones Mux knows, for example after an update. Mux left the menu open and pressed nothing in it; choose there, or close it with `Esc`. |
| Change the permission mode on its own, separately from the model and other settings | The request changed the mode together with something else. Nothing was changed; change them one after the other. |
| The agent is working; change the permission mode between turns / The agent is waiting for approval in the terminal; change the permission mode between turns | Wait for the turn to end, or answer the approval, then switch. |
| The terminal input is not empty / A panel is open in the terminal | Send or clear the draft, or close the panel, in the terminal. Mux never clears a draft. |
| The terminal does not show a permission mode Mux recognises | Mux could not find Claude Code's mode line under the input box (for example a very small pane). Switch the mode in the terminal. |
| … does not offer … in this session | The mode is not in this session's `Shift+Tab` cycle (for example Auto mode is disabled). Mux stopped after one full cycle and shows the mode the session is in. |
| The permission mode may have changed; check the terminal. | A key was sent, but the screen, the process or the input box then changed or could not be read, or Codex did not record the new mode. Mux stopped, does not retry and does not switch back. Check the mode in the terminal. |

## Changing the model or thinking level is refused or uncertain

| Message | Cause and fix |
|---|---|
| The model or thinking level of a running terminal session can only be changed in the terminal | Antigravity (`agy`) does not support live model or thinking changes from Paseo (changing them there stays in the terminal so global CLI config files are not mutated). |
| The thinking level of a running terminal session can only be changed in the terminal / The thinking level of a running terminal session can only be changed in the terminal; nothing was changed | Local Claude Code and Codex support live model switching from Paseo, not live thinking-level switching (only local Pi with its input companion supports both). Mixed model + thinking requests on them are refused atomically with nothing sent; change reasoning effort directly in the terminal. |
| Runtime model switching is only supported for local terminal panes | Live model switching is disabled on remote panes. Switch the model in the remote terminal or from that host's own Paseo. |
| Choose a specific model to switch to; resetting to the default model can only be done in the terminal | Pick a concrete model from the current catalog when switching a running Claude Code or Codex session. |
| Claude Code asks you to confirm in the terminal: this conversation is still cached for the current model, so the next reply would be slower and use more tokens. Nothing is changed until you answer there. | Claude Code shows `Switch model?` in the terminal. Choose **Yes** or **No** there; the model selector in Paseo follows. Mux never answers it for you. |
| Claude Code does not offer "\<model\>" in its model list; nothing was changed. | Mux can only pick models that `/model` lists. For any other one, type `/model <name>` in the terminal; that also saves it as your default for new sessions. |
| Claude Code did not show a model list that Mux can use safely (it needs Claude Code 2.1.332 or later, the default `s` key and a terminal tall enough for the whole list); nothing was changed. | Mux pressed nothing in the list. Click **Close panel**, then update Claude Code, enlarge the terminal, or remove a custom key for `modelPicker:thisSessionOnly`, or choose the model in the terminal. |
| Timed out waiting for \<Agent\> to confirm the model switch. | The switch command was already submitted, so Mux never resends it or presses extra keys (`uncertain`). Check the terminal. |
| \<Agent\> opened a panel or dialog in the terminal while switching models. | A panel or dialog opened after submitting the switch command (`uncertain`); Mux sends no extra keys. Click **Close panel** or check the terminal. |

## A mid-turn message appears before the rest of the current turn

> Tip: Set Paseo Settings → Send behavior to Queue (or press Cmd/Ctrl+Enter) to queue messages in Paseo instead.

With Paseo's default **Steer** send behavior, sending a follow-up message while an agent is already working delivers it to the terminal immediately, shows a **`Queued (…)`** composer pill while the agent has not yet consumed it, and writes your user bubble into Paseo's chat timeline right away.

Harnesses that buffer steered input until later keep streaming output from the active turn after your bubble is already recorded:

- **Antigravity (`agy`)** is the most visible case: it typically finishes the entire current turn (including later tool calls and approval cards) before consuming the queued message in the next turn, leaving the bubble before the rest of the previous turn's output.
- **Claude Code**, **Codex**, and **Pi** can show the same ordering to a lesser extent when the current step or tool call has not finished yet when you steer.

Once Paseo persists a steered bubble in its append-only timeline, later transcript echoes attach the provider message ID without moving the existing row (Mux cannot reorder or delete recorded timeline rows).

For harnesses that queue steered input until the turn finishes — especially Antigravity — set **Settings → Send behavior** to **Queue** (shown in the **`Queued (…)`** popover tip above) so Paseo holds follow-up messages until the active turn ends and each bubble lands right before the turn that answers it, or press `Cmd/Ctrl+Enter` to queue a single message in Paseo without changing the default.

For Claude Code in a pane on this computer, the same popover has **Send now**: it sends every queued message at once, including any you typed in the terminal, and interrupts the current reply (a running shell command moves to the background). It presses the keys only when the terminal shows the default queue hint above an empty input box.

| Message | Cause and fix |
|---|---|
| Nothing was sent. The terminal does not show an empty input box. | There is a draft in the terminal. Send or clear it there first; Mux never does. |
| Nothing was sent. The terminal does not offer to send the queued messages. | The queue has already drained, the pane is too narrow to show the hint on one line, or the send-now keys were rebound. Use the terminal. |
| Claude Code did not confirm that it sent the queued messages. Check the terminal. | The keys may have been sent (`uncertain`). Mux does not press them again. |

## A message sent right after a fast reply fails with "Active turn changed"

When you send a message in the second or so after a short reply finished, Paseo can still show that turn as running and asks Mux to steer the message into it. If Mux finds that turn has just completed, the agent is idle and nothing else is pending, it sends your message as a normal new turn (with the same terminal checks as any other message) and tells Paseo the steer was delivered. You see no error and the message is sent once. Because Paseo shows your message as soon as the steer is accepted, it can appear for a moment above the previous reply, which then appears right after it.

Mux still refuses, and writes nothing, when it cannot be sure that sending is right. Paseo then shows its own error:

```text
Active turn changed before steering could be delivered
```

**This text comes from the Paseo daemon, not from Mux.** The plugin log shows `delivery_failed` with code `not_written` and a reason that starts with `steer_` or `agent_`. Your text stays in the composer, so nothing is lost or duplicated. Mux refuses when:

- the agent is working again, is waiting for approval, or has a draft or a panel open in the terminal;
- the turn ended with **Stop**, or failed (a message must never be delivered right after a Stop as a surprise);
- the turn ended more than 2 seconds ago, or another turn ended within a quarter of a second before it, so Mux cannot tell which turn Paseo means;
- the message is a slash command that only runs when the agent is idle (the usual "can only be sent when the agent is idle" refusal).

Send the message again, or press `Cmd/Ctrl+Enter` (or set **Settings → Send behavior** to **Queue**) so Paseo holds the message until the turn has ended instead of steering it.

## Allow or Deny was refused

Approval cards label the exact scope of Allow: **`Allow once`** (primary one-time confirmation), optional secondary buttons labelled with the CLI's own option text (for example Claude Code's "Yes, and always allow access to <folder> from this project") for narrow remember-this-command or remember-this-path rules on fully visible, navigable screen dialogs or main-thread hook cards bound to a verified matching live terminal dialog (the terminal number is added only when two options read the same, prefaced with `Persistent choices are saved beyond this session` or `Session choices apply for the rest of this session` — combined with ` · via screen` on screen cards — and suppressed whenever any actionable option or command would be truncated; an option too long for a button is never shortened and stays listed without a button), **`Trust folder`** (persistent workspace trust, prefaced with `This choice is saved for this folder and is not a one-time approval.`), or **`Deny`** only when the blocked screen is unrecognised, cut off above the visible terminal screen or truncated to fit the card, or offers no one-time allow or workspace-trust option (for example only session/persistent/deny options). Cards also show their delivery channel: main-thread hook cards offering matched secondary buttons note `Via hook · falls back to terminal in … (or decide in the terminal).` (clicking a secondary button releases the hook and completes via the verified screen path), while subagent and unmatched hook cards stay one-time allow only and note `Via hook · one-time allow only · falls back to terminal in … (or decide in the terminal).` (or `Via hook (subagent) · one-time allow only · falls back to terminal in …`), and screen-keystroke cards note `Via screen · sends a guarded terminal keystroke.`. A Deny-only card is prefaced with `Answer this prompt in the terminal (use Terminal from the chat input), or tap Deny below.` — or, for incomplete/truncated cards, `Incomplete dialog: part of this request is cut off in the terminal. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.` / `Truncated preview: part of this request was shortened to fit this card. Inspect and decide in the terminal (use Terminal from the chat input), or tap Deny below.` (without `(use Terminal from the chat input)` on backends without terminal attach such as Rex). Once an unrecognised, cut-off, or Deny-only dialog becomes fully visible and confirmable — or changes between one-time and workspace trust — Mux withdraws the old card (`Replaced by a card with full dialog details`) and shows a fresh card with **`Allow once`** or **`Trust folder`**. Options that change how the agent asks for approval (auto mode, accept edits, bypass, "all"/"every" grants, or trust grants other than the folder-trust dialog) never get a button: they are listed as `Mode change · terminal only` so you can choose them in the terminal, and a forced attempt is refused with zero keys sent (`… changes how the agent asks for approval; choose it in the terminal.`).

Synchronous Claude hook approvals are enabled by default once optional hooks are installed on Claude Code 2.1.332 or newer (`hookApprovalWaitSeconds` defaults to `30` s, with a `10` s cap for subagents; set **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** to `0` to disable). They hold open only on local panes while someone is actively viewing the bound chat and only for `Bash`, `Edit`, `Write`, and `NotebookEdit`. Interactive tools (`AskUserQuestion`, `ExitPlanMode`, etc.), remote panes, unbound or unviewed chats, timeouts, or private Unix socket errors (`<stateBase>/hook/s` or `/tmp/pmx-hk-<uid>-<hash8>/s`, `0700`/`0600`) fail closed and fall back to the terminal dialog and screen-keystroke path. Interactive approval cards apply to Claude Code, Codex, and Antigravity; Pi keeps approvals in the terminal. Interactive question prompts surface as question cards for Claude Code (answerable for fully visible, verified single-choice questions; read-only otherwise) and as strictly read-only question cards for Antigravity (never as **Allow once** / **Deny** approval cards).

| Code / Notice | Meaning and fix |
|---|---|
| `Allow sent to … via hook` / `Allow sent to … via screen` / `Deny sent to … via hook` (`Awaiting confirmation`) | The decision was written to the synchronous hook (or handed off from a hook card to the verified screen path), but Mux has not yet observed lifecycle evidence that the agent applied it. Once evidence arrives (`PostToolUse` for Allow, or leaving `blocked` without `PostToolUse` for Deny), the row updates in place to `Confirmed`. A Deny is confirmed only after the 15 s window, so the row can read `Awaiting confirmation` for up to that long after the tool was refused. If Mux stops watching before then (the chat is closed, frozen or reloaded), the row settles to `Unconfirmed` instead of waiting forever. |
| `Sent via hook; … did not confirm. Check the terminal` / `Sent via screen; … did not confirm. Check the terminal` (`Unconfirmed`) | No lifecycle confirmation arrived before the confirmation window elapsed (or the local hook event store could not be read, an indistinguishable `PostToolUseFailure` arrived after Deny, or Mux could no longer watch the chat: it was closed, frozen or reloaded before the evidence arrived). Mux never shows an unconfirmed decision as approved — check the terminal. |
| `The terminal answered first; Paseo's choice was not applied` (`Not applied`) | Lifecycle evidence contradicted Paseo's choice (for example the terminal answered first, or a tool executed after Deny). Check the terminal. |
| `Your decision was not sent` — `This prompt cannot be allowed from Paseo. Answer in the terminal (use Terminal from the chat input) or tap Deny.` *(or without `(use Terminal from the chat input)` without terminal attach)* | An Allow action was submitted for a Deny-only card. Zero keys were sent; answer in the terminal or tap **Deny**. |
| `truncated_dialog` (`Your decision was not sent` — `Part of this approval dialog is cut off in the terminal. Inspect and decide in the terminal (use Terminal from the chat input) or tap Deny.` / `This approval request was truncated on the card. Inspect and decide in the terminal (use Terminal from the chat input) or tap Deny.`, or `Part of this approval dialog is cut off in the terminal; inspect the full request and decide in the terminal.` / `This approval request was truncated on the card; inspect the full request and decide in the terminal.`) | Part of the approval dialog is cut off above the visible terminal screen or was shortened to fit the card. Mux hides **Allow** and refuses Allow with zero keys sent so you never approve unseen content; inspect the full request and decide in the terminal (**Deny** / `Esc` still works). |
| `unsafe_selection` (`Your decision was not sent`) | On primary **Allow once**, the highlighted option in the terminal is not a confirmable one-time yes (for example "always allow"); on **Trust folder**, it is not a workspace-trust option; or a secondary option target could not be safely navigated (for example ambiguous cursor, non-contiguous indices, or an unrecognised option). Zero keys were sent; use a specific option button, move the selection, or answer in the terminal. |
| `dialog_changed` (`The request changed` / `Card withdrawn: the terminal now shows a different request`, including `The pending hook record no longer matches the live terminal prompt; review the updated card or decide in the terminal.` / `Could not re-verify the pending hook record against the live terminal prompt; decide in the terminal.`) | The live terminal dialog, confirmable scope, or verified hook record backing the card no longer matches (it redrew, changed scope, became ambiguous with another concurrent approval, or moved on). Zero keys were sent; answer the new card or in the terminal. |
| `already_resolved` / `not_pending` (`No longer waiting for approval` — `The agent is no longer waiting for approval.` / `This approval request is no longer active.`; timeline: `Card withdrawn: this request is no longer waiting for approval`) | The terminal is no longer waiting on this approval request (for example it was already answered or dismissed in the terminal). The card is withdrawn without reporting `The agent changed` or re-reconciling the session. |
| `identity_mismatch` / `ref_mismatch` / `no_session` / `unknown_request` (`The agent changed` — `The agent changed; decide in the terminal.`; timeline: `Card withdrawn: the agent changed; decide in the terminal`) | The pane's foreground process or native session changed before any key was sent. Mux withdraws the card and reconciles the session; decide in the terminal. |
| `Answer in the terminal` (`This question can only be answered in the terminal (use Terminal from the chat input).` *(or without `(use Terminal from the chat input)` without terminal attach)*) | Either Antigravity (`agy`) is showing a question prompt (Antigravity question cards are always read-only in Paseo with no **Allow once** or **Deny** actions), or Claude Code's `AskUserQuestion` prompt is multi-select (or includes a multi-select question), cut off/truncated, on a free-text `Type something else` row, on a tab of a multi-question prompt that already has an answer, or could not be uniquely matched to the active local transcript, so the Paseo card stays read-only with zero keys sent. Answer it in the terminal (Claude Code single-choice, fully visible, verified questions can be answered directly from Paseo). |

## Session hook missing or outdated

> Optional tmux session hook for "claude" is not installed …
> Optional tmux session hook for "claude" could not be checked

Hooks are optional; without them Mux matches transcripts by process and folder (when multiple agents share one folder, the hook lets Mux match each pane to the right transcript). Older Claude Code hook installs that predate PID ancestry or lifecycle event recording report as **outdated** (and show a **Review hooks** banner on the Mux screen). Open **Hooks** on the Mux screen or **Settings → Plugins → Mux → Session hooks** and click **Install hooks** (confirming the listed files before writing) to install or upgrade idempotently while preserving your existing hooks (**Install** or **Update** on an agent's row does it for that agent only), then restart the agent (in Codex, approve the `/hooks` trust prompt if shown). To remove managed hooks later, click **Remove hooks** (all agents) or **Remove** on one agent's row in **Settings → Plugins → Mux → Session hooks**. For Claude Code, the installer version-gates hooks so Claude never pauses on a Settings Warning menu: `claude --version >= 2.1.332` registers a synchronous `PermissionRequest` hook (`timeout` of `150` s, upgrading any prior async entry in-place) alongside async lifecycle hooks (including `Interrupt` on `claude --version >= 2.1.335`), versions `2.1.75`–`2.1.331` keep `PermissionRequest` async (display-only), and versions below `2.1.75` or an unknown version stay `SessionStart`-only. For Antigravity (`agy`), hooks require version 1.5.22 or newer (older versions report **Unsupported** and are skipped because they can freeze subagents), register flat `SessionStart` and `PreInvocation` handlers under `paseo-mux-tmux` in `~/.gemini/config/hooks.json` (`5` s timeout), and use a shell fast-exit pre-filter for subagents and repeated `PreInvocation` steps. To tune or disable the synchronous hook wait window without editing Claude's config, adjust **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** (default `30`; set to `0` to disable hook decisions and always use the terminal dialog fallback). If Diagnostics or provider status reports **Couldn't check**, verify read permissions on the agent's config directory and hook script. See [Session hooks (optional)](USAGE.md#session-hooks-optional) for what data is stored locally, TTL retention, and how to delete it.

## Claude Code history and replies are hidden in this chat

> Paseo can't find this Claude Code session, so prior history and replies will not appear here (messages still run in Claude Code in the terminal). Mux reads the session ID from CLAUDE_CONFIG_DIR/sessions (default ~/.claude/sessions) on the Paseo host, which does not work for remote panes or when Claude Code runs with a different CLAUDE_CONFIG_DIR than the Paseo daemon. Restart Claude Code with `claude --resume <session-id>` (the ID shown by /status) or start a new session with `claude --session-id <uuid>`, or, on a local pane, start the Paseo daemon with the same CLAUDE_CONFIG_DIR, then reopen this chat from the Mux screen.

Claude Code writes `${CLAUDE_CONFIG_DIR:-~/.claude}/sessions/<pid>.json` while it runs, and Mux reads the session ID from it on the machine where the Paseo daemon runs. The ID cannot be read this way when the pane is on a remote `herdr-core` host, or when Claude Code runs with a different `CLAUDE_CONFIG_DIR` than the Paseo daemon (Mux reads the daemon's value, not the pane's). Mux never guesses a transcript by folder or timestamp. The only other source is the agent's command line (`--resume <id>`, `-r <id>` or `--session-id <id>`), which also works for remote panes.

Mux warns **after turn 1 finishes** with no session ID; it does not warn when you open the chat, because it cannot tell from the command line alone whether the session file will appear. Messages you send from Paseo still run in Claude Code, and the notice is dismissed automatically if a session ID is adopted later. To show history and replies in Paseo Chat:

1. Restart Claude Code with `claude --resume <session-id>` (the ID shown by `/status`) to keep the conversation, or with `claude --session-id <uuid>` to start a new one under an ID Mux can see, then **reopen this chat from the Mux screen** (the replaced process freezes the old chat read-only).
2. Or, on a local pane, start the Paseo daemon with the same `CLAUDE_CONFIG_DIR` as Claude Code. **+ New** does not change this: it starts Claude Code in your shell with your shell's environment.

## Antigravity history and replies are hidden in this chat

> Paseo can't find this Antigravity conversation, so prior history and replies will not appear here (messages still run in agy in the terminal). Mux reads the conversation ID from the open presence lock under AGY_DATA_DIR (default ~/.gemini/antigravity-cli) on the Paseo host, which does not work for remote panes, when agy runs with a different AGY_DATA_DIR than the Paseo daemon, or when /usr/sbin/lsof fails on macOS. Restart agy with `agy --conversation <id>` (a folder name under brain/ in agy's data directory on the pane's host), or, on a local pane, start the Paseo daemon with the same AGY_DATA_DIR or install the session hooks (Hooks on the Mux screen; agy 1.5.22 or newer) and restart agy, then reopen this chat from the Mux screen.

Antigravity (`agy`) holds a lock file under `presence/` in its data directory (`AGY_DATA_DIR`, default `~/.gemini/antigravity-cli`) open while it runs, and Mux reads the conversation ID from the open file descriptors of the foreground process (`/proc` on Linux, `/usr/sbin/lsof` on macOS) on the machine where the Paseo daemon runs. That fails for a pane on a remote `herdr-core` host, when `agy` runs with a different `AGY_DATA_DIR` than the Paseo daemon, or when `lsof` fails or times out on macOS. Mux never guesses a conversation by folder or timestamp. The other sources are an optional [session hook](USAGE.md#session-hooks-optional) (local panes only) and the agent's command line (`--conversation <id>`, which also works for remote panes).

Mux warns **after turn 1 finishes** with no conversation ID, not when you open the chat. Messages you send from Paseo still run in `agy`, and the notice is dismissed automatically if a conversation ID is adopted later. To show history and replies in Paseo Chat:

1. Restart `agy` with `agy --conversation <id>` to continue an existing conversation (the ID is the folder name under `brain/` in the data directory), then **reopen this chat from the Mux screen**.
2. Or, on a local pane, start the Paseo daemon with the same `AGY_DATA_DIR` as `agy`, or install the session hooks (**Hooks** on the **Mux** screen, or **Settings → Plugins → Mux → Session hooks**, `agy` 1.5.22 or newer) and restart `agy`. **+ New** does not change this: it starts `agy` in your shell with your shell's environment.

## Codex replies are hidden in this chat

> This terminal backend can't report Codex's session ID to Paseo, so replies will not appear here. Restart Codex with `codex --no-daemon`, or launch it from Mux (+ New).
>
> Codex was started with a flag that hides its session ID from this terminal, so replies will not appear here. Restart Codex with `codex --no-daemon`, or launch it from Mux (+ New).
>
> Codex is running against its shared background daemon without reporting a session ID to this terminal, so Paseo cannot locate its transcript file. Launch Codex via Mux (+ New) or restart it with `codex --no-daemon` to show replies here.

Starting with newer `codex-cli` releases (`daemon_auto_start` enabled by default), plain `codex` connects to a shared background `codex app-server --managed-daemon` process. That shared daemon holds every rollout JSONL file and `thread-writer-locks/*.lock` FD, and spawns `SessionStart` hooks under the daemon itself rather than the foreground TUI process — so Mux cannot map a foreground `codex` PID to its rollout file via open FDs, SQLite, or `SessionStart` hooks.

Mux warns **immediately when you open the chat** if it can prove deterministically that no session ID will arrive (for example, local daemon-mode Codex running in `tmux` or `Rex`, or Codex launched with `--dangerously-bypass-approvals-and-sandbox` / `--yolo` / `-a never` on a channel-capable backend). When Mux cannot be certain at open time (for example, remote panes, custom profiles, or an unreadable `config.toml`), it stays quiet until turn 1 finishes and then shows the fallback notice above if no session ID arrived. In all cases the notice is dismissed automatically if a session ID is later adopted.

Mux still resolves daemon-mode Codex deterministically on turn 1 when Codex emits an **OSC 7577** resume sequence (`OSC7577_TOKEN`), which works on local `herdr-core` for standard launches (`codex`, `codex -m …`, `codex resume <id>`). No deterministic session ID is available when:

- Codex runs in **`tmux`** or **`Rex`** without `--no-daemon` (Mux does not read OSC 7577 resume records from either).
- Codex is launched with approval/sandbox bypass flags (`--dangerously-bypass-approvals-and-sandbox`, `--yolo`, or `-a never`), for which `codex` suppresses OSC 7577.
- `herdr-core` runs on a remote host (`terminals.json` is local-only).

With Codex 0.156 to 0.165 installed from npm, the chat can stay empty without any of these messages, because its launcher runs Codex in a child process. Update Codex to 0.166 or newer.

Mux never guesses transcripts by folder or timestamp. To show replies in Paseo Chat:

1. Start Codex from Mux **+ New** (Mux passes `--no-daemon` so the foreground process owns its rollout FD), or
2. Start Codex manually with `codex --no-daemon` (or `codex resume <id>`), or
3. Run standard `codex` (without bypass flags) in local `herdr-core` (replies appear once turn 1 starts).

## Pi history and replies are hidden in this chat

> Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal). Install the Pi input companion (click Enable input or ⋯ on the Pi row on the Mux screen and press Install, or press Install in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen. If Pi was started with --no-session, no session file is saved at all: restart Pi without it.

>
> Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal). Update the Pi input companion (click Enable input or ⋯ on the Pi row on the Mux screen and press Update, press Update companion on the Mux banner if shown, or press Update in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen. If Pi was started with --no-session, no session file is saved at all: restart Pi without it.

>
> Pi is not reporting a session file to Paseo (no active Pi input companion, session hook, or live session ref), so prior history and replies will not appear here (messages still run in Pi in the terminal). A file that is not this plugin's companion is in the companion's place: inspect it, then replace it (click Enable input or ⋯ on the Pi row on the Mux screen and confirm Replace, press Replace file on the Mux banner and then Replace if shown, or confirm Replace in Settings → Plugins → Mux → Pi input companion), run /reload in Pi (or restart it), then reopen this chat from the Mux screen. If Pi was started with --no-session, no session file is saved at all: restart Pi without it.

>
> The Pi input companion is installed on disk but not active in this Pi process (and no session hook or live session ref is reporting a session file), so prior history and replies will not appear here (messages still run in Pi in the terminal). Run /reload in Pi (or restart it), then reopen this chat from the Mux screen. If Pi was started with --no-session, no session file is saved at all: restart Pi without it.

Without an active [Pi input companion](#pi-input-companion), optional session hook, or a backend that reports live OSC 7577 resume records (local `herdr-core` after turn 1), Pi holds no open file descriptor or PID/lock file for its `.jsonl` transcript — and Mux never guesses a session file by folder or timestamp. Messages you send from Paseo still run in Pi in the terminal through degraded backend delivery, but Paseo cannot display prior history or replies until it receives a session file reference.

Mux warns **immediately when you open the chat** when it can tell that no session reference will arrive: local Pi running in `tmux` or `Rex` without the companion and without the optional Pi session hook. The wording follows the companion's state on disk (not installed, outdated, replaced by another file, or installed but not loaded in this Pi). On local `herdr-core`, brand-new Pi chats stay quiet at turn 0 because Pi reports its session on turn 1 via OSC 7577; if turn 1 still finishes without a session reference (or on remote panes, or when the hook or companion file cannot be read), Mux shows the install wording once instead. If a session reference is later adopted on the same degraded chat (for example via the optional session hook or delayed OSC 7577), the notice dismisses automatically.

A running Pi retitles itself `pi`, which hides its launch arguments, so Mux cannot tell whether Pi was started with `--no-session` (nothing is saved, so there is never a history to show). Every wording therefore ends with that hint.

To show Pi history and replies in Paseo Chat:

1. If Pi was started with `--no-session`, restart Pi without it.
2. Otherwise, install or update the Pi input companion (click **Enable input** or **⋯** on the Pi row on the **Mux** screen and press **Install** / **Update**, press **Update companion** on the Mux banner when shown, or press **Install** / **Update** in **Settings → Plugins → Mux → Pi input companion**; for a file that is not the plugin's companion, inspect it and confirm **Replace** from the Pi row's **Enable input** / **⋯** sheet, press **Replace file** on the Mux banner when shown and then **Replace**, or confirm **Replace** in **Settings → Plugins → Mux → Pi input companion**), run `/reload` in Pi (or restart it), then **reopen this chat from the Mux screen** (reloading the companion switches input identity, so the old degraded chat freezes read-only and reopening starts a fresh companion chat with full history).

## Agent is read-only

On the Mux screen, a Pi row without an active companion on `herdr-core`, `Rex`, or `tmux` shows **degraded (fallback)** — prompts still deliver through the backend with best-effort visible-screen draft checks and `Esc` for Stop, but without automatic session-file discovery (unless started with `--session` or an optional session hook), exact dialog guards, native abort, or live model/thinking controls. A row or chat goes **read-only** only on a definitive mismatch, missing agent, or non-recoverable companion/validation failure (for example an outdated companion or an unsupported remote pane) — never because a backend or process check timed out.

1. Make sure the companion is current ([below](#pi-input-companion)).
2. Run `/reload` in Pi (or click **Reload** in the row's **⋯** sheet when idle), then reopen the agent from the Mux screen. An already-open chat goes read-only; **Open current chat** in it, or opening the agent again from the Mux screen, starts a new companion chat.
3. Or, on an idle local agent, open **⋯** and choose **Restart to enable companion** / **Restart to enable input**.

## Pi input companion

The **Pi (Mux)** provider status and a warning on the Mux screen report the companion state:

| Status | Fix |
|---|---|
| not installed | Click **Enable input** (or **⋯**) on a local Pi row on the **Mux** screen and press **Install**, or press **Install** in **Settings → Plugins → Mux → Pi input companion**, then run `/reload` in Pi or restart it |
| outdated | Click **Enable input** (or **⋯**) on a local Pi row on the **Mux** screen and press **Update** (or press **Update companion** on the Mux banner when shown), or press **Update** in **Settings → Plugins → Mux → Pi input companion**, then run `/reload` in Pi or restart it |
| A different file exists at … | A file Mux didn't write is in the way. Inspect it; if it's safe to lose, click **Enable input** (or **⋯**) on a local Pi row on the **Mux** screen and confirm **Replace** (or press **Replace file** on the Mux banner when shown, then **Replace**), or confirm **Replace** in **Settings → Plugins → Mux → Pi input companion**. A directory is never replaced. |
| Pi isn't set up yet: there is no Pi profile at … | Pi isn't set up for the daemon's user. Run Pi once, or set `PI_CODING_AGENT_DIR` for the daemon if Pi uses a non-default profile (default `~/.pi/agent`). |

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
| … is running directly as the pane's root process, so restarting it would close the pane. Restart it manually in the terminal. | The pane has no outer interactive shell behind the agent; restart it by hand in the terminal |
| The pane's root process is not an interactive shell, so stopping … would close the pane. Restart it manually in the terminal. | The pane's root process is a wrapper (for example `sh -c …`, a script, or `env`), not an interactive shell; restart the agent by hand in the terminal |
| Could not confirm a surviving interactive shell behind …; nothing was changed. Restart it manually in the terminal. | Mux could not inspect the pane's root shell process, so it refused to send `SIGTERM`; restart the agent by hand in the terminal |
| Could not verify the agent process identity before restart (…); nothing was changed. | Mux could not read the live process start time before `SIGTERM`; try again or restart in the terminal |
| The pane's foreground process changed before restart; nothing was changed. | Another process took over (or the PID was reused) before `SIGTERM`; refresh and try again |
| Pane … is not writable before restart (…); nothing was changed. | The pane is in copy-mode, dead, or waiting for hidden password input (or its foreground process changed); resolve it in the terminal and try again |
| … didn't exit within 5 s; nothing was started | Quit it in the terminal |
| … stopped, but resetting the terminal failed: … | The pane became unwritable or its foreground changed after the agent exited; check the pane and run the command shown |
| … stopped, but starting it again failed: … | Run the command shown in the pane |
| … input couldn't be verified after 30 s | Pi: check the companion is current |

## Overview shows Reconnecting… or Close pane is refused

| Message | Fix |
|---|---|
| `Reconnecting… · updated …` (header badge) / `Reconnecting — wait for fresh data before restarting or closing this pane.` | The Paseo host disconnected or the overview subscription is reconnecting while showing cached data. **Close pane** and **Restart** stay disabled until a fresh snapshot arrives (brief reconnects under 1.5 s do not flicker). Viewing details and opening chats remain available. |
| `Overview may be stale — refresh before restarting or closing this pane.` | The latest overview fetch returned an error while showing cached data. Tap **Refresh** (or **Retry**) before closing or restarting a pane. |
| `This pane no longer matches the selected terminal; nothing was closed.` | The pane exited, moved, or `terminalId` and `paneId` no longer refer to the same live pane; Mux refreshed the list and left everything untouched. |
| `The agent is no longer running in this pane; nothing was closed.` / `A different agent is now running in this pane; nothing was closed.` / `The agent exited to a shell prompt; nothing was closed.` / `The session running in this pane changed; nothing was closed.` | The pane's occupant changed after the overview snapshot was taken; check the refreshed list before closing. |
| `The process running in this pane changed; nothing was closed.` / `A foreground program is now running in this shell pane; nothing was closed.` / `The shell in this pane was restarted or replaced; nothing was closed.` / `A different program is now running in this pane; nothing was closed.` | The live process (PID or start time) changed in the pane (for example a program started in a plain shell, a PID was reused, or the tmux server restarted); nothing was closed or archived. |
| `Could not verify the foreground process in this pane.` / `Could not inspect the live process in this pane (…).` | Live process inspection failed or returned unknown; Mux did not close the pane automatically. Check what is running and tap **Close anyway** only if you are sure you want to terminate it. |

## Starting a new agent fails

| Message | Fix |
|---|---|
| Working directory must be an absolute path / does not exist | Use an existing absolute folder (`~` expands on the daemon host) |
| The terminal backend started the pane in … instead of … | Check the folder's permissions; Mux closed what it created |
| … exited right after starting. Last pane output: … | Run the agent in that folder yourself to see why |
| … is turned off in the Mux plugin settings | Turn the agent back on in settings |
| Pi input companion is not installed / outdated | See [Pi input companion](#pi-input-companion) *(only blocks launch on backends without fallback; `herdr-core`, `Rex`, and `tmux` launch Pi in degraded fallback when the companion is absent)* |

A failed launch names what it created and the backend command to inspect it.

**Couldn't open a chat: …** on a row means attaching to the running agent failed. Use **Import it instead**, then Paseo's **Import session** in that workspace.

## Terminal / Open in terminal is missing

The **Terminal** button (and **Open in terminal** inside **⋯** details) runs the backend's own attach command (`herdr-core attach`, `tmux attach-session … ; select-pane`). It is hidden when the daemon can't find that CLI on its `PATH`. Rex (Experimental) blocks can't be attached from a terminal; use the Rex app.

## Remote host chats can't attach

Cross-host chat attach for remote `herdr-core` (`hc:<machine>/…`) panes requires a Paseo daemon with `paseo-mux` running on the remote machine and matched by an explicit **remote host alias** or exact host label. Rex (Experimental) lists local panes only; a chat bound to a remote Rex pane (`rex:<host>/block:…`) from an older version opens read-only (`Remote pane cannot be validated locally`).

| Message | Fix |
|---|---|
| No online Paseo host matched `<machine>`. … | Connect the remote machine's Paseo daemon in Paseo, then either map `<machine>` to that host using **Map host** / **Map to Paseo host** (or **Settings → Plugins → Mux → Remote host aliases**), or set its **host label** to match `<machine>` **exactly (case-sensitive)** — for example `homelab` ≠ `Homelab` and `user@10.0.0.5` ≠ `homelab`. |
| `<machine>` is aliased to Paseo host `<serverId>`, which is not configured here. … | That saved alias points to a Paseo host that is no longer configured on this client (Mux never falls back to guessing). Choose **Change Paseo host** or **Remove alias** in the pane's **⋯** sheet or in **Settings → Plugins → Mux → Remote host aliases**. |
| Saved alias for `<machine>` points to this host (`<serverId>`), which isn't allowed. … | A remote machine cannot be mapped to the current local Paseo host. Choose **Change Paseo host** or **Remove alias** in the pane's **⋯** sheet or in Mux settings. |
| Multiple Paseo hosts match `<machine>`. … | Map `<machine>` to the intended Paseo host via **Map host** / **Map to Paseo host** (saved by `serverId`), or rename duplicate Paseo hosts so only one non-self host's label or `serverId` equals `<machine>`. |
| Paseo host `<label>` is offline … | Bring that host online in Paseo. |
| Paseo host `<label>` is online, but paseo-mux is not installed there yet. … | Install Paseo + `paseo-mux` on the remote machine (`npm install -g @getpaseo/cli && paseo plugin install evilgaoshu/paseo-mux`) and enable plugins there. |
| paseo-mux on Paseo host `<label>` has no terminal backend available … | Ensure `herdr-core`, `rex`, or `tmux` is running and reachable by the remote Paseo daemon's user. |
| Chat attached on the other host. Its history can take a few seconds to appear. | Normal on the first cross-host attach: Paseo's cross-host client cannot call `mux.chat.ready` directly, so the remote daemon flushes replayed history after its 5 s fallback delay. |

When checking **⋯** details or diagnostics, note that remote workspace/tab IDs include their machine prefix (`hc:<machine>/ws:<space>`, `hc:<machine>/tab:<space>:<tab>`). Remote panes cannot be restarted from the local daemon (closing a remote `herdr-core` pane is supported with live verification).

## Paseo daemon usage polling warning

> Paseo daemon usage polling is active by default and reads local agent OAuth tokens. Set "daemon": { "usage": { "enabled": false } } in your Paseo config.json to disable it.

Paseo enables daemon usage polling unless `daemon.usage.enabled` is explicitly set to `false` in `$PASEO_HOME/config.json` (default `~/.paseo/config.json`). Mux never modifies `config.json` automatically; you can fix it either with the one-click button or by editing the file yourself:

1. **One-click button**: Click **Disable usage polling** next to the warning on the Mux screen or in **Settings → Plugins → Mux → Diagnostics** (after **Run check** or **Copy diagnostics**).
   - If `config.json` already exists and is valid JSON, Mux saves a backup of the original file to `config.json.paseo-mux-backup-<timestamp>` in the same directory, then atomically sets only `daemon.usage.enabled = false` while preserving every other key.
   - If `config.json` does not exist yet, Mux creates its parent directory if needed and writes a minimal JSON file setting `daemon.usage.enabled` to `false`.
   - **Restart the Paseo daemon** afterwards for the setting to take effect.
2. **Manual edit** (also required if Mux reports `Couldn't update Paseo config automatically` because `config.json` is invalid JSON or root / `daemon` / `daemon.usage` is not a JSON object — in those cases Mux leaves the file untouched with no backup): open `$PASEO_HOME/config.json` (default `~/.paseo/config.json`), merge:

```json
{
  "daemon": {
    "usage": {
      "enabled": false
    }
  }
}
```

and then **restart the Paseo daemon** so the change takes effect.

## Uninstall

To remove only optional session hooks from Paseo while keeping the plugin installed, open **Hooks** on the Mux screen or **Settings → Plugins → Mux → Session hooks**, click **Remove hooks** (or **Remove** on one agent's row), and confirm the listed files. To remove the plugin along with all hooks, caches, and the Pi companion it installed:

```bash
paseo plugin remove paseo-mux
```

Then `/reload` or restart Pi. Agents keep running; they only lose the Paseo side.

## Bug reports

Open an issue at <https://github.com/evilgaoshu/paseo-mux/issues> with:

1. **Settings → Plugins → Mux → Diagnostics → Run check** (to inspect Environment, Terminal backends, Agents, and Configuration directly) and **Copy diagnostics** (to attach the redacted JSON report). It holds plugin/Node/CLI versions, backend health reasons, companion and optional session hook states, Paseo usage-guard status, per-agent input readiness, and aggregate integer-only counters when active (`hookDecisions`, and `observability` summaries for delivery, sessions/recent freezes, dedup, session-ref resolution, transcript health, unseen badges, approvals, and rejected hook events). It never includes prompts, titles, folders, commands, session IDs or transcript text, but error text and paths outside your home directory are shown as they are, so read it before posting.
2. What you did, what you expected, and the exact message.
3. `paseo plugin logs paseo-mux` and the relevant part of `$PASEO_HOME/daemon.log` (the plugin writes no separate log file; its structured `[paseo-mux:<subsystem>]` lines are captured here, and setting `PASEO_MUX_DEBUG` to `1` or specific subsystem names enables verbose debug traces).
4. Paseo, backend and agent versions, and your **Backend mode**. The Health check row **Paseo CLI (on PATH)** is the version of the `paseo` command the plugin finds on its `PATH`, not necessarily the daemon that is running; if you run several Paseo installs, give the daemon's own version.
