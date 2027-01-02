# Real Paseo Frontend Playwright E2E (`npm run test:e2e:frontend`)

Runs the real Paseo Web frontend in headless Chromium via Playwright against an isolated `paseo daemon`, real isolated `tmux`, and real isolated `herdr-core`, with the `paseo-mux` plugin compiled and loaded from a staged copy (without `node_modules`).

## How It Works

`@getpaseo/cli` depends on `@getpaseo/server` at the exact same version, which bundles Paseo's pre-built Expo Web UI (`dist/server/web-ui/`, or `Paseo.app/Contents/Resources/app-dist/` on macOS desktop installs). Starting an isolated daemon with:

- `PASEO_WEB_UI_ENABLED=true`
- `PASEO_LISTEN=127.0.0.1:<ephemeral-port>`
- `PASEO_RELAY_ENABLED=false`

makes the daemon serve the real Paseo Web UI over HTTP and automatically inject `window.__PASEO_INITIAL_DAEMON_CONNECTION__` so the browser connects directly over TCP WebSocket with zero Electron IPC, pairing, or relay dependencies. This works identically on both **local macOS** and **Linux CI (`ubuntu-latest`)**.

## Running Locally

```bash
cd plugin
npx playwright install chromium   # one-time if no local Chromium/Chrome is installed
npm run test:e2e:frontend
```

Locally the suite skips cleanly if `paseo`, `tmux`, `herdr-core`, or Chromium is absent. Set `PASEO_MUX_E2E_REQUIRED=1` (as in CI) to turn any missing prerequisite into an explicit failure.

### Environment Overrides

| Variable | Default | Purpose |
|---|---|---|
| `PASEO_MUX_E2E_REQUIRED` | unset (`0`) | When `1`, fail instead of skipping if prerequisites are missing. |
| `PASEO_MUX_E2E_PASEO_BIN` | `paseo` | Path to a specific `paseo` CLI binary (e.g. a pinned `@getpaseo/cli@0.21.1` install). |
| `PASEO_WEB_UI_DIST_DIR` | daemon bundled | Override Paseo's Web UI `dist` directory (e.g. a pinned snapshot or `/Applications/Paseo.app/Contents/Resources/app-dist`). |
| `PASEO_MUX_E2E_PASEO_VERSION` | `UPSTREAM_BASELINES.paseo.version` (`plugin/server/compat.ts`, currently `0.21.1`) | Expected baseline Paseo version for drift detection. |
| `PASEO_MUX_E2E_STRICT_VERSION` | unset (`0`) | When `1` (set in CI), fail fast on version mismatch instead of warning. |
| `PASEO_MUX_E2E_CHROME_BIN` | auto-detected | Explicit Chromium/Chrome executable path. |
| `PASEO_MUX_E2E_HC_BIN` | `herdr-core` / `~/.local/bin/herdr-core` | Explicit `herdr-core` binary path. |
| `PASEO_MUX_E2E_SCREENSHOT_DIR` | `plugin/test-results/e2e-frontend-screenshots` | Output directory for review screenshots (non-gating artifacts). |

## Version Alignment & Drift Strategy

- **CI (`e2e-frontend` job in `.github/workflows/ci.yml`)** installs the pinned `@getpaseo/cli` version from `plugin/server/compat.ts` (`UPSTREAM_BASELINES.paseo.version`, read via `scripts/read-compat.mjs`) with `PASEO_MUX_E2E_STRICT_VERSION=1`. Because `@getpaseo/cli` pins `@getpaseo/server` at the exact same version (which bundles the matching `web-ui/`), daemon and frontend versions stay locked together with zero drift from desktop auto-updates.
- **Local macOS** often runs a newer auto-updated `Paseo.app` (e.g. `0.22.0`). The suite prints a clear warning on mismatch and continues unless `PASEO_MUX_E2E_STRICT_VERSION=1` is set.

## Isolation & Zero-Token Guarantees

- **Zero LLM tokens**: agent panes run POSIX process stubs (`exec -a agy|pi|claude /bin/sleep 300`), sanitized cold-start model fixtures, and Stage 2.1 recorded TUI frames (`test/fixtures/tui/claude/trust-prompt-allow.00-initial.screen.txt`).
- **Strict isolation**: every state path (`PASEO_HOME`, `HOME`, `XDG_*`, `TMUX_TMPDIR`, `HC_SOCKET`) lives inside one short `/tmp/pmx-fe-*` sandbox directory; `SHELL=/bin/sh` avoids spawning host zsh daemons (e.g. `gitstatusd`); `rexBin` points to an absent sandbox path so `/Applications/Rex.app` never spawns host Rex servers; Playwright hard-blocks `:6767` on both HTTP and WebSocket.
- **Strict teardown**: `afterAll` closes Chromium and the daemon client, terminates the daemon process group, kills the sandbox `tmux` and `herdr-core` servers, removes `/tmp/pmx-fe-*`, and fails if any sandbox directory or process survives.

