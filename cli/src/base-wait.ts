/**
 * Base waits (#1418): a PR blocked only by a failure that is also on its base branch.
 *
 * Two questions, both answered from GitHub and never from what an agent says:
 *
 * - {@link proveBaseWait}: is every failing check on this PR's head failing for a cause the
 *   base branch already has? Only a security advisory counts as a cause, and only when the
 *   failed step printed exactly the same on the base. Anything short of that is `unproven`,
 *   which sends the run to its ordinary CI fix loop.
 * - {@link checkBaseWait}: has the base moved past that failure, so the run can resume?
 *
 * All reads go through {@link BaseWaitReader}, so both are testable offline. A reader method
 * returns `null` when it could not get an answer; that is never treated as "no".
 */

import { createHash } from 'node:crypto';
import type { BaseWaitCheck } from '@ai-dossier/sched';
import {
  BASE_WAIT_EXPIRED_REASON,
  BASE_WAIT_REASON,
  isBaseWait,
  isBaseWaitExpired,
  type ParsedMilestone,
  prUrlNumber,
  withoutFences,
} from './runstate';

/** Longest a run waits for its base, measured from the first time it was seen on this cause. */
export const BASE_WAIT_LIMIT_HOURS = 72;

/** Waits one run may record for the same check and cause: a base that keeps flipping ends here. */
export const BASE_WAIT_MAX_REPEATS = 5;

/** Longest list of advisory ids a milestone carries. */
const MAX_CAUSE = 2000;

/** Base commits walked, newest first, when looking for a check's latest result. */
export const BASE_WALK_LIMIT = 30;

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
  /** Steps before it that ran and started within the same second. */
  sameSecond: number;
}

/** The GitHub reads. `null` always means "could not be read". */
export interface BaseWaitReader {
  pr(pr: number): PrInfo | null;
  /** Latest check run per check suite on a commit. */
  checkRuns(sha: string): CheckRunInfo[] | null;
  /** Contexts whose legacy commit status is not green, with their state. */
  badStatuses(sha: string): Array<{ context: string; state: string }> | null;
  /** The failed steps of a job; none when the job did not run on `sha`. */
  failedSteps(jobId: string, sha: string): FailedStep[] | null;
  jobLog(jobId: string): string | null;
  /** Name of the workflow a job belongs to. */
  workflowOf(jobId: string): string | null;
  /**
   * Commits that were the tip of a branch, newest first: its first-parent chain. Commits that
   * a merge brought in were never the state of the branch, so they must not be listed.
   */
  branchTips(ref: string, limit: number): string[] | null;
  /** Whether `head` contains `commit`. */
  contains(head: string, commit: string): boolean | null;
  /** The merged PR whose merge produced this commit; 0 when there is none. */
  prMergedAs(commit: string): number | null;
}

/** The first `limit` commits of the first-parent chain from `rows[0]`. */
export function firstParentChain(
  rows: Array<{ sha: string; parent: string | null }>,
  limit: number
): string[] {
  const parents = new Map(rows.map((r) => [r.sha, r.parent]));
  const chain: string[] = [];
  let sha: string | null | undefined = rows[0]?.sha;
  while (sha && parents.has(sha) && chain.length < limit) {
    chain.push(sha);
    sha = parents.get(sha);
  }
  return chain;
}

// --- failure evidence -------------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI colour codes from CI logs
const ANSI_RE = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOG_TIME_RE = /^\uFEFF?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z ?/;
const ADVISORY_RE = /\b(GHSA(?:-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,}|RUSTSEC-\d{4}-\d{4})\b/gi;
const EXIT_LINE_RE = /^##\[error\]Process completed with exit code \d+\.?$/;

/**
 * Rows of a results table, and links to an advisory: a scanner reporting a finding. A list of
 * ignored ids is neither. Nothing else counts as a cause: two test or compiler logs can agree
 * while the failures do not, and those stay with the ordinary fix loop.
 */
