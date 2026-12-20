import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CONNECTOR_CAPABILITIES = ['github-read', 'github-publish'] as const;
type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];
type Status = 'available' | 'limited' | 'unavailable' | 'unknown';

interface Capability {
  status: Status;
  reason: string;
}

type Probe = ReturnType<typeof runProbe>;

function runProbe(command: 'git' | 'gh', args: string[], cwd: string) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_DEBUG: '',
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_TRACE')) delete env[key];
  }
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024,
    timeout: 5_000,
    killSignal: 'SIGKILL',
  });
  return {
    code: result.status,
    error: (result.error as NodeJS.ErrnoException | undefined)?.code,
    stdout: result.stdout?.trim() ?? '',
    stderr: result.stderr ?? '',
  };
}

function succeeded(probe: Probe): boolean {
  return probe.code === 0 && !probe.error;
}

function githubFailure(probe: Probe): Capability {
  if (probe.error === 'ENOENT')
    return { status: 'unavailable', reason: 'gh is not installed on PATH.' };
  if (probe.error === 'EACCES' || probe.error === 'EPERM') {
    return { status: 'unavailable', reason: 'Local permissions prevent running the GitHub CLI.' };
  }
  if (
    /gh auth login|\bHTTP 401\b|not logged in|bad credentials|set the GH_TOKEN/i.test(probe.stderr)
  ) {
    return {
      status: 'unavailable',
      reason: 'GitHub CLI authentication is missing or was rejected.',
    };
  }
  if (/\bHTTP (?:403|404)\b/i.test(probe.stderr)) {
    return {
      status: 'limited',
      reason: 'GitHub denied access, hid the resource, or rate-limited the read.',
    };
  }
  if (
    /network is unreachable|could not resolve|connection refused|operation not permitted/i.test(
      probe.stderr
    )
  ) {
    return { status: 'unavailable', reason: 'The GitHub request could not reach the service.' };
  }
  return { status: 'unknown', reason: 'The bounded GitHub read did not return usable evidence.' };
}

function readableJson(probe: Probe): Record<string, unknown> | null {
  if (!succeeded(probe)) return null;
  try {
    const parsed: unknown = JSON.parse(probe.stdout);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const GITHUB_ORIGIN =
  /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9][a-z0-9-]*\/(?!\.{1,2}(?:\/|$))[\w.-]+?)(?:\.git)?\/?$/i;
const COMMIT = /^[a-f0-9]{40}$/i;

