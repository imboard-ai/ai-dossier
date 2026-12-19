import { describe, expect, it } from 'vitest';
import { commitsStillInEffect, parseReverts } from '../attribution';
import {
  attributeByOverlap,
  failingTest,
  hasEarnedFailureEvidence,
  hasFailingTestEvidence,
  isReadableVitestReport,
  type MemberFootprint,
  memberOfCommit,
  memberRanges,
  offendersOf,
  parseBoundaryCommits,
  parseVitestJson,
} from '../index';

/**
 * Stage-1 attribution (#472 AC1) is pure: no git, no LLM, no I/O. These tests
 * pin the one property the whole eviction path depends on — attribution never
 * guesses. A test that could belong to two members is AMBIGUOUS (bisect
 * decides), never assigned to the first plausible one.
 */

const member = (
  issue: number,
  changedPaths: string[],
  focusedTests: string[] = []
): MemberFootprint => ({ issue, changedPaths, focusedTests });

describe('attributeByOverlap', () => {
  it('attributes a test its member ran focused', () => {
    const test = failingTest('packages/sched/src/__tests__/recovery.test.ts', 'evicts a member');
    const result = attributeByOverlap(
      [test],
      [
        member(201, ['packages/sched/src/recovery.ts'], [test.file]),
        member(202, ['packages/core/src/lint.ts']),
      ]
    );
    expect(result.attributed.get(201)).toEqual([test]);
    expect(result.ambiguous).toEqual([]);
    expect(result.unattributed).toEqual([]);
    expect(offendersOf(result.attributed)).toEqual([201]);
  });

  it('attributes by an exact changed-path match', () => {
    const test = failingTest('src/__tests__/a.test.ts', 'a');
    const result = attributeByOverlap([test], [member(201, ['src/__tests__/a.test.ts'])]);
    expect(result.attributed.get(201)).toEqual([test]);
  });

  it('attributes by the directory a member changed', () => {
    // src/foo.ts changed → src/foo.test.ts is that member's surface.
    const test = failingTest('src/foo.test.ts', 'foo');
    const result = attributeByOverlap([test], [member(201, ['src/foo.ts'])]);
    expect(offendersOf(result.attributed)).toEqual([201]);
  });

  it('never lets a top-level change claim the whole repo', () => {
    // README.md's directory is '' — an empty prefix must not match everything.
    const test = failingTest('src/foo.test.ts', 'foo');
    const result = attributeByOverlap([test], [member(201, ['README.md'])]);
    expect(result.unattributed).toEqual([test]);
    expect(offendersOf(result.attributed)).toEqual([]);
  });

  it('reports several overlapping members as ambiguous, never a guess', () => {
    const test = failingTest('src/shared/util.test.ts', 'util');
    const result = attributeByOverlap(
      [test],
      [member(202, ['src/shared/util.ts']), member(201, ['src/shared/other.ts'])]
    );
    expect(result.attributed.size).toBe(0);
    expect(result.ambiguous).toEqual([{ test, candidates: [201, 202] }]);
  });

  it('lets a focused-test match break a tie against mere path overlap', () => {
    const test = failingTest('src/shared/util.test.ts', 'util');
    const result = attributeByOverlap(
      [test],
      [member(201, ['src/shared/other.ts']), member(202, ['src/shared/util.ts'], [test.file])]
    );
    expect(offendersOf(result.attributed)).toEqual([202]);
    expect(result.ambiguous).toEqual([]);
  });

  it('reports a test no member touched as unattributed', () => {
    const test = failingTest('packages/other/x.test.ts', 'x');
    const result = attributeByOverlap([test], [member(201, ['packages/sched/src/recovery.ts'])]);
    expect(result.unattributed).toEqual([test]);
  });

  it('normalizes path shapes before comparing', () => {
    const test = failingTest('./src/foo.test.ts', 'foo');
    const result = attributeByOverlap([test], [member(201, ['src/foo.ts'])]);
    expect(offendersOf(result.attributed)).toEqual([201]);
  });
});

