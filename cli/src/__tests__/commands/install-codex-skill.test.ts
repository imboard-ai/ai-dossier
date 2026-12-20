import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSignedPayload,
  buildSpecFrontmatter,
  buildVerificationPayload,
  calculateChecksum,
  Ed25519Signer,
  parseDossierContent,
  renderSpecDossier,
  verifyIntegrity,
  verifySignature,
} from '@ai-dossier/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { registerInstallSkillCommand } from '../../commands/install-skill';
import { registerSyncSkillsCommand } from '../../commands/sync-skills';
import * as multiRegistry from '../../multi-registry';
import { createTestProgram, errored, logged, runCommandTree } from '../helpers/test-utils';

vi.mock('../../multi-registry');

const source = 'org/team/my-skill';
const body = '# Signed skill\n\nFollow the workflow.\n';
let home: string;
let dest: string;
let skillFile: string;
let signer: Ed25519Signer;

const run = (...args: string[]) =>
  runCommandTree(registerInstallSkillCommand, [
    'install-skill',
    '--for',
    'codex',
    '--fresh',
    ...args,
  ]);

async function signedFixture(
  fields: Record<string, unknown> = {},
  version = '1.0.0',
  shape: 'legacy' | 'spec' = 'legacy'
): Promise<string> {
  const fm = {
    dossier_schema_version: '1.0.0',
    title: 'Signed skill',
    name: 'my-skill',
    description: 'Run the signed workflow.',
    version,
    last_updated: '2026-09-29',
    checksum: { algorithm: 'sha256', hash: calculateChecksum(body) },
    ...fields,
  };
  const covers = shape === 'spec' ? 'spec-frontmatter+body' : 'frontmatter+body';
  const signed = {
    ...fm,
    signature: {
      ...(await signer.sign(
        buildSignedPayload(shape === 'spec' ? buildSpecFrontmatter(fm) : fm, body, covers)
      )),
      covers,
    },
  };
  return shape === 'spec'
    ? renderSpecDossier(signed, body)
    : `---dossier\n${JSON.stringify(signed)}\n---\n${body}`;
}

function serve(content: string, version = '1.0.0') {
  vi.mocked(multiRegistry.multiRegistryGetDossier).mockResolvedValue({
    result: { version, _registry: 'fixture' },
    errors: [],
  } as Awaited<ReturnType<typeof multiRegistry.multiRegistryGetDossier>>);
  vi.mocked(multiRegistry.multiRegistryGetContent).mockResolvedValue({
    result: { content, _registry: 'fixture' },
    errors: [],
  } as Awaited<ReturnType<typeof multiRegistry.multiRegistryGetContent>>);
}

async function expectVerifiable(content: string): Promise<void> {
  const parsed = parseDossierContent(content);
  expect(verifyIntegrity(parsed.body, parsed.frontmatter.checksum?.hash).status).toBe('valid');
  const result = await verifySignature(
    buildVerificationPayload(parsed),
    parsed.frontmatter.signature as never
  );
  expect(result.valid).toBe(true);
}