const FINDING_RE = /^\s*[|│┃]|github\.com\/advisories\//;

/** The one line two scans of the same tree differ in: how long OSV-Scanner took. */
const SCAN_TIME_RE =
  /^End status: \d+ dirs visited, \d+ inodes visited, \d+ Extract calls, \S+ elapsed, \S+ wall time$/;

export interface Evidence {
  /** What the step printed, in order. */
  lines: string[];
  /** Advisory ids reported as findings, sorted. */
  advisories: string[];
}

interface LogLine {
  /** Without its timestamp, colours kept: the runner prints an echoed script in cyan. */
  body: string;
  text: string;
  /** Printed inside a composite action, between the runner's start and end markers. */
  inner: boolean;
}

const HEADER_START = '##[group]Run ';
const GROUP_END = '##[endgroup]';
const ECHOED = '\u001b[36;1m';
const SETTING_RE = /^(?:shell|env|with):/;

/**
 * Where the group that opens at `start` ends, when it is the runner's own step header: the
 * echoed script, then the step's settings. Null when it holds any other line or no settings,
 * because a program can print a group called "Run …" as well.
 */
function headerEnd(lines: LogLine[], start: number): number | null {
  if (!lines[start].text.startsWith(HEADER_START)) return null;
  let settings = false;
  for (let i = start + 1; i < lines.length; i++) {
    const { body, text } = lines[i];
    if (text === GROUP_END) return settings ? i : null;
    settings ||= SETTING_RE.test(body);
    const known =
      text === '' || body.startsWith(ECHOED) || (settings && /^(?:\S+:| {2}\S+:)/.test(body));
    if (!known) return null;
  }
  return null;
}

/** Whether a step of the job starts here. A composite action without inputs has an empty header. */
function opensStep(lines: LogLine[], i: number): boolean {
  if (lines[i].inner || !lines[i].text.startsWith(HEADER_START)) return false;
  return lines[i + 1]?.text === GROUP_END || headerEnd(lines, i) !== null;
}

/**
 * What one failed `run:` step printed. Step times have whole-second precision, so a step's
 * window also holds the end of the step before it, all of any step that started in the same
 * second, and the start of the steps after it.
 *
 * Null when the step's own lines cannot be told apart for certain: it is an action (a composite
 * one runs several steps, any of which may fail), or not exactly one command in the window
 * ended with an error.
 */
function stepOutput(log: string[], step: FailedStep): string[] | null {
  const from = Date.parse(step.startedAt);
  const end = Date.parse(step.completedAt);
  const lines: LogLine[] = [];
  let inside = false;
  let inner = false;
  for (const raw of log) {
    const time = LOG_TIME_RE.exec(raw);
    const at = time ? Date.parse(`${time[1]}Z`) : null;
    if (at !== null) inside = at >= from && at <= end;
    const body = raw.replace(LOG_TIME_RE, '');
    const text = body.replace(ANSI_RE, '').trim();
    if (text.startsWith('##[start-action ')) inner = true;
    if (text.startsWith('##[end-action ')) inner = false;
    if (inside) lines.push({ body, text, inner });
  }

  const openers = [...lines.keys()].filter((i) => opensStep(lines, i));
  const start = openers[step.sameSecond];
  const last = start === undefined ? null : headerEnd(lines, start);
  if (start === undefined || last === null) return null;
  // Only a `run:` step has a shell; an action has inputs.
  if (!lines.slice(start, last).some((l) => l.body.startsWith('shell:'))) return null;
  const exits = [...lines.keys()].filter((i) => EXIT_LINE_RE.test(lines[i].text));
  if (exits.length !== 1 || exits[0] < last) return null;
  // The runner prints the exit line itself, after everything the command printed.
  return lines.slice(last + 1, exits[0] + 1).map((l) => l.body.replace(ANSI_RE, '').trimEnd());
}

