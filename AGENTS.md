# AGENTS.md

paseo-mux is a Paseo plugin that shows Claude Code, Codex, Antigravity (`agy`) and Pi sessions running in herdr-core, Rex and tmux panes as Paseo chats. It types into live terminals, so a wrong write can run a command in someone's shell or approve something they did not.

All code, tests and `package.json` are under `plugin/`; run every npm command there. Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing `server/`: it has the module map, turn lifecycle and delivery codes. For incident triage and debugging decision trees, see [docs/RUNBOOK.md](docs/RUNBOOK.md). Paths below are relative to `plugin/`, except `docs/`, `.github/` and `README*`.

## Commands

```bash
npm ci
npm run lint          # fails on warnings and errors (--error-on-warnings)
npm run typecheck     # server and client tsconfigs
npm test              # unit tests (test/*.test.ts)
npx vitest run test/turns.test.ts -t "part of a test name"
```

| Suite | Needs | In PR CI |
|---|---|---|
| `lint`, `typecheck`, `test` | Node only | yes (typecheck and test on Node 22 and 24) |
| `test:tmux-smoke` | `tmux` | yes |
| `test:herdr-core-smoke` | `herdr-core` | yes |
| `test:rex-smoke` | Superlogical `rex` | yes |
| `test:e2e:daemon` | `paseo`, `tmux`; `herdr-core` for its cases | yes |
| `test:e2e:frontend` | `paseo`, `tmux`, `herdr-core`, Playwright Chromium | yes |
| `test:e2e:real-cli` | `paseo`, `tmux`, the real agent CLIs | no (opt-in locally; also runs in non-blocking nightly `ci-nightly-compat.yml` `real-cli` job) |
| Release gate (`release-gate.yml`) | everything above, plus the real-CLI canary against the latest agent CLIs (`real-cli-canary.yml`, blocking) | no: runs on `v*` tags and on demand before a release; see [docs/RELEASING.md](docs/RELEASING.md) |

- The herdr-core, Rex and e2e suites **skip** when a tool is missing, and a skip is not a pass. `PASEO_MUX_E2E_REQUIRED=1` (set in CI) turns a skip into a failure.
- `.github/workflows/ci-macos.yml` (unit tests, the real tmux, Rex and herdr-core smokes and the daemon e2e, on arm64) is not a merge gate and only runs on PRs that touch certain paths. `npm audit` is advisory.
- Unit tests do not see how Paseo bundles the plugin. Run `test:e2e:daemon` after changing entry points, imports or registered components.

## Hard constraints

- **No network requests of its own.** The plugin talks to local backends, CLIs, the Pi companion socket and files on disk. Never call a vendor API, including for models or quota; running an agent CLI that may do so (`agy` quota refresh) needs an explicit user action. Enforced by `test/no-network.test.ts` (static scan of shipped sources; network modules, `fetch`, TCP `connect`; `node:net` only for Unix sockets in listed files) and, in unit tests, the runtime guard `test/setup-no-network.ts`. Neither sees subprocesses.
- **The core is agent-neutral.** `index.server.ts`, `server/*.ts` and `server/harness/{types,resolve,jsonl-tail,process-identity,tui-approvals}.ts` never import an adapter or contain an agent name in a string literal (only `server/uninstall-cleanup.ts` may). Agent-specific behaviour goes behind `HarnessAdapter` (`server/harness/types.ts`). Enforced by `test/core-is-neutral.test.ts`.
- **Backends stay separate.** `server/{backend,herdr-core,rex,tmux}/` never reach `server/harness/`, even transitively, and drivers never import each other. Same test.
- **Branch on `capabilities()`, not on the backend id or pane-id prefix,** when behaviour depends on what a backend can do (`terminalAttach`, `ansiScreenRead`, `guardedWrite`).
- **`shared/` is bundled for client and server:** no Node built-ins, no imports from `server/`. Enforced by `test/shared-bundle-purity.test.ts`.
- **Plugin code imports Paseo types from `@getpaseo/plugin` only.** Even a type-only import of `@getpaseo/client` passes typecheck and unit tests but breaks installs from git; only `test:e2e:daemon` catches it. Tests may use it.
- **Components registered with Paseo are plain functions,** never `React.memo`. Enforced by `test/client-contributions.test.ts`.
- **Persisted names need a migration.** Names written to users' machines (`shared/persisted-names.ts`), provider ids (`mux-*`), RPC names and settings ids are already installed somewhere. `test/persisted-names.test.ts` only checks that the copies agree.

## Safety invariants

Most regressions so far broke one of these. If a fix needs to relax one, stop and say so.

