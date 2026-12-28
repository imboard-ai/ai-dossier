# Quick Start

A dossier is an agent skill with a version and a signature (a `.ds.md` file), so everyone installs the same thing and can verify who wrote it and that it wasn't changed.

In this guide you check a signed skill, run it once, then install it. The skill, Today's Work Summary, turns today's Git commits into a short report. The steps are the same for Claude Code and Codex. Use the command for your agent.

<a id="start-with-codex"></a><a id="agent-skills"></a>

## Before you start

- Pick a Git repository with a commit from today, so you can check the result against `git log`.
- Open a regular terminal in that repository, not an agent session.
- Check that `node --version` reports 22.23.4 or newer. You don't need a global Dossier install.
- For steps 3 and 4, install and sign in to [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or the [Codex CLI](https://developers.openai.com/codex/cli/). Check `claude --version` or `codex --version` in the same terminal.

## 1. Preview the skill

Review the [pinned skill source](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/today-summary-skill/content?version=1.0.3). It instructs the agent to read Git history and summarize the changes. Then verify and preview it:

```bash
# Claude Code
npx @ai-dossier/cli@0.111.1 run imboard-ai/git/today-summary-skill@1.0.3 --llm claude-code --dry-run
# Codex
npx @ai-dossier/cli@0.111.1 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex --dry-run
```

`--llm` picks the agent that `run` starts: `claude-code` or `codex`. `--dry-run` stops before starting it.

The first `npx` call may ask to download the pinned CLI and can take several
minutes on a slow connection. If it stalls, press Ctrl+C and retry with
`npx --loglevel=http @ai-dossier/cli@0.111.1` followed by the same arguments
to see npm requests. If npm is unavailable, see the
[standalone binary](installation.md#standalone-binary-no-nodejs) and use
`ai-dossier` in place of `npx @ai-dossier/cli@0.111.1`.

## 2. Handle the first-time signer prompt

The first run blocks an unknown signer on purpose. If the terminal says
`Valid signature but key is not in trusted list` and `Recommendation: BLOCK`,
stop at the preview. A valid signature confirms that the file matches the
signing key. You still need to confirm who owns that key and review what the
skill asks the agent to do.

1. Compare the **full public key** the CLI printed with the imboard-ai key in
   [KEYS.txt](https://github.com/imboard-ai/ai-dossier/blob/main/KEYS.txt).
   The printed key comes from the skill, so it cannot vouch for itself. KEYS.txt
   lives in this GitHub repository, separately from the registry that served the
   skill. If the two keys differ, stop.
2. If the key matches and you want to trust the signer for future dossiers,
   replace `CONFIRMED_PUBLIC_KEY` with the value from KEYS.txt and run:

   ```bash
   npx @ai-dossier/cli@0.111.1 keys add "CONFIRMED_PUBLIC_KEY" imboard-ai
   ```

   This adds the signer to your user trust store (`~/.dossier/trusted-keys.txt`).
   To practice with temporary trust instead, use the
   [verification exercise](../how-to/verify-signed-skill.md).
3. Rerun the preview. Look for `All verifications passed` and a `Would run:` line
   that starts with `claude` or `codex`. `DRY RUN MODE - No execution` means the
   preview stopped before starting the agent.

A valid signature proves integrity and origin. It does not make a skill safe to run.

## 3. Get your first summary

After a successful preview, run the same command without `--dry-run`. Do this only for a skill you trust. It needs no skill installation.

```bash
# Claude Code
npx @ai-dossier/cli@0.111.1 run imboard-ai/git/today-summary-skill@1.0.3 --llm claude-code
# Codex
npx @ai-dossier/cli@0.111.1 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex
```

Expect a **Today's Work Summary** with the commits it found and a summary of
the changes. Compare the result with `git log --since=midnight --oneline --all`.

## 4. Install it for reuse

Continue only after a successful preview, because installation alone can succeed with an unknown signer. Check for an existing skill with the same name and local edits first.

```bash
# Claude Code
npx @ai-dossier/cli@0.111.1 install-skill imboard-ai/git/today-summary-skill@1.0.3 --for claude
# Codex
npx @ai-dossier/cli@0.111.1 install-skill imboard-ai/git/today-summary-skill@1.0.3 --for codex
```

`--for` picks where the skill is installed: `claude` or `codex`. It is a different flag from `--llm`, and the Claude Code value is `claude`, not `claude-code`. `--for both` targets Claude Code and opencode, excluding Codex.

Open a new agent session in your repository and find the skill in the menu: type `/today-summary-skill` in Claude Code or `$today-summary-skill` in Codex.

Some other skills call `ai-dossier` while they run. For those, [install the CLI](installation.md#install-the-cli) so it is on your PATH.

### Remove it

In CLI 0.111.1 the Claude Code command also deletes `~/.config/opencode/skills/today-summary-skill` if present. Skip it if that directory exists or you need either copy.

```bash
# Claude Code
npx @ai-dossier/cli@0.111.1 install-skill --for claude --remove today-summary-skill
# Codex
npx @ai-dossier/cli@0.111.1 install-skill --for codex --remove today-summary-skill
```

For updates and more options, see [Codex skill management](../how-to/codex-skills.md), [running with Codex](../how-to/codex-run.md) and [using Dossier with Claude Code](../guides/claude-code-integration.md).

### Missing a flag?

This can happen with a global `ai-dossier` install. In Bash, compare `type -a ai-dossier` and `ai-dossier --version` with `"$(npm prefix -g)/bin/ai-dossier" --version`. A repository's `node_modules/.bin` can shadow the global CLI, including an unbuilt checkout missing `dist/cli.js`. Run the global binary by full path or open a terminal outside the checkout.

---

## Other ways to run a dossier

### MCP server for Claude Code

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

### Zero install: paste a URL into any LLM

Any LLM that can read a URL can run a dossier — no tooling required:

```
Run the dossier at:
https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/setup/scaffold-typescript-project.ds.md
```

Want to verify it first?

```bash
npx @ai-dossier/cli verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/examples/setup/scaffold-typescript-project.ds.md
```

---

## File conventions (10 seconds)

- **`.ds.md`** — dossier files (immutable instructions, checksummed)
- **`.dsw.md`** — working files (mutable execution state, not verified)
- **Frontmatter** — `ai-dossier sign` writes standard `---` YAML in the [Agent Skills](https://agentskills.io/specification) layout, so a signed dossier is also a valid skill. Hand-written dossiers often use the `---dossier` JSON layout, which the CLI reads and converts. See the [FAQ](../explanation/faq.md#which-frontmatter-layout-does-a-dossier-use).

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

- [Verify a skill and catch an edit](../how-to/verify-signed-skill.md) without running an agent
- [Share a skill between Claude Code and Codex](../how-to/share-claude-code-skill-with-codex.md) on the same version
- [Author your first dossier](../tutorials/your-first-dossier.md) — build one from scratch
- [Author and publish](../tutorials/author-and-publish.md) — turn a skill into a signed, distributable dossier
- [Browse examples](../../examples/) — real-world dossiers to copy
- [Isn't a dossier just a skill?](../explanation/faq.md#isnt-a-dossier-just-a-skill) and the rest of the [FAQ](../explanation/faq.md)
- [Authoring Guidelines](../guides/authoring-guidelines.md) — write dossiers agents follow well
- Running many issues in parallel: the [14-issue case study](https://ai-dossier.dev/ai-dlc-case-study/) and a [fleet cycle walkthrough](https://ai-dossier.dev/ai-dlc/)
