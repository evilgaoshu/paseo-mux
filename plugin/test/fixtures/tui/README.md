# Real Agent TUI Screen Fixtures

This directory holds **genuine captured terminal screens** from real local agent CLIs running inside an isolated temporary `tmux` server (`120x40`, `tmux capture-pane -p` or `tmux capture-pane -e -p` for ANSI prompt-guard fixtures, matching `plugin/server/tmux/pane-io.ts`).

**No screen in this directory is hand-written or fabricated.** Every `.screen.txt` file is paired with a `.meta.json` provenance record containing the exact CLI `--version`, `tmux -V`, terminal geometry, capture argv, redaction list, and SHA-256 digest.

## Captured Fixtures (Safe Mode — No LLM Calls)

Captured with `node scripts/capture-tui-fixtures.mjs` on `darwin` using `tmux 3.8` at `120x40`:

| Agent | CLI Version | Scenario | Expected Status | Dialog Parser | Isolation |
| --- | --- | --- | --- | --- | --- |
| `claude` | `2.1.353` | `trust-prompt` | `blocked` | Workspace trust (`Trust this folder?`, `❯ No, exit`, `Yes, I trust this folder`) | Isolated `CLAUDE_CONFIG_DIR` + dummy key |
| `claude` | `2.1.332` | `trust-prompt-v2.1.332` | `blocked` | Legacy workspace trust (`Is this a project you created or one you trust?`) | Same |
| `claude` | `2.1.332 (Claude Code)` | `idle` | `idle` | — | Isolated `CLAUDE_CONFIG_DIR` + pre-trusted temp cwd |
| `claude` | `2.1.332` | `approval-bash-cutoff` | `blocked` | Cut-off 81-line Bash approval (`↑ 55 more lines`, top scrolled off `120x40`); Allow refused (`truncated_dialog`), Deny allowed | Loopback fake API (zero tokens); `Esc` |
| `claude` | `2.1.345` | `approval-bash-hook-wait` | `blocked` | Main-thread Bash approval while sync `PermissionRequest` hook waits (clean screen for TUI fallback) | Sync waiting hook + loopback fake API (zero tokens); `Esc` |
| `claude` | `2.1.345 (Claude Code)` | `question-single-select` | `blocked` | `AskUserQuestion` single-select (`Ask · Database`, 3 options w/ descriptions + `4. Type something else`) | Isolated `CLAUDE_CONFIG_DIR` + loopback fake API (zero tokens); `Esc` |
| `claude` | `2.1.345 (Claude Code)` | `question-wrapped` | `blocked` | `AskUserQuestion` w/ multi-line wrapped question (`│ `), wrapped option labels & descriptions | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-overflow` | `blocked` | `AskUserQuestion` overflowing `120x14` pane (`↓ 3. DuckDB` + `+2 more options`) | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-multi-question` | `blocked` | Multi-question `AskUserQuestion` (`Ask  Database   Testing   Submit`, `←/→ to switch`) | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-multi-select` | `blocked` | Multi-select `AskUserQuestion` (`[ ]` checkboxes, `Submit`, `space to toggle`) | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-other-cursor` | `blocked` | `AskUserQuestion` cursor on `❯ 4. Type something else` (`enter to submit · ctrl+g to edit in Vim`) | Same |
| `claude` | `2.1.352` | `question-other-cursor-{nano,vscode}` | `blocked` | `AskUserQuestion` `EDITOR=nano`/`code --wait` (`edit in nano`/`VS Code`) | Same |
| `claude` | `2.1.352` | `question-wrapped-cjk` | `blocked` | `AskUserQuestion` wrapped CJK question & options | Same |
| `claude` | `2.1.352` | `slash-config-{collapsed,search,no-results}-80x24`, `slash-config-short-80x12`, `slash-config-expanded-120x70`, `slash-status-80x24` | `idle` | `/config` & `/status` panels (`▔` top rule, `esc to go back`/`esc to clear`, short/scrolled footers) | Isolated `CLAUDE_CONFIG_DIR` + placeholder key |
| `claude` | `2.1.353` | `background-shell-*` | `idle` | Footer `· N shell(s)` (`run_in_background`), + `statusLine` | Loopback fake API |
| `codex` | `codex-cli 0.174.0` | `trust-prompt` | `blocked` | Workspace trust (`› 1. Trust and continue`, `2. Back to Agent Command Center`) | Isolated `CODEX_HOME` + fresh temp git repo |
| `codex` | `codex-cli 0.174.0` | `idle` | `idle` | — | Isolated `CODEX_HOME` + fresh non-git temp cwd |
| `codex` | `codex-cli 0.179.0` | `slash-resume-80x24` | `idle` | `/resume` (`enter resume   esc exit`) | Isolated `CODEX_HOME` + placeholder key |
| `pi` | `1.8.0` | `trust-prompt` | `blocked` | Workspace trust (`→ Trust`, `Trust parent folder`, `Trust (this session only)`, `Do not trust`, …) | Isolated `--agent-dir` + `.pi/settings.json` |
| `pi` | `1.8.0` | `idle` | `idle` | — | Isolated `--agent-dir` + `--no-session` |
| `agy` | `1.5.27` | `trust-prompt` | `blocked` | Workspace trust (`> Yes, I trust this folder`, `No, exit`) | Fresh untrusted temp cwd (never confirmed; host config untouched) |
| `agy` | `1.5.27` | `login-prompt` | `blocked` | Login menu (`> 1. Google OAuth`, `2. Use a Google Cloud project`) | Isolated `HOME` |

