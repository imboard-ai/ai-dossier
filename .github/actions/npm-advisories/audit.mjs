#!/usr/bin/env node
// Judges `npm audit` of one lockfile. See README.md in this folder.
//   MODE=pr    fail only for a vulnerable version that the pull request's base doesn't have
//   MODE=full  audit the whole lockfile and keep one tracking issue up to date
// Exit: 0 fine, 1 the pull request must change, 2 the scan is broken and decided nothing.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, posix, resolve } from 'node:path';

const LEVELS = ['info', 'low', 'moderate', 'high', 'critical'];
// A GitHub issue body holds 65,536 characters. The rows cut are the least severe. The issue says
// that its list is cut, but no comment names them.
const MAX_ROWS = 100;
const {
  MODE: mode,
  FOLDER: folder = '.',
  SEVERITY: severity = 'high',
  TOKEN: token,
  GITHUB_REPOSITORY: repo,
  GITHUB_SERVER_URL: server = 'https://github.com',
  GITHUB_API_URL: api = 'https://api.github.com',
} = process.env;
// npm and git inherit this environment, and an .npmrc can send any variable to a registry.
delete process.env.TOKEN;
const dir = resolve(folder);
const title = `npm audit: advisories in production dependencies (${posix.join(folder, '.')})`;
const NO_SHRINKWRAP = 'npm-shrinkwrap.json is not supported';
const scope = `production dependencies, ${severity} and above`;

class BrokenScan extends Error {}
const broken = (message) => {
  throw new BrokenScan(message);
};

