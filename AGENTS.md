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
| `test:e2e:daemon` | `paseo`, `tmux`; `herdr-core` and `rex` for their cases | yes |
| `test:e2e:frontend` | `paseo`, `tmux`, `herdr-core`, Playwright Chromium | yes |
| `test:e2e:fake-model` | `paseo`, `claude`, `tmux`, `herdr-core`, `rex`; the model is a local fake (no login, no tokens) | yes (Claude Code version pinned in `ci.yml`) |
| `test:e2e:real-cli` | `paseo`, `tmux`, the real agent CLIs | no (opt-in locally; also runs in non-blocking nightly `ci-nightly-compat.yml` `real-cli` job) |
| Release gate (`release-gate.yml`) | everything above, plus the real-CLI canary against the latest agent CLIs (`real-cli-canary.yml`, blocking) | no: runs on `v*` tags and on demand before a release; see [docs/RELEASING.md](docs/RELEASING.md) |

- The herdr-core, Rex and e2e suites **skip** when a tool is missing, and a skip is not a pass. `PASEO_MUX_E2E_REQUIRED=1` (set in CI) turns a skip into a failure.
- A PR that changes only `.md` files skips the smoke and e2e jobs in `ci.yml` (a skip that counts as passed); `lint`, `typecheck` and `test` still run. Pushes to `main` and the release gate always run everything.
- `.github/workflows/ci-macos.yml` (unit tests, the real tmux, Rex and herdr-core smokes and the daemon e2e, on arm64) is not a merge gate and only runs on PRs that touch certain paths. `npm audit` is advisory.
- Unit tests do not see how Paseo bundles the plugin. Run `test:e2e:daemon` after changing entry points, imports or registered components.

## Product scope and decisions

