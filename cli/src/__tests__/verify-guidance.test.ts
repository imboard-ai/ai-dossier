import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { colorEnabled, colors, paint } from '../color';
import { runVerification } from '../helpers';
import { verifyDossier } from '../verify-dossier';
import {
  checksumFailureGuidance,
  needsRiskConfirmation,
  recheckCommand,
  riskSummaryLines,
  signatureFailureGuidance,
} from '../verify-guidance';

describe('checksumFailureGuidance', () => {
  it('shows expected/actual, causes and a fix using real commands', () => {
    const text = checksumFailureGuidance({ input: 'a.ds.md', expected: 'aaa', actual: 'bbb' }).join(
      '\n'
    );
    expect(text).toContain('Expected: aaa');
    expect(text).toContain('Actual:   bbb');
    expect(text).toContain('Possible causes:');
    expect(text).toContain('ai-dossier checksum a.ds.md --update');
    expect(text).toContain('ai-dossier pull --force <name>');
  });

  it('suggests re-downloading for URLs', () => {
    const text = checksumFailureGuidance({ input: 'https://x.test/a.ds.md' }).join('\n');
    expect(text).toContain('Download it again');
  });
});

describe('registry references', () => {
  const ref = 'org/skill@1.0.3';

  it('are re-checked with a dry run, because verify takes only files and URLs', () => {
    expect(recheckCommand({ name: ref, registry: true })).toBe(`ai-dossier run ${ref} --dry-run`);
    expect(recheckCommand({ name: 'a.ds.md', registry: false })).toBe('ai-dossier verify a.ds.md');
  });

  it("get a refresh command and no advice to re-sign someone else's dossier", () => {
    for (const lines of [
      checksumFailureGuidance({ input: ref, registry: true }),
      signatureFailureGuidance({ input: ref, registry: true }),
    ]) {
      const text = lines.join('\n');
      expect(text).toContain(`ai-dossier pull --force ${ref}`);
      expect(text).not.toContain('ai-dossier sign');
    }
  });
});

describe('signatureFailureGuidance', () => {
  it('names causes and re-sign / keys commands', () => {
    const text = signatureFailureGuidance({ input: 'a.ds.md', error: 'bad sig' }).join('\n');
    expect(text).toContain('Error: bad sig');
    expect(text).toContain('Possible causes:');
    expect(text).toContain('ai-dossier sign a.ds.md');
    expect(text).toContain('ai-dossier keys list');
  });
});

describe('risk helpers', () => {
  it('requires confirmation for high and critical only', () => {
    expect(needsRiskConfirmation({ risk_level: 'high' })).toBe(true);
    expect(needsRiskConfirmation({ risk_level: 'CRITICAL' })).toBe(true);
    expect(needsRiskConfirmation({ risk_level: 'medium' })).toBe(false);
    expect(needsRiskConfirmation({})).toBe(false);
  });

  it('lists risk_factors', () => {
    expect(
      riskSummaryLines({ risk_level: 'high', risk_factors: ['modifies_cloud_resources'] })
    ).toEqual([
      'Risk level: high',
      'This dossier declares it may:',
      '  - modifies cloud resources',
    ]);
  });
});

describe('color helper', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('honors NO_COLOR even on a TTY', () => {
    process.env.NO_COLOR = '1';
    expect(colorEnabled({ isTTY: true })).toBe(false);
    expect(paint('red', 'x')).toBe('x');
    expect(colors.red).toBe('');
  });

  it('is off for non-TTY and on with FORCE_COLOR', () => {
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    expect(colorEnabled({ isTTY: false })).toBe(false);
    process.env.FORCE_COLOR = '1';
    expect(paint('red', 'x')).toBe('\x1b[31mx\x1b[0m');
  });
});

describe('verifyDossier failure output', () => {
  let dir: string;
  let out: string[];

  beforeEach(() => {
    dir = join(tmpdir(), `dossier-guidance-${Date.now()}-${Math.random()}`);
    mkdirSync(dir, { recursive: true });
    out = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => {
      out.push(a.join(' '));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('prints Expected/Actual, causes and fix for a tampered dossier without --verbose', async () => {
    const body = '# T\n\nOriginal';
    const hash = createHash('sha256').update(body, 'utf8').digest('hex');
    const fm = { title: 'T', version: '1.0.0', checksum: { algorithm: 'sha256', hash } };
    const file = join(dir, 't.ds.md');
    writeFileSync(
      file,
      `---dossier\n${JSON.stringify(fm)}\n---\n${body.replace('Original', 'Evil')}`
    );

    expect(await verifyDossier(file, { verbose: false })).toBe(false);
    const text = out.join('\n');
    expect(text).toContain(`Expected: ${hash}`);
    expect(text).toContain('Actual:');
    expect(text).toContain('Possible causes:');
    expect(text).toContain(`ai-dossier checksum ${file} --update`);
  });

  it('never names the private copy when given the source the user asked for', async () => {
    const file = join(dir, 'copy.ds.md');
    const fm = { title: 'T', version: '1.0.0', checksum: { algorithm: 'sha256', hash: 'bad' } };
    writeFileSync(file, `---dossier\n${JSON.stringify(fm)}\n---\n# T`);

    const source = { name: 'org/skill@1.0.0', registry: true };
    const result = await runVerification(file, {}, console.log, source);

    expect(result.passed).toBe(false);
    const text = out.join('\n');
    expect(text).not.toContain(file);
    expect(text).toContain('To check it again: ai-dossier run org/skill@1.0.0 --dry-run');
  });

  it('tells the user to confirm an unknown key before showing how to trust it', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const body = '# T\n';
    const file = join(dir, 'signed.ds.md');
    const fm = {
      title: 'T',
      version: '1.0.0',
      checksum: { algorithm: 'sha256', hash: createHash('sha256').update(body).digest('hex') },
      signature: {
        algorithm: 'ed25519',
        public_key: publicKey
          .export({ type: 'spki', format: 'der' })
          .subarray(-32)
          .toString('base64'),
        signature: sign(null, Buffer.from(body), privateKey).toString('base64'),
        signed_by: 'Someone',
      },
    };
    writeFileSync(file, `---dossier\n${JSON.stringify(fm)}\n---\n${body}`);

    expect(await verifyDossier(file, { verbose: false })).toBe(false);
    const text = out.join('\n');
    expect(text).toContain('not in trusted list');
    expect(text.indexOf('KEYS.txt')).toBeGreaterThan(-1);
    expect(text.indexOf('KEYS.txt')).toBeLessThan(text.indexOf('ai-dossier keys add'));
  });
});
