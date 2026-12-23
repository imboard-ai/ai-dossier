/**
 * Ground truth for completion verification (#464, AC2 — "an agent exiting is
 * never proof of completion"). The engine never trusts the spawned agent's own
 * exit; it reconciles the claimed state against the durable sources — the
 * issue's runstate milestone trail (`ai-dossier runstate last`), GitHub
 * itself (`gh issue view`), and `git ls-remote` for the "new pushed commit"
 * stall signal. #468 adds the parked-PR state (`gh pr view`) and the setup
 * milestone's teardown keys (`gh issue view --json comments`).
 *
 * Everything is injectable (the `ExecFn` pattern from project.ts): tests —
 * and any consumer — supply fake ground truth and no subprocess runs.
 */

import {
  anchorFromCommonDir,
  isPortablePath,
  isTrustedAuthorAssociation,
  LOCAL_PATH_TOKEN,
  parseWorktreePorcelain,
  redactHomePaths,
  resolvePortablePath,
} from '@ai-dossier/core';
import { unwrapList } from './json';
import { DECISION_PENDING_LABEL } from './labels';
import {
  classifyWorkflowText,
  type MergeMechanism,
  parseRepoMergeSettings,
  REPO_MERGE_SETTINGS_JQ,
} from './merge-mechanism';
import { createExecFn, type ExecFn } from './project';
import { type BatchPhase, PHASES } from './types';

/**
 * A git ref name safe to pass as a literal CLI argument (CWE-88). Branch
 * strings originate from milestone output written by the spawned agent, so
 * they are untrusted: the leading alphanumeric anchor is what stops a crafted
 * "branch" (`--upload-pack=…`, `--repo=…`) from being read as an option, and
 * the body allows only the characters a real ref can carry. One constant
 * rather than a copy per call site — a security predicate that exists twice
 * is one that gets tightened once.
 */
const SAFE_REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** The latest runstate milestone on an issue, as `runstate last --json` reports it. */
export interface GroundTruthMilestone {
  phase: string;
  status: string;
  run: string;
  at: string;
  /** Every `key=value` line of the milestone, including the header's. */
  keys: Record<string, string>;
}

/**
 * A parked PR's GitHub state (#468 AC1) — the exact fields the watcher
 * decides on, from `gh pr view --json state,mergedAt,mergeable,labels`.
 */
export interface PrTruth {
  /** GitHub PR state: OPEN | MERGED | CLOSED. */
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  /** Set only for a genuinely merged PR (never inferred from state alone). */
  mergedAt: string | null;
  /** Mergeability as GitHub reports it; UNKNOWN while it is still computing. */
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  /** True when the PR carries the `auto-merge-blocked` label (the watcher's block signal). */
  blocked: boolean;
  /**
   * True when GitHub has an auto-merge REQUEST on the PR (`autoMergeRequest`
   * non-null, #874) — the label is not proof. Absent when the payload carried no
   * such field (older fixtures); `false` is a positive "no request".
   */
  autoMergeRequested?: boolean;
}

/** Teardown inputs recovered from a run's `setup` milestone (#468 AC2). */
export interface SetupInfo {
  /**
   * Worktree path (`worktree=` key of the setup milestone): portable (`<repo>/…`,
   * `<local>/…`, #1085) as parsed, absolute once {@link resolveSetupWorktree} resolved it.
   */
  worktree: string;
  /** Whether the worktree was claimed from the pool (`pool_claimed=true`). */
  poolClaimed: boolean;
  /**
   * The unit's working branch (`branch=` key), when the milestone carried it.
   * Currently unused by `runTeardown` — recovered for operator/debugging
   * value and future pool operations (e.g. branch pruning).
   */
  branch: string | null;
}

/**
 * An issue's closure as GitHub records it (#768) — what the anchor-close
 * predicate (`anchor-close.ts`) decides on. `stateReason` distinguishes a
 * member that SHIPPED (`COMPLETED`) from one closed as `NOT_PLANNED` /
 * `DUPLICATE`; `closer` is the PR or commit GitHub linked to the close event,
 * `null` when none was recorded (a hand close, or a rebase-merged PR GitHub
 * did not link — imboard#4116 is exactly that shape).
 */
export interface IssueCloseTruth {
  /**
   * `MISSING` (#768): the issue read failed while the repository itself
   * answered — deleted, transferred, or otherwise unresolvable. Distinct from
   * `undefined` (GitHub unreachable): it is a fact about THIS issue, so it
   * disqualifies the batch rather than stalling every read after it.
   */
  state: 'OPEN' | 'CLOSED' | 'MISSING';
  /** GitHub's `stateReason` (`COMPLETED`, `NOT_PLANNED`, `DUPLICATE`, `REOPENED`), or null. */
  stateReason: string | null;
  labels: string[];
  /**
   * What GitHub linked to the close event. A PR closer carries whether it
   * MERGED and into which base — an unmerged or wrong-base PR is not shipping
   * evidence. `null` = no linked PR or commit: a person closed it by hand.
   */
  closer:
    | {
        kind: 'pr';
        number: number;
        merged: boolean;
        baseRefName: string | null;
        /** The PR's own repository (`owner/name`) — a PR elsewhere can close this issue too. */
        repo: string | null;
      }
    | { kind: 'commit'; oid: string }
    | null;
  /**
   * PRs GitHub parsed as closing this issue (`Closes #N`), merged or not
   * (`closedByPullRequestsReferences`). The imboard#4116 shape: the PR merged,
   * GitHub declined to close the issue, a person closed it by hand — so the
   * close event has no closer, yet a merged PR still vouches for it.
   */
  closingPrs: ClosingPr[];
  /**
   * #850: GitHub reported more closing references than the one page read
   * (`pageInfo.hasNextPage`), so `closingPrs` is only a prefix of the list —
   * finding no reference that vouches in it is not a verified refusal.
   */
  closingPrsTruncated: boolean;
  /**
   * When the issue was last REOPENED (#799): an ISO timestamp, `null` when the
   * timeline verifiably holds no reopen, `undefined` when it could not be read.
   * A closing reference merged BEFORE the last reopen did not finish the issue
   * (that is why it was reopened), so it cannot vouch for a later hand close;
   * an unreadable reopen time is never read as "never reopened".
   */
  lastReopenedAt: string | null | undefined;
  /**
   * When the issue was CREATED (#850 review): an ISO timestamp, `null` when it
   * could not be read. A PR merged before the issue existed cannot have carried
   * a working `Closes #N` — only an edit made after the fact can link it — so
   * it cannot vouch for a hand close either.
   */
  createdAt: string | null;
  /**
   * When the issue was last CLOSED (#850): an ISO timestamp, `null` when it is
   * open or the time could not be read. A closing reference that merged after
   * this did not back the close, so it cannot vouch for it — whether or not
   * GitHub links a `Closes #N` added to a PR body after the fact. A closed
   * issue with no readable close time is never read as "no bound".
   */
  closedAt: string | null;
}

/** A PR that references an issue as closed by it (#768). */
export interface ClosingPr {
  number: number;
  merged: boolean;
  /** When it merged (ISO timestamp); `null` when unmerged or unreadable (#799). */
  mergedAt: string | null;
  baseRefName: string | null;
  repo: string | null;
}

/**
 * The result of looking for exactly one MERGED pull request whose head is a
 * given branch (#789) — `reconcileStaleBlockedBatches`'s automatic detection
 * of a batch PR the ledger never recorded (a hand-opened or manually-recovered
 * merge; the imboard#4255 shape). Positive evidence only: `found` requires
 * exactly one qualifying candidate — a batch with two is `ambiguous`, never a
 * guess between them.
 */
export type MergedPrLookup =
  | { kind: 'found'; pr: number; mergedAt: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; matches: number[] };

/** `reason=` values of a ship milestone that waits for its base branch, or stopped to (#1418). */
export const BASE_WAIT_REASON = 'base-red';
export const BASE_WAIT_EXPIRED_REASON = 'base-wait-expired';

/** The answers of `runstate base-wait check` (#1418). */
export const BASE_WAIT_VERDICTS = [
  'none',
  'waiting',
  'ready',
  'expired',
  'merged',
  'closed',
  'unknown',
] as const;

export interface BaseWaitCheck {
  verdict: (typeof BASE_WAIT_VERDICTS)[number];
  /** One line for the journal. */
  reason: string;
}

/** Parse `runstate base-wait check --json`; anything unexpected is `undefined`, never a verdict. */
export function parseBaseWaitJson(stdout: string | null): BaseWaitCheck | undefined {
  if (stdout === null) return undefined;
  try {
    const parsed = JSON.parse(stdout) as { verdict?: unknown; reason?: unknown } | null;
    const verdict = BASE_WAIT_VERDICTS.find((v) => v === parsed?.verdict);
    if (verdict === undefined) return undefined;
    return { verdict, reason: typeof parsed?.reason === 'string' ? parsed.reason : '' };
  } catch {
    return undefined;
  }
}

