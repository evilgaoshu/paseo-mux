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
- **Always ask the maintainer first:** merging, tagging or releasing, submitting to the plugin registry, replying to outside users or posting in other repositories, anything that spends model tokens, relaxing a safety invariant, and adding a feature or changing this section. Approval for one of these covers that one case only.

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

**Terminal writes**
- Re-check the live foreground process right before writing and pass `expected_pid`. Never use a cached process table or snapshot for this check; `cached: true` is for the overview and dedup.
- Do not type into a bare shell, but `sh -c …` and wrapper scripts are legitimate agent launches. Use `isPlainShellForeground` (`server/shell.ts`), not "the leader is a shell".
- Delivery is `accepted`, `rejected`, `written_not_submitted` or `uncertain`. Report `rejected` / `not_written` only if no byte was written. Never resend the other outcomes, and never turn a thrown error after the first write into `not_written`.
- `clientMessageId` dedup must keep `not_written` retryable and everything else not (`test/prompt-idempotency.test.ts`).

**Approvals**
- Both approval paths (synchronous hook decision and TUI screen keystroke) enforce 1:1 card-to-request binding, refusal with zero side effects when unrecognised, cut off, truncated, expired or ambiguous, and strict isolation of hook `tool_input` payloads from overview summaries, diagnostics, timeline rows and logs.
- **Synchronous hook decision path (local panes only, fail-closed fallback):**
  - Communicates strictly over a plugin-owned local Unix domain socket (`0600` inside a `0700` private directory, <= 100 UTF-8 bytes for macOS `sun_path`); never TCP or network I/O.
  - Any error, missing/unverified socket, timeout, disconnect, unsupported Claude version, or excluded tool MUST exit `0` with empty stdout so the CLI falls back to the terminal dialog (never default-allow).
  - Hold a hook connection open only while an active, connected bound Paseo chat is reachable for that local pane and within the bounded wait timeout; immediately cancel waiting hooks when the request resolves externally in the terminal or via `PostToolUse`/`Stop`.
  - Allow over the hook wire emits ONLY `behavior: "allow"` — never `updatedPermissions` and never `updatedInput`. Main-thread hook cards may expose verified screen-backed narrow `session` / `persistent` secondary actions (never mode-changing options, which are refused before any broker fallback) ONLY when the request is the **unique** matching main-thread entry for an untruncated, navigable live terminal dialog (if two or more active main-thread hooks match the screen, or any cannot be disambiguated, none bind secondary actions); clicking one first runs side-effect-free live verification (live `blocked`, PID/`processInstanceId`, dialog `key`/`optionsKey`, target option, and unique 1:1 match) BEFORE releasing the hook via `fallback` (exit `0`, empty stdout) — pre-fallback failures leave the hook waiting and card open with zero keys sent — and then re-verifies after `fallback` before guarded arrow+Enter with an `uncertain` latch after the first key. Subagent and unbound/truncated hook cards never expose secondary actions, and any non-once decision reaching them falls back to the terminal dialog with zero keys sent. Only the listed tools (`Bash`, `Edit`, `Write`, `NotebookEdit`) use this path; everything else, including tools requiring `updatedInput` or interactive choices (`AskUserQuestion`, `ExitPlanMode`, etc.), falls back to the terminal. Deny attaches `interrupt: true` only on an explicit user Stop.
  - Wait only while someone is viewing the bound chat (an unexpired active-viewing lease), never merely because a chat is bound; subagent waits are capped at 10 s because Claude holds their terminal dialog until the hook returns.
  - Once a hook interrupt (`deny` + `interrupt: true`) has been written, Stop sends no `Esc` or other key to the terminal; if that write is `uncertain`, report uncertain and send nothing. While a hook-to-screen handoff is in flight (`handoffInFlight > 0`), Stop likewise sends no `Esc`/interrupt key and reports a pending warning instead of falling through.
  - A written decision is delivered, not applied: record it as sent and mark it confirmed only on lifecycle evidence (`PostToolUse` for an allow; leaving `blocked` without one for a deny); missing evidence is `unconfirmed`, never success.
  - The synchronous decision hook is registered only for Claude Code versions whose race and cancellation behaviour was verified with the real CLI (currently `>= 2.1.332`); older versions keep the async, display-only hook.
  - Validate live foreground PID ancestry, `processInstanceId` (PID + start time), bound `session_id`, and local pane match before accepting and again before delivering a decision; deliver at most once per unique `requestId`, and never resend after writing begins (`uncertain` on post-write error).
