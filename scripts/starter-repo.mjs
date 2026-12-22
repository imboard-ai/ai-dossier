import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export function createStarterRepo() {
  const cwd = mkdtempSync(join(tmpdir(), 'dossier-starter-'));
  try {
    initialize(cwd);
    return cwd;
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
}

function initialize(cwd) {
  // An inherited GIT_DIR or GIT_INDEX_FILE could redirect writes into the caller's repository.
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Example',
    GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_NAME: 'Example',
    GIT_COMMITTER_EMAIL: 'example@example.invalid',
  };
  const git = (...args) => execFileSync('git', args, { cwd, env });
  git('init', '--quiet', '--template=', '--initial-branch=main');
  function commit(file, content, message, date) {
    env.GIT_AUTHOR_DATE = date;
    env.GIT_COMMITTER_DATE = date;
    writeFileSync(join(cwd, file), content);
    git('add', file);
    git('commit', '-qm', message);
  }
  const today = new Date().toISOString().slice(0, 10);
  commit('README.md', '# Greeting\n', 'Initialize greeting', '2001-01-01T12:00:00Z');
  commit(
    'greet.mjs',
    "if (process.argv.includes('--hello')) console.log('Hello');\n",
    'Add greeting flag',
    `${today}T09:00:00Z`
  );
  commit(
    'README.md',
    '# Greeting\nRun `node greet.mjs --hi`.\n',
    'Document greeting',
    `${today}T10:00:00Z`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(createStarterRepo());
}
