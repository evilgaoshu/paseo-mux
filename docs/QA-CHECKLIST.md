# Manual QA Checklist

For maintainers. Run this manual end-to-end checklist at the end of each roadmap stage and before each release (see [RELEASING.md](RELEASING.md)). It complements the automated gates in [ARCHITECTURE.md](ARCHITECTURE.md#checks) by exercising live terminals, real agent CLIs, and Desktop + Mobile clients together.

> **Token-spend warning:** Every scenario and sub-step below is tagged `[Tokens: NO]` or `[Tokens: YES]`. Items tagged `[Tokens: YES]` send real prompts to live agent CLIs and **spend real model tokens** on your account. Confirm maintainer awareness and approval before running any `[Tokens: YES]` item. Keep prompts minimal (for example, `Reply with OK only.`) to minimize token usage.

## Pre-flight (`[Tokens: NO]`)

Complete these checks before starting the matrix:

- [ ] **Automated gates pass** on the candidate commit (run from `plugin/`): `npm run lint`, `npm run typecheck`, `npm test`, plus available local smokes (`npm run test:tmux-smoke`, `npm run test:herdr-core-smoke`, `npm run test:rex-smoke`, `npm run test:e2e:daemon`, `npm run test:e2e:frontend`).
- [ ] **Plugin installed & running**: verify `paseo plugin ls` lists `paseo-mux` from the candidate build and `paseo plugin logs paseo-mux` shows no uncaught errors or schema failures.
- [ ] **Health check**: open **Settings → Plugins → Mux** (or **Mux settings** in Command Center) → **Diagnostics** → **Health check → Run check** (`mux.diagnostics`). Confirm plugin, Paseo, and Node versions, expected backends connected, and no unexpected compatibility warnings.
- [ ] **Backends reachable as the daemon's user**:
  - `tmux`: `tmux ls` succeeds.
  - `herdr-core`: `hc` is running and its socket is reachable (configured via **herdr-core socket path** or `HC_SOCKET` / default XDG path).
  - `Rex`: `rex --autostart=false server status` succeeds (Mux is connect-only and never auto-starts Rex).
  - Confirm **Settings → Plugins → Mux → Backends → Backend mode** is set to `Auto (herdr-core + Rex (Experimental) + tmux)` (or switch temporarily to a single-backend mode when isolating a backend).
- [ ] **Optional Pi companion & Claude hooks**:
  - If testing Pi companion flows, check **Settings → Plugins → Mux → Pi input companion** shows `Installed and current` (else tap **Install** or **Update**, or run `node plugin/scripts/install-pi-companion.mjs`, then `/reload` Pi).
  - If testing Claude lifecycle hook flows, note whether optional hooks are installed (`node plugin/scripts/install-tmux-hooks.mjs --optional`; remove with `--uninstall` when testing the non-hook path).

---

## Risk-based Test Matrix

Do **not** run the full Cartesian product (`3 backends × 6 agent/pane types × 2 clients = 36` combinations). Instead, run the targeted combinations below; each row is chosen for a distinct capability seam (`capabilities()` in `plugin/server/backend/pane-backend.ts`), adapter transport, or safety invariant.

### Core required combinations (every stage end and every release)

| ID | Backend | Agent / Pane | Client | Risk & Rationale |
|---|---|---|---|---|
| **M1** | `tmux` | **Claude Code** (`claude`) | Desktop + Mobile | Primary TUI + ANSI capture (`ansiScreenRead: true`), paste → verify → Enter, `pane.guarded_send_keys` (`guardedWrite`), `terminalAttach: true`, scoped approval cards (`Allow once` / `Trust folder` / `Deny`), JSONL transcript tailing, optional Claude lifecycle hooks (`install-tmux-hooks.mjs --optional`), and Desktop ↔ Mobile **Finished** sync. |
| **M2** | `herdr-core` | **Codex** (`codex`) | Desktop | Plain-text `terminal.read` (`ansiScreenRead: false` — atomic `agent.prompt` / `terminal.send` delivery without post-paste ANSI verification, single-line drafts checked with one styled look), `terminalAttach: true` (`herdr-core attach`), Unix socket transport, rollout transcript tailing, and local OSC 7577 daemon-mode Codex session resolution (contrast with `tmux` requiring `codex --no-daemon` or launch via **+ New**). |
| **M3** | `tmux` | **Pi** (`pi`) | Desktop | Pi input companion Unix socket (`paseo-mux-pi-input.ts`: native `submit`, `steer` queue with **Queued (`N`)** pill, native `abort`, live **Model** / thinking controls) **and** degraded fallback when the companion is absent/unloaded (best-effort visible-screen draft check + `Esc` stop). |
| **M4** | `tmux` or `herdr-core` | **Plain shell** (`zsh` / `bash`) | Desktop | Bare-shell refusal safety invariant: listed under **Terminals** (not as a bindable agent), opens only as a Paseo terminal (`Terminal` / **Open in terminal**), offers no **Chat** / **Attach a chat** action, and Mux never types into a bare shell; also covers freeze-on-exit-to-shell safety (Scenario 8). |
| **M5** | `tmux` | **Claude Code** (`claude`) | Mobile | Compact viewport layout (default **Status** grouping vs Desktop's **Project** grouping, row tap + **⋯** sheet actions, no inline **Chat**/**Terminal** buttons), approval card readability on narrow screens, foreground-unlocked active-viewer lease (no 5-minute idle timeout), and cross-device **Finished** badge clearing. |

### Secondary / conditional combinations (every release, and at stage end when the touched area changes)

| ID | Backend | Agent / Pane | Client | Priority & Rationale |
|---|---|---|---|---|
| **M6** | `Rex` | **Claude Code** (`claude`) or **Codex** (`codex`) | Desktop | Lower-priority / secondary backend: exercises connect-only discovery (`--autostart=false`), VT capture (`ansiScreenRead: true`), block-based IDs (`rex:block:<uuid>`), paste → verify → Enter + `guardedWrite`, and **`terminalAttach: false`** (verifies **Terminal**, **Open in terminal**, and the composer **Terminal** pill are hidden while **⋯** exposes a copyable `rex` focus command). |
| **M7** | `tmux` or `herdr-core` | **Antigravity** (`agy`) | Desktop | Exercises `agy` TUI parsing, `agy` transcript tailing, approval cards, and explicit on-demand quota refresh (`/refresh-quota` or **Refresh Antigravity quota** in Command Center). Run whenever `plugin/server/harness/agy/` or `plugin/server/quota.ts` changes, and before every release. |
| **M8** | `tmux` or `herdr-core` | None (`omp`, `opencode`, `gemini`, or `aider`) | Desktop | CLIs without a chat adapter are ordinary terminals (`plugin/server/terminal-programs.ts`), and an old **Generic** chat opens read-only (`plugin/server/retired-provider.ts`). Run whenever agent detection or either file changes. |

> **Cross-backend dedup sanity check (`[Tokens: NO]`):** When both `herdr-core` and `tmux` (or `Rex` and `tmux`) see the same local process with a non-null TTY under **Backend mode** `Auto (herdr-core + Rex + tmux)`, confirm it appears once (preferring `herdr-core` > `Rex` > `tmux`) rather than duplicating, and confirm no pane silently disappears.

---

## Scenarios Overview

| # | Scenario | Token Spend | Primary Matrix Rows |
|---|---|---|---|
| 1 | Attach/bind to an already-running agent and load history | `[Tokens: NO]` *(or `[Tokens: YES]` if seeding turn-1 history)* | M1, M2, M3, M4, M6, M8 |
| 2 | Send a prompt/message & pre-send safety checks | **2a:** `[Tokens: NO]` / **2b:** `[Tokens: YES]` | M1, M2, M3, M4, M6 |
| 3 | Mid-turn steer | `[Tokens: YES]` | M1, M3 (optional M2) |
| 4 | Stop (interrupt) | `[Tokens: YES]` *(copy-mode sub-check: `[Tokens: NO]`)* | M1, M2, M3 |
| 5 | Approvals: `Allow once` / `Deny` / `Trust folder` (+ Stage 2d hook vs fallback note) | **5a:** `[Tokens: NO]` / **5b–5d:** `[Tokens: YES]` | M1, M5, M6 (optional M2, M7) |
| 6 | Open Live Terminal (`terminalAttach` backends vs `Rex`) | `[Tokens: NO]` | M1, M2, M4, M6 |
| 7 | Close terminal tab/view and verify underlying agent keeps running | `[Tokens: NO]` | M1, M2 |
| 8 | Chat freeze after foreground process is replaced | `[Tokens: NO]` | M1, M3, M4 |
| 9 | Finished badge cross-device sync (Desktop + Mobile) | `[Tokens: YES]` | M1 + M5 |

---

## Step-by-Step Scenarios

### Scenario 1 — Attach/bind to an already-running agent and load history

**Token spend:** `[Tokens: NO]` when attaching to an agent that already has prior turns in its transcript (or a plain shell). `[Tokens: YES]` only if you need to run 1 short turn in the terminal first to seed history.

**Steps:**
1. Outside Paseo (directly in `tmux`, `herdr-core`, or `Rex`), start an agent (e.g. `claude`, `codex --no-daemon` in `tmux` or standard `codex` in `herdr-core`/`Rex`, or `pi`) in a project directory and ensure it has at least one prior user/assistant exchange. Record its PID (`ps` / **⋯** sheet `Process` row).
2. Open the **Mux** screen in Paseo (sidebar **Mux** row or `Mod+Shift+M`).
3. Confirm the running agent appears under the expected project/backend section with the right harness icon and status (`Idle`).
4. Click the row (or **Chat** on Desktop, or **⋯ → Attach a chat**) to attach a Paseo chat to the live process.
5. *(Plain-shell safety check, M4)* Also locate a plain shell pane (`zsh`/`bash`), verify it appears under the **Terminals** status pill, and inspect its row actions and **⋯** sheet.
6. *(Optional, M8)* Start `omp`, `opencode`, `gemini`, or `aider` in a pane.

**Expected results:**
- [ ] No new agent process is spawned; the pane's PID and `processInstanceId` stay unchanged.
- [ ] The Paseo chat opens bound to the existing pane and replays prior conversation history (triggered via `mux.chat.ready`) without duplicating messages.
- [ ] For **Codex** started without `--no-daemon` in `tmux` (where OSC 7577 is unavailable), Mux displays the deterministic warning (`This terminal backend can't report Codex's session ID to Paseo…`); for `codex --no-daemon` (or standard `codex` in local `herdr-core` / default `Rex`), replies and history appear normally.
- [ ] For M8, the pane is a terminal row with its program name and **Terminal**, with no **Chat**, status, restart or approval controls.
- [ ] For a **plain shell** (M4), no **Chat** or **Attach a chat** action exists; only **Terminal** / **Open in terminal** (on `tmux`/`herdr-core`) is offered, and Mux never types into the shell.

---

### Scenario 2 — Send a prompt/message & pre-send safety checks

#### 2a. Pre-send safety refusals (`[Tokens: NO]`)

**Steps:**
1. *(Draft guard — all backends)* Open the live terminal of an idle Claude or Codex pane and type an unsent draft (e.g. `draft text`) **without** pressing Enter. From the bound Paseo chat, try sending `hello`.
2. Clear the terminal input box.
3. *(Lexical pre-check — all backends)* From the bound Paseo chat (Claude, Codex, or Antigravity), try sending `!pwd`, then try sending `check @foo`.
4. *(Note for `herdr-core`)* `herdr-core` `terminal.read` returns plain text (`ansiScreenRead: false`), so the style of single-line text is checked with one watch-only look. With `NO_COLOR` set for the agent, a plain prompt still goes out over a single-line draft. With Claude Code showing its grey suggestion after a reply, `/clear` and a plain prompt go through; with the same words typed by hand, both are refused.

**Expected results:**
- [ ] Step 1 refuses with zero bytes written to the terminal and shows `Terminal input already has a draft ("…"); clear or send it in the terminal before sending from Paseo.` The terminal still holds only `draft text`.
- [ ] Step 3 refuses both prompts before any bytes are written (`Prompt starts with "!", which switches …` and `Prompt ends with "@…", which can open …`). Nothing appears in the terminal.
- [ ] Zero model tokens were consumed.

#### 2b. Normal prompt delivery (`[Tokens: YES]`)

**Steps:**
1. Ensure the agent's terminal input box is clear and the agent is `Idle`.
2. From the Paseo chat composer, send a minimal prompt: `Reply with OK only.`
3. Observe both the Paseo chat timeline, the **Mux** overview row, and the underlying terminal pane.
4. Repeat on `tmux` (Claude — paste → verify → Enter), `herdr-core` (Codex — atomic `agent.prompt`), and `tmux` (Pi — companion UDS; optionally also test Pi degraded fallback without companion).

**Expected results:**
- [ ] The prompt is delivered once (never duplicated), the pane transitions to `Working`, and the assistant reply (`OK`) appears in the Paseo timeline once recorded.
- [ ] After the turn finishes, status settles back to `Idle` (or `Finished` if unseen).
- [ ] On `tmux` and `Rex`, pasted text is verified before `pane.guarded_send_keys` presses Enter; no stray characters or stuck text remain in the input box.
- [ ] On Pi with the companion installed, input goes over the companion socket without terminal typing artifacts; the **Model** composer pill reflects the live model/thinking setting.

---

### Scenario 3 — Mid-turn steer

**Token spend:** `[Tokens: YES]`

**Steps:**
1. From an open Paseo chat (M1 Claude on `tmux` and M3 Pi with companion on `tmux`), send a prompt that keeps the agent working for several seconds (e.g. `Count from 1 to 15 slowly, one line at a time, then wait for my next instruction.`).
2. While the agent status is `Working`, immediately send a short follow-up message from the Paseo composer (e.g. `Stop counting and just say STEERED.`).
3. Watch the composer pills, the terminal pane, and the chat timeline.

**Expected results:**
- [ ] The follow-up is accepted as a steer (not rejected with `Agent is already working`).
- [ ] On harnesses with a visible steer queue (such as Pi with companion), the **Queued (`1`)** composer pill (`MuxPendingSteersPill`) appears while queued and clears once the steer drains into the turn.
- [ ] The steered message appears in the timeline and is acted on by the agent without duplicate delivery.
- [ ] After the turn settles, the agent returns cleanly to `Idle`.

---

### Scenario 4 — Stop (interrupt)

**Token spend:** `[Tokens: YES]` *(optional copy-mode guard sub-check is `[Tokens: NO]`)*

**Steps:**
1. Start a longer turn in a bound Paseo chat (e.g. `Write a 200-word explanation of how tmux works.`).
2. While the agent is actively streaming (`Working`), click **Stop** in Paseo.
3. Observe the terminal pane and Paseo chat status.
4. *(Optional `tmux` copy-mode safety check, `[Tokens: NO]`)* In a `tmux` pane, enter copy-mode (`Ctrl-b [`) and trigger **Stop** from Paseo; then exit copy-mode (`q`).

**Expected results:**
- [ ] Paseo re-verifies the foreground process and sends **one** `Esc` (Claude/Codex/Antigravity, or Pi degraded fallback) or calls companion `abort` (Pi with companion).
- [ ] On Claude Code, a single `Esc` interrupts the turn without ever auto-resending a second `Esc` (Claude's rewind UI must **not** open).
- [ ] The agent stops its turn and remains running in its pane (same PID; chat does **not** freeze).
- [ ] If an agent ignores the interrupt and stays `Working`, Mux shows the `Interrupt has not ended the turn` warning rather than blindly resending `Esc`.
- [ ] In `tmux` copy-mode (step 4), Stop refuses without sending keys or corrupting copy-mode (`Interrupt could not be delivered…`).

---

### Scenario 5 — Approvals: `Allow once` / `Deny` / `Trust folder`

#### 5a. Workspace trust (`Trust folder` / `Deny`) (`[Tokens: NO]`)

**Steps:**
1. Create a fresh temporary directory not previously trusted by Claude (e.g. `mkdir -p /tmp/qa-trust-$(date +%s)`).
2. Start `claude` in that directory inside a `tmux` pane (and optionally a `Rex` block for M6) so Claude stops on its workspace-trust prompt.
3. Open the agent's chat from the **Mux** screen (verify the **Mux** screen shows `1 agent needs you` banner with **Open**, the **Needs you** status pill, and the sidebar `!` badge).
4. Inspect the approval card in Paseo, then test **Deny** once (confirming cancellation without trusting), or launch a second fresh folder to test **`Trust folder`**.

**Expected results:**
- [ ] The approval card displays the preface `This choice is saved for this folder and is not a one-time approval.` and the buttons **`Trust folder`** and **`Deny`** (never `Allow once`).
- [ ] Clicking **Deny** cancels without saving folder trust.
- [ ] Clicking **`Trust folder`** sends a guarded keystroke via `pane.guarded_send_keys` (pinned to screen hash + PID) and advances Claude to its input-ready prompt.

#### 5b. One-time tool approval (`Allow once` / `Deny`) (`[Tokens: YES]`)

**Steps:**
1. In an open Claude Code (M1, M5 Mobile, M6 Rex) or Codex (M2) chat where Bash/shell execution requires confirmation, send a harmless prompt that triggers a confirmation dialog: `Run the shell command: echo qa-allow-test`.
2. While blocked, verify the **Mux** overview (Desktop and Mobile) shows the `1 agent needs you` banner, **Needs you** status pill, and the warning `!` badge on the **Mux** sidebar row.
3. Open the chat and inspect the approval card (on Mobile M5, confirm the command, option list, and buttons are readable and not clipped).
4. Tap **`Allow once`**, verify the command executes (`qa-allow-test`) and the turn finishes.
5. Repeat with `Run the shell command: echo qa-deny-test` and tap **`Deny`**.

**Expected results:**
- [ ] The card shows the command/question and buttons **`Allow once`** and **`Deny`**. With the terminal cursor on the one-time yes, options that have a button are not listed again; any other option is listed under `Terminal only:`.
- [ ] **`Allow once`** confirms the highlighted one-time option via `pane.guarded_send_keys`, executes the command, and resolves the card.
- [ ] **`Deny`** rejects the tool call cleanly and clears the **Needs you** state.

#### 5c. Refusal & Deny-only safety guards (`[Tokens: YES]`)

**Steps:**
1. Trigger a confirmation dialog as in 5b.
2. In the live terminal, move the TUI selection cursor **off** the one-time yes option (e.g. press `Down` onto an "always allow" / session option) without submitting.
3. Back in Paseo, tap **`Allow once`**.
4. *(Cut-off / truncated / non-once check)* If you can produce a long command that overflows above the visible terminal height or exceeds the card preview budget (or a dialog with no one-time allow option), inspect the resulting card in Paseo.

**Expected results:**
- [ ] In step 3, Mux re-reads the screen before sending keys, sends **zero keys**, and reports a refusal (`Your decision was not sent` / `unsafe_selection` or `The request changed` / `dialog_changed`). The terminal dialog remains untouched for manual decision.
- [ ] When a dialog is cut off on screen, truncated to fit the card, unrecognised, or has no one-time / workspace-trust option, the card hides Allow and offers **`Deny`** only (prefaced with `Incomplete dialog: …`, `Truncated preview: …`, or `Answer this prompt in the terminal …`, omitting `(use Terminal from the chat input)` on `Rex`).

#### 5d. Claude Code hooks — current enrichment & Stage 2d dual-path requirement (`[Tokens: YES]`)

- **Current behavior (hook detail enrichment):** With optional Claude hooks installed (`node plugin/scripts/install-tmux-hooks.mjs --optional`) on a local pane and a `PermissionRequest` for `Bash` matching the live terminal dialog (`plugin/server/harness/claude/hook-approval-detail.ts`), verify the approval card displays the full sanitized command while preserving cut-off/truncated Allow refusal and overview privacy.
- **Stage 2d requirement (mandatory once Stage 2d — Claude `PermissionRequest` hook decision — merges):**
  - [ ] **Path A — Hook decision path:** With managed Claude `PermissionRequest` hooks installed and active on a local pane, exercise `Allow once` and `Deny` and verify decisions resolve via the hook decision path (not screen keystrokes), while stale/mismatched requests still fail closed.
  - [ ] **Path B — Screen keystroke fallback path:** With hooks uninstalled (`node plugin/scripts/install-tmux-hooks.mjs --uninstall`) or disabled (and on non-hook adapters such as Codex / Antigravity), exercise `Allow once`, `Deny`, and cursor-moved refusal and verify decisions still work cleanly via `pane.guarded_send_keys` pinned to screen hash + PID.

---

### Scenario 6 — Open Live Terminal (`terminalAttach` backends vs `Rex`)

**Token spend:** `[Tokens: NO]`

**Steps:**
1. On `tmux` (M1) and `herdr-core` (M2) — both declare `terminalAttach: true`:
   - From the **Mux** overview on Desktop, click the inline **Terminal** button on an agent row and on a plain-shell row (M4).
   - From **⋯** (`PaneSheet`), click **Open in terminal**.
   - From an open Mux chat, click the **Terminal** composer pill.
2. Type a harmless keystroke or command (e.g. `echo ok` in a plain shell, or scroll/inspect in an agent pane) to verify live PTY interactivity.
3. On `Rex` (M6) — declares `terminalAttach: false`:
   - Inspect the Rex pane row in **Mux**, its **⋯** sheet, and an open Rex Mux chat composer.

**Expected results:**
- [ ] On `tmux` and `herdr-core`, all three entry points open an interactive Paseo terminal attached to the exact pane (`tmux attach-session … ; select-pane` or `herdr-core attach …`).
- [ ] On `Rex`, the inline **Terminal** row button, **⋯ → Open in terminal**, and the composer **Terminal** pill are all **hidden**.
- [ ] On `Rex`, the **⋯** sheet displays the quoted `rex` focus command with a working **Copy** button.

---

### Scenario 7 — Close the terminal tab/view and verify the underlying agent keeps running

**Token spend:** `[Tokens: NO]`

**Steps:**
1. Start from an open Paseo terminal attached to a live `tmux` or `herdr-core` agent pane (from Scenario 6). Note the agent's PID from **⋯** (`Process` field) or `tmux list-panes` / `hc`.
2. Close the Paseo terminal tab/view (confirming Paseo's standard close-terminal warning, which stops only the attach client process).
3. Return to the **Mux** screen and the agent's Paseo chat, and also check directly in `tmux` / `herdr-core`.

**Expected results:**
- [ ] Closing the Paseo terminal only detaches the attach client (`tmux attach` / `herdr-core attach`).
- [ ] The underlying pane and agent process remain alive with the **exact same PID**.
- [ ] The agent remains listed in **Mux**, its Paseo chat stays active (not frozen, no error), and reopening **Terminal** re-attaches to the same running pane.

---

### Scenario 8 — Chat freeze after the foreground process is replaced

**Token spend:** `[Tokens: NO]`

**Steps:**
1. Open a live Mux chat bound to a running agent (e.g. M1 Claude on `tmux`, and optionally M3 Pi).
2. In the live terminal pane (outside Paseo or via **Terminal**), exit the agent back to the bare shell (e.g. `/exit` or `Ctrl-D`), or exit and start a different program in the same pane (e.g. `cat` or a fresh second agent instance with a new PID).
3. Wait one reconcile cycle (~2 s) or attempt to interact with the previously bound Paseo chat.
4. *(Contrast check — native session change)* In a second agent pane, run `/new` or `/resume` in the terminal while its Paseo chat is open.
5. *(Reopen after the pane moved on)* In a third agent pane whose session already has a message, `/clear` it from its Paseo chat (which archives that chat), then unarchive the old chat. Send nothing.

**Expected results:**
- [ ] When the agent exits to a bare shell or is replaced by another process/PID, the Paseo chat permanently freezes **read-only** and shows the warning notice `The bound agent was replaced` (`The foreground process is not the bound harness; input is disabled.` or `The foreground process identity changed; no input will be sent to the replacement.`).
- [ ] Zero bytes can be sent from the frozen chat to the bare shell or replacement process; prior chat history remains readable.
- [ ] A new agent in that pane needs a new chat: tap **Open current chat** in the frozen chat, or open it from the **Mux** screen (the old chat stays frozen). While the pane runs a bare shell or is closed, **Open current chat** is not shown.
- [ ] When `/new` or `/resume` changes the native session (step 4), the chat freezes read-only with `The native session changed`.
- [ ] The unarchived chat (step 5) says the agent moved to another conversation and that sending a message resumes this one in a new pane. Nothing starts and nothing is typed into the pane. An agent that still holds the old session open shows `The native session changed` instead.
- [ ] *(Negative check)* Transient backend hiccups must **not** freeze the chat — they show `Disconnected from …`, pause input with zero bytes written, and resume automatically when the backend responds.

---

### Scenario 9 — Finished badge cross-device sync (Desktop + Mobile)

**Token spend:** `[Tokens: YES]`

**Steps:**
1. Connect both a **Desktop** Paseo client and a **Mobile** Paseo client to the **same** Paseo daemon (M1 + M5).
2. On **Desktop**, open the **Mux** screen (do **not** keep the target agent's chat open). On **Mobile**, also keep the **Mux** screen open.
3. Trigger a short turn on a bound agent (either start a quick prompt like `Reply with DONE in 3 seconds.` and immediately switch away to the **Mux** screen before it completes, or type a prompt directly in the agent's terminal).
4. Wait for the turn to finish while neither Desktop nor Mobile is viewing the chat.
5. Inspect both **Desktop** and **Mobile** **Mux** screens and sidebars.
6. On **Mobile**, tap the agent row to open its chat (acquiring an active-viewer lease via `mux.pane.viewing` / `mux.pane.seen`), while keeping **Desktop** on the **Mux** screen (do not manually click Refresh on Desktop).
7. Repeat steps 3–6 in the opposite direction: let a turn finish unseen, then open the chat on **Desktop** while watching **Mobile**.
8. *(Active-viewer suppression check)* Keep the chat open and focused on **Desktop** (or foreground & unlocked on **Mobile**), send `Reply with OK only.`, and watch what happens when it completes.

**Expected results:**
- [ ] After step 4, **both** Desktop and Mobile show:
  - the green unseen dot on the pane row,
  - an incremented **Finished** status pill count, and
  - the green `✓` count badge on the **Mux** sidebar row (persisted in `${XDG_STATE_HOME:-~/.local/state}/paseo-mux/finished-unseen.json`).
- [ ] After step 6 (opening the chat on Mobile), the green dot, **Finished** chip count, and sidebar `✓` badge clear on **both** Mobile and Desktop automatically.
- [ ] After step 7 (opening the chat on Desktop), they clear on **both** Desktop and Mobile automatically.
- [ ] In step 8 (viewing while focused/active), **no** unseen green dot or **Finished** badge is raised when the turn finishes.
- [ ] *(Platform attention nuance)* Unfocusing the Desktop window (or leaving it idle without input for 5 minutes) releases the Desktop viewer lease so subsequent turns mark **Finished**; on Mobile there is no idle timeout while Paseo stays in the foreground with the screen unlocked.

---

## Recording Failures & Sign-off

If any item fails, stop and collect before filing an issue or blocking the release:

1. **Settings → Plugins → Mux → Diagnostics → Bug report info → Copy diagnostics** (redacted JSON report; review before posting).
2. `paseo plugin logs paseo-mux` and the relevant section of `$PASEO_HOME/daemon.log`.
3. The matrix ID (`M1`–`M8`), scenario number, Paseo version, backend version, agent CLI version, and exact error/notice text (cross-check against [TROUBLESHOOTING.md](TROUBLESHOOTING.md)).

### Sign-off template (copy into stage/release notes)

```markdown
Manual QA sign-off (docs/QA-CHECKLIST.md):
- Commit / version: <sha> / v<version>
- Environments: Paseo <ver>, Node <ver>, tmux <ver>, herdr-core <ver>, Rex <ver>
- Matrix rows executed: M1, M2, M3, M4, M5 [, M6, M7, M8]
- Token-spending scenarios approved & run: 2b, 3, 4, 5b–5d, 9 (Y/N)
- Result: PASS / FAIL (notes: ...)
```
