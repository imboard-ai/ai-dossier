import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { discoverPackages } from './check-version-bumps.mjs';

// npm's lockfile records the installed layout. The closest node_modules entry
// takes precedence over a correct root link, just as it does at runtime.
function nearestDependency(packages, consumer, name) {
  let directory = consumer;
  while (true) {
    const path = posix.join(directory, 'node_modules', name);
    if (Object.hasOwn(packages, path)) return [path, packages[path]];
    if (directory === '.') return [path, null];
    directory = posix.dirname(directory);
  }
}

function workspaceLinkProblems(packages, workspaces) {
  // Use the manifests to identify expected links. An absent or nameless
  // lockfile row alone cannot remove a workspace from the check.
  const localPaths = new Map(workspaces.map(({ name, dir }) => [name, dir]));
  const problems = [];
  for (const { dir: consumer, deps } of workspaces) {
    for (const name of Object.keys(deps)) {
      const target = localPaths.get(name);
      if (!target) continue;
      const [path, resolved] = nearestDependency(packages, consumer, name);
      if (resolved?.link === true && resolved.resolved === target && packages[target]) continue;
      problems.push(
        `${consumer}: ${name} resolves via ${path} (${resolved?.version ?? 'missing or incorrect link'}). Expected a workspace link to ${target}. Update the consumer range and regenerate package-lock.json.`
      );
    }
  }
  return problems;
}

describe('npm workspace lockfile links', () => {
  it('rejects the registry copy from an incompatible minor bump and accepts the corrected link (#679)', () => {
    const name = '@ai-dossier/sched';
    const nestedPath = `cli/node_modules/${name}`;
    const consumers = [
      { dir: 'cli', name: '@ai-dossier/cli', deps: { [name]: '^0.24.0' } },
      { dir: 'packages/sched', name, deps: {} },
    ];
    const packages = {
      cli: { dependencies: { [name]: '^0.24.0' } },
      'packages/sched': { version: '0.25.0' },
      [`node_modules/${name}`]: { link: true, resolved: 'packages/sched' },
      [nestedPath]: { version: '0.24.0' },
    };

    expect(workspaceLinkProblems(packages, consumers)).toEqual([
      expect.stringContaining(`cli: ${name} resolves via ${nestedPath} (0.24.0)`),
    ]);

    consumers[0].deps[name] = '^0.25.0';
    packages.cli.dependencies[name] = '^0.25.0';
    delete packages[nestedPath];
    expect(workspaceLinkProblems(packages, consumers)).toEqual([]);
  });

  it('links direct runtime dependencies on local workspaces in the committed lockfile', () => {
    const lockfile = JSON.parse(
      readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')
    );
    const repo = fileURLToPath(new URL('..', import.meta.url));
    expect(workspaceLinkProblems(lockfile.packages, discoverPackages(repo))).toEqual([]);
  });
});