function localSkill(root: string, bytes: string): string {
  const file = path.join(home, root, 'skills', 'my-skill', 'SKILL.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

describe('install-skill --for codex', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'install-codex-skill-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEX_HOME', path.join(home, 'custom-codex-home'));
    dest = path.join(home, '.agents', 'skills', 'my-skill');
    skillFile = path.join(dest, 'SKILL.md');
    const key = generateKeyPairSync('ed25519').privateKey;
    const keyFile = path.join(home, 'fixture.pem');
    fs.writeFileSync(keyFile, key.export({ type: 'pkcs8', format: 'pem' }));
    signer = new Ed25519Signer(keyFile);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('installs signed legacy YAML with unchanged provenance and no sibling writes', async () => {
    const claude = localSkill('.claude', 'Claude skill\n');
    const opencode = localSkill('.config/opencode', 'OpenCode skill\n');
    const raw = await signedFixture();
    serve(raw);

    expect(await run(source, '--json')).toBeUndefined();
    expect(multiRegistry.multiRegistryGetDossier).toHaveBeenCalled();
    expect(multiRegistry.multiRegistryGetContent).toHaveBeenCalledWith(source, '1.0.0');
    expect(JSON.parse(logged().at(-1) ?? '{}')).toMatchObject({
      success: true,
      source,
      version: '1.0.0',
      location: skillFile,
      opencode: 'off',
    });
    const installed = fs.readFileSync(skillFile, 'utf8');
    expect(YAML.parse(installed.split('---')[1])).toMatchObject({
      name: 'my-skill',
      description: 'Run the signed workflow.',
      last_updated: '2026-09-29',
    });
    const parsed = parseDossierContent(installed);
    expect(parsed.frontmatter).toEqual(parseDossierContent(raw).frontmatter);
    expect(parsed.body).toBe(body);
    await expectVerifiable(installed);
    expect(fs.readFileSync(path.join(dest, '.dossier-source'), 'utf8')).toBe(`${source}\n`);
    expect(fs.readFileSync(claude, 'utf8')).toBe('Claude skill\n');
    expect(fs.readFileSync(opencode, 'utf8')).toBe('OpenCode skill\n');
    expect(fs.existsSync(path.join(home, 'custom-codex-home'))).toBe(false);
  });

  it('uses a separate adapter if adding an objective as description would change signed metadata', async () => {
    const raw = await signedFixture({
      description: undefined,
      objective: "Review the owner's change: provide feedback.",
    });
    serve(raw);

    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    const adapter = fs.readFileSync(skillFile, 'utf8');
    expect(YAML.parse(adapter.split('---')[1])).toEqual({
      name: 'my-skill',
      description: "Review the owner's change: provide feedback.",
      version: '1.0.0',
    });
    const payload = fs.readdirSync(dest).find((file) => file.endsWith('.ds.md')) ?? '';
    expect(adapter).toContain(payload);
    expect(adapter).toContain('ai-dossier verify');
    const signed = fs.readFileSync(path.join(dest, payload), 'utf8');
    expect(signed).toBe(raw);
    await expectVerifiable(signed);

    const before = fs.statSync(skillFile);
    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    expect(fs.statSync(skillFile).ino).toBe(before.ino);
    expect(fs.readdirSync(dest).sort()).toEqual(
      ['.dossier-source', '.dossier-fingerprint.json', 'SKILL.md', payload].sort()
    );
  });

  it('copies spec-shaped signed content unchanged and upgrades the same source', async () => {
    for (const version of ['1.0.0', '2.0.0']) {
      const raw = await signedFixture({}, version, 'spec');
      serve(raw, version);
      expect(await run(`${source}@${version}`)).toBeUndefined();
      const installed = fs.readFileSync(skillFile, 'utf8');
      expect(installed).toBe(raw);
      await expectVerifiable(installed);
    }
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.config', 'opencode'))).toBe(false);
  });

  it('protects unmanaged skills and different registry sources unless forced', async () => {
    const local = '---\nname: my-skill\ndescription: Local skill.\n---\nOriginal content.\n';
    localSkill('.agents', local);

    expect(await run(`${source}@1.0.0`)).toBe(1);
    expect(errored().join('')).toContain('Unmanaged Codex skill directory');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(local);
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();

    serve(await signedFixture());
    expect(await run(`${source}@1.0.0`, '--force')).toBeUndefined();
    const installed = fs.readFileSync(skillFile, 'utf8');
    expect(await run('other-org/my-skill@1.0.0')).toBe(1);
    expect(errored().join('')).toContain('already installed from a different dossier');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(installed);
  });

  it('refuses a symlinked skill directory even with --force', async () => {
    const claude = localSkill('.claude', 'Claude skill\n');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.dirname(claude), dest, 'junction');

    expect(await run(`${source}@1.0.0`, '--force')).toBe(1);
    expect(errored().join('')).toContain('Expected a real directory');
    expect(fs.readFileSync(claude, 'utf8')).toBe('Claude skill\n');
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
  });

  it.each([
    '../my-skill',
    'org/..',
    'org/team\\escape',
    '/org/my-skill',
    'org/x--y',
  ])('rejects an unsafe skill name %s before contacting the registry', async (name) => {
    expect(await run(`${name}@1.0.0`)).toBe(1);
    expect(errored().join('')).toContain('Invalid Codex skill name');
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
  });

  it('rejects an unsafe version before using the cache or registry', async () => {
    expect(await run(`${source}@../../unexpected`)).toBe(1);
    expect(errored().join('')).toContain('Invalid Codex skill version');
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
  });

  it('rejects multiple distinct targets before contacting the registry', async () => {
    const program = createTestProgram();
    registerInstallSkillCommand(program);
    await expect(
      program.parseAsync([
        'node',
        'dossier',
        'install-skill',
        '--for',
        'codex',
        '--for',
        'both',
        source,
      ])
    ).rejects.toThrow('Choose one --for target per install.');
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude'))).toBe(false);
  });

  const sync = (...args: string[]) =>
    runCommandTree(registerSyncSkillsCommand, ['sync-skills', '--for', 'codex', ...args]);

  function registryList(dossiers: Array<{ name: string; version: string; tags?: string[] }>) {
    vi.mocked(multiRegistry.multiRegistryList).mockResolvedValue({
      dossiers,
      total: dossiers.length,
      errors: [],
    } as Awaited<ReturnType<typeof multiRegistry.multiRegistryList>>);
  }

  function lastJson(): unknown {
    return JSON.parse(logged().at(-1) ?? '{}');
  }

  it('lists, updates, and removes only Codex skills in a mixed home', async () => {
    const claude = localSkill('.claude', 'Claude skill\n');
    const opencode = localSkill('.config/opencode', 'OpenCode skill\n');
    const siblingSource = path.join(path.dirname(claude), '.dossier-source');
    fs.writeFileSync(siblingSource, 'other-owner/team/my-skill\n');
    const siblingFiles = [claude, opencode, siblingSource];
    const before = siblingFiles.map((file) => fs.readFileSync(file));

    const v1 = await signedFixture({}, '1.0.0', 'spec');
    serve(v1);
    const otherSource = 'other-owner/another-skill';
    registryList([
      { name: source, version: '1.0.0' },
      { name: otherSource, version: '1.0.0' },
    ]);
    expect(await run('--all', '--owner', 'org', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      target: 'codex',
      results: [{ name: source, version: '1.0.0', status: 'ok' }],
    });
    expect(fs.existsSync(path.join(home, '.agents', 'skills', 'another-skill'))).toBe(false);
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v1);

    const v2 = await signedFixture({}, '2.0.0', 'spec');
    serve(v2, '2.0.0');
    registryList([{ name: source, version: '2.0.0' }]);
    expect(await run('--list', '--owner', 'org', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      target: 'codex',
      skills: [
        {
          source,
          installedVersion: '1.0.0',
          latestVersion: '2.0.0',
          targets: ['codex'],
          status: 'behind',
        },
      ],
    });
    expect(await run('--list')).toBe(0);
    expect(logged().join('\n')).toContain('my-skill [codex] v1.0.0 (latest 2.0.0) BEHIND');

    expect(await sync('--dry-run', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      target: 'codex',
      dryRun: true,
      summary: { wouldUpdate: 1 },
    });
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v1);

    expect(await sync('--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      target: 'codex',
      dryRun: false,
      results: [{ installedVersion: '1.0.0', version: '2.0.0', status: 'ok' }],
    });
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v2);
    await expectVerifiable(v2);
    const inode = fs.statSync(skillFile).ino;
    expect(await sync('--json')).toBe(0);
    expect(lastJson()).toMatchObject({ summary: { ok: 0, skipped: 1 } });
    expect(fs.statSync(skillFile).ino).toBe(inode);

    const v3 = await signedFixture({}, '3.0.0', 'spec');
    serve(v3, '3.0.0');
    registryList([{ name: source, version: '3.0.0' }]);
    expect(await run('--outdated', '--owner', 'other-owner', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({ results: [] });
    expect(await run('--outdated', '--owner', 'org', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({ results: [{ version: '3.0.0', status: 'ok' }] });
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v3);

    vi.mocked(multiRegistry.multiRegistryGetContent).mockClear();
    expect(await run('--remove', 'my-skill', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({ target: 'codex', source, version: '3.0.0' });
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
    expect(fs.existsSync(dest)).toBe(false);
    expect(siblingFiles.map((file) => fs.readFileSync(file))).toEqual(before);
  });

  it('preserves locally edited skills and their extra files across sync and removal', async () => {
    serve(await signedFixture());
    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    const local = `${fs.readFileSync(skillFile, 'utf8')}\nLocal changes.\n`;
    fs.writeFileSync(skillFile, local);
    const localNotes = path.join(dest, 'notes.md');
    fs.writeFileSync(localNotes, 'Keep this file.');

    serve(await signedFixture({}, '3.0.0'), '3.0.0');
    registryList([{ name: source, version: '3.0.0' }]);
    expect(await sync('--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      results: [{ status: 'skipped', message: expect.stringContaining('local edits') }],
    });
    expect(await run('--all', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({ results: [{ status: 'skipped' }] });
    expect(await run('--remove', 'my-skill')).toBe(1);
    expect(errored().join('')).toContain('local edits');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(local);
    expect(await run('--remove', 'my-skill', '--force')).toBe(0);
    expect(logged().join('\n')).toContain('Removed skill: my-skill v1.0.0 (codex)');
    expect(fs.readdirSync(dest)).toEqual(['notes.md']);
    expect(fs.readFileSync(localNotes, 'utf8')).toBe('Keep this file.');
  });

  it('does not recreate a skill removed while the update is downloading', async () => {
    serve(await signedFixture());
    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    const next = await signedFixture({}, '4.0.0');
    vi.mocked(multiRegistry.multiRegistryGetContent).mockImplementation(async () => {
      fs.rmSync(dest, { recursive: true });
      return {
        result: { content: next, _registry: 'fixture' },
        errors: [],
      } as Awaited<ReturnType<typeof multiRegistry.multiRegistryGetContent>>;
    });
    registryList([{ name: source, version: '4.0.0' }]);

    expect(await run('--outdated', '--json')).toBe(1);
    expect(lastJson()).toMatchObject({ results: [{ status: 'failed' }] });
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('uses the pinned registry bytes for an older install without a fingerprint', async () => {
    const v1 = await signedFixture({ description: undefined, objective: 'Run the workflow.' });
    serve(v1);
    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    fs.unlinkSync(path.join(dest, '.dossier-fingerprint.json'));
    const v2 = await signedFixture({}, '2.0.0', 'spec');
    registryList([{ name: source, version: '2.0.0' }]);
    vi.mocked(multiRegistry.multiRegistryGetContent).mockImplementation(
      async (_, version) =>
        ({
          result: { content: version === '1.0.0' ? v1 : v2, _registry: 'fixture' },
          errors: [],
        }) as Awaited<ReturnType<typeof multiRegistry.multiRegistryGetContent>>
    );
    expect(await run('--outdated', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({ results: [{ version: '2.0.0', status: 'ok' }] });
    expect(multiRegistry.multiRegistryGetContent).toHaveBeenCalledWith(source, '1.0.0');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(v2);
    expect(await run('--remove', 'my-skill')).toBe(0);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('keeps unmanaged files and reports registry basename collisions', async () => {
    const local = '---\nname: my-skill\ndescription: Local.\nversion: 5.0.0\n---\nLocal.\n';
    localSkill('.agents', local);
    expect(await run('--list', '--json')).toBe(0);
    expect(lastJson()).toMatchObject({
      skills: [
        { source: null, targets: ['codex'], installedVersion: '5.0.0', status: 'unknown-source' },
      ],
    });
    expect(await run('--remove', 'my-skill', '--force')).toBe(1);
    expect(await run('--remove', '../skills/my-skill', '--force')).toBe(1);
    expect(await sync('--json')).toBe(0);
    expect(lastJson()).toMatchObject({ target: 'codex', results: [] });
    registryList([{ name: source, version: '1.0.0' }]);
    expect(await run('--all', '--json')).toBe(1);
    expect(lastJson()).toMatchObject({ results: [{ status: 'collision' }] });
    registryList([
      { name: source, version: '1.0.0' },
      { name: 'other/my-skill', version: '2.0.0' },
    ]);
    expect(await run('--all', '--force', '--json')).toBe(1);
    expect(lastJson()).toMatchObject({ summary: { collisions: 2 } });
    expect(multiRegistry.multiRegistryGetContent).not.toHaveBeenCalled();
    expect(fs.readFileSync(skillFile, 'utf8')).toBe(local);
  });

  it('preserves an edited signed payload referenced by an adapter', async () => {
    serve(await signedFixture({ description: undefined, objective: 'Run the workflow.' }));
    expect(await run(`${source}@1.0.0`)).toBeUndefined();
    const archive = fs.readdirSync(dest).find((entry) => entry.endsWith('.ds.md'));
    if (!archive) throw new Error('Missing installed signed payload');
    const payload = path.join(dest, archive);
    fs.appendFileSync(payload, 'Edited locally.');
    const before = fs.readFileSync(payload);
    expect(await run('--remove', 'my-skill')).toBe(1);
    expect(errored().join('')).toContain('local edits');
    expect(await run('--remove', 'my-skill', '--force')).toBe(0);
    expect(fs.readdirSync(dest)).toEqual([archive]);
    expect(fs.readFileSync(payload)).toEqual(before);
  });
});
