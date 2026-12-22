# Share a Claude Code skill with Codex

Share a signed skill between Claude Code and Codex. Install the same version on both machines and compare the files before running it.

## Will the two copies stay in sync?

Each agent gets its own copy. Editing a Claude Code skill locally leaves the Codex copy unchanged. To share an update, review the new registry release together and install it on both sides. If you only need to update existing Codex installations, see [Sync installed Codex skills](codex-skills.md#sync-installed-codex-skills).

## Find the version

Suppose a teammate uses Today's Work Summary in Claude Code. Ask for the registry path and version from their installation. For this example both users need the [CLI](../getting-started/installation.md) and a Git repository. The installation example was tested with CLI 0.111.0.

A local Claude-only skill has no registry address. Ask its author for a reviewed, published dossier before following these steps. Local edits, agent permissions and tool configuration do not transfer.

## Check the release before installing

Read the [source for 1.0.3](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/today-summary-skill/content?version=1.0.3). This skill can inspect your work. From a regular terminal, inspect the metadata and preview execution without launching an agent.

```bash
ai-dossier info imboard-ai/git/today-summary-skill@1.0.3
ai-dossier run imboard-ai/git/today-summary-skill@1.0.3 --dry-run --llm codex
```

Expect version 1.0.3 and a successful verification before continuing. If the signer is unknown, stop. Follow the [verification demo](verify-signed-skill.md) and the [quick start's signer checks](../getting-started/quick-start.md#agent-skills). Installation alone cannot establish trust.

## Give each agent its own copy

Run the first command on the Claude Code side if needed and the second on the Codex side. Check existing skills for local changes first.

```bash
ai-dossier install-skill imboard-ai/git/today-summary-skill@1.0.3 --for claude
ai-dossier install-skill imboard-ai/git/today-summary-skill@1.0.3 --for codex
ai-dossier install-skill --for codex --list
```

Look for `today-summary-skill [codex] v1.0.3`. Open a fresh Codex session and type `$` to find the skill. In Claude Code use `/`. The [quick start](../getting-started/quick-start.md#agent-skills) covers removal and the limits of `--for both`. See [Codex skill management](codex-skills.md) for adapters and [running with Codex](codex-run.md) for direct execution.

## Check that both agents got the same file

For this release, run the matching command on each machine. If both agents are on one machine, run both commands.

```bash
# Claude Code
shasum -a 256 "$HOME/.claude/skills/today-summary-skill/SKILL.md"
# Codex
shasum -a 256 "$HOME/.agents/skills/today-summary-skill/SKILL.md"
```

Compare the first column with the SHA-256 of the file you reviewed. For Today's Work Summary 1.0.3, the reviewed file on December 22, 2026 had this digest.

```text
d667884b322507732b79a9bd3bb971f1dd196399276d8c7ce530bb67860c41a2
```

Stop if either value differs. Some other skills use a generated Codex adapter. In that case compare the original dossier next to the adapter with the reviewed source. Matching hashes establish that the files are identical. You still need to verify the signer and review what the skill asks the agent to do.

## Choose when to update

The public registry only serves the current version. An older pin can fail with `VERSION_NOT_FOUND` on a fresh machine while a cached copy still works elsewhere. If that happens, check the current listing and review the new source before changing both pins.

A publisher can replace content at the same version. Compare the signed dossier checksums against the reviewed copy on each machine. For an adapter, check the adjacent original as described in [Codex skill management](codex-skills.md). Stop if they differ.

Omit `@1.0.3` to request the latest release. A registry page reflects its last site build. An unpinned `run` can reuse a cached version for five minutes by default. Use `--max-age 0` to request a fresh lookup and check for stale resolution warnings.
