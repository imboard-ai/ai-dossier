/**
 * Base waits (#1418): a PR blocked only by a failure that is also on its base branch.
 *
 * Two questions, both answered from GitHub and never from what an agent says:
 *
 * - {@link proveBaseWait}: is every failing check on this PR's head failing for a cause the
 *   base branch already has? Anything short of proof is `unproven`, which sends the run to
 *   its ordinary CI fix loop.
 * - {@link checkBaseWait}: has the base moved past that failure, so the run can resume?
 *
 * All reads go through {@link BaseWaitReader}, so both are testable offline. A reader method
 * returns `null` when it could not get an answer; that is never treated as "no".
 */

import { createHash } from 'node:crypto';
import {
  BASE_WAIT_EXPIRED_REASON,
  BASE_WAIT_REASON,
  FENCE_STATUS,
  isBaseWait,
  type ParsedMilestone,
} from './runstate';

/** Longest a run waits for its base, measured from the first time it was seen on this cause. */
export const BASE_WAIT_LIMIT_HOURS = 72;

/** Base commits walked, newest first, when looking for a check's latest result. */
const BASE_WALK_LIMIT = 30;

export interface CheckRunInfo {
  name: string;
  /** `queued`, `in_progress`, `completed`, … */
  status: string;
  conclusion: string | null;
  startedAt: string;
  completedAt: string;
  /** Slug of the app that reported it; only `github-actions` jobs have readable logs. */
  app: string;
  /** Actions job id, or null when the check is not an Actions job. */
  jobId: string | null;
}

export interface PrInfo {
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  mergeCommit: string | null;
  head: string;
  baseRef: string;
  url: string;
}

export interface FailedStep {
  name: string;
  startedAt: string;
  completedAt: string;
}

/** The GitHub reads. `null` always means "could not be read". */
export interface BaseWaitReader {
  pr(pr: number): PrInfo | null;
  /** Latest check run per check suite on a commit. */
  checkRuns(sha: string): CheckRunInfo[] | null;
  /** Contexts whose legacy commit status is not green, with their state. */
  badStatuses(sha: string): Array<{ context: string; state: string }> | null;
  failedSteps(jobId: string): FailedStep[] | null;
  jobLog(jobId: string): string | null;
  /** Commits on a branch, newest first. */
  branchCommits(ref: string, limit: number): string[] | null;
  /** Whether `head` contains `commit`. */
  contains(head: string, commit: string): boolean | null;
  mergeBase(baseRef: string, head: string): string | null;
  /** Every path the PR touches (old names included), or null when the list is incomplete. */
  prFiles(pr: number): string[] | null;
  /** The merged PR whose merge produced this commit; 0 when there is none. */
  prMergedAs(commit: string): number | null;
}

// --- failure evidence -------------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colour codes from CI logs
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOG_TIME_RE = /^\uFEFF?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z ?/;
const ADVISORY_RE = /\b(GHSA(?:-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,}|RUSTSEC-\d{4}-\d{4})\b/gi;
const GENERIC_ERROR_RE = /^##\[error\]Process completed with exit code \d+\.?$/;
/** A scanner explaining a finding it was told to ignore; not a failure. */
const IGNORED_FINDING_RE = /\bfiltered out because\b/i;
const PASS_LINE_RE = /^(?:✓|✔|√|PASS\b|ok\b)/;
/**
 * A line that says something about a failure: a failure word or mark, a source position, or a
 * bare file path (how eslint and biome name the offending file). Deliberately broad: an extra
 * line on the PR side can only turn "proven" into "unproven".
 */
const EVIDENCE_RE =
  /error|fail|fatal|panic|exception|vulnerab|advisor|not ok|cannot|denied|time[d ]*out|[●✕✗✘✖×❌]|\.\w+[:(]\d+|^\d+:\d+\s|^\S*[\w-]\.[a-z]{1,5}$/i;
/** Totals ("Found 3 errors"): compared, but never enough on their own to name a cause. */
const SUMMARY_RE = /^\W*(?:total|filtered|found|tests?|test files|test suites|snapshots|\d+)\b/i;

export interface Evidence {
  /** Normalised failure lines with how often each occurs. */
  lines: Map<string, number>;
  /** Advisory ids named by those lines, sorted. */
  advisories: string[];
  /** Lines that name a cause rather than only counting. */
  specific: string[];
}

function normaliseLine(line: string): string {
  return line
    .replace(/\/tmp\/\S+/g, '/tmp/*')
    .replace(/\b\d{2}:\d{2}:\d{2}\b/g, '*')
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/g, '*')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds|m)\b/g, '*')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The failure lines a job printed while its failed steps ran.
 *
 * Echoed commands and environments (`##[group]…##[endgroup]`) are skipped: they contain words
 * like "failed" whether or not anything failed.
 */