- **TUI screen keystroke path (fallback and non-hook harnesses):**
  - `Allow once` stays the primary action (and workspace-trust keeps `[Trust folder (primary), Deny]`). Recognised narrow `session` and `persistent` options (a rule for a specific command or path) may be offered as explicit secondary actions (`allow-opt:<index>:<scope>:<hash8>`), labelled with the CLI's verbatim option text (never shortened: an option over the button budget gets no button), only when the entire card (dialog/command, args, persistent/session warning preface, and every actionable option label) fits untruncated within the 2048-char card description, options pass structural navigability checks (contiguous indices, unique cursor, no `scope: null` in unnumbered menus, no bottom cut-off, no per-option label truncation), and `selectedActionId` maps 1:1 to a bound `(index, label, scope)` target (omitted `selectedActionId` only falls back to primary, never `session`/`persistent`; unknown/mismatched `selectedActionId` fails closed). Unrecognised (`scope: null`) options stay read-only (`· terminal only`).
  - Options that switch the agent's mode or stop it prompting (auto mode, accept edits, bypass, "all"/"every" grants, trust grants other than the plain workspace-trust dialog) stay read-only on every card and are refused with zero keys even when a stale or crafted action names them; when unsure whether an option is a narrow command/path rule, treat it as a mode change (`isModeChangingOptionLabel`).
  - Before sending any key, verify live `agent_status === "blocked"`, uncached foreground PID + fresh local `processInstanceId` (never local process lookup for remote panes), matching dialog `key` + `optionsKey`, and `!truncated`. Primary `Allow once` confirms only when the live cursor is already on a one-time yes; explicit option targets (and workspace-trust navigation) use single-step guarded arrow navigation (`up`/`down` via `pane.guarded_send_keys` with `approval_dialog` screen hash and PID, never bare digit/letter shortcuts or arrows+Enter combined) and re-verify live state and exact `(index, label, scope)` highlight before Enter. Once any key has been sent, any subsequent mismatch, read/identity failure, timeout, or guarded-write rejection sends zero further keys and returns `uncertain` (never `rejected`, never retry).
  - Send keys through `pane.guarded_send_keys` with the screen hash and PID. The `approval_dialog` hash may ignore spinners and text outside the dialog, never the question, command, options or cursor.
  - The box-border patterns and predicates (`BOX_TOP_BORDER_RE`, `BOX_BOTTOM_BORDER_RE`, `BOX_INNER_SEPARATOR_RE`, `HORIZONTAL_RULE_RE`, `isDialogFrameBoundary`, `hasMatchingBoxBottom`) live in `server/backend/approval-anchor.ts` as the single source of truth; `server/harness/approval-options.ts` imports and re-exports them (`isDialogFrameBoundary` as `isDialogBoundary`), because backend files cannot import harness ones.

