import { spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { PUBLISHABLE_PACKAGES, prepareNextRelease } from './prepare-next-release.mjs';

const WORKFLOW = fileURLToPath(
  new URL('../.github/workflows/publish-packages.yml', import.meta.url)
);
const PROMOTION_WORKFLOW = fileURLToPath(
  new URL('../.github/workflows/promote-latest.yml', import.meta.url)
);

const readWorkflow = () => readFileSync(WORKFLOW, 'utf8');

describe('publish-packages.yml channel contract', () => {
  const workflow = () => parse(readWorkflow());

  it('publishes a complete five-package cohort with a guard for every package', () => {
    const steps = workflow().jobs.publish.steps;
    expect(steps.filter((s) => /\bnpm publish\b/.test(String(s.run ?? '')))).toHaveLength(5);
    expect(steps.filter((s) => /publish-guard\.mjs --dir/.test(String(s.run ?? '')))).toHaveLength(
      5
    );
  });

  it('offers next and stable on workflow_dispatch with next as the default', () => {
    const { on, jobs } = workflow();
    expect(on.workflow_dispatch.inputs.channel).toMatchObject({
      type: 'choice',
      options: ['next', 'stable'],
      default: 'next',
      required: true,
    });
    expect(on.push).toMatchObject({ branches: ['main'], tags: ['v*'] });
    expect(on.release.types).toContain('published');
    expect(jobs.publish.env.PUBLISH_TAG).toContain("inputs.channel == 'stable'");
    expect(jobs.publish.env.PUBLISH_TAG).toContain("'latest' || 'next'");
  });

  it('prepares and publishes next cohorts on the automatic and default-next paths', () => {
    const steps = workflow().jobs.publish.steps;
    const prepare = steps.find((step) => step.name === 'Prepare next release cohort');
    expect(prepare.if).toContain("env.PUBLISH_CHANNEL == 'next'");
    expect(prepare.run).toContain(
      'prepare-next-release.mjs --run-number "$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT"'
    );

    const guards = steps.filter((step) => /publish-guard\.mjs --dir/.test(String(step.run ?? '')));
    const publishes = steps.filter((step) => /\bnpm publish\b/.test(String(step.run ?? '')));
    for (const [index, step] of publishes.entries()) {
      expect(String(step.run)).toContain('--tag "$PUBLISH_TAG"');
      expect(step.if).toContain("env.PUBLISH_CHANNEL == 'next'");
      expect(step.if).toContain(`steps.${guards[index].id}.outputs.skip != 'true'`);
    }
  });

  it('uses stable manifests only for stable dispatches and fails closed on guard problems', () => {
    const steps = workflow().jobs.publish.steps;
    expect(steps.find((step) => step.name === 'Require main for stable publishing')?.if).toContain(
      "env.PUBLISH_CHANNEL == 'stable'"
    );
    expect(
      steps.find((step) => step.name === 'Fail on stable publish guard problems')?.run
    ).toContain('--report-collisions "$RUNNER_TEMP/publish-collisions"');
  });

  it('retries registry verification and checks the selected dist-tag', () => {
    const verify = workflow().jobs.verify;
    const step = verify.steps.find(
      (candidate) => candidate.name === 'Verify packages are available under the selected channel'
    );
    expect(verify.env.PUBLISH_TAG).toContain("'latest' || 'next'");
    expect(step.run).toContain('for attempt in 1 2 3 4 5');
    expect(step.run).toContain('delay=$((15 * (2 ** (attempt - 1))))');
    expect(step.run).toContain('sleep "$delay"');
    expect(step.run).toContain('npm view "$package@$PUBLISH_TAG" version --prefer-online');
    expect(step.run).toContain('--fetch-retries=0 --fetch-timeout=15000');
    expect(step.run).toContain("sed 's/::/: :/g'");
    expect(step.run).toContain('[ "$actual" = "$expected" ]');
  });

  it('passes versions recorded after cohort preparation and build from publish to verify', () => {
    const { publish, verify } = workflow().jobs;
    const index = publish.steps.findIndex((step) => step.id === 'release_versions');
    expect(index).toBeGreaterThan(
      publish.steps.findIndex((step) => step.name === 'Prepare next release cohort')
    );
    expect(publish.steps[index - 1].name).toBe('Build all packages');
    expect(index).toBeLessThan(
      publish.steps.findIndex((step) => /\bnpm publish\b/.test(step.run ?? ''))
    );
    expect(publish.steps[index].if).toBeUndefined();
    expect(publish.outputs.versions).toBe('${' + '{ steps.release_versions.outputs.versions }}');
    expect(verify.needs).toBe('publish');
    expect(verify.env.EXPECTED_VERSIONS).toBe('${' + '{ needs.publish.outputs.versions }}');
  });
});

describe('publish registry verification against a fake npm', () => {
  const { publish, verify } = parse(readWorkflow()).jobs;
  const recordVersions = publish.steps.find((step) => step.id === 'release_versions').run;
  const verifyVersions = verify.steps.find((step) => step.name.startsWith('Verify packages')).run;
  let root;
  let bin;
  let calls;
  let delays;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'publish-workflow-'));
    bin = join(root, 'bin');
    calls = join(root, 'npm-calls');
    delays = join(root, 'delays');
    mkdirSync(bin);
    mkdirSync(join(root, 'verify'));
    mkdirSync(join(root, 'scripts'));
    copyFileSync(
      new URL('./prepare-next-release.mjs', import.meta.url),
      join(root, 'scripts', 'prepare-next-release.mjs')
    );
    for (const dir of PUBLISHABLE_PACKAGES) {
      mkdirSync(join(root, dir), { recursive: true });
      copyFileSync(
        new URL(`../${dir}/package.json`, import.meta.url),
        join(root, dir, 'package.json')
      );
    }
    writeFileSync(calls, '');
    writeFileSync(delays, '');
    writeFileSync(
      join(bin, 'npm'),
      String.raw`#!${process.execPath}
const fs = require('node:fs');
const [, , command, target, field] = process.argv;
if (command !== 'view' || field !== 'version') process.exit(99);
const log = process.env.NPM_CALLS;
const priorCalls = fs.readFileSync(log, 'utf8').split('\n').filter((call) => call === target);
fs.appendFileSync(log, target + '\n');
const replies = JSON.parse(process.env.FAKE_REGISTRY)[target] ?? [];
const reply = replies[Math.min(priorCalls.length, replies.length - 1)];
if (reply) fs.writeSync(1, reply + '\n');
else process.exit(1);
`,
      { mode: 0o700 }
    );
    writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nprintf "%s\\n" "$1" >> "$RETRY_DELAYS"\n', {
      mode: 0o700,
    });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function runStep(script, overrides, cwd = root) {
    const stdoutPath = join(root, 'stdout');
    const stderrPath = join(root, 'stderr');
    const stdout = openSync(stdoutPath, 'w');
    const stderr = openSync(stderrPath, 'w');
    try {
      const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
        cwd,
        env: {
          HOME: root,
          PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
          RUNNER_TEMP: root,
          NPM_CALLS: calls,
          RETRY_DELAYS: delays,
          ...overrides,
        },
        stdio: ['ignore', stdout, stderr],
        timeout: 15_000,
      });
      if (result.error) throw result.error;
      return {
        status: result.status,
        stdout: readFileSync(stdoutPath, 'utf8'),
        stderr: readFileSync(stderrPath, 'utf8'),
      };
    } finally {
      closeSync(stdout);
      closeSync(stderr);
    }
  }

  function publishOutput() {
    const output = join(root, 'github-output');
    const result = runStep(recordVersions, { GITHUB_OUTPUT: output });
    expect(result.status, result.stderr).toBe(0);
    const line = readFileSync(output, 'utf8').trim();
    expect(line).toMatch(/^versions=\{/);
    return JSON.parse(line.slice('versions='.length));
  }

  function confirmVersions(expected, channel, overrides = {}, verifyAttempt = '1') {
    const tag = channel === 'stable' ? 'latest' : 'next';
    const registry = Object.fromEntries(
      Object.entries(expected).map(([name, version]) => [`${name}@${tag}`, [version]])
    );
    return runStep(
      verifyVersions,
      {
        PUBLISH_CHANNEL: channel,
        PUBLISH_TAG: tag,
        EXPECTED_VERSIONS: JSON.stringify(expected),
        GITHUB_RUN_NUMBER: '638',
        GITHUB_RUN_ATTEMPT: verifyAttempt,
        FAKE_REGISTRY: JSON.stringify({ ...registry, ...overrides }),
      },
      join(root, 'verify')
    );
  }

  it('waits for the exact next cohort, even when only verify is rerun', () => {
    const prepared = prepareNextRelease(root, '638.1');
    const expected = publishOutput();
    expect(expected).toEqual(prepared);
    // The verify-only rerun has attempt 2. No package was published for that attempt.
    const result = confirmVersions(
      expected,
      'next',
      {
        '@ai-dossier/core@next': ['1.16.0-next.637.1', expected['@ai-dossier/core']],
      },
      '2'
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('resolved 1.16.0-next.637.1');
    expect(result.stdout).toContain(
      `Verified @ai-dossier/core@next at ${expected['@ai-dossier/core']}`
    );
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([
      '@ai-dossier/core@next',
      ...Object.keys(expected).map((name) => `${name}@next`),
    ]);
    expect(readFileSync(delays, 'utf8')).toBe('15\n');
  });

  it('fails when the previous next build keeps resolving through the retry limit', () => {
    const republished = prepareNextRelease(root, '638.2');
    const expected = publishOutput();
    expect(expected).toEqual(republished);
    const previous = expected['@ai-dossier/core'].replace(/\.2$/, '.1');
    const result = confirmVersions(expected, 'next', { '@ai-dossier/core@next': [previous] }, '2');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      `expected ${expected['@ai-dossier/core']} but failed verification after 5 attempts (resolved ${previous})`
    );
    expect(readFileSync(calls, 'utf8')).toBe('@ai-dossier/core@next\n'.repeat(5));
    expect(readFileSync(delays, 'utf8')).toBe('15\n30\n60\n120\n');
  });

  it('verifies the stable versions on latest', () => {
    const expected = publishOutput();
    expect(Object.keys(expected)).toHaveLength(5);
    for (const version of Object.values(expected)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const result = confirmVersions(expected, 'stable');
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual(
      Object.keys(expected).map((name) => `${name}@latest`)
    );
  });

  it('rejects missing publish outputs before querying the registry', () => {
    const result = confirmVersions({}, 'next');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'Missing expected version for @ai-dossier/core from the publish job.'
    );
    expect(readFileSync(calls, 'utf8')).toBe('');
  });
});

describe('promote-latest.yml dispatcher contract', () => {
  it('dispatches stable publishing through the existing trusted workflow only', () => {
    const workflow = parse(readFileSync(PROMOTION_WORKFLOW, 'utf8'));
    expect(workflow.on).toEqual({ workflow_dispatch: null });
    expect(workflow.jobs.dispatch.permissions).toEqual({ actions: 'write' });
    const dispatch = workflow.jobs.dispatch.steps.find(
      (step) => step.name === 'Dispatch stable package publish through the trusted workflow'
    );
    expect(dispatch.env).toEqual({ GH_TOKEN: '${' + '{ github.token }}' });
    expect(dispatch.run).toBe(
      'gh workflow run publish-packages.yml --repo imboard-ai/ai-dossier --ref main --field channel=stable'
    );
    expect(JSON.stringify(workflow)).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|id-token/);
    expect(dispatch.run).not.toMatch(/(?:^|\s)npm publish\b|npm dist-tag add/);
  });
});