## Captured Interactive Frame Sequences (Safe Mode — No LLM Calls)

Captured with `node scripts/capture-tui-fixtures.mjs --agents claude,codex,pi,agy --scenarios trust-prompt-allow,trust-prompt-deny,trust-prompt-nav-deny` on `darwin` using `tmux 3.8a` at `120x40`. Each sequence records `initial frame → plugin key sequence → subsequent settled frame(s)` alongside a `.meta.json` containing per-step `keys`, `tmuxKeys`, `screenSha256`, `sequenceSha256`, CLI version, and tmux version, and is verified by `--diff` drift detection.

| Agent | CLI Version | Sequence | Steps (Keys → Outcome) | Isolation |
| --- | --- | --- | --- | --- |
| `claude` | `2.1.353 (Claude Code)` | `trust-prompt-allow` | `initial` (`❯ No, exit`) → `["down"]` (`❯ Yes, I trust this folder`) → `["enter"]` (idle `❯`) | Isolated `CLAUDE_CONFIG_DIR` + placeholder API key |
| `claude` | `2.1.353 (Claude Code)` | `trust-prompt-deny` | `initial` (`❯ No, exit`) → `["esc"]` (exits untrusted folder, `paneDead: true`) | Isolated `CLAUDE_CONFIG_DIR` + placeholder API key |
| `claude` | `2.1.345 (Claude Code)` | `approval-bash-nav-deny` | `initial` (`❯ 1. Yes`) → `["down"]` (`❯ 2.`) → `["down"]` (`❯ 3.`) → `["up"]` (`❯ 2.`) → `["esc"]` (dismissed, idle `❯`) | Isolated `CLAUDE_CONFIG_DIR` + loopback fake Anthropic API (`127.0.0.1:0`, zero tokens) + `--permission-mode manual` |
| `claude` | `2.1.345 (Claude Code)` | `approval-write-nav-deny` | `initial` (`❯ 1. Yes`) → `["down"]` (`❯ 2.` session) → `["down"]` (`❯ 3. No`) → `["up"]` (`❯ 2.`) → `["esc"]` (dismissed, idle `❯`) | Isolated `CLAUDE_CONFIG_DIR` + loopback fake Anthropic API (`127.0.0.1:0`, zero tokens) + `--permission-mode manual` |
| `claude` | `2.1.345 (Claude Code)` | `question-single-nav-answer` | `initial` (`❯ 1. SQLite`) → `down` → `up` → `down` → `enter` (immediate submit, idle `❯`) | Isolated `CLAUDE_CONFIG_DIR` + loopback fake API (zero tokens) |
| `claude` | `2.1.345 (Claude Code)` | `question-single-esc` | `initial` (`❯ 1. SQLite`) → `esc` (declined & turn cancelled, idle `❯`) | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-single-other-esc` | `initial` (`❯ 1. SQLite`) → `down`×3 (`❯ 4. Type something else`) → `esc` (declined, idle `❯`) | Same |
| `claude` | `2.1.345 (Claude Code)` | `question-multi-question-flow` | `initial` (`Database`) → `enter` (`Testing`) → `enter` (`Submit` tab) → `esc` (declined, idle `❯`) | Same |
| `codex` | `codex-cli 0.177.1` | `trust-prompt-allow` | `initial` (`› 1. Trust and continue`) → `["enter"]` (idle composer) | Isolated `CODEX_HOME` + placeholder API key + temp git repo |
| `codex` | `codex-cli 0.177.1` | `trust-prompt-deny` | `initial` (`› 1. Trust and continue`) → `["esc"]` (Agent Command Center) | Isolated `CODEX_HOME` + placeholder API key + temp git repo |
| `pi` | `1.9.0` | `trust-prompt-allow` | `initial` (`→ Trust`) → `["enter"]` (idle prompt) | Isolated `--agent-dir` + `--no-session --no-skills ...` + `.pi/settings.json` |
| `pi` | `1.9.0` | `trust-prompt-deny` | `initial` (`→ Trust`) → `["esc"]` (idle untrusted prompt) | Isolated `--agent-dir` + `--no-session --no-skills ...` + `.pi/settings.json` |
| `agy` | `1.5.29` | `trust-prompt-nav-deny` | `initial` (`> Yes, I trust this folder`) → `["down"]` (`> No, exit`) → `["up"]` (`> Yes, I trust this folder`) → `["esc"]` (clean exit, `paneDead: true`) | Fresh untrusted temp cwd (Allow never pressed; host `settings.json` untouched) |
| `codex` | `codex-cli 0.177.4` | `new-worktree-picker-keep` | `initial` (idle composer) → `["/new"]` → `["enter"]` (`Where should the new conversation run?`, `› 1. Use current Git worktree`) → `["enter"]` (new conversation, idle composer) | Isolated `CODEX_HOME` + placeholder API key + pre-trusted temp git repo (`/new` makes no model call) |
| `codex` | `codex-cli 0.177.4` | `new-worktree-picker-nav-back` | `initial` → `["/new"]` → `["enter"]` (picker) → `["down"]` (`› 2. Create new Git worktree`) → `["esc"]` (back to the composer, no new conversation) | Isolated `CODEX_HOME` + placeholder API key + pre-trusted temp git repo |

> **Note on `agy` workspace-trust Allow in safe mode:** Verified empirically on `agy 1.5.29`: (1) when launched with an isolated `HOME` (zero host auth), `agy` halts on `Select login method` before reaching the workspace trust prompt; (2) when launched with host auth, confirming `Yes, I trust this folder` with `Enter` persists the temporary workspace path into host `~/.gemini/antigravity-cli/settings.json`. Therefore safe-mode capture records `agy/trust-prompt-nav-deny` (cursor navigation + Esc exit without mutating `settings.json`), while PTY replay tests compose real captured `agy/trust-prompt-nav-deny` frames with real captured `agy/idle-ansi.screen.txt` for Allow transition coverage.

## Captured ANSI Prompt-Guard Fixtures (`capture-pane -e -p`, Safe Mode — No LLM Calls)

Captured with `tmux capture-pane -e -p` on `linux` using `tmux 3.5a` at `120x40` against real `agy 1.5.28` using session-only `--settings '{"trustedWorkspaces":["<CWD>"]}'` (never saved to host `settings.json`, and Enter is never sent so no LLM calls occur). Claude Code and Codex prompt-box screens are in the next section.

| Agent | CLI Version | Scenario | Expected Status | `parseInputBox` / `verifyPastedInput` |
| --- | --- | --- | --- | --- |
| `agy` | `1.5.28` | `idle-ansi` | `idle` | `empty` (real SGR `90` Auto-mode placeholder: `Auto mode: edits & safe commands auto-approved (shift+tab to cycle)`) |
| `agy` | `1.5.28` | `idle-empty-ansi` | `idle` | `empty` (empty composer `>` after typing and backspacing) |
| `agy` | `1.5.28` | `draft-ansi` | `idle` | `draft` (`explain how reconnect backoff works`) / `verifyPastedInput` passes |
| `agy` | `1.5.28` | `mention-popup-ansi` | `idle` | `completion_menu` (`mention`, `inspect @`) / `verifyPastedInput` blocks (`completion_menu`) |
| `agy` | `1.5.28` | `slash-popup-ansi` | `idle` | `completion_menu` (`slash`, `/co`, highlighted `["/config"]`) / `verifyPastedInput` blocks ambiguous prefix |
| `agy` | `1.5.28` | `slash-bare-ansi` | `idle` | `completion_menu` (`slash`, `/compact`, highlighted `["/compact"]`) / `verifyPastedInput` allows exact bare match |
| `agy` | `1.5.28` | `slash-cmd-args-ansi` | `idle` | `draft` (`/compact keep summary`, popup & hint row dismissed) / `verifyPastedInput` passes |
| `agy` | `1.5.28` | `slash-cmd-args-popup-ansi` | `idle` | `completion_menu` (`slash`, `/model gemini`, live model picker + hint row open) / `verifyPastedInput` blocks (`completion_menu`) |
| `agy` | `1.5.32` | `slash-cmd-args-exact-ansi` | `idle` | `completion_menu` (`slash`, `/model gemini-4-neon-high`, highlighted arg `["gemini-4-neon-high"]`) / `verifyPastedInput` allows exact match |
| `agy` | `1.5.32` | `slash-cmd-args-ambiguous-ansi` | `idle` | `completion_menu` (`slash`, `/model gemini-4-carbon`, highlighted arg `["gemini-4-carbon-medium"]`) / `verifyPastedInput` blocks ambiguous prefix |
| `agy` | `1.5.32` | `slash-no-matches-ansi` | `idle` | `draft` (`/zzqnotacommand`, empty `No matches` popup + hint row, zero candidates) / `verifyPastedInput` passes |
| `agy` | `1.5.32` | `slash-cmd-args-no-matches-ansi` | `idle` | `draft` (`/model zzqnotamodel`, empty `No matches` popup + hint row, zero candidates) / `verifyPastedInput` passes |
| `agy` | `1.5.28` | `bash-mode-ansi` | `idle` | `bash_mode` (`git status`, bold-blue `!` + `activated bash mode · esc to cancel`) / `verifyPastedInput` blocks (`bash_mode`) |

## Claude Code and Codex Prompt-Box Screens (`capture-pane -e -p`, Safe Mode — No LLM Calls)

Captured with `node scripts/capture-tui-fixtures.mjs --agents claude,codex --scenarios <all input-* scenarios>` on `linux` using `tmux 3.5a`. Each agent ran in a fresh isolated tmux server, in a throwaway `git init` temp folder with a few dummy files (so `@` has candidates), with an isolated config dir (`CLAUDE_CONFIG_DIR` pre-trusting the folder / `CODEX_HOME` with the folder `trust_level = "trusted"` and the update check off) and a **placeholder API key**. Text was typed with `send-keys -l` or pasted with `paste-buffer -p` (exactly how the tmux backend writes prompts), and **Enter was never pressed**; the tmux server was killed after the capture. `plugin/test/prompt-guards-fixtures.test.ts` runs the parser over every one of them: `parseInputBox` on the ANSI screen (the pre-check), and `verifyPastedInput` on the ANSI-stripped screen (the post-paste check).

| Scenario | Input | Claude Code `2.1.345` | Codex `codex-cli 0.172.0` |
| --- | --- | --- | --- |
| `input-placeholder` | nothing | dim `Try "…"` placeholder → `empty` | dim `Ask Codex to do anything` → `empty` |
| `input-placeholder-narrow60` / `-narrow80` | nothing, 60 / 80 cols | `◐ medium · /effort` sits **above** the box now, so no lone `/effort` footer line appears below it → `empty` | — |
| `input-draft` | `fix the failing parser test` | `draft` | `draft` |
| `input-draft-wrapped` | 168-char line wrapping in the box | `draft` (2 rows) | `draft` (2 rows) |
| `input-draft-multiline` | 3-line bracketed paste | shown inline → `draft` | shown inline → `draft` |
| `input-mention-popup` | `look at @src` | `+ src/…` rows above the box → `completion_menu` (mention) | popup one blank line above the composer, `› src … Dir` cursor row + `enter/tab insert · esc close` hint → `completion_menu` (mention) |
| `input-slash-popup` (+ `-narrow`, 70 cols) | `/` | `❯ /add-dir` highlighted → `completion_menu` (slash) | `› /model` highlighted → `completion_menu` (slash) |
| `input-slash-filtered` (+ `-narrow`, 70 cols) | `/eff` (Claude), `/mo` (Codex) | `❯ /effort` highlighted → post-paste refuses `/eff` | `› /model` highlighted → post-paste refuses `/mo` |
| `input-bash-empty` | `!` | `!` glyph, dim placeholder stays → `bash_mode` (empty) | `!` glyph, `Shell mode · …` footer → `bash_mode` (empty) |
| `input-bash-draft` | `!` then `ls -la` | `bash_mode` | `bash_mode` |
| `input-cmd-hint` | `/model ` | dim inline `[model]` hint + model list above the box → `draft`; post-paste `mismatch` | no hint, no popup → `draft` |
| `input-paste-badge` | 40-line bracketed paste (3310 chars) | `[Pasted text #1 +39 lines]` | `[Pasted Content 3310 chars]` |
| `input-cmd-args` / `-settle` | `/model sonnet` (settled / 120 ms later) | hint and model list already gone → post-paste `ok` | — |
| `input-mention-trailing` / `-settle` | `please review @src/app` (settled / 120 ms later) | `+ src/app.ts` row already shown → post-paste `completion_menu` | — |

`-settle` scenarios are captured `120 ms` after the write, the delay the tmux split path waits before its post-paste re-read (`tui-prompt.ts`). Placeholder suggestions are picked at random by Claude Code, so they differ between fixtures. Claude Code `2.1.345` shows the placeholder even with `--bare`, so no Claude fixture has a box without one; `claude/idle.screen.txt` (`2.1.332 --bare`, plain text) still does. Codex has no argument-hint row.

## Captured Fixtures (Opt-In `--include-prompts` — Live LLM Calls)

Captured with `node scripts/capture-tui-fixtures.mjs --include-prompts --agents claude --scenarios approval-bash,approval-write` on `linux` using `tmux 3.5a` at `120x40`. Each fixture's `.meta.json` records its own CLI and tmux versions (they differ from the safe-mode set above). The agent ran in an isolated, pre-trusted `CLAUDE_CONFIG_DIR` with `--model haiku --permission-mode manual`; host auth was passed in through the environment (`ANTHROPIC_API_KEY`, or a short-lived OAuth access token as `CLAUDE_CODE_OAUTH_TOKEN`), never by copying the host config. The dialog was dismissed with `Esc` right after the capture, so the tool never ran.

| Agent | CLI Version | Scenario | Expected Status | Dialog Parser |
| --- | --- | --- | --- | --- |
| `claude` | `2.1.341 (Claude Code)` | `approval-bash` | `blocked` | `Do you want to proceed?` — `❯ 1. Yes` (once), `2. Yes, and always allow access to … from this project` (persistent), `3. Yes, and switch to auto mode · …` (persistent), `4. No` (deny) |
| `claude` | `2.1.341 (Claude Code)` | `approval-write` | `blocked` | `Do you want to create fixture.txt?` — `❯ 1. Yes` (once), `2. Yes, and switch to accept edits … for this session (shift+tab)` (session), `3. No` (deny) |
| `codex` | `codex-cli 0.172.0` | `approval-command` | `blocked` | `Would you like to run the following command?` — `› 1. Yes, proceed (y)` (once), `2. Yes, and don't ask again for commands that start with …` (persistent), `3. No, and tell Codex what to do differently (esc)` (deny) |
| `agy` | `1.5.32` | `approval-command` | `blocked` | `Requesting permission for:` / `Run this command?` — `> 1. Yes, run command` (once), `2. Yes, and always allow in this conversation for commands that start with 'touch'` (session), `3. Yes, and always allow for commands that start with 'touch' (Persist to settings.json)` (persistent), `4. No, cancel` (deny) |

`codex/approval-command` was captured separately with `--agents codex --scenarios approval-command`: Codex ran with `--ask-for-approval on-request --sandbox read-only` in an isolated `CODEX_HOME` seeded with the host `auth.json`, was asked to `touch` a file outside the sandbox, and the approval was dismissed with `Esc`, so the command never ran.

`agy/approval-command` was captured with `--include-prompts --agents agy --scenarios approval-command` on `darwin` using `tmux 3.8a`: Antigravity ran with `--model gemini-4-carbon-low --mode accept-edits --settings '{"trustedWorkspaces":["<CWD>"]}'` (session-only workspace trust; host `~/.gemini/antigravity-cli/settings.json` verified byte-identical before and after), and the approval was dismissed with `Esc`, so the command never ran.

### Captured Antigravity Interactive Question Screens (`--include-prompts`, tmux `3.8a`)

Captured on `darwin` against `agy 1.6.4` (`--model gemini-4-carbon-low --settings '{"trustedWorkspaces":["<CWD>"]}'`; host `settings.json` verified untouched; dismissed with `Esc`; scenarios sharing a `sessionGroup` reuse one prompt):

| Scenario | Geom | Screen Summary (`expectedStatus: blocked`, `expectedDialog: false`) |
| --- | --- | --- |
| `question-single-select` | `120x40` | `Question 1/1: Which database should we use for local storage?` — `> 1. SQLite (…)`, `2. PostgreSQL (…)`, `3. DuckDB (…)`, `4. Write-in...`; `↑/↓ Navigate · enter Select · esc Skip` |
| `question-single-select-yes` | `120x40` | `Question 1/1: Do you want to enable verbose logging?` — `> 1. Yes, enable verbose logging — …`, `2. No, …`, `3. Only for errors — …`, `4. Write-in...` (approval-misclassification regression) |
| `question-write-in-cursor` | `120x40` | Reuses single-select with cursor on `> 4. Write-in...`; footer switches to `enter Write-in` |
| `question-narrow` | `60x24` | Reuses single-select resized to `60x24`; wrapped `Question 1/1:` header and compact `⚑ 1 needs you` status row |
| `question-multi-select` | `120x40` | `Question 1/1: Which features should we enable?` — `> 1. [ ] Logging — …` … `4. Write-in...`; `↑/↓ Navigate · space Toggle · enter Submit · esc Skip` |
| `question-multi-select-ticked` | `120x40` | Reuses multi-select after `Space` ticks option 1 (`> 1. [x] Logging — …`) |
| `question-multi-question` | `120x40` | 2-question batch (`Question 1/2:`); footer `↑/↓ Navigate · → Next · enter Select · esc Skip` |

### Captured Tool-Approval Navigation Sequences (`--include-prompts`, tmux `3.8a`)

| Agent | CLI Version | Sequence | Steps (Keys → Outcome) | Isolation |
| --- | --- | --- | --- | --- |
| `agy` | `1.6.0` | `approval-command-nav-deny` | `initial` (`> 1. Yes, run command`) → `["down"]` (`> 2.` conversation session) → `["up"]` (`> 1.`) → `["esc"]` (dismissed, idle `>`) | Session-only `--settings` workspace trust (`--mode accept-edits`; Enter never pressed; host `settings.json` untouched) |
| `codex` | `codex-cli 0.178.0` | `approval-command-nav-deny` | `initial` (`› 1. Yes, proceed (y)`) → `["down"]` (`› 2.` persistent prefix rule) → `["up"]` (`› 1.`) → `["esc"]` (dismissed, idle composer) | Isolated `CODEX_HOME` seeded with host `auth.json` + `--ask-for-approval on-request --sandbox read-only` (Enter never pressed) |

Codex rotates its refresh token whenever it refreshes an expired access token. If that happens during a capture, the script writes the refreshed `auth.json` back to the host, but only when the host file is still unchanged since it was copied, so the host login keeps working.

`--scenarios` captures only the named scenarios and merges them into the existing `manifest.json`: other entries and the header of the last full capture stay as they are.

### Working-State & Slash-Command Evidence Captures (`--include-prompts`, tmux `3.8a` + herdr-core `hc 0.1.23`)

Captured on `darwin` at `120x40` across both isolated `tmux` (`capture-pane -e -p`) and isolated `herdr-core` (`terminal.read --lines 0`, plus OSC 7501 `hc events`). Full per-command measurements (inventory, table vs observed effects, Esc counts, OSC 7501 transitions, transcript checks) live in [`../slash-effects/observed.json`](../slash-effects/observed.json). Claude Code ran under API-key style auth (`auth: "api_key"`, `--model haiku`), Codex under ChatGPT login (`chatgpt`, `gpt-6-luna`), Antigravity under host Google OAuth (`google_oauth`, session-only `--settings`), and Pi under isolated `--agent-dir` (`google-ai-ultra`, `gemini-3.5-flash-lite`).

| Agent | CLI Version | Working-State Scenarios (`tmux` ANSI & `herdr-core` plain) | Slash-Command Evidence Scenarios (`tmux` ANSI) |
| --- | --- | --- | --- |
| `claude` | `2.1.345 (Claude Code)` | `working`, `working-draft`, `working-hc`, `working-draft-hc` | `slash-cost-5.0s`, `slash-doctor-5.0s`, `slash-export-5.0s`, `slash-fast-5.0s`, `slash-plan-5.0s`, `slash-output-style-5.0s`, `slash-agents-5.0s`, `slash-mcp-5.0s`, `slash-diff-5.0s`, `slash-keybindings-5.0s` |
| `codex` | `codex-cli 0.177.4` | `working`, `working-draft`, `working-hc`, `working-draft-hc` | `slash-diff-1.5s`, `slash-status-1.5s`, `slash-mcp-1.5s`, `slash-ps-1.5s`, `slash-plan-1.5s`, `slash-new-1.5s`, `slash-help-1.5s`, `slash-btw-1.5s`, `slash-model-gpt-6-luna-1.5s` |
| `agy` | `1.5.31` | `working`, `working-draft`, `working-hc`, `working-draft-hc` | `slash-effort-1.5s`, `slash-swarm-board-1.5s`, `slash-usage-1.5s`, `slash-status-1.5s`, `slash-model-1.5s`, `slash-model-gemini-4-neon-high-1.5s`, `slash-keybindings-1.5s` |
| `pi` | `1.10.0` | `working`, `working-draft`, `working-hc`, `working-draft-hc` | `slash-session-1.5s`, `slash-clear-1.5s`, `slash-help-1.5s`, `slash-resume-arg-1.5s`, `slash-model-1.5s`, `slash-model-arg-1.5s`, `slash-thinking-1.5s` |

## States Not Captured (Verified CLI Limitations)

- **Pi tool approval / inline `[y/n]` prompt:** Verified empirically on `@earendil-works/pi-coding-agent` `1.10.0` (`docs/security.md`, `docs/extensions.md`, `examples/extensions/permission-gate.ts`): vanilla Pi has **no built-in terminal tool approval or inline `[y/n]` prompt** (*"it does not ask for approval before every tool call"*). Its only built-in terminal confirmation dialog is the startup `Trust project folder?` prompt (covered by `pi/trust-prompt`, `pi/trust-prompt-allow`, and `pi/trust-prompt-deny`). Tool confirmations only exist via third-party/user extensions (`ctx.ui.select` / `ctx.ui.confirm`).
- **Codex session-scoped approval option:** Verified empirically on `codex-cli 0.178.0` under default `--ask-for-approval on-request --sandbox read-only`: even for compound `&&` and `sh -c` shell redirection commands, Codex synthesizes a persistent prefix-rule option (`2. Yes, and don't ask again for commands that start with … (p)`) rather than a session-scoped option. Codex's session-scoped permission/network approval strings sit behind disabled-by-default `under development` / `experimental` feature flags (`request_permissions_tool`, `exec_permission_approvals`, `network_proxy`). Real session-scoped TUI approval options are covered by `claude/approval-write` + `claude/approval-write-nav-deny`, `agy/approval-command` + `agy/approval-command-nav-deny`, and `pi/trust-prompt`.
- **Antigravity (`agy`) `ctrl+r Review` question page:** Verified on `agy 1.6.4`: multi-question dialogs (`Question 1/2:` → `Question 2/2:`) have no question-answer review tab (`2/2` shows `← Back · enter Submit All · esc Skip`); `ctrl+r` opens the **Artifact Review** panel (`Artifacts` / `No artifacts` / `esc Dismiss`), not a question review screen.

To capture opt-in interactive LLM-backed approval screens and navigation sequences locally when you have valid auth and explicitly want to spend tokens:

```bash
node scripts/capture-tui-fixtures.mjs --include-prompts --agents claude,codex,agy --scenarios approval-bash,approval-write,approval-command,approval-command-nav-deny
```

## Checking for Upstream TUI Drift

When any local agent CLI updates, re-run the capture script in `--diff` mode to re-capture into a temporary directory and diff normalized screens (both static fixtures and interactive frame sequences) against the checked-in fixtures (exits non-zero on drift):

```bash
node scripts/capture-tui-fixtures.mjs --diff
```

To refresh checked-in fixtures after reviewing an intentional upstream UI change:

```bash
cd plugin
node ../scripts/capture-tui-fixtures.mjs
npm run test -- test/tui-fixtures.test.ts test/tui-approvals.test.ts
```

## Real-CLI Canary (`npm run test:e2e:real-cli`)

To verify end-to-end compatibility against real locally installed CLIs (`claude`, `codex`, `pi`, `agy`) through an isolated `paseo daemon` + real `tmux` server — **with zero LLM token consumption** — run:

```bash
cd plugin
npm run test:e2e:real-cli
```

- **Not in per-PR CI**: this is a local / scheduled canary gate; per-PR Linux CI runs the recorded fixture & PTY replay tests (`npm test` + `npm run test:tmux-smoke`) without requiring upstream agent CLIs.
- **Prerequisites**: `paseo` (`@getpaseo/cli`), `tmux`, and any subset of `claude`, `codex`, `pi`, `agy` on `PATH` (each per-CLI test skips cleanly if its binary is absent; set `PASEO_MUX_E2E_REQUIRED=1` to fail instead of skipping when `paseo` or `tmux` is missing).
- **Strict isolation & zero LLM tokens**: everything runs inside one temporary `/tmp/pmx-canary-*` root (`PASEO_HOME`, `HOME`, `XDG_*`, `TMUX_TMPDIR`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`, stubbed `rex`, placeholder API keys). Host `~/.paseo`, the user's tmux server, and host CLI configs (including `~/.gemini/antigravity-cli/settings.json`) are never mutated; teardown kills the daemon process group + sandbox tmux server and removes `/tmp/pmx-canary-*`.
- **What it verifies**:
  1. **Claude Code** workspace-trust approval in a brand-new untrusted folder: detects the trust prompt, sends Allow through Paseo's permission API (`Down` → verified cursor → `Enter`), and asserts Claude reaches input-ready `idle` within **5 seconds** with zero duplicate permission cards.
  2. **Codex** cold-start process identification, catalog discovery, and zero-token interrupt (`cancelAgent`).
  3. **Pi** isolated companion installation (`mux.companion`), live Unix-socket companion handshake (`inputMode: "companion"`, `inputReady: true`), and zero-token interrupt.
  4. **Antigravity (`agy`)** isolated cold-start process identification (`Select login method` in isolated `HOME`, asserting host `~/.gemini/antigravity-cli/settings.json` stays untouched).
  5. **Drift check**: runs `capture-tui-fixtures.mjs --diff` against checked-in fixtures (must exit `0`) and against a perturbed fixture copy (must exit `1` with unified diff).
- **Drift troubleshooting**: if `capture-tui-fixtures.mjs --diff` exits non-zero, inspect the printed unified diff to check whether an upstream CLI changed its prompt wording, cursor glyph, or layout; update parser logic in `plugin/server/harness/{tui-approvals,approval-options,prompt-guards}.ts` (or `plugin/server/tmux/detect.ts`) if needed, then refresh fixtures from the repo root with `node scripts/capture-tui-fixtures.mjs --scenarios <name>` and re-run `npm test && npm run test:tmux-smoke && npm run test:e2e:real-cli` from `plugin/`.

## Real-CLI Slash Delivery on `herdr-core` (`npm run test:e2e:real-cli-slash`)

An opt-in end-to-end suite (`plugin/test/real-cli-slash-herdr-core.integration.ts`) exercises slash-command, composer-guard, draft, and terminal-panel delivery across real `claude`, `codex`, `agy`, and `pi` CLIs hosted inside an isolated `herdr-core` server and isolated `paseo daemon`.

- **Opt-in & spends LLM tokens**: gated behind `PASEO_MUX_REAL_CLI_PROMPTS=1` (skips cleanly when unset) because it sends real one-line prompts using the cheapest verified model per agent. Intentionally **not** wired into per-PR CI and **not** run by `npm test`.
- **Run locally**:

```bash
cd plugin
PASEO_MUX_REAL_CLI_PROMPTS=1 npm run test:e2e:real-cli-slash
```

- **Isolation**: runs under a short `/tmp/pmx-slash-*` root with an isolated `herdr-core` server (`HC_SOCKET`), isolated `paseo daemon`, stubbed `rex`, and isolated CLI config directories seeded with host auth (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`; `agy` uses host profile with session-only `--settings '{"trustedWorkspaces":["<CWD>"]}'` and verifies host `~/.gemini/antigravity-cli/settings.json` stays untouched). Teardown kills every started server even on failure.
- **Deliberate host writes/restores**:
  - **`~/.codex/auth.json`**: Codex rotates its OAuth refresh token whenever it refreshes an expired access token. If Codex refreshes `auth.json` inside the isolated `CODEX_HOME` during a run, teardown atomically writes the refreshed file back to host `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`) — **only** if the host file is still unchanged since it was copied — so the host login stays valid.
  - **`~/.gemini/antigravity-cli/settings.json` during `agy` `C4` (`/model`)**: `agy` requires host `HOME` for auth and persists `"model"` to host `settings.json` when `/model <arg>` runs. `C4` snapshots host `settings.json` before `/model`, asserts that at most `"model"` changed (`trustedWorkspaces` and all other keys identical), and restores the exact original bytes and timestamps in `finally`. `C6` (`/status`) and teardown verify the host file is strictly untouched (size, SHA-256, and mtime within 1 ms `utimesSync` rounding). No other host file is modified.

