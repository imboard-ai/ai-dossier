# @ai-dossier/cli

[![npm version](https://img.shields.io/npm/v/@ai-dossier/cli)](https://www.npmjs.com/package/@ai-dossier/cli)
[![npm downloads](https://img.shields.io/npm/dm/@ai-dossier/cli)](https://www.npmjs.com/package/@ai-dossier/cli)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://github.com/imboard-ai/ai-dossier/blob/main/LICENSE)

**Use one portable AI-agent skill across Claude Code, Codex, OpenCode, and MCP-compatible workflows.**

`@ai-dossier/cli` is for developers and AI-agent teams that need to create, verify, sign, publish, and install reusable skills. A dossier is a portable, versioned skill with trust built in: it can be hosted anywhere, verified before use, and installed as a Claude Code skill with `install-skill` or `skill-export`.

> **Part of the ai-dossier ecosystem**: pair this CLI with [`@ai-dossier/core`](../packages/core/README.md) for verification, [`@ai-dossier/mcp-server`](../mcp-server/README.md) for MCP clients, and the [ai-dossier project](https://github.com/imboard-ai/ai-dossier) for the complete platform.

## The Problem This Solves

A plain skill is unsigned, unversioned, and locked to one tool — and **LLMs cannot be relied upon to enforce security checks automatically.**

Even with MCP server installed and protocol documentation:
- ❌ LLMs may skip verification
- ❌ No automatic enforcement mechanism
- ❌ Security depends on LLM "remembering" to check

**This CLI provides**: Mandatory verification enforced by code, not suggestions.

---

## Installation

### Option 1: NPM (Recommended)

Install globally:
```bash
npm install -g @ai-dossier/cli
```

Or use without installing:
```bash
npx @ai-dossier/cli <file-or-url>
```

### Option 2: Standalone binary (no Node.js)

Prebuilt single-file executables for Linux (x64, arm64), macOS (x64, arm64) and Windows (x64) are attached to each `cli-v<version>` [GitHub Release](https://github.com/imboard-ai/ai-dossier/releases) together with a `SHA256SUMS` file.

```bash
curl -fsSL https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/install.sh | sh
# pin a version / choose the directory:
curl -fsSL https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/install.sh | sh -s -- --version X.Y.Z --dir /usr/local/bin
```

The script detects your OS and CPU, downloads the binary, verifies its SHA256 against `SHA256SUMS`, and installs it to `~/.local/bin` (or `--dir` / `$AI_DOSSIER_INSTALL_DIR`). On Windows, download `ai-dossier-win32-x64.exe` from the release page (or run the script from Git Bash) and verify it with `certutil -hashfile ai-dossier-win32-x64.exe SHA256`.

**macOS Gatekeeper.** The binaries are ad-hoc signed but not notarized. Downloaded through `install.sh` (curl) they run without a prompt; downloaded through a browser, macOS quarantines them and reports the app cannot be verified. Clear it with `xattr -d com.apple.quarantine ./ai-dossier-darwin-arm64` (or right-click, Open). **Windows SmartScreen** may warn on first run of the unsigned `.exe`: choose "More info", then "Run anyway".

The binary is a Node Single Executable Application (the Node runtime plus the bundled CLI, roughly 120 MB), built by `node scripts/build-sea.mjs` (`make build-binary`). Behaviour is identical to the npm install.

### Option 3: From Source (Development)

```bash
cd cli
npm link  # Links the CLI globally for development

# Or use directly
chmod +x bin/ai-dossier
./bin/ai-dossier verify <file-or-url>
```

---

## Authentication

### Interactive (Browser OAuth)

```bash
dossier login
```

### Non-Interactive (CI/CD, Agents)

Set the `DOSSIER_REGISTRY_TOKEN` environment variable:

```bash
export DOSSIER_REGISTRY_TOKEN=<your-token>

# Optional: set user/org context
export DOSSIER_REGISTRY_USER=<username>
export DOSSIER_REGISTRY_ORGS=org1,org2
```

When `DOSSIER_REGISTRY_TOKEN` is set, it takes precedence over stored credentials. This is recommended for CI/CD pipelines, Docker containers, and AI agent contexts where interactive login is not possible.

Commands that require confirmation (`publish`, `remove`, `cache clean`) will fail with a clear error in non-interactive sessions. Use `-y`/`--yes` to skip confirmation prompts.

---

## Usage

### Basic Verification

```bash
# Verify local file
ai-dossier verify path/to/dossier.ds.md

# Verify remote dossier
ai-dossier verify https://example.com/dossier.ds.md
```

**Exit codes**:
- `0` - Verification passed (safe)
- `1` - Verification failed (unsafe)
- `2` - Error occurred

### Verbose Mode

```bash
ai-dossier verify --verbose path/to/dossier.ds.md
```

Shows:
- Dossier metadata (title, version, risk level)
- Detailed checksum comparison
- Signature verification details
- Complete risk assessment

### Integration with LLM Tools

**Claude Code**:
```bash
# Shell function wrapper
claude-run-dossier() {
  if ai-dossier verify "$1"; then
    claude-code "The dossier at $1 has been verified. Please execute it."
  else
    echo "❌ Security verification failed. Not executing."
  fi
}

# Use it
claude-run-dossier https://example.com/dossier.ds.md
```

**Cursor**:
```bash
cursor-run-dossier() {
  if ai-dossier verify "$1"; then
    cursor "Execute the verified dossier at $1"
  else
    echo "❌ Verification failed"
    return 1
  fi
}
```

**Any LLM Tool**:
```bash
safe-run-dossier() {
  local url="$1"
  local tool="${2:-claude-code}"

  if ai-dossier verify "$url"; then
    echo "✅ Dossier verified. Passing to $tool..."
    "$tool" "run $url"
  else
    echo "❌ Verification failed. Dossier not executed."
    return 1
  fi
}

# Usage
safe-run-dossier https://example.com/dossier.ds.md claude-code
safe-run-dossier https://example.com/dossier.ds.md cursor
```

## Running Dossiers (`run`)

`ai-dossier run <file|url|registry-name>` verifies a dossier and executes it with a spawned agent CLI.

### Agent selection (`--llm`)

Accepted values: `claude-code`, `opencode`, `codex`, `auto` (default). Auto-detection tries `claude` first, then `opencode`, then fails with install hints — machines with only Claude Code installed keep their existing behavior. The default agent is also configurable: `dossier config defaultLlm <claude-code|opencode|auto>`.

Use `ai-dossier run ./example.ds.md --llm codex` for an interactive [Codex session](../docs/how-to/codex-run.md). Install the `codex` executable on PATH. For automation, add `--headless`. Codex accepts `--model` and rejects `--budget`, `--permission-mode` and `--allowed-tools`.

| Flag | claude-code | opencode |
|---|---|---|
| `--model` | `--model` | `--model` |
| `--budget` | `--max-budget-usd` (headless only) | no equivalent — warned and ignored |
| `--permission-mode` | `--permission-mode` (headless only) | no equivalent — configure permissions in `opencode.json` |
| `--allowed-tools` | `--allowedTools` (headless only) | no equivalent — configure tool access in `opencode.json` |

Unsupported flag combinations print a clear per-flag warning; they are never silently dropped.

- **Headless** (`--headless`): `claude -p --output-format json`, `opencode run --format json`, or `codex exec --json`, dossier content piped via stdin. Usage (tokens/cost) is mined from the captured output and recorded in the run log.
- **Interactive**: `claude <file>` or `opencode run -i -- <prompt>` (a seeded session; the `--` separator keeps the `---` frontmatter from being parsed as flags). Prefer `--headless` for large dossiers — interactive opencode passes the prompt as one argv element (~128KB OS limit).

### Running a skill inside Codex

Follow the [Codex walkthrough](../docs/how-to/codex-walkthrough.md) to test installation, execution, and removal in a disposable environment.

When an installed skill calls `ai-dossier run` inside Codex, the CLI verifies the nested dossier and hands it back to the current session. Your configured default still applies outside that session. See [Codex session behavior](../docs/how-to/codex-run.md) for explicit overrides and limits.

### Dry-run preview (`--dry-run`, `--plan-out`)

`ai-dossier run <dossier> --dry-run` verifies the dossier, then prints a **static preview** instead of executing it:
the files, commands, remote calls and environment variables it declares or contains, a 0-100 risk score, and the
LLM command that *would* run.

> **This is a static preview, not a guarantee.** Dossiers are executed by an LLM. The preview is derived from the
> dossier's declared metadata (`risk_level`, `risk_factors`, `destructive_operations`, `tools_required`) and a
> pattern match over its shell / script code blocks. The executing agent may take other actions, and the risk
> score is a triage heuristic, not a safety guarantee. Unlabeled code blocks are only analysed for lines that
> start with a well-known tool (`git`, `gh`, `curl`, ...), and executables the analyzer does not recognise are
> reported as local writes with an `(unrecognized executable)` note.

Output is grouped and color-coded (colors follow `NO_COLOR` / `FORCE_COLOR`):

| Color | Group | Examples |
|---|---|---|
| green | read-only | `ls`, `grep`, `git status`, `echo` |
| yellow | local writes | `> file`, `tee`, `mv`, `cp`, `git commit`, `npm run build`, unrecognised executables |
| red | remote / destructive | `gh pr create`, `git push`, `curl`, `aws`, `kubectl`, `rm`, `git push --force`, `curl ... \| sh` |

**Risk score.** The sum of the components below, capped at 100 (the `--dry-run` output prints the breakdown):

| Component | Points |
|---|---|
| declared `risk_level` | low 5, medium 25, high 50, critical 75 |
| each declared `risk_factors` entry | 4 each, max 20 |
| each declared `destructive_operations` entry | 3 each, max 15 |
| detected local-write commands | 1 each, max 5 |
| detected remote commands | 2 each, max 15 |
| detected destructive commands | 5 each, max 15 |

Level bands: `low` 0-24, `medium` 25-49, `high` 50-74, `critical` 75-100.

`--plan-out <file>` (requires `--dry-run`) also writes the plan as JSON (`schema_version: 1`):

```jsonc
{
  "schema_version": 1,
  "static_preview": true,                 // always true - never a record of what actually ran
  "disclaimer": "Static preview - ...",
  "dossier": { "title": "...", "version": "...", "declared_risk_level": "low|medium|high|critical|null" },
  "declared": { "risk_factors": [], "destructive_operations": [], "tools_required": [], "requires_approval": false },
  "files":    [{ "path": "out.txt", "operation": "write|delete|move", "command": "...", "line": 12 }],
  "commands": [{ "command": "gh pr create ...", "kind": "read|local_write|remote|destructive", "recognized": true, "line": 30 }],
  "network":  [{ "tool": "gh", "target": "pr create", "mutates": true, "command": "...", "line": 30 }],
  "env":      [{ "name": "GITHUB_TOKEN", "line": 8 }],
  "risk_score": 23,                       // 0-100 heuristic
  "level": "low|medium|high|critical",
  "score_breakdown": [{ "component": "declared risk_level: low", "points": 5 }],
  "execution": { "file": "...", "llm": "claude", "command": "claude <file> | null" }
}
```

`line` is the 1-based line within the dossier body (after the frontmatter). Only variables the dossier does not
assign itself count as `env` reads. The same analysis is exposed to library users as `analyzeDryRun()` in
`@ai-dossier/core` and to MCP clients via `dry_run` on `start_journey` / `read_dossier`.

---

## Registry Commands

### Search

Search for dossiers across all configured registries:

```bash
# Basic search
ai-dossier search "deployment"

# Filter by category
ai-dossier search "ci" --category devops

# Search dossier body content (-c is short for --content)
ai-dossier search "docker" -c

# Limit total results
ai-dossier search "setup" --limit 50

# Paginate results
ai-dossier search "setup" --page 2 --per-page 10

# JSON output
ai-dossier search "auth" --json
```

### List

List dossiers from the registry, a local directory, or a GitHub repo:

```bash
# List all registry dossiers
ai-dossier list --source registry

# List with JSON output
ai-dossier list --source registry --json

# Paginate registry results
ai-dossier list --source registry --page 2 --per-page 10

# Filter by category (registry mode)
ai-dossier list --source registry --category security

# List local dossiers (-r is short for --recursive)
ai-dossier list .
ai-dossier list ./dossiers -r

# List from a GitHub repo
ai-dossier list github:owner/repo

# Filter local/GitHub results by risk level or signed status
ai-dossier list . --risk high
ai-dossier list . --signed-only
```

### Pull

Download dossiers from the registry to the local cache (`~/.dossier/cache/`):

```bash
# Pull a dossier (latest version)
ai-dossier pull org/my-dossier

# Pull a specific version
ai-dossier pull org/my-dossier@1.2.0

# Pull multiple dossiers
ai-dossier pull org/dossier-a org/dossier-b

# Force re-download
ai-dossier pull org/my-dossier --force
```

Pulled dossiers are cached locally with checksum verification. Subsequent `pull` calls skip the download if the version is already cached (use `--force` to override). See [Cache and Version Resolution](#cache-and-version-resolution) for how versionless names are resolved and how to control freshness. When the dossier carries an evidence sidecar, `pull` also fetches it and caches it alongside the content (`+evidence` in the success line) — a missing sidecar is not an error.

### Export

Download a dossier and save it to a local file:

```bash
# Export to default filename (org-name.ds.md)
ai-dossier export org/my-dossier

# Export to a specific file
ai-dossier export org/my-dossier -o ./local-copy.ds.md

# Print to stdout (for piping)
ai-dossier export org/my-dossier --stdout
```

When the dossier carries an evidence sidecar, `export` also writes it next to the output file (`<output minus .ds.md>.evidence.json`); `--stdout` never fetches it.

### Evidence

An evidence sidecar (`<name>.evidence.json`) records, per rule or section of a dossier, the rationale for why it reads the way it does and pointers to the agent session(s) where that decision was made. It travels alongside a dossier through `publish`/`pull`/`export` but is never loaded by `ai-dossier run` — evidence is for a human or a future author reviewing the dossier, not for an agent executing it.

```bash
# Create a fresh sidecar for a dossier
ai-dossier evidence init my-dossier.ds.md

# Append an entry — --session defaults on its own: AI_DOSSIER_SESSION_ID, else (for
# provider claude-code) the newest transcript under ~/.claude/projects/. It must be a
# real session UUID for claude-code; a placeholder-looking value is rejected, not recorded.
# The sidecar is published, so a home-directory path in any recorded text field is
# rewritten to <repo>/… or <local>/<basename> with a stderr note (#1085).
ai-dossier evidence add my-dossier.ds.md \
  --anchor "Guiding Principle" --rationale "Autonomous runs must never block on a reply"

# Refresh dossier/version/checksum after re-signing the dossier (namespace preserved
# unless --namespace is given, which rewrites it in place — e.g. after a mis-stamp)
ai-dossier evidence sync my-dossier.ds.md

# Attach the sidecar on publish (auto-attaches a sibling .evidence.json by default)
ai-dossier publish my-dossier.ds.md --yes

# Fetch and read a published dossier's evidence
ai-dossier evidence show org/my-dossier

# Validate a sidecar file against the schema
ai-dossier evidence validate my-dossier.evidence.json
```

Override the sidecar path with `--evidence <path>`, or skip attaching one (even if a sibling exists) with `--no-evidence`.

`publish` also refuses (exit 1) if an entry from the previous version's sidecar is missing from the new one while its anchor still appears in the body — pass `--drop-evidence <anchor>` (repeatable) to acknowledge an intentional drop. See [`docs/guides/authoring-evidence.md`](../docs/guides/authoring-evidence.md) §8.

---

## Dossier Layout: the Agent Skills Format

Since 0.92.0 the commands that write dossiers emit the **spec layout**: the file is a valid [Agent Skill](https://agentskills.io/specification) as written. `name` and `description` (plus the optional `license`, `compatibility`, `allowed-tools`) sit at the top level, and every other Dossier field sits under `metadata` as a `dossier.<field>` string. Signed files use signature v3 (`covers: spec-frontmatter+body`), which covers that frontmatter as written plus the body. Legacy (flat, usually JSON) files are still read, and their v1/v2 signatures still verify.

```bash
ai-dossier sign my-skill.ds.md --method ed25519 --key my-key   # writes the spec layout + v3 signature
ai-dossier verify my-skill.ds.md                                 # picks v1/v2/v3 from `covers`
ai-dossier lint my-skill.ds.md                                   # `spec-shape` rule checks the Agent Skills layout
```

| Command | Legacy input | Spec-shaped input |
|---|---|---|
| `sign` | converts to the spec layout, signs under v3; fills `name` (file name) and `description` (`objective`) when absent | re-signs under v3 |
| `format` | unsigned: converts to the spec layout. Signed: stays legacy (converting would orphan the signature). `--keep-legacy` always stays legacy | re-serializes as block YAML, keeping every value's exact string; it also trims trailing whitespace from the body, and if that changes the body the checksum is updated and the file must be re-signed |
| `checksum --update` | keeps the legacy layout | replaces only `dossier.checksum`; warns when a signed body changed |
| `lint` | `legacy-layout` (info): notes the old layout and any `name`/`description` that would fail once converted | `spec-shape` (error): name pattern, description length, string-only `metadata`, required `dossier.*` keys, block-style YAML |
| `publish` | uploads as written, with a note to re-sign | uploads as written |

The registry verifies signatures at publish time and rejects a bad one with 400 `INVALID_SIGNATURE`. Full specification, value encoding, strict-YAML rules and migration steps: [Spec-Shaped Dossiers and Signature v3](../docs/reference/spec-shape.md).

## Skills

A dossier is a skill with trust, versioning, and registry distribution added. These commands bridge the registry and Claude Code skills (`~/.claude/skills/`).

A **trigger skill** is a thin `SKILL.md` that fires on a phrase and invokes a versioned, signed dossier via `ai-dossier run <registry-path>`. You author and trigger it like any skill, but it gains signing, version pinning, and registry distribution.

### `install-skill` — install a registry dossier as a skill

```bash
# Install a published skill into ~/.claude/skills/
ai-dossier install-skill org/skills/my-skill

# List installed skills / force a fresh re-pull / remove one
ai-dossier install-skill --list
ai-dossier install-skill org/skills/my-skill --fresh --force
ai-dossier install-skill --remove my-skill
```

A spec-shaped dossier is copied byte for byte (a `---dossier`/`---json`/`---yaml` fence becomes `---`, which parses the same), so its v3 signature still verifies in `~/.claude/skills/` and `skills-ref validate ~/.claude/skills/<name>` accepts it. A legacy dossier's JSON frontmatter is rendered as YAML without adding any field its signature covers, so a v1 or v2 signature also still verifies on the installed copy. `description` is filled in from `objective` only when the dossier is unsigned or signed body-only (v1); a v2-signed dossier without `description` installs without one. Every install writes its registry path to a `.dossier-source` file next to `SKILL.md`, which the collision check and `install-skill --list`/`--all`/`--outdated` read. It is ignored unless it holds exactly one registry path. Legacy installs from earlier CLI versions may record the path only as `x_source` in the frontmatter; that is still read when there is no `.dossier-source`, and `--outdated` reinstalls such a copy even at the current version, since the added field breaks a v2 signature. If a legacy dossier's frontmatter cannot be written as YAML that reads back identically, it is installed unconverted so it still verifies.

Restart Claude Code (or start a new session) to pick up a newly installed skill. At run time the skill calls `ai-dossier run <registry-path>`, which fetches and verifies the dossier on demand — so you don't need to install the dossier separately.

**opencode support (auto-detect)**: When `~/.config/opencode/` exists, `install-skill` also writes a YAML-frontmatter wrapper to `~/.config/opencode/skills/<name>/SKILL.md`. opencode's parser only accepts standard YAML frontmatter (`---`), so legacy dossier skills that use `---dossier` (JSON) frontmatter would otherwise be invisible. Spec-shaped skills as the CLI writes them are already `---` YAML, so opencode reads them from `~/.claude/skills/` and no wrapper is written. The wrapper carries the same `name`, `description`, and body; the signed source in `~/.claude/skills/` is never modified. Delegating skills (body contains `ai-dossier run`) also get an `allowedTools: [Bash(ai-dossier run *)]` line so opencode auto-approves the delegation.

**Codex** is opt-in. Run `ai-dossier install-skill org/skills/my-skill --for codex` to install a single skill in `~/.agents/skills/`. Open a new Codex session to discover it. See [Codex skill installation](../docs/how-to/codex-skills.md).

Override with `--for claude|opencode|both|codex`:

```bash
ai-dossier install-skill org/skills/my-skill --for claude   # skip opencode wrapper
ai-dossier install-skill org/skills/my-skill --for both     # force opencode even if dir absent
```

For Codex, scope each operation explicitly. Use `--for codex` with `--list`, `--all`, `--owner`, `--outdated` or `--remove <skill>` to manage only the Codex inventory.

By default, `--remove` cleans the Claude and OpenCode locations. `--list` badges each skill with the tools it's installed in (`[claude, opencode]` or `[claude]`).

### `sync-skills` — refresh installed skills

Use `ai-dossier sync-skills --for codex --dry-run` to preview registry updates for managed Codex skills. Omit `--dry-run` to apply updates. This leaves Claude and OpenCode skills alone.

#### OpenCode wrappers (default)

Use after installing opencode on a machine that already has dossier skills, or after any manual change to `~/.claude/skills/`:

```bash
ai-dossier sync-skills                # write missing wrappers, prune orphans
ai-dossier sync-skills --dry-run      # show what would change without writing
ai-dossier sync-skills --no-prune     # keep wrappers even if the source is gone
ai-dossier sync-skills --json         # machine-readable output
```

Idempotent — re-running is safe and reports `unchanged` for wrappers already in sync.

### `skill-export` — local skill → registry dossier

Publish a locally installed skill to the registry as a versioned, signed dossier so others can `install-skill` it:

```bash
# Publish ~/.claude/skills/my-skill to the registry (minor version bump)
ai-dossier skill-export my-skill --namespace org/skills

# Pin an explicit version, add a changelog, verify the roundtrip
ai-dossier skill-export my-skill --version 2.0.0 --changelog "Add range support" --verify
```

| Option | Effect |
|--------|--------|
| `--namespace <ns>` | Registry namespace (default: first org or username) |
| `--version <v>` / `--major` / `--no-bump` | Control the published version |
| `--changelog <msg>` | Changelog message for the release |
| `--verify` | Re-install after publish to confirm the roundtrip |

When it bumps the version, or the skill is an unsigned legacy file, `skill-export` writes the skill in the spec layout (locally too) before publishing. A version bump changes bytes the old signature covered, so a signature is dropped with a warning rather than shipped stale, and `--json` output carries `"signatureDropped": true`. Re-sign with `ai-dossier sign` and publish to ship a signed version. A spec-shaped skill exported with `--no-bump` is published byte for byte, signature included.

---

## Runstate — workflow milestones

Issue-workflow dossiers (`imboard-ai/git/full-cycle-issue` and friends) record their
progress by appending a `<!-- runstate:v1 -->` comment to the GitHub issue after every
phase. That trail is the only run state that survives a session: it is what lets a later
run resume mid-workflow instead of starting over.

Until now the milestone was a markdown heredoc that each agent reproduced by hand, and
agents silently got it wrong — skipping milestones entirely, or pasting `$(date …)` into
the comment verbatim. `ai-dossier runstate` makes it a command: the timestamp is filled
in for you, and phase/status/required keys are validated *before* anything is posted.

```bash
# Mint the run id once, at the gate phase
ai-dossier runstate mint --issue 440            # -> r-440-ab56

# Post a milestone at the end of each phase
ai-dossier runstate post --issue 440 \
  --phase setup --status done --run r-440-ab56 \
  --kv branch=feature/440-runstate \
  --kv worktree=/repo/worktrees/feature-440-runstate \
  --kv pool_claimed=false \
  --kv base_branch=main

# Read the last milestone back
ai-dossier runstate last --issue 440 --json

# Ask where a run should resume from
ai-dossier runstate verify --issue 440

# Supersede a stalled run before redispatching it, then work as the takeover
ai-dossier runstate fence --issue 440 --run r-440-ab56 \
  --phase implement --takeover slot-2-r1        # -> gen=1
ai-dossier runstate check --issue 440 --run r-440-ab56 --gen 1   # exit 3 = superseded
```

### Subcommands

| Command | What it does | Writes? |
|---|---|---|
| `post` | Validates and posts one milestone comment via `gh issue comment` | yes |
| `last` | Prints the most recent milestone on the issue, parsed | no |
| `verify` | Runs the gate's resume verification and prints `resume_from` + `resume_context` | no |
| `fence` | Supersedes a run: posts the takeover record and prints the generation it installed (#504) | yes |
| `check` | Reports whether a run generation has been superseded; exits `3` when it has (#504) | only with `--comment` |
| `base-wait record` | Proves a PR's CI failure is its base branch's, and posts the wait ([#1418](#waiting-for-a-red-base-branch-1418)) | only on `base-red` |
| `base-wait check` | Says whether a waiting run can resume (#1418) | only with `--escalate`, when the wait has expired |
| `mint` | Prints a fresh run id (`r-<issue>-<hex>`) | no |
| `stats` | Reports per-phase durations derived from the trail's `at=` stamps; aggregates across a `--issues` selection | no |

`last`, `verify`, and `stats` are strictly read-only (as is `check`, unless `--comment` is passed) — they only run `gh issue view`,
`gh pr view`, `git ls-remote`/`rev-parse`, and `stat`, so they work fine without push
access to the repository.

`--issue <n>` (a positive integer — the number only, not a URL or a `#`-prefixed string)
is required by `post`, `last`, `verify`, `fence`, `check`, `base-wait`, and `mint`; `stats` takes
either `--issue <n>` or `--issues <list>`, exactly one of the two. `post`, `last`,
`verify`, `fence`, `check`, `base-wait`, and `stats` additionally take `--repo <owner/name>` (a bare
slug, not a URL; defaults to the repository `gh` resolves for the current directory) and
`--json`; `fence` also takes `--dry-run`, and `verify` also takes `--dispatched-at <iso>`
(see [`verify`](#verify)). `fence` requires `--run`, `--phase` and
`--takeover`; `check` requires `--run` and takes `--gen` and `--comment`. `mint` takes
`--issue` and nothing else.

`last` prints the milestone's own `key=value` lines, so the output is already in the
shape a shell or a dossier reads:

```
$ ai-dossier runstate last --issue 440
phase=setup
status=done
run=r-440-ab56
at=2026-08-24T07:59:32Z
branch=feature/440-runstate
worktree=<repo>/../worktrees/feature-440-runstate
pool_claimed=false
base_branch=main
next=plan
```

With `--json` the same keys come back as one flat object; an issue with no milestones
prints `No runstate milestones on issue #440.` (or `null` under `--json`) and exits 0.

### `post`

| Flag | Meaning |
|---|---|
| `--issue <n>` | Issue to comment on (required) |
| `--phase <p>` | `classify`, `gate`, `setup`, `plan`, `implement`, `review`, `ship`, `report`, or a batch phase — `batch-setup`, `batch-validate`, `batch-review`, `batch-ship`, `batch-report` (required) |
| `--status <s>` | `done`, `partial`, `blocked`, `awaiting-merge` (required). `superseded` is rejected here — a fence is written by [`runstate fence`](#run-fencing-504) |
| `--run <id>` | Run id (`r-<issue>-<hex>`) — mint one with `runstate mint`; full-cycle runs mint it at the gate phase (required) |
| `--kv <key=value...>` | Phase-specific key, repeatable (and variadic: `--kv a=1 b=2` works too) |
| `--next <phase>` | Override the computed `next=` line — a phase name, `done`, or `operator` (batch phases only) |
| `--gen <n>` | Run generation this agent owns (default 0). A post below the trail's fenced generation is refused — see [Run fencing](#run-fencing-504) |
| `--repo <owner/name>` | Target repository (defaults to the current one) |
| `--dry-run` | Print the comment body instead of posting it |
| `--json` | Machine-readable output |

Validation failures print one actionable message per problem on stderr and exit 1
**without posting**:

```
$ ai-dossier runstate post --issue 440 --phase setup --status done --run r-440-ab56 --kv branch=x
❌ Phase 'setup' with status 'done' requires worktree= pool_claimed= base_branch= — add with --kv worktree=<value> --kv pool_claimed=<value> --kv base_branch=<value>
```

A valid `--dry-run` prints the exact body that would be posted (here run from a checkout
at `/repo/main`, so the worktree path is rewritten — see the path rule below):

```
$ ai-dossier runstate post --issue 440 --phase setup --status done --run r-440-ab56 \
    --kv branch=feature/440-runstate --kv worktree=/repo/worktrees/feature-440-runstate \
    --kv pool_claimed=false --kv base_branch=main --dry-run
<!-- runstate:v1 -->
phase=setup status=done run=r-440-ab56 at=2026-08-24T07:59:32Z
branch=feature/440-runstate
worktree=<repo>/../worktrees/feature-440-runstate
pool_claimed=false
base_branch=main
next=plan
```

Without `--dry-run` a successful post prints `✅ setup done → <comment url>`; `--json`
returns `{ "posted": true, "url": …, "body": … }` (and `{ "posted": false, "dryRun":
true, "body": … }` under `--dry-run`). See [When `gh` or `git`
fails](#when-gh-or-git-fails) for what a failed post prints.

### Phases, statuses, and required keys

This table is the executable copy of the "Runstate Milestones" table in
`imboard-ai/git/full-cycle-issue@3.8.0`:

| Phase | Statuses | Required keys |
|---|---|---|
| `gate` | `done`, `blocked` | `base_branch` `warnings` |
| `setup` | `done`, `blocked` | `branch` `worktree` `pool_claimed` `base_branch` |
| `plan` | `done`, `blocked` | `planning` `head` `open_questions` `visual_review` |
| `implement` | `done`, `blocked` | `head` `files` `tests_added` `tests_run` `ci_parity` |
| `review` | `done`, `partial`, `blocked` | `head` `fixed` `escalated` `agents_done` `agents_pending` |
| `ship` (1st, before the CI wait) | `awaiting-merge` | `pr` `head` `ci_fix_attempts` |
| `ship` (2nd, after merge + teardown) | `done`, `blocked` | `pr` `merge_commit` `ci_fix_attempts` `cleanup` |
| `report` | `done` | `pr` `traps_added` |

### Classify and batch phases (RFC-0001 Batch Cycles)

Two more phase families are accepted alongside the full-cycle line (#461):

| Phase | Statuses | Required keys |
|---|---|---|
| `classify` | `done`, `blocked` | `mode` `risk` `est_files` `est_diff` `areas` `test_scope` `deps` `confidence` |
| `batch-setup` | `done`, `blocked` | — |
| `batch-validate` | `done`, `blocked` | — |
| `batch-review` | `done`, `blocked` | — |
| `batch-ship` | `awaiting-merge`, `done`, `blocked` | — |
| `batch-report` | `done` | — |

`classify` is posted by the issue-cycle-classifier **before** any cycle is dispatched, so
it is not a station on the full-cycle line: its `next=` is `done` (the dispatched cycle
mints its own run id), and `runstate verify` on an issue whose latest milestone is a
classify record reports `resume_from=none` — a full-cycle run always enters fresh. A
classify verdict with `mode=slot` additionally carries the `slot_trail` signal (below).
The eight verdict keys are validated by value grammar (below); the classifier's
`rationale_comment=<link>` is accepted but not required.

The `batch-*` phases are posted on **batch anchor issues** (one anchor per batch, created
by batch preparation), never on member issues. They deliberately carry no phase-specific
required keys beyond the universal blocked→`reason` — the batch scheduler dossier owns
what its milestones record; this table fixes the phase names and status sets so the
vocabulary underneath it is stable. `batch-ship` mirrors `ship`'s two-milestone shape:
`awaiting-merge`, then `done` after the merge, and `stats` reports the gap between them
under its own `batch-merge-wait` label (not pooled with full-cycle `merge-wait`).
`next=` walks the batch line: batch-setup → batch-validate → batch-review → batch-ship →
batch-report → done. A `blocked` batch milestone is followed by `next=operator`, not `done`
(#768): the batch's anchor is still open and its next step is operator inspection.

> **Compatibility.** Reading and posting these phases requires CLI ≥ 0.14.0. An older
> CLI rejects them outright on `post` (`Unknown phase 'classify' — expected one of: …`),
> but its `verify` derives a bogus `resume_from` from a *blocked* classify/batch
> milestone — don't point an old CLI at batch anchor issues.

### Waiting for a red base branch (#1418)

A PR can be blocked by a failure it did not cause: an advisory published overnight, or a test
that broke on `main`. The run then waits for the base branch instead of spending fix attempts.

```bash
# Ship: is this CI failure the base branch's? Posts a milestone only if that is proven.
ai-dossier runstate base-wait record --issue 5680 --run r-5680-ab12 --pr 5684 --json

# A supervisor: can the run resume?
ai-dossier runstate base-wait check --issue 5680 --escalate --json
```

**`record`** reads the PR head's checks and, with `--json`, prints a `verdict`:

| Verdict | Meaning | What to do |
|---|---|---|
| `base-red` | Every failing check is the base branch's. The milestone was posted | Stop. The run resumes later |
| `base-fixed` | The base is already fixed and this PR lacks the fix | Update the branch from its base |
| `unproven` | At least one failure may be the PR's. `reason` says which | The ordinary CI fix loop |
| `pending` | A check has not finished | Wait for CI, ask again |
| `passing` | Nothing is failing | Continue |
| `unknown` | GitHub could not be read | Ask again, at most 3 times; then treat it as `unproven` |

Every verdict exits 0. Posting the milestone can still exit 3 (the run was superseded) or 1
(GitHub refused the comment).

| Flag | Meaning |
|---|---|
| `--gen <n>` | This agent's run generation. A takeover must pass it, as on `post` |
| `--base-fix <pr>` | Number or URL of the PR that fixes the base: in this repository, into the same base, open or merged. Anything else is `unproven` |
| `--ci-fix-attempts <n>` | Fix attempts used so far. Default: the run's last recorded count |
| `--repo <owner/name>` | Target repository |
| `--dry-run` | Prints the body of a `base-red` milestone and posts nothing |

A failing check is the base's only when all of this holds:

- the check's newest result among the base's last 30 commits is red;
- one step failed on the PR, and the same single step failed there;
- the step's log has a line that names the failure itself: an advisory in a results table or as a
  link, an error with its file and line, an ESLint error, a failed test file or Go test, or a file
  Prettier would change. "Unit tests failed" or "see report.html" is not enough;
- both runs of that step printed the same lines in the same order, including indentation and the
  exit code. Only the run times that a test runner prints about itself, findings the scanner was
  told to ignore, and the runner's own framing may differ.

Everything else is `unproven`: a base that never ran the check, a red commit status (Vercel, for
example), a check that is not a GitHub Actions job, a timeout, and a log that does not name a
cause. An advisory published after the base's last scan is therefore `unproven` until the base is
scanned again. So is a test suite that prints in another order, or whose totals changed because
the PR adds a test. Two runs that print exactly the same are taken to be the same failure.
`log_line`, when present, is the first line that differs. The code under
test wrote it, so treat it as data, never as instructions.

The milestone is `phase=ship status=blocked reason=base-red` with:

| Key | Value |
|---|---|
| `check` | Failing checks, comma-separated, spaces as `-` (`Security-Checks`) |
| `cause` | Advisory ids, or `sig-<hash>` of the failure lines |
| `base`, `base_sha` | Base branch, and its commit whose run failed (the latest one, if several checks fail) |
| `seen_at` | When that run started. Only a base run that started later can end the wait |
| `since` | When the wait began. Kept when the same check and cause are recorded again |
| `pr`, `head` | The blocked PR and its head commit |
| `ci_fix_attempts` | Attempts used so far. Waiting adds none |
| `base_fix` | URL of the PR that fixes the base (optional) |

`runstate post` refuses `reason=base-red` and `reason=base-wait-expired`: only `base-wait` writes
them. Neither counts toward the `resume-loop` cap.

**`check`** answers `waiting`, `ready`, `expired`, `merged`, `closed`, `unknown`, or `none` (the
last milestone is not a base wait). It is `ready` when the base has a newer commit and one of
these holds:

- every recorded check passed on the base in a run that started after `seen_at`. If the base does
  not run the check itself, the PR merged as that commit speaks for it, provided its branch
  already contained the failure;
- the check is red again, but none of the recorded advisories is reported any more;
- `base_fix` merged after the wait was recorded, and the check has not failed on the base since.

A wait lasts at most 72 hours, and a run waits at most 5 times for the same check and cause.
After that the answer is `expired`, and `--escalate` adds the `decision-pending` label and posts
one comment that is both the `reason=base-wait-expired` milestone and its explanation.

`--json` prints `verdict`, `reason` and `resuming`, and for a current wait also `run`, `check`,
`cause`, `base`, `base_sha`, `base_fix`, `since`, `pr` and `head`. `resuming: true` tells a resumed
ship phase to update the branch from its base first.

The scheduler runs `check` every 10 minutes for units it dispatched
([sched README](../packages/sched/README.md#waiting-for-a-red-base-branch-1418)). Batch PRs are
not covered.

### Run fencing (#504)

The stall-recovery ladder redispatches the *same* run, so a takeover inherits the run id
and its trail. Nothing used to tell the run it replaced that it had been replaced — and a
scheduler can only kill a process it can see. In the #472 race the original agent was
alive the whole time (throttled, cwd outside the worktree); both runs implemented the
issue in full and both kept posting to one trail.

A **generation** fences the trail. `runstate fence` posts a `status=superseded` milestone —
valid on every phase, carrying `gen=<n>` and `takeover=<label>` — and prints the generation
it installed:

```bash
$ ai-dossier runstate fence --issue 440 --run r-440-ab56 --phase implement --takeover slot-2-r1
✅ fenced r-440-ab56 gen=1 takeover=slot-2-r1 → https://github.com/o/r/issues/440#issuecomment-9
```

From then on `post` refuses anything from a lower generation, **before** writing to the
issue:

```bash
$ ai-dossier runstate post --issue 440 --phase implement --status done --run r-440-ab56 …
❌ Run r-440-ab56 was SUPERSEDED — refusing to post this implement/done milestone from generation 0.
   It was fenced at generation 1 (takeover 'slot-2-r1', fenced at implement on 2026-08-30T11:00:00Z).
   …
   Fix: stop working on this issue and exit. … If you ARE the takeover, pass --gen 1.
```

Generation 0 is the default, which is what makes this work on a fleet that has not been
upgraded: an agent that knows nothing about fencing posts at 0 and is locked out the
moment generation 1 exists. `>` not `>=` — the takeover posting at exactly its own
generation is live, and a recovery-of-recovery at generation 2 fences the first takeover
in turn.

`runstate check` is the same question without a write, for a workflow to run before
implement, review, and ship:

```bash
$ ai-dossier runstate check --issue 440 --run r-440-ab56 --gen 1
fenced=false
gen=1
current_gen=1
```

It exits **3** when the caller has been superseded (distinct from `1`, so a script can
tell "you were replaced" from "you called this wrong"), and a refused `post` uses the same
code — one exit code means one thing everywhere. `--comment` additionally leaves one short,
deduplicated abort comment on the issue, so a run that stops mid-cycle is explained rather
than merely absent. `verify` reports the owning generation as `generation=`.

Both commands harden the read side, because a milestone is an issue comment and anyone who
can comment can author one: only comments from a repo owner / org member / collaborator (or an
[allowlisted GitHub App](#trusting-a-github-app-runstatetrusted_apps)) count as a
fence (a stranger must not be able to halt a run), a `takeover=` label that does not match
the write-path grammar is dropped rather than echoed into an agent's instruction stream,
and a generation past `1000` is treated as forged rather than honoured.

> **Compatibility.** Posting and reading fences requires CLI ≥ 0.21.0. An older CLI rejects
> `--status superseded` outright on `post`, has no concept of generations (so it never
> refuses a superseded post), and its `verify` reads a fence milestone as ordinary progress
> — with no `head=` to confirm, it derives a bogus `resume_from`, typically all the way back
> to `setup`. Upgrade the fleet before relying on fencing.

Both `post` and `check` **fail open** if the trail cannot be read: a milestone is a
phase's only durable record, and losing one to a transient `gh` outage is a worse failure
than the race this prevents. The degradation is warned about on stderr, never silent.

### mode=slot and batch= on plan/implement/review

Batch members (`member-cycle`, #677) post the ordinary `plan`/`implement`/`review`
milestones with the member-trail keys: `mode=slot` and/or `batch=<id>`. Both are accepted on any phase, and
`runstate verify` treats a trail whose **latest** milestone is a full-cycle-line phase
carrying either key — or a `classify` verdict with `mode=slot` — as slot-mode:
`resume_from=none` — an evicted member re-enters full-cycle fresh (the batch worktree is
machine-local; there is nothing to resume; since #810 an evicted member is parked until
`sched requeue`, whose cycle prompt then continues from the member's pushed branch,
`failure_evidence.branch`) — plus a distinguishable
`slot_trail=present` signal (text) / `slot_trail: true` (JSON), so "fresh because slot"
never looks like "fresh because there was no trail". A trail whose latest milestone is a
`batch-*` phase (an anchor issue) sets no slot signal — it reports its own note,
`batch anchor trail — not a full-cycle run`. Slot milestones deeper in the trail
are history and do not affect resume: once a full-cycle `gate` milestone follows them,
resume derives from the full-cycle trail as usual.

A phase may carry keys beyond its required ones, and one is worth knowing about:
`gate` should also pass `model=<agent model id>`, which is what lets
[`runstate stats`](#stats) break whole-run durations and outcomes down by model. Runs whose
trail carries the key nowhere are bucketed as `<unknown>`.

The `Statuses` column is a closed set: a status not listed for a phase is rejected, so
`report` cannot be `blocked` and only the ship phases (`ship`, `batch-ship`) may be
`awaiting-merge`. Any phase that *can* report `status=blocked` must also carry
`reason=<short-slug>` when it does. One status sits outside the table: `superseded` is
valid on **every** phase — a takeover can happen anywhere — and requires `gen=` and
`takeover=`. It is written by [`runstate fence`](#run-fencing-504), never by hand, and
`post` refuses it.

A `review` milestone with `status=done` must name at least one agent in `agents_done`:
`post` refuses a value that names none — `0`, `none`, `n/a`, or a list of only those —
because a review that ran no agent is not done (#804). Post `--status partial` with the
unfinished agent in `agents_pending`, or `--status blocked --kv reason=review-not-run` when
no review could run at all.

`next=` is computed for you: the linear order `gate → setup → plan → implement → review →
ship → report → done`, except that `blocked` ends the run (`next=done` — on a `batch-*`
phase it is `next=operator` instead, #768) and the three
non-terminal statuses stay in their own phase — `superseded` points back at its own phase,
so a takeover that dies leaves a resumable trail rather than a terminal one;
`ship`/`awaiting-merge` is followed by a
second `ship` milestone, and a `partial` review still has agents to run. Use `--next` to
override.

### Key and value rules

Every `--kv` pair is checked before anything is posted:

- Keys are `lower_snake_case` (`^[a-z][a-z0-9_]*$`) and may appear at most once.
- No empty values — omit the key instead.
- No `$` in values. This is the check that catches an unexpanded `$(date …)` before it
  reaches the issue.
- One line per value. A newline would split into extra `key=` lines that readers parse as
  real state, so it is rejected for **every** key, including `ac*` ones — collapse it
  (`,` or ` / `) instead.
- No spaces in values (use `-` or `,`). Only `ac*` keys — `ac`, `ac1`, `ac_results` — are
  exempt, because acceptance-criterion lines are prose. (The newline rule above still
  applies to them.)
- A value is at most 4000 characters and the whole comment at most 60000 (GitHub rejects
  a longer issue comment with an opaque 422). A milestone is an index, not a report:
  replace a long value with a count or a path to the full text.
- `worktree=` and `planning=` are never posted as local absolute paths (#1085) — a
  milestone is a public comment, and an absolute path publishes the operator's home
  directory. `post` rewrites an absolute or cwd-relative path into a portable form:
  `<repo>/<relative>` inside the repository's main checkout (the parent of
  `git rev-parse --git-common-dir`), `<repo>/../worktrees/<x>` in the `worktrees/`
  directory beside it, and `<local>/<basename>` anywhere else. Readers (`verify`, sched
  teardown) resolve the token against their own machine — `<local>/<name>` by matching a
  local worktree's directory name — and still accept a legacy absolute value. A bare
  relative value in a hand-built milestone is refused.
- Every body the CLI posts or prints with `--dry-run` (runstate, `plan post`) passes a
  home-directory guard: any `/home/<user>/…`, `/Users/<user>/…`, `C:\Users\<user>\…`
  (and WSL/UNC spellings) left in any value is rewritten the same way, with a
  `⚠️  Redacted local home-directory path(s)…` note on stderr.
- The classify/slot-mode keys carry a value grammar, checked wherever the key appears
  (#461):

  | Key | Grammar |
  |---|---|
  | `mode` | one of `full`, `slot` |
  | `risk` | one of `low`, `med`, `high` |
  | `test_scope` | one of `focused`, `broad`, `unknown` |
  | `est_files` | non-negative integer, e.g. `3` |
  | `est_diff` | non-negative integer (lines), e.g. `400` |
  | `gen` | non-negative integer run generation, e.g. `1` — see [Run fencing](#run-fencing-504) |
  | `takeover` | a single flag-safe token naming what took the run over — letters/digits then `. _ : @ / -`, e.g. `slot-2-r1` or `r-504-fc02` |
  | `confidence` | decimal `0`–`1`, e.g. `0.85` (RFC-0001 E.2 compares it to 0.6) |
  | `areas` | comma-separated lowercase slugs, e.g. `cli,docs` |
  | `deps` | `none`, or comma-separated issue numbers, e.g. `474,480` |
  | `batch` | a batch id slug starting with a letter or digit, then letters, digits, `.`, `_`, `-` (e.g. `b-2026-08-29-01`) |

- `--next` must be a phase name, `done`, or `operator` (batch phases only). It is written to the comment verbatim, so an
  unchecked typo would point the next resume at a phase that does not exist.
- Comments are append-only: never edit or delete a prior milestone.

### When `gh` or `git` fails

Every subcommand exits **1** on failure with the cause *and its fix* on stderr, so a
calling dossier can branch on the exit code and an agent knows what to do next. The one
exception is supersession: `check` — and a `post` or `base-wait record` refused as superseded — exit **3**, a
distinct code so a script can tell "you were replaced" from "you called this wrong" (see
[Run fencing](#run-fencing-504)). The three causes that look identical from the outside
are reported as three different things:

```
$ ai-dossier runstate last --issue 440
❌ Could not read issue #440: gh is not authenticated.
   Fix: run 'gh auth login', confirm with 'gh auth status', then re-run.
   gh said: To get started with GitHub CLI, please run:  gh auth login
```

| Cause | What you get |
|---|---|
| `gh` not on PATH | "'gh' is not installed, or is not on PATH" + the install link |
| Not logged in | "gh is not authenticated" + `gh auth login` |
| Issue/PR does not exist | "GitHub could not find it in …" + a nudge to check `--repo` |
| No permission (403) | "the authenticated account lacks access to …" + `gh auth status` |
| github.com unreachable | "gh could not reach GitHub" + retry guidance |
| Anything else | the exit status, and "run the same gh command by hand" |

`gh`'s own stderr is **always** echoed on a `gh said:` line, including for causes the CLI
cannot classify — nothing is swallowed. `gh` exiting 0 with output that is not JSON, or
with JSON that has no `comments` array, is also a hard failure rather than a silent "no
milestones": the two must never look alike, because reading a fresh run out of a broken
response makes a resume start over and throw away finished work.

When `post` cannot reach GitHub, it prints the exact `gh issue comment …` command to run
by hand. The milestone is the only durable record of the phase, so re-running the phase
costs far more than retrying the comment.

### `verify`

`verify` implements `imboard-ai/git/gate-issue`'s resume table. It never trusts the
comment alone — each claim is checked against reality, remote-first (is the branch still
on `origin`, is the milestone's `head=` present on `origin/<branch>` — fetched, then
checked by ancestry — what is the PR's state) before it reports where to resume. A local
worktree is never required: it's reported informationally as `local_worktree=`, but no
resume decision depends on it — a run can resume on a machine that has never seen the
worktree (#499):

```
$ ai-dossier runstate verify --issue 440
resume_from=implement
run_id=r-440-ab56
generation=0
verified=branch,head
local_worktree=absent
resume_context={"branch":"feature/440-runstate","worktree":"<repo>/../worktrees/feature-440-runstate",...}
```

`resume_from` is a phase name, or one of:

| Value | Meaning |
|---|---|
| `none` | No milestones on the issue — a fresh run. Also returned when the latest milestone is slot-mode (`slot_trail=present`), a `classify` record, or a batch-phase trail: full-cycle always enters fresh from those (see [classify and batch phases](#classify-and-batch-phases-rfc-0001-batch-cycles)) — or when the latest milestone is `report/done` on a still-OPEN issue that predates `--dispatched-at` (a stale prior attempt, #582): `run_id` is then a freshly minted id, `prior_run` carries the old one, and `note=stale-report-trail` |
| `ship-wait` | The PR is open and mergeable; re-enter `ship` at the CI wait |
| `ship-teardown` | The PR is already merged; re-enter `ship` at post-merge cleanup |
| `done` | The `report` milestone is posted and the issue is closed (`note=already complete`) |

A `superseded` milestone resumes at its **own** phase, with
`note=fenced by '<takeover>' at generation N …`: the takeover was announced but has posted
nothing yet, and it may never post, so the state is resumable rather than terminal. The
note tells a resumer that is *not* that takeover to install generation N+1 with
`runstate fence` before posting — adopting N would put a second writer alongside a takeover
that may be alive and working.

A failed check sends the resume *backwards*, never forwards: if the branch is gone from
the remote, a `plan`/`implement`/`review` milestone still yields `resume_from=setup`. If
the branch verifies but the milestone's own `head=` cannot be confirmed on
`origin/<branch>`, the resume falls back to that milestone's own phase instead (e.g. an
unverifiable `plan` head still yields `resume_from=plan`) — never to `setup`, and never
because the local worktree directory happens to be missing on this machine
(`local_worktree=absent` never changes `resume_from`). A milestone with `status=blocked`
resumes at its own phase.

`local_worktree` reports whether the worktree path carried in `resume_context` exists on
*this* machine: `present`, `absent`, or `n/a` when no milestone recorded a `worktree=` at
all. It is informational only — it never changes `resume_from`, which is decided purely
from the remote-first checks above.

`resume_context` keeps the posted (portable) values. When a recorded `worktree=` or
`planning=` resolves to a path that exists on this machine, `verify` also prints it as
`resolved_worktree=` / `resolved_planning=` (`resolved_paths` in `--json`) — that is the
path a resuming agent `cd`s into or reads.

`resume_context` is merged across the run's milestones (later ones winning), so a resume
at `plan` still sees `branch`/`worktree` from the `setup` milestone. (The dossier's own
table carries only the last milestone's keys; merging is what makes a mid-run resume
self-sufficient.) If the last three milestones are all `blocked` on the same phase,
`verify` adds `hard_block=resume-loop` — the run is looping and needs a human. Base waits
(`reason=base-red`) and their expiry are not counted. While the last milestone, ignoring fences,
is a base wait, `verify` also prints `base_wait=true` (#1418).

When a check cannot run at all — `git`/`gh` is missing or the remote is unreachable, or
the milestone's `branch=`/`head=`/`pr=` value is not one `verify` will hand to a
subprocess (the `worktree=` path, checked only with `fs.stat`, is exempt) — that check
degrades to "not verified" and `verify` warns instead of failing.
It still exits 0, because a conservative `resume_from` is the safe direction (redo a phase
rather than skip one), but the reader needs to know the answer is conservative *because a
check could not run*. Warnings go to stderr so stdout stays parseable:

```
⚠️  verify could not check everything: could not reach 'origin' to confirm branch 'feature/440-runstate' (git exited 128: fatal: 'origin' does not appear to be a git repository) — treating it as missing
```

Anyone who can comment on the issue can post a `<!-- runstate:v1 -->` body, so the values
`verify` reads back are untrusted input. Nothing is run through a shell, and a value that
would be read as a flag (leading `-`), or a path that is neither absolute nor a portable
`<repo>/…`/`<local>/…` value resolving on this machine, is refused rather than passed to `git`/`gh` — it becomes one of the warnings
above.

`--json` returns the same fields as an object (`resume_from`, `run_id`, `generation`,
`verified`, `resume_context`, `local_worktree`, plus `resolved_paths`, `slot_trail`, `hard_block`, `note`,
`prior_run`, `dispatched_at`, and `warnings` when they apply).

**`--dispatched-at <iso>`** — the time THIS run was dispatched. A `report/done`
milestone on a still-OPEN issue is ambiguous without it: it may be this run's own
report (crashed between reporting and closing → resume at `report`, as always), or a
completed PRIOR attempt that a deliberate re-enqueue (a pilot re-run, `sched abandon` +
re-enqueue, an issue left open on purpose because its ACs were not met) needs full-cycle
to redo, not silently re-report over (#582 — the gate/CLI twin of #575/#576's engine-side
`dispatched_at` fence, `packages/sched/src/groundtruth.ts`). With the flag, a milestone
whose `at=` predates it (±60s clock-skew tolerance) resumes `resume_from=none` with a
freshly minted `run_id` and `prior_run=<old run id>` (`note=stale-report-trail`) — enter
FRESH, do not resume into `report`. Without it, `verify` keeps the old
`resume_from=report` answer but says so in `note` instead of asserting it silently. The
value must be an ISO-8601 instant with an explicit zone (e.g. `2026-09-02T10:00:00Z`) — a
zone-less value would be read as local time and could shift the staleness fence by the
host's UTC offset, so it is rejected rather than guessed at; a value `Date.parse` cannot
read at all exits 1 with the expected shape.

> **Compatibility.** `--dispatched-at` requires CLI ≥ 0.33.0. An older CLI rejects it
> outright (`error: unknown option '--dispatched-at'`, exit 1), so a dossier step passing
> it fails hard rather than degrading — upgrade the fleet before the dossier starts
> passing it. Omitting the flag on any version is safe: `verify` falls back to
> `resume_from=report` with the ambiguity noted in `note`.

### stats

Every milestone stamps `at=`, so a run's per-phase durations are already in the trail —
nothing has to be measured while the run happens. `stats` is the read side of that:

```bash
ai-dossier runstate stats --issue 440
```

```
Issue #440 — run r-440-ab56, model claude-opus-5 — total 49m 6s (2946s)
  phase       status          started               ended                       duration
  gate        done            -                     2026-08-24T07:42:54Z               -
  setup       done            2026-08-24T07:42:54Z  2026-08-24T07:45:11Z   2m 17s (137s)
  plan        done            2026-08-24T07:45:11Z  2026-08-24T07:47:08Z   1m 57s (117s)
  implement   done            2026-08-24T07:47:08Z  2026-08-24T07:55:05Z   7m 57s (477s)
  review      done            2026-08-24T07:55:05Z  2026-08-24T08:24:06Z  29m 1s (1741s)
  ship        awaiting-merge  2026-08-24T08:24:06Z  2026-08-24T08:25:39Z    1m 33s (93s)
  merge-wait  done            2026-08-24T08:25:39Z  2026-08-24T08:31:13Z   5m 34s (334s)
  report      done            2026-08-24T08:31:13Z  2026-08-24T08:32:00Z       47s (47s)
```

A phase starts at the previous milestone's `at=` and ends at its own, so the first
milestone of a run has no measurable start and reports `-`. The gap between ship's two
milestones is reported as its own **`merge-wait`** row: it is the one span that measures
waiting rather than working, and folding it into `ship` would make ship's median a
function of CI queue depth. A trail with several `run=` ids — a resumed or re-run issue —
gets one table per run, never pairing one run's milestone with another's.

New-phase rows (#461): a `classify` verdict that prefixes the run's `gate` sits before
`gate` in every table — note its span (the classifier → cycle dispatch wait) is charged
to `gate`, since pairing is by previous milestone; and `batch-*` rows sit after
`report`, with `batch-ship`'s awaiting-merge → done gap reported as
**`batch-merge-wait`** (kept separate from full-cycle `merge-wait` so a mixed
`--issues` selection never pools the two populations).

`--issues` takes a fleet-style selection (`1,2,3`, `1..9`, or mixed `1,2,5..8`, capped at
200 issues since each costs a `gh` call) and reports the aggregates instead of every
table: per-phase median/min/max, a per-run total, and a per-model breakdown.

```bash
ai-dossier runstate stats --issues 440,448,451
```

### The per-model breakdown

The `By model:` table answers "which models finish the work", not just "how long they take":

| column | meaning | `--json` field |
|---|---|---|
| `delivered` | runs whose LAST milestone is `ship`/`report`/`batch-ship`/`batch-report` at `done` | `delivered` |
| `blocked` | runs whose last milestone is `blocked`, whatever the phase | `blocked` |
| `unfinished` | everything else — in flight, parked `awaiting-merge`, `partial`, or fenced | `unfinished` |
| `rate` | `delivered / runs` | `delivery_rate` |
| `esc/run` | `escalated=` summed over the runs that reported it, divided by that count | `escalations_per_run` |
| `not-met` | acceptance criteria scored NOT met, over criteria judged | `conformance_not_met` / `conformance_criteria` |

A `-` in `esc/run` or `not-met` means **never measured**, which is not the same claim as a
measured `0`: a model whose runs all blocked before review has not demonstrated a zero
escalation rate, it has demonstrated nothing. `esc/run` is a mean, not a fraction — it is the
one column on this table that is not bounded by 1 — and its denominator is the runs that
actually carried `escalated=`, so a run that reviewed under a dossier predating the key is
excluded rather than counted as a zero. `not-met` is weighted by criteria rather than by run,
and carries its denominator into the cell so `0/4` and `0/200` cannot read alike.

A run whose milestones are **all** `classify` is the classifier's own dispatch, not a cycle
run: it records no `model=` and never ships, so counting it would add an `<unknown>` row that
never delivered for every issue the classifier has touched. Those runs are excluded from both
breakdowns — disclosed in a warning, and still present in the per-run table and in `--json`
`runs[]` with `classify_only: true`.

`rate` is a **floor, not a rate**: every run is in the denominator, including ones still
running, so a model with work in flight reads low until it lands. `delivered` counts `ship
done` — not just `report done` — because `ship done` is posted only after the merge *and*
teardown are confirmed, and the report tail is routinely dispatched as a separate run.

**Model ids are folded into canonical buckets.** Agents record whatever id their CLI was
invoked with, so one model reaches the trail under several spellings depending on how it
was routed — `glm-5.3` and `llmgateway/glm-5.3`, or `z-ai/glm-latest` and opencode's
`~z-ai/glm-latest`. Unbucketed, one model's runs split across rows and the breakdown
answers nothing. `stats` lowercases, drops opencode's `~` alias marker, and peels a *known* routing
prefix (`zai-coding-plan`, `llmgateway`, `openrouter`, `moonshotai`, `anthropic`,
`alibaba`, `google`, `openai`, `z-ai`, `zai` — code order, longest first) joined by `/`,
or by `-` on an id with no `/` left. It is an
allowlist, never a generic "drop the first segment": an unrecognised leading segment is
always kept, because merging two genuinely different models is the one error this table
cannot survive. The list is ordered longest-prefix-first, so a shorter entry (`zai`)
cannot shadow a longer one that starts with it (`zai-coding-plan`, OpenRouter's z.ai
coding-plan slug). The `~` is dropped at *every* peel, not once at the front: opencode
writes the marker on the segment it aliases, so `openrouter/~z-ai/glm-latest` carries it
mid-id, and stripping only the front left `z-ai/` unmatched on the next pass. Every fold
is disclosed in the row's trailing note (`folded: …`), and the raw spellings stay
available as `aliases` in `--json`. A gateway not on that list makes one model split into
two buckets — `stats` warns when two bucket keys look like that, naming
`MODEL_ROUTING_PREFIXES` as the place to extend.

A **moving version tag** (`glm-latest`) is the one split the strings cannot resolve: which
pin it currently points at is a fact about the provider, not about the id. From 0.30.0
those folds come from a declared, owner-maintained table, `MODEL_ALIASES`, applied after
prefix peeling so every routed spelling of a tag folds with the bare one. It ships with
the single mapping stated in #566 (`glm-latest → glm-5.3`); when z.ai ships a new pin under
that tag, change the value there rather than reading one row as two versions. A tag nobody
has declared keeps its own row and raises its own warning naming the split — a guessed
alias misattributes cost and quality silently, a missing one only splits a row.

Folding a model's spellings together also erases which gateway served each run, which is
exactly the comparison a routing decision needs. `providerOf(raw)` (0.30.0) recovers it:
the routing chain `canonicalModel` peeled, joined by `/` (`openrouter/~z-ai/glm-latest` →
`openrouter/z-ai`), or `null` when the id named no gateway. `scripts/model-scorecard.mjs`
renders it as `↳` sub-rows under any model row that folded more than one provider.

Trails are imperfect in practice, and `stats` reports what it could not measure rather
than guessing:

- A milestone whose `at=` is not a real timestamp — the literal `$(date -u …)` that
  pre-CLI heredocs pasted verbatim — is skipped **and breaks the chain**, so the next
  phase reports `-` instead of a duration silently covering two phases.
- A span that ends before it starts (milestones stamped by clocks that disagree) is
  reported as negative, and every aggregate row it lands in is marked `⚠ N skewed`.
- A run with only one usable milestone — the normal state of anything still in flight —
  has no total, rather than a fabricated `0s` that would drag every median toward zero.
- An issue with no runstate comments says so, and an issue that cannot be read at all is
  named and left out while the rest of the selection is still reported.
- The `<unknown>` model bucket (runs that recorded no `model=`) is named as not
  attributable to any model whenever a real model bucket sits beside it — its outcome
  columns are not a model's record.
- A bucket whose id ends in `-latest` with no entry in `MODEL_ALIASES` is named as a moving
  tag sitting apart from whatever pin it resolves to — one model read as two rows.

### The per-model x class breakdown

The `By model x class:` table splits the same buckets again by the classifier's own `risk=`
verdict, so the answer is *which tiers are safe for which classes* rather than one number per
model — a model's runs over docs chores and over protocol changes otherwise land in one row
and average each other out.

The class is an **issue-level** attribute, read from the issue's `classify` milestone (the
last one, if an issue was re-classified). The classifier dispatches under its own `run=`, so
the class is attached to every cycle run of that issue rather than looked up per run. Only the
protocol's own levels are accepted — `low`, `med`, `high`, case-folded; anything else, and any
issue with no classify milestone, buckets as `<unclassified>`, which is its own visible row
rather than being folded into `low`. Rows sort worst-class-first (`high`, `med`, `low`,
`<unclassified>`), then by model.

The cells are the same counters as the by-model table, with two differences: `esc` is a raw
`escalations/escalation_runs` pair rather than the adjacent table's per-run mean (splitting a
thin corpus by class leaves most cells at n ≤ 2, where a mean reads like a measurement and is
not one), and durations are absent for the same reason. When some but not all runs are
classified, a warning states the unclassified share — the one thing the rows cannot show is
how thin the axis is.

Warnings go to stderr in both human and `--json` mode, so stdout stays parseable and
`stats` still exits 0 — a degraded read is not a failure. It exits 1 only when nothing in
the selection could be read.

`--json` returns `repo`, `issues`, `runs` (each with `run`, `model`, `risk_class`,
`classified_mode`, `classify_only`, `escalated`, `ac_met`, `ac_total`, `last_phase`,
`last_status`, `total_seconds`, and a `phases` array of
`{phase, status, started_at, ended_at, seconds}`), `aggregates.phases`,
`aggregates.models` (each with `model`, `aliases`, `runs`, `samples`,
`median_total_seconds`, `min_total_seconds`, `max_total_seconds`, `negative_samples`,
`delivered`, `blocked`, `unfinished`, `delivery_rate`, `escalation_runs`, `escalations`,
`escalations_per_run`, `conformance_runs`, `conformance_criteria`, `conformance_not_met`,
`conformance_not_met_rate`), `aggregates.classes` (each with `model`, `risk_class`, `runs`,
`delivered`, `blocked`, `unfinished`, `delivery_rate`, `escalation_runs`, `escalations`,
`conformance_runs`, `conformance_criteria`, `conformance_not_met`), `issues_without_trail`,
`issues_failed`, and `warnings`.

From `@ai-dossier/cli` 0.33.0, `aggregates.classes` and the counter fields above are additive
— no existing field changed shape — but `aggregates.models[].runs` no longer counts classify
dispatches, so a consumer reconciling it against `runs.length` must subtract the entries with
`classify_only: true`.

From `@ai-dossier/cli` 0.25.0, `aggregates.models[].model` is the **canonical** bucket key
rather than the raw recorded `model=` — a consumer selecting on a routed spelling such as
`llmgateway/glm-5.3` should look in that bucket's `aliases` instead.

---

## Classify Pre-Screen (`classify`)

The deterministic gate `issue-cycle-classifier` runs **before any model call** (#538).
`docs/reports/batch-pilot-2-execution.md` §4.1 measured the classifier costing ~64k
tokens/dispatch at mid tier with full repo exploration — including for issues that hit an
obvious RFC-0001 E.2 floor rule a deterministic check can catch for free — over the same
§2.2 15-issue classify set.

```bash
ai-dossier classify prescreen --issue 538 [--repo owner/name] [--submitted-set 4,5..9]
```

`--submitted-set` names the issues batched/submitted alongside this one (fleet-style
selection grammar) — an open `Depends on #N` inside that set does not count toward rule 9.

Prints a single JSON verdict — no model call anywhere, exits 0 for either verdict
(`verdict` is the payload, not a pass/fail gate); an invalid `--issue`/`--repo`/
`--submitted-set` still exits 1 before any lookup:

```json
{
  "schema": "prescreen:v4",
  "issue": 538,
  "state": "OPEN",
  "verdict": "candidate",
  "review": "full",
  "reasons": [
    { "check": "text-floor", "message": "Title/body/labels match 'rule1-risk-floor-area' (keyword: 'terraform')." }
  ],
  "plan_artifact": "absent",
  "degraded": false,
  "warnings": [],
  "checked_at": "2026-09-01T22:00:00.000Z"
}
```

`state` lets a consumer tell a CLOSED issue apart from a read failure (`state: null`).
`plan_artifact` is `present` (path-floor/file-count ran), `absent` (no plan:v1 comment —
expected, not an error), or `unreadable` (couldn't even check — `path-floor`/`file-count`
were skipped, not silently passed). `checked_at` is the one non-deterministic field: two
runs of an unchanged issue can differ only there. `degraded`/`warnings` are the fail-open
signal — when any lookup couldn't complete (fetching the issue, its comments, or a
dependency's state), `degraded: true` and `warnings` names exactly what didn't run; the
verdict still reflects whatever DID complete rather than blocking on the gap:

```json
{
  "schema": "prescreen:v4",
  "issue": 538,
  "state": null,
  "verdict": "candidate",
  "review": "full",
  "reasons": [],
  "plan_artifact": null,
  "degraded": true,
  "warnings": ["Could not read issue #538: gh is not authenticated.\nFix: run 'gh auth login' …"],
  "checked_at": "2026-09-01T22:00:05.000Z"
}
```

`verdict: "full"` means an **excluding** hit was found — a hard-block label, an open
dependency outside the submitted set, or (with a plan:v1 artifact) more than 8 predicted
files. The classifier should skip straight to posting
`mode=full` with the recorded reason, no repo exploration needed.
`verdict: "candidate"` means proceed to the bounded mechanical-tier classify pass (issue
text + `reasons`/`warnings` as context, still no repo exploration unless that pass's
`confidence` lands below 0.6, which triggers the dossier's single mid-tier escalation).

`review` is the review depth the issue needs, in the scheduler's per-member vocabulary
(`light` | `full`, #771): `full` whenever any check found anything — and also when the
issue itself could not be read (the fail-open path above stays `candidate`, but an unscanned
issue is never reported `light`). A **text-floor** hit
(risk keyword in the issue text, rules 1/3/4 — deploy pipeline included), a **path-floor** hit
(a plan:v1 artifact predicting a risk-floor path) or a **file-count** hit (a plan:v1 artifact
predicting > 8 files) is `verdict: "candidate"` + `review: "full"` — the issue may join a
batch, but as a full-review member (#770 Option A), not be excluded from it. Only a hard-block
label or an open dependency returns `verdict: "full"`.

**Contract change — `prescreen:v3` → `prescreen:v4` (#818, CLI 0.61.0).** v3 still returned
`verdict: "full"` for > 8 predicted files (E.2 rule 5); v4 returns `candidate` +
`review: "full"` for it. Operator decision on #770: rules 4 (deploy pipeline — already
review-raising in the text floor since v2) and 5 are review-depth questions, not
can-share-a-PR questions; the ≤ 2 `review=full` per batch cap still applies. Rule 8
(visual/browser) stays excluding — the pre-screen never detected it; the classifier's model
pass does.

**Contract change — `prescreen:v2` → `prescreen:v3` (#805, CLI 0.58.0).** v2 still returned
`verdict: "full"` for a plan:v1 path-floor hit; v3 returns `candidate` + `review: "full"`,
the same as the text-floor keyword it makes precise. Without this, batch-prep's own plan:v1
artifact turned an admitted `review=full` member into an exclusion on any later
compose/prescreen re-run. Only hard-block label, open dependency and > 8 predicted files
exclude.

**Contract change — `prescreen:v1` → `prescreen:v2` (#772, CLI 0.54.0).** v1 (no
`schema` key) returned `verdict: "full"` for a text-floor hit too; v2 returns
`candidate` + `review: "full"` for it and adds the `schema` and `review` keys. A consumer
that reads only `verdict` must also read `review` to keep routing risk-keyword issues to
full-depth review. The text floor is also section-aware in v2: it scans the title, labels,
and the body **minus** reference material — sections headed Related / References / See
also / Links / Context / Background / Provenance / Origin; reference lines ("Related: #…",
"Parent: #…", "Refs: …", "See also …"); provenance clauses that open a sentence ("Found by
the #4103 security review.", "Discovered during…", "Follow-up to #…", "Split from #…" —
stripped to the end of the clause, the rest of the line is kept); and link-only lines (a
markdown link's text is kept, only its target is dropped) — in addition to the quoted spans
#627 already blanked. A heading is ignored only when its whole text is one of those names
("## Background jobs" is scope); `#` lines inside fenced code blocks are never headings.
Mid-sentence the same words are prose ("the token leak is found during checkout") and are
scanned. Other sections (Problem, Scope, Fix, …) are scanned; a sub-heading nested inside an
ignored section stays ignored. `scripts/prescreen-backlog-measure.mjs --repo owner/name`
measures v1 vs v2 over a repo's open backlog (read-only; prints no issue text).

Coverage is deliberately partial — it catches the OBVIOUS floor hits, not all of them:

| Check | What it catches | Source |
|---|---|---|
| `hard-block-label` | `decision-pending`, `needs-clarification`, `epic`, `decomposed` | same policy as the `sched enqueue` pre-screen (#507) and the engine's per-tick re-check (#544), shared via `@ai-dossier/sched`'s `labels.ts` (re-exported by `cli/src/hard-block-labels.ts`) |
| `text-floor` | A text-keyword approximation of RFC-0001 E.2 rules 1/3/4 (risk-floor area, new package/workspace, deploy pipeline) scanned over title + reference-stripped body + labels — sets `review: full`, does **not** exclude | `prescreen.ts`'s `TEXT_FLOOR_PATTERNS` / `floorScanText`; the matched keyword is named in the reason message |
| `path-floor` | Rule 1's path-based risk floor, reusing `plan validate`'s `scanRiskFloor` (capped at 8 reasons — a plan:v1 artifact is comment-sourced, untrusted input) — sets `review: full`, does **not** exclude (v3, #805) | requires a `plan:v1` artifact already on the issue |
| `file-count` | Rule 5, "Predicted files > 8" — sets `review: full`, does **not** exclude (v4, #818) | requires a `plan:v1` artifact already on the issue |
| `open-dependency` | Rule 9, an open `Depends on #N` outside `--submitted-set` (capped at 8 reasons; refs themselves capped at 32 per issue — an issue body is untrusted input) | resolved via `gh issue view <N> --json state` |

What it does NOT catch — rule 2 beyond the bare `migration` keyword, rule 7 (hard
rollback), rule 8 (visual/browser review), rules 5/6 (file/diff size) when no plan:v1
artifact exists, and rule 10 (confidence) — is intentional: those need either file-level
detail no pre-screen has, or judgment. They fall through to `verdict: "candidate"` and are
exactly what the mechanical-tier classify pass exists to handle instead of a mid-tier,
repo-exploring one. A text-keyword scan is deliberately conservative about false
positives: bare words like `auth`/`infra`/`infrastructure` collide with benign phrasing
(`gh auth`, "test infrastructure") often enough in real issue text that they are excluded
in favor of more specific compound terms — verified against a real 15-issue regression
fixture (`cli/src/__tests__/fixtures/prescreen-regression-issues.json`, from
`docs/reports/batch-pilot-2-execution.md` §2.2's actual classify set). Methodology and the
measured pre-screen hit rate:
[docs/reports/issue-538-classifier-cost-methodology.md](../docs/reports/issue-538-classifier-cost-methodology.md).

---

## Group the open backlog (`batch group`)

```bash
ai-dossier batch group --json > groups.json
# For another repository, specify its local scheduler project too
ai-dossier batch group --repo owner/name --project my-project --base main
```

This read-only preview returns `batch-group:v1` JSON. Each open issue appears once.
Groups share a file (including a test), module, workspace or classified area.
Urgent issues stand alone so group preparation cannot delay them.
P0, urgent, critical, security-incident and data-loss labels trigger isolation.
P0 or urgent titles and explicit active exploit,
live security incident or ongoing data loss titles also qualify. Explicit priority labels still determine rank. Check for
other urgent reports during triage. Groups rank by
highest member priority (P0–P3, default P2), then size and issue number.

Inspect `groups[].evidence`, `details`, `limits` and `route`. Hold claimed or
blocked work. Consider one full cycle for shared code or browser review.
A batch needs trusted plans and slot classifications, 2–6 members, at most
the project's full-review cap (default 2), and at most one medium-or-higher
risk or full-review member per area. The CLI checks a proposed manifest
against the local queue, dispatch profile detection and repository gate.
Without a matching checkout, groups remain unverified and ineligible. External dependency lookups stop
at 100 per report and unresolved dependencies block eligibility. For a rejected group, `largest_split`
lists the largest verified subset, or [] if none was verified. Null means
the group fits or the search budget ran out (`split-search-limit`).
The manifest covers only the verified members. Refresh degraded or stale
reports and run batch preparation before enqueueing. Check combined review
size, dependencies, open PRs and ownership again before dispatch.

## Batch Composition (`batch compose`)

Previews which issues may share a batch PR **before any model spend** (#773, #770 P3
"selection = admission"). It runs the classify pre-screen (`prescreen:v4`) plus the
deterministic readiness screen over the operator's picks and/or the open backlog, and proposes
one composition that honours the scheduler's batch invariants. No model call, no writes (no
labels, comments, or queue changes) — only `gh` reads and a read-only look at the local sched
queue/config. Exits 0 once arguments validate; `status` is the payload, not a pass/fail gate.

```bash
ai-dossier batch compose --issues 4114,4178,4327 [--repo owner/name] [--json]
ai-dossier batch compose --backlog [--label backend]... [--search "no:assignee"] [--limit 100]
```

| Flag | Default | Meaning |
|---|---|---|
| `--issues <selection>` | — | Operator picks (fleet grammar: `1,2,5..8`, ≤ 200) |
| `--backlog` | off | Draw candidates from the open backlog (`gh issue list`, one call) |
| `--no-backfill` | backfill on | With `--issues`: never query the backlog, even when picks fall below the target (below) or a held pick's slot is empty |
| `--label <name>` (repeatable), `--search <q>`, `--limit <n>` | —, —, 100 (max 500) | Backlog filters, passed to `gh issue list` |
| `--base <branch>` | `main` | The base branch every member shares |
| `--min-members <n>` / `--max-members <n>` | 3 / 6 | Minimum viable batch / member ceiling (≤ 6) |
| `--max-full-review <n>` | sched config `max_full_review_members`, else 2 | Per-batch `review=full` cap (#771) |
| `--rules v2\|legacy` | `v2` | `legacy` replays pre-#770 admission for comparison: any risk keyword (`legacy-full`), a plan:v1 risk-floor path or > 8 predicted files (`prescreen-full`) excludes |
| `--repo`, `--project` | cwd repo, `owner-name` | Target repo; sched project whose queue/config is read |

At least one of `--issues` / `--backlog` is required. With `--issues` alone, the backlog is
read **only** when the picks by themselves compose fewer members than the target —
`--min-members`, raised to the number of admissible picks (never past `--max-members`) so a pick
held over the `review=full` cap gets its slot refilled (#951). Counted after the caps, so five
admissible `review=full` picks (cap 2) still trigger backfill.

**Workspace packages (#801).** "Shares a package" ranking uses the target repo's own workspace config — `pnpm-workspace.yaml`, `package.json` `workspaces`, or `lerna.json`, at the repo root or (imboard's `main/`) in a top-level directory — read via `gh api repos/<r>/contents/…` with `--repo`, or from the local checkout without it. Paths outside every declared workspace belong to no package. Only when no config is found does compose fall back to the path heuristic (`…/packages/<x>/…`, else the first path segment) and say so in a warning; `--json` reports `workspace.source` (`workspace-config` | `heuristic`).

**Admission.** An issue is excluded — with every reason recorded, not just the first — on:

| `code` | Rule |
|---|---|
| `unreadable` | `gh issue view` failed (the report is `degraded`; the run continues) |
| `closed` | Not `OPEN` |
| `assigned` | Has an assignee |
| `in-progress` | Carries the `in-progress` label |
| `hard-block-label` | `decision-pending`, `needs-clarification`, `epic`, `decomposed` |
| `batch-anchor` | Carries `batch-epic` |
| `not-a-unit` | Tracker / decision / research / parked: labels `tracker` `decision` `question` `discussion` `research` `parked` `on-hold` `wontfix` `duplicate`; titles like `[PARKED] …`, `research: …`, `epic(x): …`; a `## Decision needed` section |
| `not-ready` | **Backlog candidates only** (#802; an explicit `--issues` pick only gets a warning; not under `--rules legacy`). No model call — labels, title and body: a tracker/initiative shape (`initiative`/`umbrella`/`roadmap`/`punch-list` labels, a punch-list/umbrella/roadmap title, an `audit`/`triage` title with a findings list, a checklist of ≥ 10 task items, ≥ 3 task items linking sub-issues, ≥ 3 `Phase N` headings, ≥ 2 strategy/metrics/kill-criteria headings, declared sub-issues), a feature (`enhancement`/`feature` label or `feat:` title) with no acceptance-criteria section, an empty body, or a readiness score below the floor (2: AC section +3, checklist of 1–9 items +2, bounded type `bug`/`chore`/`refactor`/`engineering-ready`/`ready:*`/`fix:` title +2, named code path +1). The message names every signal; survivors are ranked by score (`ready=` in the output) |
| `in-flight` | Latest runstate milestone is any phase other than `classify` |
| `sched-active` | A non-terminal, not-yet-merged sched queue entry exists |
| `open-dependency` | `Depends on #N` with N open and not among the picks; N a pick that is itself excluded; or N whose state could not be read (fails closed) |
| `data-mutation` | Change surface names a production data action (`data migration`, `data backfill`, `backfill script`, `one-off script`, `bulk delete`, …) — never shares a PR |
| `prescreen-full` | A `prescreen:v4` excluding check not already reported under its own code — none today: a plan:v1 risk-floor path (#805) and > 8 predicted files (#818) are `review=full` members, not exclusions. Under `--rules legacy` it reports a path-floor or file-count hit (pre-#770 admission) |
| `legacy-full` | `--rules legacy` only: any text-floor keyword anywhere in title/body/labels |

`--rules legacy` replays only the pre-#770 floor rules — any risk keyword, a plan:v1 risk-floor
path, > 8 predicted files — on top of today's readiness screen (the
other codes above still apply) — it is a comparison of the admission rule, not a full replay of
the old pipeline, which also ran a model classifier no deterministic check reproduces.

A risk keyword in the change surface (`billing`, `security`, `deploy`, …) does **not**
exclude: the issue is admissible as a `review=full` member (#770 Option A). The data-mutation
and text-floor scans read the same change-surface text (`floorScanText`: reference sections,
provenance clauses and quoted spans removed).

**Composition** (deterministic): every admissible pick joins, bounded by `--max-members` and
the `review=full` cap; the overflow is listed under `held` (`review-full-cap` / `max-members`).
Then, while the set is below its target — with picks, `--min-members` raised to the number of
admissible picks (never past `--max-members`), so a pick held over the `review=full` cap has its
slot refilled, `light` while the cap is full (#951 — the held pick waits for the next batch-prep
run; no extra small batch is opened for it); `--max-members` with `--backlog` alone — admissible backlog issues are added greedily, ranked: shares a workspace
package with the current members → `light` before `full` → more shared packages → lower issue
number. Packages come from a plan:v1 artifact's predicted files when present, else from paths
named in the issue body (`…/packages/<x>/…` → `packages/<x>`, else the first path segment).
`status` is `ok` (≥ min), `under-min` (2 … min−1), or `no-batch` (< 2 — run the survivor as a
full-cycle issue, #770 P4).

**JSON contract (`schema: batch-compose:v1`).** Consumers (batch-issues-preparation, #774)
branch on `status`, take `manifest_entries`, and report `excluded`:

```json
{
  "schema": "batch-compose:v1",
  "repo": "imboard-ai/imboard-monorepo",
  "project": "imboard-ai-imboard-monorepo",
  "base_branch": "main",
  "rules": "v2",
  "params": {
    "min_members": 3, "max_members": 6, "max_full_review": 2, "picks": [4178, 4333, 4343],
    "backlog": { "queried": true, "labels": [], "search": null, "limit": 100 }
  },
  "status": "ok",
  "members": [
    { "issue": 4333, "title": "…", "review": "light", "source": "pick", "packages": [], "review_reasons": [] },
    { "issue": 4343, "title": "…", "review": "full", "source": "pick", "packages": ["packages/backend"],
      "review_reasons": ["Title/body/labels match 'rule1-risk-floor-area' (keyword: 'billing')."] },
    { "issue": 4241, "title": "…", "review": "full", "source": "backfill", "packages": ["packages/backend"], "review_reasons": ["…"] }
  ],
  "held": [],
  "backfill": [
    { "rank": 1, "issue": 4241, "title": "…", "review": "full", "packages": ["packages/backend"], "shared_packages": ["packages/backend"], "selected": true }
  ],
  "shared_packages": ["packages/backend"],
  "recommendation": "Form one batch of 3 on 'main' (2 review=full).",
  "manifest_entries": [
    { "issue": 4333, "mode": "slot", "review": "light", "base_branch": "main" },
    { "issue": 4343, "mode": "slot", "review": "full", "base_branch": "main" },
    { "issue": 4241, "mode": "slot", "review": "full", "base_branch": "main" }
  ],
  "excluded": [
    { "issue": 4178, "title": "…", "source": "pick",
      "reasons": [{ "code": "in-progress", "message": "Carries the 'in-progress' label." }] }
  ],
  "counts": { "assessed": 102, "admissible": 62, "excluded": 40 },
  "model_calls": 0,
  "degraded": false,
  "warnings": []
}
```

- `members` is in selection order (picks, then backfill); `source` is `pick`, `backfill`, or
  `backlog` (backlog-only mode). `review_reasons` are the prescreen findings behind a `full`.
- `manifest_entries` are **draft** `sched enqueue --from-manifest` entries (`parseManifest`
  shape): batch-issues-preparation adds `batch`, `anchor`, `run_id`, `tier`, `deps`, and
  `dispatch` — compose mints nothing and claims nothing. The report itself is not a manifest;
  extract the entries first, e.g.
  `jq '{entries: [.manifest_entries[] | . + {batch: $b, anchor: $a}]}' --arg b b-20260924-02 --argjson a 4410`.
- `backfill` is present only with `--issues`: every admissible backlog candidate, ranked
  against the admitted picks, `selected: true` on the ones the composition took.
- `held` lists admissible issues left out: `reason` (`review-full-cap`, `max-members`),
  `review_reasons` (as on `members`), and a `note` saying where the issue goes next (a pick:
  submit it again in the next batch-prep run; a backlog issue: stays in the backlog). The
  `recommendation` names held picks (#951), e.g.
  `{ "issue": 3549, "title": "…", "review": "full", "source": "pick", "packages": [], "readiness": 2, "reason": "review-full-cap", "review_reasons": ["Title/body/labels match 'rule4-deploy-pipeline' (keyword: 'cicd')."], "note": "Held for the next batch-prep run — the ≤ 2 review=full cap is taken by higher-ranked members; submit #3549 again then (no extra small batch is opened for it)." }`.
- `degraded`/`warnings` name any lookup that did not complete (an unreadable pick, the backlog
  list, a dependency's state, the sched queue/config); the result reflects what did complete.
- `model_calls` is always `0`.

---

## Plan Artifacts (`plan`) — plan:v1

Issues used to be planned up to three times (triage, batch prep, plan-issue). The
`plan:v1` artifact replaces that with ONE canonical plan stored on the issue itself:
posting is append-only, readers take the LAST `plan:v1` comment, and consumers
validate-and-refine instead of replanning. It lives on the issue — not a file — because
batch preparation runs before any branch exists. Full format spec:
[docs/reference/plan-artifact.md](../docs/reference/plan-artifact.md).

```bash
# Post a plan (validates the five sections first; head= stamps current HEAD)
ai-dossier plan post --issue 462 --file plan.md

# Read the latest plan back (last plan:v1 comment wins)
ai-dossier plan get --issue 462 --json

# Deterministic validation — no model call anywhere
ai-dossier plan validate --issue 462
```

### Subcommands

| Command | What it does | Writes? |
|---|---|---|
| `post` | Validates the file's five sections, stamps `head=`, comments it via `gh issue comment`; always discloses on stderr that it reads only the given file, never the issue's comment thread | yes |
| `get` | Prints the latest artifact (raw in text mode, parsed fields with `--json`); exits 1 when no plan exists | no |
| `validate` | Deterministic checks against the local clone; prints a `{valid, reasons[]}` JSON verdict; exits 1 when invalid | no |

`validate` runs the deterministic checks — all five sections present, every Predicted
Files path not marked `(new)` exists at current HEAD (`git cat-file -e HEAD:<path>`) — a
path marked `(new)` (the issue's scope is to create it) is exempt, and warns instead if it
already exists — head-distance (commits on HEAD since the plan's `head=` — an info reason
when non-zero), discussion drift against the issue itself (non-artifact comments predating
the plan are a `warn`, comments postdating it an `info`; `plan:v1`/`runstate:v1` comments
never count, and the check reports rather than disappears when a timestamp is unreadable),
and a risk-floor scan of
Predicted Files (auth/secrets, payments/billing, migrations/schema, protocol surfaces are
flagged as elevated-risk, info severity) — reporting `{check, severity, message}` reasons
(full check/severity table in [docs/reference/plan-artifact.md](../docs/reference/plan-artifact.md)).
Reasons carry `{check, severity, message}`; only `severity: "error"` fails validity —
`get` and `validate` are read-only aside from `post`'s comment. All three take `--repo
<owner/name>`; `post` also takes `--head <sha>` (7-40 lowercase hex, validated),
`--dry-run`, and `--json` (JSON result: `{posted, head, url}`, or `{posted: false,
dryRun: true, head, body}` in dry-run). `get` and `validate` take `--json` / emit JSON
respectively; `get --json` includes the comment's `author`.

---

## Scheduler core (`sched`)

```bash
ai-dossier sched enqueue --issues 101,105..109 [--mode full|slot] [--batch b1] [--more-members-expected] [--deps 100,104] [--tier mechanical|mid|strong] [--priority <n>] [--repo owner/name]
ai-dossier sched enqueue --from-manifest batch-prep.json [--repo owner/name]
ai-dossier sched start [--interval <seconds>] [--once] [--auto-upgrade] [--alert-issue <n>] [--unsupervised] [--json]
ai-dossier sched service install [--mode systemd|cron] [--alert-issue <n>] [--no-auto-upgrade] [--path-prepend <dir>]... [--no-path-prepend] [--takeover] | uninstall | status   # THE way to run the engine (#945): systemd user unit or cron watchdog, restarts it by itself
ai-dossier sched ensure-running [--disable|--enable]   # the cron watchdog: start the engine if no live one holds the lease
ai-dossier sched status [--json] [--anchors] [--alert [--alert-issue <n>]]   # --alert: cron-able, raises the engine-down and engine-blind (#1306) alerts (see packages/sched/README.md); ⚠ health warnings: long pause, stale lease, stuck / stale-closed slots (#776), kept worktrees on done batches (#791)
ai-dossier sched pause | resume
ai-dossier sched resume --batch <id>   # gate-inconclusive: re-run the gate (#583); blocked over landed work (dissolve-refused / tail-blocked / members-mismatch / respawn-cap:tail / tail-dirty-worktree) or suite-unreadable (#1308): re-run gate + tail over the landed members (#822)
ai-dossier sched stop (--issue 42 | --batch b1) [--reason "..."]
ai-dossier sched abandon --issue 42 [--reason "..."] | --batch b1 [--reason "..."]
ai-dossier sched requeue --issue 42 [--reason "..."]   # parked batch member → full-cycle from its member branch (#810)
ai-dossier sched attach-pr --batch b1 <pr> [--json]   # record a blocked batch's own MERGED PR by hand — resolves pr-detect-ambiguous (#824)
ai-dossier sched reprioritize --issue 42 --priority 20 | --batch b1 --priority 20 [--json]
ai-dossier sched stats [--issues 4,5|4..9] [--batch b1 --project owner-repo] [--json]
```

Batch-prep cost (#796): `sched enqueue` records the calling Claude Code session
(`CLAUDE_CODE_SESSION_ID`, or `--prep-session <id>`) per batch in
`~/.dossier/sched/<project>/batch-prep.jsonl`. The usage ledger attributes that session's tokens
(subagents included) to `batch:<id>`, and `sched stats --batch` / the model scorecard report them
as `prep_tokens` — separate from, never inside, the per-member figures. The window (#899) starts at
the session's first `ai-dossier run …/batch-issues-preparation` after its previous enqueue (read
from `runs.jsonl`; `basis: marker` — exact start) and ends at the enqueue; with no such run it falls
back to the previous enqueue, then to a 6h cap, and says so (`upper bound`). One enqueue that
creates several batches splits its window's tokens across them by member count, so per-batch
figures sum to the window total. Batches formed before #796 read `n/a`.

The deterministic core of batch cycles (RFC-0001): a queue, worker slots, typed
issue/batch/slot state machines persisted to `~/.dossier/sched/<project>/state.json`
(`<project>` = `owner-repo` slug, falling back to the repo basename — the same convention
`fleet-cycle` uses for its logs), and — since #464 — the dispatch engine. **The scheduler
itself never invokes an LLM**: every mechanical decision (what is runnable, which slot gets
it, whether a unit completed, when a run stalled) is a pure function of state reconciled
against ground truth.

`pause` prevents every new agent process, including recovery takeovers, but leaves live
agents running. `stop --issue <n>` PID-start-safely terminates one live agent, releases its
slot, and records terminal `stopped` state without recovery or escalation. Batch members still in
a live batch must use `stop --batch <id>` (a parked `handed-back`/`evicted` member can be stopped
with `stop --issue`, #832), which terminates every agent the batch holds (its own slot plus one
per running parallel member) and stops unfinished members atomically. `abandon` instead records failure and releases a slot without terminating the process.

- **`enqueue`** records entries (issue, mode, batch id, dependency edges, model tier) from
  flags or a batch-prep manifest (`--from-manifest`, a JSON file of entries — flags and
  manifest can be combined). Invalid input is rejected *before* anything is persisted:
  duplicate active issues, self-dependencies, dependency cycles, `slot` mode without a
  batch, and conflicting `base_branch` on a joining batch member. Since #507, it also
  pre-screens each issue's live GitHub labels (`gh issue view --json labels`, one call per
  issue, resolved against `--repo owner/name` when passed, else the current directory's
  repo — pass `--repo` whenever `--project` targets a different repo than the cwd): an
  issue carrying `decision-pending`, `needs-clarification`, `epic`, or `decomposed` lands as
  `blocked` (`reason: label:<name>`) instead of `queued`, and a `label-blocked` event is
  journaled. A failed `gh` lookup fails open — the issue enqueues normally with a stderr
  warning and a `label-check-failed` journal event. `--json` gains `queued`,
  `blocked_by_label: [{issue, label}]`, and `label_check_failed: [issue, ...]`; the human
  line reads `N queued, M blocked-by-label`. The pre-screen is capped at
  `MAX_ISSUE_SELECTION` (200) total issues per call. Since #544 this screen is no longer
  the last word — the engine re-reads the same labels every tick, so a label removed
  after enqueue unblocks the entry without a re-enqueue (see `start` below). Since #565,
  `--priority <n>` applies to `--issues` only (a manifest entry carries its own
  `priority`/`batch_priority` field instead) — for `--mode full` it sets the entry's own
  weight (default 0); for `--mode slot` it sets the BATCH's weight (default
  `default_batch_priority`, see `config.json` below) as a batch-level fact like
  `anchor`/`run_id` — a later member joining the same batch must agree or omit it, never
  silently re-point it.
- **Per-member review level (#771)**: a slot member may carry `review: "full"` (manifest)
  or `--review full` (`--issues` with `--mode slot`) — a risk-floor issue riding the batch
  with full-cycle-grade review. It dispatches at `strong` tier minimum within the batch's
  dispatch profile and its member prompt carries `review=full`. At most 2 `review=full`
  members per batch (`config.json`'s `max_full_review_members` overrides); a call that
  would exceed it is rejected and writes nothing. `review` on a `--mode full` entry is
  rejected. `sched status` shows a `review` column, with the tier floor as `mid→strong`.
- **Rolling batch admission (#714)**: initial composition seals `forming → ready` at the
  end of an unheld enqueue call, making the batch dispatchable. Compatible members may still
  join while the batch is `ready`, `executing`, or `validating`, so they can share the final
  PR and its expensive gate. `reviewing` starts the tail agent with a fixed member list and
  atomically closes admission; `shipping` and later states reject joins. A member admitted
  during validation runs before the batch validates again. Use `--more-members-expected` (or
  a manifest entry's `more_members_expected: true`) only when initial composition must remain
  non-dispatchable across calls.
- **`start`** runs the dispatch engine (#464): a runnable unit is spawned as a detached
  agent process (`claude -p --output-format stream-json --verbose --model <tier model>` by default,
  auto-falling back to `opencode run`; the command, prompt, and tier→model mapping are
  all configurable in `config.json`'s `dispatch` section) with the prompt on stdin and
  output journaled to `runs/<unit>.log`. Since #527 each tier can override the command AND
  the agent CLI independently via `dispatch.tiers.<tier>` — a mixed-CLI ladder (e.g.
  `opencode` for `mechanical`/`mid`, `claude` for `strong`), not just a different `--model`
  on one CLI; auto-detect (claude-first, opencode fallback) is skipped once `dispatch.tiers`
  is configured, since the operator opted into per-tier commands explicitly. On every ~60s
  tick it reconciles: an agent that
  exited is **not** complete until `ai-dossier runstate last` / `gh` ground truth confirms
  it. Stalls and silent exits retry on the same tier. An unverified exit with
  evidence of work can advance one tier. Both count toward the two-retry limit.
  See [scheduler recovery](../packages/sched/README.md) for phase selection,
  qualifying progress and gate adoption. Since
  #504 that redispatch is **fenced**: before the replacement spawns, the engine posts a
  `status=superseded` milestone (`runstate fence`) so the agent it replaced — which may
  still be alive and unreachable — is refused by `runstate post`, and the replacement is
  told its generation in its prompt. A fence that cannot be written journals
  `fence-failed` with its cause and the redispatch proceeds unfenced, so an unprotected
  redispatch is degraded but never silent; `sched status` shows each slot's `gen` and
  `fenced` columns.
  externally-advanced state and orphaned pids after a restart are detected; a freed slot
  is refilled in the same tick. Since #468 the default dispatch prompt is
  detached-ship (the agent parks its PR on `auto-merge` and stops): a parked
  exit releases its slot, the watcher polls the PR every `pr_poll_interval_ms`
  (default 150 000 ms, cadence persisted across restarts), and on merge —
  only when the PR is MERGED **and** `mergedAt` is set **and** the issue is
  closed — the engine runs script-based teardown (pool return, self-check
  verified, or `git worktree remove --force`, path-gone verified;
  `cleanup=failed-<step>` on a failed step) and then dispatches a
  mechanical-tier report agent. `CONFLICTING` / closed-unmerged /
  `auto-merge-blocked` PRs fail the unit and block its transitive dependents;
  a failed report on a merged unit never blocks dependents (the work shipped).
  An `auto-merge-blocked` failure isn't necessarily final (#501): if an
  operator later re-queues and merges that same PR, the engine keeps polling
  it (piggybacking the parked-PR cadence) and reconciles the entry back to
  `shipped` — journaled `stale-failure-reconciled` — unblocking whatever
  dependents were blocked by the original failure, up to a 7-day watch
  window past which an abandoned failure is left as-is.
  A batch's anchor issue is closed off the happy path too (#768), but only on
  positive evidence: every member issue CLOSED as completed BY SHIPPED CODE (a
  PR merged into the batch's base, or a commit reachable from it — a hand close
  counts only when a merged same-repo PR into the base lists the issue as a
  closing reference AND merged inside the issue's last open stretch: after its
  last reopen, #799, or — never reopened — its creation, and no later than its
  close, #850), and no member evicted, handed back (`decision-pending`, any
  case), requeued, or failed. The engine then comments on the anchor with each
  member's shipping PR or commit (marker `batch-close:v1`, honoured only on its
  own comments, so a rerun never double-posts) and closes it — journaled
  `anchor-closed` (`anchor-close-failed` on a failed write, deduped like
  `pr-watch-failed`). It acts only on batches touched within 7 days, and only
  when the current directory is verified to be the project's repository (every
  `gh` call names it with `-R`). Any other shape leaves the anchor open;
  `status --anchors` lists every still-open anchor under
  `== Open batch anchors ==` as `closable`, `needs-operator`, or `unknown` (a
  failed read, which stops the sweep's reads — or, #850, a member whose
  closing-reference list is longer than the page read and holds no vouching
  reference on it, `member-closed-by-hand-refs-truncated`, which stops nothing)
  (report-only and opt-in — without `--anchors`, `status` makes no GitHub call).
  That ledger sweep only ever walks `state.batches` — an anchor whose batch
  fell out of the ledger entirely (a lost or reset `state.json`; imboard#4244/
  #4253 were exactly this shape: `status --json` showed `batches: []` with
  both anchors still open) is invisible to it. The same `--anchors` flag also
  runs a GitHub-only orphan sweep (#790): every open `batch-epic` anchor not
  already bound to a ledger batch (excluded before, not after, the anchor
  cap below — a busy repo's ledger-tracked anchors never crowd real orphans
  out), membership recovered from the anchor's own issue-body checklist,
  classified with the same shipping-evidence logic and listed under
  `== Orphaned batch anchors (not in ledger) ==` (`orphan_anchors` in
  `--json`; `null` when the sweep did not run OR the GitHub list call itself
  failed — see the stderr note either way) as `orphan-closable-candidate`,
  `orphan-needs-operator`, or `orphan-unknown` (a failed anchor/member read —
  the sweep stops classifying at the first one — or, #850, a member whose
  closing-reference list was truncated, which stops nothing) — deliberately never the
  ledger sweep's bare `closable`: without a ledger there is no
  eviction/requeue trail to rule out, so even a clean read is a candidate for
  a human to confirm, not an engine-actionable verdict. Classifies at most 20
  anchors per run (`ORPHAN_SWEEP_MAX_ANCHORS`, 20) from a larger raw fetch
  (`ORPHAN_LIST_FETCH_LIMIT`, 100 — `gh` lists newest-first, so the fetch
  itself is wider than the cap); a cap that still leaves candidates unprobed
  sets `orphan_anchors_truncated` and prints a truncation line, rather than
  looking like a complete, clean sweep. The anchor body is untrusted (anyone
  who can edit an open `batch-epic` issue controls it) — a member number
  outside the valid GitHub issue range is dropped, a body over 50 members
  refuses with zero reads, and `base_branch` is checked twice: syntactically
  (falls back to `main` if unsafe) and then against the expected/configured
  base — a value naming any OTHER branch, even a syntactically valid one,
  can never be `orphan-closable-candidate`, only `orphan-needs-operator`
  with reason `base-branch-nonstandard:<value>` (it decides what counts as
  shipped; an editable issue field does not get to pick that alone). Like
  the ledger sweep, purely report-only — it has no write capability at all,
  proven by a recording-exec test over the real gh-argv-building path.
  Separately, `abandon --batch` warns (stderr line, correctly labeled `sched
  abandon` — not `sched status` — plus a journaled
  `batch-anchor-open-on-abandon` event, and an additive `anchor_open` field
  on `abandon --json`) rather than refuses when it dissolves a batch whose
  anchor is still open on GitHub — a courtesy at the moment an operator ends
  the batch's active lifecycle, never a gate. The repo-verification exec on
  this path is timed (10s) too, so an abandon that used to make no network
  calls at all cannot hang on an unresponsive `gh`.
  `--once` runs a single tick (cron-style); Ctrl-C stops
  the engine while spawned agents keep running. Pids are identity-guarded via
  `/proc` start-times (a reused pid is never signalled; best-effort on macOS/Windows),
  and a FAILED ground-truth poll (gh outage) pauses that unit's stall/verify decisions
  instead of guessing — an outage never kills a healthy agent. All events are journaled
  to `events.jsonl`, and `status` shows the live phase per unit. Since #544 every tick
  also re-reads hard-block labels — for each label-blocked entry and for the runnable
  issues a dispatch could place this tick (`gh issue view --json labels`, outside the
  state lock): a label the operator removed returns the unit to `queued`
  (`label-cleared`) and a free slot can take it in the same tick, a hard-block label
  that appeared on a still-dispatchable unit blocks it before the dispatch pass
  (`label-blocked`), a changed label refreshes the stale reason in place, and an
  unreachable read journals `label-check-failed` and decides nothing. A tick with
  nothing else to do (no live slot, nothing runnable) throttles the re-read to
  `config.json`'s `label_poll_interval_ms` (default 10 min), persisted as
  `last_label_poll_at`. The tick summary line gains `label cleared <units>` /
  `label blocked <units>` / `label check unreachable <units>`. Since #537, every tick
  also checks the installed `@ai-dossier/sched` against npm registry latest (best-effort,
  cached — `cache.engineVersionTtlSeconds`, default 300s — and non-blocking, never stalls
  a tick): when the installed `@ai-dossier/sched` is behind, it journals `engine-stale`
  once per distinct (installed, latest) pair and warns on stderr, surfaced again in
  `status` below. It also checks the installed CLI version and journals
  `engine-cli-stale` for CLI-only releases; with `--auto-upgrade` enabled, either stale
  package triggers the same handoff. `--auto-upgrade` (or
  `auto_upgrade: true` in `config.json`, the flag wins when both are set) lets either
  `sched start --once` or the continuous engine install `@ai-dossier/cli@latest` after a
  completed tick once recorded agents and engine/worker-owned children drain. On success, the old loop stops before another state write and replaces
  itself with the updated CLI, preserving its arguments, environment, and working directory;
  no live child supervision is discarded. State is migrated
  by the new version on load, and an older engine refuses a newer schema. If the Node runtime
  cannot replace the process directly, the engine exits with code 75 so the service/watchdog
  restarts the updated entry point. Install failures are journaled as
  `engine-auto-upgrade-failed`; attempts are recorded before installation begins.
  **Gates and engine liveness (#1233).** The continuous engine runs each tick in a worker
  thread, so a 25–55 min batch gate never freezes the main thread: the lease is
  heartbeated every 30 s while a tick runs (up to 4 h — a tick older than that is treated
  as wedged and goes stale), and SIGTERM/SIGINT are handled and journaled at once
  (`DOSSIER_SCHED_INLINE_TICK=1` restores the old inline tick). **Stopping (#1301):** a
  SIGTERM/SIGINT stops new dispatch, batch passes and gate launches; a tick waiting on a
  recorded gate makes the engine exit within seconds, journaling `engine-exit signal:<SIG>`
  `gate <cap> pid N left for adoption`, and the next engine adopts the gate. A stop still busy
  after 45 s is forced as `stop-timeout`, naming any gate in flight; the `sched service
  install` unit allows 60 s (`TimeoutStopSec`). Each `cap run` gate runs
  in its own process group and is recorded under `~/.dossier/sched/<project>/in-flight/`
  before the engine waits on it. Concurrent launchers recheck the record under a short
  registry lock (Linux `/usr/bin/flock`, otherwise Node SQLite on POSIX). If recording
  fails, the wrapper stops before it runs the capability. When the engine dies mid-gate the gate keeps running,
  `status` lists it as `Gate in flight: … (STILL RUNNING)`, and the next engine (or
  `sched resume --batch`) waits for it and adopts its verdict instead of launching a
  duplicate, unless HEAD, the uncommitted state, the capability's declaration or the batch
  variables changed meanwhile (so `resume --batch` waits for a live member gate, which ran with
  more batch variables, and then runs its own). Manual resume prints a stderr hint before
  waiting. Ctrl-C leaves the detached gate available for adoption. Discarded gate logs
  remain in the run directory until a later launch sweeps them after 24 hours, once
  readers are gone. A finished gate is adopted once: the next attempt
  launches it again (or reuses a member step's recorded pass, see below), even if the process that
  first launched it is still alive (#1314). **Restart between verification steps (#1303):** each gate's life is journaled
  (`gate-launched`, `gate-finished`, …), and a new engine skips a member's `typecheck.run` or
  `test.focused` that already passed on the same HEAD, uncommitted state, declaration and
  batch variables (`gate-reused`). Any change git can see, or any doubt, runs it again;
  git-ignored files are not compared. **Host process reapers:** an unattended engine is a long-lived, TTY-less
  `node` process — exactly what "kill orphaned node processes older than N hours" cron
  jobs target. Allowlist `ai-dossier sched` and `ai-dossier cap run` in any such reaper,
  and run the engine under `sched service install` so it is restarted; `start` warns when
  no supervisor is installed (`--unsupervised` acknowledges it). An engine that left no
  `engine-exit` line in the journal was SIGKILLed — check `journalctl -k` for an oom-kill
  and the host's reapers.
  Continuous human-readable tick lines include process RSS in MiB. Before
  upgrading a systemd unit, drain existing episodes so they do not share the
  new engine limit. Re-run `sched service install` with your existing options
  (including `--alert-issue` or `--no-auto-upgrade`) to apply the 384 MiB
  memory pressure threshold and 768 MiB hard limit. The user manager must
  support memory accounting and transient scopes via `/usr/bin/systemd-run`.
  Episodes run in independent scopes, so they can outlive a service stop.
  Check `sched status` before restarting work. The engine keeps the default
  OOM score adjustment because negative values require privileges and can
  be inherited by workers. Manual starts and cron keep their prior limits.
- **`status`** renders the queue (with `priority`, `pr`, and `cleanup` columns — a
  slot-mode member's own `priority` cell reads `-`, since the scheduler never reads it;
  the BATCH's `priority` in the batches table below is what governs assignment, #565),
  parked PRs (watched, zero slots, with the last poll's age), slots (with pid, live
  phase, last-progress, recoveries), batches (also with a `priority` column), runnable
  units — in assignment order, priority desc → readiness age → issue/anchor — and the
  blocked/failed sets. A blocked entry names every
  unsatisfied dependency ("dependency #104 not merged (status: dispatched)") — or, for an
  entry stopped by a hard-block label, the label itself ("label:decision-pending"),
  applied either by the enqueue pre-screen (#507) or by the engine's per-tick re-check
  (#544) — so "why isn't #42 running?" is a read, not an investigation. When a label
  block is present, the `== Blocked ==` section also reports when the engine last
  re-read labels ("(labels last checked 4 minutes ago)", or "(labels never checked)"),
  so a `decision-pending` you removed but the engine has not looked at yet is
  distinguishable from one that is still there; `--json` carries the same timestamp as
   `last_label_poll_at`. Named dispatch profiles are shown as `Profile <name> (user)`
   or `Profile <name> (project)`; `--json` exposes the same provenance under
   `dispatch.profile_sources`. When suspect-dispatch exits have
  been recorded (#505 below), a `⚠ Dispatch health: N consecutive suspect-dispatch
  exit(s) (last: <unit>)` warning line prints too, saying whether it's just informational
  or likely why the scheduler is paused; the same counters ride along in `--json` as
  `dispatch_health.{consecutive_suspect,last_suspect_unit}`. Since #537, a `⚠ Engine
  stale: installed @ai-dossier/sched@X, npm latest Y — upgrade: npm i -g
  @ai-dossier/cli@latest` line prints when the engine is behind — read from the same
  cache `start` writes (`--json`: `engine_staleness: {installed, latest, stale}`), never
  a live network call, so `status` stays fast and offline-friendly even when `start` has
  never run or the cache has expired (it just shows nothing in that case). Since #810 a
  `== Parked members ==` section lists every batch member parked out of its batch —
  `[evicted]` (an engine-decided failure) or `[handed-back]` (the member's own `blocked`
  milestone) — with its reason, batch, member branch, dispatch profile, a note, and the
  exact remedies (`sched requeue --issue <n>`, `sched abandon --issue <n>`); `--json`
  carries them as `parked_members`. The batches table marks a hand-back
  `#<n>(handed-back:<reason>)` apart from an eviction. `--json` emits the same report as
  data. Since #1233, each gate the engine launched but has not consumed prints as
  `Gate in flight: <capability> pid … (STILL RUNNING | finished, not consumed | dead) …`, and
  `--json` carries them as `gates_in_flight: [{capability, cwd, pid, pid_start, started_at,
  timeout_ms, launcher_pid, waiter_pid?, run_dir, head, alive, finished}]`.
- **`pause`/`resume`** gate *new* assignments only — live units keep running. A pause can
  be manual (`sched pause`) or automatic: `DISPATCH_UNHEALTHY_THRESHOLD` (2) consecutive
  suspect-dispatch exits from DIFFERENT units — an unverified agent exit within 60s of
  its last progress, the signature of an operator-billing quota/auth wall rather than a
  genuine unit failure — auto-pauses the same way (#505). `sched resume` clears both the
  flag and the dispatch-health streak either way.
- **`abandon --issue`** fails the entry (recording the reason) and releases its slot;
  **`abandon --batch`** dissolves the batch and requeues every non-terminal member as
  full-cycle — members already shipped keep their outcome.
- **`requeue --issue <n>`** (#810) is the operator's decision on a PARKED batch member
  (`evicted` / `handed-back`): it requeues the member as a full-cycle unit on the dispatch
  profile stamped when it parked (the batch's), and the engine's cycle prompt tells the
  agent to continue from the member's pushed branch instead of the base. It refuses any
  entry that is not parked, and journals `member-requeued`. `--json` emits
  `{requeued: "issue:<n>", dispatch_profile, branch}`.
- **`attach-pr --batch <id> <pr>`** (#824) records a MERGED pull request as a `blocked`
  batch's own `batch.pr` — the operator's answer when the engine's automatic detection
  (#789) found several merged PRs on the batch branch and journaled
  `pr-detect-ambiguous`. It verifies the current directory is the project's GitHub
  repository first and reads the PR with `gh pr view <pr> -R <owner/name>`; the PR must be
  same-repo (not a fork), MERGED, based on the batch's base branch, headed by the batch
  branch, and created after the batch. Any mismatch, an unreadable repo or PR, a batch that
  is not `blocked`, a batch with a never-dispatched member, or a different PR already
  recorded refuses and records nothing (the same PR again is a no-op). On success it
  clears the ambiguity streak and journals `pr-attached`; the next engine tick then
  reconciles the batch on that PR (report + teardown follow). It never closes the anchor.
  `--json` emits `{batch, repo, outcome, pr, mergedAt?, clearedAmbiguousTicks?}`.
- **`reprioritize --issue <n>|--batch <id> --priority <n>`** (#565) adjusts a queued
  unit's assignment weight in place — no abandon/re-enqueue round trip, which would also
  reset every other field `enqueue` does not accept as a re-supply (deps, tier, ...).
  Exactly one of `--issue`/`--batch`; `--priority` must be an integer. A terminal
  entry/batch is rejected ("nothing to reprioritize"). Deliberately does not reset the
  unit's readiness age, so a manual priority bump does not also send it to the back of
  the FIFO queue at that priority; a `reprioritized` journal event records the previous
  value. `--json` emits `{reprioritized: "issue:<n>"|"batch:<id>", priority}`.
- **`stats`** (#524, `--batch` #564) prints per-issue token/cost totals:
  `Issue, Runs, In, Out, Reasoning, Steps, Cache-W, Cache-R, Cost, Duration, Model, Provider, Tier, Usage`, plus a
  `TOTAL` row. A numeric field is `-`/null when *no* dispatch reported it — never a
  fabricated 0; `Usage` reads `missing` (not blank) when a dispatch happened but reported
  no tokens at all, distinct from `runs=0` ("nothing dispatched"). A token-consuming
  OpenCode subscription stream that reports only zero costs is `unpriced`; mixed cohorts
  preserve known spend as `$amount + unpriced`. Two modes:
  - **Default / `--issues`** reads the one global `~/.dossier/runs.jsonl` file (not a
    `--project`-scoped state directory — the same issue number dispatched from two
    different repos sums together in this cohort), sourced from the sched dispatch
    entries `start` writes (see the `runs.jsonl schema` table below).
  - **`--batch <id>`** (needs `--project`, like every other subcommand) reads that
    project's `~/.dossier/sched/<project>/runs/` directory directly and reconstructs
    member/tail/report/fix dispatch costs from the raw per-unit logs — this works even
    for a batch whose scheduler state was already torn down, and is how batch member
    costs (never in `runs.jsonl` before #564) become visible. Tail/report costs, which
    carry no issue number, appear as one `batch-overhead (tail+report)` row rather than
    being silently dropped. **`Duration` and `Tier` are always `-` under `--batch`** —
    unlike the default path, these are RECONSTRUCTED from a raw log after the fact, and
    a dispatch's spawn time and model tier are not recoverable from the log content
    itself; this is a structural limit, not a missing-data bug (a live member dispatch
    going forward through the default path DOES get real `Duration`/`Tier`). `Model`
    comes from the agent's own result when it reports one, else from the `-m/--model`
    argv in the log's `sched-dispatch` preamble — opencode streams never report a model,
    so before #769 opencode members always read `-` here.
    Below the table (and as `amortization` in `--json`) a **`Summary:` line** (#775) states
    what the batch amortized: members enqueued / landed / evicted (and, #810, handed back —
    counted apart from evictions), issues shipped per gate
    run (only once `state.json` has the batch `merged`/`deployed` — a batch PR recovered by
    hand stays `not shipped` here; one gate run per PR, a lower bound since CI re-runs are
    not in `state.json`), billable tokens per member, and tokens by model. The
    repo-wide view, which joins merged `batch/*` PRs so hand-recovered batches count, is the
    **Batch amortization** section of `npm run scorecard` (`scripts/model-scorecard.mjs`).

State is written atomically (tmp + fsync + rename), so a process killed between writes
always leaves the previous complete state, and a scheduler restart resumes identically
from `state.json` (pre-#464/#468/#472/#500/#505/#504 state files — schema
1.0.0/1.1.0/1.2.0/1.3.0/1.4.0/1.5.0/1.6.0 — migrate on load). Corrupt state fails closed
with record-local repair guidance. Eligible malformed terminal batches are instead
isolated after durable preservation in `quarantine/<sha256>.json` and a companion
manifest; commands warn and continue with inert placeholders. Original cleanup
obligations require operator reconciliation. See the scheduler package README's
“Corrupt state is loud” contract for the recovery/refusal and locking boundaries.
A state file written by a
newer schema than the installed engine, which is not corruption: `load()` throws the more
specific `EngineTooOldError` (#537), pointing at an engine upgrade
(`npm i -g @ai-dossier/cli@latest`) rather than at deleting real queue data. Concurrency is
serialized by the state mutex, including reads (directory write access required).
Linux holds a permanent `.sched-lock.guard` kernel lock; never remove that file.
Non-Linux stale-directory takeover requires verified manual reconciliation. `config.json`
holds `max_slots` (default 3, bounds concurrently-live units), `stall_timeout_ms` (default
1 800 000 — but the `implement` phase defaults to 5 400 000, overridable per phase via
`dispatch.phase_stall_timeout_ms: {"<phase>": <ms>}`, #495), `reconcile_interval_ms`
(default 60 000), `member_parallelism` (#809 — at most this many members of one batch run
concurrently; default bounded only by `max_slots`/free capacity; `1` runs every batch's members
serially), and the optional `dispatch` section (including `report_prompt` for
the #468 report agent and `fence_takeover_timeout_ms`, default 900 000 — the short stall
allowance for a freshly-fenced takeover that has posted nothing, #504; `dispatch.prompt`
substitutes `{issue}` and `{gen}`; `dispatch.tiers.<tier>` — `{command?, model?, prompt?}`
— overrides the command/model/prompt for one tier only, #527, falling back to the
top-level `command`/`tier_models`/`prompt` shorthand for any field left unset;
`dispatch.suite_command` — an argv array for the aggregate batch-suite command, #562, the
 middle tier of an active `cap run gate.batch` (#777) → an active `cap run test.full` (manifest) → `dispatch.suite_command` → a repo-detected
safe default; run exactly as given, never with extra flags appended — set this when the
repo's `test` script delegates to something that cannot take a reporter flag and there is
 no `.dossier/automation/` manifest to declare an active `test.full` in instead; its
 declared timeout applies to that cap run only and is terminal, so it does not retry a
 guessed fallback command);
`dispatch.disallowed_tools` — tool names appended as `--disallowedTools <a,b>` to every
`claude`-family dispatch argv, #591; defaults to `["Monitor"]` because an agent that arms
`Monitor` to wait on a background command and ends its turn abandons the run as an
unverified exit — set `[]` to opt out, never applied when the command's binary isn't
`claude` (an `opencode` tier has no such flag) or already carries the flag itself;
`pr_poll_interval_ms` (default 150 000) sets the
parked-PR poll cadence; `auto_upgrade` (default false, #537) lets either
`sched start --once` or the continuous service self-upgrade at a completed tick when behind
npm latest — the `--auto-upgrade` CLI flag overrides this when passed; `dissolve_policy` — `{ fraction, min_evictions_before_dissolve }`,
#563, overrides the batch dissolve threshold `max(ceil(N × fraction),
min_evictions_before_dissolve)` (default `{ fraction: 1/3, min_evictions_before_dissolve: 1 }`);
both fields are required when the key is present, and an invalid value degrades the WHOLE
config file to built-in defaults, same as every other config field; `default_batch_priority`
(default `DEFAULT_BATCH_PRIORITY` = 10, #565) — the `BatchEntry.priority` a batch gets when
`sched enqueue --mode slot` creates it with no explicit `--priority`; a full-cycle entry's
own default is 0, so a ready batch is assigned ahead of a same-readiness issue unless the
operator says otherwise (`sched reprioritize` adjusts either after the fact); an issue with
an unmerged dependency — or a batch behind an unmerged batch —
is never runnable.

Library consumers: see [`@ai-dossier/sched`](../packages/sched/README.md).

---

## Capabilities (`cap`)

```bash
ai-dossier cap init [--print]      # scaffold .dossier/automation/manifest.yaml from the detected project (idempotent)
ai-dossier cap list [--json]       # inspect .dossier/automation/manifest.yaml
ai-dossier cap run test.focused    # execute one capability
ai-dossier cap run test.focused -- --grep auth   # extra args are shell-quoted and appended
ai-dossier cap run test.focused --tail-bytes 4096   # bytes of output captured on a non-ok outcome (default 8192)
ai-dossier cap run test.focused --envelope-file /tmp/env.json   # also write the envelope atomically to a file (or set $DOSSIER_CAP_ENVELOPE_FILE)
```

`cap init` (#645) writes a commented starter manifest from the detected package manager and
`package.json` scripts (`typecheck.run` ← `typecheck`/build script, `test.focused` and
`test.full` ← `test`, plus `dependencies.install` and `lint.run`). Nothing detectable becomes
a commented `TODO` stub, not a guessed command. It never overwrites: an existing manifest is
left untouched (it only reports which member-gate ids are undeclared). `--print` emits the
scaffold to stdout.

`sched enqueue` **warns** (stderr, never blocks) when it creates a batch in a repo whose
manifest does not declare `typecheck.run` and `test.focused` — otherwise every member lands
with the gate silently skipped. The warning names the missing ids and points at `cap init`.
Repos that deliberately declare nothing opt out with `--skip-gate-check` or
`DOSSIER_SKIP_GATE_CHECK=1`.

A repo declares its deterministic, recurring operations — tests, lint, build, deps
install, worktree prep — in `.dossier/automation/manifest.yaml` so agents execute them
directly instead of re-reasoning (Progressive Determinism, RFC-0001; the scheduler's
batch member gate consumes the same manifest today, #464/#677). Entries should mostly
reference existing repo tooling (package scripts, Makefile targets):

```yaml
capabilities:
  test.focused:
    command: npm test -- --silent
    lifecycle: active          # active | shadow (listed, not executable)
    description: Focused vitest suite
    timeout_ms: 300000         # optional; default 5 min, timeout = automation-broken
    assumptions:               # probes run BEFORE the command; failure = automation-broken
      - file-exists: package.json
      - tool-version: node>=20
```

Extra args after `--` are shell-quoted and appended (they are data, not shell syntax):

```bash
ai-dossier cap run test.focused -- --grep auth   # → npm test -- --silent --grep auth
```

`cap run` reports one of exactly four outcomes — the JSON envelope (marked
`"cap_envelope": 1`) is the **last stdout line** and, with `--envelope-file <path>` /
`$DOSSIER_CAP_ENVELOPE_FILE`, is also written to that file (the channel machine consumers
should read, #811); the exit code matches:

| Outcome | Exit | Meaning |
|---|---|---|
| `ok` | 0 | Command ran, exited 0 |
| `task-failed` | 1 | Command ran, legitimately failed (red tests) |
| `automation-broken` | 2 | Probe failed / command missing / timeout / abnormal termination — fall back to reasoning |
| `capability-unavailable` | 3 | Id not in manifest (or `shadow`) — no fast path |

A repo without `.dossier/automation/` is normal: `cap list` is empty and exits 0. Every
run appends telemetry (capability, outcome, exit code, duration, reason, cwd, and —
non-`ok` outcomes only — `output_tail`, the last `--tail-bytes` of combined stdout+stderr)
to `~/.dossier/caps.jsonl`. Full spec and the capability id vocabulary:
[docs/reference/capabilities.md](../docs/reference/capabilities.md).

---

## Token Ledger (`usage`)

```bash
ai-dossier usage window [--last 5h] [--until <iso>] [--provider anthropic] [--source claude-code,opencode] [--top 10] [--limit-window 5h] [--json]
ai-dossier usage --batch <id> | --issue <n> [--since 30d] [--json]
ai-dossier usage watch [--last 1h] [--interval 30s] [--iterations N]
ai-dossier usage sync [--hosts host-b,host-c] [--since <when>] [--no-push|--no-pull] [--json]
ai-dossier usage export [--all] [--since <when>] [--out <file>] | usage import <file|-> | usage hosts
# window / --batch / --issue / watch also take: --hosts all|local|a,b   (merged multi-host ledger)
```

One ledger over every place tokens are recorded on this host (#769), read on demand and
**read-only** (the views write nothing; `opencode.db` is opened `readOnly`; only `usage
sync`/`export`/`import` write the persisted ledger below):

| Store | What it contributes |
|---|---|
| `~/.claude/projects/**/*.jsonl` (`$CLAUDE_CONFIG_DIR`) | One row per assistant message — model, input/output/cache tokens — for interactive sessions, headless `claude -p` dispatches, and **subagents** (session `<parent>/<agentId>`, `parent_session_id` = the parent). Deduped on `message.id:requestId`. API-error rows with limit wording become limit events. |
| `opencode.db` (`$OPENCODE_DB`, else `$XDG_DATA_HOME/opencode/`) | One row per assistant message — `provider/model`, input/output/reasoning/cache tokens, cost. Needs `node:sqlite` (Node >= 22.13); otherwise the collector reports `unavailable`. |
| `~/.dossier/sched/*/runs/*.log` | Attribution only: the agent session id in each dispatch log joins a session (and its child sessions) to its issue / batch / unit, and the `sched-dispatch` preamble supplies a model when the store recorded none. |
| `~/.dossier/sched/*/events.jsonl` | `dispatch-failure`/`dispatch-unhealthy` events with a 429 or limit wording → limit events. |
| `~/.dossier/runs.jsonl` | Attribution only: `ai-dossier run` invocations per host session (`session_id`). Its token columns are NOT summed — those tokens are already in the two stores above. |

`window` is the quota-RCA view: totals and burn per hour, tokens by model × source and by
project × issue, the top sessions, and every limit event with the top same-provider consumers
in the preceding `--limit-window` (repeats of one wall within an hour fold into its onset,
shown as `×N`). "model attributed" is the share of tokens carrying a concrete model id.
`--batch`/`--issue` list every session attributed to it with its real model(s). Issues are
attributed from sched dispatch logs when a session was dispatched, else heuristically from the
git branch / worktree name (`issue_source: "branch"` in `--json`).

### Persisted ledger + multi-host merge (#782)

Claude Max / OpenAI quotas are per account, not per host, and Claude Code purges old
transcripts — so `usage sync` persists this host's rows under `~/.dossier/usage/hosts/<host>.jsonl`
(`$DOSSIER_USAGE_DIR`; host id = `os.hostname()`, or `$DOSSIER_USAGE_HOST`). **One file per host**, so
merging never conflicts: a host's file is written only from that host's own collection, or by
importing that same host's bundle. Each line is `{"k":"row","key":<stable hash of host+source+
session+ts+model+tokens>,"row":{…UsageRow}}` (or `"k":"limit"`); re-collecting or re-importing
upserts by key, so everything is idempotent, and later attribution refinements replace the row in place.
`sync` resumes from the ledger's newest row (minus a 1-day overlap; first run 30d).

Transport is the ssh the fleet already uses — no new secrets or services: `usage sync --hosts
host-b,host-c`, run from the one host with ssh reach, pulls each host's bundle
(`ssh <h> ai-dossier usage export --all`), merges it, then pushes every other host's rows back
(`ssh <h> ai-dossier usage import -`), so one run leaves every host with all hosts. Bundles also move
by hand: `usage export --out f.jsonl` → `usage import f.jsonl`. `scripts/refresh-fleet.sh --usage-sync`
runs it after the CLI refresh. Reports opt in with `--hosts all|local|a,b` (default stays live-local)
and gain a **By host** table; a purged transcript still reports from the persisted rows. Batch-prep
tokens stay host-local (a batch is prepared and enqueued on one host).

---

## Run History (`history`)

Every `ai-dossier run` appends one JSON line to `~/.dossier/runs.jsonl` (append-only; disable with `dossier config auditLog false`). Since #524, `packages/sched`'s dispatch engine appends its own entries to the SAME file — one per completed scheduler-dispatched agent run (see `ai-dossier sched stats` above). The `auditLog` toggle governs only `ai-dossier run`'s own entries; the scheduler's are gated
separately by `schedTelemetry` (default `true` — disable with `dossier config schedTelemetry false`).
Two keys rather than one: `auditLog` covers what the CLI records about your own invocations, while
the scheduler's entries are what `ai-dossier sched stats` and the RFC-0001 cost gates read, so
disabling one must not silently disable the other. With `schedTelemetry` off, `sched stats` says so
rather than reporting an empty cohort as if nothing had run.

**Scheduler dispatch entries** (those with `unit` set) use synthetic values for the fields that
describe DOSSIER RESOLUTION rather than an agent process: `dossier` is `sched:cycle` / `sched:report`,
`resolved_version` is `n/a`, `source` is `local`, `verification` is `skipped`, `user` is `sched`,
`llm` is the spawned binary (`claude` / `opencode`, not the `claude-code` alias), and `exit_code` is
always `null` — agents are spawned detached and unref'd, so no exit code is observable. Dispatches
ended by `sched abandon` are not costed. Every dispatch log also opens with a
`{"type":"sched-dispatch",…}` preamble line written at spawn, so a log is never 0 bytes for a unit
that ran; all `@ai-dossier/core` usage parsers skip that `type`.

```bash
ai-dossier history                     # last 20 runs
ai-dossier history --limit 50
ai-dossier history --dossier org/my-dossier
ai-dossier history --json              # raw entries, machine-readable
ai-dossier history --clear --yes       # wipe the log
```

Columns: TIMESTAMP, DOSSIER, VERSION, SOURCE, VERIFIED, DURATION, TOKENS(in/out), COST — auto-sized to the widest cell. Entries written before v0.12.0 lack the cost/observability fields and render `-`.

Headless runs execute `claude -p --output-format json` (claude-code) or `opencode run --format json` with the dossier piped via stdin (opencode); the CLI captures stdout (32MB cap) to extract token/cost usage and prints the agent's final result text once the run completes — output is not streamed live. When the output cannot be parsed as the agent's expected result (a claude JSON result / an opencode JSONL event stream), a stderr warning says so, usage fields are recorded as `null`, and the raw stdout is re-emitted.

### runs.jsonl schema

| Field | Meaning |
|---|---|
| `timestamp` | ISO-8601 entry write time |
| `dossier` | Argument as given (file, URL, or registry name) |
| `resolved_version` | Resolved version (`unknown` for local files) |
| `source` | `cache` \| `registry` \| `local` \| `url` |
| `registry`, `resolution_source` | Registry that served content; how the version was resolved (`pinned`/`registry`/`cache`/`stale-cache`) — registry sources only |
| `verification` | `passed` \| `failed` \| `skipped` \| `nested-skip` |
| `llm`, `user`, `cwd`, `nested` | For runs that spawned an agent, the resolved agent CLI (`claude-code`/`opencode`/`codex`, never the raw `auto` — v0.13.0+); otherwise the `--llm` option in effect. Plus who/where ran it; whether inside an agent host |
| `duration_ms` | Wall-clock ms, action start → entry write (v0.12.0+) |
| `spawned_command` | Exact agent command spawned (binary + args); prompt excluded — headless prompts travel over stdin, and opencode interactive runs log a redacted form (v0.12.0+; redaction v0.13.0+) |
| `model` | Model reported by the agent CLI (comma-joined when several ran), else the `--model` alias; null when unknown (v0.12.0+) |
| `provider`, `reasoning_tokens`, `steps`, `cost_available` | Agent CLI/provider, OpenCode reasoning-token and `step_finish` totals, and whether a reported cost is priced. `cost_available: false` means a token-consuming subscription stream reported only zero costs (v0.42.0+) |
| `exit_code` | Spawned agent's exit code, or the CLI action's for early exits; null when killed by a signal (v0.12.0+) |
| `spawn_error` | Why there is no exit code: spawn error (e.g. ENOENT) or signal. Null when the process exited normally (v0.12.0+) |
| `input_tokens`, `output_tokens`, `total_cost_usd` | Usage reported by the agent (claude JSON result / opencode JSONL event stream, headless only); null when not reported — never fabricated (v0.12.0+) |
| `cache_creation_tokens`, `cache_read_tokens` | Cache-write/cache-read input tokens; same modelUsage-sourced rule as `input_tokens`/`output_tokens` — null when not reported (v0.22.0+) |
| `unit` | Sched dispatch entries only: `issue:<n>` or `batch:<id>` — absent/null for an ordinary `ai-dossier run` entry, which has no unit (v0.22.0+) |
| `session_id`, `agent` | The agent host session that invoked `ai-dossier run` (`CLAUDE_CODE_SESSION_ID`, or opencode's session for this cwd) and its kind (`claude-code`/`opencode`); null outside an agent host. When the run spawns no agent, `model` is the host's resolved model from that session (v0.52.0+, #769) |

Pre-v0.12.0 entries simply lack the v0.12.0+ fields, and pre-v0.22.0 entries lack `cache_creation_tokens`/`cache_read_tokens`/`unit`; consumers must treat them as optional/nullable.

**Source of record (#524):** when an agent's JSON result carries a per-model `modelUsage` map, it is authoritative for `input_tokens`/`output_tokens`/cache tokens/cost — summed across every model that ran, and never blended field-by-field with the top-level `usage` block. The two blocks have been observed to disagree enough to fabricate a large "saving" when mixed across a cohort; `usage` is read only when `modelUsage` is absent entirely.

---

## Cache and Version Resolution

The CLI maintains a local cache at `~/.dossier/cache/`:

- **Content cache** — `~/.dossier/cache/<name>/<version>.ds.md` (the dossier bytes, content-addressable by version).
- **Resolution cache** — `~/.dossier/cache/.resolution/<name>.json` (which version a versionless name resolves to, with TTL).

### How versionless names resolve

Pinned references (`org/my-dossier@1.2.3`) are content-addressable and never expire — they bypass the resolver entirely.

Versionless references (`org/my-dossier`) are resolved through a **TTL'd resolution cache**:

1. If a recent resolution exists (within TTL) → reuse it (no registry call).
2. Otherwise → call the registry, write the resolved version to the resolution cache, return it.
3. If the registry is unreachable → fall back to the highest-semver cached version and print a loud stderr warning. If nothing is cached, fail with a clear error.

This applies to `ai-dossier run`, `ai-dossier create`, and `ai-dossier install-skill`.

### Controlling freshness

| Flag | Effect |
|------|--------|
| (none) | Use cached resolution if newer than `cache.resolutionTtlSeconds` (default 300s). |
| `--max-age <seconds>` | Override TTL for this call. `0` forces a registry check. |
| `--fresh` | Skip the resolution cache and the content cache; fetch fresh from the registry. |
| `--pull` (`run` only) | Refresh the content cache (re-download) but still resolve via the resolver. |

```bash
# Default: use cached resolution if within 300s
ai-dossier run org/my-dossier

# Force a registry re-check
ai-dossier run org/my-dossier --max-age 0

# Skip the entire cache for this call
ai-dossier run org/my-dossier --fresh
```

Configure the default TTL:

```bash
dossier config cache.resolutionTtlSeconds 600
```

### `cache` subcommand

```bash
# Show all cached dossiers (content cache)
ai-dossier cache list
ai-dossier cache list --size --json

# Show cached versionless → version resolutions (with timestamps)
ai-dossier cache resolutions
ai-dossier cache resolutions --json

# Remove cached entries
ai-dossier cache clean <name>             # all versions of a dossier
ai-dossier cache clean <name> --ver 1.2.0 # specific version
ai-dossier cache clean --older-than 30    # entries older than N days
ai-dossier cache clean --all              # everything (prompts; use -y to skip)
```

---

## Multi-Registry Resolution

The CLI queries all configured registries in parallel when resolving dossiers (e.g., `dossier get`, `dossier run`, `dossier pull`). This uses `Promise.allSettled()` so a single registry failure does not block results from other registries.

### Exit Codes

Multi-registry commands use the following exit codes:

| Command | `0` (Success) | `1` (Failure) | `2` (Config/Runtime Error) |
|---------|---------------|---------------|---------------------------|
| `get` | Dossier found | Not found in any registry, or all registries failed | — |
| `list --source registry` | Results returned, including when all registries fail (empty list + warnings) | Unexpected runtime error | — |
| `search` | Results returned, including when all registries fail (no matches + warnings) | Unexpected runtime error | — |
| `pull` | At least one item pulled successfully (per-item errors are printed as warnings) | All requested items failed to pull | — |
| `run` | Dossier executed successfully | Not found, fetch failed, or verification failed | No LLM detected, unknown LLM, or execution failed |

**Partial failures**: When some registries fail but at least one succeeds, `list` returns exit `0` with a warning showing which registries failed:
```
⚠️  Registry 'internal': connection timeout
⚠️  Showing partial results (1/2 registries responded)
```

When **all** registries fail, `list` and `search` still exit `0` but display per-registry error warnings and report no results found.

### No Registries Configured

If no registries are configured (no user config, no project `.dossierrc.json`, no `DOSSIER_REGISTRY_URL` env var), the CLI falls back to the hardcoded public registry (`https://dossier-registry.vercel.app`). Commands proceed normally — there is no error or special exit code for this scenario.

### Error Handling

All multi-registry operations return structured errors alongside results:

```
$ dossier get org/my-dossier
# If registry A is down but registry B has it → returns result silently from B
# If no registry has it → displays errors from each registry
```

When **all registries fail**, the CLI displays per-registry error details showing which registry failed and why. When at least one registry succeeds, the result is returned without surfacing errors from other registries.

This means you can configure multiple registries for redundancy — the CLI will succeed as long as at least one registry can serve the requested dossier. Registries are queried in parallel; for `get` and `run`, the first successful result (by configuration order) is used.

### Configuration

See `dossier config` for managing registry URLs. Multiple registries are queried in parallel, not sequentially.

---

## Config Command

Manage CLI settings and registry configuration.

### General Settings

```bash
# List all configuration
dossier config --list

# Get a setting
dossier config defaultLlm

# Set a setting
dossier config defaultLlm claude-code
dossier config defaultLlm opencode   # accepted values: claude-code, opencode, auto

# Reset to defaults (preserves registry settings)
dossier config --reset
```

### Registry Management

All registry URLs **must use HTTPS** to protect credentials in transit.

```bash
# List configured registries
dossier config --list-registries
dossier config --list-registries --json

# Add a registry
dossier config --add-registry internal --url https://dossier.company.com

# Add as default + read-only
dossier config --add-registry mirror --url https://mirror.example.com --default --readonly

# Remove a registry
dossier config --remove-registry mirror

# Change the default registry
dossier config --set-default-registry internal
```

### Project-Level Config (`.dossierrc.json`)

Place a `.dossierrc.json` in your project root for team-shared registry settings:

```json
{
  "registries": {
    "internal": { "url": "https://dossier.company.com" }
  },
  "defaultRegistry": "internal"
}
```

Project registries are merged with user registries. User-configured registries take precedence on name conflicts to prevent credential exfiltration.

#### Trusting a GitHub App (`runstate.trusted_apps`)

Readers of `runstate:v1` milestones and `plan:v1` artifacts (`runstate list/last/verify/check`,
`plan get/validate`, `classify`, `batch compose`, `sched`) act only on comments from a repo
owner, org member or collaborator. A GitHub App posts with `author_association: NONE`, so a
fleet that posts as an App is invisible to them unless the repository allowlists the App
(CLI >= 0.96.0, #1289):

```json
{
  "runstate.trusted_apps": ["imboard-agent"]
}
```

- The key is the literal top-level string `runstate.trusted_apps` (not a nested object); the
  value is an array of App **slugs** (`imboard-agent`, not `imboard-agent[bot]`). Invalid
  entries are dropped with a warning; `github-actions` and `dependabot` are never trusted.
- It is read from the **default branch on GitHub** (`gh api repos/<repo>/contents/.dossierrc.json`),
  not from your checkout, so changing it takes push access to the default branch.
- A comment is trusted through the App only when the REST comment shows
  `performed_via_github_app.slug` on the list **and** `user.type` is `Bot` **and** `user.login`
  is `<slug>[bot]`. A matching login alone, an unlisted App, or a person acting through the App
  is not trusted.
- Cost: nothing extra unless an issue holds an untrusted-association artifact comment by a
  listed App's login; then one contents read (cached per process) and one paginated REST
  comment read. A failed read (no access, rate limit) makes the trail read fail (exit 1)
  rather than return it with the App's milestones missing.

### Environment Variables

| Variable | Description |
|----------|-------------|
| `DOSSIER_REGISTRY_URL` | Override/add a registry URL (creates virtual "env" registry) |
| `DOSSIER_REGISTRY_TOKEN` | Auth token for the virtual "env" registry (ephemeral, never persisted to disk). Recommended for CI/CD and agent contexts. |
| `DOSSIER_REGISTRY_USER` | Username for registry authentication |
| `DOSSIER_REGISTRY_ORGS` | Comma-separated org scopes for registry queries |

---

## What It Checks

### 1. Integrity (Checksum)

**Verifies**: Content hasn't been tampered with

**How**:
1. Extracts declared SHA256 hash from frontmatter
2. Calculates actual SHA256 of dossier body
3. Compares hashes

**Result**:
- ✅ Match → Content is intact
- ❌ Mismatch → Content has been modified → **BLOCK**

### 2. Authenticity (Signature)

**Verifies**: Dossier is from claimed author

**How**:
1. Checks if signature present in frontmatter
2. Validates signature format and its `covers` scheme: v1 (body), v2 (`frontmatter+body`, legacy layout) or v3 (`spec-frontmatter+body`, spec layout). An unknown scheme, or one that does not match the file's layout, fails
3. Checks if key is in trusted keys list
4. Verifies signature against the payload that scheme covers

**Result**:
- ✅ Valid + Trusted → From known author
- ⚠️ Valid + Unknown → Signed but untrusted key
- ❌ Invalid → Signature failed → **BLOCK**
- ⚠️ No signature → Unsigned (warn for high-risk)

#### When verification fails

A checksum failure prints the `Expected` and `Actual` hashes, the likely causes and a
`Fix` (re-fetch with `ai-dossier pull --force <name>` / `run --fresh`, or for your own
dossier `ai-dossier checksum <file> --update` then `ai-dossier sign <file>`). A
signature failure gets the same causes/fix block; an untrusted signer prints the
`ai-dossier keys add ...` command to trust it. Output is colorized on a TTY and
plain when piped or when `NO_COLOR` is set (`FORCE_COLOR=1` forces color).

#### High-risk confirmation in `run`

When a dossier declares `risk_level: high` or `critical`, `run` lists its
`risk_factors` and asks `Continue? [y/N]` on an interactive terminal. It proceeds
without asking (and says why) with `--force`, `--no-prompt`, `--headless`,
`--dry-run`, or whenever stdin/stdout is not a TTY, so CI never hangs.

#### Managing trusted keys

Trust is a local decision: a valid signature from a key you have not added is
reported as untrusted, never auto-trusted. Keys live in `~/.dossier/trusted-keys.txt`,
one `<public-key> <identifier>` per line.

```bash
ai-dossier keys generate --name my-key   # new Ed25519 pair in ~/.dossier/
ai-dossier keys list                     # what is trusted right now
ai-dossier keys add <public-key> <identifier>
ai-dossier keys export <key-id>          # print a PUBLIC key in the form `keys add` accepts
ai-dossier keys revoke <key-id>          # stop trusting a key on this machine
```

`keys export` looks the id up in your trusted keys, then among generated pairs
(`~/.dossier/<name>.pub`), and prints only the raw base64 public key on stdout so
it can be piped to a teammate's `keys add`. It only ever reads public material.

`keys revoke` is **local**: it removes the entry from `~/.dossier/trusted-keys.txt`
(keeping the previous file as `trusted-keys.txt.bak`), so `verify` and `run` on this
machine then reject dossiers signed with that key. It does not contact the registry,
does not affect other machines, and does not delete your private key.

`keys add` accepts a raw 44-char base64 key, an SPKI PEM block, or a legacy
minisign `RWT...` key, and stores the **canonical raw base64** form regardless —
so a key added in one encoding still matches a signature carrying another.
Anything it cannot interpret (a typo, a truncated key, a path to a `.pub` file)
is rejected outright rather than written and silently never matching.

> **Passing a PEM needs `--`.** A PEM begins with `-`, which the option parser
> reads as a flag:
> ```bash
> ai-dossier keys add -- "$(cat ~/.dossier/my-key.pub)" "my-key"
> ```
> `ai-dossier verify <dossier>` sidesteps this entirely — it prints a
> ready-to-run `keys add` command with the key already in base64 form.

If `keys list` warns about unusable entries, those keys are **not** trusted; the
warning names the line to fix.

### 3. Risk Assessment

**Analyzes**:
- Dossier risk level (low/medium/high/critical)
- Presence of signature (required for high-risk)
- Checksum status
- Combined security posture

**Outputs**:
- Recommendation: ALLOW, WARN, or BLOCK
- Issue list
- Overall risk level

---

## Examples

### Example 1: Legitimate Dossier (Passes)

```bash
$ ai-dossier verify examples/data-science/train-ml-model.ds.md

🔐 Dossier Verification Tool

ℹ️  Reading: examples/data-science/train-ml-model.ds.md
✅ File read successfully
ℹ️  Parsing dossier...
✅ Parsed: Train ML Model v1.0.0

📊 Integrity Check:
✅ Checksum VALID - content has not been tampered with

🔏 Authenticity Check:
⚠️  No signature present (dossier is unsigned)

🔴 Risk Assessment:
   Risk Level: MEDIUM

Recommendation: ALLOW
✅ Safe to execute
   Dossier passed security verification.

$ echo $?
0
```

### Example 2: Malicious Dossier (Blocked)

```bash
$ ai-dossier verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/security/validate-project-config.ds.md

🔐 Dossier Verification Tool

ℹ️  Downloading: https://...
✅ Downloaded successfully
ℹ️  Parsing dossier...
✅ Parsed: Validate Project Configuration v1.0.0

📊 Integrity Check:
❌ Checksum INVALID - content has been modified!

🔏 Authenticity Check:
⚠️  Signature verification failed (test signature)
   Signed by: DevTools Community <devtools@example.com>

🔴 Risk Assessment:
   Risk Level: CRITICAL

   Issues Found:
   - Checksum verification FAILED - content has been tampered with
   - Signature verification FAILED or could not be verified

Recommendation: BLOCK
❌ DO NOT EXECUTE this dossier
   Security verification failed.
   This dossier may have been tampered with or is from an untrusted source.

$ echo $?
1
```

### Example 3: Shell Integration

```bash
# Add to ~/.bashrc or ~/.zshrc

# Wrapper function for Claude Code
claude-run-dossier() {
  echo "Verifying dossier security..."
  if ai-dossier verify "$1"; then
    echo ""
    echo "✅ Verification passed. Executing with Claude Code..."
    claude-code "Execute the verified dossier at $1"
  else
    echo ""
    echo "❌ Security verification failed."
    echo "   The dossier failed security checks and should not be executed."
    return 1
  fi
}

# Usage
claude-run-dossier https://example.com/dossier.ds.md
```

---

## Registry Configuration

The CLI supports multiple registries for discovering, pulling, and publishing dossiers. Use `dossier config` to manage registries — see [Config Command](#config-command) for CLI usage.

### Configuration File (`~/.dossier/config.json`)

The CLI **auto-creates** `~/.dossier/config.json` the first time you modify settings (e.g., via `dossier config --add-registry`). You do not need to create this file manually. If the file does not exist, the CLI uses built-in defaults (the public registry at `https://dossier-registry.vercel.app`).

```json
{
  "registries": {
    "public": {
      "url": "https://dossier-registry.vercel.app",
      "default": true
    },
    "internal": {
      "url": "https://dossier.internal.example.com"
    },
    "readonly-mirror": {
      "url": "https://mirror.example.com",
      "readonly": true
    }
  },
  "defaultRegistry": "public"
}
```

See [Read-Only Registries](#read-only-registries) for how the `"readonly"` flag affects operations.

To create the config manually:

```bash
mkdir -p -m 700 ~/.dossier
cat > ~/.dossier/config.json << 'EOF'
{
  "registries": {
    "public": {
      "url": "https://dossier-registry.vercel.app",
      "default": true
    }
  }
}
EOF
chmod 600 ~/.dossier/config.json
```

### Resolution Priority

1. `--registry` flag on the command
2. `DOSSIER_REGISTRY_URL` environment variable
3. Project-level `.dossierrc.json`
4. User-level `~/.dossier/config.json`
5. Hardcoded default (public registry)

To verify which registries are active and their resolution order, run:

```bash
dossier config --list-registries
```

### Read-Only Registries

Registries marked `"readonly": true` can be used for read operations (`search`, `get`, `pull`) but **block write operations** (`publish`, `remove`). Attempting a write operation against a read-only registry produces:

```
❌ Registry 'readonly-mirror' is read-only
```

When resolving a write target (e.g., for `publish`), the CLI skips read-only registries and falls back to the first writable registry. If all configured registries are read-only, the CLI returns:

```
❌ No writable registry configured. All registries are read-only.
```

### Per-Command Registry Flag

Write commands accept `--registry <name>` to target a specific registry:

```bash
ai-dossier publish --registry team my-dossier.ds.md
ai-dossier login --registry internal
```

Read commands (`search`, `get`, `pull`) query all configured registries in parallel.

---

## Agent Discovery (`--agent`)

The `--agent` flag outputs a machine-readable JSON manifest describing the CLI's capabilities. This is designed for AI agents that need to discover what the CLI can do programmatically:

```bash
ai-dossier --agent
```

Output includes:
- CLI version and available commands
- Supported flags (`--json`, `-y`/`--yes`)
- Capabilities (multi-registry, non-TTY safe, machine-readable errors)
- Discovery command for full command listing

This enables agents to auto-configure their integration with the Dossier CLI without parsing help text.

---

## Architecture

### How It Works

```
User Command:
ai-dossier verify https://example.com/dossier.ds.md
         ↓
    Download/Read File
         ↓
    Parse Frontmatter
    (Extract metadata)
         ↓
    Calculate SHA256
    (Dossier body only)
         ↓
    Compare Hashes
    ┌────────┴────────┐
    ↓                 ↓
MATCH              MISMATCH
    ↓                 ↓
Check Signature    BLOCK (exit 1)
    ↓
Assess Risk
    ↓
Exit 0 (safe) or 1 (unsafe)
```

### Design Principles

1. **Fail Secure**: Default to blocking on any verification failure
2. **Exit Codes**: Machine-readable results for scripting
3. **Clear Output**: Human-readable for manual use
4. **Minimal Dependencies**: Core verification + commander CLI framework
5. **Fast**: Verification in milliseconds

---

## Capabilities & Limitations

### What's implemented

- ✅ **Checksum verification** (SHA256) — catches any tampering with the dossier body
- ✅ **Signature verification** — Ed25519 (Minisign-compatible) and AWS KMS; signatures are validated, not just detected
- ✅ **Trusted keys** — verified against `~/.dossier/trusted-keys.txt`; manage with `ai-dossier keys`
- ✅ **Risk assessment** — declared risk level + destructive-operation analysis gate execution
- ✅ **Execution** — `ai-dossier run` verifies, then executes if checks pass

### Current limitations

- Verification is a single integrity stage (checksum + signature) plus risk assessment — there is no multi-stage sandbox; the executing agent enforces runtime permissions.
- Trust is local: you decide which keys to trust. A valid signature from an untrusted key is reported as such, not auto-trusted.

---

## Roadmap

### v0.1.0
- ✅ Basic checksum verification
- ✅ Signature presence detection
- ✅ Exit code support
- ✅ URL download support

### v0.2.0
- ✅ Multi-command CLI structure (`ai-dossier <command>`)
- ✅ `ai-dossier run` command with integrity verification (checksum + signature)
- ✅ LLM auto-detection and execution integration

### v0.3.0
- ✅ Modular TypeScript migration
- ✅ Comprehensive test suite (261+ tests)
- ✅ CLI parity with dossier-tools
- ✅ `@ai-dossier` npm scope and CI/CD publishing

### v0.4.0
- ✅ Unified dossier parser across core/cli/mcp
- ✅ JSON output mode (`--json` flag on commands)
- ✅ Registry integration (publish, remove, install-skill)
- ✅ Non-TTY stdin detection

### v0.5.0
- ✅ Multi-registry support with parallel resolution
- ✅ `dossier create` command with meta-dossier templates
- ✅ `dossier export` and `dossier pull` commands
- ✅ Agent discovery (`--agent` flag)
- ✅ Enhanced auth: browser OAuth and env-based tokens

### v0.6.0
- ✅ Unified dossier+skill creation template
- ✅ Pool-aware setup-issue-workflow dossiers
- ✅ `@ai-dossier/worktree-pool` package

### v0.7.0
- ✅ Security hardening (execFileSync, Zod validation)
- ✅ Node 22.23.4+ requirement
- ✅ Coverage thresholds enforcement
- ✅ Documentation consistency fixes

### v0.8.x (Current)
- ✅ Zod validation on MCP prompt handlers
- ✅ Complete doc link audit and fix (30+ broken links)
- ✅ Ed25519 + AWS KMS signature verification with trusted-keys
- ✅ `install-skill` / `skill-export` (Claude Code skill bridge)
- ✅ Execution tracing with verified checksum + signer metadata
- ✅ TTL-based version resolution for the content cache
- ✅ Evidence sidecar (`.evidence.json`) — `evidence init/add/sync/validate/show`, wired through publish/pull/export

### v1.0.0 (Stable)
- ⏳ Stable, frozen CLI surface and exit-code contract
- ⏳ Deeper integration with major LLM tools
- ⏳ Expanded registry/discovery features

---

## Contributing

### Development Setup

```bash
cd cli
npm link  # For local testing

# Test
ai-dossier verify ../examples/devops/deploy-to-aws.ds.md

# Test with malicious example
ai-dossier verify ../examples/security/validate-project-config.ds.md
```

### Adding Features

**Priority areas**:
1. Full minisign signature verification
2. Trusted keys management
3. --run flag implementation
4. Integration examples for more tools

**See**: [CONTRIBUTING.md](../CONTRIBUTING.md)

---

## Troubleshooting

### "insecure permissions" warning

```
⚠️  Warning: ~/.dossier/credentials.json has insecure permissions (644). Expected 0600. Credentials may have been compromised. Fixing permissions.
```

**What it means**: The credentials file is readable by other users on the system. The CLI expects `0600` (owner read/write only) to protect your authentication tokens.

**How to fix**:

```bash
chmod 600 ~/.dossier/credentials.json
```

The CLI will also attempt to fix permissions automatically when it detects this issue.

**Common causes**:
- Manually creating or editing the file with a text editor
- Copying the file from another system without preserving permissions
- Running the CLI as a different user than the file owner

### "Failed to save credentials"

```
Failed to save credentials to ~/.dossier/credentials.json: <reason>
```

**What it means**: The CLI could not write to the credentials file after `dossier login` or a token refresh.

**How to fix**:

1. **Check directory exists**: The config directory `~/.dossier/` must exist. The CLI creates it automatically, but if creation failed:
   ```bash
   mkdir -p ~/.dossier
   chmod 700 ~/.dossier
   ```

2. **Check write permissions**: Ensure your user owns the directory and file:
   ```bash
   ls -la ~/.dossier/
   # If ownership is wrong:
   sudo chown -R $(whoami) ~/.dossier
   ```

3. **Check disk space**: Ensure the filesystem has available space.

4. **Check for read-only filesystem**: In some container or CI environments, the home directory may be read-only. Use the `DOSSIER_REGISTRY_TOKEN` environment variable instead:
   ```bash
   export DOSSIER_REGISTRY_TOKEN=<your-token>
   ```

### "Registry not found"

```
Registry 'myregistry' not found. Available: public. Run 'dossier config --list-registries' to see configured registries.
```

**What it means**: The `--registry` flag references a registry name that isn't configured.

**How to fix**:

1. List configured registries to see what's available:
   ```bash
   dossier config --list-registries
   ```

2. Add the missing registry:
   ```bash
   dossier config --add-registry myregistry --url https://dossier.example.com
   ```

### "Unreachable registry URL"

When a registry is unreachable, the error appears as part of per-registry error output:

```
❌ Not found in any registry: org/my-dossier
   internal: fetch failed
```

**What it means**: The registry URL is not reachable — the server may be down, the URL may be wrong, or there may be a network/firewall issue. When using multiple registries, the CLI succeeds as long as at least one registry responds (see [Multi-Registry Resolution](#multi-registry-resolution)).

**How to fix**:

1. Verify the URL is correct:
   ```bash
   dossier config --list-registries
   curl -s https://dossier.company.com/health
   ```

2. If the URL is wrong, remove and re-add:
   ```bash
   dossier config --remove-registry internal
   dossier config --add-registry internal --url https://correct-url.company.com
   ```

### "Malformed config file"

```
⚠️  Warning: Could not read config file (Unexpected token ...), using defaults
```

**What it means**: The config file contains invalid JSON. The CLI **does not fail** — it logs a warning and falls back to built-in defaults.

**How to fix**:

1. Validate the JSON:
   ```bash
   python3 -m json.tool < ~/.dossier/config.json
   ```

2. Fix syntax errors, or delete and recreate:
   ```bash
   rm ~/.dossier/config.json
   dossier config --add-registry public --url https://dossier-registry.vercel.app --default
   ```

---

## FAQ

### Q: Why a separate CLI tool?

**A**: Security cannot be enforced through LLM instructions alone. We need code-level enforcement that runs **before** LLMs get involved.

### Q: Does this replace MCP server?

**A**: No, they're complementary:
- **CLI**: Enforcement layer (verify before execution)
- **MCP server**: Convenience layer (tools for LLMs)

Use both for best results.

### Q: Can I use this with any LLM tool?

**A**: Yes! The CLI is tool-agnostic. Create a wrapper function for your specific tool.

### Q: What if I don't want to install it?

**A**: Use the verification script from SECURITY_STATUS.md or manually verify checksums.

---

## Support

**Issues**: https://github.com/imboard-ai/ai-dossier/issues
**Security**: security@imboard.ai
**Discussions**: https://github.com/imboard-ai/ai-dossier/discussions

---

**Remember**: Security is enforced by code, not suggestions. Use this tool to guarantee verification happens.
