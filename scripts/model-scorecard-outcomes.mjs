/** Independently recorded release and consumer evidence for the model scorecard. */

const STAGES = ['merge', 'release', 'downstream'];
const STATUSES = ['verified', 'pending', 'failed', 'not-applicable', 'unverifiable'];
export const MERGE_SHA = /^(?:[a-f\d]{40}|[a-f\d]{64})$/;
const ARTIFACT_VERSION =
  /^(?:@[a-z\d._-]+\/)?[a-z\d._-]+@\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function exactTarget(value) {
  return (
    typeof value === 'string' &&
    (MERGE_SHA.test(value) || (value.length <= 200 && ARTIFACT_VERSION.test(value)))
  );
}

export function referenceIsSafe(value) {
  if (typeof value !== 'string' || !/^[a-z\d_./:@#%+-]{1,500}$/i.test(value)) return false;
  if (value.startsWith('https://')) {
    try {
      const url = new URL(value);
      return !!url.hostname && !url.username && !url.password && !url.search;
    } catch {
      return false;
    }
  }
  return (
    !value.startsWith('/') &&
    !value.includes(':') &&
    !value.includes('%') &&
    value
      .split('#', 1)[0]
      .split('/')
      .every((part) => part && part !== '..' && part !== '.')
  );
}

export function observationTime(value) {
  const ms = typeof value === 'string' && UTC_TIME.test(value) ? Date.parse(value) : NaN;
  const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  // Date.parse normalizes calendar overflow. Compare the supplied date too.
  return iso && iso.slice(0, 19) === value.slice(0, 19) ? iso : null;
}

function keyOf({ repo, issue, run }, mergeSha) {
  return JSON.stringify([repo.toLowerCase(), issue, run, mergeSha]);
}

function evidenceIdentity(entry, fail) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('shape');
  const { repo, issue, run, mergeSha } = entry;
  if (typeof repo !== 'string' || !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo)) fail('repo');
  if (!Number.isSafeInteger(issue) || issue < 1) fail('issue');
  if (typeof run !== 'string' || !new RegExp(`^r-${issue}-[a-z\\d-]{1,64}$`).test(run)) fail('run');
  if (typeof mergeSha !== 'string' || !MERGE_SHA.test(mergeSha)) fail('mergeSha');
  return { repo: repo.toLowerCase(), issue, run, mergeSha };
}

function records(values, label, read) {
  return values.map((entry, index) =>
    read(entry, (field) => {
      throw new Error(`Outcome evidence ${label} ${index + 1} has invalid ${field}.`);
    })
  );
}

/** Validate the complete input before it can supersede a prior snapshot. */
export function parseOutcomeEvidence(value) {
  if (!Array.isArray(value?.targets) || !Array.isArray(value.observations)) {
    throw new Error('Outcome evidence must have targets and observations arrays.');
  }
  const targets = new Map();
  records(value.targets, 'target', (entry, fail) => {
    const identity = evidenceIdentity(entry, fail);
    if (!exactTarget(entry.releaseTarget)) fail('releaseTarget');
    const key = keyOf(identity, identity.mergeSha);
    if (targets.has(key) && targets.get(key) !== entry.releaseTarget)
      fail('conflicting releaseTarget');
    targets.set(key, entry.releaseTarget);
  });
  const observations = records(value.observations, 'observation', (entry, fail) => {
    const identity = evidenceIdentity(entry, fail);
    const { stage, status, target, observedAt, proofRef } = entry;
    if (!STAGES.includes(stage)) fail('stage');
    if (!STATUSES.includes(status)) fail('status');
    if (
      !exactTarget(target) ||
      (stage === 'merge' && target !== identity.mergeSha) ||
      (stage === 'release' && status === 'not-applicable' && target !== identity.mergeSha)
    ) {
      fail('target');
    }
    const iso = observationTime(observedAt);
    if (!iso) fail('observedAt');
    if (!referenceIsSafe(proofRef)) fail('proofRef');
    return { ...identity, stage, status, target, observedAt: iso, proofRef };
  });
  return { targets, observations };
}

function unknown(reason) {
  return { status: 'unverifiable', reason };
}

