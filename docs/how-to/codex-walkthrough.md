# Verify the Codex integration in a disposable workspace

The offline smoke test uses the CLI entry point, a signed trigger skill, two signed
dossiers, a socket-free registry fixture, and a stub Codex executable. It covers
installation, the discovery layout, verified execution, nested handoffs, update,
listing, and removal. Run it from a worktree with the repository dependencies installed.

```bash
make build-cli
npm test -w @ai-dossier/cli -- --cache=false src/__tests__/integration/codex-run.test.ts
```

The opt-in walkthrough below uses the same fixture with a real Codex CLI. The
dossiers only ask Codex to retrieve and verify the next dossier and reply with a
fixed string. The registry is simulated entirely in the local CLI process. The
commands never publish a dossier, merge a PR, or deploy anything.

## Prepare the disposable environment

Open a fresh `bash --noprofile --norc` shell in the worktree. Use Node 22.23.4 or later, the
repository's installed npm dependencies, and a current Codex CLI. The disposable
home lives under your home directory because Codex can restrict helper binaries
under the system temporary directory.

```bash
set -euo pipefail
export WALK_REPO="$(git rev-parse --show-toplevel)"
export WALK_NODE="$(command -v node)"
cd "$WALK_REPO"
make build-cli

WALK_ROOT="$(mktemp -d "$HOME/.ai-dossier-codex.XXXXXX")"
export WALK_ROOT
trap 'rm -rf -- "$WALK_ROOT"' EXIT
export HOME="$WALK_ROOT/home" USERPROFILE="$WALK_ROOT/home"
export CODEX_HOME="$HOME/.codex" TMPDIR="$WALK_ROOT/tmp"
unset CODEX_THREAD_ID AI_DOSSIER_CODEX_CHILD DOSSIER_REGISTRY_TOKEN NODE_OPTIONS
unset OPENAI_API_KEY CODEX_API_KEY CODEX_ACCESS_TOKEN
export DOSSIER_WALKTHROUGH_FIXTURE="$WALK_ROOT/fixture"
export DOSSIER_REGISTRY_URL=https://dossier-walkthrough.invalid
mkdir -p "$CODEX_HOME" "$HOME/.dossier" "$TMPDIR" "$DOSSIER_WALKTHROUGH_FIXTURE" \
  "$WALK_ROOT/bin" "$WALK_ROOT/workspace" "$WALK_ROOT/before"
"$WALK_NODE" "$WALK_REPO/cli/test/smoke/codex-fixture.mjs" "$DOSSIER_WALKTHROUGH_FIXTURE"

cat > "$WALK_ROOT/bin/ai-dossier" <<'SH'
#!/bin/sh
exec "$WALK_NODE" --import "$WALK_REPO/cli/test/smoke/codex-fixture.mjs" \
  "$WALK_REPO/cli/bin/ai-dossier" "$@"
SH
chmod 700 "$WALK_ROOT/bin/ai-dossier"
export PATH="$WALK_ROOT/bin:$PATH"

mkdir -p "$HOME/.claude/skills/codex-smoke-skill" "$HOME/.config/opencode/skills/codex-smoke-skill"
printf 'Existing Claude Code skill\n' > "$HOME/.claude/skills/codex-smoke-skill/SKILL.md"
printf 'Existing OpenCode skill\n' > "$HOME/.config/opencode/skills/codex-smoke-skill/SKILL.md"
cp -R "$HOME/.claude" "$WALK_ROOT/before/claude"
cp -R "$HOME/.config/opencode" "$WALK_ROOT/before/opencode"

cat > "$CODEX_HOME/config.toml" <<EOF_CONFIG
cli_auth_credentials_store = "file"
approval_policy = "never"
sandbox_mode = "workspace-write"
[sandbox_workspace_write]
writable_roots = ["$HOME/.dossier"]
network_access = false
EOF_CONFIG

cd "$WALK_ROOT/workspace"
git init --quiet
git -C "$WALK_REPO" rev-parse HEAD
command -v ai-dossier
printf '%s\n' "$WALK_REPO/cli/bin/ai-dossier"
ai-dossier --version
"$WALK_NODE" --version
command -v codex
codex --version
```