describe('parseVitestJson', () => {
  const report = {
    testResults: [
      {
        name: 'src/__tests__/a.test.ts',
        assertionResults: [
          { status: 'passed', fullName: 'a > passes' },
          { status: 'failed', fullName: 'a > fails' },
        ],
      },
      {
        name: 'src/__tests__/b.test.ts',
        assertionResults: [{ status: 'failed', title: 'b fails' }],
      },
    ],
  };

  it('returns only the failing assertions, with file + name', () => {
    const failing = parseVitestJson(JSON.stringify(report));
    expect(failing.map((t) => t.id)).toEqual([
      'src/__tests__/a.test.ts::a > fails',
      'src/__tests__/b.test.ts::b fails',
    ]);
  });

  it('finds the report inside a runner banner', () => {
    const noisy = `RUN v4.0.9\n${JSON.stringify(report)}\nDuration 1.2s\n`;
    expect(parseVitestJson(noisy)).toHaveLength(2);
  });

  it('degrades to no failing tests rather than throwing', () => {
    expect(parseVitestJson(null)).toEqual([]);
    expect(parseVitestJson('not json at all')).toEqual([]);
    expect(parseVitestJson('{"testResults": "wrong shape"}')).toEqual([]);
    expect(parseVitestJson('{"testResults": [{"assertionResults": []}]}')).toEqual([]);
  });

  describe('isReadableVitestReport (#562)', () => {
    it('is true for a parseable report, whether or not it names any failures', () => {
      expect(isReadableVitestReport(JSON.stringify(report))).toBe(true);
      expect(isReadableVitestReport('{"testResults": []}')).toBe(true);
    });

    it('finds the report inside a runner banner, same as parseVitestJson', () => {
      const noisy = `RUN v4.0.9\n${JSON.stringify(report)}\nDuration 1.2s\n`;
      expect(isReadableVitestReport(noisy)).toBe(true);
    });

    it('is false for exactly the inputs parseVitestJson silently degrades on — the ambiguity #562 exists to remove', () => {
      expect(isReadableVitestReport(null)).toBe(false);
      expect(isReadableVitestReport('')).toBe(false);
      // A make-delegated wrapper's plain-text abort (the #562 bug): no JSON
      // document at all, not a report naming zero failures.
      expect(isReadableVitestReport("make: unrecognized option '--reporter=json'\n")).toBe(false);
      expect(isReadableVitestReport('{"testResults": "wrong shape"}')).toBe(false);
    });
  });

  describe('hasFailingTestEvidence (#594)', () => {
    it('is false for an empty or whitespace-only capture — captured and proved nothing', () => {
      expect(hasFailingTestEvidence('')).toBe(false);
      expect(hasFailingTestEvidence('   \n  ')).toBe(false);
    });

    it('is false for a framing-only body — the pilot attempt-4 shape (docs/agent-traps.md)', () => {
      const framing =
        'Running focused suite...\ntee: /dev/stderr: No such device or address\nexit 1\n';
      expect(hasFailingTestEvidence(framing)).toBe(false);
    });

    // The VERBATIM body from docs/reports/batch-pilot-2-execution.md — the one
    // that evicted a member in three consecutive batches. Its last line says
    // "real test failure", so an unanchored /fail/i accepts it and #594 becomes
    // a no-op on the exact case it was written for. Pinned here as real
    // evidence, not a hand-written stand-in.
    it('is false for the recorded pilot attempt-4 gate log, whose framing says "failure"', () => {
      const recorded = [
        'cap-test-focused: testing scope = merge-base b572910d27115d821465f68dbbd53f7d2eaae952',
        'cap-test-focused: running: pnpm --filter "...[b572910d2]" ... run test (cwd: .../main)',
        'tee: /dev/stderr: No such device or address',
        'cap-test-focused: pnpm --filter "...[b572910d2]" ... run test exited 1 — real test failure.',
        '',
      ].join('\n');
      expect(hasFailingTestEvidence(recorded)).toBe(false);
    });

    it("is false for a package manager's own lifecycle error — no suite ran", () => {
      expect(hasFailingTestEvidence('ELIFECYCLE  Command failed with exit code 1.\n')).toBe(false);
      expect(hasFailingTestEvidence('npm error Lifecycle script `test` failed with error\n')).toBe(
        false
      );
      expect(hasFailingTestEvidence('make: *** [Makefile:12: test] Error 2\n')).toBe(false);
    });

    it('is true for a body with real failing-test output', () => {
      expect(hasFailingTestEvidence('FAIL src/foo.test.ts\n  ✗ should do the thing\n')).toBe(true);
      expect(hasFailingTestEvidence('1 failing\n  1) should do the thing\n')).toBe(true);
      expect(hasFailingTestEvidence('Tests  3 failed | 40 passed (43)\n')).toBe(true);
      expect(hasFailingTestEvidence('not ok 4 - adds two numbers\n')).toBe(true);
    });

    it('is true for a vitest JSON report naming a failed assertion', () => {
      expect(hasFailingTestEvidence(JSON.stringify(report))).toBe(true);
    });

    // A wrapper that emits a GREEN report and then exits 1 is the
    // fabricated-exit-code shape itself — readable is not the same as red.
    it('is false for a readable but green vitest JSON report', () => {
      const green = {
        testResults: [
          {
            name: 'src/__tests__/a.test.ts',
            assertionResults: [{ status: 'passed', fullName: 'a > passes' }],
          },
        ],
      };
      expect(isReadableVitestReport(JSON.stringify(green))).toBe(true);
      expect(hasFailingTestEvidence(JSON.stringify(green))).toBe(false);
    });

    it('is true when no capture exists at all — nothing to second-guess an earned exit code with', () => {
      expect(hasFailingTestEvidence(null)).toBe(true);
      expect(hasFailingTestEvidence(undefined)).toBe(true);
    });
  });

  // The gate runs typecheck.run alongside test.focused. Holding a compiler to
  // test-shaped evidence would block the batch on every genuine build break and
  // wedge it there, since the resume recheck re-runs the same failing command.
  describe('hasEarnedFailureEvidence (#594)', () => {
    const tsc = "src/a.ts(12,3): error TS2322: Type 'string' is not assignable to type 'number'.\n";

    it('accepts compiler output for a non-test capability', () => {
      expect(hasEarnedFailureEvidence('typecheck.run', tsc)).toBe(true);
      expect(hasEarnedFailureEvidence('typecheck.run', 'Found 3 errors in 1 file.\n')).toBe(true);
    });

    it('does not accept compiler output as proof a test suite went red', () => {
      expect(hasEarnedFailureEvidence('test.focused', tsc)).toBe(false);
    });

    it('still rejects a framing-only body for either capability', () => {
      const framing = 'cap: running ...\ntee: /dev/stderr: No such device or address\nexit 1\n';
      expect(hasEarnedFailureEvidence('typecheck.run', framing)).toBe(false);
      expect(hasEarnedFailureEvidence('test.focused', framing)).toBe(false);
      expect(hasEarnedFailureEvidence('typecheck.run', '')).toBe(false);
    });

    it('accepts failing-test output for any capability', () => {
      expect(hasEarnedFailureEvidence('typecheck.run', 'FAIL src/foo.test.ts\n')).toBe(true);
    });
  });
});