// Package names, advisory titles and npm's own errors are untrusted: keep them on one line, and
// unable to end a code span. Callers never print them at the start of a line, where the runner
// would read a workflow command.
const clean = (text) =>
  String(text)
    .replace(/[^\x20-\x7e]+|`/g, ' ')
    .replaceAll('##[', '# [')
    .slice(0, 200);
const annotate = (text) => console.log(`::error::${text.replaceAll('%', '%25')}`);

// The semver that npm itself matches advisories with, and npm's own options for it. It comes with
// npm, so it is there before `npm ci`, and no project's node_modules can stand in for it.
const RANGE_OPTIONS = { includePrerelease: true, loose: true };
const npm = (process.env.PATH ?? '')
  .split(delimiter)
  .filter(isAbsolute)
  .map((path) => join(path, 'npm'))
  .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
let semver;
function loadSemver() {
  if (!npm) broken('there is no npm on the PATH');
  try {
    semver = createRequire(realpathSync(npm))('semver');
  } catch (error) {
    broken(`the semver package of ${npm} cannot be loaded: ${error.message}`);
  }
}

function git(...args) {
  try {
    return execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return broken(`git ${args.join(' ')} failed: ${error.stderr || error.message}`);
  }
}

function parseLock(text, side) {
  let packages;
  try {
    packages = JSON.parse(text).packages;
  } catch {
    // reported below
  }
  if (!packages || typeof packages !== 'object') {
    broken(`the ${side} package-lock.json is not a readable lockfile of version 2 or 3`);
  }
  return packages;
}

// The project's own folders: the root and its workspaces. npm rates a workspace's dependencies as
// "dev" when its package.json is missing, so an audit without all of them reads as clean.
// Not an entry marked extraneous: npm leaves one behind for a workspace that was deleted or renamed,
// and nothing in the project uses it.
const manifests = (lock) =>
  Object.keys(lock)
    .filter((path) => !path.split('/').includes('node_modules') && !lock[path].extraneous)
    .map((path) => posix.join(path, 'package.json'));

/** The checked-out folder itself, for mode full. */
function checkoutSide(cache) {
  const file = join(dir, 'package-lock.json');
  if (!existsSync(file)) broken(`no package-lock.json in ${folder}`);
  return { side: 'current', dir, cache, lock: parseLock(readFileSync(file, 'utf8'), 'current') };
}

/** Copies what npm audits, the lockfile and every package.json, from both sides into `work`. */
function pullRequestSides(work, cache) {
  // Only GitHub's merge commit has the exact base as its first parent. Any other merge commit,
  // such as a branch updated from main, has the branch's own earlier commit there.
  const head = git('rev-parse', 'HEAD').trim();
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || head !== process.env.GITHUB_SHA) {
    broken("mode pr needs a pull_request run with actions/checkout's default ref");
  }
  const parents = git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').slice(1);
  if (parents.length !== 2) broken('the base is not in this checkout: set fetch-depth: 2');
  const base = parents[0];

  const prefix = git('rev-parse', '--show-prefix').trim();
  const inRepo = (path) => {
    const full = posix.join(prefix, path);
    return full.startsWith('../') ? broken(`${full} is outside the repository`) : full;
  };
  const has = (commit, path) =>
    git('ls-tree', '--name-only', '--full-tree', commit, '--', inRepo(path)) !== '';
  if (!has(base, 'package-lock.json')) {
    broken(
      `the base has no ${inRepo('package-lock.json')} to compare with. Audit this folder from a later pull request, once its lockfile is on the base`
    );
  }
  // Both sides use the base's settings: a pull request must not choose what npm audits, or where.
  const settings = has(base, '.npmrc') && git('show', `${base}:${inRepo('.npmrc')}`);

  const copySide = (side, commit) => {
    const copy = (path) => {
      if (!has(commit, path)) broken(`the ${side} side has no ${inRepo(path)}`);
      const text = git('show', `${commit}:${inRepo(path)}`);
      const target = join(work, side, inRepo(path));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
      return text;
    };
    if (has(commit, 'npm-shrinkwrap.json')) broken(NO_SHRINKWRAP);
    const lock = parseLock(copy('package-lock.json'), side);
    manifests(lock).forEach(copy);
    const copied = join(work, side, prefix);
    if (settings !== false) writeFileSync(join(copied, '.npmrc'), settings);
    return { side, dir: copied, cache, lock };
  };
  return { current: copySide('current', head), base: copySide('base', base) };
}

/** Runs npm on one side; returns [package, entry] for each vulnerable package in a complete report. */
function npmReport({ side, dir: cwd, cache, lock }) {
  for (const path of manifests(lock)) {
    if (!existsSync(join(cwd, path))) {
      broken(`the ${side} lockfile names ${path}, which is missing`);
    }
  }
  if (existsSync(join(cwd, 'npm-shrinkwrap.json'))) broken(NO_SHRINKWRAP);
  // --prefix: without it npm audits a parent folder when this one is that parent's workspace.
  // --no-offline: an offline audit reports no advisories and succeeds.
  // --cache: npm keeps an advisory's severity in its cache, also after the registry changed it.
  // Not --no-workspaces: it leaves out the dependencies of the workspaces.
  const args = ['audit', '--json', '--omit=dev', '--no-offline'];
  args.push(`--prefix=${cwd}`, `--cache=${cache}`);
  const run = spawnSync(npm, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    timeout: 300_000,
  });
  const fail = (why) => {
    for (const row of (run.stderr ?? '').split('\n').slice(-20)) console.log(`npm: ${clean(row)}`);
    broken(`npm audit of the ${side} lockfile ${why}`);
  };
  if (run.error) fail(`did not finish: ${run.error.message}`);
  // npm exits 1 both for advisories and for errors: only the report's shape tells them apart.
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    fail(`returned output that is not JSON (exit ${run.status ?? run.signal})`);
  }
  const vulnerable = report?.vulnerabilities;
  if (report?.auditReportVersion !== 2 || !vulnerable || typeof vulnerable !== 'object') {
    fail(
      `returned no report (exit ${run.status}): ${report?.message || report?.error?.summary || ''}`
    );
  }
  const entries = Object.entries(vulnerable);
  if (run.status !== 0 && (run.status !== 1 || entries.length === 0)) {
    fail(`exited ${run.status} without an advisory to explain it`);
  }

  for (const [name, entry] of entries) {
    const { via: causes, nodes } = entry ?? {};
    if (!LEVELS.includes(entry?.severity) || !Array.isArray(causes) || !Array.isArray(nodes)) {
      fail(`has an entry that cannot be read: ${name}`);
    }
    for (const via of causes) {
      const readable =
        typeof via === 'string'
          ? Object.hasOwn(vulnerable, via)
          : advisoryId(via) &&
            LEVELS.includes(via.severity) &&
            typeof via.range === 'string' &&
            semver.validRange(via.range, RANGE_OPTIONS) !== null;
      if (!readable) fail(`has an advisory that cannot be read: ${name}`);
    }
  }
  return entries;
}

const advisoryId = (via) => /GHSA(-[a-z0-9]{4}){3}/i.exec(via?.url)?.[0] ?? via?.source;

/** The locked versions of the copies npm lists for a package. A copy is a path in the lockfile. */
function lockedVersions({ side, lock }, name, nodes) {
  // npm 10 lists a workspace twice: its folder, and a link to it that has no version of its own.
  const copies = nodes.filter((node) => !lock[node]?.link);
  const versions = copies.map((node) => {
    const version = lock[node]?.version;
    if (!semver.valid(version, RANGE_OPTIONS)) {
      broken(`the ${side} lockfile has no readable version for ${node}, a copy of ${name}`);
    }
    return version;
  });
  return [...new Set(versions)];
}

/**
 * One side's findings at the threshold, most severe first. A finding is an advisory, a package and
 * one locked version inside that advisory's range. npm lists the affected copies per package, not
 * per advisory, so each version is matched here.
 */
function audit(project) {
  const threshold = LEVELS.indexOf(severity);
  const found = new Map();
  let ratedAtThreshold = false;
  for (const [name, entry] of npmReport(project)) {
    const rated = LEVELS.indexOf(entry.severity) >= threshold;
    ratedAtThreshold ||= rated;
    // A string names another vulnerable package, whose own entry carries the advisory.
    const advisories = entry.via.filter((via) => typeof via !== 'string');
    if (advisories.length === 0) continue;
    const versions = lockedVersions(project, name, entry.nodes);
    const outside = new Set(versions);
    let matched = false;
    for (const via of advisories) {
      const id = advisoryId(via);
      const level = LEVELS.indexOf(via.severity);
      for (const version of versions) {
        if (!semver.satisfies(version, via.range, RANGE_OPTIONS)) continue;
        outside.delete(version);
        if (level < threshold) continue;
        matched = true;
        const key = `${id} ${name}@${version}`;
        // npm repeats an advisory that has several ranges.
        if (level <= LEVELS.indexOf(found.get(key)?.severity)) continue;
        found.set(key, { id, name, version, severity: via.severity, title: via.title });
      }
    }
    if (!rated) continue;
    // The rating can also come from a dependency, which a string names.
    if (!matched && advisories.length === entry.via.length) {
      broken(
        `npm audit of the ${project.side} lockfile rates ${name} ${entry.severity}, but no locked version is in the range of such an advisory`
      );
    }
    // npm also lists a prerelease between affected releases, and a copy with an affected dependency.
    for (const version of outside) {
      console.log(
        `Not counted, ${project.side} side: npm lists ${clean(name)}@${clean(version)}, but it is outside the range of every advisory for that package.`
      );
    }
  }
  if (ratedAtThreshold && found.size === 0) {
    broken(
      `npm audit of the ${project.side} lockfile rates a package ${severity} or above but names no such advisory`
    );
  }
  const rank = ([, finding]) => LEVELS.indexOf(finding.severity);
  return new Map([...found].sort((a, b) => rank(b) - rank(a)));
}

const describe = (f) =>
  `${clean(f.id)} ${clean(f.name)}@${clean(f.version)} (${f.severity}) ${clean(f.title)}`;
const print = (findings) => {
  for (const finding of findings) console.log(`  ${describe(finding)}`);
};

function judgePullRequest(work, cache) {
  const { current, base } = pullRequestSides(work, cache);
  const now = audit(current);
  const before = audit(base);
  const added = [...now].filter(([key]) => !before.has(key)).map(([, f]) => f);
  const known = [...now].filter(([key]) => before.has(key)).map(([, f]) => f);
  console.log(`Findings (${scope}): base ${before.size}, this pull request ${now.size}.`);
  if (known.length > 0) {
    const query = encodeURIComponent(`is:issue in:title "${title}"`);
    console.log('Already on the base, and not for this pull request to fix:');
    print(known);
    console.log(`Tracking issue: ${server}/${repo}/issues?q=${query}`);
  }
  if (added.length > 0) {
    annotate(
      `npm advisories added by this pull request: ${added.length}. The base has no such vulnerable version: use a fixed one, or the base's.`
    );
    print(added);
    return 1;
  }
  console.log('This pull request adds no vulnerable version.');
  return 0;
}

