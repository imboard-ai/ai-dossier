import { describe, expect, it } from 'vitest';
import {
  BASE_WAIT_LIMIT_HOURS,
  type BaseWaitReader,
  type CheckRunInfo,
  checkBaseWait,
  checkSlug,
  extractEvidence,
  type PrInfo,
  proveBaseWait,
  waitSince,
} from '../base-wait';
import {
  buildMilestone,
  computeResume,
  hitLoopCap,
  type ParsedMilestone,
  parseMilestone,
  validateMilestone,
} from '../runstate';

const ESC = String.fromCharCode(27);
const sha = (c: string) => c.repeat(40).slice(0, 40);

/** The failing part of imboard-monorepo's real `Security Checks` job, one row per advisory. */
function scanLog(at: string, rows: string[], extra: string[] = []): string {
  const n = rows.length;
  return [
    `##[group]Run if [[ "$OSV_RATCHET" == "true" ]]; then`,
    `${ESC}[36;1m  # packages and prints "No issues found". Keep the output and fail${ESC}[0m`,
    '##[endgroup]',
    'GHSA-2xp8-p559-r942 and 1 alias have been filtered out because: not reachable',
    'Filtered 10 vulnerabilities from output',
    'osv-scanner.toml has unused ignores:',
    ' - GHSA-hp3w-g68c-fv3c',
    `Total 1 package affected by ${n} known vulnerabilities (0 Critical, ${n} High) from 1 ecosystem.`,
    ...rows,
    ...extra,
    '##[error]Process completed with exit code 1.',
    'Post job cleanup.',
    'error: cleanup noise that differs per run',
  ]
    .map((l) => `${at}.1234567Z ${l}`)
    .join('\n');
}
const PARSE5 =
  '| https://osv.dev/GHSA-wp8c-jm64-5g84 | 8.7  | npm       | parse5  | 7.3.0   | 8.1.1         | pnpm-lock.yaml |';
const DOMUTILS =
  '| https://osv.dev/GHSA-42h4-gpjh-8xhf | 7.5  | npm       | domutils | 3.2.2   | 4.1.0         | pnpm-lock.yaml |';

interface Job {
  at: string;
  log: string;
  steps?: string[];
}

/** An in-memory GitHub: one PR (#5684), a base branch, jobs with logs. Anything can be nulled. */
class FakeGitHub implements BaseWaitReader {
  prs = new Map<number, PrInfo>();
  runs = new Map<string, CheckRunInfo[]>();
  jobs = new Map<string, Job>();
  statuses: Array<{ context: string; state: string }> = [];
  /** Base branch, newest first. */
  base: string[] = [];
  /** head -> base commits it contains. */
  contained = new Map<string, Set<string>>();
  files: string[] | null = ['apps/api/src/x.ts'];
  mergedAs = new Map<string, number>();
  down = false;

  read<T>(value: T): T | null {
    return this.down ? null : value;
  }
  pr = (n: number) => this.read(this.prs.get(n) ?? null);
  checkRuns = (s: string) => this.read(this.runs.get(s) ?? []);
  badStatuses = () => this.read(this.statuses);
  failedSteps = (id: string) => {
    const job = this.jobs.get(id);
    if (!job) return null;
    return (job.steps ?? ['Run OSV-Scanner']).map((name) => ({
      name,
      startedAt: `${job.at}Z`,
      completedAt: `${job.at}Z`,
    }));
  };
  jobLog = (id: string) => this.read(this.jobs.get(id)?.log ?? null);
  branchCommits = () => this.read(this.base);
  contains = (head: string, c: string) =>
    this.read(head === c || (this.contained.get(head)?.has(c) ?? false));
  mergeBase = () => this.read(this.base[this.base.length - 1]);
  prFiles = () => this.files;
  prMergedAs = (c: string) => this.read(this.mergedAs.get(c) ?? 0);

  /** Add a finished check run; a log makes it a failure. */
  check(
    commit: string,
    at: string,
    log?: string,
    over: Partial<CheckRunInfo> = {},
    steps?: string[]
  ) {
    const jobId = String(this.jobs.size + 1);
    this.jobs.set(jobId, { at, log: log ?? '', steps });
    const run: CheckRunInfo = {
      name: 'Security Checks',
      status: 'completed',
      conclusion: log === undefined ? 'success' : 'failure',
      startedAt: `${at}Z`,
      completedAt: `${at}Z`,
      app: 'github-actions',
      jobId,
      ...over,
    };
    this.runs.set(commit, [...(this.runs.get(commit) ?? []), run]);
  }
}