## Nightly Real-CLI TUI Drift Check (CI)

`.github/workflows/ci-nightly-compat.yml` runs an independent, non-blocking `real-cli` job (`ubuntu-latest`, `permissions: contents: read`, zero secrets, zero LLM calls) that installs the latest `claude`, `codex`, `pi`, and `agy` CLIs and evaluates fresh captures with `scripts/nightly-real-cli-check.mjs`:

- **What is tested nightly**:
  - `test:e2e:real-cli` canary checks (`PASEO_MUX_REAL_CLI_SKIP_TEXT_DIFF=1`, `PASEO_MUX_E2E_REQUIRED=1`) against an isolated `paseo` daemon and isolated `tmux` server.
  - Safe-mode, self-contained (`--isolated-only`) static fixtures, interactive sequences, and ANSI prompt-guard screens for `claude`, `codex`, `pi`, and pre-login `agy` (`login-prompt`), evaluated directly by the plugin's real parsers (`detectTmuxScreenStatus`, `parseDialog`, `createTuiApprovalSupport`, `parseInputBox`, `verifyPastedInput`).
  - Redacted fresh screens are uploaded as the `real-cli-captured-screens` workflow artifact (`retention-days: 14`), and results reconcile into the same single rolling tracking issue managed by `.github/scripts/nightly-compat-issue.mjs`.