export function extractEvidence(log: string, steps: FailedStep[]): Evidence {
  // Step times have whole-second precision, so the end is padded by one second.
  const windows = steps.map(
    (s) => [Date.parse(s.startedAt), Date.parse(s.completedAt) + 1000] as const
  );
  const lines = new Map<string, number>();
  /** Ids in a results table, and ids anywhere else (a list of unused ignores looks like one). */
  const tabled = new Set<string>();
  const mentioned = new Set<string>();
  const specific = new Set<string>();
  let inGroup = false;
  for (const raw of log.split('\n')) {
    const time = LOG_TIME_RE.exec(raw);
    if (time) {
      const at = Date.parse(`${time[1]}Z`);
      if (!windows.some(([from, to]) => at >= from && at <= to)) {
        inGroup = false;
        continue;
      }
    }
    const text = raw.replace(LOG_TIME_RE, '').replace(ANSI_RE, '').trim();
    // Everything after this belongs to cleanup, which shares the failed step's last second.
    if (text === 'Post job cleanup.') break;
    if (text.startsWith('##[group]')) inGroup = true;
    if (text.startsWith('##[endgroup]')) {
      inGroup = false;
      continue;
    }
    if (inGroup || text === '') continue;
    if ([GENERIC_ERROR_RE, PASS_LINE_RE, IGNORED_FINDING_RE].some((re) => re.test(text))) continue;
    const ids = text.match(ADVISORY_RE);
    if (!ids && !EVIDENCE_RE.test(text)) continue;
    const line = normaliseLine(text);
    lines.set(line, (lines.get(line) ?? 0) + 1);
    const into = /^[|│]/.test(text) ? tabled : mentioned;
    for (const id of ids ?? []) into.add(id.toUpperCase().replace(/^GHSA.*/, ghsaCase));
    if (ids || !SUMMARY_RE.test(line)) specific.add(line);
  }
  const advisories = tabled.size > 0 ? tabled : mentioned;
  return { lines, advisories: [...advisories].sort(), specific: [...specific].sort() };
}

/** GHSA ids are written `GHSA-` plus lower case. */
function ghsaCase(id: string): string {
  return `GHSA${id.slice(4).toLowerCase()}`;
}

/** The first line `pr` has that `base` lacks (or has fewer of), or null when all are covered. */
function uncoveredLine(pr: Evidence, base: Evidence): string | null {
  for (const [line, count] of pr.lines) {
    if ((base.lines.get(line) ?? 0) < count) return line;
  }
  return null;
}

/** Whether advisories are the only thing the evidence reports. */
function advisoriesOnly(e: Evidence): boolean {
  return (
    e.advisories.length > 0 &&
    [...e.lines.keys()].every((l) => l.search(ADVISORY_RE) !== -1 || /vulnerab|advisor/i.test(l))
  );
}

/** What names this cause in a milestone: the advisory ids, else a hash of the failure lines. */
function causeOf(evidence: Evidence[]): string {
  const ids = [...new Set(evidence.flatMap((e) => e.advisories))].sort();
  const joined = ids.join(',');
  if (evidence.every(advisoriesOnly) && joined.length <= 1000) return joined;
  const hash = createHash('sha256')
    .update(evidence.flatMap((e) => e.specific).join('\n'))
    .digest('hex');
  return `sig-${hash.slice(0, 16)}`;
}

/** A check name as a milestone value: no whitespace, no comma (the list separator). */
export function checkSlug(name: string): string {
  return name.replace(/[^A-Za-z0-9._/()-]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';
}

// --- the base's latest result -----------------------------------------------------------

const RED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

interface BaseResult {
  green: boolean;
  /** Base-branch commit the result speaks for. */
  sha: string;
  startedAt: string;
  completedAt: string;
  jobId: string | null;
}

/** Newest completed pass/fail for a check on one commit. Skipped and neutral runs decide nothing. */
function newestResult(runs: CheckRunInfo[], slug: string): CheckRunInfo | undefined {
  return runs
    .filter(
      (r) =>
        checkSlug(r.name) === slug &&
        r.status === 'completed' &&
        (r.conclusion === 'success' || r.conclusion === 'failure')
    )
    .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0];
}