const HEAD = sha('faf4989e');
const BASE_RED = sha('8ca79aaf');
const BASE_FIXED = sha('c64a9a90');
const BASE_RED_2 = sha('4e7ab32c');
const BASE_FIXED_2 = sha('e1e1e27d');
const T_BASE = '2026-12-21T23:49:26';
const T_PR = '2026-12-22T01:29:38';

function openPr(head = HEAD, over: Partial<PrInfo> = {}): PrInfo {
  return {
    state: 'open',
    merged: false,
    mergedAt: null,
    mergeCommit: null,
    head,
    baseRef: 'main',
    url: 'https://github.com/o/r/pull/5684',
    ...over,
  };
}

/** #5680 at 01:32Z: the PR and `main` both fail on one advisory. */
function incident(): FakeGitHub {
  const gh = new FakeGitHub();
  gh.prs.set(5684, openPr());
  gh.base = [BASE_RED, sha('a0')];
  gh.contained.set(HEAD, new Set([BASE_RED]));
  gh.check(BASE_RED, T_BASE, scanLog(T_BASE, [PARSE5]));
  gh.check(HEAD, T_PR, scanLog(T_PR, [PARSE5]));
  return gh;
}

const RUN = 'r-5680-ab12';

function milestone(phase: string, status: string, at: string, keys: Record<string, string> = {}) {
  const m = parseMilestone(
    buildMilestone({ phase, status, run: RUN, at, keys: Object.entries(keys) })
  );
  if (!m) throw new Error('not a milestone');
  return m;
}

/** Prove, then build the milestone `record` would post at `at`. */
function record(
  gh: BaseWaitReader,
  at: string,
  trail: ParsedMilestone[] = [],
  baseFix?: number
): ParsedMilestone {
  const proof = proveBaseWait(gh, 5684, baseFix);
  if (proof.verdict !== 'base-red') throw new Error(`${proof.verdict}: ${proof.reason}`);
  const keys = {
    reason: 'base-red',
    ...Object.fromEntries(Object.entries(proof.facts).map(([k, v]) => [k, String(v)])),
    since: waitSince(trail, RUN, proof.facts, at),
    ci_fix_attempts: '0',
  };
  expect(
    validateMilestone({ phase: 'ship', status: 'blocked', run: RUN, keys: Object.entries(keys) })
  ).toEqual([]);
  return milestone('ship', 'blocked', at, keys);
}

const verdict = (gh: BaseWaitReader, trail: ParsedMilestone[], now: string) =>
  checkBaseWait(gh, trail, new Date(now)).verdict;

describe('#1418 AC1/AC2: a base failure is proven, then recorded', () => {
  it('records the check, base commit and advisory when both fail for the same cause', () => {
    const m = record(incident(), '2026-12-22T01:32:00Z');
    expect(m.keys).toMatchObject({
      reason: 'base-red',
      check: 'Security-Checks',
      cause: 'GHSA-wp8c-jm64-5g84',
      base: 'main',
      base_sha: BASE_RED,
      proof: 'base-run',
      pr: '5684',
      head: HEAD,
    });
  });

  it('links an open base fix', () => {
    const gh = incident();
    gh.prs.set(5686, openPr(sha('b946'), { url: 'https://github.com/o/r/pull/5686' }));
    expect(record(gh, '2026-12-22T01:32:00Z', [], 5686).keys.base_fix).toBe(
      'https://github.com/o/r/pull/5686'
    );
  });

  it('reads a compiler failure the same way, with a signature as its cause', () => {
    const gh = incident();
    const log = (at: string) => `${at}.1Z src/a.ts(3,5): error TS2322: no\n${at}.1Z Found 1 error.`;
    gh.runs.clear();
    gh.check(BASE_RED, T_BASE, log(T_BASE));
    gh.check(HEAD, T_PR, log(T_PR));
    expect(record(gh, '2026-12-22T01:32:00Z').keys.cause).toMatch(/^sig-[0-9a-f]{16}$/);
  });

  it('accepts an advisory the base was not scanned for yet, when the PR changes no scan input', () => {
    const gh = incident();
    gh.runs.delete(BASE_RED);
    expect(record(gh, '2026-12-22T01:32:00Z').keys.proof).toBe('base-input');
    gh.files = ['pnpm-lock.yaml'];
    expect(proveBaseWait(gh, 5684).verdict).toBe('unproven');
    gh.files = null; // an incomplete list proves nothing
    expect(proveBaseWait(gh, 5684).verdict).toBe('unknown');
  });
});

