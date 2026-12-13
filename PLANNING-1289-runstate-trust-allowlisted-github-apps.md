# Issue #1289: runstate ignores every milestone posted by a GitHub App identity

## Problem
Since imboard-monorepo agent boxes post as the `imboard-agent` GitHub App (imboard-monorepo#5495), every
runstate milestone carries `author_association: NONE`, so the #932 trust filter drops them all: `runstate
list/last/verify`, gate-issue resume, sched slot freeing + stall rule, and ship's verdict-freshness gate are
blind. `gh issue view --json comments` (GraphQL) has no App field; REST has `performed_via_github_app.slug`,
`user.type`, `user.login`. plan_reused=false (no plan:v1 artifact on the issue).

## Acceptance Criteria
1. A comment posted by an allowlisted GitHub App (performed_via_github_app.slug in the allowlist, user.type=Bot, user.login=<slug>[bot]) is trusted by every trusted reader.
2. A comment by a GitHub App NOT on the allowlist stays untrusted.
3. A comment whose login looks like the App but carries no performed_via_github_app stays untrusted (spoof).
4. Every consumer benefits: runstate list/last/verify, gate-issue resume (verify), sched slot freeing + stall rule (runstate last/list --trusted and groundtruth setupInfo), ship's verdict-freshness gate (runstate list), plus plan get/classify/batch compose/fence abort-dedup.
5. The allowlist is explicit and per repository; never "trust all bots".

## Approach
- Allowlist lives in the target repo's DEFAULT-branch `.dossierrc.json`, key `runstate.trusted_apps: ["imboard-agent"]`,
  read via `gh api repos/<r>/contents/.dossierrc.json` (lazy, cached per process). Changing it needs push access,
  same as code. A repo variable was ruled out: the App gets HTTP 403 reading Actions variables. Machine config
  was ruled out: every fleet box would need it.
- core `trusted-author.ts`: `parseTrustedApps`, `trustedAppFor` (all three REST facts must agree), `isTrustedComment`.
- cli `gh.ts` `tryFetchComments` → `withAppAuthorship`: only when an untrusted-association comment holding an
  HTML marker exists AND the allowlist is non-empty AND its login names an allowlisted App, fetch the REST
  comment list once and set `trustedApp` on verified comments. Fails closed.
- Readers (`readTrustedMilestones`, `trustedCommentBodies`, `findLatestTrustedPlan`, fence `alreadyAborted`,
  batch compose) use `isTrustedComment`.
- sched `groundtruth.setupInfo` reads `ai-dossier runstate list --trusted --json` instead of raw gh comments
  (one trust rule, in the CLI).

## Reachability Evidence
Observed on imboard-monorepo#5552 with the published 0.95.0: "Ignored 10 newer runstate milestone(s) ... imboard-agent (NONE)".
REST shows performed_via_github_app.slug=imboard-agent, user.type=Bot, user.login=imboard-agent[bot].

## Predicted Files
- packages/core/src/trusted-author.ts, packages/core/src/index.ts
- cli/src/gh.ts, cli/src/plan-artifact.ts, cli/src/commands/runstate.ts, cli/src/commands/batch.ts
- packages/sched/src/groundtruth.ts, packages/sched/src/index.ts
- tests in packages/core, cli, packages/sched; version bumps core/cli/sched

## Reusable Code
`exec`, `parseGhJson`, `ghFailure`, `snippet` in cli/src/gh.ts; `parseMilestoneListJson` in sched.

## Risk Areas
Security: forging trust. Mitigated by explicit allowlist + three-fact check + default-branch-only config.

## Test Scope
core unit tests for trustedAppFor/parseTrustedApps/isTrustedComment; cli runstate tests through mocked gh
(allowlisted trusted, non-allowlisted rejected, spoofed login rejected, verify resumes); sched groundtruth setupInfo.

## Open Questions
none

## Visual Review
false (CLI only)

## Base Branch
main
