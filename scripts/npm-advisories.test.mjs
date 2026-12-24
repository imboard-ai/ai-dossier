// Runs the real action script against a throwaway Git repository, a fake `npm` that prints reports
// in npm's own shape, and a local stand-in for the GitHub API. Nothing leaves this machine.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const script = join(root, '.github/actions/npm-advisories/audit.mjs');
// zero-trust is the workspace that declares semver.
const zeroTrust = new URL('../packages/zero-trust/package.json', import.meta.url);
const SEMVER = dirname(createRequire(zeroTrust).resolve('semver/package.json'));
const TITLE = 'npm audit: advisories in production dependencies (.)';

// Reports as npm does: an entry per package name (not folder name), with the advisories that apply
// to at least one production copy, and one list of affected copies for all of them. Also adds a
// dependent that only names the package. FAIL is `<side>:<kind>`, for a side of the pull request;
// the daily scan is `current`. Like npm, it obeys --omit, --no-workspaces and the offline setting.
// It needs --prefix, and writes what it was given to CALLS.
const FAKE_NPM = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync } = require('node:fs');
const semver = require('semver');
const arg = (name, or) => process.argv.find((a) => a.startsWith(name + '='))?.split('=')[1] ?? or;
const dir = arg('--prefix', process.cwd());
const [side, kind] = (process.env.FAIL ?? '').split(':');
const has = (name) => process.argv.includes(name);
const call = {
  side: /npm-advisories-[^/]+.base(.|$)/.test(dir) ? 'base' : 'current',
  npmrc: existsSync(dir + '/.npmrc') ? readFileSync(dir + '/.npmrc', 'utf8') : null,
  cache: arg('--cache'),
  token: Object.entries(process.env).filter(([, v]) => v === 't0ken').map(([k]) => k),
};
appendFileSync(process.env.CALLS, JSON.stringify(call) + '\\n');
if (has('--json') && !arg('--prefix')) process.exit(3);
if (process.env.npm_config_offline === 'true' && !has('--no-offline')) {
  process.stdout.write('{"auditReportVersion":2,"vulnerabilities":{},"metadata":{}}');
  process.exit(0);
}
if (side === call.side) {
  const [status, out] = JSON.parse(process.env.FAILURES)[kind];
  process.stderr.write('npm error ::error::from npm\\n');
  process.stdout.write(out);
  process.exit(status);
}
const levels = ['info', 'low', 'moderate', 'high', 'critical'];
const known = JSON.parse(process.env.ADVISORIES);
const copies = {};
for (const [path, entry] of Object.entries(JSON.parse(readFileSync(dir + '/package-lock.json')).packages)) {
  if (!path || entry.link || has('--no-workspaces')) continue;
  if (entry.dev && has('--omit=dev')) continue;
  (copies[entry.name ?? path.split('node_modules/').at(-1)] ??= []).push([path, entry.version]);
}
const vulnerabilities = {};
let worst = -1;
for (const [name, list] of Object.entries(copies)) {
  const hit = (a) => list.filter(([, v]) => semver.satisfies(v, a.range, { includePrerelease: true, loose: true }));
  const via = (known[name] ?? []).filter((a) => hit(a).length > 0);
  if (via.length === 0) continue;
  const level = Math.max(...via.map((a) => levels.indexOf(a.severity)));
  worst = Math.max(worst, level);
  const nodes = [...new Set(via.flatMap(hit).map(([path]) => path))];
  vulnerabilities[name] = { name, severity: levels[level], via, nodes };
  vulnerabilities['uses-' + name] = { name: 'uses-' + name, severity: levels[level], via: [name], nodes: [] };
}
process.stdout.write(JSON.stringify({ auditReportVersion: 2, vulnerabilities, metadata: {} }));
process.exitCode = worst >= levels.indexOf(arg('--audit-level', 'low')) ? 1 : 0;
`;
/** A report with one high advisory on `old`, with the given `range` and `nodes`. */
const report = (range, nodes) => [
  1,
  JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities: {
      old: {
        severity: 'high',
        via: [{ url: 'GHSA-aaaa-aaaa-aaaa', severity: 'high', range }],
        nodes,
      },
    },
  }),
];
const FAILURES = {
  'npm error': [1, '{"error":{"code":"ENOLOCK","summary":"no lockfile"}}'],
  'unreachable registry': [1, '{"message":"request failed, reason: ECONNREFUSED","error":{}}'],
  'no output': [1, ''],
  'output that is not JSON': [0, '<html>'],
  'an unknown report version': [0, '{"auditReportVersion":3,"vulnerabilities":{}}'],
  'an unreadable entry': [
    1,
    '{"auditReportVersion":2,"vulnerabilities":{"a":{"severity":"high"}}}',
  ],
  'an unnamed advisory': [
    1,
    '{"auditReportVersion":2,"vulnerabilities":{"a":{"severity":"high","via":[{"severity":"high"}],"nodes":[]}}}',
  ],
  'a severity without its advisory': [
    1,
    '{"auditReportVersion":2,"vulnerabilities":{"a":{"severity":"high","via":["a"],"nodes":[]}}}',
  ],
  'an advisory without a range': report(undefined, ['node_modules/old']),
  'a range that cannot be parsed': report('not a range', ['node_modules/old']),
  'an advisory that lists no copy': report('<2.0.0', []),
  'a copy that is not in the lockfile': report('<2.0.0', ['node_modules/gone']),
  'a copy whose version cannot be parsed': report('*', ['node_modules/odd']),
  'copies that are all outside the range': report('>=5.0.0', ['node_modules/old']),
  'a failure with an empty report': [1, '{"auditReportVersion":2,"vulnerabilities":{}}'],
};

const advisory = (id, range, severity = 'high', title = `${id} title`) => ({
  source: 1,
  range,
  title,
  url: `https://github.com/advisories/GHSA-${id}-${id}-${id}`,
  severity,
});
const ADVISORIES = {
  // Two advisories with different ranges, like qs: a copy of 2.x has only the moderate one.
  old: [advisory('aaaa', '<2.0.0'), advisory('dddd', '<2.5.0', 'moderate')],
  new: [advisory('bbbb', '<2.0.0', 'critical')],
  mild: [advisory('cccc', '<2.0.0', 'moderate'), advisory('cccc', '>=2.0.0 <3.0.0', 'high')],
};
const OLD = 'GHSA-aaaa-aaaa-aaaa';
const nested = 'x/node_modules/old';
const NEW = 'GHSA-bbbb-bbbb-bbbb';