describe('#1418 AC1/AC6: without proof there is no wait', () => {
  const cases: Array<[string, (gh: FakeGitHub) => void, string]> = [
    [
      'the PR adds a finding of its own next to the base one',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, scanLog(T_PR, [PARSE5, DOMUTILS]));
      },
      'unproven',
    ],
    [
      'the same check fails for an unrelated cause',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, scanLog(T_PR, [DOMUTILS]));
      },
      'unproven',
    ],
    [
      'the same message is reported once more than on the base',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, `${scanLog(T_PR, [PARSE5, PARSE5])}`);
      },
      'unproven',
    ],
    [
      'a different step of the check fails',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, scanLog(T_PR, [PARSE5]), {}, ['Run OSV-Scanner', 'Lint']);
      },
      'unproven',
    ],
    [
      'a second check fails only on the PR',
      (gh) => gh.check(HEAD, T_PR, `${T_PR}.1Z error TS1: x`, { name: 'Build' }),
      'unproven',
    ],
    [
      'the job does not say why it failed',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, `${T_PR}.1Z ##[error]Process completed with exit code 1.`);
      },
      'unproven',
    ],
    [
      'the base passes the check on a commit the PR contains',
      (gh) => {
        gh.base.unshift(BASE_FIXED);
        gh.check(BASE_FIXED, '2026-12-22T07:25:11');
        gh.contained.get(HEAD)?.add(BASE_FIXED);
      },
      'unproven',
    ],
    [
      'a commit status is red',
      (gh) => gh.statuses.push({ context: 'Vercel', state: 'failure' }),
      'unproven',
    ],
    [
      'the failing check is not an Actions job',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, 'x', { app: 'other', jobId: null });
      },
      'unproven',
    ],
    [
      'the check timed out',
      (gh) => {
        gh.runs.delete(HEAD);
        gh.check(HEAD, T_PR, 'x', { conclusion: 'timed_out' });
      },
      'unproven',
    ],
    [
      'another check is still running',
      (gh) =>
        gh.check(HEAD, T_PR, undefined, { name: 'Build', status: 'in_progress', conclusion: null }),
      'pending',
    ],
    [
      'the base is already fixed and the PR lacks the fix',
      (gh) => {
        gh.base.unshift(BASE_FIXED);
        gh.check(BASE_FIXED, '2026-12-22T07:25:11');
      },
      'base-fixed',
    ],
    [
      'GitHub cannot be read',
      (gh) => {
        gh.down = true;
      },
      'unknown',
    ],
  ];
  it.each(cases)('%s', (_name, change, expected) => {
    const gh = incident();
    change(gh);
    expect(proveBaseWait(gh, 5684).verdict).toBe(expected);
  });

  it('ignores a cancelled run that a newer one replaced', () => {
    const gh = incident();
    gh.check(HEAD, '2026-12-22T01:20:00', 'x', { conclusion: 'cancelled' });
    expect(proveBaseWait(gh, 5684).verdict).toBe('base-red');
  });

  it('compares only what the failed step printed', () => {
    const e = extractEvidence(
      [
        '2026-12-22T01:00:00.1Z error: from an earlier step',
        '2026-12-22T01:29:38.1Z src/a.ts:3:5 lint/suspicious/noExplicitAny',
        '2026-12-22T01:29:38.1Z ✓ handles errors (12 ms)',
      ].join('\n'),
      [{ name: 's', startedAt: `${T_PR}Z`, completedAt: `${T_PR}Z` }]
    );
    expect([...e.lines.keys()]).toEqual(['src/a.ts:3:5 lint/suspicious/noExplicitAny']);
  });
});

