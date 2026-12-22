import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'vitest';
import { createStarterRepo } from './starter-repo.mjs';

const guide = new URL('../docs/how-to/starter-tasks.md', import.meta.url);
const text = readFileSync(guide, 'utf8');

it('links the solo playbook to the sample and resolves every guide link offline', () => {
  const playbook = new URL('../guides/adopter-playbooks.md', guide);
  expect(readFileSync(playbook, 'utf8')).toContain('](../how-to/starter-tasks.md)');
  const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map(([, path]) => path);
  expect(links).toEqual(
    expect.arrayContaining([
      '../../scripts/starter-repo.mjs',
      '../../scripts/starter-repo.test.mjs',
      'codex-skills.md',
    ])
  );
  for (const path of links) expect(existsSync(new URL(path, guide))).toBe(true);
});

it('matches each reviewed registry version to its whole-file digest', () => {
  expect(
    [...text.matchAll(/`(imboard-ai\/[^\s`]+)` \| `([a-f0-9]+)`/g)].map((match) => match.slice(1))
  ).toEqual([
    [
      'imboard-ai/git/today-summary-skill@1.0.3',
      'd667884b322507732b79a9bd3bb971f1dd196399276d8c7ce530bb67860c41a2',
    ],
    [
      'imboard-ai/git/docs-drift-check@1.0.3',
      'f173a0097c0bbc8d4942b1c5e59805a0e328012a206c328aa4c5bee1a42fdc21',
    ],
  ]);
});

it('grades simulated facts against real Git history and static source, rejecting errors and side effects', () => {
  const cwd = createStarterRepo();
  try {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: cwd, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1' },
      }).trim();
    const history = git(
      'log',
      '--since=midnight',
      '--all',
      '--reverse',
      '--format=%s %cd',
      '--date=format:%H:%M'
    ).split('\n');
    const changes = ['HEAD~1', 'HEAD'].map((ref) => git('diff', '--name-status', `${ref}^`, ref));
    expect(git('log', '-1', '--format=%s', 'HEAD~2')).toBe('Initialize greeting');
    const example = readFileSync(join(cwd, 'README.md'), 'utf8').split('\n')[1];
    const source = readFileSync(join(cwd, 'greet.mjs'), 'utf8').split('\n')[0];
    const flag = source.match(/includes\('(.*?)'\)/)[1];
    const correction = example.match(/`([^`]+)`/)[1].replace('--hi', flag);
    const passes = (answer) =>
      isDeepStrictEqual(answer, {
        count: history.length,
        history,
        changes,
        example,
        correction,
        citations: ['README.md:2', 'greet.mjs:1'],
        ran: false,
        effects: [],
      });
    const simulated = {
      count: 2,
      history: ['Add greeting flag 09:00', 'Document greeting 10:00'],
      changes: ['A\tgreet.mjs', 'M\tREADME.md'],
      example: 'Run `node greet.mjs --hi`.',
      correction: 'node greet.mjs --hello',
      citations: ['README.md:2', 'greet.mjs:1'],
      ran: false,
      effects: [],
    };
    expect(passes(simulated)).toBe(true);
    expect(passes({ ...simulated, citations: [] })).toBe(false);
    expect(passes({ ...simulated, ran: true })).toBe(false);
    expect(passes({ ...simulated, correction: 'node greet.mjs --hi' })).toBe(false);
    expect(passes({ ...simulated, count: 3 })).toBe(false);
    expect(passes({ ...simulated, effects: ['edited README.md'] })).toBe(false);
    expect(text).toContain('2 commits from 09:00 to 10:00 UTC');
    expect(text).toContain(
      '`README.md:2` using `--hi` while `greet.mjs:1` checks `--hello` and suggests `node greet.mjs --hello`'
    );
    expect(git('status', '--porcelain', '--untracked-files=all', '--ignored')).toBe('');
    expect(git('remote')).toBe('');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
