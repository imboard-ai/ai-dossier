# npm advisories

`npm audit` for pull requests and for the default branch. It needs Node 22, npm, and a `package-lock.json` of version 2 or 3. It has no dependencies.

- **`mode: pr`** compares the pull request with the base it merges into. The step fails only for an advisory the pull request adds, or leaves on a package whose locked version it changes. Advisories already on the base are listed and pass.
- **`mode: full`** audits the whole lockfile and keeps one tracking issue: opened when there is an advisory, updated by each scan, closed by a complete clean scan. Advisories don't fail the run, because the issue reports them.

Only production dependencies count. If a scan breaks (npm fails, the registry can't be reached, the output can't be read, or there is no base lockfile), the step fails and says so, and the tracking issue stays as it is.

## Add it to a repository

Replace `<commit>` with a full commit SHA of this repository.

In the pull request workflow:

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 2 # the merge commit and its parents
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: imboard-ai/ai-dossier/.github/actions/npm-advisories@<commit>
        with:
          mode: pr
```

In a workflow of its own, so that no pull request code runs with `issues: write`:

```yaml
on:
  workflow_dispatch:
  schedule:
    - cron: '30 5 * * *'
permissions:
  contents: read
  issues: write
concurrency:
  group: npm-advisories
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: main # your default branch
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: imboard-ai/ai-dossier/.github/actions/npm-advisories@<commit>
        with:
          mode: full
          github-token: ${{ github.token }}
```

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `mode` | required | `pr` or `full` |
| `folder` | `.` | Folder that holds `package.json` and `package-lock.json`. Each folder gets its own tracking issue. |
| `severity` | `high` | Lowest severity that counts: `info`, `low`, `moderate`, `high` or `critical` |
| `github-token` | none | `mode: full` only. Must be the workflow's own `GITHUB_TOKEN`: the action only touches issues opened by `github-actions[bot]`. |

## Limits

- `mode: pr` works on the `pull_request` event with the default checkout ref, not on `pull_request_target`, `merge_group` or `push`.
- A pull request that adds a folder's first lockfile has no base to compare with, so it fails as a broken scan.
- `npm-shrinkwrap.json` is not supported.

The tests are in [`scripts/npm-advisories.test.mjs`](../../../scripts/npm-advisories.test.mjs).
