# Run a dossier with Codex

Install and authenticate the [Codex CLI](https://developers.openai.com/codex/cli/).
Check that the `codex` executable is on your `PATH` with `codex --version`.
Run `ai-dossier` from a terminal in the directory where you want Codex to work.

On Windows, an npm install of Codex adds a `codex.cmd` script, which Dossier
can't start. If the run reports `Codex executable not found` although
`codex --version` works, [install the skill](codex-skills.md) and use it inside
Codex instead.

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

## Follow a workflow in the current Codex session

Install a registry skill with `ai-dossier install-skill <name> --for codex` and
select it from Codex's `$` skill menu. For example, the full-cycle trigger calls
`ai-dossier run imboard-ai/git/full-cycle-issue --pull`, then follows the workflow
from stdout. Each implicit `ai-dossier run` in that Codex session independently
verifies its dossier, applies the usual risk checks, and returns the verified
content to the session. Status and risk messages go to stderr. The same handoff
applies to commands run by a Codex session launched with `--llm codex`.

The handoff takes precedence over the configured default and starts no executor.
It uses Codex's shell thread ID or a marker inherited from the `ai-dossier`
launch. [Codex shell command metadata](https://github.com/openai/codex/tree/main/codex-rs/exec-server#command-metadata)

In a session launched by `ai-dossier`, omit `--llm` for further Codex
steps. The launch marker prevents another `--llm codex` from starting a recursive
executor. To switch deliberately, specify `--llm opencode` or another supported
executor. That child's environment starts without the Codex routing markers.
Defaults in unrelated shells remain unchanged.

Handoffs use the current model and session. They reject `--model`, `--headless`,
and verification-skip options. `--dry-run` previews the handoff. A declared
Claude-only requirement such as `AskUserQuestion` or `SubagentHandback` stops a
Codex run. When a workflow describes a Claude Code requirement in prose, check
for a Codex equivalent before taking the dependent action. Use a compatible
dossier or explicitly choose the executor the required tool supports.

For an end-to-end check using signed, read-only fixtures, follow the
[disposable Codex walkthrough](codex-walkthrough.md).