let temp;
let repo;
let env;

const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
function write(path, content) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}
/** `packages` maps a package name, or a path inside node_modules, to a version or a lock entry. */
function lock(packages, folder = '.') {
  const entries = Object.entries(packages).map(([name, entry]) => [
    `node_modules/${name}`,
    typeof entry === 'string' ? { version: entry } : entry,
  ]);
  write(`${folder}/package.json`, '{}');
  write(
    `${folder}/package-lock.json`,
    JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(entries) } })
  );
}
function commit(message) {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
}
/** Leaves the checkout on the merge commit that GitHub makes for a pull request. */
function pullRequest(before, after) {
  before();
  commit('base');
  git('checkout', '-q', '-B', 'pr');
  after();
  commit('change');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  env.GITHUB_SHA = git('rev-parse', 'HEAD');
}
function run(extra = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [script], { cwd: repo, env: { ...env, ...extra } });
    let out = '';
    const collect = (data) => {
      out += data;
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('close', (status) => done({ status, out }));
  });
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'npm-advisories-test-'));
  repo = join(temp, 'repo');
  mkdirSync(join(temp, 'bin'));
  mkdirSync(repo);
  writeFileSync(join(temp, 'bin/npm'), FAKE_NPM);
  chmodSync(join(temp, 'bin/npm'), 0o755);
  // npm ships the semver that the action loads.
  mkdirSync(join(temp, 'bin/node_modules'));
  symlinkSync(SEMVER, join(temp, 'bin/node_modules/semver'));
  env = {
    PATH: [join(temp, 'bin'), dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: temp,
    TMPDIR: temp,
    CALLS: join(temp, 'calls'),
    ADVISORIES: JSON.stringify(ADVISORIES),
    FAILURES: JSON.stringify(FAILURES),
    MODE: 'pr',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'o/r',
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 't');
  git('config', 'user.email', 't@example.com');
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));
const npmCalls = () =>
  readFileSync(join(temp, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

describe('mode pr', () => {
  it('passes an advisory that is already on the base, where plain npm audit fails', async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => write('README.md', 'docs only')
    );
    const plain = spawnSync('npm', ['audit', '--omit=dev', '--audit-level=high'], {
      cwd: repo,
      env,
    });
    expect(plain.status).toBe(1);

    const { status, out } = await run();
    expect(status, out).toBe(0);
    expect(out).toContain(`${OLD} old@1.0.0 (high)`);
    expect(out).toContain('https://github.com/o/r/issues?q=is%3Aissue%20in%3Atitle');
    expect(out).not.toContain('::error::');
  });

  it('fails an advisory the pull request adds, and names only that one as added', async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => lock({ old: '1.0.0', new: '1.0.0' })
    );
    const { status, out } = await run();
    expect(status, out).toBe(1);
    expect(out).toMatch(
      new RegExp(`::error::npm advisories added by this pull request: 1.*\\n +${NEW} new@1.0.0`)
    );
  });

  // `old` 1.x has a high advisory; 2.0.0 has only a moderate one; 3.0.0 is fixed.
  const moves = {
    'passes a new copy that only has an advisory below the threshold': [
      { old: '1.0.0' },
      { old: '1.0.0', [nested]: '2.0.0' },
      0,
    ],
    'passes a fixed copy added next to a vulnerable one': [
      { old: '1.0.0' },
      { old: '1.0.0', [nested]: '3.0.0' },
      0,
    ],
    'passes when the fixed copy goes and the vulnerable one stays': [
      { old: '1.0.0', [nested]: '3.0.0' },
      { old: '1.0.0' },
      0,
    ],
    'fails a move from one vulnerable version to another': [{ old: '1.0.0' }, { old: '1.1.0' }, 1],
    'fails a second vulnerable version': [{ old: '1.0.0' }, { old: '1.0.0', [nested]: '1.1.0' }, 1],
    'passes the same vulnerable version moved to another path': [
      { old: '3.0.0', [nested]: '1.0.0' },
      { old: '3.0.0', 'y/node_modules/old': '1.0.0' },
      0,
    ],
    // A known limit, in the README: install paths are not compared.
    'passes a vulnerable version the base has, now used directly': [
      { old: '3.0.0', [nested]: '1.0.0' },
      { old: '1.0.0' },
      0,
    ],
    'fails a vulnerable prerelease': [{ old: '1.0.0' }, { old: '2.0.0-beta.1' }, 1],
    'fails a vulnerable bundled copy': [
      { old: '1.0.0' },
      { old: '1.0.0', [nested]: { version: '1.1.0', inBundle: true } },
      1,
    ],
    'fails a vulnerable version behind an alias': [
      { old: '1.0.0' },
      { old: '1.0.0', other: { name: 'old', version: '1.1.0' } },
      1,
    ],
    'passes an alias of a vulnerable version the base has': [
      { old: '1.0.0' },
      { old: '3.0.0', other: { name: 'old', version: '1.0.0' } },
      0,
    ],
    'fails a version the base has only as a dev dependency': [
      { old: { version: '1.0.0', dev: true } },
      { old: '1.0.0' },
      1,
    ],
  };
  for (const [name, [before, after, expected]] of Object.entries(moves)) {
    it(name, async () => {
      pullRequest(
        () => lock(before),
        () => lock(after)
      );
      const { status, out } = await run();
      expect(status, out).toBe(expected);
    });
  }

  // npm lists an affected and a fixed prerelease together when the releases around them are
  // affected. Seen with npm 10 and storybook 11.0.0-alpha.1 and 11.0.0-alpha.9.
  describe('a listed copy outside every range', () => {
    const before = { old: '1.0.0-beta.1', [nested]: '1.0.0-beta.9' };
    const both = ['node_modules/old', `node_modules/${nested}`];
    const FAIL = 'current:custom';
    const custom = (vulnerabilities) =>
      JSON.stringify({ custom: [1, JSON.stringify({ auditReportVersion: 2, vulnerabilities })] });
    const prerelease = {
      FAIL,
      FAILURES: JSON.stringify({ custom: report('<1.0.0-beta.6', both) }),
    };

    it('is ignored, and named in the log', async () => {
      pullRequest(
        () => lock(before),
        () => write('README.md', 'docs only')
      );
      const { status, out } = await run(prerelease);
      expect(status, out).toBe(0);
      expect(out).toMatch(/^Not counted, current side: npm lists old@1\.0\.0-beta\.9, but/m);
      expect(out).toContain(`${OLD} old@1.0.0-beta.1 (high)`);
    });

    it('does not hide an affected copy that the pull request adds', async () => {
      pullRequest(
        () => lock({}),
        () => lock(before)
      );
      const { status, out } = await run(prerelease);
      expect(status, out).toBe(1);
      expect(out).toMatch(
        new RegExp(`added by this pull request: 1\\..*\\n +${OLD} old@1.0.0-beta.1 `)
      );
    });

    it('is not a broken scan when a dependency explains the rating', async () => {
      pullRequest(
        () => lock({ old: '3.0.0', new: '1.0.0' }),
        () => write('README.md', 'docs only')
      );
      const high = (name, via) => ({ severity: 'high', via, nodes: [`node_modules/${name}`] });
      const FAILURES = custom({
        old: high('old', [advisory('aaaa', '<2.0.0'), 'new']),
        new: high('new', [advisory('bbbb', '<2.0.0')]),
      });
      const { status, out } = await run({ FAIL, FAILURES });
      expect(status, out).toBe(0);
      expect(out).toContain('npm lists old@3.0.0, but');
    });

    it('is a broken scan when nothing explains the rating, beside a real finding', async () => {
      pullRequest(
        () => lock({ old: '3.0.0', new: '1.0.0' }),
        () => write('README.md', 'docs only')
      );
      const high = (name, via) => ({ severity: 'high', via, nodes: [`node_modules/${name}`] });
      const FAILURES = custom({
        old: high('old', [advisory('aaaa', '<2.0.0')]),
        new: high('new', [advisory('bbbb', '<2.0.0')]),
      });
      const { status, out } = await run({ FAIL, FAILURES });
      expect(status, out).toBe(2);
      expect(out).toContain('rates old high, but no locked version');
    });

    it('is not a broken scan below the threshold', async () => {
      pullRequest(
        () => lock({ old: '3.0.0' }),
        () => write('README.md', 'docs only')
      );
      const via = [advisory('dddd', '<2.0.0', 'moderate')];
      const FAILURES = custom({ old: { severity: 'moderate', via, nodes: ['node_modules/old'] } });
      const { status, out } = await run({ FAIL, FAILURES });
      expect(status, out).toBe(0);
    });
  });

  // npm 10 lists node_modules/old too, a link that has no version in the lockfile.
  it('passes a workspace that has the name and version of a vulnerable package', async () => {
    pullRequest(
      () => {
        write('package.json', '{"workspaces":["p/old"]}');
        write('p/old/package.json', '{"name":"old","version":"1.0.0"}');
        const packages = {
          '': {},
          'node_modules/old': { resolved: 'p/old', link: true },
          'p/old': { name: 'old', version: '1.0.0' },
        };
        write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages }));
      },
      () => write('README.md', 'docs only')
    );
    const FAILURES = JSON.stringify({ npm10: report('<2.0.0', ['node_modules/old', 'p/old']) });
    const { status, out } = await run({ FAIL: 'current:npm10', FAILURES });
    expect(status, out).toBe(0);
    expect(out).toContain(`${OLD} old@1.0.0 (high)`);
  });

  // The lockfiles are what npm 10 writes: the old folder's entry stays, marked extraneous.
  describe('a workspace', () => {
    const stale = { version: '1.0.0', extraneous: true, dependencies: { old: '1.0.0' } };
    const workspaces = (folders, packages) => {
      const root = { name: 't', version: '1.0.0', workspaces: ['p/*'] };
      write('package.json', JSON.stringify(root));
      for (const [folder, name] of Object.entries(folders)) {
        const manifest = { name, version: '1.0.0', dependencies: { old: '1.0.0' } };
        write(`${folder}/package.json`, JSON.stringify(manifest));
        packages[`node_modules/${name}`] = { resolved: folder, link: true };
        // npm writes the name only when it differs from the folder's.
        packages[folder] = {
          ...(folder.endsWith(`/${name}`) ? {} : { name }),
          version: '1.0.0',
          dependencies: { old: '1.0.0' },
        };
      }
      const all = { '': root, ...packages };
      write(
        'package-lock.json',
        JSON.stringify({ lockfileVersion: 3, requires: true, packages: all })
      );
    };
    const onBase = () => workspaces({ 'p/a': 'a' }, { 'node_modules/old': { version: '1.0.0' } });
    const changes = {
      deletes: (more) => workspaces({}, { 'p/a': stale, ...more }),
      renames: (more) =>
        workspaces(
          { 'p/a2': 'a' },
          { 'node_modules/old': { version: '1.0.0' }, 'p/a': stale, ...more }
        ),
    };
    for (const [verb, change] of Object.entries(changes)) {
      it(`passes when the pull request ${verb} it, and still finds a new vulnerable version`, async () => {
        const inPr = (more) => () => {
          rmSync(join(repo, 'p/a'), { recursive: true });
          change(more);
        };
        pullRequest(onBase, inPr({}));
        const { status, out } = await run();
        expect(status, out).toBe(0);
        expect(out).toContain('This pull request adds no vulnerable version.');

        pullRequest(onBase, inPr({ 'node_modules/new': { version: '1.0.0' } }));
        const worse = await run();
        expect(worse.status, worse.out).toBe(1);
        expect(worse.out).toContain(`${NEW} new@1.0.0`);
      });
    }

    it('is still a broken scan when it is not marked extraneous and has no package.json', async () => {
      pullRequest(onBase, () => rmSync(join(repo, 'p/a'), { recursive: true }));
      const { status, out } = await run();
      expect(status, out).toBe(2);
      expect(out).toContain('the current side has no p/a/package.json');
    });
  });

  // npm's --no-workspaces would leave this one out.
  it("fails a vulnerable dependency of a workspace, in the root's lockfile", async () => {
    pullRequest(
      () => lock({}),
      () => {
        write('packages/a/package.json', '{"name":"a","dependencies":{"new":"1.0.0"}}');
        const packages = {
          '': { workspaces: ['packages/a'] },
          'node_modules/a': { resolved: 'packages/a', link: true },
          'node_modules/new': { version: '1.0.0' },
          'packages/a': { dependencies: { new: '1.0.0' } },
        };
        write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages }));
      }
    );
    const { status, out } = await run();
    expect(status, out).toBe(1);
    expect(out).toContain(`${NEW} new@1.0.0`);
  });

  it("uses the base's .npmrc on both sides, also when the base has none", async () => {
    pullRequest(
      () => lock({}),
      () => write('.npmrc', 'workspaces=true')
    );
    expect((await run()).status).toBe(0);
    expect(npmCalls().map((c) => [c.side, c.npmrc])).toEqual([
      ['current', null],
      ['base', null],
    ]);

    pullRequest(
      () => {},
      () => write('.npmrc', 'registry=https://example.com')
    );
    expect((await run()).status).toBe(0);
    const second = npmCalls().slice(2);
    expect(second.map((c) => [c.side, c.npmrc])).toEqual([
      ['current', 'workspaces=true'],
      ['base', 'workspaces=true'],
    ]);
  });

  it('gives npm a cache of its own for each run, and leaves nothing behind', async () => {
    pullRequest(
      () => lock({}),
      () => write('README.md', 'docs only')
    );
    await run();
    await run();
    const caches = npmCalls().map((c) => c.cache);
    expect(caches).toHaveLength(4);
    expect(caches[0]).toMatch(/npm-advisories-[^/]+\/npm-cache$/);
    expect(caches[1]).toBe(caches[0]);
    expect(caches[2]).not.toBe(caches[0]);
    // `temp` itself also starts with npm-advisories-, but is not inside itself.
    expect(readdirSync(temp).filter((name) => name.startsWith('npm-advisories-'))).toEqual([]);
  });

  it('audits online when npm is set to offline', async () => {
    pullRequest(
      () => lock({}),
      () => lock({ new: '1.0.0' })
    );
    expect((await run({ npm_config_offline: 'true' })).status).toBe(1);
  });

  it('counts an advisory with overlapping ranges once, at its highest severity', async () => {
    pullRequest(
      () => lock({}),
      () => lock({ new: '1.0.0' })
    );
    const twice = [advisory('bbbb', '<2.0.0', 'critical'), advisory('bbbb', '<3.0.0', 'high')];
    for (const list of [twice, twice.toReversed()]) {
      const { out } = await run({ ADVISORIES: JSON.stringify({ new: list }) });
      expect(out).toContain('added by this pull request: 1.');
      expect(out).toContain('new@1.0.0 (critical)');
    }
  });

  it('names the version that is new, not the one the base has', async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => lock({ old: '1.0.0', [nested]: '1.1.0' })
    );
    const { out } = await run();
    expect(out).toMatch(new RegExp(`Already on the base.*\\n +${OLD} old@1.0.0 `));
    expect(out).toMatch(new RegExp(`added by this pull request: 1\\..*\\n +${OLD} old@1.1.0 `));
  });

  it('passes when the pull request removes the advisory', async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => lock({ old: '3.0.0' })
    );
    const { status, out } = await run();
    expect(status, out).toBe(0);
    expect(out).toContain('base 1, this pull request 0');
  });

  it('counts an advisory that crosses the threshold only on the pull request side as added', async () => {
    pullRequest(
      () => lock({ mild: '1.0.0' }),
      () => lock({ mild: '2.0.0' })
    );
    const { status, out } = await run();
    expect(status, out).toBe(1);
    expect(out).toContain('added by this pull request: 1');
  });

  it('ignores advisories below the threshold, and lets the caller move the threshold', async () => {
    pullRequest(
      () => lock({}),
      () => lock({ mild: '1.0.0' })
    );
    expect((await run()).status).toBe(0);
    expect((await run({ SEVERITY: 'moderate' })).status).toBe(1);
  });

  it('ignores dev dependencies, until one becomes a production dependency', async () => {
    const dev = (version) => ({ version, dev: true });
    pullRequest(
      () => lock({ old: '1.0.0', 'x/node_modules/old': dev('2.0.0') }),
      () => lock({ old: '1.0.0', 'x/node_modules/old': dev('1.1.0'), new: dev('1.0.0') })
    );
    expect((await run()).status).toBe(0);
    pullRequest(
      () => {},
      () => lock({ old: '1.0.0', new: '1.0.0' })
    );
    expect((await run()).status).toBe(1);
  });

  it('judges the lockfile of the folder it is given', async () => {
    pullRequest(
      () => lock({}, 'app'),
      () => lock({ new: '1.0.0' }, 'app')
    );
    const { status, out } = await run({ FOLDER: 'app' });
    expect(status, out).toBe(1);
    expect(out).toContain(NEW);
  });

  it('works in the shallow checkout that ci.yml makes', async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => write('README.md', 'docs only')
    );
    const clone = (depth) => {
      const path = join(temp, `depth-${depth}`);
      execFileSync('git', ['clone', '-q', '--depth', depth, `file://${repo}`, path]);
      return path;
    };
    repo = clone('2');
    expect((await run()).status).toBe(0);
    repo = clone('1');
    const { status, out } = await run();
    expect(status).toBe(2);
    expect(out).toContain('fetch-depth: 2');
  });

  it('keeps untrusted advisory text on its own line', async () => {
    const hostile = advisory(
      'bbbb',
      '*',
      'high',
      'x\n::error::forged\r\n::stop-commands::y ##[error]z'
    );
    pullRequest(
      () => lock({}),
      () => lock({ new: '1.0.0' })
    );
    const { out } = await run({ ADVISORIES: JSON.stringify({ new: [hostile] }) });
    expect(out).not.toMatch(/^\s*::(error::forged|stop-commands)|##\[/m);
    expect(out).toContain(NEW);
  });
});

