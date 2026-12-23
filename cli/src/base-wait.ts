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
 * The only lines left out of the comparison: things that differ between two runs without
 * saying anything about a failure. Every other line counts, because a line nobody recognised
 * may be the one that tells the PR's failure from the base's.
 */
const NOISE = [
  /^##\[(?:start|end)-action [^\]]*\]$/, // the runner timing a composite action's steps
  // One test or test file that passed.
  /^(?:[✓✔√](?!.*\b[1-9]\d* (?:failed|errors?)\b)|PASS \S+\.\w+$|ok \d+\b|ok\s+\S+\s+[\d.]+s$)/,
  /^(?:Duration|Time:|Start at)\s+[\d:]/,
  // A scanner explaining a finding it was told to ignore.
  /^(?:GHSA|CVE|RUSTSEC)-\S+ (?:and \d+ alias(?:es)? )?ha(?:s|ve) been filtered out because\b/,
  /^Scanned \S+ file and found \d+ packages?$/,
  /^End status: \d+ dirs visited\b/,
];

/** Says that something failed, not what: a package manager or make reporting an exit code. */
const WRAPPER_RE =
  /ELIFECYCLE|Command failed|command finished with error|exited with (?:code )?\d+|^npm (?:error|ERR!)|^make(?:\[\d+\])?: \*\*\*/i;
/** Totals ("Found 3 errors"). */
const SUMMARY_RE = /^\W*(?:total|filtered|found|tests?|test files|test suites|snapshots|\d+)\b/i;
/** A failure word or mark, or a source position. */
const CAUSE_RE =
  /error|fail|fatal|panic|exception|^\[warn\]|not ok|cannot|denied|[●✕✗✘✖×❌]|\.\w+[:(]\d+/i;
/** A file, or a code such as TS2322. "Unit tests failed" has neither and could be any failure. */
const NAMED_RE = /[\w\])-]\.[A-Za-z]\w{0,5}\b|\b[A-Z]{1,6}\d{3,}\b/;

export interface Evidence {
  /** Every normalised line that is not noise, with how often it occurs. */
  lines: Map<string, number>;
  /** Advisory ids reported, sorted: those in a results table when there is one. */
  advisories: string[];
  /** Lines that name a cause: an advisory, or a failure in a file or with a code. */
  specific: string[];
}

/** The result line of one failed test or test file, which ends in how long it ran. */
const FAILED_TEST_RE = /^(?:[●✕✗✘✖×❯]|--- FAIL|FAIL\b)/;

function normaliseLine(line: string): string {
  let text = line;
  // Any other duration may be the value a test failed on, so it stays.
  if (FAILED_TEST_RE.test(text)) text = text.replace(/\s\(?\d+(?:\.\d+)?\s?(?:ms|s)\)?$/, ' *');
  // How many tests passed changes with every PR that adds one.
  if (/^(?:Tests|Test Files|Test Suites|Snapshots)\b/.test(text)) {
    text = text.replace(/\b\d+ (?:passed|skipped|todo|total)\b(?: \(\d+\)|[\s,|]*)/g, '');
  }
  return text.replace(/\s+/g, ' ').trim();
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
    const known = body.startsWith(ECHOED) || (settings && /^(?:\S+:| {2}\S+:)/.test(body));
    if (!known) return null;
  }
  return null;
}

/** What the runner prints before it opens a composite action, and before its cleanup. */
const NEXT_STEP = new Set(['Prepare all required actions', 'Post job cleanup.']);

/** Whether a step of the job starts here. A composite action without inputs has an empty header. */
function opensStep(lines: LogLine[], i: number): boolean {
  if (lines[i].inner || !lines[i].text.startsWith(HEADER_START)) return false;
  return lines[i + 1]?.text === GROUP_END || headerEnd(lines, i) !== null;
}

/**
 * What one failed step printed, without the runner's framing. Step times have whole-second
 * precision, so a step's window also holds the end of the step before it, all of any step that
 * started in the same second, and the start of the steps after it. Anything ambiguous is kept:
 * an extra line can only make a failure harder to prove.
 */
