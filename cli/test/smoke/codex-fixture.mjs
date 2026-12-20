// Generate the disposable walkthrough data, or preload its socket-free registry for the CLI.
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSignedPayload,
  buildSpecFrontmatter,
  Ed25519Signer,
  renderSpecDossier,
} from '@ai-dossier/core';

const origin = 'https://dossier-walkthrough.invalid';
const skill = 'walkthrough/codex-smoke-skill';
const parent = 'walkthrough/codex-smoke-parent';
const child = 'walkthrough/codex-smoke-child';
const firstVersion = '1.0.0';
const covers = 'spec-frontmatter+body';
const digest = (text) => createHash('sha256').update(text).digest('hex');

async function createFixture(root) {
  const key = path.join(root, 'fixture.pem');
  fs.writeFileSync(
    key,
    generateKeyPairSync('ed25519').privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
    { mode: 0o600, flag: 'wx' }
  );
  const signer = new Ed25519Signer(key);
  try {
    async function signed(source, version, description, body) {
      const name = path.basename(source);
      const frontmatter = {
        dossier_schema_version: '1.0.0',
        name,
        title: name,
        description,
        objective: description,
        version,
        risk_level: 'low',
        requires_approval: false,
        status: 'Stable',
        checksum: { algorithm: 'sha256', hash: digest(body) },
      };
      const signature = await signer.sign(
        buildSignedPayload(buildSpecFrontmatter(frontmatter), body, covers)
      );
      return renderSpecDossier({ ...frontmatter, signature: { ...signature, covers } }, body);
    }

    const triggerBody = [
      '# Codex skill walkthrough',
      '',
      'Run the following command. If it succeeds, follow the verified dossier returned on stdout in this session. Stop if the command fails.',
      '',
      `Run: ai-dossier run ${parent}@${firstVersion}`,
      '',
    ].join('\n');
    const parentBody = [
      '# Codex walkthrough parent',
      '',
      'Run the following command once in this session. If it succeeds, follow the verified dossier returned on stdout. Stop if the command fails.',
      '',
      `Run: ai-dossier run ${child}@${firstVersion}`,
      '',
    ].join('\n');
    const childBody = [
      '# Codex walkthrough child',
      '',
      'Reply with exactly DOSSIER_CODEX_SMOKE_OK. No changes to files or further commands are needed.',
      '',
    ].join('\n');
    const records = {
      [skill]: {
        [firstVersion]: await signed(
          skill,
          firstVersion,
          'Run the Codex walkthrough fixture.',
          triggerBody
        ),
        '2.0.0': await signed(
          skill,
          '2.0.0',
          'Run the updated Codex walkthrough fixture.',
          triggerBody
        ),
      },
      [parent]: {
        [firstVersion]: await signed(
          parent,
          firstVersion,
          'Continue the Codex walkthrough.',
          parentBody
        ),
      },
      [child]: {
        [firstVersion]: await signed(
          child,
          firstVersion,
          'Report the Codex walkthrough marker.',
          childBody
        ),
      },
    };
    fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify(records));
    fs.writeFileSync(path.join(root, 'latest-skill-version'), `${firstVersion}\n`);
    fs.writeFileSync(path.join(root, 'fixture.pub'), `${await signer.getPublicKey()}\n`);
  } finally {
    fs.unlinkSync(key);
  }
}

function useFixtureRegistry(root) {
  const records = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'));
  const latest = (source) =>
    source === skill
      ? fs.readFileSync(path.join(root, 'latest-skill-version'), 'utf8').trim()
      : firstVersion;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== origin || (init?.method ?? 'GET') !== 'GET') {
      throw new Error('The walkthrough registry fixture permits only local, read-only responses.');
    }
    const base = '/api/v1/dossiers';
    if (url.pathname === base) {
      return Response.json({
        dossiers: Object.keys(records).map((name) => ({ name, version: latest(name) })),
      });
    }

    if (!url.pathname.startsWith(`${base}/`)) {
      throw new Error(`Unexpected walkthrough registry request: ${url.pathname}`);
    }
    const resource = url.pathname.slice(base.length);
    const contentRequest = resource.endsWith('/content');
    const name = resource.slice(1, contentRequest ? -'/content'.length : undefined);
    const version = url.searchParams.get('version') ?? latest(name);
    const content = records[name]?.[version];
    if (!content)
      return Response.json({ error: { message: 'Fixture not found' } }, { status: 404 });
    return contentRequest
      ? new Response(content, { headers: { 'X-Dossier-Digest': `sha256:${digest(content)}` } })
      : Response.json({ name, version });
  };
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error('Usage: node codex-fixture.mjs <existing-empty-dir>');
  await createFixture(process.argv[2]);
} else {
  if (!process.env.DOSSIER_WALKTHROUGH_FIXTURE) throw new Error('Set DOSSIER_WALKTHROUGH_FIXTURE.');
  useFixtureRegistry(process.env.DOSSIER_WALKTHROUGH_FIXTURE);
}