describe('a broken scan', () => {
  for (const side of ['current', 'base']) {
    for (const kind of Object.keys(FAILURES)) {
      it(`fails the pull request step: ${kind}, ${side} side`, async () => {
        pullRequest(
          () => lock({ old: '1.0.0', odd: 'one' }),
          () => write('README.md', 'docs only')
        );
        const { status, out } = await run({ FAIL: `${side}:${kind}` });
        expect(status, out).toBe(2);
        expect(out).toContain('::error::The advisory scan is broken');
        expect(out).toContain(`the ${side} lockfile`);
        expect(out).not.toMatch(/adds no vulnerable version|^::error::from npm/m);
      });
    }
  }

  const cases = {
    'no base lockfile': [
      () => write('a', ''),
      () => lock({ old: '1.0.0' }),
      'the base has no package-lock.json to compare with',
    ],
    'no current lockfile': [() => lock({}), () => rmSync(join(repo, 'package-lock.json'))],
    'an unreadable base lockfile': [() => write('package-lock.json', '{'), () => lock({})],
    'an unreadable current lockfile': [() => lock({}), () => write('package-lock.json', '{')],
    // npm would rate the workspace's dependencies "dev" and report nothing.
    'a workspace without package.json': [
      () => lock({}),
      () => write('package-lock.json', '{"packages":{"":{},"packages/a":{}}}'),
    ],
  };
  for (const [name, [before, after, message = '']] of Object.entries(cases)) {
    it(`fails the pull request step: ${name}`, async () => {
      pullRequest(before, after);
      const { status, out } = await run();
      expect(status, out).toBe(2);
      expect(out).toContain('::error::The advisory scan is broken');
      expect(out).toContain(message);
    });
  }

  it("fails when npm's semver cannot be loaded, whatever the project has installed", async () => {
    pullRequest(
      () => lock({ old: '1.0.0' }),
      () => write('README.md', 'docs only')
    );
    mkdirSync(join(repo, 'node_modules'));
    symlinkSync(SEMVER, join(repo, 'node_modules/semver'));
    rmSync(join(temp, 'bin/node_modules'), { recursive: true });
    const { status, out } = await run();
    expect(status, out).toBe(2);
    expect(out).toMatch(/::error::The advisory scan is broken.*semver/);
  });

  it('refuses a checkout whose first parent is not the base', async () => {
    pullRequest(
      () => lock({}),
      () => lock({ new: '1.0.0' })
    );
    expect((await run({ GITHUB_EVENT_NAME: 'push' })).status).toBe(2);
    expect((await run({ GITHUB_SHA: git('rev-parse', 'HEAD^2') })).status).toBe(2);
  });

  it('refuses a wrong mode, folder or severity', async () => {
    pullRequest(
      () => lock({}),
      () => write('README.md', 'docs only')
    );
    expect((await run()).status).toBe(0);
    for (const [input, message] of [
      [{ MODE: 'other' }, 'mode must be pr or full'],
      [{ FOLDER: 'missing' }, 'no folder missing'],
      [{ SEVERITY: 'hgih' }, 'severity must be one of'],
    ]) {
      const { status, out } = await run(input);
      expect(status, out).toBe(2);
      expect(out).toContain(message);
    }
  });

  it('refuses npm-shrinkwrap.json in both modes', async () => {
    pullRequest(
      () => lock({}),
      () => write('npm-shrinkwrap.json', '{}')
    );
    for (const mode of [{}, { MODE: 'full', TOKEN: 't0ken' }]) {
      const { status, out } = await run(mode);
      expect(status, out).toBe(2);
      expect(out).toContain('npm-shrinkwrap.json is not supported');
    }
  });
});