/**
 * The newest thing known about a check on the base branch: `null` when unreadable,
 * `undefined` when no result was found.
 *
 * Many repositories run a check on PRs but not on the merged commit. For a commit newer than
 * the last own result, the PR merged as that commit speaks for it, but only when it passed
 * after `after` and already contained `mustContain`: a green branch cut before the breakage
 * says nothing about a base that has it.
 */
function latestBaseResult(
  gh: BaseWaitReader,
  commits: string[],
  slug: string,
  after: string | null,
  mustContain: string | null
): BaseResult | undefined | null {
  const newer: string[] = [];
  let own: BaseResult | undefined;
  for (const sha of commits) {
    const runs = gh.checkRuns(sha);
    if (runs === null) return null;
    const run = newestResult(runs, slug);
    if (run) {
      own = {
        green: run.conclusion === 'success',
        sha,
        startedAt: run.startedAt,
        completedAt: run.completedAt,
        jobId: run.jobId,
      };
      break;
    }
    newer.push(sha);
    if (sha === mustContain) break;
  }
  if (own?.green) return own;

  const floor = Math.max(
    after === null ? 0 : Date.parse(after),
    own ? Date.parse(own.completedAt) : 0
  );
  const container = mustContain ?? own?.sha ?? null;
  // Without a known-red commit there is nothing a merged PR's pass could be newer than.
  if (container === null) return own;
  for (const sha of newer) {
    if (sha === container) break;
    const pr = gh.prMergedAs(sha);
    if (pr === null) return null;
    if (pr === 0) continue;
    const info = gh.pr(pr);
    if (info === null) return null;
    const runs = gh.checkRuns(info.head);
    if (runs === null) return null;
    const run = newestResult(runs, slug);
    if (!run || run.conclusion !== 'success' || !(Date.parse(run.startedAt) > floor)) continue;
    const has = gh.contains(info.head, container);
    if (has === null) return null;
    if (!has) continue;
    return {
      green: true,
      sha,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      jobId: run.jobId,
    };
  }
  return own;
}

// --- proof ------------------------------------------------------------------------------

/** What `runstate base-wait record` writes, before the CLI adds run, gen and `since`. */
export interface BaseWaitFacts {
  /** Failing checks as slugs, comma-separated. */
  check: string;
  cause: string;
  base: string;
  /** Base commit the failure was seen on. */
  base_sha: string;
  /** When it was seen there: only a base result newer than this can end the wait. */
  seen_at: string;
  /** `base-run`: the same check failed the same way on the base. `base-input`: see proveCheck. */
  proof: string;
  pr: number;
  head: string;
  base_fix?: string;
}

export type ProofVerdict =
  | { verdict: 'base-red'; facts: BaseWaitFacts }
  /** The base is already fixed and this PR lacks the fix: update the branch, do not wait. */
  | { verdict: 'base-fixed'; reason: string; base_sha: string }
  | { verdict: 'pending' | 'passing' | 'unproven' | 'unknown'; reason: string };

/** Files that decide what a dependency scanner reports: manifests, lockfiles, its config, CI. */
const SCAN_INPUT_RE =
  /(?:^|\/)(?:package\.json|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.cjs|[^/]*lock[^/]*|[^/]*\.sum|go\.mod|Cargo\.toml|pyproject\.toml|Pipfile|requirements[^/]*|Gemfile|pom\.xml|[^/]*\.gradle(?:\.kts)?|composer\.json|[^/]*(?:osv|audit|scanner|trivy|snyk|grype|advisor)[^/]*)$|^\.github\//i;

type CheckProof =
  | { ok: true; proof: 'base-run' | 'base-input'; sha: string; seenAt: string; evidence: Evidence }
  | { ok: false; result: ProofVerdict };

function readEvidence(gh: BaseWaitReader, jobId: string) {
  const steps = gh.failedSteps(jobId);
  const log = steps === null ? null : gh.jobLog(jobId);
  return steps === null || log === null ? null : { steps, evidence: extractEvidence(log, steps) };
}

