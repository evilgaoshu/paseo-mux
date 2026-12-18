# PR Visual Screenshot Preview (`.github/ui-preview/`)

Automatically publishes Playwright E2E desktop and mobile screenshots from CI onto same-repo UI pull requests as a single sticky comment, using a two-stage privilege-isolated workflow.

## Two-Stage Security Model

| Stage | Workflow | Code Checked Out | Permissions | Role |
|---|---|---|---|---|
| **Stage 1** | `.github/workflows/ci.yml` (`e2e-frontend`) | PR head commit | `contents: read` | Runs Playwright E2E tests and uploads the `e2e-frontend-screenshots` artifact. Never has write permissions. |
| **Stage 2** | `.github/workflows/ui-preview-publish.yml` | Default branch (`main`) only, sparse-checkout `.github/ui-preview` | Top-level `{}`; job: `contents: write`, `pull-requests: write`, `actions: read` | Runs zero-dependency `.github/ui-preview/publish.mjs`, validates the untrusted artifact, pushes PNGs to orphan branch `ui-previews`, and updates one sticky PR comment. |

### Key Hardening Controls

1. **No PR code execution with write tokens**: Stage 2 checks out only `.github/ui-preview` from `main` with `persist-credentials: false`, and passes all GitHub context via environment variables (no shell interpolation).
2. **Trusted PR & SHA resolution**: Stage 2 never trusts PR-uploaded metadata for PR number or commit SHA. It reads `workflow_run.id`, `head_sha`, `head_repository`, and `pull_requests` from GitHub's trusted event payload, falling back to `GET /repos/{owner}/{repo}/commits/{head_sha}/pulls` filtered to open, same-repo PRs when `pull_requests` is empty.
3. **Fork safety**: Fork PRs (`head.repo.full_name !== github.repository` or `head.repo.fork !== false`) are skipped in both the workflow `if:` guard and `publish.mjs` (including manual `workflow_dispatch`) to keep write tokens and the `ui-previews` branch isolated from external forks. Reviewers can still inspect screenshots from the Stage-1 CI artifact or render them locally with `--dry-run`.
4. **UI PR filtering**: Publishes only when the PR touches UI-relevant paths (`plugin/client/`, `plugin/index.client.tsx`, `plugin/shared/`, `plugin/test/frontend-e2e*`, `plugin/test/e2e-frontend/`, `.github/ui-preview/`, `.github/workflows/ui-preview-publish.yml`) **or** carries the `ui-preview` label.
5. **Untrusted artifact validation**:
   - Downloads the artifact ZIP with a 35 MiB streaming cap and omits `Authorization` on cross-origin blob storage redirects.
   - Pure-Node ZIP extraction parses the Central Directory, rejects symlinks, directories, encrypted/ZIP64 entries, path traversal, and zip bombs (`inflateRawSync` with `maxOutputLength`), and verifies entry CRC-32.
   - Disk & buffer validation enforces `lstat` regular files (`O_NOFOLLOW`), strict filename allowlist (`/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.png$/`, no `..`), real PNG magic header, valid `IHDR` chunk (`1..8192` dimensions, valid colorType/bitDepth, valid `IHDR` CRC-32), per-file size `<= 5 MiB`, total size `<= 30 MiB`, and max `20` screenshots in deterministic ASCII order.
   - Every dynamic string interpolated into the PR comment HTML/Markdown is HTML-escaped.
6. **Bounded orphan storage & sticky comment**:
   - Screenshots are pushed to orphan branch `ui-previews` at `pr-<number>/<short-sha>/`. Each publish starts from the branch's current tree, removes older SHA folders under `pr-<number>/`, and removes the `pr-<n>/` folders of PRs that are no longer open (from `GET /repos/{owner}/{repo}/pulls?state=open`; if that request fails or returns a malformed entry, every other folder is kept).
   - The result is committed as **one parentless commit** (`git commit-tree` without `-p`) and force-pushed with `--force-with-lease` against the tip it read, so the branch always holds exactly one commit and old screenshots do not accumulate in history. A lost lease (another publish won the race) is retried from the new tip.
   - Image URLs in the comment use the branch path (`raw.githubusercontent.com/{owner}/{repo}/ui-previews/pr-<number>/<short-sha>/<file>.png`), not a commit SHA, because earlier commits become unreachable after the next publish. Images in comments on closed PRs stop loading once their folder is pruned; the Stage-1 CI artifact still has them until it expires.
   - Exactly one comment delimited by `<!-- paseo-mux-ui-preview:begin -->` ... `<!-- paseo-mux-ui-preview:end -->` is created or updated in place.

## Manual & Local Usage

### Re-publish from an existing CI run (`workflow_dispatch`)

In GitHub Actions, run **UI Preview Publish** with:
- `run_id`: the numeric ID of the completed `CI` workflow run containing `e2e-frontend-screenshots`
- `pr_number` (optional): explicit open same-repo PR number

### Local dry-run against Playwright output

```bash
# After running `cd plugin && npm run test:e2e:frontend`
node .github/ui-preview/publish.mjs \
  --dry-run \
  --input-dir plugin/test-results/e2e-frontend-screenshots \
  --pr 123 \
  --sha "$(git rev-parse HEAD)"
```

This validates every PNG in `--input-dir`, logs any rejected files to stderr, and prints the rendered sticky comment Markdown to stdout without touching Git or GitHub.
