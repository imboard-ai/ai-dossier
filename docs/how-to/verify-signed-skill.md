# Verify a signed skill in two minutes

See why a valid signature can still be blocked. You need Bash, curl and
`ai-dossier` on your PATH (tested with the global CLI 0.110.0 on Node 24).
No GitHub login, model subscription or workflow execution is involved.

## Check the key first

For this exercise the expected imboard-ai Ed25519 public key is
`m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=`.
The walkthrough author matched it against a previously trusted imboard-ai
key. Before granting real trust, confirm the full value through a channel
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
  cd "$demo"
  curl -fsSL https://raw.githubusercontent.com/imboard-ai/ai-dossier/7cb945e846d2003182b642841515ac6fa461c08e/examples/test/hello-world.ds.md -o hello.ds.md

  check() {
    local code=0
    ai-dossier verify "$1" || code=$?
    echo "$1 exit $code"
    test "$code" = "$2"
  }

  check hello.ds.md 1
  ai-dossier keys add 'm97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE=' imboard-ai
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