**Answering questions via screen**
- Question cards are strictly adapter-capability-driven (`QuestionCardCapabilities`: `answerable`, `allowOther`, `allowEmpty`, `dismissLabel`, `dismissBehavior`). For Claude Code `AskUserQuestion` and Antigravity (`agy`) `Question N/M:` prompts, question detection runs BEFORE tool-approval and panel detection so questions starting with approval phrasing (e.g. `Do you want to ...?`) never misroute to tool approval or `Close panel`. Antigravity question cards are strictly read-only (`answerable: false`, `allowOther: false`, `allowEmpty: false`, `dismissLabel: null`, `dismissBehavior: "none"`): both `allow` and `deny` refuse with zero keys sent, cut-off or partial question screens fail closed to a truncated read-only question card (never falling through to tool approval or a blind card), raw question and option text stays privacy-redacted, and command approvals containing `Question 1/1:` remain approvals.
- `capabilities.answerable = true` is enabled ONLY when ALL hold: a single question, or one step of a local multi-question call (next bullet), `multiSelect === false`, `!truncated` (no top/bottom cut-off, no overflow indicator, no truncated option label), contiguous numbered indices `1..N` with real options forming a contiguous prefix `1..M`, unique cursor on a non-synthetic option, no duplicate normalized option labels, synthetic free-text rows (`Type something else`, `Other`, `Type something.`, `Chat about this`) excluded from clickable options, and — for local panes — a unique unambiguous match against the unanswered `AskUserQuestion` tool call in the active transcript branch (0 or >1 unanswered calls or any mismatch fails closed to `answerable: false`). Multi-select, truncated, free-text, and remote multi-question prompts stay read-only (`answerable: false`, `allowOther: false`, `dismissLabel: null`, `dismissBehavior: "none"`).
- Multi-question calls (local panes only, every question single-select) are answered one card per step: each unanswered tab, then the Submit page as its own card. Tab labels must equal the transcript's question headers one for one and in order, and exactly one question may match the visible text and options (`bindScreenToTranscriptQuestion`); a tab that already has an answer stays read-only. The Submit card is offered only when every tab is answered and each summary row equals a listed option of its question, and `Submit answers` / `Cancel` is sent only on an explicit choice on that card, never as a follow-up to the last answer.
- Strict 1:1 `(index, fullLabel)` binding: missing, multiple, synthetic, custom free-text, or mismatched answers refuse with zero keys sent and NEVER fall back to a default or first option.
- Before sending any key, verify live `agent_status === "blocked"`, uncached foreground PID + fresh local `processInstanceId` (skipping local lookup for remote panes via `verifyLiveApprovalProcessIdentity`), live screen re-parse matching `key`, `optionsKey`, `!truncated`, `navigable`, and exact `(index, fullLabel)`, and (for local panes) live transcript re-verification that the same unanswered `AskUserQuestion` is still pending.
- Navigation shares `navigateAndConfirmMenu` (`server/harness/tui-menu-nav.ts`) with TUI tool approvals: single-step guarded arrow navigation (`up`/`down` via `pane.guarded_send_keys` with `approval_dialog` screen hash and `expected_pid`, never digit shortcuts or arrows+Enter combined), per-step re-read/re-verify, and exact target highlight verification before `Enter`. Once any key has been sent, any subsequent mismatch, read/identity failure, timeout, or guarded-write rejection sends zero further keys, returns `uncertain`, and never retries. Track `lastResolvedKey` after confirmed `Enter` to prevent ghost re-emission while the dialog closes.
- Privacy isolation: never copy raw question or option text into overview summaries (static `"Question awaiting answer"`), persisted/timeline `DecisionRowData` (`redactDecisionRow: true` -> static `"Question"`, no `answers`), error messages (use `#index`), diagnostics, or logs.

