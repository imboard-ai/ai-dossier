# Quick Start

[Try a signed skill](../how-to/verify-signed-skill.md) without running an agent.
Then [share a skill with Codex](../how-to/share-claude-code-skill-with-codex.md) or explore how teams supervise parallel work.
[See the 14-issue case study](https://ai-dossier.dev/ai-dlc-case-study/) and [walk through a fleet cycle](https://ai-dossier.dev/ai-dlc/).

A dossier is an agent skill with a version and a signature (a `.ds.md` file), so everyone installs the same thing and can verify who wrote it and that it wasn't changed. You don't have to teach your AI "what a dossier is"; modern agents already understand skills. You just point them at one.

> Need to install the CLI or MCP server, or configure a registry first? See [Installation & Configuration](installation.md).

---

## Start with Codex

Use Today's Work Summary to turn today's Git commits into a short report in
Codex. Pick a Git repository with a commit from today so you have something
to check against `git log`. Use a regular terminal in that repository.

### 1. Preview the skill

Review the [pinned skill source](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/today-summary-skill/content?version=1.0.3). It instructs Codex to read Git history and summarize the changes. For the npm path, check that `node --version` reports 22.23.4 or newer. Run this without a global Dossier install.

```bash
npx @ai-dossier/cli@0.110.0 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex --dry-run
```

The first `npx` call may ask to download the pinned CLI and can take several
minutes on a slow connection. If it stalls, press Ctrl+C and retry with
`npx --loglevel=http @ai-dossier/cli@0.110.0` followed by the same arguments
to see npm requests. If npm is unavailable, see the
[standalone binary](installation.md#standalone-binary-no-nodejs) and use
`ai-dossier` in place of `npx @ai-dossier/cli@0.110.0`.

### 2. Handle the first-time signer prompt

If the terminal says `Valid signature but key is not in trusted list` and
`Recommendation: BLOCK`, stop at the preview. A valid signature confirms
that the file matches the signing key. You still need to confirm who owns
that key and review what the skill asks Codex to do.

1. Compare the **full public key** the CLI printed with the imboard-ai key in
   [KEYS.txt](https://github.com/imboard-ai/ai-dossier/blob/main/KEYS.txt).
   The printed key comes from the skill, so it cannot vouch for itself. KEYS.txt
   lives in this GitHub repository, separately from the registry that served the
   skill. If the two keys differ, stop.
2. If the key matches and you want to trust the signer for future dossiers,
   replace `CONFIRMED_PUBLIC_KEY` with the value from KEYS.txt and run:

   ```bash
   npx @ai-dossier/cli@0.110.0 keys add "CONFIRMED_PUBLIC_KEY" imboard-ai
   ```

   This adds the signer to your user trust store (`~/.dossier/trusted-keys.txt`).
3. Rerun the preview. Look for `All verifications passed` and `Would run: codex`.
   `DRY RUN MODE - No execution` means the preview stopped before launching Codex.
   CLI 0.111.0 and older may suggest verifying a `/tmp/dossier-run-...` file that
   no longer exists (`ENOENT`). Ignore that and rerun the preview command above.

### 3. Get your first summary

Install and sign in to the [Codex CLI](https://developers.openai.com/codex/cli/)
if needed. Check `codex --version` in the same terminal. After a successful
preview, launch Codex with the skill:

```bash
npx @ai-dossier/cli@0.110.0 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex
```

Expect a **Today's Work Summary** with the commits it found and a summary of
the changes. Compare the result with `git log --since=midnight --oneline --all`.

To reuse the skill from inside Codex, [install the Dossier CLI](installation.md#install-the-cli) so
`ai-dossier` is on your PATH, then run the following in your terminal:

```bash
ai-dossier install-skill imboard-ai/git/today-summary-skill@1.0.3 --for codex
```

Open a fresh Codex session in the repository, type `$today-summary-skill`,
select the matching skill, and submit it. See [Codex skill management](../how-to/codex-skills.md)
for removal and updates.

---

## File conventions (10 seconds)

- **`.ds.md`** — dossier files (immutable instructions, checksummed)
- **`.dsw.md`** — working files (mutable execution state, not verified)
- **Frontmatter** — `ai-dossier sign` writes standard `---` YAML in the [Agent Skills](https://agentskills.io/specification) layout, so a signed dossier is also a valid skill. Hand-written dossiers often use the `---dossier` JSON layout, which the CLI reads and converts. See the [FAQ](../explanation/faq.md#which-frontmatter-layout-does-a-dossier-use).

---

## Three ways to run a dossier

### 1. MCP server — recommended for Claude Code

One command gives Claude Code native dossier support:

```bash
claude mcp add dossier --scope user -- npx @ai-dossier/mcp-server
```

Then just ask:

```
"List available dossiers"
"Run the scaffold-typescript-project dossier"
```

Claude Code discovers, verifies, and runs the dossier for you. ([MCP in 60 seconds →](../tutorials/mcp-quickstart.md))

### 2. Zero install — paste a URL into any LLM

Any LLM that can read a URL can run a dossier — no tooling required:

```
Run the dossier at:
https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/setup/scaffold-typescript-project.ds.md
```

Want to verify it first?

```bash
npx @ai-dossier/cli verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/setup/scaffold-typescript-project.ds.md
```

### Agent skills

Try Today's Work Summary in a Git repository. The commands below work with stable `@ai-dossier/cli@0.110.0`. No `@next` install is needed. Install and authenticate your chosen agent separately.

**Preview first.** Review the [skill source](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/today-summary-skill/content?version=1.0.3) before installing it. A skill can read your repository. Use the line for your agent to verify the file and preview an explicit executor without launching it.

```bash
# Claude Code
ai-dossier run imboard-ai/git/today-summary-skill@1.0.3 --llm claude-code --dry-run
# Codex
ai-dossier run imboard-ai/git/today-summary-skill@1.0.3 --llm codex --dry-run
```

If verification blocks an unknown signer, stop and compare its key with [KEYS.txt](https://github.com/imboard-ai/ai-dossier/blob/main/KEYS.txt). To practice with temporary trust, use the [verification exercise](../how-to/verify-signed-skill.md). If you confirmed this skill's full public key and want to trust that signer for future dossiers, run `ai-dossier keys add "CONFIRMED_PUBLIC_KEY" imboard-ai` in your normal terminal with the confirmed value. Repeat the preview and check the executor in `Would run`. Installation alone can succeed with an unknown signer.

Only remove `--dry-run` to launch a trusted workflow from a regular terminal. A direct run needs no skill installation.

**Install for reuse.** Continue only after a successful preview. Pick one column. Installation writes a user skill. Open a fresh session in your repository and look for the name in the agent's menu before invoking it.

**Before removing**, check for existing skills and local edits. In CLI 0.110.0 the Claude removal command also deletes `~/.config/opencode/skills/today-summary-skill` if present. Skip that command if the directory exists or you need either copy.

| Step | Claude Code | Codex |
| --- | --- | --- |
| Install | `ai-dossier install-skill imboard-ai/git/today-summary-skill@1.0.3 --for claude` | `ai-dossier install-skill imboard-ai/git/today-summary-skill@1.0.3 --for codex` |
| Discover | Type `/` and find `today-summary-skill` | Type `$` and find `today-summary-skill` |
| Remove | `ai-dossier install-skill --for claude --remove today-summary-skill` | `ai-dossier install-skill --for codex --remove today-summary-skill` |

The flags differ. `--for both` targets Claude Code and opencode, excluding Codex. Use `--for claude` for installation and `--llm claude-code` for execution. See [Codex skill management](../how-to/codex-skills.md) and [running with Codex](../how-to/codex-run.md).

**Missing a flag?** In Bash, compare `type -a ai-dossier` and `ai-dossier --version` with `"$(npm prefix -g)/bin/ai-dossier" --version`. A repository's `node_modules/.bin` can shadow the global CLI, including an unbuilt checkout missing `dist/cli.js`. Run the global binary by full path or open a terminal outside the checkout.

---

## What execution looks like

After the CLI verifies a dossier and launches an agent, the agent works through the dossier's phases and checks its success criteria — adapting to your project as it goes:

```
Running: scaffold-typescript-project (verified ✓ checksum + signature)

  ✓ Detected package manager: pnpm
  ✓ Created tsconfig, src/, test/ layout
  ✓ Configured Biome + vitest
  ✓ Validation: `pnpm build` and `pnpm test` pass

Done.
```

The agent figures out the specifics (your package manager, your layout); the dossier supplies the goal, the constraints, and the success criteria.

---

## Next steps

- [Author your first dossier](../tutorials/your-first-dossier.md) — build one from scratch
- [Author and publish](../tutorials/author-and-publish.md) — turn a skill into a signed, distributable dossier
- [Browse examples](../../examples/) — real-world dossiers to copy
- [Isn't a dossier just a skill?](../explanation/faq.md#isnt-a-dossier-just-a-skill) and the rest of the [FAQ](../explanation/faq.md)
- [Authoring Guidelines](../guides/authoring-guidelines.md) — write dossiers agents follow well