function checkBase(cwd: string, repo: string | null, base: string | null): Capability {
  if (!repo || !base) {
    return { status: 'unknown', reason: 'A GitHub origin and a valid base branch are required.' };
  }
  const local = runProbe(
    'git',
    ['rev-parse', '--verify', `refs/remotes/origin/${base}^{commit}`],
    cwd
  );
  const remote = githubGet(
    cwd,
    `repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`,
    '{sha: .object.sha}'
  );
  const sha = readableJson(remote)?.sha;
  if (typeof sha !== 'string' || !COMMIT.test(sha)) {
    return {
      status: 'unknown',
      reason:
        'The current remote base SHA could not be verified. A cached tracking ref cannot establish freshness.',
    };
  }
  if (!succeeded(local) || local.stdout !== sha) {
    return {
      status: 'unavailable',
      reason: 'The local origin tracking ref is missing or differs from the remote base.',
    };
  }
  const containsBase = runProbe('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], cwd);
  if (succeeded(containsBase)) {
    return {
      status: 'available',
      reason: 'The local tracking ref matches GitHub and HEAD contains that base.',
    };
  }
  return containsBase.code === 1 && !containsBase.error
    ? { status: 'unavailable', reason: 'The checked-out HEAD does not contain the current base.' }
    : { status: 'unknown', reason: 'The local HEAD could not be compared with the remote base.' };
}

function githubGet(cwd: string, endpoint: string, filter: string): Probe {
  return runProbe(
    'gh',
    ['api', '--hostname', 'github.com', '--method', 'GET', endpoint, '--jq', filter],
    cwd
  );
}

function observeGitHub(cwd: string, repo: string | null) {
  const unknown: Capability = {
    status: 'unknown',
    reason: 'The checkout has no recognized GitHub origin.',
  };
  if (!repo) return { read: unknown, publish: unknown, defaultBranch: undefined };
  const metadataResult = githubGet(
    cwd,
    `repos/${repo}`,
    '{default_branch, archived, disabled, push: .permissions.push}'
  );
  const metadata = readableJson(metadataResult);
  const issues = githubGet(
    cwd,
    `repos/${repo}/issues?per_page=1&state=all`,
    '{readable: (type == "array")}'
  );
  const read: Capability =
    readableJson(issues)?.readable === true
      ? { status: 'available', reason: 'An authenticated GitHub CLI request read the issue list.' }
      : githubFailure(issues);
  let publish: Capability;
  if (!metadata) publish = githubFailure(metadataResult);
  else if (metadata.archived === true || metadata.disabled === true || metadata.push === false) {
    publish = {
      status: 'unavailable',
      reason:
        'Repository metadata reports an archive, a disabled repository, or no push permission.',
    };
  } else if (metadata.push === true) {
    publish = {
      status: 'limited',
      reason:
        'GitHub advertises push permission. Token write scopes, Git transport, branch rules, and PR publication still need verification.',
    };
  } else publish = { status: 'unknown', reason: 'GitHub did not report push permission.' };
  return {
    read,
    publish,
    defaultBranch:
      typeof metadata?.default_branch === 'string' ? metadata.default_branch : undefined,
  };
}

function checkWorktree(cwd: string, root: string | null): Capability {
  if (!root)
    return {
      status: 'unavailable',
      reason: 'The current directory is not a readable Git worktree.',
    };
  const dirs = runProbe(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
    cwd
  );
  const metadata = dirs.stdout.split('\n');
  if (!succeeded(dirs) || metadata.length !== 2 || !metadata.every((dir) => path.isAbsolute(dir))) {
    return {
      status: 'unknown',
      reason: 'Git did not identify the worktree and shared metadata directories.',
    };
  }
  try {
    for (const dir of new Set([root, ...metadata]))
      fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return {
      status: 'unavailable',
      reason: 'The OS denies write access to the worktree or Git metadata.',
    };
  }
  return {
    status: 'limited',
    reason:
      'OS permission checks passed for the current worktree and Git metadata. The fleet destination and sandbox write restrictions remain unverified.',
  };
}

function executableOnPath(name: string): boolean {
  const windows = process.platform === 'win32';
  const extensions = windows ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const filename = path.join(dir, `${name}${ext}`);
      try {
        if (!fs.statSync(filename).isFile()) continue;
        fs.accessSync(filename, fs.constants.X_OK);
        return true;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  return false;
}

function regularFile(filename: string): boolean {
  try {
    return fs.statSync(filename).isFile();
  } catch {
    return false;
  }
}

function checkExecutor() {
  const installed = executableOnPath('codex');
  const installation: Capability = installed
    ? { status: 'available', reason: 'A Codex executable is on PATH.' }
    : { status: 'unavailable', reason: 'The Codex executable is missing from PATH.' };
  const credentialHint =
    Boolean(
      process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || process.env.CODEX_ACCESS_TOKEN
    ) ||
    fs.existsSync(
      path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json')
    );
  const authentication: Capability = credentialHint
    ? {
        status: 'limited',
        reason:
          'A local Codex credential source is present. Its authentication, expiry, and access were not tested.',
      }
    : {
        status: 'unknown',
        reason:
          'No file or environment credential source was observed. Keychain or external authentication may still be configured.',
      };
  const execution: Capability = !installed
    ? { status: 'unavailable', reason: 'The local Codex executable is missing.' }
    : process.env.CODEX_SANDBOX_NETWORK_DISABLED === '1'
      ? {
          status: 'limited',
          reason:
            'The Codex environment declares network access disabled. Authenticated execution remains unverified.',
        }
      : {
          status: 'unknown',
          reason:
            'Authenticated execution requires a separate run. This preflight starts no model.',
        };
  return { installation, authentication, execution };
}

function checkTestDependencies(root: string): Capability {
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && (minor < 23 || (minor === 23 && patch < 4)))) {
    return { status: 'unavailable', reason: 'The fleet CLI requires Node.js 22.23.4 or newer.' };
  }
  let pkg: {
    packageManager?: unknown;
    scripts?: { test?: unknown };
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  };
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('invalid manifest');
  } catch {
    return {
      status: 'unknown',
      reason:
        'No readable Node.js project manifest. This preflight cannot identify the project test dependencies.',
    };
  }
  const declared =
    typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@', 1)[0] : undefined;
  const lockFiles = [
    ['pnpm', 'pnpm-lock.yaml'],
    ['yarn', 'yarn.lock'],
    ['bun', 'bun.lock'],
    ['bun', 'bun.lockb'],
  ];
  const detected = lockFiles.find(([, file]) => fs.existsSync(path.join(root, file)));
  const manager = declared ?? detected?.[0] ?? 'npm';
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(manager)) {
    return { status: 'unknown', reason: 'The project declares an unrecognized package manager.' };
  }
  if (!executableOnPath(manager)) {
    return {
      status: 'unavailable',
      reason: `The project's ${manager} executable is missing from PATH.`,
    };
  }
  if (typeof pkg.scripts?.test !== 'string' || !pkg.scripts.test.trim()) {
    return {
      status: 'limited',
      reason: 'The package manager is installed. The manifest does not identify a test script.',
    };
  }
  if (/^\s*make(?:\s|$)/.test(pkg.scripts.test) && !executableOnPath('make')) {
    return {
      status: 'unavailable',
      reason: 'The project test script requires make, which is missing from PATH.',
    };
  }
  if (manager === 'yarn' && fs.existsSync(path.join(root, '.pnp.cjs'))) {
    return {
      status: 'limited',
      reason: 'Yarn Plug’n’Play is configured. Its dependency resolution remains unverified.',
    };
  }
  const dependencies = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]);
  const missing = [...dependencies].filter((name) => {
    if (!/^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/i.test(name)) return true;
    return !regularFile(path.join(root, 'node_modules', name, 'package.json'));
  }).length;
  if (missing > 0) {
    return {
      status: 'limited',
      reason: `${missing} direct project dependencies could not be verified in local node_modules. Run dependency setup before testing.`,
    };
  }
  return {
    status: 'available',
    reason: `Node.js, ${manager}, the test script, and ${dependencies.size} direct project dependency manifests passed local checks. No tests were run.`,
  };
}