/** What a job's failed step said, in a form two runs can be compared by; null when unclear. */
export function extractEvidence(log: string, step: FailedStep): Evidence | null {
  const lines = stepOutput(log.split('\n'), step)?.filter((l) => !SCAN_TIME_RE.test(l));
  if (lines === undefined) return null;
  const ids = lines
    .filter((line) => FINDING_RE.test(line))
    .flatMap((line) => line.match(ADVISORY_RE) ?? [])
    .map((id) => id.toUpperCase().replace(/^GHSA.*/, ghsaCase));
  return { lines, advisories: [...new Set(ids)].sort() };
}

/** GHSA ids are written `GHSA-` plus lower case. */
function ghsaCase(id: string): string {
  return `GHSA${id.slice(4).toLowerCase()}`;
}

/**
 * The first line that is not the same in both, or null when the step printed the same twice.
 * Order counts: an error below another package's or file's name is another error.
 */
function firstDifference(a: Evidence, b: Evidence): string | null {
  const length = Math.max(a.lines.length, b.lines.length);
  for (let i = 0; i < length; i++) {
    if (a.lines[i] !== b.lines[i]) return a.lines[i] ?? b.lines[i];
  }
  return null;
}

/** A check name as a milestone value: no whitespace, no comma (the list separator). */
export function checkSlug(name: string): string {
  const slug = name.replace(/[^A-Za-z0-9._/()-]+/g, '-').replace(/^-+|-+$/g, '');
  if (/[A-Za-z0-9]/.test(slug)) return slug;
  return `check-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

function readEvidence(gh: BaseWaitReader, jobId: string, sha: string) {
  const steps = gh.failedSteps(jobId, sha);
  if (steps === null) return null;
  // Two failed steps can end in the same second, and then one can hide that the other is silent.
  if (steps.length !== 1) return { step: null, evidence: null };
  const log = gh.jobLog(jobId);
  return log === null ? null : { step: steps[0].name, evidence: extractEvidence(log, steps[0]) };
}

// --- the base's latest result -----------------------------------------------------------

const RED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

interface BaseResult {
  green: boolean;
  /** Base-branch commit the result speaks for. */
  sha: string;
  startedAt: string;
  jobId: string | null;
}

/**
 * What a commit's own runs say about a check. Skipped and neutral runs decide nothing. Two
 * workflows can share a check name, so one failure outweighs any number of passes.
 */
function resultOn(sha: string, runs: CheckRunInfo[], slug: string): BaseResult | undefined {
  const decided = runs
    .filter((r) => checkSlug(r.name) === slug && r.app === 'github-actions')
    .filter((r) => r.conclusion === 'success' || r.conclusion === 'failure')
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const run = decided.find((r) => r.conclusion === 'failure') ?? decided[0];
  if (!run) return undefined;
  return { green: run.conclusion === 'success', sha, startedAt: run.startedAt, jobId: run.jobId };
}

/**
 * The PR merged as `sha`, speaking for it: many repositories run a check on PRs but not on the
 * merged commit. Only a pass that started after `after` counts, on a branch that already
 * contained `red`: one cut before the breakage says nothing about a base that has it.
 */
function mergedPrResult(
  gh: BaseWaitReader,
  sha: string,
  slug: string,
  red: string,
  after: number
): BaseResult | undefined | null {
  const pr = gh.prMergedAs(sha);
  if (pr === null) return null;
  if (pr === 0) return undefined;
  const info = gh.pr(pr);
  const runs = info === null ? null : gh.checkRuns(info.head);
  if (info === null || runs === null) return null;
  const result = resultOn(sha, runs, slug);
  if (!result?.green || !(Date.parse(result.startedAt) > after)) return undefined;
  const has = gh.contains(info.head, red);
  return has === null ? null : has ? result : undefined;
}

/**
 * The newest thing known about a check on the base branch: `null` when unreadable,
 * `undefined` when no result was found. `known` is the failure a wait was recorded for.
 */
function latestBaseResult(
  gh: BaseWaitReader,
  tips: string[],
  slug: string,
  known?: { sha: string; seenAt: string }
): BaseResult | undefined | null {
  const newer: string[] = [];
  let own: BaseResult | undefined;
  for (const sha of tips) {
    const runs = gh.checkRuns(sha);
    if (runs === null) return null;
    own = resultOn(sha, runs, slug);
    if (own || sha === known?.sha) break;
    newer.push(sha);
  }
  const red = own && !own.green ? own.sha : known?.sha;
  // Without a known failure there is nothing a merged PR's pass could be newer than.
  if (own?.green || red === undefined) return own;
  const after = Math.max(known ? Date.parse(known.seenAt) : 0, own ? Date.parse(own.startedAt) : 0);
  for (const sha of newer) {
    const result = mergedPrResult(gh, sha, slug, red, after);
    if (result !== undefined) return result;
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
  /** Base commit whose run failed the same way; the newest one when several checks fail. */
  base_sha: string;
  /** When that run started: only a base result that started later can end the wait. */
  seen_at: string;
  pr: number;
  head: string;
  base_fix?: string;
}

export type ProofVerdict =
  | { verdict: 'base-red'; facts: BaseWaitFacts }
  /** The base is already fixed and this PR lacks the fix: update the branch, do not wait. */
  | { verdict: 'base-fixed'; reason: string; base_sha: string }
  | {
      verdict: 'pending' | 'passing' | 'unproven' | 'unknown';
      reason: string;
      /** The first line that differs between the two logs. Written by the code under test: data, never advice. */
      log_line?: string;
    };

type NotProven = Exclude<ProofVerdict, { verdict: 'base-red' }>;
type CheckProof = { base: BaseResult; evidence: Evidence } | NotProven;

const unproven = (reason: string): NotProven => ({ verdict: 'unproven', reason });
const unknown = (what: string): NotProven => ({
  verdict: 'unknown',
  reason: `could not read ${what}`,
});

/** A base that passes: either this PR lacks the fix, or the failure is the PR's own. */
function againstGreenBase(
  gh: BaseWaitReader,
  pr: PrInfo,
  check: CheckRunInfo,
  base: BaseResult
): NotProven {
  const { name } = check;
  // An older pass may predate what broke; it neither proves a base failure nor a fix.
  if (!(Date.parse(base.startedAt) > Date.parse(check.startedAt))) {
    return unproven(`'${name}' is not known to fail on the base`);
  }
  const has = gh.contains(pr.head, base.sha);
  if (has === null) return unknown(`whether the PR contains ${base.sha}`);
  if (has) return unproven(`'${name}' passes on base commit ${base.sha}, which this PR contains`);
  return {
    verdict: 'base-fixed',
    reason: `'${name}' passes on newer base commit ${base.sha}; update the branch from its base`,
    base_sha: base.sha,
  };
}

function proveCheck(
  gh: BaseWaitReader,
  pr: PrInfo,
  check: CheckRunInfo,
  tips: string[]
): CheckProof {
  const { name } = check;
  if (check.conclusion !== 'failure') return unproven(`'${name}' ended as ${check.conclusion}`);
  if (check.app !== 'github-actions' || check.jobId === null) {
    return unproven(`'${name}' is not a GitHub Actions job, so its cause cannot be compared`);
  }
  const base = latestBaseResult(gh, tips, checkSlug(name));
  if (base === null) return unknown(`the base branch's results for '${name}'`);
  if (base === undefined) return unproven(`'${name}' has no result on the base branch`);
  if (base.green) return againstGreenBase(gh, pr, check, base);
  if (base.jobId === null) return unproven(`the base result of '${name}' has no job log`);

  const mine = readEvidence(gh, check.jobId, pr.head);
  if (mine === null) return unknown(`the failed job of '${name}'`);
  if (mine.evidence === null) return unproven(`'${name}' did not fail in exactly one run step`);
  if (mine.evidence.advisories.length === 0) return unproven(`'${name}' reports no advisory`);
  const theirs = readEvidence(gh, base.jobId, base.sha);
  if (theirs === null) return unknown(`the base branch's failed job of '${name}'`);

  if (theirs.evidence === null || theirs.step !== mine.step) {
    return unproven(`'${name}' fails at step '${mine.step}' here, but not only there on the base`);
  }
  const line = firstDifference(mine.evidence, theirs.evidence);
  if (line !== null) {
    return {
      verdict: 'unproven',
      reason: `'${name}' does not print the same here as on the base`,
      log_line: line.trim(),
    };
  }
  return { base, evidence: mine.evidence };
}