Keep the worktree commit, resolved executable paths, and versions with the
results. The temporary `ai-dossier` wrapper uses the worktree build for both
your commands and Codex's shell commands.

## Install and discover the fixture

```bash
ai-dossier keys add -- "$(cat "$DOSSIER_WALKTHROUGH_FIXTURE/fixture.pub")" walkthrough-fixture
ai-dossier install-skill walkthrough/codex-smoke-skill --for codex
ai-dossier verify "$HOME/.agents/skills/codex-smoke-skill/SKILL.md"
ai-dossier install-skill --for codex --list --json
```

The listing should report target `codex` and installed version `1.0.0`.
Verification should report a valid checksum and a trusted signature.

Sign in to Codex in the temporary `CODEX_HOME`. This step and the model requests
require normal Codex network access and an account. Use `codex login` if you
prefer a browser login or if device login is unavailable. [Codex authentication](https://learn.chatgpt.com/docs/auth)

```bash
codex login --device-auth
codex login status
codex
```

In this fresh Codex session, type `$` and choose `codex-smoke-skill`. Send the
skill with the request “Run this walkthrough fixture.” Codex should follow the
signed parent and child dossiers in the same session and reply
`DOSSIER_CODEX_SMOKE_OK`. Exit Codex and run the check below in the walkthrough
shell. [Codex skill discovery](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills)

```bash
"$WALK_NODE" --input-type=module - "$HOME/.dossier/runs.jsonl" <<'JS'
import { readFileSync } from 'node:fs';
const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const expected = [
  'walkthrough/codex-smoke-parent@1.0.0',
  'walkthrough/codex-smoke-child@1.0.0',
];
const sameThread = Boolean(rows[0]?.session_id) &&
  rows.every((row) => row.session_id === rows[0].session_id);
const verified = rows.length === expected.length && rows.every((row, index) =>
  row.dossier === expected[index] &&
  row.llm === 'codex' &&
  row.nested === true &&
  row.verification === 'passed' &&
  row.spawned_command === null
);
console.log(JSON.stringify({ verifiedNestedHandoffs: verified, sameThread }));
if (!verified || !sameThread) process.exitCode = 1;
JS
```

The check should report both fields as `true`. It prints no session IDs.

## Check explicit interactive and headless runs

```bash
ai-dossier run walkthrough/codex-smoke-parent@1.0.0 --llm codex
```

The CLI should verify the parent, open an interactive Codex session, and show
`DOSSIER_CODEX_SMOKE_OK` after the child handoff. Exit Codex, then run the
headless form.

```bash
ai-dossier run walkthrough/codex-smoke-parent@1.0.0 --llm codex --headless \
  | tee "$WALK_ROOT/headless.out"
grep -Fx 'DOSSIER_CODEX_SMOKE_OK' "$WALK_ROOT/headless.out"
```

The command should exit zero and print the marker as the final response.

## Update, remove, and compare

```bash
printf '2.0.0\n' > "$DOSSIER_WALKTHROUGH_FIXTURE/latest-skill-version"
ai-dossier sync-skills --for codex --dry-run
ai-dossier sync-skills --for codex
ai-dossier install-skill --for codex --list --json
ai-dossier verify "$HOME/.agents/skills/codex-smoke-skill/SKILL.md"
ai-dossier install-skill --for codex --remove codex-smoke-skill
ai-dossier install-skill --for codex --list --json
test ! -e "$HOME/.agents/skills/codex-smoke-skill/SKILL.md"
diff -r "$WALK_ROOT/before/claude" "$HOME/.claude"
diff -r "$WALK_ROOT/before/opencode" "$HOME/.config/opencode"
```

The dry run should report one pending update. The next listing should report
version `2.0.0` as current. The final listing should have an empty `skills`
array. Both directory comparisons should exit zero with no differences.

To roll back an interrupted walkthrough, close any Codex sessions from the
walkthrough and exit the Bash shell. The exit trap deletes the fixture, temporary
home, local credentials, and logs. Stop after recording the failed check if
authentication, sandbox policy, or model access prevents completion. Record
versions, exit statuses, and the marker or the sanitized failure. Keep auth
files, device codes, and raw session transcripts private.
