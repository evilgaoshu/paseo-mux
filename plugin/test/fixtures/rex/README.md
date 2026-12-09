# Rex CLI Recorded Golden Fixtures

This directory holds genuine recorded golden CLI outputs from the real **Superlogical `rex`** binary and the replay helpers used by `plugin/test/rex-fixtures.test.ts` and `plugin/test/rex-client.test.ts`.

## Current Status & Findings (`rex 1.0.1`, `darwin-arm64`)

**33 genuine golden fixtures** are recorded in `meta.json` and `cases/*.json` from real Superlogical `rex 1.0.1` (`api_revision: 31`, `commit: fd6318a2a8b1aeb29f554dc25d55aaaa8febbdb0`, `darwin_arm64`), with all personal paths, usernames, hostnames, UIDs, remote SSH hosts, and dynamic session/window/block/layer UUIDs scrubbed and normalized.

Key protocol behaviors verified against real `rex 1.0.1`:
1. **`api call -s <session> block.event -` via stdin IS supported** (settling the open question from commits `876e5fa` and `779ce86`):
   - Small stdin probe (`api-call-block-event-stdin-probe`, 119 B): `exitCode: 0`, `stdout: "{}"`, paste delivered to live terminal.
   - Large >100 KiB stdin payload (`api-call-block-event-stdin-large`, 107,624 B > `REX_BLOCK_EVENT_ARGV_MAX_BYTES`): `exitCode: 0`, `stdout: "{}"`.
2. **`send-key ... -- <key>` flag separator IS supported**:
   - `send-key-dash-separator` (`send-key -s <session> -b <block> -- -`): `exitCode: 0`, literal `-` delivered to live terminal.
3. **`rex --version` does NOT exist in `rex 1.0.1`**:
   - `version-flag` (`rex --version`): `exitCode: 2` (`Error: unknown flag: --version`).
   - Real `rex 1.0.1` uses `rex version` (`version-text`, `exitCode: 0`) and `rex version --json` (`version-json`, `exitCode: 0`).
4. **Error exit codes**:
   - Missing session (`error-missing-session`), missing block (`error-missing-block`), and unknown API method (`error-unknown-api-method`) exit with code `3`.

## Recording or Diffing Golden Fixtures (on macOS, `de`, or any host with `rex`)

Prerequisites:
- Superlogical `rex` binary installed (auto-discovered on `PATH`, macOS `Rex Server.app` bundle, `~/.local/bin/rex`, or passed explicitly via `--rex-bin <path>`).
- A live Rex server running (`record-rex-fixtures.mjs` always passes `--autostart=false` and `REX_AUTOSTART=0` and will never auto-start a server).

### 1. Re-record full golden fixtures (recommended)

```bash
cd plugin
node scripts/record-rex-fixtures.mjs --allow-mutating
```

What `--allow-mutating` does safely:
1. Creates a fresh temporary working directory under `os.tmpdir()` (`pmx-rex-fixture-*`).
2. Creates a dedicated ephemeral Rex session (`pmx-fixture-session`) in that temp directory.
3. Runs every `RexClient` / `RexObserver` CLI invocation strictly against that ephemeral session — pre-existing user sessions are never modified and are filtered out of `session-ls` and `events-stream`.
4. Always kills the ephemeral session (`rex --autostart=false kill <sessionId>`) and deletes the temporary directory in a `finally` block.
5. Normalizes home/temp paths (`<HOME>`, `<TMPDIR>`, `<TMP_CWD>`, `<TMP_CWD_BASENAME>`), local hostname/username/UID (`<HOST>`, `<USER>`, `1000`), dynamic session/window/block/layer UUIDs (`session:fixture-s1`, `window:fixture-w1`, `block:fixture-b1`, `layer:fixture-l1`, ...), PIDs (`10001+`), TTY paths (`/dev/pts/0`, `/dev/ttys000`), login banners, server log hashes, and remote host labels/IDs (`fixture-host-N.example`, `host:fixture-N`) so no private data is written to git.
6. Writes `plugin/test/fixtures/rex/meta.json` and `plugin/test/fixtures/rex/cases/<id>.json`.

### 2. Record read-only probes only (no session creation)

```bash
cd plugin
node scripts/record-rex-fixtures.mjs
```

Records only read-only global probes (`version-flag`, `version-text`, `version-json`, `server-status`, `hosts-list`, `session-ls` with anonymized labels, and `error-missing-session`). Note that `api call ... block.event -` stdin support cannot be probed without `--allow-mutating`.

### 3. Check for upstream `rex` protocol drift (`--diff`)

```bash
cd plugin
node scripts/record-rex-fixtures.mjs --allow-mutating --diff
```

Re-records into a temporary directory, compares `meta.json` (ignoring `recordedAt`) and every `cases/*.json` against the checked-in golden files, prints a structured + line-level diff on any drift, and exits non-zero if drift is detected.

Use `--rex-bin /path/to/rex` to test against a specific `rex` build (e.g. on Linux host `de`), `--read-only --diff` to diff read-only global probes only, or `--out /tmp/rex-out` to write to a custom directory.

### 4. Verify replay tests after updating fixtures

```bash
cd plugin
npm run typecheck && npm run lint && npx vitest run test/rex-client.test.ts test/rex-fixtures.test.ts
```

Before committing updated golden fixtures, inspect `git diff plugin/test/fixtures/rex` and grep for usernames, hostnames, emails, or home paths to confirm clean scrubbing.

## Catalog of Recorded `rex` Invocations (33 Cases)