/** The checks that fail on the PR head, or the reason there is nothing to prove yet. */
function failingChecks(gh: BaseWaitReader, head: string): CheckRunInfo[] | NotProven {
  const runs = gh.checkRuns(head);
  const statuses = gh.badStatuses(head);
  if (runs === null || statuses === null) return unknown("the PR head's checks");
  const pending =
    runs.find((r) => r.status !== 'completed')?.name ??
    statuses.find((s) => s.state === 'pending')?.context;
  if (pending !== undefined) {
    return { verdict: 'pending', reason: `'${pending}' has not finished on ${head}` };
  }
  if (statuses.length > 0) {
    const [{ context, state }] = statuses;
    return unproven(`commit status '${context}' is ${state}, and a status carries no cause`);
  }
  // A run cancelled because a newer one of the same workflow replaced it is not a failure. A
  // job that ran into its time limit also ends as cancelled, and that one counts.
  const replaced = (r: CheckRunInfo): boolean => {
    if (r.conclusion !== 'cancelled' || r.jobId === null) return false;
    const workflow = gh.workflowOf(r.jobId);
    return runs.some(
      (o) =>
        o.name === r.name &&
        Date.parse(o.startedAt) > Date.parse(r.startedAt) &&
        o.jobId !== null &&
        workflow !== null &&
        gh.workflowOf(o.jobId) === workflow
    );
  };
  const failing = runs.filter((r) => RED.has(r.conclusion ?? '') && !replaced(r));
  return failing.length > 0 ? failing : { verdict: 'passing', reason: 'no check is failing' };
}

