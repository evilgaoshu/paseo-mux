# Releasing

For maintainers. Users install from the [Paseo plugin registry](https://paseo.sh/plugins/evilgaoshu/paseo-mux) (`paseo plugin install evilgaoshu/paseo-mux`), which pins a reviewed commit, or from git (`paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v<version>`), so a release is a version bump on `main` plus a `v<version>` tag that passed the release gate.

## What the release gate checks

`.github/workflows/release-gate.yml` runs on every `v*` tag push and on demand (`workflow_dispatch`). Every job must pass; nothing in it is `continue-on-error`.

| Job | What |
|---|---|
| Version check | `plugin/package.json` `version` equals `PLUGIN_VERSION` in `plugin/server/plugin-version.ts`; on a tag push, the tag is `v<version>` (`.github/scripts/check-release-version.mjs`) |
| CI | all of `ci.yml`: lint, typecheck and unit tests on Node 22 and 24, the tmux, herdr-core and Rex smokes, the daemon and frontend e2e, the advisory audit |
| CI (macOS) | all of `ci-macos.yml` (arm64) |
| Real-CLI canary | `real-cli-canary.yml` with `blocking: true`: installs the **latest** Claude Code, Codex, Pi and Antigravity CLIs, runs the zero-token canary and diffs the TUI fixtures (`scripts/nightly-real-cli-check.mjs`) |

The canary is the only check that sees today's upstream CLIs. Pull requests never run it: an upstream TUI release would turn every unrelated PR red. The nightly `ci-nightly-compat.yml` runs the same canary without blocking and reports failures in one rolling tracking issue.

## Steps

1. Read the open nightly compatibility tracking issue, if there is one. Fix or explain what it reports first.
2. Run the manual pre-release QA pass in [QA-CHECKLIST.md](QA-CHECKLIST.md) against the candidate `main` build (confirming maintainer approval before any `[Tokens: YES]` items). Fix any failures on `main` before bumping the version.
3. On a branch, update [CHANGELOG.md](../CHANGELOG.md) to replace `(unreleased)` with the release date (e.g. `## 0.5.0 (YYYY-MM-DD)`), bump `version` in `plugin/package.json` and `PLUGIN_VERSION` in `plugin/server/plugin-version.ts` (`plugin/test/diagnostics.test.ts` fails when they differ), and update the `--ref v<version>` install and update commands in `README.md`, `README.zh-CN.md` and `docs/INSTALL-FOR-AGENTS.md`. Credit outside contributors: for each merged external PR, and each external issue that led to a change in this release, end the changelog entry with `thanks @<login>` and add new names to the thanks line under Credits in `README.md` and `README.zh-CN.md`. Leave out bots and issues that changed nothing. Merge it through a normal PR.
4. Run the gate on `main` before tagging: `gh workflow run release-gate.yml --ref main`, then watch it with `gh run watch`.
5. When it is green, tag that exact commit and push the tag: `git tag v<version> <sha> && git push origin v<version>`. The gate runs again on the tag.
6. If the tag run fails, do not announce the release. Delete the tag (`git push origin :refs/tags/v<version>`), fix the problem on `main` and start again from step 4.

## When the canary fails

- **Install failed** (`install_failed`): a CLI could not be installed (registry or installer outage). Re-run the job. If it keeps failing, find out why before releasing; the gate does not skip an agent.
- **TUI drift**: an agent CLI changed its screens, and the fixtures in `plugin/test/fixtures/tui/` no longer match. The plugin may misread that agent's status, input box or approval dialog. From the repo root, re-capture the fixtures with `node scripts/capture-tui-fixtures.mjs --diff` (see `plugin/test/fixtures/tui/README.md`), fix the parsers until the unit tests pass on the new captures, and land that through a PR before releasing. Never edit a fixture by hand. Capturing with `--include-prompts` spends the maintainer's tokens: ask first.
- **Canary step failed**: a cold start, session identification or Pi companion handshake broke against the new CLI. Treat it as a bug: reproduce it locally from `plugin/` with `npm run test:e2e:real-cli`.

## After releasing

- Update the registry listing: Git updates are never picked up automatically, and registry installs stay on the reviewed commit until the record changes. Open a new submission at [getpaseo/plugins](https://github.com/getpaseo/plugins) with source `https://github.com/evilgaoshu/paseo-mux/tree/v<version>/plugin`, or propose the new tag and commit in the existing record (`plugins/evilgaoshu/paseo-mux.json`). The registry reviewer resolves and reviews the update; the listing moves only after that review passes.
- `paseo plugin update paseo-mux` on a test machine, then check `paseo plugin logs paseo-mux` for errors and the Mux screen for a compatibility warning.
- Close the nightly tracking issue if this release fixed what it reported.
