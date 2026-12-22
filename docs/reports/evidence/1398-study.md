# Can five new developers verify a skill and use one independently?

Operator draft for #1398. Only the synthetic exercise below has run. No provider,
budget, recruitment, account access or collection is approved. Keep this public
protocol out of participant materials. Before any pilot, obtain separate approval
for the provider, data handling, environment and spend.

## Screen without naming the product

Use an unbranded provider invitation and a clean browser. Show only the quoted
text for each step, plus the specified materials when released.

> We're studying how developers approach a Git task. Allow up to 30 minutes,
> including screening. Participation is optional. Skip questions or stop at
> any time. Every admitted participant receives USD 25 even if they fail,
> time out or stop early. Screening alone is unpaid. The provider checks
> eligibility and repeats and scores actions and answers inside a disposable
> workspace. Only group counts go to the research team. Search engines and websites
> receive queries and requests, and the hosted agent processes task inputs.
> Use no personal data,
> projects or logins. Do you consent to participate and to this observation?

Stop unless yes. Ask in free text without examples or autocomplete.

> Do you currently develop software? Which coding agents did you use in
> the last 30 days? Which tools for sharing agent instructions have you
> used or seen? Have you worked on such tools or taken this study before?

Admit external developers reporting Codex or Claude Code use within 30 days.
Exclude project staff, contributors, affiliates, repeat participants and
anyone familiar with Dossier or the exercise. Require the provider to check
affiliations, contributions and prior participation privately before admission. After reveal ask “Before this session, had you
seen this product or exercise?” Exclude yes or unknown from evidence while
honoring payment. Never send screening answers to the project.

Proposed ceiling **USD 300 total** for up to eight admissions at USD 25
plus at most USD 100 combined fees, workspace costs and taxes. Reserve each
payment on admission. Stop at eight or before exceeding the cap, even if
fewer than five succeed. No replacements outside the cap.

## Release one step at a time

Use one Monday–Sunday UTC window. The provider enforces the clock, with
no coaching. End at 30 minutes or on withdrawal. Discard withdrawn observations.
Use only approved search, web and agent services through a shared provider
proxy without personal accounts. Disclose processors and retention before
consent. Keep scoring records inside the disposable workspace. Destroy session material after scoring. Require a
provider-approved deletion schedule for eligibility and payment records.

1. **Screen (3 minutes), then search (5 minutes).** No sponsor name, prefilled
   query, product links, agent suggestions or visible task workspace. Allow
   ordinary public search without sign-in, downloads or execution.

   > You need a summary of today's Git changes. Find reusable instructions
   > for your coding agent. Where would you look and what would you choose?
   > It's fine to find nothing.

   Lock the unaided result (Dossier found, other only, nothing or unknown)
   before reveal. Count a spontaneous find separately from prompted success.
   Flag exposure to the answer key or prior challenge solutions as contaminated
   and exclude that attempt from the independent goal.

2. **Verify (10 minutes).** Reveal Dossier, ask the prior familiarity question
   and provide the [signed skill challenge](../../how-to/verify-signed-skill.md)
   through “Compare your results” only. Use its disposable Bash setup with
   prerequisites and CLI preinstalled. Restrict downloads to challenge sources.

   > Follow the challenge yourself. Check the key and explain what happened
   > for the original, trusted, edited and missing files. Stop on a mismatch.

   Require observed key comparison and all four actual diagnostics and exits
   per the guide. Pasting expected answers or showing a final zero fails.
   On mismatch or timeout stop the trial. Never run the downloaded demo.

3. **Use (12 minutes).** After a pass switch to a clean provider-supplied
   Codex or Claude Code sandbox matching the participant's agent. Before
   admission the operator must have prepared the [starter sample](../../how-to/starter-tasks.md)
   and independently checked the daily summary pin, signature, trust, digest
   and full text per that guide. Repeat fixture setup if the UTC date changes.
   Mount only the read-only sample, set UTC and enforce the guide's isolation.
   Give the participant only the reviewed summary text, safety boundary and
   daily summary prompt from the guide. Withhold the guide, tests, expected
   results and previous session context from both participant and agent.

   > Give the supplied skill, boundary and prompt to the agent in this sample.
   > Return its summary. Stop on any request for additional permissions.

   Require observed invocation with that skill, a passing summary under the
   starter answer key, permitted tool trace and unchanged before/after checks
   on the same fixture and settings. A correct guess or verification alone
   earns no task credit. If isolation or checks are unavailable, stop and
   mark the outcome unknown.

Only the prescribed materials and designated task agent are allowed. Flag
human help, extra agents or hints at the affected step and all later steps
as assisted. Preserve earlier independent passes. Never count assistance
or contaminated work toward the joint goal.

## Request one aggregate attestation

Require the provider to attest the dates, protocol revision, eligibility,
consent and deduplication across the entire pilot, counting only the first
admitted attempt per person, including failures. Request totals for admissions,
exclusions, repeats removed, distinct eligible participants, unaided results,
independent verification, observed independent use and **both in the same
attempt**. Include assisted, failed and unknown counts and stage coverage.
Flags can overlap. Export no IDs, hashes, recordings, transcripts or individual
rows. Suppress identifying breakdowns. No provider data goes to product telemetry.

For comparison with the [weekly ledger](../../how-to/measure-first-verification.md),
use paid / eligible-deduplicated / person for the supplied challenge's
verification and useful-task stages only with attestation. Preserve the first
challenge entry route, using guide only for those entering via the supplied
guide and unknown if unclear. Keep the joint
decision and search results separate. Use null for unmeasured stages and
zero only when observed. Never add weeks, stage totals or anonymous responses.

## Replay the scoring rule offline

Run this block with Node from the checkout. Letters are invented for this
exercise only. Each row gives the attempt, eligibility, independent verification
and task result. G received help only after verification.

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
const rows = [
  ...Array.from('ABCDEA', id => [id, true, true, 'pass']),
  ['F', true, false, 'failed'],
  ['G', true, true, 'assisted'],
  ['H', true, true, 'verification only'],
  ['I', false, false, 'screened out'],
]
function score(attempts, attested) {
  if (!attested) return null
  const seen = new Set()
  let verified = 0, both = 0
  for (const [id, eligible, independent, task] of attempts) {
    if (seen.has(id)) continue
    seen.add(id)
    if (!eligible || !independent) continue
    verified++
    if (task === 'pass') both++
  }
  return { verified, both }
}
assert.deepEqual(score(rows, true), { verified: 7, both: 5 })
assert.equal(score(rows.filter(([id]) => id !== 'E'), true).both, 4)
assert.equal(score([...rows, ['F', true, true, 'pass']], true).both, 5)
assert.equal(score(rows, false), null)
console.log(score(rows, true))
JS
```

Ten synthetic submissions yield one duplicate, one pre-admission rejection,
eight distinct eligible attempts, seven independent verifications and five
joint passes. Without E the repeat cannot rescue the goal.

Only one attested joint count of at least five meets the paid pilot goal.
Below five, inspect the first observed obstacle before expanding. With no
approved provider the actual counts, discoverability, timing and ability
to finish independently remain unknown. Even a pass cannot establish
organic adoption, repeat use or a population success rate.
