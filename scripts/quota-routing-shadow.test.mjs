import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { makeFixture } from './fixtures/quota-routing.mjs';
import { evaluateRouting } from './quota-routing-shadow.mjs';

const profiles = JSON.parse(
  readFileSync(new URL('./sched-fleet/dispatch-profiles.json', import.meta.url), 'utf8')
);

function find(arm, task) {
  return arm.trials.find((trial) => trial.task === task);
}

function gates(trial) {
  return trial.decisions.map(({ gate }) => gate);
}

describe('quota-aware shadow replay', () => {
  it('compares both policies on the same phase/class trials without moving live routes', () => {
    const report = evaluateRouting(makeFixture(), profiles);
    expect(report.mode).toBe('shadow');
    expect(report.comparison).toMatchObject({
      matchedTrials: 11,
      resolvedTrials: 11,
      matchedTasks: 9,
      gained: 4,
      lost: 0,
      recommendation: {
        decision: 'recommend-shadow',
        minimumMatchedTrials: 8,
        minimumMatchedTasks: 4,
      },
    });
    expect(report.fixed.total).toMatchObject({
      verified: { numerator: 1, denominator: 11 },
      firstPass: { numerator: 0, denominator: 11 },
      consistency: { numerator: 2, denominator: 2 },
      intervened: 1,
    });
    expect(report.quotaAware.total).toMatchObject({
      verified: { numerator: 5, denominator: 11 },
      firstPass: { numerator: 2, denominator: 11 },
      consistency: { numerator: 2, denominator: 2 },
      retries: 2,
      intervened: 1,
    });
    expect(report.quotaAware.byPhaseAndClass.map((row) => row.phaseAndClass)).toEqual([
      'plan/routine',
      'implement/standard',
      'review/critical',
      'verify/critical',
    ]);
  });

  it('reports observed dispatch identity, dossier pin, runtime quota and one fallback retry', () => {
    const report = evaluateRouting(makeFixture(), profiles);
    const trial = find(report.quotaAware, 'runtime-quota');
    expect(trial).toMatchObject({
      requested: {
        profile: 'openai',
        tier: 'mid',
        executor: 'opencode',
        model: 'openai/gpt-5.6-luna',
      },
      dossier: { version: '2.4.1' },
      retries: 1,
      outcome: 'verified',
      attempts: [
        {
          actual: { model: 'openai/gpt-5.6-luna', executor: 'opencode', dossierVersion: '2.4.1' },
          response: 'quota-exhausted',
        },
        {
          actual: { model: 'sonnet', executor: 'claude', dossierVersion: '2.4.1' },
          response: 'completed',
        },
      ],
      evidence: { stages: { downstream: { status: 'verified' } } },
    });
    expect(find(report.fixed, 'runtime-quota').attempts).toHaveLength(1);
    expect(find(report.quotaAware, 'measured-failure').attempts).toHaveLength(1);
  });

  it('treats preflight fallback as the first actual dispatch and keeps subscription snapshots separate', () => {
    const report = evaluateRouting(makeFixture(), profiles);
    expect(find(report.fixed, 'subscription-recovery').outcome).toBe('blocked');
    const trial = find(report.quotaAware, 'subscription-recovery');
    expect(gates(trial)).toEqual(['quota-exhausted', 'eligible']);
    expect(trial.attempts).toHaveLength(1);
    expect(trial.retries).toBe(0);
    expect(trial.attempts[0]).toMatchObject({ billing: 'subscription', apiCostUsd: null });
    expect(report.quotaAware.total.subscription.attributedAttempts).toBe(2);
    expect(
      report.quotaAware.total.subscription.capacityObservations
        .filter(({ task }) => task === 'subscription-recovery')
        .map(({ capacity }) => capacity.remaining)
    ).toEqual([5, 5]);
  });

  it.each([
    ['unavailable-fallback', ['provider-unavailable', 'provider-unavailable']],
    ['unknown-quota', ['quota-unknown']],
    ['explicit-provider', ['quota-exhausted']],
    ['allowlist-restriction', ['quota-exhausted', 'provider-not-allowed']],
    ['data-boundary', ['quota-exhausted', 'data-boundary-denied']],
  ])('blocks %s without a simulated dispatch', (id, expected) => {
    const result = find(evaluateRouting(makeFixture(), profiles).quotaAware, id);
    expect(gates(result)).toEqual(expected);
    expect(result.outcome).toBe('blocked');
    expect(result.attempts).toHaveLength(0);
  });

  it('keeps explicit provider selection on a runtime outage', () => {
    const fixture = makeFixture();
    fixture.tasks[1].requested.explicit = true;
    const result = find(evaluateRouting(fixture, profiles).quotaAware, 'runtime-quota');
    expect(result.attempts.map(({ actual }) => actual.profile)).toEqual(['openai']);
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'explicit-route-quota-exhausted' });
  });

  it('retains the phase tier floor when a fallback is configured too low', () => {
    const fixture = makeFixture();
    fixture.fallbacks['review/critical'] = 'zai/mid';
    const result = find(evaluateRouting(fixture, profiles).quotaAware, 'unavailable-fallback');
    expect(gates(result)).toEqual(['provider-unavailable', 'below-tier-floor']);
    expect(result.attempts).toHaveLength(0);
  });

  it('reports a missing capture and incomplete proof without declaring a result or complete costs', () => {
    const fixture = makeFixture();
    delete fixture.tasks[0].trials[0].attempts['zai/mechanical'];
    fixture.outcomeEvidence.observations = fixture.outcomeEvidence.observations.filter(
      (row) => row.run !== 'r-102-a' || row.stage !== 'downstream'
    );
    const report = evaluateRouting(fixture, profiles);
    expect(find(report.quotaAware, 'subscription-recovery').outcome).toBe('unobserved');
    expect(find(report.quotaAware, 'runtime-quota').outcome).toBe('unverifiable');
    expect(report.comparison.matchedApiCharges.coverage).toMatchObject({
      numerator: 9,
      denominator: 11,
    });
    expect(report.comparison.recommendation.decision).toBe('insufficient-evidence');
  });

  it('prevents mismatched artifacts or post-snapshot proof from verifying a routed outcome', () => {
    const fixture = makeFixture();
    fixture.tasks[0].trials[0].attempts['zai/mechanical'].proof.releaseTarget = 'd'.repeat(40);
    fixture.outcomeEvidence.observations.find(
      (row) => row.run === 'r-102-a' && row.stage === 'downstream'
    ).observedAt = '2026-12-07T12:00:00Z';
    const report = evaluateRouting(fixture, profiles);
    expect(find(report.quotaAware, 'subscription-recovery').outcome).toBe('unverifiable');
    expect(find(report.quotaAware, 'runtime-quota').outcome).toBe('unverifiable');
  });

  it('records unexpected actual attribution but excludes that dispatch from coverage and verification', () => {
    const fixture = makeFixture();
    const alternate = fixture.tasks[1].trials[0].attempts['anthropic/mid'];
    alternate.actual.profile = 'zai';
    const report = evaluateRouting(fixture, profiles);
    const row = find(report.quotaAware, 'runtime-quota');
    expect(row.outcome).toBe('attribution-mismatch');
    expect(row.attempts[1]).toMatchObject({
      attributed: false,
      billing: null,
      actual: { profile: 'zai' },
    });
    expect(report.quotaAware.total.api.unattributedAttempts).toBe(1);
    expect(report.comparison.recommendation.decision).toBe('insufficient-evidence');
  });

  it('includes paid failures and zero-dispatch controls in matched API charges and keeps unknown cost distinct', () => {
    const fixture = makeFixture();
    const complete = evaluateRouting(fixture, profiles).comparison.matchedApiCharges;
    expect(complete).toMatchObject({
      coverage: { numerator: 11, denominator: 11 },
      verifiedGainsCovered: { numerator: 4, denominator: 4 },
      fixed: { apiChargesUsd: 5, apiChargePerVerifiedOutcomeUsd: 5 },
      quotaAware: {
        apiChargesUsd: 11,
        apiChargePerVerifiedOutcomeUsd: 2.2,
        verifiedWithSubscription: 2,
      },
      marginalApiChargesUsd: 6,
    });
    fixture.tasks[1].trials[0].attempts['anthropic/mid'].apiCostUsd = null;
    const partial = evaluateRouting(fixture, profiles);
    expect(partial.comparison.matchedApiCharges).toMatchObject({
      coverage: { numerator: 10, denominator: 11 },
      verifiedGainsCovered: { numerator: 3, denominator: 4 },
    });
    expect(partial.quotaAware.total.api.attemptCoverage).toMatchObject({
      numerator: 5,
      denominator: 6,
    });
    expect(partial.comparison.recommendation.decision).toBe('insufficient-evidence');
  });

  it('does not infer consistency from changed environments or single trials', () => {
    const fixture = makeFixture();
    fixture.tasks[0].trials[1].capacity.zai.remaining = 4;
    fixture.tasks[1].trials[1].capacity.anthropic.remaining = 3;
    const report = evaluateRouting(fixture, profiles);
    expect(report.quotaAware.total.consistency).toEqual({
      numerator: 0,
      denominator: 0,
      rate: null,
    });
    expect(report.comparison.recommendation.decision).toBe('insufficient-evidence');
  });

  it('rejects the alternative when bounded fallback yields no matched verified gains', () => {
    const fixture = makeFixture();
    fixture.fallbacks = {};
    expect(evaluateRouting(fixture, profiles).comparison.recommendation).toMatchObject({
      decision: 'reject-shadow',
      reason: 'no-matched-verified-gain',
    });
  });

  it('rejects reuse of a verification run across trials', () => {
    const fixture = makeFixture();
    fixture.tasks[0].trials[1].attempts['zai/mechanical'].proof =
      fixture.tasks[0].trials[0].attempts['zai/mechanical'].proof;
    expect(() => evaluateRouting(fixture, profiles)).toThrow(
      'Invalid shadow replay reused outcome run.'
    );
  });
});