describe('#1418 AC3/AC4/AC5: the wait', () => {
  it('replays the #5680 timeline: wait, resume, a second base failure, resume', () => {
    const gh = incident();
    const first = record(gh, '2026-12-22T01:32:00Z');
    const trail = [first, milestone('ship', 'superseded', '2026-12-22T01:33:59Z')];
    // The scheduler's release fence does not hide the wait.
    expect(verdict(gh, trail, '2026-12-22T02:00:00Z')).toBe('waiting');

    // 07:21Z: the fix merges; the wait ends once the check has passed on it.
    gh.base.unshift(BASE_FIXED);
    expect(verdict(gh, trail, '2026-12-22T07:22:00Z')).toBe('waiting');
    gh.check(BASE_FIXED, '2026-12-22T07:25:11');
    expect(verdict(gh, trail, '2026-12-22T07:30:00Z')).toBe('ready');

    // The resumed run updates from the base; by then main fails on new advisories.
    trail.push(
      milestone('gate', 'done', '2026-12-22T07:31:00Z', { base_branch: 'main', warnings: '0' })
    );
    expect(checkBaseWait(gh, trail, new Date('2026-12-22T07:32:00Z'))).toMatchObject({
      verdict: 'none',
      resuming: true,
    });
    const head2 = sha('ee55766b');
    gh.prs.set(5684, openPr(head2));
    gh.contained.set(head2, new Set([BASE_RED, BASE_FIXED]));
    gh.base.unshift(BASE_RED_2);
    gh.check(BASE_RED_2, '2026-12-22T19:02:33', scanLog('2026-12-22T19:02:33', [DOMUTILS]));
    gh.check(head2, '2026-12-22T19:10:00', scanLog('2026-12-22T19:10:00', [DOMUTILS]));
    const second = record(gh, '2026-12-22T19:15:00Z', trail);
    expect(second.keys).toMatchObject({
      cause: 'GHSA-42h4-gpjh-8xhf',
      base_sha: BASE_RED_2,
      since: '2026-12-22T19:15:00Z', // a new clock, not a second attempt
      ci_fix_attempts: '0',
    });
    trail.push(second);
    expect(verdict(gh, trail, '2026-12-22T20:00:00Z')).toBe('waiting');
    gh.base.unshift(BASE_FIXED_2);
    gh.check(BASE_FIXED_2, '2026-12-22T23:18:00');
    expect(verdict(gh, trail, '2026-12-22T23:20:00Z')).toBe('ready');
  });

  it('keeps waiting while the newest base result is red, or the base has not moved', () => {
    const gh = incident();
    const trail = [record(gh, '2026-12-22T01:32:00Z')];
    gh.check(BASE_RED, '2026-12-22T05:00:00'); // a green re-run on the same commit
    expect(verdict(gh, trail, '2026-12-22T06:00:00Z')).toBe('waiting');
    gh.base.unshift(BASE_RED_2);
    gh.check(BASE_RED_2, '2026-12-22T06:10:00', scanLog('2026-12-22T06:10:00', [PARSE5]));
    expect(verdict(gh, trail, '2026-12-22T07:00:00Z')).toBe('waiting');
  });

  it('lets the merged PR speak for a commit that has no run of its own', () => {
    const gh = incident();
    const trail = [record(gh, '2026-12-22T01:32:00Z')];
    const fixHead = sha('b946');
    gh.base.unshift(BASE_FIXED);
    gh.mergedAs.set(BASE_FIXED, 5686);
    gh.prs.set(5686, openPr(fixHead, { state: 'closed', merged: true }));
    gh.check(fixHead, '2026-12-22T06:55:38');
    // Cut before the breakage: its pass says nothing about a base that has it.
    expect(verdict(gh, trail, '2026-12-22T07:30:00Z')).toBe('waiting');
    gh.contained.set(fixHead, new Set([BASE_RED]));
    expect(verdict(gh, trail, '2026-12-22T07:30:00Z')).toBe('ready');
  });

  it('is ready when the recorded base fix merges, and re-recording cannot make it instant', () => {
    const gh = incident();
    const url = 'https://github.com/o/r/pull/5686';
    gh.prs.set(5686, openPr(sha('b946'), { url }));
    const trail = [record(gh, '2026-12-22T01:32:00Z', [], 5686)];
    gh.base.unshift(BASE_FIXED);
    expect(verdict(gh, trail, '2026-12-22T07:00:00Z')).toBe('waiting');
    const merged = {
      url,
      state: 'closed',
      merged: true,
      mergedAt: '2026-12-22T07:21:04Z',
    } as const;
    gh.prs.set(5686, openPr(sha('b946'), { ...merged, mergeCommit: BASE_FIXED }));
    expect(verdict(gh, trail, '2026-12-22T07:30:00Z')).toBe('ready');
    // Same failure with the fix already in the branch: the fix loop's problem, not a wait.
    gh.contained.get(HEAD)?.add(BASE_FIXED);
    expect(proveBaseWait(gh, 5684, 5686).verdict).toBe('unproven');
  });

  it('expires once at the limit, however often the same failure is recorded', () => {
    const gh = incident();
    const first = record(gh, '2026-12-22T01:32:00Z');
    const again = record(gh, '2026-12-24T01:32:00Z', [first]);
    expect(again.keys.since).toBe(first.keys.since);
    const limit = Date.parse('2026-12-22T01:32:00Z') + BASE_WAIT_LIMIT_HOURS * 3_600_000;
    expect(verdict(gh, [first, again], new Date(limit - 1000).toISOString())).toBe('waiting');
    expect(verdict(gh, [first, again], new Date(limit).toISOString())).toBe('expired');
    // An unreadable GitHub cannot extend it.
    gh.pr = () => null;
    expect(verdict(gh, [first], '2026-12-22T02:00:00Z')).toBe('unknown');
    expect(verdict(gh, [first], new Date(limit).toISOString())).toBe('expired');

    const end = milestone('ship', 'blocked', '2026-12-25T01:40:00Z', {
      reason: 'base-wait-expired',
    });
    const after = checkBaseWait(gh, [first, end], new Date(limit));
    expect(after.verdict).toBe('expired');
    expect(after.wait).toBeUndefined(); // nothing left to escalate
    // A person re-ran it: the next wait has its own clock.
    expect(
      waitSince([first, end], RUN, { check: 'Security-Checks', cause: first.keys.cause }, 'now')
    ).toBe('now');
  });

  it('reports a PR that someone else finished', () => {
    const gh = incident();
    const trail = [record(gh, '2026-12-22T01:32:00Z')];
    gh.prs.set(5684, openPr(HEAD, { state: 'closed', merged: true }));
    expect(verdict(gh, trail, '2026-12-22T02:00:00Z')).toBe('merged');
    gh.prs.set(5684, openPr(HEAD, { state: 'closed' }));
    expect(verdict(gh, trail, '2026-12-22T02:00:00Z')).toBe('closed');
  });

  it('is none for any other trail', () => {
    const gh = incident();
    expect(verdict(gh, [], '2026-12-22T02:00:00Z')).toBe('none');
    const plain = milestone('ship', 'blocked', '2026-12-22T01:32:00Z', { reason: 'ci-failing' });
    expect(checkBaseWait(gh, [plain], new Date())).toMatchObject({
      verdict: 'none',
      resuming: false,
    });
    // Hand-written and incomplete: an ordinary block.
    const forged = milestone('ship', 'blocked', '2026-12-22T01:32:00Z', { reason: 'base-red' });
    expect(verdict(gh, [forged], '2026-12-22T02:00:00Z')).toBe('none');
  });
});