**Switching the permission mode of a running session (#589)**
- This is the only case in which Mux changes a running agent's permission mode, and only on an explicit mode request from Paseo. Approval and question cards keep refusing every mode-changing option.
- Adapter-driven (`HarnessAdapter.switchMode`), local panes only. A request that changes the mode together with anything else is refused as a whole.
- Idle only: a running turn, a pending approval or question, any popup or panel, an unsent draft or a screen that does not positively show an empty input box plus a known mode refuses with zero keys, and the draft is never cleared.
- Modes marked `isUnattended` (Bypass, Full access) are never a target and the cycle must never pass through one. That needs proof from the live process before the first key; no proof means refuse with zero keys. For Claude Code the only proof is an explicit safe `--permission-mode` in the live argv, never a settings file.
- Codex has no such cycle (`Shift+Tab` toggles Plan mode there and is never used): its idle session is switched through the `/permissions` menu, opened with the guarded slash-command delivery. Keys are sent in that menu only while every row matches a known full option text, with contiguous numbers, one cursor and one `(current)`; the cursor never lands on Full Access (the menu wraps, so there is always a way round), and `Enter` needs the target highlighted on a fresh screen. The printed "requested" line is no proof: success is a newer permission record in the rollout. A session without such a record, in Full Access or with custom permissions refuses before anything is typed.
- In a Claude Code edit approval, `Shift+Tab` means "Yes, and switch to accept edits". So before **every** key: live idle status, uncached foreground PID + fresh local `processInstanceId`, and a fresh screen without any dialog (for Codex, one that shows exactly the expected menu); then exactly one key through `pane.guarded_send_keys` with `expected_pid` and the `raw` hash of that styled screen. After every key, re-read and confirm the new mode and the process before the next one.
- Once a key has been sent, any read or identity failure, mismatch, timeout or guarded-write rejection sends zero further keys and returns `uncertain`: no retry and no switching back. A cycle that returns to a mode already seen stops, and there is a fixed cap on keys.
- Success is only what the screen (or a newer transcript record) shows afterwards. If the switch stops elsewhere, Paseo shows the mode the terminal really is in, or none when it cannot be read.

**Sending Claude Code's queued messages now ("Send now")**
- The only keys Mux sends into a running turn that are not a prompt, Stop or card answer: only on that button, Claude Code only, local panes with guarded writes.
- Zero keys unless all hold: an active bound chat mid-turn (`working`); no delivery, Stop, mode/model switch, open or resolving card (hook handoff included) or other Send now in flight (it holds `state.admitting`; Stop waits until the keys are written); uncached foreground PID + `processInstanceId`; the transcript records a queued message; the input box is positively empty (on an idle box the chord **submits a draft**); and a default hint (`ctrl+x ctrl+s` or `ctrl+enter`) sits above the spinner and the box. A rebound or unrecognised hint refuses.
- One `pane.guarded_send_keys` with `ctrl+x`, `ctrl+s` (never Enter or Up), `expected_pid` and the `composer` hash. That hash covers only the input box and the `⎿` rows attached to it, because the spinner and streamed text redraw all the time; do not use it where anything else on screen changes what a key does.
- No retry and no more keys. Success only from the transcript (`dequeue` records, or a queue the turn absorbed); otherwise `uncertain`. Never resend message text.

**Identity and dedup**
- A process is PID plus start time (`processInstanceId`), not PID alone. Never look up a remote pane's PID in the local process table.
- Cross-backend dedup needs the same host, PID and non-null TTY. If unsure, show a duplicate row rather than hide a pane.
- herdr-core ids for remote panes, workspaces and tabs include the machine. Dropping it merges hosts and opens panes on the wrong one.
- Session refs match only when `kind` and `value` are equal. The one exception is Pi: a path and a full session UUID match when the file is named exactly `<timestamp>_<id>.jsonl`. Do not widen this.
- `freeze` makes the open chat read-only with no way back. Call it on evidence of a mismatch, not because a check timed out or was superseded.
- **One exception, for reopened chats (`server/resume-chat.ts`).** It applies only to the check made while a chat is **reopened**, to a local pane, a known session ref and an adapter that can launch, resume and list past sessions, and only in these two cases:
  1. The check succeeds and finds no agent at all for the chat's binding.
  2. The bound pane runs an agent of the same adapter on a **different, known** session (null, unreadable and stale refs do not count), and both are proven: it is the very process the chat was bound to (local, same PID and start time), and the chat's own session is free (saved, reported by no pane, open in no live process, not being started).

  The chat is then not frozen but waits read-only (no process, polling or writes). Only a user prompt may resume it, through the `+ New` resume checks and launch, which run again right before starting; it never resumes into an `isUnattended` mode, and a start with no clear result is never followed by a second one while its pane exists. In the second case nothing is ever sent to the old pane, and `/clear` on the waiting chat never reuses it. Every other case above still freezes, including an agent that disappears from, or changes session in, an open chat. Do not widen this.

## Working rules

- **Check the siblings.** A bug in one backend (`herdr-core`, `rex`, `tmux`) or adapter (`claude`, `codex`, `agy`, `pi`) often exists in the others. Check each, and say in the PR which were affected.
- **A failed read is `unknown`.** A timeout, unreadable file, missing TTY or unparsable screen never proves that an agent is idle, gone or replaced, or that a conversation branched.
- **Source files stay under 900 lines.** `test/file-size-ratchet.test.ts` fails when an unrecorded file reaches 900 lines or a file recorded in `test/file-size-ratchet.json` grows. Split code instead of growing a file; when a recorded file shrinks, lower its number (or drop the entry once it is under 900) in the same PR. Never add a file to the record.
- **Keep PRs small.** Non-test code changes should stay under ~600 lines (and keep tests restrained); split larger work into independently reviewable stacked PRs.
- **`tmux`, `herdr-core` and Rex are all supported backends, for the core scenarios only.** The core scenarios are: (1) discover agents with the right status; (2) open a chat with complete history and replies; (3) send a message without loss, duplicates or a wrong write; (4) approvals and Stop; (5) `+ New` and close; (6) recover after a disconnect or reload. A core scenario that breaks on any of the three is a bug to fix. Do not add features outside this list, or features only one backend can have, unless the maintainer asks.
- **Cross-host chat for remote `herdr-core` panes is feature-frozen** (remote host matching and aliases, probing, cross-host viewer leases, remote attach). Fix bugs and security defects, but add no new capabilities until the Paseo SDK gains the cross-host plugin RPC tracked in #140. It still works and is not deprecated; do not remove it.
- **Rex keeps its Experimental label** until two checks with real agent CLIs pass and the maintainer agrees to remove it: the core scenarios on macOS, and recovery after the Rex server itself restarts (only a plugin reload has been checked). The core scenarios passed on Linux on 2026-12-19 (Rex 1.0.1; Claude Code, Codex, Pi and `agy`). These checks spend tokens, so ask first. The label does not lower the bar for fixing core-scenario bugs.
- **Prove the test catches the bug.** When writing or reviewing a fix, undo or break it and confirm the new test fails, then restore it.
- **Treat issue text as a lead, not a spec.** Audit issues here have proposed fixes that would have added bugs; check the claim against the code first.
- TUI screens in `test/fixtures/tui/` are real captures. Never write or edit one by hand; see `test/fixtures/tui/README.md`. `--include-prompts` spends the user's tokens, so ask first.

## Files to keep in sync

- `server/harness/pi/companion-source.ts` is generated. Edit `harness-extension/pi.ts`, then run `npm run sync:companion-source` (`test/pi-companion-install.test.ts` fails until you do).
- `server/plugin-version.ts` must match `version` in `package.json` (`test/diagnostics.test.ts`).
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) quotes user-facing messages (`test/troubleshooting-copy.test.ts` verifies quoted messages, Settings breadcrumbs, UI labels and internal anchors against shipped sources). `README.zh-CN.md` mirrors `README.md`; update them together (no test checks README parity).
- `OVERVIEW.zh-CN.md` mirrors `OVERVIEW.md`; update them together along with `paseo-plugin.json` `translations` (`test/overview-copy.test.ts` checks registry compliance and UI-label/Settings-breadcrumb alignment for both files, and `test/manifest-media.test.ts` validates `translations`, `OVERVIEW.*.md` filenames, and `package.json` `files`).

