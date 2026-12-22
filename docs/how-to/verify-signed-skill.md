# Verify a signed agent skill before running it

Verify an agent skill’s signature before you run it. Check the publisher’s key, then edit one instruction and see why verification fails.

This exercise uses a signed Hello World skill. It requires no sign-in, tracking, model subscription or agent run.

## Before you start

Use Linux or macOS with Bash, curl, GitHub and registry network access,
Node.js 22.23.4 or newer and the Dossier CLI on your PATH. Check with
`node --version` and `ai-dossier --version`. If needed, install the CLI with
`npm install -g @ai-dossier/cli` in a disposable environment. Installation
persists outside the exercise.

If timing yourself, record setup separately, ending when both commands work.
Start the challenge clock at the key check and stop after comparing the results.
**Five minutes is a target.** We haven't measured newcomer completion time.

## Check the key first

For this exercise the expected imboard-ai Ed25519 public key is
`m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=`.
Compare it character for character with `public_key` in the
`dossier.signature` field of the [independently hosted Fleet Cycle registry entry](https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/fleet-cycle/content).
Stop if the keys differ or you cannot confirm the match. The block below
also requires that match before adding the key. It reads the registry file
as text and never runs it.

The author also checked against a previously trusted imboard-ai key.
Agreement across hosts alone does not establish ownership. Before granting
real trust, confirm the full value through a channel
you already trust, such as a maintainer you know or a previously verified
key record. A name, a key embedded in the download and a suggested
`keys add` command cannot establish identity. If you cannot confirm it,
keep trust confined to this disposable exercise.

## Paste this block into Bash

The subshell downloads a pinned [Hello World](../../examples/test/hello-world.ds.md)
into a fresh temporary home. It discards the test trust store on exit.
Only the second check should pass. To stop early, press Ctrl+C in Bash.

```bash
(
  set -eu
  demo=$(mktemp -d)
  trap 'rm -rf -- "$demo"' EXIT
  export HOME="$demo"
  test "$(node -p "require('node:os').homedir()")" = "$demo"
  cd "$demo"
  curl -fsSL https://raw.githubusercontent.com/imboard-ai/ai-dossier/7cb945e846d2003182b642841515ac6fa461c08e/examples/test/hello-world.ds.md -o hello.ds.md

  check() {
    local code=0
    ai-dossier verify "$1" || code=$?
    echo "$1 exit $code"
    test "$code" = "$2"
  }

  check hello.ds.md 1
  key='m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE='
  curl -fsSL https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/fleet-cycle/content -o reference.txt
  grep '^  dossier\.signature:' reference.txt | grep -Fq '"public_key":"'"$key"'"'
  ai-dossier keys add "$key" imboard-ai
  check hello.ds.md 0
  cp hello.ds.md edited.ds.md
  printf '\nExtra instruction\n' >> edited.ds.md
  check edited.ds.md 1
  check missing.ds.md 1
)
```

## Compare your results

1. **Unknown signer (exit 1).** Look for `Valid signature but key is not in trusted list` and `Recommendation: BLOCK`.
2. **Same file after adding the confirmed key (exit 0).** Expect `Signature VERIFIED` and `Recommendation: ALLOW`.
3. **Edited copy (exit 1).** Expect `Checksum INVALID`.
4. **Missing file (exit 1).** Expect `ENOENT: no such file or directory`.

**Finish here** if all four messages and exit codes match. The block exits
zero when the codes match, even if a different error caused a failure.
Look for `Checksum INVALID` to distinguish an edit from a missing file. If any message
differs or the block stops early, stop and check the download and key before
retrying. Leave your regular trust settings alone.

A verified signature ties the signed content to the holder of a private
key. It cannot tell you whether the instructions are safe or appropriate
for your environment. Before running any skill, read its commands, requested
permissions and data destinations. Avoid importing keys just to clear a block.

## Optional feedback

You can finish or stop at any point without answering. To see the choices,
[preview an outcome](https://ai-dossier.dev/challenge-feedback/). Choose
verification if the trusted file passed, or task success only if you ran and
checked the daily summary below. You can also pick where you got stuck or
skip. The preview sends and saves no answers. Opening the page can leave
ordinary hosting logs, including your IP address and browser information.
[How the preview handles data](measure-first-verification.md#challenge-feedback-preview).

### In a guided session

If a facilitator asks, you can report whether this was your first successful
verification. Answer yes only if you saw the first three messages and exit codes
above for the first time. You can also say no or skip the question.
Share no terminal output or personal details. There is no automatic reporting.

## Optional next step

Try the **daily summary** in [Starter tasks](starter-tasks.md). This is
a separate exercise with its own setup and signer checks. An agent acts
only when you give it the reviewed task and prompt in an isolated session.
Allow only read-only Git log, diff and file reads in the synthetic repository.
Expect a text summary of two commits and the files they changed. Stop if the
agent requests writes, network access or permission to run sample code.
