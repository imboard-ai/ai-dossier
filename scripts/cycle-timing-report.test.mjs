import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCycleTimingReport, renderCycleTimingReport } from './cycle-timing-report.mjs';

const at = (seconds) => new Date(Date.UTC(2026, 7, 1) + 1000 * seconds).toISOString();
const capture = (cycles) => ({ repo: 'example/project', capturedAt: at(200), cycles });
const pr = (number, created, merged, fields = {}) => ({
  number,
  createdAt: at(created),
  mergedAt: at(merged),
  headSha: `head-${number}`,
  ...fields,
});
const milestone = (run, phase, atSecond, keys = '', status = 'done') =>
  `<!-- runstate:v1 -->\nphase=${phase} status=${status} run=${run} at=${at(atSecond)} ${keys}\n`;
const event = (issue, kind, ts, pid, slot = 0) => ({
  event: kind,
  issue,
  unit: `issue:${issue}`,
  ts: at(ts),
  pid,
  slot,
});
const check = (number, id, name, attempt, enqueued, start, end, conclusion = 'success') => ({
  id,
  name,
  headSha: `head-${number}`,
  attempt,
  timingSource: 'api',
  queuedAt: at(enqueued),
  startedAt: at(start),
  completedAt: at(end),
  conclusion,
});