/** A base-fix reference as the caller gave it: a PR number, or that PR's URL. */
export interface BaseFixRef {
  pr: number;
  url?: string;
}

/** Check a base-fix PR: its URL when the wait should watch it, or why there is no wait. */
function resolveBaseFix(gh: BaseWaitReader, pr: PrInfo, ref: BaseFixRef): string | NotProven {
  const fix = gh.pr(ref.pr);
  if (fix === null) return unknown(`base fix PR #${ref.pr}`);
  if (ref.url !== undefined && ref.url.toLowerCase() !== fix.url.toLowerCase()) {
    return unproven(`${ref.url} is not a pull request of this repository`);
  }
  const usable = fix.merged || fix.state === 'open';
  if (!usable || fix.baseRef !== pr.baseRef || fix.url === pr.url) {
    return unproven(`PR #${ref.pr} is not another open or merged PR into ${pr.baseRef}`);
  }
  if (!fix.merged || !fix.mergeCommit) return fix.url;
  const has = gh.contains(pr.head, fix.mergeCommit);
  if (has === null) return unknown(`whether the PR contains ${fix.mergeCommit}`);
  if (has) return unproven(`this PR already contains base fix #${ref.pr}`);
  return {
    verdict: 'base-fixed',
    reason: `base fix #${ref.pr} is merged; update the branch from its base`,
    base_sha: fix.mergeCommit,
  };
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
  baseFix?: BaseFixRef
): ProofVerdict {
  const pr = gh.pr(prNumber);
  if (pr === null) return unknown(`PR #${prNumber}`);
  if (pr.state !== 'open') return unproven(`PR #${prNumber} is not open`);
  const failing = failingChecks(gh, pr.head);
  if (!Array.isArray(failing)) return failing;
  const tips = gh.branchTips(pr.baseRef, BASE_WALK_LIMIT);
  if (tips === null || tips.length === 0) return unknown(`branch ${pr.baseRef}`);

  const proofs: Array<{ base: BaseResult; evidence: Evidence }> = [];
  let fixed: NotProven | null = null;
  for (const check of failing) {
    const proof = proveCheck(gh, pr, check, tips);
    if (!('verdict' in proof)) proofs.push(proof);
    else if (proof.verdict === 'base-fixed') fixed = proof;
    else return proof;
  }
  if (fixed) return fixed;

  const fix = baseFix === undefined ? undefined : resolveBaseFix(gh, pr, baseFix);
  if (typeof fix === 'object') return fix;

  const ids = new Set(proofs.flatMap((p) => p.evidence.advisories));
  const cause = [...ids].sort().join(',');
  if (cause.length > MAX_CAUSE) return unproven(`${ids.size} advisories are too many to record`);

  // Newest sighting: a wait ends only on a base result later than every failure in it.
  const { base } = proofs.reduce((a, b) =>
    Date.parse(b.base.startedAt) > Date.parse(a.base.startedAt) ? b : a
  );
  return {
    verdict: 'base-red',
    facts: {
      check: [...new Set(failing.map((c) => checkSlug(c.name)))].sort().join(','),
      cause,
      base: pr.baseRef,
      base_sha: base.sha,
      seen_at: base.startedAt,
      pr: prNumber,
      head: pr.head,
      ...(fix ? { base_fix: fix } : {}),
    },
  };
}