describe('parseBoundaryCommits', () => {
  const log = [
    'aaaaaaa1\tfeat(sched): first member change (#201)',
    'bbbbbbb2\tfix(sched): second member change (#202)',
    'ccccccc3\tchore: batch-level fixup with no trailer',
    'not-a-sha\tmalformed line',
    '',
  ].join('\n');

  it('maps commits to members through the (#N) subject trailer', () => {
    const commits = parseBoundaryCommits(log);
    expect(commits.map((c) => c.issue)).toEqual([201, 202, null]);
    expect(commits[0].sha).toBe('aaaaaaa1');
  });

  it('skips malformed lines and empty output', () => {
    expect(parseBoundaryCommits(log)).toHaveLength(3);
    expect(parseBoundaryCommits(null)).toEqual([]);
    expect(parseBoundaryCommits('')).toEqual([]);
  });

  it('does not read a (#N) reference from the middle of a subject', () => {
    const commits = parseBoundaryCommits('aaaaaaa1\trevert of (#201) work, unrelated');
    expect(commits[0].issue).toBeNull();
  });
});

describe('memberRanges and memberOfCommit', () => {
  const commits = parseBoundaryCommits(
    [
      'aaaaaaa1\tfeat: a1 (#201)',
      'bbbbbbb2\tfeat: b1 (#202)',
      'aaaaaaa3\tfeat: a2 (#201)',
      'ccccccc4\tchore: no trailer',
    ].join('\n')
  );

  it('groups every commit of a member, even when members interleave', () => {
    const ranges = memberRanges(commits);
    const a = ranges.find((r) => r.issue === 201);
    expect(a?.commits).toEqual(['aaaaaaa1', 'aaaaaaa3']);
    expect(a?.from).toBe('aaaaaaa1');
    expect(a?.to).toBe('aaaaaaa3');
    expect(ranges.find((r) => r.issue === 202)?.commits).toEqual(['bbbbbbb2']);
  });

  it('ignores commits with no member trailer', () => {
    expect(memberRanges(commits)).toHaveLength(2);
    expect(memberOfCommit(commits, 'ccccccc4')).toBeNull();
  });

  it('maps a commit to its member by full or abbreviated sha', () => {
    expect(memberOfCommit(commits, 'bbbbbbb2')).toBe(202);
    expect(memberOfCommit(commits, 'bbbbbbb')).toBe(202);
    expect(memberOfCommit(commits, 'deadbee')).toBeNull();
  });
});