describe('#1418 AC4: base waits and the resume-loop cap', () => {
  const wait = () => record(incident(), '2026-12-22T01:32:00Z');
  const block = () =>
    milestone('ship', 'blocked', '2026-12-22T01:40:00Z', { reason: 'ci-failing' });

  it('does not count waits, and still counts real blocks around them', () => {
    expect(hitLoopCap([wait(), wait(), wait()])).toBe(false);
    expect(hitLoopCap([block(), block(), wait()])).toBe(false);
    expect(hitLoopCap([block(), wait(), block()])).toBe(false);
    expect(hitLoopCap([block(), block(), wait(), block()])).toBe(true);
  });

  it('resumes at ship and says it was a base wait, also behind a release fence', () => {
    const probe = {
      branchOnRemote: () => true,
      headOnRemote: () => true,
      dirExists: () => true,
      prState: () => null,
      issueClosed: () => false,
    };
    const fence = milestone('ship', 'superseded', '2026-12-22T01:34:00Z');
    expect(computeResume([wait()], probe)).toMatchObject({ resume_from: 'ship', base_wait: true });
    expect(computeResume([wait(), fence], probe)).toMatchObject({
      resume_from: 'ship',
      base_wait: true,
    });
    expect(computeResume([block()], probe).base_wait).toBeUndefined();
  });
});

it('slugs check names into milestone values', () => {
  expect(checkSlug('Security Checks')).toBe('Security-Checks');
  expect(checkSlug('test (22, ubuntu)')).toBe('test-(22-ubuntu)');
});
