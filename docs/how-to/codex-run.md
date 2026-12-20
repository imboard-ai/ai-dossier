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

## Headless runs

```bash
ai-dossier run ./workflow.ds.md --llm codex --headless --model MODEL_NAME
```

Headless runs use `codex exec --json [--model MODEL_NAME] -`. The verified
dossier goes through stdin. Codex inherits the working directory and uses its
configured sandbox policy and normal repository check. [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive/)

After Codex exits successfully and reports a completed turn, `ai-dossier`
prints the final response on stdout. A malformed or incomplete event stream,
an agent error, or a launch failure returns status `2`. A nonzero Codex exit
status is propagated and interruption returns `128` plus the signal number.
Diagnostics use fixed messages and omit Codex stderr and raw events.

`--budget`, `--permission-mode`, and `--allowed-tools` are unsupported with
`--llm codex` in either mode.