| Case ID | Mode | Command (`REX_AUTOSTART=0`) | Exercised Code Path |
| --- | --- | --- | --- |
| `version-flag` | read-only | `rex --version` | Verifies `--version` exit 2 on real `rex 1.0.1` |
| `version-text` | read-only | `rex version` | Human-readable CLI version output |
| `version-json` | read-only | `rex version --json` | `RexClient.rexStatus()` / `parseRexVersionJson()` |
| `server-status` | read-only | `rex --autostart=false server status --json` | `RexClient.rexStatus()` / `ping()` |
| `hosts-list` | read-only | `rex --autostart=false hosts list --json` | `rawListRemoteHosts()` / `parseRexHostsJson()` |
| `session-ls` | read-only / full | `rex --autostart=false ls --json` | `rawListSessionsFor()` |
| `error-missing-session` | read-only | `rex --autostart=false window ls -s session:pmx-fixture-nonexistent --json` | Missing session error handling |
| `workspace-create` | full | `rex --autostart=false new pmx-fixture-session --cwd <TMP_CWD> --json` | `createWorkspace()` |
| `window-ls` | full | `rex --autostart=false window ls -s session:fixture-s1 --json` | `rawListSessionLayoutFor()` / `rawListWindowsFor()` |
| `block-ls` | full | `rex --autostart=false block ls -s session:fixture-s1 --json` | `rawListSessionLayoutFor()` fallback |
| `block-call-process` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:fixture-b1 process` | `paneProcessInfo()` / `parseProcessPayload()` |
| `block-call-pwd` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:fixture-b1 pwd` | `blockCallPwd()` / `parseRexFileUrl()` |
| `block-call-title` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:fixture-b1 title` | `blockCallTitle()` |
| `block-call-program-status` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:fixture-b1 program_status` | `parseProgramStatusPayload()` / `mapRexProgramStatus()` |
| `block-call-program-resume-records` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:fixture-b1 program_resume_records` | `extractResumeArgvs()` |
| `send-text-stdin` | full | `rex --autostart=false send -s session:fixture-s1 -b block:fixture-b1` (stdin) | `sendText(..., bracketed=false)` / `startAgent(paneId)` |
| `send-key-enter` | full | `rex --autostart=false send-key -s session:fixture-s1 -b block:fixture-b1 enter` | `paneSendKeys()` / `agentPrompt()` |
| `send-key-mapped` | full | `rex --autostart=false send-key -s session:fixture-s1 -b block:fixture-b1 escape pageup delete ctrl+c` | `paneSendKeys()` + `mapRexKeyName()` |
| `send-key-dash-separator` | full | `rex --autostart=false send-key -s session:fixture-s1 -b block:fixture-b1 -- -` | `paneSendKeys()` `--` separator guard (commit `779ce86`) |
| `api-call-block-event-argv` | full | `rex --autostart=false api call -s session:fixture-s1 block.event <json>` | `callBlockEvent()` positional JSON (`<= 100 KiB`) |
| `api-call-block-event-stdin-probe` | full | `rex --autostart=false api call -s session:fixture-s1 block.event -` (stdin) | **Explicit stdin `-` support probe** (commits `876e5fa` / `779ce86`) |
| `api-call-block-event-stdin-large` | full (if stdin supported) | `rex --autostart=false api call -s session:fixture-s1 block.event -` (>100 KiB stdin) | `callBlockEvent()` large payload (`> REX_BLOCK_EVENT_ARGV_MAX_BYTES`) |
| `capture-text` | full | `rex --autostart=false capture -s session:fixture-s1 -b block:fixture-b1 --format=text --trim` | `readPane({ stripAnsi: true })` |
| `capture-vt` | full | `rex --autostart=false capture -s session:fixture-s1 -b block:fixture-b1 --format=vt --trim` | `readPane({ stripAnsi: false })` |
| `block-focus` | full | `rex --autostart=false block focus -s session:fixture-s1 block:fixture-b1` | `rexFocusArgs()` |
| `tab-create` | full | `rex --autostart=false window new -s session:fixture-s1 pmx-fixture-tab --cwd <TMP_CWD> --focus=false --json` | `createTab()` |
| `run-command` | full | `rex --autostart=false run -s session:fixture-s1 --cwd <TMP_CWD> --keep-open --focus=false --json -- sh -c 'echo pmx-run-ok'` | `startAgent()` new block |
| `events-stream` | full | `rex --autostart=false events --all --json` | `createRexObserver()` / `isRelevantRexEvent()` |
| `error-missing-block` | full | `rex --autostart=false block call -s session:fixture-s1 -b block:pmx-fixture-nonexistent process` | Missing block error handling |
| `error-unknown-api-method` | full | `rex --autostart=false api call -s session:fixture-s1 pmx.nonexistent.method {}` | Unknown API method error handling |
| `block-close` | full | `rex --autostart=false block close -s session:fixture-s1 block:fixture-b3` | `closePane()` |
| `window-close` | full | `rex --autostart=false window close -s session:fixture-s1 window:fixture-w2` | `closeTab()` |
| `workspace-close` | full | `rex --autostart=false kill session:fixture-s1` | `closeWorkspace()` + cleanup |

## Files in This Directory

- `README.md` — this guide
- `schema.json` — JSON Schema reference for `meta.json` and `cases/*.json`
- `replay.ts` — TypeScript fixture loader and `RexExecFn` replay adapter
- `meta.json` — recording metadata, `rex` version (`1.0.1`), and stdin / `--` probe verdicts
- `cases/*.json` — one normalized golden JSON file per `rex` invocation
