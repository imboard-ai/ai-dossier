# npm advisories

`npm audit` for pull requests and for the default branch. It needs Node 22, npm, and a `package-lock.json` of version 2 or 3. It has no dependencies of its own: it matches versions with the `semver` package that npm ships, so it also works before `npm ci`.

- **`mode: pr`** compares the pull request with the base it merges into. A finding is an advisory, a package and an installed version inside that advisory's vulnerable range. The step fails only for a finding the base doesn't have. Findings already on the base are listed and pass.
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
          persist-credentials: false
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
          persist-credentials: false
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
- A pull request that adds a folder's first lockfile has no base to compare with, so it fails as a broken scan. Add the audit in a later pull request.
- `mode: pr` compares versions, not install paths. A pull request passes when it starts to use a vulnerable version that the base already installs somewhere, even as a new direct dependency. npm moves copies when unrelated packages change, so comparing paths would fail pull requests that add nothing. `mode: full` still reports that version.
- npm sometimes lists a prerelease copy because its neighbouring releases are vulnerable, though it is outside the advisory's range. Such a copy isn't counted, and the log names it. If npm rates a package at the threshold but no locked version is in the range of an advisory that explains it, the scan fails as broken.
- A lockfile falsified on purpose can hide a package. Plain `npm audit` is also misled by a wrong `dev` flag or `version`. A workspace in use that is falsely marked `extraneous` misleads only this action. `npm ci` doesn't catch all of these, so review lockfile changes from people you don't trust.
- A dependency that is in `package.json` but not in the lockfile isn't audited. Run `npm ci` in the same workflow: it fails when the two don't match.
- A pull request that deletes a workspace passes, unless another workspace still depends on it. Then the lockfile still links to the missing folder, and the scan fails as broken and names the missing `package.json`.
- `mode: pr` uses the base's `.npmrc` for both sides, so a change to `.npmrc` counts only after it is merged. `mode: full` uses the branch's own. An `.npmrc` that selects workspaces narrows what npm audits.
- With npm 10, a registry failure can appear as `400 Bad Request ... audits/quick`: npm tried its older endpoint after the first one failed. The lockfile is not the cause.
- `npm` on the `PATH` must be npm's own launcher, as `actions/setup-node` installs it. With a version manager's shim, `semver` can't be found and the scan fails as broken.
- `npm-shrinkwrap.json` is not supported.

The tests are in [`scripts/npm-advisories.test.mjs`](../../../scripts/npm-advisories.test.mjs).
