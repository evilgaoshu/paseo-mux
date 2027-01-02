## Cause

<!-- Explain the root cause: why the problem happened, not just "fixed X". -->

## Fix

<!-- Explain what changed and why it resolves the root cause. -->

## Siblings checked

<!-- State which siblings were affected, which were not, and why. -->

Backends:
- [ ] `herdr-core` —
- [ ] `rex` —
- [ ] `tmux` —

Adapters:
- [ ] `claude` —
- [ ] `codex` —
- [ ] `agy` —
- [ ] `pi` —

## Safety invariants touched

<!-- Check every section this PR touches; AGENTS.md lists the files of each, and the full rules are in docs/SAFETY-INVARIANTS.md. Checking a box also says you read that section. Checking any invariant requires an explanation below of how it is preserved (if a fix must relax one, stop and say so). -->

- [ ] `Terminal writes`
- [ ] `Approvals`
- [ ] `Answering questions via screen`
- [ ] `Switching the permission mode of a running session`
- [ ] `Sending Claude Code's queued messages now ("Send now")`
- [ ] `Identity and dedup`
- [ ] None

**Explanation** (required if any invariant above is checked):

## Proof the test catches it

<!-- Describe how you undid or broke the fix, which test failed, and confirm it passed after restoring the fix. -->

## Suites run

<!-- Report pass/fail results for each suite you ran. Do not count a skipped suite as passed. -->

- `lint`:
- `typecheck`:
- `test`:
- `test:tmux-smoke`:
- `test:herdr-core-smoke`:
- `test:rex-smoke`:
- `test:e2e:daemon`:
- `test:e2e:frontend`:
- `test:e2e:real-cli`:

### Skips

<!-- List every skipped suite or test case and why it was skipped (a skip is not a pass). Write "None" if nothing was skipped. -->