export interface GroundTruth {
  /**
   * Latest runstate milestone on the issue. **Tri-state (decision 2, option
   * A):** an object = the milestone; `null` = the issue verifiably has NO
   * milestone (known-absent); `undefined` = the poll FAILED (unreachable —
   * gh auth expired, `ai-dossier` missing, network down). Callers must PAUSE
   * decisions that need truth (stall, verify-fail) while unreachable, never
   * treat it as "no progress".
   */
  latestMilestone(issue: number): GroundTruthMilestone | null | undefined;
  /**
   * #622: every milestone posted at or after `since`, oldest first — the
   * milestones ONE dispatch produced.
   *
   * `latestMilestone` cannot answer what a dispatch achieved: a member that
   * posts `review done` and then a catch-up `implement done` fifteen seconds
   * later buries its own completion signal, and a reader seeing only the
   * newest milestone concludes the unit never finished and evicts it.
   *
   * OPTIONAL on the interface so existing implementations (and every test
   * double) stay valid; callers fall back to `latestMilestone` when it is
   * absent. Same tri-state as its siblings: `undefined` = poll failed.
   */
  milestonesSince?(issue: number, since: string): GroundTruthMilestone[] | undefined;
  /**
   * Whether the GitHub issue is CLOSED (a merged PR auto-closes it). False
   * when unreachable — an unreachable poll can never *confirm* completion,
   * which is the only direction this signal is used in.
   */
  issueClosed(issue: number): boolean;
  /** Current head sha of `branch` on origin, or null when unknown/absent/unreachable. */
  branchHead(branch: string): string | null;
  /**
   * A parked PR's GitHub state (#468). Same tri-state: `undefined` = poll
   * FAILED (unreachable — watcher decisions pause); an object = the truth.
   */
  prState(pr: number): PrTruth | undefined;
  /**
   * #887: what will merge a PR parked on `auto-merge` — native auto-merge allowed
   * on the repo and/or a watcher workflow. Optional and cached by the exec
   * implementation; `undefined` (or an absent method) = not detected, which the
   * callers treat as "unknown", never as "none".
   */
  mergeMechanism?(): MergeMechanism | undefined;
  /**
   * #1418: whether a run waiting for its base branch can resume, from `runstate base-wait
   * check --escalate` — which also tells a person, once, when the wait reaches its limit.
   * `undefined` = the check failed; keep waiting.
   */
  baseWait?(issue: number): BaseWaitCheck | undefined;
  /**
   * #1418: hand an issue to a person: the `decision-pending` label, then a comment. For a base
   * wait whose check never answered, so nothing else will tell anyone. False = not posted.
   */
  handToPerson?(issue: number, comment: string): boolean;
  /**
   * The number of an OPEN pull request the fleet opened from `branch`, or
   * `null` when none exists (#596): the terminal recovery branch's
   * ground-truth check — a unit that exited unverified may have already
   * opened a PR the milestone trail never recorded. Same tri-state as
   * `prState`: `undefined` = poll FAILED (unreachable — the caller must fail
   * closed, never park on an unconfirmed guess), and an unusable payload or
   * a branch name that fails ref validation counts as unreachable too, since
   * `null` is a positive claim the caller is entitled to act on. PRs from
   * forks that reuse the branch name are excluded — see
   * `parseOpenPrListJson`.
   */
  openPrForBranch(branch: string): number | null | undefined;
  /**
   * #789: the single MERGED pull request (if any) whose head is `branch`,
   * based against `base`, opened at or after `createdAtOrAfter`, and not from
   * a fork — `reconcileStaleBlockedBatches`'s automatic detection when
   * `batch.pr` was never recorded. OPTIONAL, like `issueCloseTruth`: only an
   * implementation constructed with a verified project repo (#768's
   * `resolveProjectRepo`) exposes it — without a pinned repo this method is
   * absent entirely rather than guessing which `gh pr list` result belongs to
   * the project. Same tri-state-plus-one as its siblings: `undefined` = the
   * poll failed or the payload was unusable (unreachable — the caller must
   * leave `batch.pr` alone, never treat it as `none`); an object is the
   * verified answer, including `ambiguous` (more than one qualifying PR — the
   * caller records nothing and journals the ambiguity, deduped).
   */
  mergedPrForBranch?(
    branch: string,
    base: string,
    createdAtOrAfter: string
  ): MergedPrLookup | undefined;
  /**
   * #824: one pull request's raw facts (`gh pr view <pr> -R <repo> --json
   * number,state,headRefName,baseRefName,isCrossRepository,mergedAt,createdAt`)
   * for `sched attach-pr`, which checks them with {@link checkBatchPrCandidate}
   * before recording an operator-named PR. OPTIONAL and repo-gated exactly like
   * `mergedPrForBranch`: absent without a verified project repo, so a caller
   * can never read a PR number from whatever repository gh resolves the cwd
   * to. `undefined` = the read failed or the payload was not a JSON object —
   * nothing verified, the caller must refuse.
   */
  batchPrCandidate?(pr: number): Record<string, unknown> | undefined;
  /**
   * Teardown inputs from the issue's `setup` milestone (#468): `null` = the
   * issue verifiably has no setup milestone; `undefined` = poll FAILED.
   */
  setupInfo(issue: number): SetupInfo | null | undefined;
  /**
   * The issue's current GitHub label names (#544) — what the engine's
   * per-tick hard-block re-check screens. Same tri-state as the polls above:
   * an array = the labels (`[]` = verifiably no labels); `undefined` = the
   * poll FAILED (unreachable). The distinction is load-bearing here, not
   * cosmetic: `[]` unblocks a `label:`-blocked unit, so a failed read must
   * never be flattened into it — that would dispatch an agent straight over
   * a live human hand-off whenever gh is down.
   */
  issueLabels(issue: number): string[] | undefined;
  /**
   * The issue's closure record (#768): state, `stateReason`, labels and the
   * close event's closer. Same tri-state as its siblings: `undefined` = the
   * poll FAILED, which the anchor-close predicate reads as "unknown", never
   * as closable. OPTIONAL like `milestonesSince` so existing implementations
   * stay valid; without it the anchor-close pass and the members-closed
   * reconcile evidence simply never fire.
   */
  issueCloseTruth?(issue: number): IssueCloseTruth | undefined;
}

/** Subprocess timeout: a hung gh/git call must not stall a tick. */
const GROUND_TRUTH_TIMEOUT_MS = 30_000;

/**
 * Default exec for ground-truth calls: like project.ts's `defaultExec` (never
 * throws) but with a hard timeout so a hung `gh`/`git` cannot stall a tick
 * indefinitely (ground truth is polled outside the state lock), and a failure
 * observer that warns on stderr — a broken ground-truth environment (gh auth
 * expired, `ai-dossier` missing from a cron PATH) is never silent.
 */
export const groundTruthExec: ExecFn = createExecFn(GROUND_TRUTH_TIMEOUT_MS, {
  onError: (file, args, err) =>
    process.stderr.write(
      `⚠ sched ground truth: '${file} ${args.join(' ')}' failed: ${err.message}\n`
    ),
});

/** One base-wait check walks up to 30 base commits (#1418); measured at about 10 s. */
const BASE_WAIT_TIMEOUT_MS = 90_000;

const baseWaitExec: ExecFn = createExecFn(BASE_WAIT_TIMEOUT_MS, {
  onError: (_file, args, err) =>
    process.stderr.write(`⚠ sched base wait: '${args.join(' ')}' failed: ${err.message}\n`),
});

/** Parse the stdout of `ai-dossier runstate last --issue N --json`. */
/**
 * #622: `runstate list --json`'s array form. Same tolerance as
 * {@link parseMilestoneJson} per element — an entry missing the three
 * required fields is skipped rather than failing the whole read, because
 * losing a well-formed terminal milestone to a malformed neighbour is the
 * exact failure this call exists to prevent.
 *
 * Tri-state like its sibling: `undefined` = the poll failed (unreachable),
 * `[]` = verifiably no milestones.
 */
export function parseMilestoneListJson(stdout: string | null): GroundTruthMilestone[] | undefined {
  if (stdout === null) return undefined;
  if (stdout.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return undefined;
    const out: GroundTruthMilestone[] = [];
    for (const item of parsed) {
      const one = parseMilestoneJson(JSON.stringify(item));
      if (one !== null) out.push(one);
    }
    return out;
  } catch {
    return undefined;
  }
}

export function parseMilestoneJson(stdout: string | null): GroundTruthMilestone | null {
  if (stdout === null || stdout.trim() === '' || stdout.trim() === 'null') return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed === null || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.phase !== 'string' ||
      typeof obj.status !== 'string' ||
      typeof obj.at !== 'string'
    ) {
      return null;
    }
    const keys: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === 'string') keys[key] = value;
    }
    return {
      phase: obj.phase,
      status: obj.status,
      run: typeof obj.run === 'string' ? obj.run : '',
      at: obj.at,
      keys,
    };
  } catch {
    return null;
  }
}

