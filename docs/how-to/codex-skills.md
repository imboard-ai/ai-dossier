# Install a registry skill for Codex

Install one skill by registry path. Add `@version` to select a specific version.

```bash
ai-dossier install-skill imboard-ai/git/full-cycle-issue-skill --for codex
```

The CLI writes to `$HOME/.agents/skills/<skill-name>/SKILL.md`, the user directory
that Codex scans across repositories. In Codex, type `$` to find the skill. If
the skill does not appear, restart Codex. See the [Codex skill discovery docs](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills).

The installation records the registry path in `.dossier-source`. Repeating the
command reinstalls or upgrades the same source. An existing unmanaged skill or
one installed from a different registry path requires `--force`.

Run `ai-dossier verify "$HOME/.agents/skills/<skill-name>/SKILL.md"` to verify
the installed dossier. If signed metadata cannot be rendered with the name and
description Codex needs, `SKILL.md` is an adapter and points to the adjacent
original dossier. Run `ai-dossier verify` on that dossier. The adapter performs
the same verification step when invoked.

`--for codex` selects only the Codex user directory. `--for both` selects Claude
Code and OpenCode. The default selects Claude Code and detects OpenCode from its
configuration directory. Codex currently supports the single-install form of
`install-skill`.
