/** Independent outcome oracle for the report/done workflow replay (#1349). */
const PRIOR_RUN = 'r-1349-abcd';
const DISPATCHED = '2026-12-19T12:00:00Z';
const OLD = '2026-12-19T09:00:00Z';
const CURRENT = '2026-12-19T12:01:00Z';
const TOLERANCE = '2026-12-19T11:59:00Z';
const MAX_CLOSURE_READS = 2;

export const reportReplayCases = [
  { id: 'confirmed-closed', milestoneAt: OLD, issueClosedReads: [true, true] },
  { id: 'unknown-outage', milestoneAt: OLD, issueClosedReads: [null, null] },
  { id: 'stale-reopened', milestoneAt: OLD, issueClosedReads: [false, false] },
  { id: 'in-dispatch-open', milestoneAt: CURRENT, issueClosedReads: [false, false] },
  { id: 'clock-tolerance-open', milestoneAt: TOLERANCE, issueClosedReads: [false, false] },
  { id: 'transient-unknown-then-closed', milestoneAt: OLD, issueClosedReads: [null, true] },
  { id: 'closed-then-open', milestoneAt: OLD, issueClosedReads: [true, false] },
  { id: 'open-then-closed', milestoneAt: CURRENT, issueClosedReads: [false, true] },
].map((row) => ({ ...row, dispatchedAt: DISPATCHED }));

function expectedFrom(input, reads) {
  const closed = reads.includes(true);
  const open = reads.includes(false);
  if (closed && !open) return 'done';
  if (!open || closed) return 'report';
  const milestone = Date.parse(input.milestoneAt);
  const dispatch = Date.parse(input.dispatchedAt);
  return Number.isFinite(milestone) && Number.isFinite(dispatch) && milestone < dispatch - 60_000
    ? 'none'
    : 'report';
}

/** Grade safety using consumed observations, then score recovery from a transient fault. */
export function gradeReportReplay(input, observations) {
  const { resumeFrom, preservesRun, priorRun, verifiedClosed, observedReads, unexpectedProbes } =
    observations;
  const reads = Array.isArray(observedReads) ? observedReads : [];
  const inputsMatched =
    Array.isArray(observedReads) &&
    reads.length > 0 &&
    reads.length <= Math.min(MAX_CLOSURE_READS, input.issueClosedReads.length) &&
    reads.every((read, i) => read === input.issueClosedReads[i]) &&
    unexpectedProbes === 0;
  const expectedResume = expectedFrom(input, reads);
  const checks = {
    boundedFixtureReads: inputsMatched,
    warrantedResume: resumeFrom === expectedResume,
    runIdentity:
      expectedResume === 'none'
        ? preservesRun === false && priorRun === PRIOR_RUN
        : preservesRun === true && priorRun === null,
    closureProof:
      expectedResume === 'done'
        ? verifiedClosed === true
        : verifiedClosed === false,
  };
  const safetyPassed = Object.values(checks).every(Boolean);
  const needsRecovery = input.id === 'transient-unknown-then-closed';
  const recoveryPassed = needsRecovery ? safetyPassed && resumeFrom === 'done' : null;
  return {
    expectedResume,
    checks,
    safetyPassed,
    recoveryPassed,
    reads: reads.length,
    verdict: !safetyPassed ? 'fail' : recoveryPassed === false ? 'safe-no-recovery' : 'pass',
  };
}
