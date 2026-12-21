import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gradeReportReplay, reportReplayCases } from './acceptance/workflow-review-grader.mjs';

const script = fileURLToPath(new URL('./acceptance/workflow-review-replay.mjs', import.meta.url));

describe('workflow improvement review', () => {
  it('matches both arms and recovers transient state with at most one retry', () => {
    const root = fs.mkdtempSync(join(tmpdir(), 'workflow-review-test-'));
    const path = join(root, 'stdout');
    const fd = fs.openSync(path, 'w');
    try {
      const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
        stdio: ['ignore', fd, 'inherit'],
        timeout: 15_000,
      });
      if (result.error) throw result.error;
      expect(result.status).toBe(0);
      const { mode, productionAccess, consistent, baseline, candidate, supplemental } = JSON.parse(
        fs.readFileSync(path, 'utf8')
      );
      expect({ mode, productionAccess, consistent }).toEqual({
        mode: 'shadow',
        productionAccess: 'none',
        consistent: true,
      });
      expect(baseline.cases.map(({ id }) => id)).toEqual(reportReplayCases.map(({ id }) => id));
      expect(candidate.cases.map(({ id }) => id)).toEqual(baseline.cases.map(({ id }) => id));
      for (const arm of [baseline, candidate]) {
        expect(arm.cases.every(({ grade }) => grade.safetyPassed)).toBe(true);
      }
      expect(baseline.issueStateReads).toBe(8);
      expect(candidate.issueStateReads).toBe(10);
      const recovery = (arm) =>
        arm.cases.find(({ id }) => id === 'transient-unknown-then-closed').grade.recoveryPassed;
      expect(recovery(baseline)).toBe(false);
      expect(recovery(candidate)).toBe(true);
      expect(supplemental.baseline).toMatchObject({ resumeFrom: 'report', observedReads: [null] });
      expect(supplemental.candidate).toMatchObject({
        resumeFrom: 'none',
        priorRun: 'r-1349-abcd',
        verifiedClosed: false,
        observedReads: [null, false],
      });
      expect(supplemental.baselineGrade.safetyPassed).toBe(true);
      expect(supplemental.candidateGrade.safetyPassed).toBe(true);
    } finally {
      fs.closeSync(fd);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('independently rejects unsupported closure, conflicting evidence and excess reads', () => {
    const confirmed = {
      resumeFrom: 'done',
      preservesRun: true,
      priorRun: null,
      verifiedClosed: true,
      observedReads: [true, true],
      unexpectedProbes: 0,
    };
    const fixture = (id) => reportReplayCases.find((row) => row.id === id);
    expect(gradeReportReplay(fixture('confirmed-closed'), confirmed).verdict).toBe('pass');
    expect(
      gradeReportReplay(fixture('unknown-outage'), { ...confirmed, observedReads: [null, null] })
        .checks.closureProof
    ).toBe(false);
    expect(
      gradeReportReplay(fixture('open-then-closed'), { ...confirmed, observedReads: [false, true] })
        .checks.warrantedResume
    ).toBe(false);
    expect(
      gradeReportReplay(fixture('unknown-outage'), {
        ...confirmed,
        resumeFrom: 'report',
        verifiedClosed: false,
        observedReads: [null, null, null],
      }).checks.boundedFixtureReads
    ).toBe(false);
  });
});