function stepOutput(log: string[], step: FailedStep): string[] {
  const from = Date.parse(step.startedAt);
  const end = Date.parse(step.completedAt);
  const lines: LogLine[] = [];
  /** Index in `lines` of the first line of the step's last second. */
  let lastSecond: number | null = null;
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
    if (!inside || text === '') continue;
    if (at === end) lastSecond ??= lines.length;
    lines.push({ body, text, inner });
  }

  const openers = [...lines.keys()].filter((i) => opensStep(lines, i));
  let start = openers[step.sameSecond] ?? 0;
  // With an error above the header, nothing says for certain which step printed it.
  if (lines.slice(0, start).some((l) => l.text.startsWith('##[error]'))) start = 0;
  const out: string[] = [];
  let exited = false;
  for (let i = start; i < lines.length; i++) {
    const { text } = lines[i];
    // What comes after the step. A program can print such lines too, so they only count where
    // the step can really have ended.
    const ended = exited && lastSecond !== null && i >= lastSecond;
    if (ended && (NEXT_STEP.has(text) || opensStep(lines, i))) break;
    exited ||= EXIT_LINE_RE.test(text);
    const last = headerEnd(lines, i);
    if (last === null) out.push(text);
    else i = last;
  }
  return out;
}

/** What a job said while its failed steps ran, in a form two runs can be compared by. */
export function extractEvidence(log: string, step: FailedStep): Evidence {
  const lines = new Map<string, number>();
  /** Ids in a results table, and ids anywhere else (a list of unused ignores looks like one). */
  const tabled = new Set<string>();
  const mentioned = new Set<string>();
  const specific = new Set<string>();
  for (const text of stepOutput(log.split('\n'), step)) {
    if (NOISE.some((re) => re.test(text))) continue;
    const line = normaliseLine(text);
    lines.set(line, (lines.get(line) ?? 0) + 1);
    const ids = text.match(ADVISORY_RE) ?? [];
    const into = /^[|│]/.test(text) ? tabled : mentioned;
    for (const id of ids) into.add(id.toUpperCase().replace(/^GHSA.*/, ghsaCase));
    const names =
      CAUSE_RE.test(text) &&
      NAMED_RE.test(text) &&
      !SUMMARY_RE.test(line) &&
      !WRAPPER_RE.test(text);
    if (ids.length > 0 || names) specific.add(line);
  }
  const advisories = tabled.size > 0 ? tabled : mentioned;
  return { lines, advisories: [...advisories].sort(), specific: [...specific].sort() };
}

/** GHSA ids are written `GHSA-` plus lower case. */
function ghsaCase(id: string): string {
  return `GHSA${id.slice(4).toLowerCase()}`;
}

/** The first line `a` has that `b` lacks (or has fewer of), or null when there is none. */
function extraLine(a: Evidence, b: Evidence): string | null {
  for (const [line, count] of a.lines) {
    if ((b.lines.get(line) ?? 0) < count) return line;
  }
  return null;
}

/** What names this cause in a milestone: the advisory ids, else a hash of the failure lines. */
function causeOf(evidence: Evidence[]): string {
  const ids = [...new Set(evidence.flatMap((e) => e.advisories))].sort().join(',');
  const onlyAdvisories = evidence.every((e) =>
    e.specific.every((l) => l.search(ADVISORY_RE) !== -1)
  );
  if (onlyAdvisories && ids.length <= 1000) return ids;
  const hash = createHash('sha256')
    .update(evidence.flatMap((e) => e.specific).join('\n'))
    .digest('hex');
  return `sig-${hash.slice(0, 16)}`;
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
      /** The line only one of the two logs has. Written by the code under test: data, never advice. */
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
  if (mine.evidence === null) return unproven(`'${name}' does not have exactly one failed step`);
  if (mine.evidence.specific.length === 0) return unproven(`'${name}' does not name its cause`);
  const theirs = readEvidence(gh, base.jobId, base.sha);
  if (theirs === null) return unknown(`the base branch's failed job of '${name}'`);

  if (theirs.evidence === null || theirs.step !== mine.step) {
    return unproven(`'${name}' fails at step '${mine.step}' here, but not only there on the base`);
  }
  // Both ways: a line only the base has may be the failure this PR does not share, and then the
  // PR's own failure was silent.
  const line = extraLine(mine.evidence, theirs.evidence);
  if (line !== null) {
    return {
      verdict: 'unproven',
      reason: `'${name}' prints something its base run does not`,
      log_line: line,
    };
  }
  const missing = extraLine(theirs.evidence, mine.evidence);
  if (missing !== null) {
    return {
      verdict: 'unproven',
      reason: `'${name}' lacks something its base run prints`,
      log_line: missing,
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

  // Newest sighting: a wait ends only on a base result later than every failure in it.
  const { base } = proofs.reduce((a, b) =>
    Date.parse(b.base.startedAt) > Date.parse(a.base.startedAt) ? b : a
  );
  return {
    verdict: 'base-red',
    facts: {
      check: [...new Set(failing.map((c) => checkSlug(c.name)))].sort().join(','),
      cause: causeOf(proofs.map((p) => p.evidence)),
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
  // A signature cannot be looked up in another log; that wait ends on a pass.
  if (ids[0].startsWith('sig-') || red.jobId === null) return false;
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