async function github(method, path, body) {
  const response = await fetch(`${api}/repos/${repo}/issues${path}`, {
    method,
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }).catch((error) =>
    broken(`${method} issues${path} did not finish: ${error.cause?.message ?? error.message}`)
  );
  if (!response.ok) {
    console.log(`GitHub: ${clean(await response.text())}`);
    broken(`GitHub answered ${response.status} to ${method} issues${path}`);
  }
  return response.json();
}

async function openTrackingIssues() {
  // The list endpoint, not search: search lags, and would miss an issue opened a moment ago.
  // Only the bot's own issues: anyone can open one with this title.
  const creator = encodeURIComponent('github-actions[bot]');
  const open = [];
  for (let page = 1, size = 100; size === 100; page++) {
    const issues = await github('GET', `?state=open&creator=${creator}&per_page=100&page=${page}`);
    size = issues.length;
    open.push(...issues.filter((issue) => issue.title === title && !issue.pull_request));
  }
  return open;
}

async function trackAdvisories(cache) {
  if (!token || !repo) broken('mode full needs github-token');
  const commit = git('rev-parse', 'HEAD').trim();
  const found = [...audit(checkoutSide(cache)).values()];
  console.log(`Findings at ${commit} (${scope}): ${found.length}.`);
  print(found);

  const open = await openTrackingIssues();
  const runLink = `[this run](${server}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID})`;
  if (found.length === 0) {
    for (const { number } of open) {
      const body = `A complete scan of ${commit} is clean: ${runLink}.`;
      await github('POST', `/${number}/comments`, { body });
      await github('PATCH', `/${number}`, { state: 'closed', state_reason: 'completed' });
      console.log(`Closed #${number}.`);
    }
    return 0;
  }

  const rows = found.slice(0, MAX_ROWS).map((f) => {
    const label = `${clean(f.id)} in \`${clean(f.name)}\` \`${clean(f.version)}\``;
    return { label, text: `- ${label}, ${f.severity}: \`${clean(f.title)}\`` };
  });
  const list = (some) => some.map((row) => row.text).join('\n');
  const body = [
    `Advisories that \`npm audit\` finds in \`${clean(folder)}\` (${scope}): ${found.length}. Pull requests that add no other vulnerable version still pass.`,
    list(rows),
    found.length > MAX_ROWS ? `Only the first ${MAX_ROWS} are listed.` : '',
    `Fix them on the default branch. To reproduce, run \`npm audit --omit=dev --audit-level=${severity}\` in that folder.`,
    `Last scan: ${commit}, ${runLink}. Each scan updates this issue, and a complete clean scan closes it.`,
  ]
    .filter(Boolean)
    .join('\n\n');
  if (open.length === 0) {
    const { number } = await github('POST', '', { title, body });
    console.log(`Opened #${number}.`);
    return 0;
  }
  const [{ number, body: previous }] = open;
  // An edited body notifies nobody, so an advisory that is new to the issue also gets a comment.
  // The comment goes first: if it fails, the old body still marks the advisory as new.
  const fresh = rows.filter((row) => !previous?.includes(row.label));
  if (fresh.length > 0) {
    await github('POST', `/${number}/comments`, {
      body: `New since the last scan:\n\n${list(fresh)}`,
    });
  }
  await github('PATCH', `/${number}`, { body });
  console.log(`Updated #${number}.`);
  return 0;
}

const work = mkdtempSync(join(tmpdir(), 'npm-advisories-'));
const cache = join(work, 'npm-cache');
try {
  if (!LEVELS.includes(severity)) broken(`severity must be one of ${LEVELS.join(', ')}`);
  if (!existsSync(dir)) broken(`no folder ${folder}`);
  loadSemver();
  if (mode === 'pr') process.exitCode = judgePullRequest(work, cache);
  else if (mode === 'full') process.exitCode = await trackAdvisories(cache);
  else broken('mode must be pr or full');
} catch (error) {
  annotate(`The advisory scan is broken, so nothing was decided: ${clean(error.message)}`);
  console.log('Run the job again. If it repeats, fix the scan: this is not a finding.');
  if (!(error instanceof BrokenScan)) {
    for (const line of String(error.stack).split('\n')) console.log(`  ${clean(line)}`);
  }
  process.exitCode = 2;
} finally {
  rmSync(work, { recursive: true, force: true });
}