describe('mode full', () => {
  let api;
  let issues;
  let comments;
  let calls;
  let apiStatus;
  let failComments;

  beforeEach(async () => {
    issues = [];
    comments = [];
    calls = 0;
    apiStatus = 200;
    failComments = false;
    api = createServer(async (request, response) => {
      calls++;
      let text = '';
      for await (const chunk of request) text += chunk;
      const url = new URL(request.url, 'http://localhost');
      const [, number, sub] = /^\/repos\/o\/r\/issues(?:\/(\d+))?(\/comments)?$/.exec(url.pathname);
      let result = {};
      if (apiStatus !== 200 || request.headers.authorization !== 'Bearer t0ken') {
        response.statusCode = apiStatus === 200 ? 401 : apiStatus;
      } else if (request.method === 'GET') {
        const page = Number(url.searchParams.get('page'));
        result = issues
          .filter((i) => i.state === 'open' && i.creator === url.searchParams.get('creator'))
          .slice((page - 1) * 100, page * 100);
      } else if (sub && failComments) {
        response.statusCode = 502;
      } else if (sub) {
        comments.push([Number(number), JSON.parse(text).body]);
      } else if (number) {
        result = Object.assign(
          issues.find((i) => i.number === Number(number)),
          JSON.parse(text)
        );
      } else {
        result = issue(JSON.parse(text));
      }
      response.end(JSON.stringify(result));
    });
    await new Promise((listening) => api.listen(0, '127.0.0.1', listening));
    env = {
      ...env,
      MODE: 'full',
      TOKEN: 't0ken',
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_RUN_ID: '7',
      GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`,
    };
  });
  afterEach(() => new Promise((closed) => api.close(closed)));

  function issue(fields) {
    const created = {
      number: issues.length + 1,
      state: 'open',
      creator: 'github-actions[bot]',
      ...fields,
    };
    issues.push(created);
    return created;
  }
  function onMain(packages) {
    lock(packages);
    commit('main');
  }

  it('opens one issue, updates it, comments on a new advisory, and closes it when clean', async () => {
    onMain({ old: '1.0.0' });
    expect((await run()).status).toBe(0);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ title: TITLE, state: 'open' });
    expect(issues[0].body).toContain(`${OLD} in \`old\` \`1.0.0\`, high`);
    expect(issues[0].body).toContain('https://github.com/o/r/actions/runs/7');

    onMain({ old: '1.0.0' });
    expect((await run()).status).toBe(0);
    expect(issues).toHaveLength(1);
    expect(issues[0].body).toContain(git('rev-parse', 'HEAD'));
    expect(comments).toEqual([]);

    onMain({ old: '1.0.0', new: '1.0.0' });
    expect((await run()).status).toBe(0);
    expect(issues).toHaveLength(1);
    // The critical one first: a list that is too long is cut at the end.
    expect(issues[0].body.indexOf(NEW)).toBeGreaterThan(-1);
    expect(issues[0].body.indexOf(NEW)).toBeLessThan(issues[0].body.indexOf(OLD));
    expect(comments).toHaveLength(1);
    expect(comments[0][1]).toContain(NEW);
    expect(comments[0][1]).not.toContain(OLD);

    onMain({ old: '2.0.0' });
    expect((await run()).status).toBe(0);
    expect(issues).toHaveLength(1);
    expect(issues[0].state).toBe('closed');
    expect(comments).toHaveLength(2);
  });

  it('opens nothing when the lockfile is clean', async () => {
    onMain({ mild: '1.0.0' });
    expect((await run()).status).toBe(0);
    expect(issues).toEqual([]);
  });

  for (const kind of Object.keys(FAILURES)) {
    it(`a broken scan fails and leaves the open issue alone: ${kind}`, async () => {
      issue({ title: TITLE, body: 'as it was' });
      onMain({ old: '1.0.0', odd: 'one' });
      const { status, out } = await run({ FAIL: `current:${kind}` });
      expect(status, out).toBe(2);
      expect(calls).toBe(0);
      expect(issues[0]).toMatchObject({ state: 'open', body: 'as it was' });
    });
  }

  it('finds the tracking issue behind a page of others, and never touches a lookalike', async () => {
    issue({ title: TITLE, creator: 'someone', body: 'theirs' });
    for (let i = 0; i < 100; i++) issue({ title: `other ${i}` });
    const tracking = issue({ title: TITLE, body: '' });
    onMain({ old: '1.0.0' });
    await run();
    expect(issues).toHaveLength(102);
    expect(tracking.body).toContain(OLD);
    onMain({});
    await run();
    expect(tracking.state).toBe('closed');
    expect(issues[0]).toMatchObject({ state: 'open', body: 'theirs' });
  });

  it('fails when GitHub refuses, or when there is no token', async () => {
    onMain({ old: '1.0.0' });
    const noToken = await run({ TOKEN: '' });
    expect(noToken.status).toBe(2);
    expect(noToken.out).toContain('needs github-token');
    apiStatus = 403;
    const { status, out } = await run();
    expect(status).toBe(2);
    expect(out).toContain('GitHub answered 403');
  });

  it('announces a new advisory on the next run when the comment could not be posted', async () => {
    issue({ title: TITLE, body: 'nothing yet' });
    onMain({ old: '1.0.0' });
    failComments = true;
    expect((await run()).status).toBe(2);
    expect(issues[0].body).toBe('nothing yet');
    failComments = false;
    expect((await run()).status).toBe(0);
    expect(comments).toHaveLength(1);
    expect(issues[0].body).toContain(OLD);
  });

  it('does not give npm the token', async () => {
    onMain({ old: '1.0.0' });
    expect((await run()).status).toBe(0);
    expect(npmCalls().map((c) => c.token)).toEqual([[]]);
  });

  it('cuts a long list, and says so', async () => {
    const names = Array.from({ length: 101 }, (_, i) => `p${i}`);
    onMain(Object.fromEntries(names.map((name) => [name, '1.0.0'])));
    const known = Object.fromEntries(names.map((name) => [name, [advisory('aaaa', '*')]]));
    await run({ ADVISORIES: JSON.stringify(known) });
    expect(issues[0].body.match(/^- /gm)).toHaveLength(100);
    expect(issues[0].body).toContain('Only the first 100 are listed.');
  });

  it('keeps untrusted advisory text inside its code span', async () => {
    onMain({ new: '1.0.0' });
    const hostile = advisory('bbbb', '*', 'high', '`\n\n# Heading @someone `x`');
    await run({ ADVISORIES: JSON.stringify({ new: [hostile] }) });
    const row = issues[0].body.split('\n').find((line) => line.startsWith('- '));
    expect(row).toMatch(/, high: `[^`]*# Heading @someone[^`]*`$/);
  });
});

