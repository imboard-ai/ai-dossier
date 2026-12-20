#!/usr/bin/env node
/** Opt-in, local shadow evaluation of fixed post-release observation windows. */
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import {
  aggregateOutcomes,
  observationTime,
  parseOutcomeEvidence,
  referenceIsSafe,
} from './model-scorecard-outcomes.mjs';

const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
const ID = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const COMPARISONS = ['at-least', 'at-most'];

function valid(condition, label) {
  if (!condition) throw new Error(`Invalid ${label}.`);
}

function timestamp(value, label) {
  const iso = observationTime(value);
  valid(iso, label);
  return iso;
}

function shortText(value) {
  return typeof value === 'string' && value.trim().length > 0 && /^[^\p{Cc}]{1,300}$/u.test(value);
}

function measurement(value) {
  return Number.isFinite(value);
}

function passes(value, comparison, threshold) {
  return comparison === 'at-least' ? value >= threshold : value <= threshold;
}

function readPlan(plan, index) {
  const prefix = `plan ${index + 1}`;
  valid(typeof plan?.id === 'string' && ID.test(plan.id), `${prefix} id`);
  const { id, owner, hypothesis, kind } = plan;
  valid(shortText(owner) && shortText(hypothesis), `${prefix} owner or hypothesis`);
  valid(['downstream', 'metric', 'not-applicable'].includes(kind), `${prefix} kind`);
  if (kind === 'not-applicable') {
    valid(
      shortText(plan.reason) && referenceIsSafe(plan.proofRef),
      `${prefix} applicability proof`
    );
    return { id, owner, hypothesis, kind, reason: plan.reason, proofRef: plan.proofRef };
  }
  const { baseline, target, comparison, minimumObservations, guardrails, identity } = plan;
  valid(
    measurement(baseline) && measurement(target) && COMPARISONS.includes(comparison),
    `${prefix} baseline, target or comparison`
  );
  valid(passes(target, comparison, baseline), `${prefix} target direction`);
  if (kind === 'downstream') {
    valid(
      comparison === 'at-least' && baseline >= 0 && baseline <= 1 && target > 0 && target <= 1,
      `${prefix} downstream rates`
    );
  }
  valid(
    Number.isSafeInteger(minimumObservations) && minimumObservations > 0,
    `${prefix} minimumObservations`
  );
  valid(Array.isArray(guardrails), `${prefix} guardrails`);
  const names = new Set(['goal']);
  const limits = guardrails.map((entry) => {
    valid(
      typeof entry?.series === 'string' &&
        ID.test(entry.series) &&
        !names.has(entry.series) &&
        measurement(entry.threshold) &&
        COMPARISONS.includes(entry.comparison),
      `${prefix} guardrail`
    );
    names.add(entry.series);
    return { series: entry.series, threshold: entry.threshold, comparison: entry.comparison };
  });
  // Reuse the scorecard's identity and exact artifact validation.
  parseOutcomeEvidence({ targets: [identity], observations: [] });
  const { repo, issue, run, mergeSha, releaseTarget } = identity;
  const startsAt = timestamp(plan.window?.startsAt, `${prefix} window start`);
  const endsAt = timestamp(plan.window?.endsAt, `${prefix} window end`);
  valid(startsAt < endsAt, `${prefix} window order`);
  return {
    id,
    owner,
    hypothesis,
    kind,
    baseline,
    target,
    comparison,
    minimumObservations,
    guardrails: limits,
    identity: { repo: repo.toLowerCase(), issue, run, mergeSha, releaseTarget },
    window: { startsAt, endsAt },
  };
}