function proveCheck(
  gh: BaseWaitReader,
  prNumber: number,
  pr: PrInfo,
  check: CheckRunInfo,
  commits: string[]
): CheckProof {
  const no = (reason: string): CheckProof => ({
    ok: false,
    result: { verdict: 'unproven', reason },
  });
  const unknown = (what: string): CheckProof => ({
    ok: false,
    result: { verdict: 'unknown', reason: `could not read ${what}` },
  });
  const { name } = check;
  if (check.conclusion !== 'failure') return no(`check '${name}' ended as ${check.conclusion}`);
  if (check.app !== 'github-actions' || check.jobId === null) {
    return no(`check '${name}' is not a GitHub Actions job, so its cause cannot be compared`);
  }
  const mine = readEvidence(gh, check.jobId);
  if (mine === null) return unknown(`the failed job of '${name}'`);
  if (mine.steps.length === 0) return no(`check '${name}' has no failed step to compare`);
  if (mine.evidence.specific.length === 0) return no(`check '${name}' does not name its cause`);

  const base = latestBaseResult(gh, commits, checkSlug(name), null, null);
  if (base === null) return unknown(`the base branch's results for '${name}'`);

  if (base && !base.green) {
    if (base.jobId === null) return no(`the base result of '${name}' has no job log`);
    const theirs = readEvidence(gh, base.jobId);
    if (theirs === null) return unknown(`the base branch's failed job of '${name}'`);
    const baseSteps = new Set(theirs.steps.map((s) => s.name));
    const step = mine.steps.find((s) => !baseSteps.has(s.name));
    if (step) return no(`step '${step.name}' of '${name}' fails here but not on the base`);
    const line = uncoveredLine(mine.evidence, theirs.evidence);
    if (line !== null) return no(`'${name}' reports something the base does not: ${line}`);
    return {
      ok: true,
      proof: 'base-run',
      sha: base.sha,
      seenAt: base.completedAt,
      evidence: mine.evidence,
    };
  }

  // Either the base passed, or it was never checked.
  if (base) {
    const has = gh.contains(pr.head, base.sha);
    if (has === null) return unknown(`whether the PR contains ${base.sha}`);
    if (Date.parse(base.startedAt) > Date.parse(check.startedAt)) {
      return has
        ? no(`'${name}' passes on the base commit this PR already contains`)
        : {
            ok: false,
            result: {
              verdict: 'base-fixed',
              reason: `'${name}' passes on newer base commit ${base.sha}; update the branch from its base`,
              base_sha: base.sha,
            },
          };
    }
  }

  // An advisory can be published after the base was last scanned. The base then has the finding
  // without a red run to show it: same dependencies, same scanner, nothing changed by this PR.
  if (!advisoriesOnly(mine.evidence)) return no(`'${name}' is not failing on the base`);
  const files = gh.prFiles(prNumber);
  if (files === null) return unknown('the full list of files this PR changes');
  const input = files.find((f) => SCAN_INPUT_RE.test(f));
  if (input) return no(`'${name}' is not known to fail on the base, and this PR changes ${input}`);
  const mergeBase = gh.mergeBase(pr.baseRef, pr.head);
  if (mergeBase === null) return unknown('the merge base');
  return {
    ok: true,
    proof: 'base-input',
    sha: mergeBase,
    seenAt: check.completedAt,
    evidence: mine.evidence,
  };
}

