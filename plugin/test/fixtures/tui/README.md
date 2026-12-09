# Real Agent TUI Screen Fixtures

This directory holds **genuine captured terminal screens** from real local agent CLIs running inside an isolated temporary `tmux` server (`120x40`, `tmux capture-pane -p`, matching `plugin/server/tmux/client.ts`).

**No screen in this directory is hand-written or fabricated.** Every `.screen.txt` file is paired with a `.meta.json` provenance record containing the exact CLI `--version`, `tmux -V`, terminal geometry, capture argv, redaction list, and SHA-256 digest.

## Captured Fixtures (Safe Mode — No LLM Calls)

Captured with `node plugin/scripts/capture-tui-fixtures.mjs` on `darwin` using `tmux 3.8` at `120x40`:

| Agent | CLI Version | Scenario | Expected Status | Dialog Parser | Isolation |
| --- | --- | --- | --- | --- | --- |
| `claude` | `2.1.332 (Claude Code)` | `trust-prompt` | `blocked` | Workspace trust (`❯ No, exit`, `Yes, I trust this folder`) | Isolated `CLAUDE_CONFIG_DIR` + dummy key |
| `claude` | `2.1.332 (Claude Code)` | `idle` | `idle` | — | Isolated `CLAUDE_CONFIG_DIR` + pre-trusted temp cwd |
| `codex` | `codex-cli 0.174.0` | `trust-prompt` | `blocked` | Workspace trust (`› 1. Trust and continue`, `2. Back to Agent Command Center`) | Isolated `CODEX_HOME` + fresh temp git repo |
| `codex` | `codex-cli 0.174.0` | `idle` | `idle` | — | Isolated `CODEX_HOME` + fresh non-git temp cwd |
| `pi` | `1.8.0` | `trust-prompt` | `blocked` | Workspace trust (`→ Trust`, `Trust parent folder`, `Trust (this session only)`, `Do not trust`, …) | Isolated `--agent-dir` + `.pi/settings.json` |
| `pi` | `1.8.0` | `idle` | `idle` | — | Isolated `--agent-dir` + `--no-session` |
| `agy` | `1.5.27` | `trust-prompt` | `blocked` | Workspace trust (`> Yes, I trust this folder`, `No, exit`) | Fresh untrusted temp cwd (never confirmed; host config untouched) |
| `agy` | `1.5.27` | `login-prompt` | `blocked` | Login menu (`> 1. Google OAuth`, `2. Use a Google Cloud project`) | Isolated `HOME` |

## States Requiring `--include-prompts` / Live Model Turns

The following states are **intentionally not captured** in default safe mode because triggering them requires authenticated live LLM API calls (spending tokens) or accepting workspace trust against an authenticated profile:

- **Mid-turn `working` screens** (live streaming / Braille spinner / `esc to interrupt` footers during real model generation).
- **Tool-execution approval prompts for every option set** (e.g., Claude Bash/Edit 3- and 4-option menus with once / session / persistent / deny, Codex command approval with `don't ask again`, Antigravity `Requesting permission for:` / `tab Amend` dialogs, Pi inline `[y/n]` prompts).
- **Authenticated `agy` `idle` screen** (requires an authenticated `agy` profile with an already-trusted workspace).

To capture opt-in interactive LLM-backed screens locally when you have valid auth and explicitly want to spend tokens:

```bash
cd plugin
node scripts/capture-tui-fixtures.mjs --include-prompts --agents claude,codex,pi,agy
```

## Checking for Upstream TUI Drift

When any local agent CLI updates, re-run the capture script in `--diff` mode to re-capture into a temporary directory and diff normalized screens against the checked-in fixtures (exits non-zero on drift):

```bash
cd plugin
node scripts/capture-tui-fixtures.mjs --diff
```

To refresh checked-in fixtures after reviewing an intentional upstream UI change:

```bash
cd plugin
node scripts/capture-tui-fixtures.mjs
npm run test -- test/tui-fixtures.test.ts
```

## Privacy & Redaction

`plugin/scripts/capture-tui-fixtures.mjs` scrubs temp paths (`/tmp/pmx-workspace`), home directories (`/home/fixture-user`), OS username, hostname, email addresses, and API key/token patterns before writing any fixture. `plugin/test/tui-fixtures.test.ts` additionally verifies that checked-in fixtures contain no personal paths, emails, or secret patterns.
