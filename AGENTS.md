# AGENTS.md

## CRITICAL: Never checkout branches in this directory

This is the main worktree. Switching branches here breaks all parallel agents.

**Always create a worktree:**
```bash
git worktree add "$(git rev-parse --show-toplevel)/../worktrees/<branch-name>" -b <branch-name>
cd "$(git rev-parse --show-toplevel)/../worktrees/<branch-name>"
```

**Before any work, verify:** `pwd | grep -q "worktree" || echo "STOP: create a worktree first"`

## Before debugging infrastructure

Read `docs/explanation/infrastructure-lessons.md` first. It records failures that
already cost significant time here — silent OIDC trust mismatches, SSM ciphertext
passing as a value, Vercel preview failures that are actually a Neon branch quota,
stale CLI versions producing wrong signatures. Several present with symptoms far from
their cause, and at least three were made worse by reasoning about how something
"should" work instead of printing the actual value.

## Before planning an issue

Always follow these invariants:

- Keep work in the assigned worktree. Avoid bare `git worktree prune` and shared
  `git stash` during parallel work.
- Verify against the intended commit and workspace. Inspect the actual command and
  output before diagnosing a failure or reporting a check as passed.

Search the [agent traps index](docs/agent-traps.md) on demand. From the repo root,
replace the example terms with a distinctive symptom (an error fragment or issue
title keyword) and an affected path or basename:

```bash
rg -ni -F -e 'symptom fragment' -e 'affected-file.ts' docs/agent-traps.md
```

Read the matching rows and note relevant traps in the plan's Risk Areas. If the
results are noisy, use a more specific phrase or path. If nothing relevant turns
up, retry with an error code, command name, shorter path, or synonym. If that
still yields nothing relevant, list the headings with
`rg -n '^## ' docs/agent-traps.md` and read a focused line range in the closest
section. If no section applies, continue planning and record that the lookup
found no relevant trap.

Append a row when a run requires a CI fix or surfaces a trap a future agent
should search for first.

## When report-issue extracts learnings

In `report-issue`’s Step 4c, look for a previous occurrence of any new trap. If
the failure recurs and a deterministic, inexpensive fixture can distinguish it
from a correct case, record the earliest existing check that could catch it.
When adding that check, link the incidents and both cases, explain why the
check belongs there, and record its measured runtime. Keep the symptom and
recovery instructions in the trap index and link to the check. If reproducible
evidence is missing, keep the diagnostic and record the missing evidence.

## Project Quick Reference

| Directory | Purpose |
|-----------|---------|
| `packages/core/` | Shared library — parsing, verification, linting, risk assessment |
| `packages/sched/` | Deterministic scheduler core — queue, slots, persistent state machine |
| `cli/` | CLI tool (`dossier verify`, `dossier search`, etc.) |
| `mcp-server/` | MCP server — tools/resources/prompts for LLM integration |
| `registry/` | Vercel-deployed registry API |
| `packages/worktree-pool/` | Pre-warmed git worktree management |
| `packages/vscode/` | VS Code extension (private, not on npm) — bundles core; `.vsix` released via `vscode-release.yml` |

```bash
make build-all    # build core → worktree-pool → sched → mcp-server + cli (skip lint)
make build        # lint then build
make test         # test all workspaces + repo scripts (scripts/*.test.mjs)
make check        # biome format + lint with auto-fix; fails if a warning remains
make lint         # exactly CI's lint gate, read-only: errors AND warnings fail
```

- Node >=22.23.4 required (Node 20 is EOL and lacks the emSign CA-store fix; see #1265)
- Linter/formatter: **Biome** (not ESLint/Prettier) — fix with `make check`, verify with `make lint`.
  CI fails on Biome warnings, not just errors (#859); where a rule is wrong for a site, suppress
  it with `// biome-ignore lint/<group>/<rule>: <why>`
- Build order: core → worktree-pool → sched → mcp-server + cli (sched depends on core +
  worktree-pool; cli depends on core + sched)
- Changing a publishable package's `src/`/`bin/` requires bumping that package's `package.json`
  version — CI's `version-bump` job fails the PR otherwise (label `no-release-needed` opts out)
- MCP integration: see `mcp-server/README.md`
- Issue workflows: this project deliberately grants no production data access. Pass
  `prod_data_access=none` to `full-cycle-issue`, `fleet-cycle` and `plan-issue`, so plan-issue's
  reachability check (Step 4b, case B) records the traced trigger and proceeds instead of
  escalating as unverifiable

## Publishing dossiers and skills

Dossiers and skills are **not** committed to this repo; the registry is the source of
truth. To change one, run `ai-dossier run imboard-ai/meta/publish-dossier` — it holds the
exact sign → lint → verify → publish → refresh-all-machines recipe and the known walls
(shadow CLI copies, expired login, which key to sign with). Workflow family reference:
`ai-dossier run imboard-ai/git/issue-workflows-guide`.