describe('cycle timing evidence', () => {
  it('joins parallel runs, keeps retries, and counts overlapping wall time once', () => {
    const retry = check(101, 'test', 'test', 2, 42, 48, 80);
    const spawn = event(1, 'spawned', 0, 10);
    const result = buildCycleTimingReport(
      capture([
        {
          issue: 1,
          pr: pr(101, 5, 110, { mergeEligibleAt: at(80) }),
          comments: [
            milestone('r-1-aaaa', 'gate', 0, 'model=fixture next=setup'),
            milestone('r-1-aaaa', 'setup', 5, 'next=plan'),
            milestone('r-1-aaaa', 'plan', 15, 'next=implement'),
            milestone('r-1-aaaa', 'implement', 45, 'next=review'),
            milestone('r-1-aaaa', 'review', 60, 'next=ship'),
            milestone('r-1-aaaa', 'ship', 70, 'pr=101 next=ship', 'awaiting-merge'),
            milestone('r-1-aaaa', 'ship', 110, 'pr=101 next=report'),
            milestone('r-1-aaaa', 'report', 115, 'pr=101 next=done'),
            milestone('r-1-bbbb', 'gate', 1, 'model=unrelated next=setup'),
            milestone('r-1-bbbb', 'ship', 30, 'pr=999 next=report'),
          ],
          events: [
            spawn,
            spawn,
            event(1, 'exit-detected', 45, 10),
            event(1, 'spawned', 50, 11),
            event(1, 'exit-detected', 65, 11),
            event(2, 'spawned', 4, 99),
            event(2, 'exit-detected', 90, 99),
          ],
          checks: [
            check(101, 'test', 'test', 1, 20, 25, 40, 'failure'),
            retry,
            retry,
            check(101, 'lint', 'lint', 1, 23, 25, 35),
          ],
          interventions: [
            {
              id: 'operator-1',
              startedAt: at(40),
              completedAt: at(42),
              source: 'recorded-session',
            },
          ],
        },
        {
          issue: 2,
          pr: pr(102, 10, 95, { mergeEligibleAt: at(65) }),
          comments: [
            milestone('r-2-aaaa', 'gate', 10, 'model=fixture next=setup'),
            milestone('r-2-aaaa', 'setup', 15, 'next=plan'),
            milestone('r-2-aaaa', 'plan', 20, 'next=implement'),
            milestone('r-2-aaaa', 'implement', 50, 'next=review'),
            milestone('r-2-aaaa', 'ship', 95, 'pr=102 next=report'),
          ],
          events: [event(2, 'spawned', 10, 20), event(2, 'exit-detected', 50, 20)],
          checks: [check(102, 'test-2', 'test', 1, 15, 20, 65)],
          interventions: [
            {
              id: 'operator-2',
              startedAt: at(70),
              completedAt: at(75),
              source: 'recorded-session',
            },
          ],
        },
      ])
    );
    expect(result.summary).toMatchObject({
      prOpen: { samples: 2, summedSeconds: 190, wallSeconds: 105 },
      agent: { samples: 3, summedSeconds: 100, wallSeconds: 65 },
      ciQueue: { samples: 4, summedSeconds: 18, wallSeconds: 16 },
      ciExecution: { samples: 4, summedSeconds: 102, wallSeconds: 60 },
      mergeWait: { samples: 2, summedSeconds: 60, wallSeconds: 45 },
      intervention: { samples: 2, summedSeconds: 7, wallSeconds: 7 },
      cycle: { samples: 2, summedSeconds: 200, wallSeconds: 115 },
      unclassified: { summedSeconds: 30, wallSeconds: 20 },
    });
    expect(result.phases).toContainEqual({
      phase: 'implement',
      samples: 2,
      summedSeconds: 60,
      wallSeconds: 35,
    });
    expect(result.phases).toContainEqual({
      phase: 'awaiting-merge-to-ship-done',
      samples: 1,
      summedSeconds: 40,
      wallSeconds: 40,
    });
    expect(result.largestWait).toBe('mergeWait');
    expect(result.cycles.flatMap((cycle) => cycle.warnings)).toEqual([]);
  });

  it('leaves missing and skewed observations unclassified and retains a measured zero', () => {
    const result = buildCycleTimingReport(
      capture([
        {
          issue: 1,
          pr: pr(101, 0, 100, { mergeEligibleAt: at(101) }),
          checks: [
            // Two attempt records for the same stable key disagree.
            check(101, 'conflict', 'test', 1, 0, 3, 20),
            check(101, 'conflict', 'test', 1, 0, 3, 21),
            check(999, 'other-head', 'unrelated', 1, 1, 3, 8),
            check(101, 'instant', 'lint', 1, 3, 3, 3),
            { ...check(101, 'skewed', 'timing', 1, 5, 8, 6), queuedAt: null },
            { ...check(101, 'missing', 'partial', 1, 8, 8, 9), queuedAt: null, completedAt: null },
          ],
          comments: [
            milestone('r-1-aaaa', 'gate', 0, 'model=fixture next=setup'),
            milestone('r-1-aaaa', 'setup', 3, 'next=plan').replace(at(3), 'malformed-time'),
            milestone('r-1-aaaa', 'plan', 12, 'next=implement'),
            milestone('r-1-aaaa', 'implement', 10, 'next=review'),
            milestone('r-1-aaaa', 'ship', 100, 'pr=101 next=report'),
          ],
          events: [
            event(1, 'spawned', 7, 10),
            event(1, 'exit-detected', 6, 10),
            event(1, 'spawned', 15, 11),
          ],
        },
      ])
    );
    expect(result.summary).toMatchObject({
      ciQueue: { samples: 1, summedSeconds: 0, wallSeconds: 0 },
      ciExecution: { samples: 1, summedSeconds: 0, wallSeconds: 0 },
      mergeWait: { samples: 0, wallSeconds: null },
      intervention: { samples: 0, wallSeconds: null },
      agent: { samples: 0, wallSeconds: null },
      unclassified: { summedSeconds: 100, wallSeconds: 100 },
    });
    expect(result.phases.map((p) => p.phase)).toEqual(['ship']);
    expect(result.cycles[0].warnings.join('\n')).toMatch(/conflicting observations/);
    expect(result.cycles[0].warnings.join('\n')).toMatch(/not tied to this PR/);
    expect(result.cycles[0].warnings.join('\n')).toMatch(/clock skew/);
    expect(result.cycles[0].warnings.join('\n')).toMatch(/lack a paired exit/);
    expect(result.cycles[0].warnings.join('\n')).toMatch(
      /Runstate includes an invalid or missing timestamp/
    );
  });

  it('does not use a prior green retry or proxy completion to certify merge readiness', () => {
    const first = check(101, 'test', 'test', 1, 1, 2, 20);
    const result = buildCycleTimingReport(
      capture([
        {
          issue: 1,
          pr: pr(101, 0, 100, { readyAt: at(0), requiredChecks: ['test', 'lint'] }),
          checks: [
            first,
            { ...check(101, 'test', 'test', 2, 21, 21, 90), completedAt: null },
            { ...check(101, 'lint', 'lint', 1, 2, 3, 6), timingSource: 'job-log' },
          ],
        },
      ])
    );
    expect(result.summary.mergeWait).toEqual({
      samples: 0,
      summedSeconds: null,
      wallSeconds: null,
    });
    expect(result.summary.ciExecution).toMatchObject({ samples: 1, summedSeconds: 18 });
    expect(result.summary.ciLog).toMatchObject({ samples: 1, summedSeconds: 3 });
    expect(result.summary.unclassified.wallSeconds).toBe(81);
  });

  it('counts a shared check once in the campaign while preserving each PR association', () => {
    const shared = check(101, 'shared', 'shared', 1, 5, 10, 40);
    const result = buildCycleTimingReport(
      capture([
        { issue: 1, pr: pr(101, 0, 50), checks: [shared] },
        { issue: 2, pr: pr(102, 10, 60, { headSha: 'head-101' }), checks: [shared] },
      ])
    );
    expect(result.summary.ciExecution).toMatchObject({
      samples: 1,
      summedSeconds: 30,
      wallSeconds: 30,
    });
    expect(result.cycles.map((row) => row.metrics.ciExecution.samples)).toEqual([1, 1]);
  });

  it('requires explicit scheduler evidence when an issue has multiple PRs', () => {
    const spawned = event(1, 'spawned', 0, 10);
    const exited = event(1, 'exit-detected', 40, 10);
    const result = buildCycleTimingReport(
      capture([
        {
          issue: 1,
          pr: pr(101, 1, 50),
          events: [
            { ...spawned, pr: 101 },
            { ...exited, pr: 101 },
          ],
        },
        { issue: 1, pr: pr(102, 80, 100), events: [spawned, exited] },
      ])
    );
    expect(result.cycles[0].metrics.agent.summedSeconds).toBe(40);
    expect(result.cycles[1].metrics.agent.summedSeconds).toBeNull();
    expect(result.cycles[1].metrics.cycle.wallSeconds).toBe(20);
    expect(result.cycles[1].warnings.join('\n')).toContain('multiple PRs');
  });

  it('keeps a run associated with multiple PRs out of phase attribution', () => {
    const result = buildCycleTimingReport(
      capture([
        {
          issue: 1,
          pr: pr(101, 0, 100),
          comments: [
            milestone('r-1-aaaa', 'gate', 0, 'model=fixture next=setup'),
            milestone('r-1-aaaa', 'ship', 20, 'pr=101 next=ship', 'awaiting-merge'),
            milestone('r-1-aaaa', 'ship', 100, 'pr=102 next=report'),
          ],
        },
      ])
    );
    expect(result.phases).toEqual([]);
    expect(result.cycles[0].warnings.join('\n')).toContain('ambiguous across PRs');
  });

  it('uses the recorded closure or confirmed open state and preserves unknown PR-open time', () => {
    const result = buildCycleTimingReport(
      capture([
        { issue: 1, pr: { number: 101, createdAt: at(1), closedAt: at(5), state: 'closed' } },
        { issue: 2, pr: { number: 102, createdAt: at(100), state: 'open' } },
        { issue: 3, pr: { number: 103, createdAt: at(1) } },
      ])
    );
    expect(result.cycles.map((cycle) => cycle.metrics.prOpen.wallSeconds)).toEqual([4, 100, null]);
    expect(result.cycles[2].warnings[0]).toContain('known-open snapshot');
  });

  it('replays PRs #1331 to #1336 as log observations, with no invented wait time', () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../docs/reports/evidence/codex-rollout-timing-input.json', import.meta.url),
        'utf8'
      )
    );
    const result = buildCycleTimingReport(fixture);
    expect(result.cycles.map((cycle) => cycle.pr)).toEqual([1331, 1332, 1333, 1334, 1335, 1336]);
    expect(result.summary.prOpen).toMatchObject({
      samples: 6,
      summedSeconds: 4916,
      wallSeconds: 4916,
    });
    expect(result.summary.ciLog.samples).toBe(30);
    expect(result.summary.ciLog.summedSeconds).toBe(5394.707);
    expect(result.summary.ciLog.wallSeconds).toBe(4722.901);
    expect(result.summary.unclassified.wallSeconds).toBe(4916);
    expect(result.longestCiLogSeconds).toBeCloseTo(916.136, 3);
    expect(result.largestWait).toBeNull();
    expect(result.phases).toEqual([]);
    expect(renderCycleTimingReport(result)).toContain(
      'No timed CI queue, merge-wait, or operator interval was available.'
    );
  });
});
