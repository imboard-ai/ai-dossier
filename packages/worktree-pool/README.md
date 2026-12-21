# @ai-dossier/worktree-pool

[![npm version](https://img.shields.io/npm/v/@ai-dossier/worktree-pool)](https://www.npmjs.com/package/@ai-dossier/worktree-pool)
[![npm downloads](https://img.shields.io/npm/dm/@ai-dossier/worktree-pool)](https://www.npmjs.com/package/@ai-dossier/worktree-pool)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://github.com/imboard-ai/ai-dossier/blob/main/LICENSE)

**Use one portable AI-agent skill across Claude Code, Codex, OpenCode, and MCP-compatible workflows.**

`@ai-dossier/worktree-pool` is for developers and coding-agent teams that need isolated, parallel Git worktrees without repeated setup. It maintains ready-to-use worktrees so issue work can begin in seconds instead of repeating a dependency install and build for every agent.

> **Part of the ai-dossier ecosystem**: use [`@ai-dossier/sched`](../sched/README.md) to orchestrate agents, [`@ai-dossier/cli`](../../cli/README.md) to run workflows, and the [ai-dossier project](https://github.com/imboard-ai/ai-dossier) for the complete platform.

Works with pnpm, yarn, bun and npm — the package manager, lockfile and build command are detected from the project, or pinned explicitly in `.worktree-pool.json`.

## Install

```bash
npm install -g @ai-dossier/worktree-pool
```

Or use directly with npx:

```bash
npx @ai-dossier/worktree-pool status
```

Requires Node.js >= 20.0.0.

## Commands

| Command | Description |
|---------|-------------|
| `worktree-pool status [--json]` | Show pool inventory (warm/assigned/broken counts); `--json` prints the whole inventory, including per-entry `status`, for callers. Not strictly read-only: first repairs [stale worktree links](#stale-worktree-links-self-heal) of pool entries (git metadata only) |
| `worktree-pool replenish [--count N]` | Pre-warm spares up to target count, after repairing [stale worktree links](#stale-worktree-links-self-heal) |
| `worktree-pool claim --issue N --branch B` | Claim a warm worktree, print path (repairs [stale worktree links](#stale-worktree-links-self-heal) first); exits non-zero, renaming nothing, if a folder named after the branch already exists |
| `worktree-pool return-assigned --path P --issue N --branch B --id ID [--json]` | Verify issue, assignment and checked-out branch under the recycling lock. A lookup mismatch preserves the entry and tree. |
| `worktree-pool return --path P [--json]` | Return worktree to pool for reuse; kills any process still running out of it first, self-checks on success, and on failure marks the entry `broken` and exits non-zero naming the step |
| `worktree-pool refresh` | Fetch origin + rebuild in all warm worktrees |
| `worktree-pool gc [--dry-run] [--yes]` | Remove stale/orphaned pool worktrees (never anything else), killing any process still running out of one first |
| `worktree-pool reap [--older-than H] [--dry-run] [--yes]` | Kill processes orphaned by a removed or non-assigned worktree, at least `H` hours old (default 24) — the sweep for what `return`/`gc` already missed |
| `worktree-pool init` | Configure pool directory for this project |
| `worktree-pool detect [dir]` | Print the detected package-manager env as JSON |

## Quick Start

```bash
# Initialize pool in your repo
worktree-pool init

# Pre-warm 3 worktrees
worktree-pool replenish --count 3

# Check pool status
worktree-pool status

# Claim a worktree for an issue (~2 seconds)
WORKTREE_PATH=$(worktree-pool claim --issue 42 --branch feature/42-add-dashboard)
cd "$WORKTREE_PATH"

# Return worktree to pool when done
worktree-pool return --path "$WORKTREE_PATH"

# Clean up stale worktrees (prints the plan first, then asks)
worktree-pool gc --dry-run   # show what would go
worktree-pool gc --yes       # remove it, no prompt (required when stdin is not a TTY)

# Sweep processes orphaned by worktrees return/gc already lost track of —
# run this on a schedule (a host cron/timer), not per-issue
worktree-pool reap --older-than 24 --dry-run
worktree-pool reap --older-than 24 --yes
```

## How It Works

```
replenish          claim               return
    |                 |                   |
    v                 v                   v
 base_ref  ──> [warm worktree] ──> [assigned] ──> [recycled/warm]
                 install             rename to       reset to
                 + build             feature branch  temp branch
```

1. **Replenish** creates worktrees from `base_ref` (default `origin/main`) on temp branches, then runs the warm commands (install + build)
2. **Claim** renames a warm worktree, switches to your feature branch — instant setup (~2s)
3. **Return** first kills any process still running out of the worktree (see [Process cleanup](#process-cleanup) below), then recycles it back to pool on a fresh temp branch, then verifies the result against reality — the entry really reads `warm`, no tracked file is dirty, and the new `pool/spare-*` branch is really checked out — before reporting success. A failure at any step leaves the entry `broken` (never `assigned`, never a falsely-`warm` spare), leaves the directory on disk, and exits non-zero naming the step
4. **GC** kills any process still running out of a worktree it is about to touch, then removes broken entries and stale entries (>72h) and reconciles disk state vs pool state — only for worktrees the pool created (see [Sharing the pool directory](#sharing-the-pool-directory))

Claim and return only re-run the warm commands when the project's lockfile changed between the worktree's base commit and `base_ref` — otherwise the existing `node_modules` and build output are reused.

## Process cleanup

A dev server, jest run, or vite server started inside a worktree by a verification step does not stop on its own when the worktree it was started in is recycled or removed. Left unaddressed, these outlive the worktree, the branch and the issue that spawned them — a real sweep on a dev host found 13 such processes across four merged worktrees, one holding open connections to a shared test database for 10 days.

- **`return` and `gc` kill first.** Before recycling or removing a worktree, both send SIGTERM to every process whose cwd or command line is rooted under that exact worktree path, wait up to 5 seconds, then SIGKILL anything still alive. The kill is scoped to that one worktree — a sibling worktree sharing the same pool directory is never touched — and the killed pids are printed and included in `return --json`'s `killedProcesses` / `gc`'s `killedProcesses` field.
- **`reap` is the sweep for what got away** — a process from a worktree that was removed by something other than this tool, or that is otherwise no longer `assigned`:

  ```bash
  $ worktree-pool reap --older-than 24 --dry-run
  Found 1 orphaned process(es):
    pid 48213  age 11.4h  worktree bug-701-fix-something
        node /repo/../worktrees/bug-701-fix-something/node_modules/.bin/vite
  ```

  `reap` never touches a worktree the pool did not create (the same [ownership rule](#sharing-the-pool-directory) `gc` uses), and never a currently-registered worktree in an active pool status (`assigned`, `recycling`, `creating`, `warming`) — that is active work, not an orphan, and includes a `return` that is mid-flight but has not reached its own kill step yet. Run it on a schedule (a host cron/timer calling `reap --older-than 24 --yes`), not per-issue; `return`/`gc` already handle the common case at the moment a worktree changes hands.
- The Linux discovery path (`/proc/*/cwd` + `/proc/*/cmdline`) always excludes the invoking process and its whole parent chain, so running `return --path <wt>` from a shell whose own cwd is inside `<wt>` cannot kill its own invoker. The `ps`-based fallback (non-Linux) can only exclude the invoking process itself — an ancestor's cwd/ppid is not determinable without `/proc`. `return`, `gc`, and `reap` all print `skipped self/ancestors: <pids>` whenever a match was excluded this way — routinely true for `return`, since its own command line contains the worktree path it was given.
- **`return` and `gc` refuse an unsafe kill root outright** rather than silently skipping it: an empty path, the filesystem root, the git root itself, or anything outside the pool directory. Every current call site already derives a safe path, so this should never fire — it exists so a future one cannot skip the check.

### Pool State

Pool state is stored in `worktrees/.pool-state.json` (automatically gitignored). Each worktree transitions through:

```
creating -> warming -> warm -> assigned -> recycling -> warm
                                       -> destroying
                                          recycling -> broken   (a failed return)
```

A `broken` entry is never handed out — `claim` only ever selects `warm`.

Concurrent access is protected by atomic `mkdir`-based file locking.

## Sharing the pool directory

`pool_dir` may be — and usually is — the same directory you keep your own
worktrees in. **The pool never touches a worktree it did not create.**

A worktree in `pool_dir` belongs to the pool only when either:

- its path is recorded in `.pool-state.json`, **or**
- its directory name matches the pool's own `pool-<timestamp>-<pid>` naming
  **and** it has a `pool/spare-*` temp branch checked out.

Everything else — your branch worktrees, plain directories, even a directory
that happens to match the pool's naming but is on a branch of yours — is
*foreign*. Foreign worktrees are listed by `status` and `gc` as
`foreign, skipped` and are never removed, reset, or cleaned by `gc` or
`refresh`. A failed `return` removes nothing at all — not even its own worktree
(see [Broken entries](#broken-entries-a-failed-return)). Branches are held to
the same rule: `gc` only ever deletes
`pool/spare-*` refs.

Because deletions are irreversible for uncommitted work, `gc` also prints the
exact list it is about to remove and then either asks for confirmation (TTY) or
requires `--yes`. Use `--dry-run` to see the plan and exit.

```bash
$ worktree-pool gc --dry-run
Will remove 1 item(s):
  [stale] /repo/../worktrees/pool-1750000000000-4242
      stale past 72h (warmed 2026-08-13T15:13:22.790Z); recorded in .pool-state.json

Foreign, skipped (2) — not created by the pool:
  /repo/../worktrees/2332-budget-composable-dashboard
      not recorded in .pool-state.json and the directory name does not match the pool's own pool-<timestamp>-<pid> naming
  /repo/../worktrees/fix-1173-playwright-start
      not recorded in .pool-state.json and the directory name does not match the pool's own pool-<timestamp>-<pid> naming

Dry run — nothing was removed.
```

If a pool worktree's directory has drifted — the recorded path now holds a
different branch — `gc` drops the stale row from `.pool-state.json` and leaves
the directory on disk rather than guessing.

### Corrupted directories

A pool directory that is still on disk but that git no longer has an admin dir
for (`.git/worktrees/<id>`) is **corrupted**: every git command inside it fails
with `fatal: not a git repository`. `status` lists these separately, and
`claim` skips them and hands out the next warm spare instead of failing:

```bash
$ worktree-pool status
...
Corrupted directories (no git admin dir, skipped by claim): 1
  pool-1787468026330-1079658  recorded in .pool-state.json as pool-1787468026330-1079658, no longer a registered worktree — its git admin dir is gone (a `git worktree prune` after an unrepaired rename), so every git command inside it fails
Run 'worktree-pool gc --yes' to clear corrupted pool directories.
```

Corrupted directories are reported, never removed silently — `gc` clears them
under the same ownership rules as everything else.

### Stale worktree links (self-heal)

One step before corruption: the admin dir still exists, but its `gitdir`
forward link names a folder that is gone — what a move or rename leaves when
nobody ran `git worktree repair <new-path>`. The next bare `git worktree prune`
deletes that admin dir and the entry becomes corrupted. `claim`, `status` and
`replenish` first run `git worktree repair <folder>` on every
`.pool-state.json` entry in that state (under the pool lock), and say so:

```bash
$ worktree-pool status
...
Repaired stale worktree link(s): 1
  pool-1787468026330-1079658 — admin gitdir pointed at /old/path/pool-1787468026330-1079658/.git
```

An entry whose folder is a copy of a live worktree (both link to the same admin
dir), or whose recorded path escapes the pool directory, is reported as
`NOT repaired` and left alone. `status --json` carries the same data as
`healed[]` and `heal_errors[]`; the `replenish` JSON and the library's
`ClaimResult` carry `healed` and `healErrors`.

**The pool never runs a repo-wide `git worktree prune`.** It would also delete
the admin dir of any worktree in the repo — the pool's or yours — that was
moved without a repair. Removing a pool worktree clears only that worktree's
metadata, and `gc`'s final cleanup only touches admin dirs whose recorded folder
was directly inside the pool directory and is gone; a folder in the pool
directory that still links to one is repaired instead.

`claim` renames the warm worktree to the branch's directory name. If a folder
with that name already exists, the claim fails (exit 1; `ClaimTargetExistsError`
for library callers, with `worktreePath` and `targetPath`), naming both paths,
and the warm worktree goes back to the pool — under its pool name, on its temp
branch. It never hands out a folder that is not the claimed worktree. If that
revert itself fails, the entry is marked `broken` (`broken_step: claim-revert`)
rather than `warm`.

### Broken entries (a failed `return`)

Distinct from a corrupted *directory* above: a **broken entry** is a pool entry
whose `return` failed part-way. Rather than being destroyed, it is left behind
with `status: "broken"`, recording which step failed and why, so the failure is
visible instead of silent:

```bash
$ worktree-pool return --path ../worktrees/bug-453-x
Error: return failed at step 'rename': Recycle target already exists: /repo/../worktrees/pool-...
Pool entry pool-1787468026330-1079658 is now marked 'broken' and was NOT destroyed.
  Worktree left at: /repo/../worktrees/bug-453-x
  Inspect with 'worktree-pool status --json'; clear with 'worktree-pool gc'.
```

`status` counts them in their own column and names the failed step:

```
Warm: 2  Assigned: 1  Creating: 0  Broken: 1  Other: 0  Total: 4

Worktrees:
  pool-1787468026330-1079658  [broken]  bug-453-x -> issue #453 (bug/453-x) failed at 'rename': Recycle target already exists
```

`claim` never hands one out. The directory is deliberately left on disk so the
failure can be inspected; `gc` collects broken entries immediately — they are
unusable from the moment they are marked and occupy `max_pool_size` capacity
until removed — under the same ownership rules as everything else.

## Checking the pool from a script

`status --json` prints the whole inventory on stdout, so a caller can assert
that a `return` actually landed instead of trusting the exit code of whoever
claimed it did:

```bash
worktree-pool status --json | jq '.worktrees[] | select(.status == "broken")'
```

Note the two distinct fields, matching the two sections above: the top-level
`broken[]` array lists *corrupted directories* (#443), while an entry with
`"status": "broken"` in `worktrees[]` is a *failed return* (#453). The
`broken_entries` count covers the latter.

`return --path P --json` prints the same self-check as a JSON object:

```json
{
  "id": "pool-1787468026330-1079658",
  "path": "/repo/../worktrees/pool-1787468026330-1079658",
  "verification": {
    "entry_status": "warm",
    "directory_clean": true,
    "dirty_entries": [],
    "checked_out_branch": "pool/spare-pool-1787468026330-1079658",
    "expected_branch": "pool/spare-pool-1787468026330-1079658"
  },
  "killedProcesses": [
    { "pid": 48213, "command": "node .../vite", "signal": "SIGTERM" }
  ]
}
```

### Programmatic use

`returnWorktree(path, { issue, branch, id })` checks the optional expected assignment before recycling. A mismatch throws `ReturnFailure` at lookup without marking the entry broken.

`returnWorktree` is `async` (it kills processes before recycling — see
[Process cleanup](#process-cleanup)):

```ts
import { returnWorktree, ReturnFailure } from '@ai-dossier/worktree-pool';

try {
  const result = await returnWorktree(worktreePath);
  // result.id, result.path, result.verification, result.killedProcesses, result.killErrors
} catch (err) {
  if (err instanceof ReturnFailure) {
    // err.step (a ReturnStep), err.entryId, err.worktreePath, err.killedProcesses, err.killErrors
    // A null entryId indicates lookup refusal and leaves assignments unchanged.
    // Otherwise the entry is 'broken' and the directory is preserved unless
    // err.markError is non-null, which means the marking write itself failed
    // and pool state should be re-checked before the next claim.
  }
}
```

`claim` throws `ClaimTargetExistsError` when its rename target exists:

```ts
import { claim, ClaimTargetExistsError } from '@ai-dossier/worktree-pool';

try {
  const result = claim(1232, 'fix/1232-example'); // null when no warm entry is usable
  // result.path, result.broken, result.missing, result.healed, result.healErrors
} catch (err) {
  if (err instanceof ClaimTargetExistsError) {
    // err.worktreePath (still a warm pool entry), err.targetPath (the folder in the way)
  }
}
```

`reap` is the same shape, without the try/catch — it never throws:

```ts
import { reap } from '@ai-dossier/worktree-pool';

const result = await reap({ olderThanHours: 24, dryRun: true });
// result.candidates (what matched the age threshold), result.killed (empty on a dry run),
// result.aborted (confirmation missing / declined), result.errors
```

The lower-level primitives `return`/`gc`/`reap` are built on — `findWorktreeProcesses`, `killProcesses`, `killWorktreeProcesses` — are also exported, for a caller that wants process discovery/kill on its own terms.

## Configuration

### Pool sizing — `.pool-state.json`

| Setting | Default | Description |
|---------|---------|-------------|
| `target_spares` | 5 | Number of warm spares to maintain |
| `max_pool_size` | 10 | Maximum total worktrees in pool |
| `stale_after_hours` | 72 | Hours before a warm worktree is considered stale |

### Project layout — `.worktree-pool.json`

Lives at the repo root. Every key is optional; `worktree-pool init` writes `pool_dir` into it without touching the others.

| Key | Default | Description |
|-----|---------|-------------|
| `pool_dir` | `../worktrees` | Directory holding pool worktrees, relative to the repo root |
| `project_subdir` | _(none)_ | Package root relative to the worktree root, for repos whose `package.json` is nested (e.g. `"main"`). Warm commands run here, and the lockfile is looked for here |
| `claim_commands` | _(none)_ | Trusted argv arrays run in order on every claim after branch checkout and worktree rename |
| `warm_commands` | _(detected)_ | Explicit warm-up commands as argv arrays. Wins over detection |
| `base_ref` | `origin/main` | Ref that pool worktrees are branched from and reset to. The remote to fetch is taken from its prefix (`upstream/develop` fetches `upstream`) |

```json
{
  "pool_dir": "../worktrees",
  "project_subdir": "main",
  "base_ref": "origin/develop",
  "warm_commands": [
    ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
    ["pnpm", "run", "build:libs"]
  ]
}
```


### Branch-specific test configuration

Starting with 0.7.8, the pool skips `.env.test` when copying environment files
from the main checkout. Return and claim remove untracked copies (including
ignored files) at the root and in subdirectories. This also covers spares
created by older versions. Tracked files and `node_modules` contents are
preserved. Keep shared settings in another file, such as `.env.local`.

For projects that generate test settings from the current branch, add this
key to the trusted checkout's `.worktree-pool.json`:

```json
{
  "claim_commands": [["bash", "scripts/ensure-test-env.sh"]]
}
```

Commands run in the final worktree under `project_subdir` (the root by default)
even when the lockfile is unchanged. The pool runs them before returning the
path to setup-issue-workflow Step 5.1, so that workflow can skip warmup on a
pool hit. A nonzero exit or timeout rejects the claim and clears partial
untracked `.env.test` files. Failed preparation quarantines the spare as broken to prevent reuse after a partial hook. Make hooks idempotent and avoid modifying tracked
files. As with warm commands, malformed argv entries are skipped. Only configure commands and branches you trust.

### Package-manager detection

When `warm_commands` is not set, the warm-up is derived from the project directory (`<worktree>/<project_subdir>`):

1. **Package manager** — the `packageManager` field in `package.json` wins; otherwise the first lockfile found, probed in the order `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb` / `bun.lock`, `package-lock.json`; otherwise npm.
2. **Install** — the frozen variant when the lockfile is present, a plain install when it is not (`npm ci`, `pnpm install --frozen-lockfile`, and `yarn install --immutable` all fail without a lockfile).
3. **Build** — `build:libs` if that script exists, else `build`, else no build step.

| Manager | Lockfile | Install (lockfile present) | Install (no lockfile) |
|---------|----------|----------------------------|-----------------------|
| pnpm | `pnpm-lock.yaml` | `pnpm install --frozen-lockfile --prefer-offline` | `pnpm install --prefer-offline` |
| yarn | `yarn.lock` | `yarn install --immutable` | `yarn install` |
| bun | `bun.lockb` / `bun.lock` | `bun install` | `bun install` |
| npm | `package-lock.json` | `npm ci` | `npm install` |

Inspect what would run:

```bash
worktree-pool detect            # this repo's package root
worktree-pool detect ./apps/api # any directory
```

```json
{
  "pm": "pnpm",
  "lockfile": "pnpm-lock.yaml",
  "installCmd": ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
  "buildCmd": ["pnpm", "run", "build:libs"]
}
```

## Integration

Works with [ai-dossier](https://github.com/imboard-ai/ai-dossier) workflows:

- `setup-issue-workflow` v1.6.0+ auto-claims from pool when available
- `full-cycle-issue` v2.5.0+ returns worktrees to pool after merge
- `batch-issues.sh --pool` pre-warms before spawning agents

### Batch Example

```bash
# Pre-warm pool, then spawn agents for issues 100-105
./scripts/batch-issues.sh --pool 100..105
```

## Development

Part of the [ai-dossier](https://github.com/imboard-ai/ai-dossier) monorepo.

```bash
npm run build -w packages/worktree-pool    # build
npm run test -w packages/worktree-pool     # test
make build-pool                            # build via Makefile
```

## License

[AGPL-3.0](https://github.com/imboard-ai/ai-dossier/blob/main/LICENSE)
