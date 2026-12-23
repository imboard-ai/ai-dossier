/**
 * `ai-dossier runstate base-wait` (#1418): record that a PR is blocked only by its base
 * branch, and ask whether the base has been fixed since. The decisions are in
 * `../base-wait`; this file holds the GitHub reads and the comments.
 */

import type { Command } from 'commander';
import {
  type BaseFixRef,
  type BaseWaitReader,
  type BaseWaitStatus,
  type CheckRunInfo,
  checkBaseWait,
  type FailedStep,
  firstParentChain,
  type PrInfo,
  proveBaseWait,
  waitSince,
} from '../base-wait';
import {
  apiRepo,
  exec,
  fail,
  parseGhJson,
  printDryRun,
  publishableText,
  repoArgs,
  requireIssueTarget,
  snippet,
} from '../gh';
import { DECISION_PENDING_LABEL } from '../hard-block-labels';
import {
  BASE_WAIT_EXPIRED_REASON,
  BASE_WAIT_REASON,
  buildMilestone,
  DEFAULT_GENERATION,
  fenceGeneration,
  nowStamp,
  type ParsedMilestone,
  prUrlNumber,
  validateMilestone,
  withoutFences,
} from '../runstate';

/** Job logs run to tens of megabytes. */
const LOG_MAX_BUFFER = 128 * 1024 * 1024;

/** The milestone fields `check` reports and an expiry carries over. */
const WAIT_FIELDS = ['check', 'cause', 'base', 'base_sha', 'base_fix', 'since', 'pr', 'head'];

/** `gh` reads plus why the first one that failed did. */
export interface GhReader extends BaseWaitReader {
  failure(): string | null;
}