/** Parse a base-fix reference (`https://…/pull/<n>`) to its PR number, or null. */
export function baseFixNumber(url: string | undefined): number | null {
  const m = /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/(\d+)$/.exec(url ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * Decide whether a PR's CI failure belongs to its base branch.
 *
 * Every failing check must be proven on its own; one that is not makes the whole answer
 * `unproven`, so a failure the PR caused can never ride along into a wait.
 */
export function proveBaseWait(
  gh: BaseWaitReader,
  prNumber: number,
  baseFix?: number
): ProofVerdict {
  const unknown = (what: string): ProofVerdict => ({
    verdict: 'unknown',
    reason: `could not read ${what}`,
  });
  const pr = gh.pr(prNumber);
  if (pr === null) return unknown(`PR #${prNumber}`);
  if (pr.state !== 'open') return { verdict: 'unproven', reason: `PR #${prNumber} is not open` };

  const runs = gh.checkRuns(pr.head);
  const statuses = gh.badStatuses(pr.head);
  if (runs === null || statuses === null) return unknown("the PR head's checks");
  const pending =
    runs.find((r) => r.status !== 'completed')?.name ??
    statuses.find((s) => s.state === 'pending')?.context;
  if (pending !== undefined) {
    return { verdict: 'pending', reason: `'${pending}' has not finished on ${pr.head}` };
  }
  if (statuses.length > 0) {
    return {
      verdict: 'unproven',
      reason: `commit status '${statuses[0].context}' is ${statuses[0].state}, and a status carries no cause to compare`,
    };
  }
  // A run cancelled because a newer one replaced it is not a failure.
  const replaced = (r: CheckRunInfo): boolean =>
    r.conclusion === 'cancelled' &&
    runs.some(
      (o) => o.name === r.name && o !== r && Date.parse(o.startedAt) > Date.parse(r.startedAt)
    );
  const failing = runs.filter((r) => RED.has(r.conclusion ?? '') && !replaced(r));
  if (failing.length === 0) return { verdict: 'passing', reason: 'no check is failing' };

  const commits = gh.branchCommits(pr.baseRef, BASE_WALK_LIMIT);
  if (commits === null || commits.length === 0) return unknown(`branch ${pr.baseRef}`);

  const proofs: Array<Extract<CheckProof, { ok: true }>> = [];
  let fixed: ProofVerdict | null = null;
  for (const check of failing) {
    const p = proveCheck(gh, prNumber, pr, check, commits);
    if (p.ok) proofs.push(p);
    else if (p.result.verdict === 'base-fixed') fixed = p.result;
    else return p.result;
  }
  if (fixed) return fixed;

  let base_fix: string | undefined;
  if (baseFix !== undefined) {
    const fix = gh.pr(baseFix);
    if (fix === null) return unknown(`base fix PR #${baseFix}`);
    if (fix.baseRef !== pr.baseRef || (fix.state === 'closed' && !fix.merged)) {
      return {
        verdict: 'unproven',
        reason: `PR #${baseFix} is not an open or merged PR into ${pr.baseRef}`,
      };
    }
    if (fix.merged && fix.mergeCommit) {
      const has = gh.contains(pr.head, fix.mergeCommit);
      if (has === null) return unknown(`whether the PR contains ${fix.mergeCommit}`);
      return has
        ? { verdict: 'unproven', reason: `this PR already contains base fix #${baseFix}` }
        : {
            verdict: 'base-fixed',
            reason: `base fix #${baseFix} is merged; update the branch from its base`,
            base_sha: fix.mergeCommit,
          };
    }
    base_fix = fix.url;
  }

  // Newest sighting: a wait ends only on a base result later than every failure in it.
  const seen = proofs.reduce((a, b) => (Date.parse(b.seenAt) > Date.parse(a.seenAt) ? b : a));
  return {
    verdict: 'base-red',
    facts: {
      check: [...new Set(failing.map((c) => checkSlug(c.name)))].sort().join(','),
      cause: causeOf(proofs.map((p) => p.evidence)),
      base: pr.baseRef,
      base_sha: seen.sha,
      seen_at: seen.seenAt,
      proof: proofs.every((p) => p.proof === 'base-run') ? 'base-run' : 'base-input',
      pr: prNumber,
      head: pr.head,
      ...(base_fix ? { base_fix } : {}),
    },
  };
}

// --- the wait ---------------------------------------------------------------------------

/**
 * When this wait's clock started. The same check failing for the same cause continues the
 * earlier clock of the run, so re-recording cannot extend a wait; anything else is a new wait.
 */
export function waitSince(
  milestones: ParsedMilestone[],
  run: string,
  facts: Pick<BaseWaitFacts, 'check' | 'cause'>,
  now: string
): string {
  for (const m of [...milestones].reverse()) {
    if (m.run !== run) continue;
    if (m.keys.reason === BASE_WAIT_EXPIRED_REASON) break;
    if (isBaseWait(m) && m.keys.check === facts.check && m.keys.cause === facts.cause) {
      return m.keys.since || m.at;
    }
  }
  return now;
}

export interface BaseWaitStatus {
  /**
   * - `none`: the trail's last milestone is not a base wait.
   * - `waiting` / `ready` / `expired`: see the module docs.
   * - `merged` / `closed`: the PR was finished by someone else.
   * - `unknown`: GitHub could not be read; decide nothing and ask again.
   */
  verdict: 'none' | 'waiting' | 'ready' | 'expired' | 'merged' | 'closed' | 'unknown';
  reason: string;
  /**
   * The run's latest ship milestone is a base wait. Stays true after the resumed run's gate
   * posts its own milestone, which is how ship knows to update from the base first.
   */
  resuming: boolean;
  wait?: ParsedMilestone;
}

const isFenceMilestone = (m: ParsedMilestone): boolean => m.status === FENCE_STATUS;

/** Whether the base got past the failure recorded in `wait`: the reason, false, or null = unreadable. */
function baseRecovered(gh: BaseWaitReader, wait: ParsedMilestone): string | false | null {
  const { base, base_sha, seen_at, check } = wait.keys;
  const commits = gh.branchCommits(base, BASE_WALK_LIMIT);
  if (commits === null || commits.length === 0) return null;
  if (commits[0] === base_sha) return false;

  const results: Array<BaseResult | undefined> = [];
  for (const slug of check.split(',')) {
    const r = latestBaseResult(gh, commits, slug, seen_at, base_sha);
    if (r === null) return null;
    results.push(r);
  }
  const passed = (r: BaseResult | undefined): boolean =>
    r?.green === true && Date.parse(r.startedAt) > Date.parse(seen_at);
  if (results.every(passed)) return `${check} passes on ${base} at ${results[0]?.sha}`;

  const fixNumber = baseFixNumber(wait.keys.base_fix);
  if (fixNumber === null) return false;
  const fix = gh.pr(fixNumber);
  if (fix === null) return null;
  // Merged after the wait was recorded, and nothing has failed on the base since.
  const mergedAt = Date.parse(fix.mergedAt ?? '');
  if (!fix.merged || fix.baseRef !== base || !(mergedAt > Date.parse(wait.at))) return false;
  const failedSince = results.some((r) => r && !r.green && Date.parse(r.startedAt) > mergedAt);
  return failedSince ? false : `base fix ${wait.keys.base_fix} is merged`;
}

/** Decide what a waiting run should do now. */
export function checkBaseWait(
  gh: BaseWaitReader,
  milestones: ParsedMilestone[],
  now: Date
): BaseWaitStatus {
  const trail = milestones.filter((m) => !isFenceMilestone(m));
  const last = trail[trail.length - 1];
  const lastShip = trail.filter((m) => m.phase === 'ship' && m.run === last?.run).pop();
  const resuming = lastShip !== undefined && isBaseWait(lastShip);
  const answer = (
    verdict: BaseWaitStatus['verdict'],
    reason: string,
    wait?: ParsedMilestone
  ): BaseWaitStatus => ({ verdict, reason, resuming, ...(wait ? { wait } : {}) });

  if (last?.status === 'blocked' && last.keys.reason === BASE_WAIT_EXPIRED_REASON) {
    return answer('expired', 'the wait reached its limit and was escalated');
  }
  if (last === undefined || !isBaseWait(last)) {
    return answer('none', `the last milestone is not ${BASE_WAIT_REASON}`);
  }

  const pr = gh.pr(Number(last.keys.pr));
  if (pr?.merged) return answer('merged', `PR #${last.keys.pr} is merged`, last);
  if (pr?.state === 'closed') {
    return answer('closed', `PR #${last.keys.pr} was closed without merging`, last);
  }
  const recovered = pr === null ? null : baseRecovered(gh, last);
  if (recovered) return answer('ready', recovered, last);

  // Checked even when GitHub could not be read: an unreadable base must not wait forever.
  const waited = now.getTime() - Date.parse(last.keys.since);
  if (!(waited < BASE_WAIT_LIMIT_HOURS * 3_600_000)) {
    return answer(
      'expired',
      `${last.keys.check} still fails on ${last.keys.base} (${last.keys.cause}) after ${BASE_WAIT_LIMIT_HOURS}h`,
      last
    );
  }
  if (recovered === null) return answer('unknown', 'GitHub could not be read', last);
  return answer('waiting', `${last.keys.check} still fails on ${last.keys.base}`, last);
}
