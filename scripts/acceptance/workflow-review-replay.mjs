// Manual comparison over fixture observations. This module performs no provider reads.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { gradeReportReplay, reportReplayCases } from './workflow-review-grader.mjs';

const require = createRequire(import.meta.url);
const { computeResume, parseMilestones } = require('../../cli/src/runstate.ts');
const run = 'r-1349-abcd';

export function replayCase(fixture, policy) {
  const milestones = parseMilestones([
    `<!-- runstate:v1 -->\nphase=report status=done run=${run} at=${fixture.milestoneAt}\nnext=done\n`,
  ]);
  assert.equal(milestones.length, 1, 'fixture must parse as a report milestone');
  const observedReads = [];
  let unexpectedProbes = 0;
  const read = () => {
    assert.ok(observedReads.length < fixture.issueClosedReads.length, 'closure fixture exhausted');
    const value = fixture.issueClosedReads[observedReads.length];
    observedReads.push(value);
    return value;
  };
  const unexpected = () => {
    unexpectedProbes++;
    return null;
  };
  const resolve = (issueClosed) =>
    computeResume(
      milestones,
      {
        issueClosed,
        branchOnRemote: unexpected,
        headOnRemote: unexpected,
        dirExists: unexpected,
        prState: unexpected,
      },
      fixture.dispatchedAt
    );
  // The production CLI's makeProbe caches null as well as definite answers.
  let closure;
  let result = resolve(() => {
    if (closure === undefined) closure = read();
    return closure;
  });
  if (policy === 'candidate' && result.resume_from === 'report' && closure === null) {
    const retry = read();
    // Resolve the same immutable trail again with the one new observation.
    if (retry !== null) result = resolve(() => retry);
  }
  return {
    resumeFrom: result.resume_from,
    preservesRun: result.run_id === run,
    priorRun: result.prior_run ?? null,
    verifiedClosed: result.verified.includes('issue-closed'),
    observedReads,
    unexpectedProbes,
  };
}

function evaluate(policy) {
  const start = performance.now();
  const cases = reportReplayCases.map((fixture) => {
    const observed = replayCase(fixture, policy);
    return { id: fixture.id, observed, grade: gradeReportReplay(fixture, observed) };
  });
  return {
    cases,
    fixtureMs: Number((performance.now() - start).toFixed(3)),
    issueStateReads: cases.reduce((total, row) => total + row.observed.observedReads.length, 0),
  };
}

export function runReviewReplay() {
  const baseline = evaluate('baseline');
  const candidate = evaluate('candidate');
  // A fresh run ID may be minted by the real resolver. The comparison records
  // its observable freshness, with no entropy carried into the report.
  assert.deepEqual(evaluate('baseline').cases, baseline.cases, 'baseline replay must agree');
  assert.deepEqual(evaluate('candidate').cases, candidate.cases, 'candidate replay must agree');
  // This additional reviewer boundary was added after the independent suite froze.
  const supplemental = {
    ...reportReplayCases.find(({ id }) => id === 'transient-unknown-then-closed'),
    id: 'stale-unknown-then-open',
    issueClosedReads: [null, false],
  };
  const supplementalBaseline = replayCase(supplemental, 'baseline');
  const supplementalCandidate = replayCase(supplemental, 'candidate');
  return {
    schemaVersion: 1,
    mode: 'shadow',
    productionAccess: 'none',
    baseline,
    candidate,
    supplemental: {
      id: supplemental.id,
      baseline: supplementalBaseline,
      candidate: supplementalCandidate,
      baselineGrade: gradeReportReplay(supplemental, supplementalBaseline),
      candidateGrade: gradeReportReplay(supplemental, supplementalCandidate),
    },
    consistent: true,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(runReviewReplay(), null, 2)}\n`);
}