/** The `gh api` reads behind {@link BaseWaitReader}, each cached for the life of the command. */
export function createGhReader(repo?: string): GhReader {
  const target = apiRepo(repo);
  const cache = new Map<string, string | null>();
  let failure = target === null ? 'the repository could not be resolved' : null;
  const api = (path: string, jq?: string, paginate = false): string | null => {
    if (target === null) return null;
    const key = `${path} ${jq ?? ''}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const res = exec(
      'gh',
      [
        'api',
        ...target.host,
        ...(paginate ? ['--paginate'] : []),
        `repos/${target.path}/${path}`,
        ...(jq ? ['--jq', jq] : []),
      ],
      { maxBuffer: LOG_MAX_BUFFER }
    );
    const out = res.ok ? res.stdout : null;
    if (!res.ok) {
      const why = res.error.timedOut ? 'timed out' : snippet(res.error.stderr);
      failure ??= `gh api ${path}: ${why}`;
    }
    cache.set(key, out);
    return out;
  };
  /** One JSON value per output line, which is what `--jq '.[] | {…}'` prints across pages. */
  const rows = <T>(path: string, jq: string, paginate = true): T[] | null => {
    const out = api(path, jq, paginate);
    if (out === null) return null;
    const parsed = out
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => parseGhJson<T>(l));
    return parsed.some((r) => r === null) ? null : (parsed as T[]);
  };

  return {
    failure: () => failure,
    pr: (n) =>
      rows<PrInfo>(
        `pulls/${n}`,
        '{state, merged, mergedAt: .merged_at, mergeCommit: .merge_commit_sha, head: .head.sha, baseRef: .base.ref, url: .html_url}',
        false
      )?.[0] ?? null,
    checkRuns: (sha) =>
      rows<CheckRunInfo & { url: string | null }>(
        `commits/${sha}/check-runs?per_page=100`,
        '.check_runs[] | {name, status, conclusion, startedAt: (.started_at // ""), completedAt: (.completed_at // ""), app: (.app.slug // ""), url: .details_url}'
      )?.map(({ url, ...run }) => ({
        ...run,
        jobId: /\/job\/(\d+)/.exec(url ?? '')?.[1] ?? null,
      })) ?? null,
    badStatuses: (sha) =>
      rows<{ context: string; state: string }>(
        `commits/${sha}/status?per_page=100`,
        '.statuses[] | select(.state != "success") | {context, state}'
      ),
    failedSteps: (jobId, sha) =>
      rows<FailedStep>(
        `actions/jobs/${jobId}`,
        `select(.head_sha == "${sha}") | .steps as $all | $all[] | select(.conclusion == "failure") | . as $f | {name, startedAt: .started_at, completedAt: .completed_at, sameSecond: ([$all[] | select(.number > 1 and .number < $f.number and .conclusion != "skipped" and .started_at == $f.started_at)] | length)}`,
        false
      ),
    workflowOf: (jobId) => api(`actions/jobs/${jobId}`, '.workflow_name'),
    jobLog: (jobId) => api(`actions/jobs/${jobId}/logs`),
    branchTips: (ref, limit) => {
      const commits = rows<{ sha: string; parent: string | null }>(
        `commits?sha=${encodeURIComponent(ref)}&per_page=100`,
        '.[] | {sha, parent: (.parents[0].sha // null)}',
        false
      );
      return commits === null ? null : firstParentChain(commits, limit);
    },
    contains: (head, commit) => {
      const status = api(`compare/${commit}...${head}`, '.status');
      return status === null ? null : status === 'ahead' || status === 'identical';
    },
    prMergedAs: (commit) => {
      const prs = rows<number>(
        `commits/${commit}/pulls`,
        `.[] | select(.merged_at != null and .merge_commit_sha == "${commit}") | .number`
      );
      return prs === null ? null : (prs[0] ?? 0);
    },
  };
}

/** What this command borrows from `runstate post`, so both go through one fence check. */
export interface BaseWaitHost {
  trustedMilestones(issue: string, repo?: string): ParsedMilestone[];
  generation(raw: string | undefined): number;
  /** Refuses (and exits) when the run was superseded, then posts. */
  post(input: {
    issue: string;
    repo?: string;
    run: string;
    gen: number;
    status: string;
    body: string;
    json?: boolean;
    extras: Record<string, unknown>;
  }): void;
}

interface RecordOptions {
  issue: string;
  run: string;
  pr: string;
  baseFix?: string;
  ciFixAttempts?: string;
  gen?: string;
  repo?: string;
  dryRun?: boolean;
  json?: boolean;
}

interface CheckOptions {
  issue: string;
  repo?: string;
  escalate?: boolean;
  json?: boolean;
}

function requirePositive(raw: string, flag: string): number {
  if (!/^[1-9]\d*$/.test(raw)) fail([`Invalid ${flag} '${raw}' — expected a PR number.`]);
  return Number(raw);
}

function parseBaseFix(raw: string | undefined): BaseFixRef | undefined {
  if (raw === undefined) return undefined;
  const fromUrl = prUrlNumber(raw);
  return fromUrl === null ? { pr: requirePositive(raw, '--base-fix') } : { pr: fromUrl, url: raw };
}

/** The reason for an answer, plus what `gh` said when the answer is that it could not be read. */
function explain(verdict: string, reason: string, gh: GhReader): string {
  const failure = verdict === 'unknown' ? gh.failure() : null;
  return snippet(failure === null ? reason : `${reason} (${failure})`);
}

/** The named fields a milestone has, as pairs. */
function fieldsOf(m: ParsedMilestone, names: string[]): Array<[string, string]> {
  return names.flatMap(
    (k): Array<[string, string]> => (m.keys[k] === undefined ? [] : [[k, m.keys[k]]])
  );
}

/** `keys` as a validated ship/blocked milestone body. */
function blockedBody(run: string, gen: number, keys: Array<[string, string]>): string {
  const input = {
    phase: 'ship',
    status: 'blocked',
    run,
    keys: gen > DEFAULT_GENERATION ? [...keys, ['gen', String(gen)] as [string, string]] : keys,
  };
  const errors = validateMilestone(input);
  if (errors.length > 0) fail(errors);
  return buildMilestone(input);
}

function record(options: RecordOptions, host: BaseWaitHost): void {
  requireIssueTarget(options);
  const pr = requirePositive(options.pr, '--pr');
  const gen = host.generation(options.gen);
  const gh = createGhReader(options.repo);
  const result = proveBaseWait(gh, pr, parseBaseFix(options.baseFix));

  if (result.verdict !== 'base-red') {
    const line = 'log_line' in result ? result.log_line : undefined;
    printResult(
      {
        posted: false,
        ...result,
        reason: explain(result.verdict, result.reason, gh),
        ...(line === undefined ? {} : { log_line: snippet(line) }),
      },
      options.json
    );
    return;
  }

  const milestones = host.trustedMilestones(options.issue, options.repo);
  const attempts =
    options.ciFixAttempts ??
    [...milestones].reverse().find((m) => m.run === options.run && m.keys.ci_fix_attempts)?.keys
      .ci_fix_attempts ??
    '0';
  const { facts } = result;
  const body = blockedBody(options.run, gen, [
    ['reason', BASE_WAIT_REASON],
    ...Object.entries(facts).map(([k, v]): [string, string] => [k, String(v)]),
    ['since', waitSince(milestones, options.run, facts, nowStamp())],
    ['ci_fix_attempts', attempts],
  ]);
  if (options.dryRun) {
    printDryRun(body, options.json);
    return;
  }
  host.post({
    issue: options.issue,
    repo: options.repo,
    run: options.run,
    gen,
    status: 'blocked',
    body,
    json: options.json,
    extras: { verdict: result.verdict, ...facts },
  });
}

function printResult(result: Record<string, unknown>, json?: boolean): void {
  if (json) console.log(JSON.stringify(result, null, 2));
  else for (const [k, v] of Object.entries(result)) console.log(`${k}=${v}`);
}

/**
 * Tell a person that a wait ran out: the hold label, then ONE comment that is both the expiry
 * milestone and its explanation. `check` stops escalating once that comment is on the trail,
 * so it goes last; anything that fails before it is repeated by the next check.
 *
 * @returns why it was not posted, or null when it was.
 */
function escalate(
  options: CheckOptions,
  wait: ParsedMilestone,
  gen: number,
  reason: string
): string | null {
  const { keys } = wait;
  const target = [options.issue, ...repoArgs(options.repo)];
  const label = exec('gh', ['issue', 'edit', ...target, '--add-label', DECISION_PENDING_LABEL]);
  if (!label.ok) {
    console.error(
      `⚠️  Could not add the ${DECISION_PENDING_LABEL} label: ${snippet(label.error.stderr)}`
    );
  }
  const milestone = blockedBody(wait.run, gen, [
    ['reason', BASE_WAIT_EXPIRED_REASON],
    ...fieldsOf(wait, [...WAIT_FIELDS, 'ci_fix_attempts']),
  ]);
  const body = [
    milestone,
    `**This run stopped waiting for its base branch.** PR #${keys.pr} is blocked by \`${keys.check}\`, which failed the same way on \`${keys.base}\` (\`${keys.base_sha}\`, cause \`${keys.cause}\`). It has waited since ${keys.since}: ${reason}.`,
    keys.base_fix
      ? `Known base fix: ${keys.base_fix}`
      : 'No base fix was recorded for this failure.',
    `To continue: fix \`${keys.base}\`, remove the \`${DECISION_PENDING_LABEL}\` label, and run the issue again. It resumes at ship.`,
  ].join('\n\n');
  const posted = exec('gh', ['issue', 'comment', ...target, '--body', publishableText(body)]);
  return posted.ok ? null : snippet(posted.error.stderr);
}