- **Who it is for:** an individual developer who runs coding agents in terminal panes on their own computer and continues the same sessions from Paseo, often on a phone. When two designs are equally safe, pick the one that serves this person.
- **Not a goal for now:** orchestrating many agents through Mux. Fix a core-scenario bug that an orchestrator reports, but do not build features for orchestration.
- **Current focus (since 2026-12-27):** reliability of the core scenarios (listed under [Working rules](#working-rules)) and making Mux easier to find, install and start using. New features are paused unless the maintainer asks for one. Single-question multi-select (#566), already offered to an outside contributor, is still welcome.
- **Priorities:** use the impact you confirmed in the code or on a real screen, not the label in the report.
  - P0: a write to the wrong place, an approval nobody gave, lost data or leaked private content. Stop other work.
  - P1: a core scenario fails in normal use and has no reasonable workaround. Fix before the next release.
  - P2: a core scenario fails only in an unusual case, or has a workaround. Schedule it; if it ships unfixed, list it under Known issues in the changelog.
  - P3: hardening, wording, tests and cleanup. Do it along with related work.
- **An agent asked to manage the project may, without asking:** triage and check issues, keep their labels and checklists current, write task prompts for other agents, and review PRs.
- **Any agent may merge a PR without asking** when it is not an important change and its CI passed (see [Commits and PRs](#commits-and-prs)). An important change is one that falls under the next point; when unsure, ask.
- **Always ask the maintainer first:** tagging or releasing, submitting to the plugin registry, replying to outside users or posting in other repositories, anything that spends model tokens, relaxing a safety invariant, and adding a feature or changing this section. Approval for one of these covers that one case only.

## Hard constraints

- **No network requests of its own.** The plugin talks to local backends, CLIs, the Pi companion socket and files on disk. Never call a vendor API, including for models or quota; running an agent CLI that may do so (`agy` quota refresh) needs an explicit user action. Enforced by `test/no-network.test.ts` (static scan of shipped sources; network modules, `fetch`, TCP `connect`; `node:net` only for Unix sockets in listed files) and, in unit tests, the runtime guard `test/setup-no-network.ts`. Neither sees subprocesses.
- **The core is agent-neutral.** `index.server.ts`, `server/*.ts` and `server/harness/{types,resolve,jsonl-tail,process-identity,tui-approvals,tui-approval-*,tui-menu-nav,tui-mode-cycle}.ts` (and the other neutral modules listed in `test/core-is-neutral.test.ts`) never import an adapter or contain an agent name in a string literal (only `server/uninstall-cleanup.ts` may). Agent-specific behaviour goes behind `HarnessAdapter` (`server/harness/types.ts`). Enforced by `test/core-is-neutral.test.ts`.
- **Backends stay separate.** `server/{backend,herdr-core,rex,tmux}/` never reach `server/harness/`, even transitively, and drivers never import each other. Same test.
- **Branch on `capabilities()`, not on the backend id or pane-id prefix,** when behaviour depends on what a backend can do (`terminalAttach`, `ansiScreenRead`, `guardedWrite`).
- **`shared/` is bundled for client and server:** no Node built-ins, no imports from `server/`. Enforced by `test/shared-bundle-purity.test.ts`.
- **Plugin code imports Paseo types from `@getpaseo/plugin` only.** Even a type-only import of `@getpaseo/client` passes typecheck and unit tests but breaks installs from git; only `test:e2e:daemon` catches it. Tests may use it.
- **Components registered with Paseo are plain functions,** never `React.memo`. Enforced by `test/client-contributions.test.ts`.
- **Persisted names need a migration.** Names written to users' machines (`shared/persisted-names.ts`), provider ids (`mux-*`), RPC names and settings ids are already installed somewhere. `test/persisted-names.test.ts` only checks that the copies agree.

## Safety invariants

Most regressions so far broke one of these. If a fix needs to relax one, stop and say so.

This is the short list. The exact conditions are in [docs/SAFETY-INVARIANTS.md](docs/SAFETY-INVARIANTS.md) and are just as binding. **Before you change or review a file in this table, read its section there,** and name the sections you read in the PR.

| Section | Read it before touching |
|---|---|
| [Approvals](docs/SAFETY-INVARIANTS.md#approvals) | `server/approvals*.ts`, `server/hook-decision-*.ts`, `server/hook-socket-path.mjs`, `server/hooks-*.mjs`, `server/harness/tui-approval*.ts`, `server/harness/approval-*.ts`, `server/harness/tui-menu-nav.ts`, `server/harness/claude/hook-*.ts`, `server/backend/approval-anchor.ts`, `server/backend/guarded-write.ts`, `server/prompt-interrupt.ts` |
| [Answering questions via screen](docs/SAFETY-INVARIANTS.md#answering-questions-via-screen) | `server/approvals*.ts`, `server/harness/tui-approvals.ts`, `server/harness/tui-menu-nav.ts`, `server/harness/claude/ask-user-question-*.ts`, `server/harness/agy/question-*.ts`, and question detection in `server/harness/*/adapter.ts` or `server/harness/*/panel-markers.ts` |
| [Switching the permission mode](docs/SAFETY-INVARIANTS.md#switching-the-permission-mode-of-a-running-session-589) | `server/config*.ts`, `server/harness/tui-mode-cycle.ts`, `server/harness/*/mode-switch.ts`, `server/harness/*/modes.ts`, `server/harness/prompt-guard*.ts` |
| [Send now](docs/SAFETY-INVARIANTS.md#sending-claude-codes-queued-messages-now-send-now) | `server/send-now.ts`, `server/harness/claude/send-queued-now.ts`, `server/harness/claude/queued-input.ts`, `server/backend/guarded-write.ts`, `server/backend/composer-region.ts` |
| [Identity and dedup](docs/SAFETY-INVARIANTS.md#identity-and-dedup) | `server/session-validation.ts`, `server/binding.ts`, `server/reset*.ts`, `server/origin-*.ts`, `server/*-pre-reset.ts`, `server/deferred-session-rebind.ts`, `server/resume-chat.ts`, `server/*-sessions.ts`, `server/restart.ts`, `server/backend/process-*.ts`, `server/backend/session-ref.ts`, `server/backend/composite*.ts`, `server/harness/session-ref-types.ts`, `server/harness/pi/session-path.ts`, `server/herdr-core/ids.ts`, and any call to `freeze` |

**Terminal writes** (complete; applies to every write)
- Re-check the live foreground process right before writing and pass `expected_pid`. Never use a cached process table or snapshot for this check; `cached: true` is for the overview and dedup.
- Do not type into a bare shell, but `sh -c …` and wrapper scripts are legitimate agent launches. Use `isPlainShellForeground` (`server/shell.ts`), not "the leader is a shell".
- Delivery is `accepted`, `rejected`, `written_not_submitted` or `uncertain`. Report `rejected` / `not_written` only if no byte was written. Never resend the other outcomes, and never turn a thrown error after the first write into `not_written`.
- `clientMessageId` dedup must keep `not_written` retryable and everything else not (`test/prompt-idempotency.test.ts`).

**Every key sent for a card, question or mode switch**
- Refuse with zero keys when the screen is unrecognised, cut off, truncated, expired or ambiguous. Never fall back to a default or first option (an approval answer that names no option means the primary action only, never `session` or `persistent`).
- Before the first key, verify from live reads: the expected agent status, the foreground PID and `processInstanceId`, and the expected screen (for a card, the same dialog, options and cursor). Then send single guarded steps (`pane.guarded_send_keys`) and re-read before each next key.
- After the first key, any mismatch, failed read, timeout or rejected write means zero further keys and `uncertain`. Never retry, never report `rejected`.
- A mode switch or "Send now" has succeeded only when the screen or transcript shows it, never because a key was sent.

**Approvals and questions**
- One card, one request, one exact option. A missing, stale or mismatched choice refuses.
- Any failure on the hook path exits `0` with empty stdout, so the terminal dialog decides. Never default-allow. The hook emits only `behavior: "allow"` or a deny, never `updatedPermissions` or `updatedInput`, over a private Unix socket.
- Cards never offer or send an option that changes the agent's mode or stops it prompting. When unsure, treat an option as one. The plain workspace-trust dialog is the one exception.
- A written decision is delivered, not applied; without evidence it is `unconfirmed`. Once a hook interrupt was written or a hook-to-screen handoff is in flight, Stop sends no key.
- Raw hook `tool_input`, question and option text never reach overview summaries, timeline rows, diagnostics, errors or logs.

**Modes and "Send now"**
- Mux changes a running agent's mode only on an explicit request from Paseo, on an idle local pane. A mode marked `isUnattended` is never a target and never passed through; where a key cycle could pass through one, no proof from the live process means zero keys.
- "Send now" sends one guarded chord, only on its button, and only when the input box is proven empty. Message text is never resent.

**Identity and dedup**
- A process is PID plus start time (`processInstanceId`). Never look up a remote pane's PID in the local process table, and never drop the machine from a remote id.
- Session refs match only when `kind` and `value` are equal (one exact Pi exception). If dedup is unsure, show a duplicate row rather than hide a pane.
- `/clear` and `/new` touch the old pane only while it is positively still that chat's own conversation; otherwise use a new pane and send the old one nothing (a bare idle shell stays reusable).
- `freeze` has no way back: call it on evidence of a mismatch, never because a check timed out or was superseded. Only a chat being **reopened** may wait instead, in the two cases the full rules list. Do not widen them.

## Working rules

- **Check the siblings.** A bug in one backend (`herdr-core`, `rex`, `tmux`) or adapter (`claude`, `codex`, `agy`, `pi`) often exists in the others. Check each, and say in the PR which were affected.
- **A failed read is `unknown`.** A timeout, unreadable file, missing TTY or unparsable screen never proves that an agent is idle, gone or replaced, or that a conversation branched.
- **Source files stay under 900 lines.** `test/file-size-ratchet.test.ts` fails when an unrecorded file reaches 900 lines or a file recorded in `test/file-size-ratchet.json` grows. Split code instead of growing a file; when a recorded file shrinks, lower its number (or drop the entry once it is under 900) in the same PR. Never add a file to the record.
- **Keep PRs small.** Non-test code changes should stay under ~600 lines (and keep tests restrained); split larger work into independently reviewable stacked PRs.
- **`tmux`, `herdr-core` and Rex are all supported backends, for the core scenarios only.** The core scenarios are: (1) discover agents with the right status; (2) open a chat with complete history and replies; (3) send a message without loss, duplicates or a wrong write; (4) approvals and Stop; (5) `+ New` and close; (6) recover after a disconnect or reload. A core scenario that breaks on any of the three is a bug to fix. Do not add features outside this list, or features only one backend can have, unless the maintainer asks.
- **A cross-host chat is a local chat on the other machine.** **Chat** on a remote `herdr-core` pane strips the machine prefix and opens the pane through that machine's own Paseo daemon (`client/ui/remote-open.ts`), so attachments, hooks, questions, mode switching and the rest work as for a local pane. The local daemon refuses to bind, import or launch a remote pane, and an old remote binding opens read-only. So new session or adapter features need no remote variant, and docs must not list them as missing on remote panes. Overview, close and notifications do handle remote panes: keep their remote checks, and never remove a guard just because it looks unreachable.
- **Cross-host chat for remote `herdr-core` panes is feature-frozen** (remote host matching and aliases, probing, cross-host viewer leases, remote attach). Fix bugs and security defects, but add no new capabilities until the Paseo SDK gains the cross-host plugin RPC tracked in #140. It still works and is not deprecated; do not remove it.
- **Rex keeps its Experimental label** until two checks with real agent CLIs pass and the maintainer agrees to remove it: the core scenarios on macOS, and recovery after the Rex server itself restarts (only a plugin reload has been checked). The core scenarios passed on Linux on 2026-12-19 (Rex 1.0.1; Claude Code, Codex, Pi and `agy`). These checks spend tokens, so ask first. The label does not lower the bar for fixing core-scenario bugs.
- **Prove the test catches the bug.** When writing or reviewing a fix, undo or break it and confirm the new test fails, then restore it.
- **Treat issue text as a lead, not a spec.** Audit issues here have proposed fixes that would have added bugs; check the claim against the code first.
- TUI screens in `test/fixtures/tui/` are real captures. Never write or edit one by hand; see `test/fixtures/tui/README.md`. `--include-prompts` spends the user's tokens, so ask first.

## Files to keep in sync

- This file stays under 20,000 bytes (`test/agents-md.test.ts`), because Codex cuts project instructions off at 32 KiB. Put new detail in `docs/`; new safety rules go into `docs/SAFETY-INVARIANTS.md`, with a line here only if they must be known before opening that file.
- `server/harness/pi/companion-source.ts` is generated. Edit `harness-extension/pi.ts`, then run `npm run sync:companion-source` (`test/pi-companion-install.test.ts` fails until you do).
- `server/plugin-version.ts` must match `version` in `package.json` (`test/diagnostics.test.ts`).
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) quotes user-facing messages (`test/troubleshooting-copy.test.ts` verifies quoted messages, Settings breadcrumbs, UI labels and internal anchors against shipped sources). `README.zh-CN.md` mirrors `README.md`; update them together (no test checks README parity).
- `OVERVIEW.zh-CN.md` mirrors `OVERVIEW.md`; update them together along with `paseo-plugin.json` `translations` (`test/overview-copy.test.ts` checks registry compliance and UI-label/Settings-breadcrumb alignment for both files, and `test/manifest-media.test.ts` validates `translations`, `OVERVIEW.*.md` filenames, and `package.json` `files`).

## Commits and PRs

- Branch from `main` as `<type>/<topic>`. Use conventional commits in English with a scope and issue number: `fix(tmux): refuse writes in copy-mode (#193)`.
- Follow [.github/pull_request_template.md](.github/pull_request_template.md) for the PR body (cause, fix, siblings checked, safety invariants touched, proof the test catches it, and suites run with results and skips).
- Merge a PR yourself once it is reviewed and its CI passed, unless it is an important change: those need the maintainer first (see [Product scope and decisions](#product-scope-and-decisions)). Merge exactly the commit that was reviewed and passed CI: `gh pr merge <n> --merge --match-head-commit <sha>`. If the head has moved, review the new commits and wait for their CI first. The ruleset on `main` decides which checks are required; list them with `gh api repos/evilgaoshu/paseo-mux/rules/branches/main --jq '.[] | select(.type=="required_status_checks") | .parameters.required_status_checks[].context'`. As of 2027-01-02 they are all lint, unit, smoke and e2e jobs of `ci.yml`, plus `Gitleaks`. macOS CI is not required, so check its result yourself before merging.
