import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const runner = fileURLToPath(new URL('./workflow-regression.mjs', import.meta.url));

function run(...args) {
  const root = fs.mkdtempSync(join(tmpdir(), 'workflow-regression-test-'));
  const stdout = join(root, 'stdout');
  const stderr = join(root, 'stderr');
  const descriptors = [fs.openSync(stdout, 'w'), fs.openSync(stderr, 'w')];
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', runner, ...args], {
      stdio: ['ignore', ...descriptors],
      timeout: 90_000,
    });
    if (result.error) throw result.error;
    expect(result.signal).toBe(null);
    expect(fs.readFileSync(stderr, 'utf8')).toBe('');
    return { status: result.status, report: JSON.parse(fs.readFileSync(stdout, 'utf8')) };
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('offline workflow regression runner', () => {
  it('detects each known failure and verifies its correction in two isolated runs', () => {
    const { status, report } = run();
    expect(status, JSON.stringify(report)).toBe(0);
    expect(report).toMatchObject({
      mode: 'offline',
      passed: true,
      schemaVersion: 1,
      fixtureVersion: '1.0.0',
      dossier: { name: 'walkthrough/codex-smoke-child', version: '1.0.0' },
      repeat: 2,
      firstAttempt: { knownFailuresDetected: 5, correctionsPassed: 5 },
      consistent: true,
    });
    expect(report.scenarios).toMatchObject([
      {
        id: 'stale-cli-shadowing',
        knownFailure: { selectedVersions: ['0.8.1', '0.93.5'], stale: true },
        corrected: { selectedVersion: '0.110.0-next.827.1', stale: false },
      },
      {
        id: 'false-green-check',
        knownFailure: { reportGreen: true, childExit: 17, gateGreen: false, failingAssertions: 1 },
        corrected: { reportGreen: true, childExit: 0, gateGreen: true, failingAssertions: 0 },
      },
      {
        id: 'unavailable-executor',
        knownFailure: { exit: 2, launches: 0, finalAnswer: false, auditedExit: 2 },
        corrected: { exit: 0, launches: 1, finalAnswer: true, auditedExit: 0 },
      },
      {
        id: 'interrupted-run',
        knownFailure: { exit: 143, launches: 1, finalAnswer: false, auditedExit: 143 },
        corrected: { exit: 0, launches: 1, finalAnswer: true, auditedExit: 0 },
      },
      {
        id: 'missing-downstream-proof',
        knownFailure: { phase: 'report', runId: 'r-1343-abcd', verified: [] },
        corrected: { phase: 'done', runId: 'r-1343-abcd', verified: ['issue-closed'] },
      },
    ]);
  }, 95_000);

  it('reports invalid options in JSON with a nonzero exit', () => {
    const { status, report } = run('--repeat', '0');
    expect(status).toBe(1);
    expect(report).toMatchObject({
      schemaVersion: 1,
      mode: 'offline',
      passed: false,
      error: expect.stringContaining('Usage:'),
    });
  });
});
