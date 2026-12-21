# Verify a signed agent skill before running it

In two minutes, check a signer, verify a signed skill and see an edited copy rejected without running the skill. You need Linux or macOS with Bash, curl and
`ai-dossier` on your PATH (tested with the global CLI 0.110.0 on Node 24).
No GitHub login, model subscription or workflow execution is involved.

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
The first and last failures are intentional.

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
)
```

| Check | Expected output | Verify exit |
| --- | --- | --- |
| Unknown signer | `Valid signature but key is not in trusted list`, `Recommendation: BLOCK` | 1 |
| Same file after adding the confirmed key | `Signature VERIFIED`, `Recommendation: ALLOW` | 0 |
| Edited copy | `Checksum INVALID` | 1 |

The whole block exits zero if the three exit codes match. Check the messages
too. A missing file can also produce a nonzero exit.

A verified signature ties the signed content to the holder of a private
key. It cannot tell you whether the instructions are safe or appropriate
for your environment. Before running any skill, read its commands, requested
permissions and data destinations. Avoid importing keys just to clear a block.

## Optional feedback in a guided session

If a facilitator asks, you can report whether this was your first successful
verification. Answer yes only if you saw all three messages and exit codes
above for the first time. You can also say no or skip the question.
Share no terminal output or personal details. There is no automatic reporting.