describe('the wiring', () => {
  const load = (path) => parse(readFileSync(join(root, path), 'utf8'));
  const action = './.github/actions/npm-advisories';
  const expression = (name) => `\${{ ${name} }}`;

  // A folder prefix whose lockfiles are left out, and why. A pull request that adds a folder's
  // first lockfile lists it here, and a later one audits it: the first has no base to compare with.
  const NOT_AUDITED = {
    'packages/zero-trust/fixtures/': 'test data',
  };

  it('audits every tracked lockfile in both workflows, or says why not', () => {
    const audits = (steps) => steps.filter((s) => s.uses === action);
    const onPullRequest = audits(load('.github/workflows/ci.yml').jobs.test.steps);
    const { strategy, steps } = load('.github/workflows/npm-advisories.yml').jobs.audit;
    expect(audits(steps).map((s) => s.with.folder)).toEqual([expression('matrix.folder')]);

    const files = execFileSync('git', ['ls-files', '-z', '*package-lock.json'], { cwd: root });
    const tracked = files.toString().split('\0').filter(Boolean).map(dirname);
    const excluded = (folder) =>
      Object.keys(NOT_AUDITED).some((prefix) => folder.startsWith(prefix));
    const expected = tracked.filter((folder) => !excluded(folder)).sort();
    expect(expected).toContain('.');
    expect(onPullRequest.map((s) => s.with.folder ?? '.').sort()).toEqual(expected);
    expect([...strategy.matrix.folder].sort()).toEqual(expected);
  });

  it('gives the pull request check a deep enough checkout and no write access or token', () => {
    const ci = load('.github/workflows/ci.yml');
    const { steps, permissions } = ci.jobs.test;
    expect(steps.filter((s) => s.uses === action)).toEqual([
      { name: 'Security audit', uses: action, with: { mode: 'pr' } },
      { name: 'Security audit (website)', uses: action, with: { mode: 'pr', folder: 'website' } },
    ]);
    expect(steps[0].with['fetch-depth']).toBe(2);
    expect(permissions ?? ci.permissions).toEqual({ contents: 'read' });
  });

  it('runs the full scan daily and by hand, on main only', () => {
    const daily = load('.github/workflows/npm-advisories.yml');
    expect(Object.keys(daily.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(daily.permissions).toEqual({ contents: 'read', issues: 'write' });
    expect(daily.jobs.audit.steps[0].with).toEqual({ ref: 'main', 'persist-credentials': false });
    expect(daily.jobs.audit.steps.at(-1)).toMatchObject({ uses: action, with: { mode: 'full' } });
  });

  it('passes inputs through the environment, never into the shell script', () => {
    const { inputs, runs } = load('.github/actions/npm-advisories/action.yml');
    expect(Object.keys(inputs)).toEqual(['mode', 'folder', 'severity', 'github-token']);
    expect(runs.steps).toEqual([
      {
        shell: 'bash',
        env: {
          MODE: expression('inputs.mode'),
          FOLDER: expression('inputs.folder'),
          SEVERITY: expression('inputs.severity'),
          TOKEN: expression('inputs.github-token'),
        },
        run: 'node "$GITHUB_ACTION_PATH/audit.mjs"',
      },
    ]);
  });
});
