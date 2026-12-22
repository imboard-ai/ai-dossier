# Install and manage registry skills for Codex

Install a signed skill for Codex, pin its version, and check where Codex finds it. Learn how to update or remove it without losing local edits.

Already using Claude Code? [Share the same skill with Codex](share-claude-code-skill-with-codex.md) and check that both copies match.

## Install a registry skill

Review the source and [verify the signer](verify-signed-skill.md) before use. Add `@version` to select a specific version.

```bash
ai-dossier install-skill imboard-ai/skills/full-cycle-issue-skill --for codex
```

The CLI writes to `$HOME/.agents/skills/<skill-name>/SKILL.md`, the user directory
that Codex scans across repositories. In Codex, type `$` to find the skill. If
the skill does not appear, restart Codex. See the [Codex skill discovery docs](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills).

The installation records the registry path in `.dossier-source`. Repeating the
command reinstalls or upgrades the same source. Replacing local edits, an
unmanaged skill, or a skill from a different registry path requires `--force`.

Run `ai-dossier verify "$HOME/.agents/skills/<skill-name>/SKILL.md"` to verify
the installed dossier. If signed metadata cannot be rendered with the name and
description Codex needs, `SKILL.md` is an adapter and points to the adjacent
original dossier. Run `ai-dossier verify` on that dossier. The adapter performs
the same verification step when invoked.

`--for codex` selects only the Codex user directory. `--for both` selects Claude
Code and OpenCode. The default selects Claude Code and detects OpenCode from its
configuration directory.

## List, refresh, and remove Codex skills

```bash
ai-dossier install-skill --for codex --list
ai-dossier install-skill --for codex --all --owner imboard-ai
ai-dossier install-skill --for codex --outdated --owner imboard-ai
ai-dossier install-skill --for codex --remove full-cycle-issue-skill
```

`--list` shows installed skills and their recorded version. When it can reach
the registry, it also shows the latest version. `--all` targets registry
dossiers whose names end in `-skill` or that have a `skill` tag. `--outdated`
by itself refreshes installed registry skills with newer versions. Combine
`--all --outdated` to also install missing registry skills. Add `--owner` to
scope these operations to one registry owner. Add `--json` for structured output.

`--remove` takes the installed directory name. It removes the registry skill's
managed files and leaves unrelated files in place. Removal refuses unmanaged
skills and requires `--force` to remove a skill with local edits. For an older
install without an installation fingerprint, the CLI uses the pinned version
from the cache or registry to check for edits before refreshing or removing it.

## Sync installed Codex skills

```bash
ai-dossier sync-skills --for codex --dry-run
ai-dossier sync-skills --for codex
```

Codex sync uses the registry path recorded by each installed Codex skill and
updates it only when the registry lists a newer version. It skips locally
edited skills and leaves unmanaged skills in place. Sync is limited to upgrades of existing installations. Registry entries sharing a
basename cannot replace one another. Without `--for codex`, `sync-skills`
continues to sync OpenCode wrappers.

Use the [disposable Codex walkthrough](codex-walkthrough.md) to try installation,
discovery, sync, and removal with a signed fixture.