// --- the wait ---------------------------------------------------------------------------

/** The run's waits for one check and cause since its last expiry, newest first. */
function sameWaits(
  milestones: ParsedMilestone[],
  run: string,
  facts: { check: string; cause: string }
): ParsedMilestone[] {
  const mine = milestones.filter((m) => m.run === run).reverse();
  const end = mine.findIndex(isBaseWaitExpired);
  return (end === -1 ? mine : mine.slice(0, end)).filter(
    (m) => isBaseWait(m) && m.keys.check === facts.check && m.keys.cause === facts.cause
  );
}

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
  return sameWaits(milestones, run, facts)[0]?.keys.since ?? now;
}

export interface BaseWaitStatus {
  /**
   * - `none`: the trail's last milestone is not a base wait.
   * - `waiting`: nothing shows yet that the base got past the failure.
   * - `ready`: the base got past it; resume at ship.
   * - `expired`: the limit was reached, now or (without `wait`) earlier.
   * - `merged` / `closed`: the PR was finished by someone else.
   * - `unknown`: GitHub could not be read; decide nothing and ask again.
   */
  verdict: BaseWaitCheck['verdict'];
  reason: string;
  /**
   * The run's latest ship milestone is a base wait, running or expired. Stays true after the
   * resumed run's gate posts its own milestone, which is how ship knows to update from the
   * base first.
   */
  resuming: boolean;
  wait?: ParsedMilestone;
}

/** Whether every advisory a wait was recorded for is gone from a newer red base run. */
function causeGone(gh: BaseWaitReader, wait: ParsedMilestone, red: BaseResult): boolean | null {
  const ids = wait.keys.cause.split(',');
  if (red.jobId === null) return false;
  const now = readEvidence(gh, red.jobId, red.sha);
  if (now === null) return null;
  // A log that reports no advisory at all failed before or beside the scan.
  const advisories = now.evidence?.advisories ?? [];
  return advisories.length > 0 && !ids.some((id) => advisories.includes(id));
}