**Terminal writes**
- Re-check the live foreground process right before writing and pass `expected_pid`. Never use a cached process table or snapshot for this check; `cached: true` is for the overview and dedup.
- Do not type into a bare shell, but `sh -c …` and wrapper scripts are legitimate agent launches. Use `isPlainShellForeground` (`server/shell.ts`), not "the leader is a shell".
- Delivery is `accepted`, `rejected`, `written_not_submitted` or `uncertain`. Report `rejected` / `not_written` only if no byte was written. Never resend the other outcomes, and never turn a thrown error after the first write into `not_written`.
- `clientMessageId` dedup must keep `not_written` retryable and everything else not (`test/prompt-idempotency.test.ts`).

**Approvals**
- Allow sends keys only when the live dialog is the one on the card and the cursor is on a one-time yes; the workspace-trust answer is the one exception. Anything unrecognised, cut off or ambiguous refuses with zero keys sent.
- Send keys through `pane.guarded_send_keys` with the screen hash and PID. The `approval_dialog` hash may ignore spinners and text outside the dialog, never the question, command, options or cursor.
- The box-border patterns and predicates (`BOX_TOP_BORDER_RE`, `BOX_BOTTOM_BORDER_RE`, `BOX_INNER_SEPARATOR_RE`, `HORIZONTAL_RULE_RE`, `isDialogFrameBoundary`, `hasMatchingBoxBottom`) live in `server/backend/approval-anchor.ts` as the single source of truth; `server/harness/approval-options.ts` imports and re-exports them (`isDialogFrameBoundary` as `isDialogBoundary`), because backend files cannot import harness ones.

**Identity and dedup**
- A process is PID plus start time (`processInstanceId`), not PID alone. Never look up a remote pane's PID in the local process table.
- Cross-backend dedup needs the same host, PID and non-null TTY. If unsure, show a duplicate row rather than hide a pane.
- herdr-core ids for remote panes, workspaces and tabs include the machine. Dropping it merges hosts and opens panes on the wrong one.
- `freeze` makes the open chat read-only with no way back. Call it on evidence of a mismatch, not because a check timed out or was superseded.

## Working rules

- **Check the siblings.** A bug in one backend (`herdr-core`, `rex`, `tmux`) or adapter (`claude`, `codex`, `agy`, `pi`, `generic`) often exists in the others. Check each, and say in the PR which were affected.
- **A failed read is `unknown`.** A timeout, unreadable file, missing TTY or unparsable screen never proves that an agent is idle, gone or replaced, or that a conversation branched.
- **Source files stay under 900 lines.** `test/file-size-ratchet.test.ts` fails when an unrecorded file reaches 900 lines or a file recorded in `test/file-size-ratchet.json` grows. Split code instead of growing a file; when a recorded file shrinks, lower its number (or drop the entry once it is under 900) in the same PR. Never add a file to the record.
- **Prove the test catches the bug.** When writing or reviewing a fix, undo or break it and confirm the new test fails, then restore it.
- **Treat issue text as a lead, not a spec.** Audit issues here have proposed fixes that would have added bugs; check the claim against the code first.
- TUI screens in `test/fixtures/tui/` are real captures. Never write or edit one by hand; see `test/fixtures/tui/README.md`. `--include-prompts` spends the user's tokens, so ask first.

## Files to keep in sync

- `server/harness/pi/companion-source.ts` is generated. Edit `harness-extension/pi.ts`, then run `npm run sync:companion-source` (`test/pi-companion-install.test.ts` fails until you do).
- `server/plugin-version.ts` must match `version` in `package.json` (`test/diagnostics.test.ts`).
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) quotes user-facing messages (`test/troubleshooting-copy.test.ts` verifies quoted messages, Settings breadcrumbs, UI labels and internal anchors against shipped sources). `README.zh-CN.md` mirrors `README.md`; update them together (no test checks README parity).

## Commits and PRs

- Branch from `main` as `<type>/<topic>`. Use conventional commits in English with a scope and issue number: `fix(tmux): refuse writes in copy-mode (#193)`.
- Follow [.github/pull_request_template.md](.github/pull_request_template.md) for the PR body (cause, fix, siblings checked, safety invariants touched, proof the test catches it, and suites run with results and skips).
- Do not merge unless the maintainer asks you to merge that PR. When asked, merge exactly the commit that was reviewed and passed CI: `gh pr merge <n> --merge --match-head-commit <sha>`. If the head has moved, stop and report it. GitHub requires no checks on `main`, so it will let you merge with red or pending CI: check it yourself.