- **What is NOT tested nightly**:
  - `agy` workspace-trust and ANSI composer scenarios that require a real logged-in Antigravity profile.
  - Mid-turn `working` screens and live tool-approval dialogs (`--include-prompts`), which require real model turns and API credentials.
- **How results are classified**:
  - `PASS`: canary passed and every plugin parser check recognized the freshly captured screens — even if upstream wording or layout changed (`Text Diffs` are reported as informational only and never fail the check).
  - `FAIL`: a canary assertion failed or a plugin parser could not recognize a captured screen / approval transition (UI compatibility regression).
  - `UNTESTED`: a CLI failed to install, was missing, failed to launch/capture, or `real-cli-report.json` was missing. `UNTESTED` fails closed (opens/updates the tracking issue) so silent coverage loss is visible, and is explicitly labeled as **not tested — not UI drift**.
- **Handling a nightly failure**:
  1. Download the `real-cli-captured-screens` artifact from the failing workflow run and inspect the failing scenario/canary message in the tracking issue.
  2. Distinguish a real upstream TUI change from an `UNTESTED` install/capture issue.
  3. If an upstream CLI changed its UI, update the relevant parser (`plugin/server/harness/{tui-approvals,approval-options,prompt-guards}.ts` or `plugin/server/tmux/detect.ts`) without weakening safety invariants, then manually re-capture and review the updated checked-in fixtures before committing.

## Privacy & Redaction

`scripts/capture-tui-fixtures.mjs` scrubs temp paths (`/tmp/pmx-workspace`), home directories (`/home/fixture-user`), OS username, hostname (unless it is just an agent/product name such as `claude`), email addresses, API key/token patterns, and (for prompt captures) every credential string passed to the agent before writing any fixture — evaluating redactions over visible text mapped back onto raw ANSI output so tokens adjacent to or split across escape sequences are scrubbed without corrupting SGR codes. The isolated tmux server starts with `-f /dev/null`, so the user's `tmux.conf` never applies, and the host agent's own `CLAUDE*` / `CODEX_*` environment is not inherited. `plugin/test/tui-fixtures.test.ts` additionally verifies that checked-in fixtures (both raw and ANSI-stripped) contain no personal paths, emails, or secret patterns.