function readEvents(input, plans) {
  const byPlan = new Map(
    [...plans].map(([id]) => [id, { samples: new Map(), incidents: new Map() }])
  );
  for (const type of ['samples', 'incidents']) {
    for (const [index, row] of input[type].entries()) {
      const prefix = `${type} entry ${index + 1}`;
      const plan = plans.get(row?.pilotId);
      valid(plan && plan.kind !== 'not-applicable', `${prefix} pilotId`);
      const { id, proofRef } = row;
      valid(
        typeof id === 'string' && ID.test(id) && referenceIsSafe(proofRef),
        `${prefix} id or proofRef`
      );
      const occurredAt = timestamp(row.occurredAt, `${prefix} occurredAt`);
      const observedAt = timestamp(row.observedAt, `${prefix} observedAt`);
      valid(observedAt >= occurredAt, `${prefix} event order`);
      let fields;
      if (type === 'samples') {
        const { series, value } = row;
        valid(
          ((series === 'goal' && plan.kind === 'metric') ||
            plan.guardrails.some((g) => g.series === series)) &&
            measurement(value),
          `${prefix} series or value`
        );
        fields = { series, value };
      } else {
        valid(['reopened', 'regression', 'coverage'].includes(row.kind), `${prefix} kind`);
        fields = { kind: row.kind };
        if (row.kind === 'coverage') {
          fields.coveredFrom = timestamp(row.coveredFrom, `${prefix} coveredFrom`);
          valid(fields.coveredFrom <= occurredAt, `${prefix} coverage order`);
        }
      }
      const events = byPlan.get(plan.id)[type];
      const event = { id, ...fields, proofRef, occurredAt };
      const prior = events.get(id);
      valid(!prior || isDeepStrictEqual(prior.event, event), `${prefix} conflicting event id`);
      if (!prior || observedAt < prior.observedAt) events.set(id, { event, observedAt });
    }
  }
  return byPlan;
}

function exactStage(plan, ledger, stage) {
  const { repo, issue, run, mergeSha, releaseTarget } = plan.identity;
  return ledger.observations.filter(
    (row) =>
      row.repo === repo &&
      row.issue === issue &&
      row.run === run &&
      row.mergeSha === mergeSha &&
      row.stage === stage &&
      row.target === releaseTarget
  );
}

function outcomeThrough(plan, ledger, through) {
  const { identity } = plan;
  return aggregateOutcomes([{ ...identity, canonicalMergeSha: identity.mergeSha }], ledger, through)
    .issues[0];
}

function verifiedRelease(plan, outcome) {
  return (
    outcome.expectedReleaseTarget === plan.identity.releaseTarget &&
    outcome.stages.merge.status === 'verified' &&
    outcome.stages.release.status === 'verified'
  );
}

function firstVerifiedRelease(plan, ledger, through) {
  const releases = exactStage(plan, ledger, 'release').filter((row) => row.observedAt <= through);
  const disputed = new Set(
    releases.filter((row) => row.status !== 'verified').map((row) => row.observedAt)
  );
  return releases
    .filter((row) => !disputed.has(row.observedAt))
    .sort(
      (a, b) => a.observedAt.localeCompare(b.observedAt) || a.proofRef.localeCompare(b.proofRef)
    )[0];
}

function stats(rows) {
  return {
    observations: rows.length,
    mean: rows.length ? rows.reduce((total, row) => total + row.value / rows.length, 0) : null,
    proofRefs: [...new Set(rows.map((row) => row.proofRef))].sort(),
  };
}

function latestChecks(rows) {
  const byProof = new Map();
  for (const row of rows) {
    const prior = byProof.get(row.proofRef);
    if (!prior || prior.at < row.observedAt) {
      byProof.set(row.proofRef, { at: row.observedAt, status: row.status });
    } else if (prior.at === row.observedAt && prior.status !== row.status) {
      prior.status = 'unverifiable';
    }
  }
  return [...byProof].flatMap(([proofRef, { status }]) =>
    status === 'verified' || status === 'failed'
      ? [{ proofRef, value: Number(status === 'verified') }]
      : []
  );
}

