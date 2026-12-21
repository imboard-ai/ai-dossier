#!/usr/bin/env node
/** Read-only replay of two bounded fleet-routing policies over matched, recorded trials. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  aggregateOutcomes,
  observationTime,
  parseOutcomeEvidence,
} from './model-scorecard-outcomes.mjs';

const TIERS = ['mechanical', 'mid', 'strong'];
const PHASES = ['plan', 'implement', 'review', 'verify'];
const CLASSES = ['routine', 'standard', 'critical'];
const AVAILABILITY = ['available', 'unavailable', 'unknown'];
const RESPONSES = ['completed', 'task-failed', 'quota-exhausted', 'provider-unavailable'];
const REPLAY_GAPS = ['unobserved', 'unverifiable', 'attribution-mismatch'];
const FALLBACK_REASONS = ['quota-exhausted', 'provider-unavailable'];
const MIN_MATCHED_TRIALS = 8;
const MIN_MATCHED_TASKS = 4;

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function label(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(value);
}

function modelName(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(value);
}

function version(value) {
  return (
    typeof value === 'string' &&
    value.length <= 80 &&
    /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(value)
  );
}

function requireField(condition, field) {
  if (!condition) throw new Error(`Invalid shadow replay ${field}.`);
}

function routeName({ profile, tier }) {
  return `${profile}/${tier}`;
}

function catalog(profiles, providers) {
  requireField(isObject(providers) && Object.keys(providers).length, 'providers');
  const routes = new Map();
  for (const [profile, provider] of Object.entries(providers)) {
    requireField(
      label(profile) &&
        isObject(provider) &&
        ['api', 'subscription'].includes(provider.billing) &&
        Array.isArray(provider.boundaries) &&
        provider.boundaries.every(label),
      'provider definition'
    );
    for (const tier of TIERS) {
      const configured = profiles[profile]?.tiers?.[tier];
      requireField(
        label(configured?.command?.[0]) && modelName(configured?.model),
        'dispatch profile tier'
      );
      routes.set(routeName({ profile, tier }), {
        profile,
        tier,
        executor: configured.command[0],
        model: configured.model,
      });
    }
  }
  return routes;
}

function validate(input, profiles) {
  const asOf = observationTime(input?.asOf);
  requireField(
    asOf && Array.isArray(input.tasks) && input.tasks.length && isObject(input.fallbacks),
    'input'
  );
  const { tasks, providers, fallbacks } = input;
  const routes = catalog(profiles, providers);
  for (const [key, route] of Object.entries(fallbacks)) {
    const [phase, taskClass, extra] = key.split('/');
    requireField(
      PHASES.includes(phase) &&
        CLASSES.includes(taskClass) &&
        extra === undefined &&
        routes.has(route),
      'fallback mapping'
    );
  }
  const ids = new Set();
  const proofBindings = new Set();
  for (const task of tasks) {
    requireField(
      label(task?.id) &&
        !ids.has(task.id) &&
        PHASES.includes(task.phase) &&
        CLASSES.includes(task.taskClass) &&
        TIERS.includes(task.minimumTier) &&
        typeof task.repo === 'string' &&
        /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(task.repo) &&
        Number.isSafeInteger(task.issue) &&
        task.issue > 0,
      'task identity, phase, class or tier floor'
    );
    ids.add(task.id);
    requireField(
      modelName(task.dossier?.name) &&
        version(task.dossier?.version) &&
        label(task.boundary) &&
        Array.isArray(task.allowedProviders) &&
        task.allowedProviders.every(
          (profile) => label(profile) && Object.hasOwn(providers, profile)
        ) &&
        routes.has(task.requested?.route) &&
        typeof task.requested.explicit === 'boolean',
      'task dossier, boundary or requested routing'
    );
    requireField(Array.isArray(task.trials) && task.trials.length, 'task trials');
    const trials = new Set();
    for (const trial of task.trials) {
      requireField(
        label(trial?.id) &&
          !trials.has(trial.id) &&
          isObject(trial.capacity) &&
          isObject(trial.attempts),
        'trial identity or capture'
      );
      trials.add(trial.id);
      for (const [profile, capacity] of Object.entries(trial.capacity)) {
        requireField(
          Object.hasOwn(providers, profile) &&
            AVAILABILITY.includes(capacity?.availability) &&
            ((Number.isSafeInteger(capacity.remaining) &&
              capacity.remaining >= 0 &&
              label(capacity.window)) ||
              (capacity.remaining === null && capacity.window === null)),
          'capacity observation'
        );
      }
      for (const [key, attempt] of Object.entries(trial.attempts)) {
        const route = routes.get(key);
        requireField(
          route &&
            RESPONSES.includes(attempt?.response) &&
            isObject(attempt.actual) &&
            label(attempt.actual.profile) &&
            label(attempt.actual.executor) &&
            modelName(attempt.actual.model) &&
            version(attempt.actual.dossierVersion) &&
            typeof attempt.intervened === 'boolean',
          'attempt identity, response or intervention'
        );
        requireField(
          attempt.apiCostUsd === null ||
            (providers[route.profile].billing === 'api' &&
              Number.isFinite(attempt.apiCostUsd) &&
              attempt.apiCostUsd >= 0),
          'attempt API charge'
        );
        if (attempt.proof !== null) {
          requireField(
            attempt.response === 'completed' && isObject(attempt.proof),
            'attempt proof'
          );
          const { run, mergeSha, releaseTarget } = attempt.proof;
          const target = { repo: task.repo, issue: task.issue, run, mergeSha, releaseTarget };
          parseOutcomeEvidence({ targets: [target], observations: [] });
          const proofKey = JSON.stringify([task.repo.toLowerCase(), task.issue, run]);
          requireField(!proofBindings.has(proofKey), 'reused outcome run');
          proofBindings.add(proofKey);
        }
      }
    }
  }
  return { asOf, routes, ledger: parseOutcomeEvidence(input.outcomeEvidence) };
}

function confidenceFor(task, attempt, ledger, asOf) {
  if (!attempt.proof) return { state: 'unverifiable', evidence: null };
  const { run, mergeSha, releaseTarget } = attempt.proof;
  const row = {
    repo: task.repo.toLowerCase(),
    issue: task.issue,
    run,
    canonicalMergeSha: mergeSha,
  };
  const [outcome] = aggregateOutcomes([row], ledger, asOf).issues;
  if (outcome.expectedReleaseTarget !== releaseTarget)
    return { state: 'unverifiable', evidence: null };
  const stages = Object.values(outcome.stages);
  const state = outcome.verified
    ? 'verified'
    : stages.some(({ status }) => status === 'failed')
      ? 'failed'
      : 'unverifiable';
  return {
    state,
    evidence: {
      repo: row.repo,
      issue: row.issue,
      run,
      mergeSha,
      releaseTarget,
      stages: outcome.stages,
    },
  };
}

function preflight(task, route, providers, capacity) {
  if (!task.allowedProviders.includes(route.profile)) return 'provider-not-allowed';
  if (!providers[route.profile].boundaries.includes(task.boundary)) return 'data-boundary-denied';
  if (TIERS.indexOf(route.tier) < TIERS.indexOf(task.minimumTier)) return 'below-tier-floor';
  if (capacity?.availability === 'unavailable') return 'provider-unavailable';
  if (capacity?.availability !== 'available') return 'availability-unknown';
  if (capacity.remaining === null) return 'quota-unknown';
  return capacity.remaining === 0 ? 'quota-exhausted' : 'eligible';
}

function replay(task, trial, input, context, policy) {
  const { asOf, routes, ledger } = context;
  const requested = routes.get(task.requested.route);
  const fallback = routes.get(input.fallbacks[`${task.phase}/${task.taskClass}`]);
  const canFallback =
    policy === 'quota-aware' &&
    !task.requested.explicit &&
    fallback &&
    fallback.profile !== requested.profile;
  const candidates = canFallback ? [requested, fallback] : [requested];
  const decisions = [];
  const attempts = [];
  let outcome = 'blocked';
  let reason = null;
  let evidence = null;
  for (const route of candidates) {
    const capacity = Object.hasOwn(trial.capacity, route.profile)
      ? trial.capacity[route.profile]
      : null;
    const gate = preflight(task, route, input.providers, capacity);
    decisions.push({ route, capacity, gate });
    reason = gate;
    if (FALLBACK_REASONS.includes(gate)) continue;
    if (gate !== 'eligible') break;
    const captured = Object.hasOwn(trial.attempts, routeName(route))
      ? trial.attempts[routeName(route)]
      : null;
    if (!captured) {
      outcome = 'unobserved';
      reason = 'missing-attempt-capture';
      break;
    }
    const { actual, apiCostUsd, intervened, response } = captured;
    const attributed =
      actual.profile === route.profile &&
      actual.executor === route.executor &&
      actual.model === route.model &&
      actual.dossierVersion === task.dossier.version;
    attempts.push({
      selected: route,
      actual: {
        profile: actual.profile,
        executor: actual.executor,
        model: actual.model,
        dossierVersion: actual.dossierVersion,
      },
      billing: attributed ? input.providers[route.profile].billing : null,
      attributed,
      apiCostUsd,
      intervened,
      response,
    });
    if (!attributed) {
      outcome = 'attribution-mismatch';
      reason = 'unexpected-actual-dispatch';
      break;
    }
    reason = response;
    if (FALLBACK_REASONS.includes(response)) continue;
    if (response === 'task-failed') {
      outcome = 'failed';
      break;
    }
    ({ state: outcome, evidence } = confidenceFor(task, captured, ledger, asOf));
    reason = outcome;
    break;
  }
  if (outcome === 'blocked' && task.requested.explicit && FALLBACK_REASONS.includes(reason)) {
    reason = `explicit-route-${reason}`;
  }
  return {
    task: task.id,
    trial: trial.id,
    phase: task.phase,
    taskClass: task.taskClass,
    dossier: task.dossier,
    requested: { ...requested, explicit: task.requested.explicit },
    decisions,
    attempts,
    outcome,
    reason,
    evidence,
    retries: Math.max(0, attempts.length - 1),
    intervened: attempts.some((attempt) => attempt.intervened),
  };
}

function count(rows, select) {
  return rows.filter(select).length;
}

function rate(numerator, denominator) {
  return { numerator, denominator, rate: denominator ? numerator / denominator : null };
}

function verified(row) {
  return row.outcome === 'verified';
}

function firstPass(row) {
  return verified(row) && row.attempts.length === 1 && !row.intervened;
}

function completeApiCharge(row) {
  return (
    !REPLAY_GAPS.includes(row.outcome) &&
    row.attempts.every(
      (attempt) => attempt.attributed && (attempt.billing !== 'api' || attempt.apiCostUsd !== null)
    )
  );
}

function usd(attempts) {
  return attempts.reduce((sum, attempt) => sum + attempt.apiCostUsd, 0);
}

function chargeSummary(rows) {
  const verifiedOutcomes = count(rows, verified);
  const apiChargesUsd = rows.length
    ? usd(rows.flatMap((row) => row.attempts.filter((attempt) => attempt.billing === 'api')))
    : null;
  return {
    verifiedOutcomes,
    apiChargesUsd,
    apiChargePerVerifiedOutcomeUsd: verifiedOutcomes ? apiChargesUsd / verifiedOutcomes : null,
    verifiedWithSubscription: count(
      rows,
      (row) => verified(row) && row.attempts.some((attempt) => attempt.billing === 'subscription')
    ),
  };
}

function consistency(rows) {
  const groups = Map.groupBy(rows, (row) => JSON.stringify([row.task, row.capacityKey]));
  const repeated = [...groups.values()].filter(
    (trials) => trials.length > 1 && trials.every((row) => !REPLAY_GAPS.includes(row.outcome))
  );
  return rate(
    count(repeated, (trials) => new Set(trials.map((row) => row.outcome)).size === 1),
    repeated.length
  );
}

function summarize(rows, providers) {
  const attempts = rows.flatMap((row) => row.attempts);
  const api = attempts.filter((attempt) => attempt.billing === 'api');
  const priced = api.filter((attempt) => attempt.apiCostUsd !== null);
  const covered = rows.filter(completeApiCharge);
  return {
    tasks: new Set(rows.map((row) => row.task)).size,
    trials: rows.length,
    verified: rate(count(rows, verified), rows.length),
    firstPass: rate(count(rows, firstPass), rows.length),
    consistency: consistency(rows),
    retries: rows.reduce((total, row) => total + row.retries, 0),
    intervened: count(rows, (row) => row.intervened),
    unresolved: count(rows, (row) => REPLAY_GAPS.includes(row.outcome)),
    api: {
      observedChargesUsd: priced.length ? usd(priced) : null,
      attemptCoverage: rate(priced.length, api.length),
      unattributedAttempts: count(attempts, (attempt) => !attempt.attributed),
      trialCoverage: rate(covered.length, rows.length),
      verifiedOutcomeCoverage: rate(count(covered, verified), count(rows, verified)),
      covered: chargeSummary(covered),
    },
    subscription: {
      attributedAttempts: count(attempts, (attempt) => attempt.billing === 'subscription'),
      capacityObservations: rows.flatMap((row) =>
        row.decisions
          .filter(({ route }) => providers[route.profile].billing === 'subscription')
          .map(({ route, capacity, gate }) => ({
            task: row.task,
            trial: row.trial,
            profile: route.profile,
            capacity,
            gate,
          }))
      ),
    },
  };
}

function compare(control, treatment) {
  const pairs = control.map((fixed, index) => [fixed, treatment[index]]);
  const resolved = pairs.filter((pair) => pair.every((row) => !REPLAY_GAPS.includes(row.outcome)));
  const gained = count(resolved, ([fixed, aware]) => !verified(fixed) && verified(aware));
  const lost = count(resolved, ([fixed, aware]) => verified(fixed) && !verified(aware));
  const firstPassLost = count(resolved, ([fixed, aware]) => firstPass(fixed) && !firstPass(aware));
  const apiPairs = resolved.filter((pair) => pair.every(completeApiCharge));
  const resolvedTasks = new Set(resolved.map(([fixed]) => fixed.task)).size;
  const controlConsistency = consistency(control).rate;
  const treatmentConsistency = consistency(treatment).rate;
  const interventionsAdded = count(
    resolved,
    ([fixed, aware]) => !fixed.intervened && aware.intervened
  );
  let decision = 'reject-shadow';
  let reason = 'no-matched-verified-gain';
  if (
    resolved.length !== pairs.length ||
    resolved.length < MIN_MATCHED_TRIALS ||
    resolvedTasks < MIN_MATCHED_TASKS ||
    apiPairs.length !== pairs.length ||
    controlConsistency === null ||
    treatmentConsistency === null
  ) {
    decision = 'insufficient-evidence';
    reason = 'missing-coverage-or-too-few-matched-tasks';
  } else if (
    lost ||
    firstPassLost ||
    interventionsAdded ||
    treatmentConsistency < controlConsistency
  ) {
    reason = 'matched-quality-regression';
  } else if (gained) {
    decision = 'recommend-shadow';
    reason = 'matched-verified-gain-without-quality-regression';
  }
  const fixedCharges = chargeSummary(apiPairs.map(([fixed]) => fixed));
  const awareCharges = chargeSummary(apiPairs.map(([, aware]) => aware));
  return {
    matchedTrials: pairs.length,
    resolvedTrials: resolved.length,
    matchedTasks: new Set(control.map((row) => row.task)).size,
    resolvedTasks,
    gained,
    lost,
    firstPassLost,
    interventionsAdded,
    matchedApiCharges: {
      coverage: rate(apiPairs.length, pairs.length),
      verifiedGainsCovered: rate(
        count(apiPairs, ([fixed, aware]) => !verified(fixed) && verified(aware)),
        gained
      ),
      fixed: fixedCharges,
      quotaAware: awareCharges,
      marginalApiChargesUsd: apiPairs.length
        ? awareCharges.apiChargesUsd - fixedCharges.apiChargesUsd
        : null,
    },
    recommendation: {
      decision,
      reason,
      minimumMatchedTrials: MIN_MATCHED_TRIALS,
      minimumMatchedTasks: MIN_MATCHED_TASKS,
    },
  };
}

function capacityKey(capacity) {
  return JSON.stringify(
    Object.keys(capacity)
      .sort()
      .map((profile) => {
        const { availability, remaining, window } = capacity[profile];
        return [profile, availability, remaining, window];
      })
  );
}

export function evaluateRouting(input, profiles) {
  const context = validate(input, profiles);
  const rows = (policy) =>
    input.tasks.flatMap((task) =>
      task.trials.map((trial) => ({
        ...replay(task, trial, input, context, policy),
        capacityKey: capacityKey(trial.capacity),
      }))
    );
  const fixed = rows('fixed');
  const quotaAware = rows('quota-aware');
  const report = (trials) => ({
    total: summarize(trials, input.providers),
    byPhaseAndClass: [...Map.groupBy(trials, (trial) => `${trial.phase}/${trial.taskClass}`)].map(
      ([phaseAndClass, group]) => ({ phaseAndClass, ...summarize(group, input.providers) })
    ),
    trials: trials.map(({ capacityKey, ...trial }) => trial),
  });
  return {
    mode: 'shadow',
    asOf: context.asOf,
    fixed: report(fixed),
    quotaAware: report(quotaAware),
    comparison: compare(fixed, quotaAware),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, ...extra] = process.argv.slice(2);
    if (!file || extra.length)
      throw new Error('Usage: node scripts/quota-routing-shadow.mjs <capture.json>');
    let input;
    try {
      input = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Error('Could not read the local shadow replay JSON.');
    }
    const profiles = JSON.parse(
      readFileSync(new URL('./sched-fleet/dispatch-profiles.json', import.meta.url), 'utf8')
    );
    process.stdout.write(`${JSON.stringify(evaluateRouting(input, profiles), null, 2)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
