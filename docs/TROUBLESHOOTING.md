# Troubleshooting paseo4herdr

These fixes apply to `v0.2.0-alpha.1`. Look up the message or symptom below. For how things normally work see [USAGE.md](USAGE.md).

## Quick index

| Symptom | Go to |
|---|---|
| "read-only" (Compact) or "Read-only: it started before the input companion was installed." (Expanded) | [Agent is read-only](#agent-is-read-only) |
| Provider status mentions the "Pi input companion" | [Companion missing, outdated or foreign](#companion-missing-outdated-or-foreign) |
| "Skipped the Pi input companion: no Pi profile at …" | [Pi profile missing](#pi-profile-missing) |
| "Herdr unavailable: …", "Herdr is not running at …", "Herdr not running: …" | [Herdr is unavailable](#herdr-is-unavailable) |
| "Herdr 0.9.3 or newer required", "Herdr at … is version …" | [Herdr version too old](#herdr-version-too-old) |
| `Herdr integration "pi" is not installed` or outdated | [Herdr's Pi integration is missing](#herdrs-pi-integration-is-missing) |
| A chat went read-only with a warning notice | [A chat froze](#a-chat-froze) |
| "Agent is already working", "Pi has a terminal draft …" | [Messages from Paseo are refused](#messages-from-paseo-are-refused) |
| Restart errors | [Restart to enable input fails](#restart-to-enable-input-fails) |
| New agent fails | [New agent fails](#new-agent-fails) |
| "Couldn't open a chat: …" | [Couldn't open a chat](#couldnt-open-a-chat) |
| "This conversation belongs to Herdr session …" | [Chat belongs to another Herdr session](#chat-belongs-to-another-herdr-session) |
| Pi is waiting for a response in its terminal | [Extension dialogs](#extension-dialogs) |
| Open in terminal is missing | [Open in terminal is missing](#open-in-terminal-is-missing) |

## Agent is read-only

**Cause.** A running Pi process needs to load the current companion before Paseo can send input. Paseo can still read its recorded conversation. The Herdr screen marks the row "read-only" in Compact view (or "Read-only: it started before the input companion was installed." in Expanded view), and a chat that tries to validate it freezes with **Input companion unavailable**.

**Fix.**

1. Make sure the companion is current ([Verify the install](#verify-the-install)).
2. Run `/reload` in Pi, then reopen the agent from the Herdr screen (an already-open chat stays read-only after `/reload`).
3. To restart from Paseo, switch to **Expanded**, wait until the agent is idle, then choose **Restart to enable input**. The agent resumes its saved session in the same pane.

Paseo never restarts an agent unless you confirm it.

## Companion missing, outdated or foreign

The `Pi (Herdr)` provider reports one of these. The provider stays available and imported agents are read-only until it is fixed. The Herdr screen shows the same state as a warning at the top (it names the command to run, and appears whenever the companion isn't current and Pi is enabled in settings); the screen never installs anything itself.

| Status text | Meaning | Fix |
|---|---|---|
| "Pi input companion is not installed at …; imported agents are read-only." | `paseo4herdr-pi-input.ts` isn't in Pi's extensions directory. | Run `paseo plugin update herdr-harness`, or the installer directly ([below](#run-the-installer-by-hand)), then restart Pi agents. |
| "Pi input companion is outdated." | The installed file differs from this plugin's companion. | Run `paseo plugin update herdr-harness`, or rerun the installer. Then reload or restart Pi. |
| "A different file exists at …; it was left untouched. To replace it, run `node scripts/install-pi-companion.mjs --force` from the installed plugin directory." | A file named `paseo4herdr-pi-input.ts` exists that this project didn't write (it doesn't start with the marker line). | Inspect it. If it is safe to lose, run the installer with `--force`. |
| "Input companion check failed: …" | The check itself threw, for example an unreadable directory. | Fix the error shown (permissions on Pi's extensions directory). |

### Run the installer by hand

Paseo runs the installer (`node scripts/install-pi-companion.mjs`) on `paseo plugin install` and `paseo plugin update`, so for a Git install the usual repair is:

```bash
paseo plugin update herdr-harness
```

To run it directly, use the installed plugin directory as the working directory; there is no `npm run` script to look for outside a clone. The plugin directory is the DIRECTORY column of `paseo plugin ls` for `herdr-harness`; use that when it is available. For a Git install it is `$PASEO_HOME/plugins/herdr-harness/<id>/checkout/plugin` (`~/.paseo/plugins/herdr-harness/<id>/checkout/plugin` by default); `<id>` is a generated folder name, so `ls -t "${PASEO_HOME:-$HOME/.paseo}/plugins/herdr-harness"` to find it (a reinstall can leave an older `<id>` folder behind: the live one is the newest, first in that listing, and the one `paseo plugin ls` shows), then `cd` into `<id>/checkout/plugin`. An npm install (`npm:` in the SOURCE column) has no `checkout` folder: its directory is `<id>/node_modules/<package name>`, again as `paseo plugin ls` shows it. This is the layout Paseo created when this was written, not a documented contract: if the path isn't there, look for `install-pi-companion.mjs` under `$PASEO_HOME/plugins`. A plugin installed from a directory doesn't run the install step at all, so developers run it from a clone's `plugin/` directory (or `node plugin/scripts/install-pi-companion.mjs` from the repository root):

```bash
node scripts/install-pi-companion.mjs            # install or update
node scripts/install-pi-companion.mjs --force    # replace a file it didn't write
node scripts/install-pi-companion.mjs --uninstall
node scripts/install-pi-companion.mjs --print-path
```

(In a clone, `npm run install:pi-companion` in `plugin/` is the same as the first line.) The installer prints where it writes, and prints one of `installed`, `updated`, `replaced` or `already current`. Output of a Paseo-run install is in `$PASEO_HOME/daemon.log`.

## Pi profile missing

> Skipped the Pi input companion: no Pi profile at …

The installer exits successfully when the Pi profile is absent. Generic works without the companion.

To enable Pi input, set up Pi 1.7.0 on the daemon host, run `herdr integration install pi`, then rerun the installer and reload or restart Pi. With a custom profile, set `PI_CODING_AGENT_DIR` for the installer and the daemon to match the directory Pi uses. The default is `~/.pi/agent`.

## Herdr is unavailable

The Herdr screen shows **Herdr unavailable: …**, or a provider reports "Herdr not running: …" or "Herdr unavailable: …". The text names the socket path it tried.

| Message | Cause | Fix |
|---|---|---|
| Herdr is not running at `<socket>` (…). The default Herdr session is never started automatically | Nothing is listening at the default socket. | Start Herdr, or set a **Herdr session** in settings to a named session, which Paseo may start. |
| …HERDR_SOCKET_PATH is set in the daemon environment; Paseo only connects to it | The socket from the environment is dead. | Start the Herdr that owns it, or unset the variable for the daemon. |
| …A socket path is set in settings; Paseo only connects to it | The **Herdr socket path** setting points at a dead socket. | Start that Herdr or clear the setting. |
| …HERDR_SESSION comes from the environment; only a session named in these settings is started automatically | Same, via `HERDR_SESSION`. | Start the session, or name it in the **Herdr session** setting. |
| Could not start Herdr session "…" for … | Auto-start couldn't launch `herdr` (not on the daemon's `PATH`?). | Make `herdr` available to the daemon, or start the session yourself. |
| Started Herdr session "…" but … did not answer in time | The server started but didn't answer within 10 seconds. | Check that session by running `herdr --session <name>` yourself. |
| Herdr at `<socket>` is not usable: … | The socket exists but answered with an error (protocol or permissions). | Read the error text; check the socket's owner and permissions. |

The daemon reads its own environment, not your shell's. Check what the plugin resolved under **Settings → Herdr → Effective target** or the **Connection** card on the Herdr screen; the order of precedence is in [USAGE.md](USAGE.md#how-the-herdr-socket-is-chosen).

Other errors on the same screen:

| Message | Cause |
|---|---|
| Couldn't check which agents already have a Paseo chat: … | Listing Paseo's chats failed. Agents still show, but rows may say "No chat yet" for an agent that has one. Refresh. |
| herdr request timed out / herdr socket closed without a response | Herdr stopped answering. Check that it is running and responsive. |

## Herdr version too old

> Herdr 0.9.3 or newer required

or, on the Herdr screen, "Herdr at … is version X; 0.9.3 or newer is required". Upgrade Herdr. Herdr 0.9.3 is the minimum the plugin accepts.

## Herdr's Pi integration is missing

> Herdr integration "pi" is not installed (herdr integration install pi)

**Cause.** The dedicated Pi provider uses the session metadata reported by Herdr's Pi integration.

**Fix.** Run `herdr integration install pi`. If the status says the integration is **outdated**, the provider still works; run the same command to update it.

## A chat froze

A warning notice appears in the chat and input is disabled. The conversation stays readable. See the table in [USAGE.md](USAGE.md#read-only-agents-and-restart-to-enable-input) for each notice. The common causes and fixes:

| Notice | Fix |
|---|---|
| Input companion unavailable | Verify the companion, then restart the agent. |
| The bound agent was replaced | Something else is now running in the pane. Open the agent you want from the Herdr screen. |
| The native session changed / The native conversation branched | You ran `/new`, `/resume` or similar in the terminal. Open the current conversation from the Herdr screen. Don't import it through Paseo's built-in Pi provider; that starts a second Pi process on the same file. |
| Pi agent unavailable | The pane is gone (Herdr restarted or the pane was closed). Start a new agent. `herdr pane read <pane>` shows what a closed pane last printed, if the pane still exists. |
| This Pi agent is already open in another conversation | Close or archive the other Paseo chat on the agent, then reopen. |
| This pane is handled by another provider | Herdr now detects a different agent kind in the pane. |
| History unavailable | The agent has no session file the plugin can read. |

"Lost connection to Herdr" is not a freeze: input is suspended and resumes by itself when Herdr answers again.

## Messages from Paseo are refused

| Message | Cause | Fix |
|---|---|---|
| Agent is already working | A turn is in progress. | Wait, or press **Stop**. |
| The active conversation has an unfinished or unknown turn; finish it in the terminal | Herdr or Pi shows the agent as busy. | Finish or abort in the terminal. |
| Pi has a terminal draft. Send or remove it in the terminal first; it has not been changed. | The terminal input box has text. The plugin never overwrites or deletes a draft. | Send or clear it in the terminal. |
| Pi is showing a dialog; answer it in the terminal first. | A Pi extension is waiting for input. | [Open the terminal](#extension-dialogs) and answer there. |
| Pi has queued messages … / Pi is working … | Pi has queued messages or is mid-turn. | Wait. |
| Input is suspended until Herdr and the bound native session are reconciled | Connection was lost, or the agent changed. | Wait a few seconds; refresh the Herdr screen. |
| This conversation is read-only; import the current native session separately to continue | The chat is frozen. | See [A chat froze](#a-chat-froze). |
| Only plain-text messages are supported | The message had an attachment or other non-text part. | Send text only. |
| Prompt delivery is uncertain (notice) | Paseo couldn't confirm the message arrived. It is never sent twice. | Check the terminal; press **Stop** if a turn started that you don't want. |
| Interrupt could not be delivered (notice) | The interrupt could not reach the bound process. | Press Esc in the terminal. |
| Interrupt has not ended the turn (notice) | The agent still appears to be working 10 seconds after Stop. | Press Esc in the terminal. |

## Restart to enable input fails

| Message | Cause |
|---|---|
| Only an idle or finished agent can be restarted; this one is working. | Wait until it is idle. |
| Pi reports no saved session for this agent, so a restart couldn't resume it. | Pi has no session to resume. Quit and start Pi by hand. |
| The pane's foreground process isn't Pi; nothing was changed. | The pane is no longer running Pi. |
| Pi didn't exit within 5 s; nothing was started. Check the pane in a terminal. | Pi ignored SIGTERM. Quit it in the terminal. |
| Pi stopped, but starting it again failed: … Run `pi --session …` in the pane. | The restart started halfway. Run the command shown in the pane. |
| Pi was started again but input couldn't be verified after 30 s; check the pane in a terminal. | Pi restarted but the companion didn't answer. Verify the companion is current and that the daemon can reach its socket ([Verify the install](#verify-the-install)). |
| The agent is no longer running in Herdr. / The agent moved to another pane; refresh and try again. | Refresh the Herdr screen. |
| Can't restart this agent: Paseo's chat list is unavailable (…) | The plugin couldn't list Paseo's chats. Try again. |
| Pi is turned off in the Herdr plugin settings | Turn **Enable Pi agents** on. |

## New agent fails

The Herdr screen's **New agent** buttons never launch a process: they bind a chat to a pane, creating a shell pane first for **New agent in this workspace**. If the new pane appears but no chat opens, the shell setting is off; turn it on in the plugin settings. The rows below apply to starting an agent from Paseo's own agent form.

| Message | Cause | Fix |
|---|---|---|
| Pi input companion is not installed … / is outdated … | Starting an agent is refused while the companion isn't current, since it would be read-only. | [Run the installer](#run-the-installer-by-hand). |
| Working directory must be an absolute path / does not exist or is not a directory | Bad folder. | Enter an existing absolute folder; `~` is expanded on the daemon. |
| Herdr started the pane in … instead of …; closed the new tab | Herdr fell back to another directory. The plugin closed what it created. | Check the folder's permissions. |
| Herdr rejected agent.start (…) / Herdr kept reporting the new pane as busy | Herdr refused to start Pi. | Check Herdr's output; check that `pi` is on the `PATH` Herdr uses. |
| pi exited right after starting / exited before it became ready. Last pane output: … | Pi crashed on start. | Read the pane output in the message; try `pi` in that folder yourself. |
| Herdr became unreachable during launch … | Herdr stopped answering. | Check Herdr and the pane. |
| Pi is turned off in the Herdr plugin settings | Settings. | Turn **Enable Pi agents** on. |

A failed launch tells you what it created and gives `herdr agent attach` or `herdr pane read` commands to inspect it.

## Couldn't open a chat

"Couldn't open a chat: …" appears on an agent row when attaching a chat to the running agent failed, for example "The Herdr agent in terminal … is no longer running" or "This Pi agent is already open in another conversation". Use **Import it instead**, which opens the folder's workspace; there choose Paseo's **Import session** and pick the agent by the name and pane shown.

## Chat belongs to another Herdr session

> This conversation belongs to Herdr session "…", but the Herdr plugin now targets …

The chat was created on one Herdr session and the plugin settings now point at another. Change the settings back to reopen it. See [One Herdr session at a time](USAGE.md#one-herdr-session-at-a-time).

## Extension dialogs

Answer Pi extension dialogs in its terminal. **Open in terminal** attaches to the same pane, or copy the attach command from its row in Expanded view.

## Open in terminal is missing

**Open in terminal** needs the daemon to find `herdr` on its `PATH` and the `herdr` CLI to reach the same socket by session name. The attach command shown in the row names only the session (`herdr --session <name> agent attach <name>` for a named one), so with a custom socket path make sure the terminal you run it in reaches the same Herdr.

## Verify the install

1. **Where it belongs.** From the plugin directory, `node scripts/install-pi-companion.mjs --print-path` prints the path. It ends in `extensions/paseo4herdr-pi-input.ts` under `$PI_CODING_AGENT_DIR` or `~/.pi/agent`.
2. **That it is current.** Running the installer prints `already current` when the file matches. From a clone, compare the installed file's SHA-256 with that of `plugin/harness-extension/pi.ts`.
3. **That a running agent loaded it.** After `/reload` or a restart, check input readiness on the Herdr screen. The companion socket is named `pi-input-<pid>/sock`. The daemon probes `/tmp` first and then its own temporary directory.
4. **That Herdr is ready.** The **Connection** card reports the Herdr version. Check **Pi (Herdr)** provider status for a Pi integration or companion diagnostic.

## Upgrading from v0.1.x

Version `v0.2.0-alpha.1` removes the `herdr-omp` provider. Its old chats keep their original bindings. To chat with Pi, open a new chat from the Herdr screen. If **Enable Pi agents** stayed off after upgrade because the previous dedicated provider was disabled, turn it on in **Settings → Plugins → herdr-harness**.

## Uninstall

1. Remove the plugin using Paseo's plugin management.
2. Remove the companion from a clone of this repository:

   ```bash
   node plugin/scripts/install-pi-companion.mjs --uninstall
   ```

   The command removes the installed Pi companion when it has this project's marker.
3. Run `/reload` or restart Pi to unload the companion.

Herdr agents keep running; they only lose the Paseo side.

## Logs

| Where | What |
|---|---|
| `paseo plugin logs herdr-harness` | The plugin's server output. |
| `$PASEO_HOME/daemon.log` | The Paseo daemon's log, including the output of the install step on install and update. |

## What to put in a bug report

Open an issue at <https://github.com/frdminc/paseo4herdr/issues>.

Start with **Settings → Herdr → Diagnostics → Copy diagnostics** and paste the result. It holds the plugin version, the resolved Herdr target (socket, session, source, auto-start), Herdr's version (and `autoStarted`: whether this plugin started Herdr, possibly because of this very report) or why it couldn't be reached, the input companion state and path, and, for each Herdr agent, its pane id and whether input is ready, with counts. It never holds prompts, titles, working folders, transcript text, environment values or file contents. Your home directory shows as `~` in the socket and companion paths and in the error text. That is all it hides: the Herdr session name, paths outside your home directory (such as `/tmp/...` sockets), `file://` URLs and any other text in an error are shown as they are, and they can contain your user name, so read the report before you post it publicly. If the client has no clipboard access, the same JSON is shown in a selectable block instead. It covers the plugin version, the Herdr version and the Effective target below; the rest still has to come from you. Include:

1. What you did, what you expected and what happened, including the exact message or notice text.
2. The output of `paseo plugin logs herdr-harness`, and the relevant part of `$PASEO_HOME/daemon.log`.
3. Versions: Paseo daemon, Herdr (shown on the Connection card), Pi, and the plugin version (`version` in `plugin/package.json`, or the commit you installed).
4. The **Effective target** (socket, session, auto-start) from the Herdr settings screen.
5. The output of the installer's `--print-path` and `ls -l` of Pi's extensions directory (it shows which companion files are present).
6. The provider status text for `Pi (Herdr)`.
7. The Herdr screen row for the agent in Expanded view, if it concerns one, including any "read-only" / "Read-only" marker.

Remove anything private (paths, prompts) from logs before posting.