function evaluate(plan, ledger, samples, checks) {
  const { startsAt, endsAt } = plan.window;
  const start = outcomeThrough(plan, ledger, startsAt);
  const release = verifiedRelease(plan, start)
    ? firstVerifiedRelease(plan, ledger, startsAt)
    : null;
  const result = {
    release,
    status: 'insufficient-evidence',
    reason: 'release-unverified-at-window-start',
  };
  if (!release) return result;
  const lastInstant = new Date(Date.parse(endsAt) - 1).toISOString();
  const end = outcomeThrough(plan, ledger, lastInstant);
  if (!verifiedRelease(plan, end)) return { ...result, reason: 'release-unverified-at-window-end' };
  const goal = stats(
    plan.kind === 'metric'
      ? samples.filter((sample) => sample.series === 'goal')
      : latestChecks(checks)
  );
  const guardrails = plan.guardrails.map((guardrail) => {
    const measured = stats(samples.filter((sample) => sample.series === guardrail.series));
    const sufficient = measured.observations >= plan.minimumObservations;
    return {
      ...guardrail,
      ...measured,
      passed: sufficient ? passes(measured.mean, guardrail.comparison, guardrail.threshold) : null,
    };
  });
  const downstreamStatus = plan.kind === 'downstream' ? end.stages.downstream.status : null;
  return {
    release,
    goal,
    guardrails,
    downstreamStatus,
    ...classify(plan, goal, guardrails, downstreamStatus),
  };
}

function classify(plan, goal, guardrails, downstreamStatus) {
  if (guardrails.some((guardrail) => guardrail.passed === false)) {
    return { status: 'regression', reason: 'guardrail-breach' };
  }
  if (
    goal.observations < plan.minimumObservations ||
    guardrails.some((guardrail) => guardrail.passed === null)
  ) {
    return { status: 'insufficient-samples' };
  }
  if (plan.kind === 'downstream' && !['verified', 'failed'].includes(downstreamStatus)) {
    return { status: 'insufficient-evidence', reason: 'downstream-check-unresolved' };
  }
  if (!passes(goal.mean, plan.comparison, plan.baseline)) {
    return { status: 'regression', reason: 'goal-worse-than-baseline' };
  }
  if (plan.kind === 'downstream' && downstreamStatus === 'failed') {
    return { status: 'missed-goal', reason: 'latest-downstream-check-failed' };
  }
  const hit = passes(goal.mean, plan.comparison, plan.target);
  return { status: hit ? 'success' : 'missed-goal' };
}

function sevenDayReport(release, entries, asOf) {
  if (!release) return { coverage: 'unknown-release' };
  const startsAt = release.observedAt;
  const endsAt = new Date(Date.parse(startsAt) + SEVEN_DAYS).toISOString();
  const visible = [...entries.values()].filter(({ observedAt }) => observedAt <= asOf);
  const coverageProofRefs = [
    ...new Set(
      visible
        .filter(
          ({ event }) =>
            event.kind === 'coverage' && event.coveredFrom <= startsAt && event.occurredAt >= endsAt
        )
        .map(({ event }) => event.proofRef)
    ),
  ].sort();
  const incidents = visible
    .filter(
      ({ event }) =>
        event.kind !== 'coverage' && event.occurredAt >= startsAt && event.occurredAt < endsAt
    )
    .map(({ event, observedAt }) => ({ ...event, observedAt }))
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  return {
    startsAt,
    endsAt,
    coverage: coverageProofRefs.length ? 'complete' : asOf < endsAt ? 'open' : 'unknown',
    coverageProofRefs,
    observedReopens: incidents.filter((event) => event.kind === 'reopened').length,
    observedRegressions: incidents.filter((event) => event.kind === 'regression').length,
    incidents,
  };
}

function readJson(file, label) {
  const input = readFileSync(file, 'utf8');
  try {
    return JSON.parse(input);
  } catch {
    throw new Error(`Invalid ${label} JSON.`);
  }
}