## Coverage & Historical Bug Mapping

Gating assertions rely strictly on DOM state and `boundingBox()` geometry across both `1280×800` desktop and `390×844` mobile viewports (screenshots are review artifacts only, uploaded in CI):

1. **Workspace `Terminal` focus (PR #175, updated #263)**: on a workspace with an existing mounted chat tab, clicking `Terminal` switches the active tab to `workspace-tab-terminal_*` (`aria-selected="true"`) and renders a visible `.xterm` terminal.
2. **Composer `/sw` & `hello /sw` autocomplete (PR #169)**: typing `/sw` at start-of-line and `hello /sw` mid-line in a bound `mux-agy` chat both surface `/swarm` (`kind: "skill"`).
   Text typed in the composer of a `mux-claude` chat, with a skill picked from the `/` menu, two spaces, quotes, markup, non-ASCII and a line break, reaches the pane unchanged. The input is found through `test/e2e-frontend/composer.ts` (a `textarea` up to Paseo 0.22, a rich-text editor from 0.23).
3. **`+ New` Backend selector, inline `×` close, & cold-start model/thinking selectors (PR #166, PR #167, PR #178)**:
   - Selecting an existing workspace in `+ New` keeps the `Backend` option (`Auto` / `herdr-core` / `tmux`) available and switchable.
   - The primary button and its summary are pinned: inside the viewport without scrolling, and the body scrolls to the last option above them.
   - Row overflow `···` opens `PaneSheet`, where `Close pane` exposes the inline confirmation and linked-chat archive checkbox (no inline `×` on the row).
   - `Claude Code (Mux)`, `Codex (Mux)`, and `Antigravity (Mux)` all render non-empty models with thinking levels.
4. **`390×844` mobile viewport sheet geometry & banner hygiene (PR #177, PR #182)**:
   - `PaneSheet` action buttons span the sheet container width (`width >= 390 - 64`), labels stay centered without overflow or right-drift, and document `scrollWidth <= 390`.
   - On a local Pi pane without companion installed, at most one companion/fallback notice renders on the same sheet (no duplicate warning banners).
5. **Mobile touch viewports (`iPhone 15 Pro` 393×852 + `Pixel 7` 412×915, `hasTouch: true, isMobile: true`, Issue #192 — `test/frontend-e2e-mobile.integration.ts`)**:
   - Overview `Needs you` banner, single-row `Status` filter chip row (`FilterSheet` for `Host` + `Backend`), header actions, and compact row `⋯` buttons stay within viewport with zero horizontal overflow (`scrollWidth <= viewportWidth`).
   - `BackendsSheet`, `NewSheet` (primary button pinned inside the viewport without scrolling, last option reachable above it), and `PaneSheet` (including in-sheet `Close pane` confirmation; compact rows hide inline `×` and move close confirmation into `PaneSheet`) fit within mobile screen height.
   - Chat approval card (`[Trust folder]` / `[Deny]` on workspace-trust prompts, including `360px`-width non-truncation checks) and Composer `Mux` + `Queued (1)` pills (driven via deterministic zero-token `fake-claude.cjs` held turn + steer) are clickable on narrow viewports without overflow.
   - A double tap on `Close pane`, stacked under `Restart agent`, lands on the confirming button that takes its place, and closes nothing (a disposable pane; no `mux.pane.close` RPC).
   - Touch scrolling and mobile `Refresh` toolbar button dispatch fresh `mux.overview` WebSocket RPCs and reflect live pane changes. (Note: `react-native-web` stubs `RefreshControl` as a plain `<View>` discarding `onRefresh`, so native pull-to-refresh only runs on iOS `UIRefreshControl` / Android `SwipeRefreshLayout`; RN-level `RefreshControl.props.onRefresh` wiring is unit-tested in `test/client-overview.test.ts`.)
6. **Desktop (`1440×900`) + Mobile (`393×852`, touch) dual-context concurrent sync (Issue #192 — `test/frontend-e2e-mobile.integration.ts`)**:
   - **Live approval sync**: Mobile taps `[Trust folder]` on a live PTY-replayed `trust-prompt-allow` approval prompt -> real tmux pane receives `Down` + `Enter` and advances to idle -> BOTH Mobile and Desktop clear the live approval card and sidebar blocked badge in real time.
   - **`Finished` unread green dot bidirectional sync**: Background turn completion surfaces `mux-unseen-dot` on BOTH Desktop and Mobile Overviews -> Mobile taps to view -> Desktop's green dot clears in real time; reverse direction (`Desktop` clicks to view -> `Mobile` clears in real time) verified on a second background turn.
7. **Review screenshots**: captures Desktop (`1280`, `1440`) and Mobile (`390`, `393`, `412`) views of Overview, sheets (`NewSheet`, `PaneSheet`, `BackendsSheet`), plugin approval, TUI approval card, `Queued (1)` popover, and dual-context `Finished` sync (<= 20 PNGs total).