function check(options: CheckOptions, host: BaseWaitHost): void {
  requireIssueTarget(options);
  const gh = createGhReader(options.repo);
  let milestones = host.trustedMilestones(options.issue, options.repo);
  let status: BaseWaitStatus = checkBaseWait(gh, milestones, new Date());
  // `wait` is absent once the expiry is on the trail, which is what makes this once.
  if (status.verdict === 'expired' && status.wait && options.escalate) {
    // The reads above can take a minute. Someone may have resumed or escalated meanwhile, so
    // look again right before posting; two checks within the same second can still both post.
    milestones = host.trustedMilestones(options.issue, options.repo);
    const now = withoutFences(milestones).pop();
    if (now?.at !== status.wait.at || now.run !== status.wait.run) {
      status = checkBaseWait(gh, milestones, new Date());
    } else {
      const gen = fenceGeneration(milestones, status.wait.run);
      const failed = escalate(options, status.wait, gen, snippet(status.reason));
      if (failed !== null) {
        const reason = `the wait is over but could not be escalated: ${failed}`;
        status = { ...status, verdict: 'unknown', reason };
      }
    }
  }
  const { verdict, reason, resuming, wait } = status;
  printResult(
    {
      verdict,
      reason: explain(verdict, reason, gh),
      resuming,
      ...(wait ? { run: wait.run, ...Object.fromEntries(fieldsOf(wait, WAIT_FIELDS)) } : {}),
    },
    options.json
  );
}

export function registerBaseWaitSubcommand(runstateCmd: Command, host: BaseWaitHost): void {
  const cmd = runstateCmd
    .command('base-wait')
    .description('Record or re-check a PR blocked only by a failure on its base branch');

  cmd
    .command('record')
    .description(
      `Prove the PR's CI failure is the base branch's, and post ship/blocked reason=${BASE_WAIT_REASON}. Posts nothing without proof; use --json and read the verdict`
    )
    .requiredOption('--issue <number>', 'GitHub issue number')
    .requiredOption('--run <id>', 'Run id (r-<issue>-<hex>)')
    .requiredOption('--pr <number>', 'The blocked pull request')
    .option('--base-fix <pr>', 'PR number or URL that fixes the base branch, if one exists')
    .option('--ci-fix-attempts <n>', "CI fix attempts used so far (default: the trail's)")
    .option('--gen <n>', 'Run generation this agent owns (default 0); a takeover must pass it')
    .option('--repo <owner/name>', 'Target repository (defaults to the current one)')
    .option('--dry-run', 'Print the comment body without posting it')
    .option('--json', 'Output the result as JSON')
    .action((options: RecordOptions) => record(options, host));

  cmd
    .command('check')
    .description(
      'Say whether a waiting run can resume: none, waiting, ready, expired, merged, closed or unknown'
    )
    .requiredOption('--issue <number>', 'GitHub issue number')
    .option('--repo <owner/name>', 'Target repository (defaults to the current one)')
    .option('--escalate', 'When the wait has reached its limit, post that on the issue (once)')
    .option('--json', 'Output the result as JSON')
    .action((options: CheckOptions) => check(options, host));
}