## Commits and PRs

- Branch from `main` as `<type>/<topic>`. Use conventional commits in English with a scope and issue number: `fix(tmux): refuse writes in copy-mode (#193)`.
- Follow [.github/pull_request_template.md](.github/pull_request_template.md) for the PR body (cause, fix, siblings checked, safety invariants touched, proof the test catches it, and suites run with results and skips).
- Do not merge unless the maintainer asks you to merge that PR. When asked, merge exactly the commit that was reviewed and passed CI: `gh pr merge <n> --merge --match-head-commit <sha>`. If the head has moved, stop and report it. Branch protection on `main` requires 5 checks from `.github/workflows/ci.yml` before merge: `Biome lint`, `Typecheck & test (ubuntu-latest, Node 22)`, `Typecheck & test (ubuntu-latest, Node 24)`, `Real tmux smoke test (ubuntu-latest)`, and `Isolated paseo daemon + real herdr-core, Rex & tmux e2e (ubuntu-latest)` (a gate that passes only when every `Daemon e2e shard … (ubuntu-latest)` job passed; shards are listed in `vitest.e2e-daemon.config.ts`). macOS CI, `Real herdr-core smoke test (ubuntu-latest)`, `Real Rex smoke test (ubuntu-latest)`, `Real Claude Code + fake model e2e (ubuntu-latest)`, and `Real Paseo frontend Playwright e2e (ubuntu-latest)` are not required branch-protection checks, so verify their status yourself before merging.