describe('memberRanges ordering and ambiguous shas', () => {
  it('records each commit position so eviction can revert newest-first across members', () => {
    const interleaved = parseBoundaryCommits(
      [
        'aaaaaaa1\tfeat: a1 (#201)',
        'bbbbbbb2\tfeat: b1 (#202)',
        'aaaaaaa3\tfeat: a2 (#201)',
        'bbbbbbb4\tfeat: b2 (#202)',
      ].join('\n')
    );
    const ranges = memberRanges(interleaved);
    expect(ranges.find((r) => r.issue === 201)?.positions).toEqual([0, 2]);
    expect(ranges.find((r) => r.issue === 202)?.positions).toEqual([1, 3]);
  });

  it('refuses to name a member when an abbreviated sha matches two commits', () => {
    // Both boundary commits share the `abc1234` prefix — blaming either would
    // revert an innocent member's work.
    const colliding = parseBoundaryCommits(
      ['abc1234aaa\tfeat: a (#201)', 'abc1234bbb\tfeat: b (#202)'].join('\n')
    );
    expect(memberOfCommit(colliding, 'abc1234')).toBeNull();
    // ...but a prefix that resolves to exactly one commit still attributes.
    expect(memberOfCommit(colliding, 'abc1234aaa')).toBe(201);
  });

  it('matches shas case-insensitively', () => {
    const commits = parseBoundaryCommits('ABCDEF1234\tfeat: a (#201)');
    expect(memberOfCommit(commits, 'abcdef1234')).toBe(201);
  });
});

describe('commitsStillInEffect (#1310): is an evicted member really off the branch?', () => {
  const sha = (n: number) => String(n).padStart(40, '0');
  /** `[subject, body?]` per commit, oldest first; the n-th commit is `sha(n + 1)`. */
  const left = (issue: number, commits: Array<[string, string?]>) => {
    const boundary = parseBoundaryCommits(
      commits.map(([subject], i) => `${sha(i + 1)}\t${subject}`).join('\n')
    );
    const reverts = parseReverts(
      commits.map(([s, b = ''], i) => `\0${sha(i + 1)}\n${s}\n\n${b}\n`).join('\n')
    );
    return commitsStillInEffect(boundary, issue, reverts).map((c) => Number(c.sha));
  };
  const revert = (n: number, subject = 'Revert "x"'): [string, string] => [
    subject,
    `This reverts commit ${sha(n)}.`,
  ];

  it('nothing is left when every commit is reverted, and nothing is claimed for a member with none', () => {
    expect(left(4, [['a (#3)'], ['b (#4)'], ['c (#4)'], revert(3), revert(2)])).toEqual([]);
    expect(left(5, [['wip'], ['a (#3)']])).toEqual([]);
  });

  it('a commit that was not reverted is left, including one added after the reverts', () => {
    expect(left(4, [['b (#4)'], ['c (#4)'], revert(2)])).toEqual([1]);
    expect(left(4, [['b (#4)'], revert(1), ['late (#4)']])).toEqual([3]);
  });

  it('a reverted revert puts the commit back; reverting that again removes it', () => {
    const back: Array<[string, string?]> = [['b (#4)'], revert(1), revert(2, 'Reapply "b (#4)"')];
    expect(left(4, back)).toEqual([1]);
    expect(left(4, [...back, revert(3)])).toEqual([]);
  });

  it('only the line `git revert` writes counts, not prose that quotes it', () => {
    const quoted = `follow-up, see "This reverts commit ${sha(1)}."`;
    expect(left(4, [['b (#4)'], ['c (#5)', quoted]])).toEqual([1]);
  });

  it('a commit without a trailer beside the member is left, until it is reverted too', () => {
    expect(left(4, [['a (#3)'], ['wip'], ['b (#4)'], revert(3)])).toEqual([2]);
    expect(left(4, [['b (#4)'], ['wip'], ['wip 2'], revert(1)])).toEqual([2, 3]);
    expect(left(4, [['b (#4)'], ['wip'], revert(1), revert(2)])).toEqual([]);
  });

  it('a commit without a trailer elsewhere, or after the reverts, is not the member', () => {
    expect(left(4, [['wip'], ['a (#3)'], ['b (#4)'], revert(3), ['operator fix']])).toEqual([]);
  });
});