/** Whether the base got past the failure in `wait`, and why; null = unreadable. */
function baseRecovered(
  gh: BaseWaitReader,
  wait: ParsedMilestone
): { ready: boolean; why: string } | null {
  const { base, base_sha, seen_at, check } = wait.keys;
  const tips = gh.branchTips(base, BASE_WALK_LIMIT);
  if (tips === null || tips.length === 0) return null;
  if (tips[0] === base_sha) return { ready: false, why: `${base} has not moved since ${base_sha}` };

  let blocker: string | undefined;
  const reds: BaseResult[] = [];
  for (const slug of check.split(',')) {
    const r = latestBaseResult(gh, tips, slug, { sha: base_sha, seenAt: seen_at });
    if (r === null) return null;
    const newer = r !== undefined && Date.parse(r.startedAt) > Date.parse(seen_at);
    if (newer && r.green) continue;
    if (!newer) {
      blocker = `no result for ${slug} on ${base} since ${base_sha} failed`;
      continue;
    }
    reds.push(r);
    const gone = causeGone(gh, wait, r);
    if (gone === null) return null;
    if (!gone) blocker = `${slug} failed again on ${base} at ${r.sha}`;
  }
  if (blocker === undefined) {
    const why = reds.length > 0 ? `now fails on ${base} for another cause` : `passes on ${base}`;
    return { ready: true, why: `${check} ${why} at ${tips[0]}` };
  }

  const fixNumber = prUrlNumber(wait.keys.base_fix);
  if (fixNumber === null) return { ready: false, why: blocker };
  const fix = gh.pr(fixNumber);
  if (fix === null) return null;
  // Merged after the wait was recorded, and nothing has failed on the base since.
  const mergedAt = Date.parse(fix.mergedAt ?? '');
  const fixed =
    fix.merged &&
    fix.baseRef === base &&
    mergedAt > Date.parse(wait.at) &&
    !reds.some((r) => Date.parse(r.startedAt) > mergedAt);
  return fixed
    ? { ready: true, why: `base fix ${wait.keys.base_fix} is merged` }
    : { ready: false, why: blocker };
}

/** Decide what a waiting run should do now. */
export function checkBaseWait(
  gh: BaseWaitReader,
  milestones: ParsedMilestone[],
  now: Date
): BaseWaitStatus {
  const trail = withoutFences(milestones);
  const last = trail[trail.length - 1];
  const lastShip = trail.filter((m) => m.phase === 'ship' && m.run === last?.run).pop();
  const resuming = lastShip !== undefined && (isBaseWait(lastShip) || isBaseWaitExpired(lastShip));
  const answer = (
    verdict: BaseWaitStatus['verdict'],
    reason: string,
    wait?: ParsedMilestone
  ): BaseWaitStatus => ({ verdict, reason, resuming, ...(wait ? { wait } : {}) });

  if (last === undefined || !(isBaseWait(last) || isBaseWaitExpired(last))) {
    return answer('none', `the last milestone is neither ${BASE_WAIT_REASON} nor its expiry`);
  }
  const pr = gh.pr(Number(last.keys.pr));
  if (pr?.merged) return answer('merged', `PR #${last.keys.pr} is merged`, last);
  if (pr?.state === 'closed') {
    return answer('closed', `PR #${last.keys.pr} was closed without merging`, last);
  }
  if (last.keys.reason === BASE_WAIT_EXPIRED_REASON) {
    return answer('expired', 'the wait reached its limit and was escalated');
  }

  const repeats = sameWaits(milestones, last.run, {
    check: last.keys.check,
    cause: last.keys.cause,
  }).length;
  if (repeats > BASE_WAIT_MAX_REPEATS) {
    return answer('expired', `the run has already waited ${repeats} times for this cause`, last);
  }
  const base = pr === null ? null : baseRecovered(gh, last);
  if (base?.ready) return answer('ready', base.why, last);

  // Checked even when GitHub could not be read: an unreadable base must not wait forever.
  const why = base?.why ?? 'GitHub could not be read';
  const waited = now.getTime() - Date.parse(last.keys.since);
  if (!(waited < BASE_WAIT_LIMIT_HOURS * 3_600_000)) {
    return answer('expired', `the ${BASE_WAIT_LIMIT_HOURS}h limit passed; ${why}`, last);
  }
  return answer(base === null ? 'unknown' : 'waiting', why, last);
}