function followUpFor(plan, status) {
  return ['success', 'not-applicable'].includes(status)
    ? null
    : { id: `outcome-window/${plan.id}`, owner: plan.owner, reason: status };
}

function validStats(series) {
  return (
    Number.isSafeInteger(series?.observations) &&
    series.observations >= 0 &&
    (series.observations ? Number.isFinite(series.mean) : series.mean === null) &&
    Array.isArray(series.proofRefs) &&
    series.proofRefs.every(referenceIsSafe) &&
    series.proofRefs.length <= series.observations &&
    (!series.observations || series.proofRefs.length > 0)
  );
}

function validEvaluation(plan, evaluation) {
  const status = evaluation?.status;
  if (plan.kind === 'not-applicable') {
    return status === 'not-applicable' && evaluation.reason === plan.reason;
  }
  if (
    ![
      'success',
      'regression',
      'missed-goal',
      'insufficient-evidence',
      'insufficient-samples',
    ].includes(status)
  ) {
    return false;
  }
  const { release, reason } = evaluation;
  const releaseAt = observationTime(release?.observedAt);
  if (status === 'insufficient-evidence' && reason === 'release-unverified-at-window-start') {
    return release === null;
  }
  if (
    release?.status !== 'verified' ||
    release.target !== plan.identity.releaseTarget ||
    release.mergeSha !== plan.identity.mergeSha ||
    release.repo !== plan.identity.repo ||
    release.issue !== plan.identity.issue ||
    release.run !== plan.identity.run ||
    release.stage !== 'release' ||
    !releaseAt ||
    releaseAt !== release.observedAt ||
    release.observedAt > plan.window.startsAt ||
    !referenceIsSafe(release.proofRef)
  )
    return false;
  if (status === 'insufficient-evidence' && reason === 'release-unverified-at-window-end')
    return true;
  if (
    !validStats(evaluation.goal) ||
    !Array.isArray(evaluation.guardrails) ||
    evaluation.guardrails.length !== plan.guardrails.length
  )
    return false;
  for (const [index, measured] of evaluation.guardrails.entries()) {
    const { series, comparison, threshold } = plan.guardrails[index];
    if (
      !validStats(measured) ||
      measured.series !== series ||
      measured.comparison !== comparison ||
      measured.threshold !== threshold ||
      measured.passed !==
        (measured.observations >= plan.minimumObservations
          ? passes(measured.mean, comparison, threshold)
          : null)
    )
      return false;
  }
  const { downstreamStatus } = evaluation;
  if (
    plan.kind === 'downstream'
      ? !['pending', 'failed', 'verified', 'not-applicable', 'unverifiable'].includes(
          downstreamStatus
        )
      : downstreamStatus !== null
  )
    return false;
  const decision = classify(plan, evaluation.goal, evaluation.guardrails, downstreamStatus);
  return decision.status === status && decision.reason === reason;
}

