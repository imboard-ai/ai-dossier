import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseOutcomeEvidence } from './model-scorecard-outcomes.mjs';
import { runPilot } from './outcome-window.mjs';

const evidenceFolder = new URL('../docs/reports/evidence/', import.meta.url);
const pilotFile = fileURLToPath(new URL('outcome-window-fixture.json', evidenceFolder));
const evidenceFile = fileURLToPath(new URL('outcome-window-evidence-fixture.json', evidenceFolder));
const script = realpathSync(fileURLToPath(new URL('./outcome-window.mjs', import.meta.url)));
const CUTOFF = '2026-12-03T01:00:00Z';
const LATE = '2026-12-10T05:00:00Z';
let stateDir;
let input;
let evidence;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'outcome-window-test-'));
  input = JSON.parse(readFileSync(pilotFile, 'utf8'));
  evidence = JSON.parse(readFileSync(evidenceFile, 'utf8'));
});

afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

function run(asOf = CUTOFF) {
  return runPilot(input, parseOutcomeEvidence(evidence), stateDir, asOf).windows;
}

function writeInput() {
  const file = join(stateDir, 'input.json');
  writeFileSync(file, JSON.stringify(input));
  return file;
}

describe('outcome observation window', () => {
  it('defers active goals until due and records explicit inapplicability', () => {
    const [cli, product, docs] = run('2026-12-03T00:59:59.999Z');
    expect(cli.evaluation.status).toBe('pending');
    expect(product.evaluation.status).toBe('pending');
    expect(docs.evaluation.status).toBe('not-applicable');
    expect(docs.followUp).toBeNull();
    expect(readdirSync(stateDir)).toEqual(['docs-only.json']);
  });

  it('replays a CLI capability and product goal with exact release evidence', () => {
    const [cli, product] = run();
    expect(cli.evaluation).toMatchObject({
      status: 'success',
      goal: {
        observations: 1,
        mean: 1,
        proofRefs: ['synthetic/pilot/release-checks#clean-codex-discovery'],
      },
      guardrails: [{ observations: 1, mean: 4, passed: true }],
      release: { target: '@example/cli@1.2.3' },
    });
    expect(product.evaluation).toMatchObject({
      status: 'success',
      goal: { observations: 2, mean: 85 },
      guardrails: [{ observations: 2, mean: 2, passed: true }],
    });
    expect(product.followUp).toBeNull();
  });

  it('reports late evidence and seven-day incidents without modifying goal receipts', () => {
    const [cli, product] = run();
    expect(product.sevenDay).toMatchObject({
      coverage: 'open',
      observedReopens: 0,
      observedRegressions: 0,
    });
    const afterClose = run('2026-12-09T04:00:00Z')[1];
    expect(afterClose.sevenDay).toMatchObject({
      coverage: 'unknown',
      observedReopens: 1,
      observedRegressions: 0,
    });
    const [lateCli, lateProduct] = run(LATE);
    expect(lateCli.evaluation).toEqual(cli.evaluation);
    expect(lateCli.lateEvidence.postWindowDownstreamObservations).toBe(1);
    expect(lateProduct.evaluation).toEqual(product.evaluation);
    expect(lateProduct.lateEvidence.samples).toBe(1);
    expect(lateProduct.sevenDay).toMatchObject({
      startsAt: '2026-12-02T00:00:00.000Z',
      coverage: 'complete',
      observedReopens: 1,
      observedRegressions: 1,
    });
    expect(lateProduct.sevenDay.incidents.map((event) => event.id)).toEqual([
      'reopened-early',
      'regression-late',
    ]);
  });

  it.each([
    ['missed-goal', 94, 3, undefined],
    ['regression', 85, 2, 'guardrail-breach'],
  ])('separates %s from a verified goal', (status, target, limit, reason) => {
    const plan = input.plans[1];
    Object.assign(plan, { target });
    plan.guardrails[0].threshold = limit - (reason ? 0.5 : 0);
    const result = run()[1];
    expect(result.evaluation.status).toBe(status);
    expect(result.evaluation.reason).toBe(reason);
    expect(result.followUp).toEqual({
      id: 'outcome-window/completion',
      owner: 'pilot-owner',
      reason: status,
    });
  });

  it('detects a goal regression with a lower-is-better product metric', () => {
    Object.assign(input.plans[1], { baseline: 80, target: 75, comparison: 'at-most' });
    expect(run()[1].evaluation).toMatchObject({
      status: 'regression',
      reason: 'goal-worse-than-baseline',
    });
  });

  it('cannot pass a downstream check using a zero target or a lower-is-better rate', () => {
    Object.assign(input.plans[0], { baseline: 0, target: 0 });
    expect(() => run()).toThrow('Invalid plan 1 downstream rates.');
    Object.assign(input.plans[0], { baseline: 1, target: 0.9, comparison: 'at-most' });
    expect(() => run()).toThrow('Invalid plan 1 downstream rates.');
    Object.assign(input.plans[0], { baseline: 0, target: 1, comparison: 'at-least' });
    evidence.observations[2].status = 'failed';
    expect(run()[0].evaluation).toMatchObject({ status: 'missed-goal', goal: { mean: 0 } });
  });

  it('keeps a sparse decision when late or newly supplied on-time evidence arrives', () => {
    const delivered = input.samples.find((row) => row.id === 'cohort-b');
    input.samples = input.samples.filter((row) => row !== delivered);
    const first = run()[1];
    expect(first.evaluation.status).toBe('insufficient-samples');
    const original = readFileSync(join(stateDir, 'completion.json'), 'utf8');
    input.samples.push(delivered);
    const second = run(LATE)[1];
    expect(second.evaluation).toEqual(first.evaluation);
    expect(second.followUp).toEqual(first.followUp);
    expect(second.lateEvidence.samples).toBe(1);
    expect(readFileSync(join(stateDir, 'completion.json'), 'utf8')).toBe(original);
    input.plans[1].target = 99;
    expect(() => run(LATE)).toThrow('Invalid receipt or changed plan.');
  });

  it('uses unique observations, requires each guardrail, and enforces both time bounds', () => {
    const sample = input.samples.find((row) => row.id === 'errors-a');
    input.samples = input.samples.filter((row) => row.id !== 'errors-b');
    input.samples.push(sample);
    input.samples.push({ ...sample, id: 'before', occurredAt: '2026-12-02T00:59:59Z' });
    input.samples.push({ ...sample, id: 'boundary', occurredAt: CUTOFF, observedAt: CUTOFF });
    const result = run()[1];
    expect(result.evaluation).toMatchObject({
      status: 'insufficient-samples',
      guardrails: [{ observations: 1, passed: null }],
    });
  });

  it('rejects stale and late release proof', () => {
    evidence.observations[1].target = '@example/cli@1.2.2';
    evidence.observations[6].observedAt = '2026-12-02T02:00:00Z';
    evidence.observations[7].observedAt = '2026-12-02T03:00:00Z';
    for (const result of run().slice(0, 2)) {
      expect(result.evaluation).toMatchObject({
        status: 'insufficient-evidence',
        reason: 'release-unverified-at-window-start',
      });
    }
  });

  it('requires merge proof for the exact planned SHA', () => {
    evidence.observations[0].mergeSha = 'e'.repeat(40);
    evidence.observations[0].target = 'e'.repeat(40);
    expect(run()[0].evaluation).toMatchObject({
      status: 'insufficient-evidence',
      reason: 'release-unverified-at-window-start',
    });
  });

  it('treats contradictory latest downstream evidence as unresolved and excludes an exact-close observation', () => {
    const check = evidence.observations[2];
    evidence.observations.push({ ...check, status: 'failed', proofRef: 'synthetic/contradiction' });
    evidence.observations.push({ ...check, observedAt: CUTOFF, proofRef: 'synthetic/boundary' });
    const cli = run()[0];
    expect(cli.evaluation.status).toBe('insufficient-evidence');
    expect(cli.lateEvidence.postWindowDownstreamObservations).toBe(1);
  });

  it('uses the same exclusive evidence cutoff for metric and downstream checks', () => {
    input.samples.find((row) => row.id === 'cohort-b').observedAt = CUTOFF;
    const check = evidence.observations[2];
    const correction = { ...check, status: 'failed', observedAt: CUTOFF };
    evidence.observations.push(correction, correction);
    const [cli, product] = run();
    expect(cli.evaluation.status).toBe('success');
    expect(cli.lateEvidence.postWindowDownstreamObservations).toBe(1);
    expect(product.evaluation.status).toBe('insufficient-samples');
    expect(product.lateEvidence.samples).toBe(1);
  });

  it('starts incident tracking when release evidence arrives after the frozen goal decision', () => {
    evidence.observations[6].observedAt = '2026-12-04T00:00:00Z';
    evidence.observations[7].observedAt = '2026-12-04T00:45:00Z';
    const first = run()[1];
    expect(first.evaluation.status).toBe('insufficient-evidence');
    expect(first.sevenDay.coverage).toBe('unknown-release');
    const after = run(LATE)[1];
    expect(after.evaluation).toEqual(first.evaluation);
    expect(after.sevenDay).toMatchObject({
      startsAt: '2026-12-04T00:00:00.000Z',
      coverage: 'open',
      observedReopens: 0,
      observedRegressions: 2,
    });
  });

  it('rejects malformed receipt evaluations and follow-ups', () => {
    run();
    const file = join(stateDir, 'completion.json');
    const receipt = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...receipt, evaluation: { status: 'success' } }));
    expect(() => run()).toThrow('Invalid receipt evaluation.');
    writeFileSync(file, JSON.stringify({ ...receipt, followUp: { id: 'fake-follow-up' } }));
    expect(() => run()).toThrow('Invalid receipt follow-up.');
  });

  it('publishes one receipt and one stable follow-up key across concurrent CLI retries', async () => {
    input.plans = [input.plans[1]];
    input.samples = input.samples.filter((row) => row.pilotId === 'completion');
    input.plans[0].target = 99;
    const args = [
      script,
      '--input',
      writeInput(),
      '--outcome-evidence',
      evidenceFile,
      '--state-dir',
      stateDir,
    ];
    const calls = ['2026-12-03T01:01:00Z', '2026-12-03T01:00:30Z', '2026-12-03T01:00:59Z'];
    const reports = await Promise.all(
      calls.map(async (asOf, index) => {
        const capture = join(stateDir, `capture-${index}`);
        const fd = openSync(capture, 'w');
        try {
          const child = spawn(process.execPath, [...args, '--as-of', asOf], {
            stdio: ['ignore', fd, fd],
          });
          const [code, signal] = await once(child, 'close');
          const output = readFileSync(capture, 'utf8');
          expect(signal).toBeNull();
          expect(code, output).toBe(0);
          return JSON.parse(output).windows[0];
        } finally {
          closeSync(fd);
          rmSync(capture, { force: true });
        }
      })
    );
    expect(reports.map((report) => report.followUp.id)).toEqual(
      Array(3).fill('outcome-window/completion')
    );
    expect(reports.every((report) => report.evaluation.status === 'missed-goal')).toBe(true);
    expect(readdirSync(stateDir).sort()).toEqual(['completion.json', 'input.json']);
  });
});
