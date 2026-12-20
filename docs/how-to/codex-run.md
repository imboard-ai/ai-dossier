# Run a dossier with Codex

Install and authenticate the [Codex CLI](https://developers.openai.com/codex/cli/).
Check that the `codex` executable is on your `PATH` with `codex --version`.
Run `ai-dossier` from a terminal in the directory where you want Codex to work.

```bash
ai-dossier run ./workflow.ds.md --llm codex
ai-dossier run ./workflow.ds.md --llm codex --model MODEL_NAME
```

After verification and any risk confirmation, `ai-dossier` opens an interactive
session with `codex [--model MODEL_NAME] -- <prompt>`. It passes the verified
dossier as the initial prompt, including its frontmatter and line breaks, and
inherits the current working directory and terminal. The operating system's
argument size limit applies to the prompt.

Use `--dry-run` to preview the run and its redacted Codex invocation without
opening a session. If the executable is missing, the command fails and reports
how to install it. Codex selection is explicit. Auto-detection still checks
Claude Code first and then opencode.

`--headless`, `--budget`, `--permission-mode`, and `--allowed-tools` are
unsupported with `--llm codex`. Use Codex's own configuration for Codex
permissions.