function readReceipt(file, plan, asOf) {
  let receipt;
  try {
    receipt = readJson(file, 'receipt');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  valid(
    receipt?.schemaVersion === 1 && isDeepStrictEqual(receipt.plan, plan),
    'receipt or changed plan'
  );
  const cutoff = plan.window?.endsAt ?? null;
  valid(
    receipt.evidenceThrough === cutoff && (!cutoff || cutoff <= asOf),
    'receipt evaluation time'
  );
  valid(validEvaluation(plan, receipt.evaluation), 'receipt evaluation');
  valid(
    isDeepStrictEqual(receipt.followUp, followUpFor(plan, receipt.evaluation.status)),
    'receipt follow-up'
  );
  return receipt;
}

function storeReceipt(stateDir, file, plan, evaluation, asOf) {
  const receipt = {
    schemaVersion: 1,
    plan,
    evidenceThrough: plan.window?.endsAt ?? null,
    evaluation,
    followUp: followUpFor(plan, evaluation.status),
  };
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(join(stateDir, '.receipt-'));
  try {
    const staged = join(temp, 'report.json');
    writeFileSync(staged, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600, flush: true });
    try {
      linkSync(staged, file);
      return receipt;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return readReceipt(file, plan, asOf);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Receipts are immutable. Late observations and incident coverage are read-time views. */
export function runPilot(input, ledger, stateDir, asOf) {
  asOf = timestamp(asOf, 'as-of time');
  valid(
    ['plans', 'samples', 'incidents'].every((field) => Array.isArray(input?.[field])),
    'pilot input arrays'
  );
  const plans = new Map(input.plans.map(readPlan).map((plan) => [plan.id, plan]));
  valid(plans.size === input.plans.length, 'duplicate plan id');
  const events = readEvents(input, plans);
  const scheduled = [...plans.values()].map((plan) => {
    const file = join(stateDir, `${plan.id}.json`);
    return { plan, file, existing: readReceipt(file, plan, asOf) };
  });
  const windows = [];
  for (const { plan, file, existing } of scheduled) {
    let receipt = existing;
    if (plan.kind === 'not-applicable') {
      receipt ??= storeReceipt(
        stateDir,
        file,
        plan,
        { status: 'not-applicable', reason: plan.reason },
        asOf
      );
      windows.push({ ...receipt, sevenDay: { coverage: 'not-applicable' } });
      continue;
    }
    const { startsAt, endsAt } = plan.window;
    const { samples, incidents } = events.get(plan.id);
    const inside = [...samples.values()].filter(
      ({ event }) => event.occurredAt >= startsAt && event.occurredAt < endsAt
    );
    const checks = exactStage(plan, ledger, 'downstream').filter(
      (row) => row.observedAt >= startsAt && row.observedAt <= asOf
    );
    const onTimeChecks = checks.filter((row) => row.observedAt < endsAt);
    if (!receipt && asOf >= endsAt) {
      const timelySamples = inside.filter((row) => row.observedAt < endsAt).map((row) => row.event);
      receipt = storeReceipt(
        stateDir,
        file,
        plan,
        evaluate(plan, ledger, timelySamples, onTimeChecks),
        asOf
      );
    }
    const postWindowChecks = checks.filter((row) => row.observedAt >= endsAt);
    const lateEvidence = {
      samples: inside.filter((row) => row.observedAt >= endsAt && row.observedAt <= asOf).length,
      postWindowDownstreamObservations: new Set(
        postWindowChecks.map((row) => JSON.stringify([row.observedAt, row.status, row.proofRef]))
      ).size,
    };
    const current = receipt ?? { plan, evaluation: { status: 'pending' }, followUp: null };
    let release = receipt?.evaluation.release;
    if (!release) {
      const outcome = outcomeThrough(plan, ledger, asOf);
      if (
        outcome.expectedReleaseTarget === plan.identity.releaseTarget &&
        outcome.stages.merge.status === 'verified'
      ) {
        release = firstVerifiedRelease(plan, ledger, asOf);
      }
    }
    windows.push({ ...current, lateEvidence, sevenDay: sevenDayReport(release, incidents, asOf) });
  }
  return { mode: 'shadow', asOf, windows };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: {
        input: { type: 'string' },
        'outcome-evidence': { type: 'string' },
        'state-dir': { type: 'string' },
        'as-of': { type: 'string' },
      },
    });
    if (!values.input || !values['outcome-evidence'] || !values['state-dir']) {
      throw new Error(
        'Usage: outcome-window.mjs --input file --outcome-evidence file --state-dir dir [--as-of UTC]'
      );
    }
    const input = readJson(values.input, 'pilot input');
    const ledger = parseOutcomeEvidence(readJson(values['outcome-evidence'], 'outcome evidence'));
    const result = runPilot(
      input,
      ledger,
      values['state-dir'],
      values['as-of'] ?? new Date().toISOString()
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