/** Repo merge settings change rarely; re-read at most this often (#887). */
const MERGE_MECHANISM_TTL_MS = 10 * 60 * 1000;

/** Config files whose presence means another merge bot may own the merge — opaque to sched. */
const MERGE_BOT_CONFIG_RE =
  /^(\.mergify\.yml|\.github\/mergify\.yml|\.kodiak\.toml|\.github\/\.kodiak\.toml)$/;
const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

/**
 * `gh api` jq projection: only the workflow files and merge-bot configs of the default
 * branch's recursive tree (one call), plus the `truncated` flag (a truncated tree cannot
 * prove a file is absent).
 */
const WATCHER_TREE_JQ =
  '{truncated, blobs: [.tree[] | select(.type == "blob") | select(.path | test(' +
  '"^(\\\\.github/workflows/[^/]+\\\\.ya?ml|\\\\.mergify\\\\.yml|\\\\.github/mergify\\\\.yml|\\\\.kodiak\\\\.toml|\\\\.github/\\\\.kodiak\\\\.toml)$"' +
  ')) | {path, sha}]}';

/** A git blob id — the only thing interpolated into the blob-read argv (CWE-88). */
const BLOB_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Whether a label watcher exists, read from the GitHub API for the repo's DEFAULT branch
 * (`git/trees/HEAD`), never from a local `origin/*` ref: a checkout's remote-tracking refs
 * are only as fresh as its last fetch, so a watcher added since would be invisible and a
 * positive "no watcher" could fail a unit that would have merged (#921). The API is
 * stateless (no checkout needed, no fetch, no ref mutation) and each blob is read by
 * immutable sha. `true` = a workflow merges on the label, `false` = every workflow was
 * read and none does, `null` = cannot tell (API failure, truncated tree, an unreadable
 * file, a remote reusable workflow, a Mergify/Kodiak config).
 */
function scanWatcherWorkflow(
  exec: ExecFn,
  slug: string,
  repoDir: string | undefined
): boolean | null {
  // No verified repo and no checkout: gh's `{owner}/{repo}` placeholders would resolve from an
  // arbitrary cwd, so refuse to scan rather than read the wrong repo's workflows.
  if (slug.includes('{') && repoDir === undefined) return null;
  const tree = exec(
    'gh',
    ['api', `repos/${slug}/git/trees/HEAD?recursive=1`, '--jq', WATCHER_TREE_JQ],
    repoDir
  );
  if (tree === null) return null;
  let blobs: { path: string; sha: string }[];
  try {
    const obj = JSON.parse(tree) as { truncated?: unknown; blobs?: unknown };
    if (obj.truncated !== false || !Array.isArray(obj.blobs)) return null;
    blobs = obj.blobs as { path: string; sha: string }[];
    if (blobs.some((b) => typeof b?.path !== 'string' || !BLOB_SHA_RE.test(String(b?.sha)))) {
      return null;
    }
  } catch {
    return null;
  }
  if (blobs.some((b) => MERGE_BOT_CONFIG_RE.test(b.path))) return null;
  let unknown = false;
  for (const b of blobs) {
    if (!WORKFLOW_FILE_RE.test(b.path)) continue;
    const text = exec(
      'gh',
      ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${slug}/git/blobs/${b.sha}`],
      repoDir
    );
    if (text === null) return null;
    const verdict = classifyWorkflowText(text);
    if (verdict === 'watcher') return true;
    if (verdict === 'unknown') unknown = true;
  }
  return unknown ? null : false;
}

/**
 * Detect the repo's merge mechanism (#887): `gh api repos/<r>` for
 * `allow_auto_merge` + allowed methods, and a scan of `.github/workflows` for a
 * label watcher. Pinned to the verified repo when there is one, else gh's
 * `{owner}/{repo}` cwd placeholders. Never throws.
 */
export function detectMergeMechanism(
  exec: ExecFn,
  repoDir: string | undefined,
  repo: { owner: string; name: string } | null
): MergeMechanism {
  const slug = repo !== null ? `${repo.owner}/${repo.name}` : '{owner}/{repo}';
  const settings = parseRepoMergeSettings(
    exec('gh', ['api', `repos/${slug}`, '--jq', REPO_MERGE_SETTINGS_JQ], repoDir)
  );
  return {
    nativeAutoMerge: settings?.nativeAutoMerge ?? null,
    watcherWorkflow: scanWatcherWorkflow(exec, slug, repoDir),
    allowedMethods: settings?.allowedMethods ?? [],
  };
}

/**
 * Ground truth backed by subprocess calls:
 * - `ai-dossier runstate last --issue N --json` — the milestone trail
 * - `gh issue view N --json state --jq .state` — issue closed
 * - `git ls-remote origin <branch>` — branch head
 * - `gh pr view <n> --json state,mergedAt,mergeable,labels` — parked-PR state (#468)
 * - `gh issue view N --json comments` — the setup milestone's teardown keys (#468)
 * - `gh pr list -R <repo> --head <branch> --base <base> --state merged --json ...` —
 *   merged-PR detection (#789, only when `opts.repo` is a verified project repo)
 * - `gh pr view <pr> -R <repo> --json ...` — `sched attach-pr`'s PR read (#824,
 *   same verified-repo gating)
 *
 * `repoDir` is the cwd for git; gh resolves the repo from cwd by default.
 * Every failure degrades safely: a failed milestone/PR poll reports UNREACHABLE
 * (undefined — decision 2, option A), a failed closed-poll reports false, a
 * failed head-poll null. Ground truth being unreachable pauses the engine's
 * stall/verify/watch decisions; it never crashes a tick.
 */
export function createExecGroundTruth(
  exec: ExecFn = groundTruthExec,
  opts: {
    repoDir?: string;
    runstateBin?: string;
    /**
     * #768: the `owner/name` repository issue closure is read from. Without
     * it neither `issueCloseTruth` (#768), `mergedPrForBranch` (#789) nor
     * `batchPrCandidate` (#824) is provided at all — none of them resolves a
     * repo from the cwd, which may not
     * be the project's (see `resolveProjectRepo`).
     */
    repo?: string;
    /** #1418: runs the base-wait check, which makes many GitHub reads. */
    baseWaitExec?: ExecFn;
  } = {}
): GroundTruth {
  const runstateBin = opts.runstateBin ?? 'ai-dossier';
  const repo = opts.repo !== undefined ? parseRepoName(opts.repo) : null;
  let mechanismCache: { at: number; value: MergeMechanism | undefined } | null = null;
  const truth: GroundTruth = {
    latestMilestone(issue: number): GroundTruthMilestone | null | undefined {
      const out = exec(
        runstateBin,
        // #932: every consumer of these reads ACTS on the result, so only milestones from
        // a repo owner / org member / collaborator — or, with CLI >= 0.96, an allowlisted
        // GitHub App (#1289) — count. An older CLI without --trusted
        // errors out -> undefined (unreachable) -> fail closed.
        ['runstate', 'last', '--issue', String(issue), '--trusted', '--json'],
        opts.repoDir
      );
      if (out === null) return undefined; // subprocess failed — unreachable, NOT known-absent
      return parseMilestoneJson(out); // 'null' output → null (verifiably no milestone)
    },
    milestonesSince(issue: number, since: string): GroundTruthMilestone[] | undefined {
      const out = exec(
        runstateBin,
        ['runstate', 'list', '--issue', String(issue), '--since', since, '--trusted', '--json'],
        opts.repoDir
      );
      return parseMilestoneListJson(out);
    },
    baseWait(issue: number): BaseWaitCheck | undefined {
      const run = opts.baseWaitExec ?? (exec === groundTruthExec ? baseWaitExec : exec);
      return parseBaseWaitJson(
        run(
          runstateBin,
          ['runstate', 'base-wait', 'check', '--issue', String(issue), '--escalate', '--json'],
          opts.repoDir
        )
      );
    },
    handToPerson(issue: number, comment: string): boolean {
      const target = [String(issue), ...(repo ? ['-R', `${repo.owner}/${repo.name}`] : [])];
      const label = ['--add-label', DECISION_PENDING_LABEL];
      // Not required: the comment is what a person reads, and it goes last.
      exec('gh', ['issue', 'edit', ...target, ...label], opts.repoDir);
      const body = redactHomePaths(comment);
      return exec('gh', ['issue', 'comment', ...target, '--body', body], opts.repoDir) !== null;
    },
    issueClosed(issue: number): boolean {
      return (
        exec('gh', ['issue', 'view', String(issue), '--json', 'state', '--jq', '.state']) ===
        'CLOSED'
      );
    },
    branchHead(branch: string): string | null {
      // The branch string originates from milestone output written by the
      // spawned agent — validate it as a ref name (`SAFE_REF_NAME`, CWE-88)
      // and end git's option parsing with `--` as well. A rejected ref
      // degrades to null head: the pushed-commit progress signal just
      // doesn't fire, which is this method's documented "unknown" answer.
      if (!SAFE_REF_NAME.test(branch)) return null;
      const out = exec('git', ['ls-remote', 'origin', '--', branch], opts.repoDir);
      if (out === null || out === '') return null;
      const sha = out.split('\t')[0]?.trim();
      return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    },
    prState(pr: number): PrTruth | undefined {
      // #824 review: pinned with -R when the repo is verified — an operator-
      // attached `batch.pr` (`sched attach-pr`) is settled on THIS read, so it
      // must name the same repository the attach verified the PR against, not
      // whatever gh resolves the cwd to.
      const out = exec(
        'gh',
        [
          'pr',
          'view',
          String(pr),
          ...(repo !== null ? ['-R', `${repo.owner}/${repo.name}`] : []),
          '--json',
          'state,mergedAt,mergeable,labels,autoMergeRequest',
        ],
        opts.repoDir
      );
      if (out === null) return undefined; // poll failed — unreachable
      return parsePrViewJson(out) ?? undefined;
    },
    mergeMechanism(): MergeMechanism | undefined {
      const now = Date.now();
      if (mechanismCache !== null && now - mechanismCache.at < MERGE_MECHANISM_TTL_MS) {
        return mechanismCache.value;
      }
      const value = detectMergeMechanism(exec, opts.repoDir, repo);
      mechanismCache = { at: now, value };
      return value;
    },
    openPrForBranch(branch: string): number | null | undefined {
      // Same `SAFE_REF_NAME` validation as `branchHead` (CWE-88): the branch
      // string is milestone-derived, never trusted as a literal CLI
      // argument. Unlike `branchHead`, a rejection degrades to `undefined`,
      // not `null`: `null` here is a POSITIVE claim ("verifiably no open
      // PR") that a terminal fail/park decision is made on, and we verified
      // nothing — we refused to ask.
      if (!SAFE_REF_NAME.test(branch)) return undefined;
      const out = exec(
        'gh',
        [
          'pr',
          'list',
          '--head',
          branch,
          '--state',
          'open',
          '--json',
          // `headRefName`/`isCrossRepository` are not decoration: `--head`
          // filters on the head ref NAME only, so it also matches a PR
          // opened from a FORK whose branch happens to share the name. The
          // parser needs them to prove the PR is ours before the engine
          // parks a unit on it.
          'number,headRefName,isCrossRepository',
        ],
        opts.repoDir
      );
      if (out === null) return undefined; // poll failed — unreachable
      return parseOpenPrListJson(out, branch);
    },
    setupInfo(issue: number): SetupInfo | null | undefined {
      // #1289: read through the CLI's trusted trail, not raw `gh` comments, so the one trust
      // rule (owner/member/collaborator OR an allowlisted GitHub App) applies here too — a
      // fleet posting as an App would otherwise never free its slots. A CLI older than #932
      // rejects --trusted -> undefined (unreachable). A CLI 0.81–0.95 accepts it but knows no
      // App allowlist, so an App's setup milestone reads as absent: App fleets need CLI >= 0.96.
      const out = exec(
        runstateBin,
        ['runstate', 'list', '--issue', String(issue), '--trusted', '--json'],
        opts.repoDir
      );
      const list = parseMilestoneListJson(out);
      if (list === undefined) return undefined; // poll failed — unreachable
      const info = setupInfoFromMilestones(list);
      return info === null ? null : resolveSetupWorktree(exec, opts.repoDir, info);
    },
    issueLabels(issue: number): string[] | undefined {
      const out = exec('gh', ['issue', 'view', String(issue), '--json', 'labels'], opts.repoDir);
      if (out === null) return undefined; // poll failed — unreachable
      return parseIssueLabelsJson(out);
    },
  };
  if (repo !== null) {
    truth.issueCloseTruth = (issue: number): IssueCloseTruth | undefined => {
      const out = exec(
        'gh',
        [
          'api',
          'graphql',
          '-f',
          `owner=${repo.owner}`,
          '-f',
          `name=${repo.name}`,
          '-F',
          `n=${issue}`,
          '-f',
          `query=${ISSUE_CLOSE_QUERY}`,
        ],
        opts.repoDir
      );
      if (out !== null) return parseIssueCloseTruthJson(out);
      // The read failed: unreachable, or this one issue cannot be resolved?
      // Ask the repository itself — if IT answers, the issue is what's gone.
      const repoAlive = exec(
        'gh',
        ['api', `repos/${repo.owner}/${repo.name}`, '--jq', '.full_name'],
        opts.repoDir
      );
      return repoAlive === null
        ? undefined
        : {
            state: 'MISSING',
            stateReason: null,
            labels: [],
            closer: null,
            closingPrs: [],
            closingPrsTruncated: false,
            lastReopenedAt: null,
            createdAt: null,
            closedAt: null,
          };
    };
    truth.mergedPrForBranch = (
      branch: string,
      base: string,
      createdAtOrAfter: string
    ): MergedPrLookup | undefined => {
      // Same CWE-88 guard as branchHead/openPrForBranch: both refs are
      // batch-state-derived, never trusted as literal CLI arguments.
      if (!SAFE_REF_NAME.test(branch) || !SAFE_REF_NAME.test(base)) return undefined;
      const out = exec(
        'gh',
        [
          'pr',
          'list',
          '-R',
          `${repo.owner}/${repo.name}`,
          '--head',
          branch,
          '--base',
          base,
          '--state',
          'merged',
          '--json',
          BATCH_PR_FIELDS,
        ],
        opts.repoDir
      );
      if (out === null) return undefined; // poll failed — unreachable
      return parseMergedPrListJson(out, branch, base, createdAtOrAfter);
    };
    truth.batchPrCandidate = (pr: number): Record<string, unknown> | undefined => {
      if (!Number.isInteger(pr) || pr <= 0) return undefined;
      const out = exec(
        'gh',
        [
          'pr',
          'view',
          String(pr),
          '-R',
          `${repo.owner}/${repo.name}`,
          '--json',
          `state,${BATCH_PR_FIELDS}`,
        ],
        opts.repoDir
      );
      return parsePrCandidateJson(out);
    };
  }
  return truth;
}

/**
 * The PR fields {@link checkBatchPrCandidate} reads — requested by both
 * `mergedPrForBranch` (#789) and `batchPrCandidate` (#824, which adds `state`),
 * so the two reads can never ask for different evidence.
 */
const BATCH_PR_FIELDS = 'number,headRefName,baseRefName,isCrossRepository,mergedAt,createdAt';

/** An `owner/name` GitHub repository reference — the only shape `-R` and the GraphQL read accept here. */
const REPO_NAME_RE = /^([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)$/;

/** Split `owner/name`, or `null` when it is not a plain repository reference (CWE-88). */
export function parseRepoName(repo: string): { owner: string; name: string } | null {
  const m = REPO_NAME_RE.exec(repo);
  return m ? { owner: m[1], name: m[2] } : null;
}

/**
 * How many labels `issueCloseTruth` reads. The hand-back label
 * (`decision-pending`) is what keeps an anchor open, so a label list longer
 * than one page is read as UNREACHABLE (the parser checks `hasNextPage`) —
 * failing closed rather than missing the label.
 */
const ISSUE_LABEL_PAGE_SIZE = 100;

/**
 * How many closing references `issueCloseTruth` reads — GitHub's page maximum,
 * so it takes 100 PRs naming the issue to push a vouching one off the page
 * (#850 review: anyone who can open a PR can add one). A longer list is
 * flagged `closingPrsTruncated` rather than read as complete: a reference
 * that vouches for a hand close could be on the next page.
 */
const CLOSING_REF_PAGE_SIZE = 100;

/** A full or abbreviated git object id. */
export const GIT_OID_RE = /^[0-9a-f]{7,40}$/i;

/**
 * GraphQL for `issueCloseTruth` — one round trip for state, reason, creation
 * and close times, labels, closer, closing references and the last reopen
 * (#799; aliased `reopens` because `timelineItems` is already queried for the
 * close event).
 */
const ISSUE_CLOSE_QUERY =
  'query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){' +
  `state stateReason createdAt closedAt labels(first:${ISSUE_LABEL_PAGE_SIZE}){pageInfo{hasNextPage} nodes{name}} ` +
  `closedByPullRequestsReferences(first:${CLOSING_REF_PAGE_SIZE},includeClosedPrs:true){pageInfo{hasNextPage} ` +
  'nodes{number merged mergedAt baseRefName repository{nameWithOwner}}} ' +
  'reopens:timelineItems(itemTypes:[REOPENED_EVENT],last:1){nodes{... on ReopenedEvent{createdAt}}} ' +
  'timelineItems(itemTypes:[CLOSED_EVENT],last:1){nodes{... on ClosedEvent{closer{__typename ' +
  '... on PullRequest{number merged baseRefName repository{nameWithOwner}} ... on Commit{oid}}}}}}}}';

/** GitHub's timestamp shape: ISO-8601 UTC, e.g. `2026-09-12T10:00:00Z`. */
const ISO_UTC_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * `value` when it is an ISO-8601 UTC timestamp that parses to a real date,
 * else `null`. Stricter than `Date.parse` alone, which also accepts loose
 * strings (`Date.parse('1')` is a date in 2001) — a time this code compares
 * or trusts as "merged" must be GitHub's own format.
 */
function parseableTimestamp(value: unknown): string | null {
  return typeof value === 'string' &&
    ISO_UTC_TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : null;
}

/**
 * Epoch ms of a time {@link parseableTimestamp} accepts, else `NaN` —
 * unreadable, so it can never pass a bound it is compared against. The one
 * rule every closing-reference bound compares through (#850 review): the
 * same GitHub-format check the parser applies, even for an `IssueCloseTruth`
 * that did not come from it.
 */
export function timestampMs(value: unknown): number {
  const ts = parseableTimestamp(value);
  return ts === null ? Number.NaN : Date.parse(ts);
}

/**
 * Parse `issueCloseTruth`'s GraphQL response (#768). An unusable payload is
 * `undefined` (unreachable), never a verified state — the same rule
 * `parseIssueLabelsJson` follows, and for the same reason: the caller closes
 * an issue on this answer, so garbage must not be able to manufacture it.
 */
export function parseIssueCloseTruthJson(stdout: string | null): IssueCloseTruth | undefined {
  if (stdout === null || stdout.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const issue = (parsed as { data?: { repository?: { issue?: unknown } } } | null)?.data?.repository
    ?.issue;
  if (issue === null || typeof issue !== 'object') return undefined;
  const obj = issue as Record<string, unknown>;
  const state = typeof obj.state === 'string' ? obj.state.toUpperCase() : null;
  if (state !== 'OPEN' && state !== 'CLOSED') return undefined;
  const stateReason =
    typeof obj.stateReason === 'string' && obj.stateReason !== ''
      ? obj.stateReason.toUpperCase()
      : null;
  const labelConn = obj.labels as
    | { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } }
    | undefined;
  // More labels than one page: the hand-back label could be on the next one.
  if (labelConn?.pageInfo?.hasNextPage === true) return undefined;
  const labels = labelNames(labelConn?.nodes);
  const nodes = (obj.timelineItems as { nodes?: unknown } | undefined)?.nodes;
  const last = Array.isArray(nodes) ? nodes[nodes.length - 1] : undefined;
  const closerRaw =
    last !== null && typeof last === 'object' ? (last as { closer?: unknown }).closer : undefined;
  let closer: IssueCloseTruth['closer'] = null;
  if (closerRaw !== null && typeof closerRaw === 'object') {
    const c = closerRaw as {
      __typename?: unknown;
      number?: unknown;
      merged?: unknown;
      baseRefName?: unknown;
      repository?: { nameWithOwner?: unknown } | null;
      oid?: unknown;
    };
    if (c.__typename === 'PullRequest' && typeof c.number === 'number') {
      closer = {
        kind: 'pr',
        number: c.number,
        merged: c.merged === true,
        baseRefName: typeof c.baseRefName === 'string' ? c.baseRefName : null,
        repo: typeof c.repository?.nameWithOwner === 'string' ? c.repository.nameWithOwner : null,
      };
    } else if (c.__typename === 'Commit' && typeof c.oid === 'string' && GIT_OID_RE.test(c.oid)) {
      closer = { kind: 'commit', oid: c.oid };
    }
  }
  const refConn = obj.closedByPullRequestsReferences as
    | { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } }
    | null
    | undefined;
  const refNodes = refConn?.nodes;
  // #850: more references than one page — `closingPrs` is only a prefix.
  const closingPrsTruncated = refConn?.pageInfo?.hasNextPage === true;
  const closingPrs: ClosingPr[] = [];
  for (const n of Array.isArray(refNodes) ? refNodes : []) {
    const pr = n as {
      number?: unknown;
      merged?: unknown;
      mergedAt?: unknown;
      baseRefName?: unknown;
      repository?: { nameWithOwner?: unknown } | null;
    } | null;
    if (pr === null || typeof pr !== 'object' || typeof pr.number !== 'number') continue;
    closingPrs.push({
      number: pr.number,
      merged: pr.merged === true,
      mergedAt: parseableTimestamp(pr.mergedAt),
      baseRefName: typeof pr.baseRefName === 'string' ? pr.baseRefName : null,
      repo: typeof pr.repository?.nameWithOwner === 'string' ? pr.repository.nameWithOwner : null,
    });
  }
  // The last reopen (#799). Only a present, empty node list proves "never
  // reopened"; a missing connection or an unparseable time is unreadable.
  const reopenNodes = (obj.reopens as { nodes?: unknown } | undefined)?.nodes;
  let lastReopenedAt: string | null | undefined;
  if (Array.isArray(reopenNodes) && reopenNodes.length === 0) {
    lastReopenedAt = null;
  } else if (Array.isArray(reopenNodes)) {
    const lastReopen = reopenNodes[reopenNodes.length - 1] as { createdAt?: unknown } | null;
    lastReopenedAt = parseableTimestamp(lastReopen?.createdAt) ?? undefined;
  }
  // #850: an unparseable creation or close time is `null` (unreadable), never a guessed time.
  const createdAt = parseableTimestamp(obj.createdAt);
  const closedAt = parseableTimestamp(obj.closedAt);
  return {
    state,
    stateReason,
    labels,
    closer,
    closingPrs,
    closingPrsTruncated,
    lastReopenedAt,
    createdAt,
    closedAt,
  };
}

/**
 * Parse the stdout of `gh issue view --json labels` into label names (#544).
 * Returns `undefined` — unreachable, NOT "no labels" — when the payload is
 * unusable (empty, not JSON, or missing the `labels` array): gh exiting 0
 * with a non-JSON body (an older gh, an interactive prompt on stdout) is a
 * failed read wearing a success exit code, and treating it as an empty label
 * set would unblock a `label:`-blocked unit on garbage.
 */
export function parseIssueLabelsJson(stdout: string | null): string[] | undefined {
  if (stdout === null || stdout.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  // Same `{ "<key>": [...] }` unwrap `parseSetupInfo` uses for `--json comments`
  // — one helper for one gh output shape, defensively accepting a bare array too.
  const labels = unwrapList(parsed, 'labels');
  if (labels === null) return undefined;
  return labelNames(labels);
}

/**
 * Extract label names from a gh `--json labels` array (`[{name: "..."}]`),
 * as loosely-typed `unknown` since it is remote data. Non-string/missing
 * `name` fields are dropped rather than throwing — a malformed entry must
 * not hide the labels that DID parse (#507).
 */
export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((label) =>
      label !== null && typeof label === 'object' ? (label as { name?: unknown }).name : undefined
    )
    .filter((name): name is string => typeof name === 'string');
}

/** Parse the stdout of `gh pr view --json state,mergedAt,mergeable,labels`. */
export function parsePrViewJson(stdout: string | null): PrTruth | null {
  if (stdout === null || stdout.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed === null || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.state !== 'string') return null;
    const state = obj.state.toUpperCase();
    if (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED') return null;
    const mergedAt = typeof obj.mergedAt === 'string' && obj.mergedAt !== '' ? obj.mergedAt : null;
    const mergeableRaw = typeof obj.mergeable === 'string' ? obj.mergeable.toUpperCase() : null;
    const mergeable =
      mergeableRaw === 'MERGEABLE' || mergeableRaw === 'CONFLICTING' || mergeableRaw === 'UNKNOWN'
        ? mergeableRaw
        : null;
    const blocked = labelNames(obj.labels).includes('auto-merge-blocked');
    return 'autoMergeRequest' in obj
      ? { state, mergedAt, mergeable, blocked, autoMergeRequested: obj.autoMergeRequest !== null }
      : { state, mergedAt, mergeable, blocked };
  } catch {
    return null;
  }
}

/**
 * Parse a `gh ... list --json ...` payload into its item array — the shared
 * opening every gh-list parser in this file repeats: null/empty stdout and
 * invalid JSON are `undefined` (unreachable, never a verified empty list),
 * and `unwrapList` accepts gh's `{ "<key>": [...] }` wrapper as well as a
 * bare array (#496). `undefined` here always means the SAME thing it means
 * to every caller: nothing was verified, so change nothing (#789 review —
 * one parser opening that gets tightened once instead of per copy).
 */
function parseGhList(stdout: string | null, key: string): unknown[] | undefined {
  if (stdout === null || stdout.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  return unwrapList(parsed, key) ?? undefined;
}

/**
 * Parse the stdout of
 * `gh pr list --head <branch> --state open --json number,headRefName,isCrossRepository`
 * (#596) into the number of an open PR the fleet itself opened from `branch`.
 *
 * Tri-state, matching `GroundTruth.openPrForBranch` and `prState`:
 * `number` = a confirmed PR, `null` = VERIFIED none (an empty list, or a list
 * with no entry we can claim), `undefined` = the payload was unusable, so
 * nothing was verified. The distinction is load-bearing rather than tidy:
 * `null` is what lets the engine fail a unit terminally, and a `gh` version
 * change or an auth banner on stdout must not be able to manufacture that
 * claim. (`prState` degrades the same way — an unusable `gh pr view` payload
 * becomes `undefined`, never a verified state.)
 *
 * Ownership filter: `--head` matches on the head ref NAME alone, so the list
 * can contain a PR opened from a FORK that happens to use the same branch
 * name — adopting one would park a unit on, and later certify, work the
 * fleet never did. Cross-repository entries and any whose `headRefName` does
 * not match are dropped before a number is taken.
 *
 * Contrary to this function's first version, GitHub does NOT guarantee at
 * most one open PR per head branch — the constraint is one per head/base
 * pair, so a branch targeting two bases yields two. The first surviving
 * entry is taken: the caller only needs A live PR to hand to the watcher,
 * and refusing to choose would strand both.
 */
export function parseOpenPrListJson(
  stdout: string | null,
  branch?: string
): number | null | undefined {
  const list = parseGhList(stdout, 'pullRequests');
  if (list === undefined) return undefined;
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const pr = item as Record<string, unknown>;
    if (pr.isCrossRepository === true) continue; // a fork's PR — not ours
    if (branch !== undefined && pr.headRefName !== undefined && pr.headRefName !== branch) continue;
    const num = pr.number;
    if (typeof num === 'number' && Number.isInteger(num) && num > 0) return num;
  }
  return null; // verified: nothing on this branch we can claim
}

/**
 * Parse `batchPrCandidate`'s `gh pr view --json ...` stdout (#824): the PR
 * object, or `undefined` for a failed read / non-object payload. Field
 * validation is {@link checkBatchPrCandidate}'s job, not this parser's.
 */
export function parsePrCandidateJson(stdout: string | null): Record<string, unknown> | undefined {
  if (stdout === null || stdout.trim() === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The #789 candidate check a merged PR must pass to count as a batch's OWN
 * PR — which one failed, so a caller that must explain a refusal (`sched
 * attach-pr`, #824) can name it. The one definition both callers use:
 * `parseMergedPrListJson`'s automatic detection skips a failing candidate,
 * `attachBatchPr` refuses one — never two copies of the rules that could
 * drift apart.
 */
export type BatchPrCheck =
  | 'fork'
  | 'head'
  | 'base'
  | 'unmerged'
  | 'created-before-batch'
  | 'number';

/** {@link checkBatchPrCandidate}'s verdict: the verified PR, or the first check it failed. */
export type BatchPrCandidateVerdict =
  | { ok: true; pr: number; mergedAt: string }
  | { ok: false; check: BatchPrCheck };

/**
 * Check one `gh pr list`/`gh pr view` PR object against a batch (#789, shared
 * with #824). Every check but the fork flag is POSITIVE evidence — a field
 * missing or malformed fails it, never defaults it in:
 *
 * - not from a fork (`isCrossRepository !== true`, the same convention
 *   {@link parseOpenPrListJson} uses — `-R` already pins the base repository,
 *   so this is what tells a same-named fork PR apart from ours). The ONE
 *   exception to positive evidence: an ABSENT flag reads as same-repo (the
 *   #789 `gh pr list` convention). A caller that needs the flag read
 *   positively must also require `isCrossRepository === false` itself, as
 *   `attachBatchPr` does;
 * - `headRefName`/`baseRefName` match exactly (belt-and-suspenders on top of
 *   `--head`/`--base`, which the parser has no way to confirm gh actually
 *   applied);
 * - genuinely merged (`mergedAt` a real ISO timestamp — `--state merged`
 *   should guarantee this, but the parser never trusts a flag it cannot see
 *   in the payload itself);
 * - `createdAt` parses and is at or after `createdAtOrAfterMs` (the batch's
 *   own `created_at`) — the guard against a stale PR from an earlier batch
 *   that reused the branch name;
 * - a positive integer `number`.
 */
export function checkBatchPrCandidate(
  pr: Record<string, unknown>,
  branch: string,
  base: string,
  createdAtOrAfterMs: number
): BatchPrCandidateVerdict {
  if (pr.isCrossRepository === true) return { ok: false, check: 'fork' }; // a fork's PR — not ours
  if (pr.headRefName !== branch) return { ok: false, check: 'head' };
  if (pr.baseRefName !== base) return { ok: false, check: 'base' };
  // #789 review (security hardening): a non-empty string alone is not
  // "merged" — require it to parse as a real date too, the same standard
  // `createdAt` below is already held to.
  const mergedAt = parseableTimestamp(pr.mergedAt);
  if (mergedAt === null) return { ok: false, check: 'unmerged' };
  const createdMs = typeof pr.createdAt === 'string' ? Date.parse(pr.createdAt) : Number.NaN;
  if (!Number.isFinite(createdMs) || !(createdMs >= createdAtOrAfterMs)) {
    return { ok: false, check: 'created-before-batch' };
  }
  const num = pr.number;
  if (typeof num !== 'number' || !Number.isInteger(num) || num <= 0) {
    return { ok: false, check: 'number' };
  }
  return { ok: true, pr: num, mergedAt };
}

/**
 * Parse the stdout of
 * `gh pr list -R <repo> --head <branch> --base <base> --state merged --json
 * number,headRefName,baseRefName,isCrossRepository,mergedAt,createdAt` (#789)
 * into a {@link MergedPrLookup}. A candidate counts only when it passes every
 * {@link checkBatchPrCandidate} check (not a fork, exact head/base, genuinely
 * merged, created at or after the batch) — the same rules `sched attach-pr`
 * (#824) holds an operator-named PR to.
 *
 * Zero survivors is a VERIFIED `none` (never unreachable); more than one is
 * `ambiguous` — the caller must not guess which one is ours (positive
 * evidence only).
 */
export function parseMergedPrListJson(
  stdout: string | null,
  branch: string,
  base: string,
  createdAtOrAfter: string
): MergedPrLookup | undefined {
  const list = parseGhList(stdout, 'pullRequests');
  if (list === undefined) return undefined;
  const thresholdMs = Date.parse(createdAtOrAfter);
  if (!Number.isFinite(thresholdMs)) return undefined; // an unparseable threshold verifies nothing
  const matches: { pr: number; mergedAt: string }[] = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const verdict = checkBatchPrCandidate(
      item as Record<string, unknown>,
      branch,
      base,
      thresholdMs
    );
    if (verdict.ok) matches.push({ pr: verdict.pr, mergedAt: verdict.mergedAt });
  }
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous', matches: matches.map((m) => m.pr) };
  return { kind: 'found', pr: matches[0].pr, mergedAt: matches[0].mergedAt };
}

/**
 * Parse the stdout of `gh issue view --json comments` and recover the teardown
 * inputs from the run's `setup done` milestone comment (#468). Milestone
 * comments carry a `<!-- runstate:v1 -->` marker followed by `key=value`
 * lines; the setup milestone is the one whose header starts `phase=setup`.
 * Comments from non-collaborators (authorAssociation outside
 * OWNER/MEMBER/COLLABORATOR) are skipped — teardown inputs feed destructive
 * scripts, so a random commenter cannot supply them. Returns null when no
 * usable setup milestone exists (verifiably).
 *
 * `gh issue view --json comments` always wraps the comment list in an object
 * — `{"comments": [...]}` — never a bare array (#496; same shape
 * `cli/src/gh.ts`'s `tryFetchComments` handles independently — keep both in
 * sync). A bare array is accepted too, defensively, in case a caller ever
 * passes the unwrapped form.
 *
 * #1289: ground truth no longer calls this — `setupInfo` reads the CLI's trusted trail
 * through {@link setupInfoFromMilestones}, which also honours allowlisted GitHub Apps.
 * Kept (exported) as the association-only parser for existing callers.
 */
export function parseSetupInfo(commentsJson: string | null): SetupInfo | null {
  if (commentsJson === null || commentsJson.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(commentsJson);
  } catch {
    return null;
  }
  const comments = unwrapList(parsed, 'comments');
  if (comments === null) return null;

  // Newest setup milestone wins (a re-run can re-post setup).
  for (const raw of [...comments].reverse()) {
    if (raw === null || typeof raw !== 'object') continue;
    const comment = raw as { body?: unknown; authorAssociation?: unknown };
    if (typeof comment.body !== 'string' || !comment.body.includes('<!-- runstate:v1 -->')) {
      continue;
    }
    if (!isTrustedAuthorAssociation(comment.authorAssociation)) {
      continue; // untrusted author — never a teardown source
    }

    const info = setupInfoFromKeys(parseMilestoneKeys(comment.body));
    if (info !== null) return info;
  }
  return null;
}

/** Teardown inputs from one milestone's keys: a `setup done` carrying a worktree, else null. */
function setupInfoFromKeys(keys: Record<string, string | undefined>): SetupInfo | null {
  if (keys.phase !== 'setup' || keys.status !== 'done') return null;
  const worktree = keys.worktree ?? null;
  if (worktree === null || worktree.length === 0) return null;
  return { worktree, poolClaimed: keys.pool_claimed === 'true', branch: keys.branch ?? null };
}

/**
 * The teardown inputs from the newest `setup done` milestone of an already-TRUSTED trail
 * (`ai-dossier runstate list --trusted --json`, #1289) — the same selection as
 * {@link parseSetupInfo}, minus its own author check, which the CLI's trusted read has
 * already applied (association or allowlisted App). Null when no usable setup milestone.
 */
export function setupInfoFromMilestones(
  milestones: readonly GroundTruthMilestone[]
): SetupInfo | null {
  for (const m of [...milestones].reverse()) {
    const info = setupInfoFromKeys({ ...m.keys, phase: m.phase, status: m.status });
    if (info !== null) return info;
  }
  return null;
}

/**
 * Resolve a setup milestone's portable `worktree=` (#1085) against THIS machine:
 * `<repo>/…` against the main checkout of `repoDir` (`dirname` of the git common dir),
 * `<local>/<name>` against the local worktree list. A legacy absolute value, or one that
 * does not resolve, is returned unchanged — teardown and the takeover rescue validate
 * the path themselves and refuse anything that is not a registered, contained worktree.
 */
export function resolveSetupWorktree(
  exec: ExecFn,
  repoDir: string | undefined,
  info: SetupInfo
): SetupInfo {
  if (!isPortablePath(info.worktree)) return info;
  const anchor = anchorFromCommonDir(
    exec('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], repoDir)
  );
  const worktrees = info.worktree.startsWith(`${LOCAL_PATH_TOKEN}/`)
    ? parseWorktreePorcelain(exec('git', ['worktree', 'list', '--porcelain'], repoDir))
    : [];
  const resolved = resolvePortablePath(info.worktree, { anchor, worktrees });
  return resolved === null ? info : { ...info, worktree: resolved };
}

/**
 * `key=value` tokens of a runstate milestone comment body — the same pair
 * grammar `cli/src/runstate.ts` owns (the tolerant reader): the `phase=`
 * header line carries several space-separated pairs, other lines carry one
 * pair each split at the FIRST `=`. First occurrence of a key wins.
 */
function parseMilestoneKeys(body: string): Record<string, string> {
  const keys: Record<string, string> = {};
  const put = (token: string): void => {
    const eq = token.indexOf('=');
    if (eq <= 0) return;
    const key = token.slice(0, eq);
    if (keys[key] === undefined) keys[key] = token.slice(eq + 1);
  };
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('phase=')) {
      for (const token of trimmed.split(/\s+/)) put(token);
    } else {
      put(trimmed);
    }
  }
  return keys;
}

/** The `pr=` key of a milestone as a positive integer, or null when absent/malformed. */
export function prOfMilestone(milestone: GroundTruthMilestone | null): number | null {
  if (milestone === null) return null;
  const pr = Number.parseInt(milestone.keys.pr ?? '', 10);
  return Number.isInteger(pr) && pr > 0 ? pr : null;
}

/**
 * The detached-ship park signal (#468): the latest milestone is the ship
 * phase's `awaiting-merge` record carrying a `pr=` key. Such an exit is a
 * VERIFIED park, not an unverified exit — the watcher takes over from here.
 */
export function isParkedMilestone(
  milestone: GroundTruthMilestone | null
): milestone is GroundTruthMilestone {
  if (milestone === null) return false;
  if (milestone.phase !== 'ship' || milestone.status !== 'awaiting-merge') return false;
  // #887: an ATTACHED ship posts this milestone before its CI wait — the run is still
  // driving the merge, so an exit here is unverified (redispatch), never a park.
  if (milestone.keys.ship_mode === 'attached') return false;
  return prOfMilestone(milestone) !== null;
}

/**
 * #575: tolerance for clock skew between the machine that posted a milestone
 * (an agent process, possibly on a different host in fleet mode) and the
 * scheduler's own `now()` when comparing `milestone.at` against a slot's
 * `dispatchedAt` fence.
 */
const DISPATCH_FENCE_TOLERANCE_MS = 60_000;

/**
 * #575: whether `milestoneAt` postdates `dispatchedAt`, within clock-skew
 * tolerance — the dispatch fence shared by `isVerifiedComplete` and
 * `isMemberComplete`. `dispatchedAt === null` (no fence available: a legacy
 * slot predating the field that stamps it, or a genuinely omitted argument)
 * and an unparseable timestamp both degrade to "not gated" (`true`) — see
 * `isVerifiedComplete`'s doc comment for why.
 */
function postdatesDispatch(milestoneAt: string, dispatchedAt: string | null): boolean {
  if (dispatchedAt === null) return true;
  const parsedMilestoneAt = Date.parse(milestoneAt);
  const parsedDispatchedAt = Date.parse(dispatchedAt);
  if (Number.isNaN(parsedMilestoneAt) || Number.isNaN(parsedDispatchedAt)) return true;
  return parsedMilestoneAt >= parsedDispatchedAt - DISPATCH_FENCE_TOLERANCE_MS;
}

/**
 * #1418: THIS dispatch ended by recording that its PR is blocked only by the base branch
 * (`runstate base-wait record`, the only writer of `reason=base-red`). An older one belongs
 * to a wait that already ended, so a resumed run that posted nothing is an unverified exit.
 */
export function isBaseWaitMilestone(
  milestone: GroundTruthMilestone | null,
  dispatchedAt: string | null
): milestone is GroundTruthMilestone {
  return (
    milestone !== null &&
    milestone.phase === 'ship' &&
    milestone.status === 'blocked' &&
    milestone.keys.reason === BASE_WAIT_REASON &&
    prOfMilestone(milestone) !== null &&
    postdatesDispatch(milestone.at, dispatchedAt)
  );
}

/**
 * Completion rule (AC2): a unit's work is verified complete when the issue's
 * latest milestone is the final `report done` — the full-cycle trail's last
 * phase — or when GitHub itself says the issue is closed (a merged PR
 * auto-closes it, which is ground truth no milestone can contradict).
 *
 * #575: a `report done` milestone alone is not enough — it must also postdate
 * `dispatchedAt` (the current dispatch's `SlotEntry.spawned_at`), or a
 * re-enqueued issue (pilot re-run, `abandon` + `enqueue`, #544-style label
 * re-evaluation) reads as instantly "complete" against its PREVIOUS run's
 * report milestone, and the fresh agent is killed as a leftover on the first
 * reconcile tick. `dispatchedAt` is optional and `null` degrades to the old
 * permissive check — a legacy slot spawned before #524 added `spawned_at`
 * (backfilled `null`) has no fence to check against, so age is not gated for
 * it.
 */
export function isVerifiedComplete(
  milestone: GroundTruthMilestone | null,
  issueClosed: boolean,
  dispatchedAt: string | null = null
): boolean {
  if (issueClosed) return true;
  if (milestone === null || milestone.phase !== 'report' || milestone.status !== 'done') {
    return false;
  }
  return postdatesDispatch(milestone.at, dispatchedAt);
}

/**
 * A batch member's completion signal (#523 AC1): the member workflow posts no
 * phase of its own past `review` — "ship is batch-owned" — so a member's work
 * is verified complete when its latest milestone is `phase=review status=done`
 * carrying the slot-mode trail vocabulary. `mode=slot` guards against a member
 * issue somehow carrying an unrelated `review done` from a stray full-cycle
 * run.
 *
 * #677: the vocabulary is now TWO spellings, matching gate-issue's documented
 * slot-trail rule ("carries `mode=slot` or `batch=<id>`"): `slot-cycle` posts
 * `mode=slot`, and `member-cycle` (the §J workflow the default member prompt
 * dispatches) carries `batch=<id>` on every milestone — its blocked postings
 * in particular name `batch=` without `mode=slot`. Either key marks the trail
 * as batch-member-owned; a milestone with NEITHER is some other run's and
 * never completes a member.
 *
 * #575: the same dispatch fence as `isVerifiedComplete` — a member issue
 * re-added to a fresh batch run after a PREVIOUS batch already posted its
 * terminal milestone (pilot re-run, requeue-with-context) must
 * not read as instantly complete against that stale milestone. `dispatchedAt`
 * is the member slot's `SlotEntry.spawned_at`, stamped fresh on every
 * `spawnMember` call (`batch-dispatch.ts`) exactly like the per-issue path.
 */
export function isMemberComplete(
  milestone: GroundTruthMilestone | null,
  dispatchedAt: string | null = null
): boolean {
  if (milestone === null || milestone.phase !== 'review' || milestone.status !== 'done') {
    return false;
  }
  if (!isBatchMemberTrail(milestone)) return false;
  return postdatesDispatch(milestone.at, dispatchedAt);
}

/**
 * The batch-member trail guard shared by `isMemberComplete`/`isMemberBlocked`
 * (#677): the milestone names a batch-member run — `mode=slot` (slot-cycle's
 * spelling) or a present `batch=<id>` key (member-cycle's spelling, the same
 * disjunction gate-issue's fresh-entry rule documents). A stray full-cycle
 * milestone carries neither.
 */
function isBatchMemberTrail(milestone: GroundTruthMilestone): boolean {
  return milestone.keys.mode === 'slot' || milestone.keys.batch !== undefined;
}

/**
 * #822 (#810 proposal 3): a batch member's dispatch ran the WRONG PROCEDURE —
 * it posted, after this dispatch, a full-cycle-line milestone (`gate` …
 * `report`) that carries neither `batch=` nor `mode=slot`, the shape
 * full-cycle writes and member-cycle never does (imboard #4174: `review done
 * next=ship`, no `batch`/`review` keys). Fenced like `isMemberComplete`; a
 * `null` dispatch time never matches (with no fence, an unrelated older
 * full-cycle trail on the issue would read as this dispatch's).
 */
export function isWrongProcedureMilestone(
  milestone: GroundTruthMilestone | null,
  dispatchedAt: string | null
): boolean {
  if (milestone === null || dispatchedAt === null) return false;
  if (!(PHASES as readonly string[]).includes(milestone.phase)) return false;
  if (isBatchMemberTrail(milestone)) return false;
  // A hand-back shape (`blocked`, `review partial`) keeps its own handling —
  // a member that blocked for a real reason must never be re-prompted into
  // hitting the same blocker (member-cycle posts blocked milestones too).
  if (isMemberHandBack(milestone)) return false;
  return postdatesDispatch(milestone.at, dispatchedAt);
}

/**
 * #822: a wrong-procedure milestone that shows the full-cycle run already got
 * as far as SHIPPING — a `ship`/`report` phase, or a `pr=` key. A re-prompt
 * cannot undo a PR opened outside the batch, so such a member is evicted at
 * once (`wrong-procedure-shipped`) and the PR is named for the operator.
 */
export function wrongProcedureShippedPr(
  milestone: GroundTruthMilestone
): number | 'unknown' | null {
  const pr = prOfMilestone(milestone);
  if (pr !== null) return pr;
  return milestone.phase === 'ship' || milestone.phase === 'report' ? 'unknown' : null;
}

/**
 * A batch member's blocked signal (#523 AC1/AC2): the member workflow posts
 * `status=blocked` at whichever phase it could not proceed past
 * (plan/implement/review) — the reason lives in the milestone's `reason=` key.
 * The trail-vocabulary guard is #677's two-spelling slot-mode rule (see
 * `isMemberComplete`).
 *
 * #605: the SAME dispatch fence as `isMemberComplete`, and for the same
 * reason at the opposite end of the state machine. #575 fenced the complete
 * half of this bug class and left the blocked half reading raw, so a member
 * re-added to a fresh batch after a PREVIOUS batch posted a stale blocked
 * milestone — which is precisely what RFC-0001 F.8 does, requeuing every
 * member of a dissolved batch — read as instantly blocked against that stale
 * milestone. Its agent was evicted mid-run, and the journal named the OLD
 * run's `reason=` on a run where that reason no longer applied. Worse than
 * one lost member: a dissolved batch's members became permanently
 * un-batchable, because every retry re-read the hand-back that caused the
 * dissolve and dissolved again.
 *
 * `dispatchedAt` is the member slot's `SlotEntry.spawned_at`; `null` degrades
 * to the old permissive check exactly as it does for the complete path.
 *
 * #804: a member's `review partial` (member-cycle Step 4b — a required review
 * agent could not finish) is terminal too: the member line has no partial
 * resume, and an unreviewed member must not land. Without this it read as
 * neither complete nor blocked, and the exited member was evicted as
 * `agent-exited-unverified` — a false journal line that dropped the pending
 * agent. The reason is `memberBlockedReason`'s `review-partial`.
 */
export function isMemberBlocked(
  milestone: GroundTruthMilestone | null,
  dispatchedAt: string | null = null
): boolean {
  if (milestone === null || !isMemberHandBack(milestone)) return false;
  if (!isBatchMemberTrail(milestone)) return false;
  return postdatesDispatch(milestone.at, dispatchedAt);
}

/** `blocked` at any phase, or a `review partial` (#804) — a member's terminal hand-back. */
function isMemberHandBack(milestone: GroundTruthMilestone): boolean {
  return (
    milestone.status === 'blocked' ||
    (milestone.phase === 'review' && milestone.status === 'partial')
  );
}

/** Reason recorded for a member that handed back a `review partial` (#804). */
export const REVIEW_PARTIAL_REASON = 'review-partial';

/**
 * The reason a blocked member's milestone names (#804): its own `reason=` key,
 * else — for a `review partial`, which carries none — `review-partial` plus the
 * `agents_pending` list, so the journal names what did not run. `undefined`
 * when the milestone names nothing (the caller picks its own fallback).
 */
export function memberBlockedReason(milestone: GroundTruthMilestone): string | undefined {
  const own = milestone.keys.reason;
  if (typeof own === 'string' && own.length > 0) return own;
  if (milestone.phase === 'review' && milestone.status === 'partial') {
    const pending = milestone.keys.agents_pending;
    return typeof pending === 'string' && pending.length > 0
      ? `${REVIEW_PARTIAL_REASON}:${pending}`
      : REVIEW_PARTIAL_REASON;
  }
  return undefined;
}

/**
 * The batch tail's park signal (#523 AC3) — the detached-ship pattern
 * generalized to batch granularity: the anchor's latest milestone is
 * `batch-ship awaiting-merge` carrying a `pr=` key. Mirrors `isParkedMilestone`.
 */
export function isBatchTailParked(
  milestone: GroundTruthMilestone | null
): milestone is GroundTruthMilestone {
  if (milestone === null) return false;
  if (milestone.phase !== 'batch-ship' || milestone.status !== 'awaiting-merge') return false;
  // #887: same rule as `isParkedMilestone` — an attached batch ship is still merging.
  if (milestone.keys.ship_mode === 'attached') return false;
  return prOfMilestone(milestone) !== null;
}

/**
 * Whether the anchor's latest milestone is `<phase> done` (#523 — batch-review / batch-report).
 *
 * #605 (audit): fenced on the same rail as `isMemberComplete`/`isMemberBlocked`,
 * because an anchor is only per-batch by CONVENTION — nothing stops an operator
 * re-enqueuing a dissolved batch against the anchor it already has, and then a
 * previous run's `batch-review done` would advance the new batch straight past
 * its own review. The fence can only make the predicate stricter: a milestone
 * this tail dispatch actually posted always postdates its `spawned_at` (within
 * `DISPATCH_FENCE_TOLERANCE_MS`), and `null` degrades to the old permissive
 * check. Fenced by construction rather than by regression test — the batch tail
 * has not yet executed end-to-end on any repo.
 */
export function isBatchPhaseDone(
  milestone: GroundTruthMilestone | null,
  phase: BatchPhase,
  dispatchedAt: string | null = null
): boolean {
  if (milestone === null || milestone.phase !== phase || milestone.status !== 'done') {
    return false;
  }
  return postdatesDispatch(milestone.at, dispatchedAt);
}

/** Longest agent-supplied reason slug {@link batchPhaseBlockedReason} keeps. */
const BLOCKED_REASON_MAX = 80;

/**
 * #832: the reason a batch tail-work agent handed back — the anchor's latest
 * milestone is `<one of phases> blocked`, posted by THIS dispatch (the same
 * #605 fence as {@link isBatchPhaseDone}). Returns the milestone's `reason=`
 * reduced to a slug (it is agent-written text that lands in `blocked_reason`
 * and the journal), `unspecified` when it names none, and `null` when the
 * milestone is not such a hand-back. A tail that posts `batch-review blocked
 * reason=members-mismatch` has DECIDED: it must block the batch, never read
 * as an unverified exit and be respawned (b-20260924-04).
 */
export function batchPhaseBlockedReason(
  milestone: GroundTruthMilestone | null,
  phases: readonly BatchPhase[],
  dispatchedAt: string | null = null
): string | null {
  if (milestone === null || milestone.status !== 'blocked') return null;
  if (!(phases as readonly string[]).includes(milestone.phase)) return null;
  if (!postdatesDispatch(milestone.at, dispatchedAt)) return null;
  const slug = (milestone.keys.reason ?? '')
    .replace(/[^A-Za-z0-9._:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BLOCKED_REASON_MAX);
  return slug.length > 0 ? slug : 'unspecified';
}

/**
 * `gt.issueCloseTruth` as a plain reader (#768), or `undefined` when this
 * ground truth has no such method — the one adapter every caller (the engine's
 * anchor pass and members-closed evidence, `sched status`'s sweep) shares.
 */
export function issueCloseReader(
  gt: GroundTruth
): ((issue: number) => IssueCloseTruth | undefined) | undefined {
  const read = gt.issueCloseTruth;
  return read === undefined ? undefined : (issue) => read.call(gt, issue);
}
