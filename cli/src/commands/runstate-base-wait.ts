/**
 * `ai-dossier runstate base-wait` (#1418): record that a PR is blocked only by its base
 * branch, and ask whether the base has been fixed since. The decisions are in
 * `../base-wait`; this file holds the GitHub reads and the comments.
 */

import type { Command } from 'commander';
import {
  type BaseWaitReader,
  baseFixNumber,
  type CheckRunInfo,
  checkBaseWait,
  type FailedStep,
  type PrInfo,
  proveBaseWait,
  waitSince,
} from '../base-wait';
import {
  apiRepo,
  asString,
  exec,
  fail,
  parseGhJson,
  printDryRun,
  repoArgs,
  requireIssueTarget,
  snippet,
} from '../gh';
import {
  BASE_WAIT_EXPIRED_REASON,
  BASE_WAIT_REASON,
  buildMilestone,
  DEFAULT_GENERATION,
  fenceGeneration,
  nowStamp,
  type ParsedMilestone,
  validateMilestone,
} from '../runstate';

/** Job logs run to tens of megabytes. */
const LOG_MAX_BUFFER = 128 * 1024 * 1024;

/** GitHub's cap on the files a pull request lists; at the cap the list may be cut short. */
const MAX_PR_FILES = 3000;

/** The `gh api` reads behind {@link BaseWaitReader}, each cached for the life of the command. */
export function createGhReader(repo?: string): BaseWaitReader {
  const target = apiRepo(repo);
  const cache = new Map<string, string | null>();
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
  const compare = (base: string, head: string) =>
    rows<{ status: string; mergeBase: string }>(
      `compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      '{status, mergeBase: .merge_base_commit.sha}',
      false
    )?.[0] ?? null;

  return {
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
    failedSteps: (jobId) =>
      rows<FailedStep>(
        `actions/jobs/${jobId}`,
        '.steps[] | select(.conclusion == "failure") | {name, startedAt: .started_at, completedAt: .completed_at}',
        false
      ),
    jobLog: (jobId) => api(`actions/jobs/${jobId}/logs`),
    branchCommits: (ref, limit) =>
      rows<string>(
        `commits?sha=${encodeURIComponent(ref)}&per_page=${limit}`,
        '.[] | .sha | tojson',
        false
      ),
    contains: (head, commit) => {
      const c = compare(commit, head);
      return c === null ? null : c.status === 'ahead' || c.status === 'identical';
    },
    mergeBase: (baseRef, head) => compare(baseRef, head)?.mergeBase ?? null,
    prFiles: (n) => {
      const files = rows<{ name: string; old: string | null }>(
        `pulls/${n}/files?per_page=100`,
        '.[] | {name: .filename, old: .previous_filename}'
      );
      if (files === null || files.length >= MAX_PR_FILES) return null;
      return files.flatMap((f) => (f.old ? [f.name, f.old] : [f.name]));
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

function parseBaseFix(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  return baseFixNumber(raw) ?? requirePositive(raw, '--base-fix');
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
  const result = proveBaseWait(createGhReader(options.repo), pr, parseBaseFix(options.baseFix));

  if (result.verdict !== 'base-red') {
    // The reason can quote a CI log line.
    const reason = snippet(result.reason);
    if (options.json) {
      console.log(JSON.stringify({ posted: false, ...result, reason }, null, 2));
    } else {
      console.log(`verdict=${result.verdict}\nreason=${reason}`);
    }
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

/**
 * Tell a person that a wait ran out. The milestone goes first: once it is on the trail,
 * `check` reads it and never escalates again, even if the label or comment then fails.
 */
function escalate(options: CheckOptions, wait: ParsedMilestone, gen: number, reason: string) {
  const { keys } = wait;
  const comment = (body: string) =>
    exec('gh', ['issue', 'comment', options.issue, '--body', body, ...repoArgs(options.repo)]);
  const carried = ['check', 'cause', 'base', 'base_sha', 'base_fix', 'since', 'pr', 'head'];
  const posted = comment(
    blockedBody(wait.run, gen, [
      ['reason', BASE_WAIT_EXPIRED_REASON],
      ...[...carried, 'ci_fix_attempts']
        .filter((k) => keys[k] !== undefined)
        .map((k): [string, string] => [k, keys[k]]),
    ])
  );
  if (!posted.ok) return false;

  const label = exec('gh', [
    'issue',
    'edit',
    options.issue,
    '--add-label',
    'decision-pending',
    ...repoArgs(options.repo),
  ]);
  const note = comment(
    [
      `**This run stopped waiting for its base branch.** PR #${keys.pr} is blocked by \`${keys.check}\`, which also fails on \`${keys.base}\` (\`${keys.base_sha}\`, cause \`${keys.cause}\`). Waiting since ${keys.since}. ${reason}.`,
      keys.base_fix
        ? `Known base fix: ${keys.base_fix}`
        : 'No base fix was recorded for this failure.',
      `To continue: fix \`${keys.base}\`, remove the \`decision-pending\` label, and run the issue again. It resumes at ship.`,
    ].join('\n\n')
  );
  for (const [what, res] of [
    ['add the decision-pending label', label],
    ['post the explanation', note],
  ] as const) {
    if (!res.ok) console.error(`⚠️  Could not ${what}: ${snippet(res.error.stderr)}`);
  }
  return true;
}

function check(options: CheckOptions, host: BaseWaitHost): void {
  requireIssueTarget(options);
  const milestones = host.trustedMilestones(options.issue, options.repo);
  const status = checkBaseWait(createGhReader(options.repo), milestones, new Date());
  const { wait } = status;
  let verdict = status.verdict;
  let reason = status.reason;
  // `wait` is absent once the expiry milestone is on the trail, which is what makes this once.
  if (verdict === 'expired' && wait && options.escalate) {
    if (!escalate(options, wait, fenceGeneration(milestones, wait.run), reason)) {
      verdict = 'unknown';
      reason = 'the wait reached its limit but the escalation could not be posted';
    }
  }
  const keys = ['check', 'cause', 'base', 'base_sha', 'base_fix', 'since', 'pr', 'head'];
  const result = {
    verdict,
    reason: snippet(reason),
    resuming: status.resuming,
    ...(wait ? { run: wait.run } : {}),
    ...Object.fromEntries(
      keys.flatMap((k) => (wait?.keys[k] === undefined ? [] : [[k, asString(wait.keys[k])]]))
    ),
  };
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else for (const [k, v] of Object.entries(result)) console.log(`${k}=${v}`);
}

export function registerBaseWaitSubcommand(runstateCmd: Command, host: BaseWaitHost): void {
  const cmd = runstateCmd
    .command('base-wait')
    .description('Record or re-check a PR blocked only by a failure on its base branch');

  cmd
    .command('record')
    .description(
      `Prove the PR's CI failure is the base branch's, and post ship/blocked reason=${BASE_WAIT_REASON}. Posts nothing without proof; read the verdict (exit 0 either way)`
    )
    .requiredOption('--issue <number>', 'GitHub issue number')
    .requiredOption('--run <id>', 'Run id (r-<issue>-<hex>)')
    .requiredOption('--pr <number>', 'The blocked pull request')
    .option('--base-fix <pr>', 'PR number or URL that fixes the base branch, if one exists')
    .option('--ci-fix-attempts <n>', "CI fix attempts used so far (default: the trail's)")
    .option('--gen <n>', 'Run generation this agent owns (default 0)')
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
