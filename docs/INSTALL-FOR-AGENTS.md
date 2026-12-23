# Installing paseo-mux: instructions for coding agents

This page is for an AI coding agent (Claude Code, Codex, Antigravity, Pi or similar) that a user has asked to install the **Mux** Paseo plugin (`paseo-mux`) on their machine. People can follow it too. For what the plugin does, see the [README](../README.md).

Work through the steps in order. Steps marked **Ask first** change the user's Paseo configuration: describe the change and wait for the user to agree before running it.

## Rules

- **Keep the Paseo daemon off the public internet.** Do not change `daemon.listen` or `daemon.hostnames`, open firewall ports, or set up port forwarding. Mux types into the user's terminals and answers approval prompts, so anyone who can reach the daemon can run commands as the user. For remote access, the user can pair a phone or another computer with `paseo daemon pair`, or reach the daemon over a private network they control, such as an SSH tunnel or a VPN.
- **Do not read, print or copy credentials.** This includes `~/.paseo/local-credential`, `~/.paseo/daemon-keypair.json`, `~/.claude/.credentials.json` and `~/.codex/auth.json`. Nothing in this guide needs them.
- **Do not install the optional session hooks or the Pi input companion unless the user asks.** Both modify the agent CLIs' own configuration. The user installs them from the Mux screen, which lists every file before it writes.
- **Report what you changed.** At the end, list every config value you set and every command you ran that changed something.

## 1. Check prerequisites

Run each command and compare the output with the requirement.

```bash
node --version          # needs ^22.13.0 or >= 24.3.0
paseo --version         # needs >= 0.20.0
paseo daemon status     # the daemon must be running
command -v tmux herdr-core rex   # at least one terminal backend
```

- If `paseo` is missing, stop and point the user to [paseo.sh](https://paseo.sh). Do not install it unless the user asks you to.
- If the daemon has never been set up, stop and ask the user to run `paseo onboard` themselves. It is interactive and handles pairing.
- If no backend is installed, tell the user that Mux needs `tmux`, `herdr-core` or Rex (Experimental), and ask which one they want.

## 2. Check that the daemon is local only

```bash
paseo daemon config get daemon.listen
```

- **Safe:** `127.0.0.1:<port>`, `localhost:<port>` or a Unix socket path. If `"set": false`, the default `127.0.0.1:6767` applies, unless `PASEO_LISTEN` is set in the daemon's environment.
- **Unsafe:** `0.0.0.0`, `::`, or a public IP address. Stop and tell the user that their daemon is reachable from the network before you install a plugin that can type into terminals. Let them decide how to fix it.

## 3. Enable plugins (Ask first)

Paseo plugins run unsandboxed with the user's permissions, so Paseo ships with plugins turned off. Tell the user this, then:

```bash
paseo daemon config get pluginsEnabled
paseo daemon config set pluginsEnabled true
```

## 4. Install the plugin

```bash
paseo plugin install evilgaoshu/paseo-mux
```

- This installs the release reviewed for the [Paseo plugin registry](https://paseo.sh/plugins/evilgaoshu/paseo-mux), pinned to its exact commit. Do not add `--ref`: registry installs refuse it.
- The command runs without prompts and prints a trust notice. Show that notice to the user.
- If the registry cannot be reached, or the user asks for a specific release, install from git with a pinned tag instead. Without `--ref` you get whatever is on `main`.

  ```bash
  paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.6.0
  ```

## 5. Disable Paseo's built-in usage polling (Ask first)

Paseo's own daemon usage polling reads the agent CLIs' OAuth credentials. Mux recommends turning it off, and the Mux screen shows a warning until it is off. Explain this to the user, then:

```bash
paseo daemon config get daemon.usage.enabled
paseo daemon config set daemon.usage.enabled false
```

This changes only that key in `~/.paseo/config.json` (or `$PASEO_HOME/config.json`).

## 6. Restart the daemon

```bash
paseo daemon restart
```

Restart after changing `pluginsEnabled`. While the daemon is still running, the plugin can briefly show `failed` right after the switch.

## 7. Verify

```bash
paseo plugin ls
paseo plugin logs paseo-mux
```

- `paseo-mux` should show `STATUS running`, `ENABLED yes` and the revision you installed.
- In the logs, warnings that a backend is missing are expected for backends the user does not run. An `ERROR` column in `paseo plugin ls`, or a status other than `running` after a restart, is a real problem. Report it with the log lines.

## 8. Tell the user what is next

- Open **Mux** from the Paseo sidebar or the command center to see agent and terminal panes.
- Optional, from the Mux screen:
  - **Hooks** installs session hooks, for exact pane-to-transcript binding and Claude Code hook approvals.
  - **Enable input** (or **⋯**) → **Install** on a local Pi row (or **Settings → Plugins → Mux → Pi input companion**) installs the Pi input companion, for exact Pi input.
- Updating: `paseo plugin update paseo-mux`. A registry install moves to the newest reviewed release; a git install takes `--ref <tag>`.
- Removing: `paseo plugin remove paseo-mux`. This also removes the hooks and the Pi companion that the plugin installed.

Finish with the list of changes you made (step 3, step 5 and the install).