interface FleetOptions {
  cwd: string;
  cliVersion: string | undefined;
  base?: string;
  declare?: ConnectorCapability[];
}

function stage(dependencies: Capability[]): Capability {
  const status =
    (['unavailable', 'unknown', 'limited'] as const).find((state) =>
      dependencies.some((dependency) => dependency.status === state)
    ) ?? 'available';
  return {
    status,
    reason: dependencies
      .filter((dependency) => dependency.status === status)
      .map((dependency) => dependency.reason)
      .join(' '),
  };
}

export function fleetDoctor({ cwd, cliVersion, base: explicitBase, declare = [] }: FleetOptions) {
  const entry = process.argv[1] || process.execPath;
  let cliPath = path.resolve(entry);
  try {
    cliPath = fs.realpathSync(entry);
  } catch {
    // The path of the running CLI is still useful when its symlink cannot be resolved.
  }
  const gitRoot = runProbe('git', ['rev-parse', '--show-toplevel'], cwd);
  const root = succeeded(gitRoot) && path.isAbsolute(gitRoot.stdout) ? gitRoot.stdout : null;
  const origin = root ? runProbe('git', ['remote', 'get-url', 'origin'], cwd) : null;
  const repo =
    origin && succeeded(origin) ? (GITHUB_ORIGIN.exec(origin.stdout)?.[1] ?? null) : null;
  const github = observeGitHub(cwd, repo);
  const requestedBase = explicitBase ?? github.defaultBranch ?? 'main';
  const branch =
    root && succeeded(runProbe('git', ['check-ref-format', `refs/heads/${requestedBase}`], cwd))
      ? requestedBase
      : null;
  const base = checkBase(cwd, repo, branch);
  const worktreeWrite = checkWorktree(cwd, root);
  const executor = checkExecutor();
  const testDependencies = checkTestDependencies(root ?? cwd);
  const declarations = CONNECTOR_CAPABILITIES.filter((capability) => declare.includes(capability));
  const connectorStage = (capability: ConnectorCapability, observed: Capability): Capability =>
    observed.status !== 'available' && declarations.includes(capability)
      ? {
          status: 'limited',
          reason: 'A connector capability was declared. Confirm its access before relying on it.',
        }
      : observed;
  return {
    schemaVersion: 1,
    workflow: 'fleet-cycle',
    cli: { path: cliPath, version: cliVersion ?? null },
    target: { repo, base: branch },
    checks: {
      cli: {
        status: cliVersion ? 'available' : 'unknown',
        reason: 'Resolved from the currently running CLI.',
      } as Capability,
      base,
      worktreeWrite,
      githubRead: github.read,
      githubPublish: github.publish,
      executorInstallation: executor.installation,
      executorAuthentication: executor.authentication,
      executorExecution: executor.execution,
      testDependencies,
    },
    declaredConnectors: declarations.map((capability) => ({
      capability,
      evidence: 'declared' as const,
    })),
    phases: {
      plan: connectorStage('github-read', github.read),
      prepare: stage([base, worktreeWrite]),
      execute: stage([executor.execution, base, worktreeWrite]),
      test: testDependencies,
      publish: connectorStage('github-publish', github.publish),
    },
  };
}

export function formatFleetDoctor(report: ReturnType<typeof fleetDoctor>): string {
  const lines = [
    'ai-dossier doctor — fleet-cycle',
    `CLI: ${report.cli.path} (${report.cli.version ?? 'version unknown'})`,
    `Target: ${report.target.repo ?? 'unknown repository'} · base ${report.target.base ?? 'unknown'}`,
    '',
    ...Object.entries(report.checks).map(
      ([name, { status, reason }]) => `  [${status}] ${name}: ${reason}`
    ),
  ];
  if (report.declaredConnectors.length) {
    lines.push(
      '',
      ...report.declaredConnectors.map(({ capability }) => `  [declared] connector ${capability}`)
    );
  }
  lines.push(
    '',
    'Fleet phases',
    ...Object.entries(report.phases).map(
      ([name, { status, reason }]) => `  [${status}] ${name}: ${reason}`
    )
  );
  return lines.join('\n');
}