function latest(rows, missingReason = 'no-evidence') {
  if (rows.length === 0) return unknown(missingReason);
  const latestAt = rows.reduce(
    (current, row) => (row.observedAt > current ? row.observedAt : current),
    ''
  );
  const candidates = rows.filter((row) => row.observedAt === latestAt);
  const [first] = candidates;
  if (
    candidates.some(
      (row) =>
        row.status !== first.status ||
        row.mergeSha !== first.mergeSha ||
        row.target !== first.target
    )
  ) {
    return { ...unknown('conflicting-observations'), observedAt: latestAt };
  }
  const proofRef = candidates.map((row) => row.proofRef).sort()[0];
  return {
    status: first.status,
    mergeSha: first.mergeSha,
    target: first.target,
    observedAt: latestAt,
    proofRef,
  };
}

function stagesOf(issue, observations, targets) {
  const merges = observations.filter((row) => row.stage === 'merge');
  const merge = issue.canonicalMergeConflict
    ? unknown('conflicting-canonical-merges')
    : latest(
        issue.canonicalMergeSha
          ? merges.filter((row) => row.mergeSha === issue.canonicalMergeSha)
          : merges,
        merges.length ? 'merge-sha-mismatch' : 'no-evidence'
      );
  const mergeSha = merge.mergeSha ?? issue.canonicalMergeSha;
  const expectedReleaseTarget = (mergeSha && targets.get(keyOf(issue, mergeSha))) || null;
  const proofFor = (stage) => {
    const rows = observations.filter((row) => row.stage === stage);
    if (rows.length === 0) return unknown('no-evidence');
    if (!mergeSha) return unknown('no-merge-sha');
    const sameMerge = rows.filter((row) => row.mergeSha === mergeSha);
    if (sameMerge.length === 0) return unknown('merge-sha-mismatch');
    if (!expectedReleaseTarget) return unknown('no-bound-release-target');
    return latest(
      sameMerge.filter((row) => row.target === expectedReleaseTarget),
      'release-target-mismatch'
    );
  };
  return {
    expectedReleaseTarget,
    stages: { merge, release: proofFor('release'), downstream: proofFor('downstream') },
  };
}

function summarize(issues) {
  const verified = issues.filter((issue) => issue.verified);
  const costs = verified.map((issue) => issue.knownCostUsd).filter((cost) => cost !== null);
  const knownCostUsd = costs.length ? costs.reduce((sum, cost) => sum + cost, 0) : null;
  const stages = Object.fromEntries(
    STAGES.map((stage) => {
      const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
      for (const issue of issues) counts[issue.stages[stage].status]++;
      return [stage, counts];
    })
  );
  return {
    scoredIssues: issues.length,
    deliveredIssues: issues.filter((issue) => issue.delivered).length,
    verifiedOutcomes: verified.length,
    knownCostUsd,
    knownCostPerVerifiedOutcomeUsd: knownCostUsd === null ? null : knownCostUsd / costs.length,
    costCoverage: {
      numerator: costs.length,
      denominator: verified.length,
      coverage: verified.length ? costs.length / verified.length : null,
    },
    stages,
  };
}

export function aggregateOutcomes(issueRows, { targets, observations }, asOf, repositories = []) {
  const byIssue = new Map();
  for (const observation of observations) {
    if (observation.observedAt > asOf) continue;
    const key = keyOf(observation);
    const rows = byIssue.get(key) ?? [];
    rows.push(observation);
    byIssue.set(key, rows);
  }
  const knownKeys = new Set();
  const issues = issueRows
    .map((row) => {
      const key = keyOf(row);
      knownKeys.add(key);
      const { expectedReleaseTarget, stages } = stagesOf(row, byIssue.get(key) ?? [], targets);
      const accepted = (stage) => stage.status === 'verified' || stage.status === 'not-applicable';
      const verified =
        stages.merge.status === 'verified' &&
        accepted(stages.release) &&
        accepted(stages.downstream);
      const knownCostUsd =
        verified && Number.isFinite(row.costUsd) && row.costUsd >= 0 ? row.costUsd : null;
      return {
        repo: row.repo,
        issue: row.issue,
        run: row.run,
        delivered: row.delivered,
        verified,
        knownCostUsd,
        expectedReleaseTarget,
        stages,
      };
    })
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.issue - b.issue);
  const repos = [...new Set([...repositories, ...issues.map((issue) => issue.repo)])].sort();
  return {
    asOf,
    unmatchedRuns: [...byIssue.keys()].filter((key) => !knownKeys.has(key)).length,
    total: summarize(issues),
    byRepo: repos.map((repo) => ({
      repo,
      ...summarize(issues.filter((issue) => issue.repo === repo)),
    })),
    issues,
  };
}
