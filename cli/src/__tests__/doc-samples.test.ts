import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintDossier } from '@ai-dossier/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerValidateCommand } from '../commands/validate';
import { createTestProgram } from './helpers/test-utils';

const ROOT = path.resolve(__dirname, '../../..');

/** The hand-written samples that the docs tell readers to copy and validate. */
const PAGES = ['README.md', 'docs/tutorials/your-first-dossier.md'];

describe.each(PAGES)('sample dossier in %s', (page) => {
  let dir: string;
  let sample: string;

  beforeEach(() => {
    const match = /```markdown\r?\n(---dossier[\s\S]*?)```/.exec(
      fs.readFileSync(path.join(ROOT, page), 'utf8')
    );
    if (!match) throw new Error(`No ---dossier sample found in ${page}`);
    sample = match[1];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-sample-'));
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('passes ai-dossier validate', async () => {
    const file = path.join(dir, 'sample.ds.md');
    fs.writeFileSync(file, sample);
    const program = createTestProgram();
    registerValidateCommand(program);

    await expect(
      program.parseAsync(['node', 'dossier', 'validate', file, '--strict'])
    ).rejects.toThrow('process.exit(0)');

    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Valid'));
  });

  it('has no lint error except the checksum it does not carry yet', () => {
    const errors = lintDossier(sample).diagnostics.filter((d) => d.severity === 'error');
    expect(errors.filter((d) => !/checksum/i.test(d.message))).toEqual([]);
  });
});
