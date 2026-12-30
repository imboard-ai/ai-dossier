# Quick Start

A dossier is an agent skill with a version and a signature (a `.ds.md` file), so everyone installs the same thing and can verify who wrote it and that it wasn't changed.

## Run an existing signed skill

In this guide you check a published skill, run it once, then install it. You don't create any files. The skill, Today's Work Summary, turns today's Git commits into a short report. The steps are the same for Claude Code and Codex. Use the command for your agent.

To write a new skill instead, see [Your First Dossier](../tutorials/your-first-dossier.md).

<a id="start-with-codex"></a><a id="agent-skills"></a>

## Before you start

**Steps 1 to 4 are terminal commands.** Open PowerShell or Command Prompt (Windows) or Terminal (macOS, Linux) in the Git repository whose commits you want to summarize. Don't paste them into a Claude or ChatGPT chat. You type inside the agent only in [step 5](#5-use-the-installed-skill).

Run these checks one at a time in that terminal. They work the same on Windows, macOS and Linux.

| Run | You need to see | If not |
|-----|-----------------|--------|
| `node --version` | `v22.23.4` or newer | [Install Node.js](https://nodejs.org/) and open a new terminal |
| `git log --since=midnight --oneline --all` | At least one commit | Go to a repository with a commit from today, or commit something |
| `claude --version` or `codex --version` | A version number | See below |

The agent check matters because the desktop app and the command-line tool are separate. Having the Codex or Claude desktop app does not mean `codex` or `claude` works in your terminal.

- **Steps 1 and 2** only check the skill. They don't need an agent.
- **Step 3** starts the agent from the terminal, so `claude` or `codex` must work there. Install and sign in to [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or the [Codex CLI](https://developers.openai.com/codex/cli/).
- **Steps 4 and 5** install the skill for an agent you open yourself. If the check failed, skip step 3 and continue there.

**On Windows:** if PowerShell says that running scripts is disabled, use Command Prompt. If step 3 reports `Codex executable not found` although `codex --version` works, npm installed Codex as a `.cmd` script that Dossier can't start. Use steps 4 and 5 instead.

You don't need a global Dossier install.

## 1. Preview the skill

Review the [pinned skill source](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/today-summary-skill/content?version=1.0.3). It instructs the agent to read Git history and summarize the changes. Then, in the terminal, verify and preview it.

Claude Code:

```bash
npx @ai-dossier/cli@0.111.2 run imboard-ai/git/today-summary-skill@1.0.3 --llm claude-code --dry-run
```

Codex:

```bash
npx @ai-dossier/cli@0.111.2 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex --dry-run
```

`--llm` picks the agent that `run` starts: `claude-code` or `codex`. `--dry-run` stops before starting it.

The first `npx` call may ask to download the pinned CLI and can take several
minutes on a slow connection. If it stalls, press Ctrl+C and retry with
`npx --loglevel=http @ai-dossier/cli@0.111.2` followed by the same arguments
to see npm requests. If npm is unavailable, see the
[standalone binary](installation.md#standalone-binary-no-nodejs) and use
`ai-dossier` in place of `npx @ai-dossier/cli@0.111.2`.

### Did it download, or was it blocked?

These two failures need different fixes:

| The output says | What happened | What to do |
|-----------------|---------------|------------|
| `All registries failed` or an HTTP `403` | The skill was **not downloaded**. Nothing was checked. | If you ran it in a hosted chat or sandbox, its network rules may block the registry. Run the same command in a terminal on your own computer. Trusting a key won't help. |
| `Recommendation: BLOCK` and `key is not in trusted list` | The skill was **downloaded and its signature is valid**, but you don't trust the signer yet. | Expected on the first run. Continue with step 2. |
| `BLOCK` with an invalid checksum or signature | The file does not match what was signed. | Stop. Don't add a key to get past it. |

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
   npx @ai-dossier/cli@0.111.2 keys add "CONFIRMED_PUBLIC_KEY" imboard-ai
   ```

   This adds the signer to your user trust store (`~/.dossier/trusted-keys.txt`).
   To practice with temporary trust instead, use the
   [verification exercise](../how-to/verify-signed-skill.md).
   It stays trusted for later runs, until you remove that line from the file.
   On Windows the file is `%USERPROFILE%\.dossier\trusted-keys.txt`.
3. Rerun the preview from step 1, with the same pinned version. A passing Codex
   preview includes these lines (shortened):

   ```text
   ✅ Checksum VALID - content has not been tampered with
   ✅ Signature VERIFIED - from trusted author
   Recommendation: ALLOW
   🧪 DRY RUN MODE - No execution
   Would run: codex -- "<prompt from 1.0.3.ds.md>"
   ✅ All verifications passed - ready to execute
   ```

   For Claude Code, `Would run:` starts with `claude`. It names the command and
   does not check that the agent is installed. `DRY RUN MODE` means the preview
   stopped before starting the agent.

A valid signature proves integrity and origin. It does not make a skill safe to run.

## 3. Get your first summary

After a successful preview, run the same command in the terminal without `--dry-run`. Dossier verifies the skill again, then starts the agent. Do this only for a skill you trust. It needs no skill installation.

Claude Code:

```bash
npx @ai-dossier/cli@0.111.2 run imboard-ai/git/today-summary-skill@1.0.3 --llm claude-code
```

Codex:

```bash
npx @ai-dossier/cli@0.111.2 run imboard-ai/git/today-summary-skill@1.0.3 --llm codex
```

### What a finished run looks like

You are done when the report lists the same commits as
`git log --since=midnight --oneline --all`. For example, in a test repository
where that command printed:

```text
ba7680e fix: ignore blank todo items
65f9d85 feat: add items to the todo list
91ee1a4 docs: add project README
```

the pinned skill, run with `--llm claude-code`, produced this report (excerpt):

> **Today you made 3 commits, all at 10:33**
>
> | Category | Commit | Change |
> |---|---|---|
> | Feature | `65f9d85` | Add items to the todo list (`todo.js`) |
> | Fix | `ba7680e` | Ignore blank todo items (`todo.js`) |
> | Docs | `91ee1a4` | Add project README (`README.md`) |

The wording and layout vary between runs and agents. The commits should not.

## 4. Install it for reuse

Continue only after a successful preview, because installation alone can succeed with an unknown signer. Check for an existing skill with the same name and local edits first. Then run this in the terminal.

Claude Code:

```bash
npx @ai-dossier/cli@0.111.2 install-skill imboard-ai/git/today-summary-skill@1.0.3 --for claude
```

Codex:

```bash
npx @ai-dossier/cli@0.111.2 install-skill imboard-ai/git/today-summary-skill@1.0.3 --for codex
```

`--for` picks where the skill is installed: `claude` or `codex`. It is a different flag from `--llm`, and the Claude Code value is `claude`, not `claude-code`. `--for both` targets Claude Code and opencode, excluding Codex.

## 5. Use the installed skill

**This step happens inside the agent, not in the terminal prompt.** Open a new Claude Code or Codex session in your repository and find the skill in the menu: type `/today-summary-skill` in Claude Code or `$today-summary-skill` in Codex. Compare the report with your commits, as in step 3.

**When is the signature checked?** `ai-dossier run` verifies the skill every time. An installed skill is a local file that the agent loads directly, so Dossier does not check it again when you use it.

Some other skills call `ai-dossier` while they run. For those, [install the CLI](installation.md#install-the-cli) so it is on your PATH.

### Remove it

In CLI 0.111.2 the Claude Code command also deletes `~/.config/opencode/skills/today-summary-skill` if present. Skip it if that directory exists or you need either copy.

Claude Code:

```bash
npx @ai-dossier/cli@0.111.2 install-skill --for claude --remove today-summary-skill
```

Codex:

```bash
npx @ai-dossier/cli@0.111.2 install-skill --for codex --remove today-summary-skill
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
