import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveSkillName, parseDossierContent } from '@ai-dossier/core';
import YAML from 'yaml';
import {
  collisionMessage,
  readSourceSidecar,
  SOURCE_SIDECAR,
  writeSourceSidecar,
} from './skill-collision';
import { toSkillFrontmatter } from './skill-frontmatter';
import { skillBasename } from './skill-sync';

export function codexSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

export function validateCodexSkillSource(source: string): void {
  const name = skillBasename(source);
  if (
    !/^[a-z0-9]+(?:-+[a-z0-9]+)*(\/[a-z0-9]+(?:-+[a-z0-9]+)*)+$/.test(source) ||
    deriveSkillName(name) !== name
  ) {
    throw new Error(
      `Invalid Codex skill name: "${source}". Use a registry path with an Agent Skills basename.`
    );
  }
}

export function validateCodexSkillVersion(version: string): void {
  if (
    version.trim() !== version ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
  ) {
    throw new Error(`Invalid Codex skill version: "${version}". Use a semantic version.`);
  }
}

function assertDirectory(dir: string): boolean {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error(`Expected a real directory at ${dir}`);
  return !!entry;
}

function assertRegularFile(file: string): boolean {
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error(`Expected a regular file at ${file}`);
  return !!entry;
}

/** Check only the Codex path. A bare SKILL.md name cannot establish registry ownership. */
export function checkCodexSkillDestination(
  skillsDir: string,
  source: string,
  force?: boolean
): boolean {
  const name = skillBasename(source);
  const dest = path.join(skillsDir, name);
  if (
    !assertDirectory(path.dirname(skillsDir)) ||
    !assertDirectory(skillsDir) ||
    !assertDirectory(dest)
  ) {
    return false;
  }
  const skillFile = path.join(dest, 'SKILL.md');
  assertRegularFile(skillFile);
  const existing = assertRegularFile(path.join(dest, SOURCE_SIDECAR))
    ? readSourceSidecar(dest)
    : undefined;
  if (existing !== source && !force) {
    throw new Error(
      existing
        ? collisionMessage(name, existing, source, skillFile).trim()
        : `Unmanaged Codex skill directory at ${dest}. Use --force to replace its SKILL.md.`
    );
  }
  return true;
}

const MAX_DESCRIPTION_LENGTH = 1024;

function isDiscoverable(content: string, name: string): boolean {
  if (!/^---\r?\n/.test(content)) return false;
  const { name: actualName, description, metadata } = parseDossierContent(content).rawFrontmatter;
  return (
    actualName === name &&
    typeof description === 'string' &&
    description.trim().length > 0 &&
    [...description].length <= MAX_DESCRIPTION_LENGTH &&
    (metadata === undefined ||
      (metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)))
  );
}

function renderCodexSkill(content: string, source: string, version: string) {
  const parsed = parseDossierContent(content);
  if (parsed.frontmatter.version !== version) {
    throw new Error(`Registry content version does not match ${source}@${version}`);
  }
  const name = skillBasename(source);
  const rendered = toSkillFrontmatter(content.replace(/^---(?:json|yaml)[^\n]*/, '---dossier'));
  if (isDiscoverable(rendered, name)) return { rendered };

  const description =
    [parsed.frontmatter.description, parsed.frontmatter.objective]
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
      ?.trim() ?? `Run the ${name} dossier from the Dossier registry.`;
  // A content-addressed filename lets a reader of the previous adapter still
  // verify the same payload while a new adapter is being installed.
  const digest = createHash('sha256').update(content).digest('hex');
  const payloadFile = `.dossier-${digest}.ds.md`;
  const fm = YAML.stringify(
    { name, description: [...description].slice(0, MAX_DESCRIPTION_LENGTH).join(''), version },
    { defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN', lineWidth: 0 }
  );
  return {
    payloadFile,
    rendered: [
      '---',
      fm.trimEnd(),
      '---',
      '',
      `This skill loads the registry dossier \`${source}@${version}\`.`,
      '',
      `Locate \`${payloadFile}\` next to this SKILL.md. Run \`ai-dossier verify\` with its full path. If verification succeeds, read the verified file and follow its instructions. Stop and report any verification failure.`,
      '',
    ].join('\n'),
  };
}

/** Write the signed copy or an adapter with the original dossier stored beside it. */
export function writeCodexSkill(
  skillsDir: string,
  source: string,
  version: string,
  content: string,
  force?: boolean
): void {
  const { rendered, payloadFile } = renderCodexSkill(content, source, version);
  checkCodexSkillDestination(skillsDir, source, force);
  fs.mkdirSync(skillsDir, { recursive: true });
  const dest = path.join(skillsDir, skillBasename(source));
  // Stage outside the discovery directory so Codex only observes complete skills.
  const stage = fs.mkdtempSync(path.join(path.dirname(skillsDir), '.dossier-install-'));
  try {
    fs.writeFileSync(path.join(stage, 'SKILL.md'), rendered, 'utf8');
    writeSourceSidecar(stage, source);
    if (payloadFile) fs.writeFileSync(path.join(stage, payloadFile), content, 'utf8');
    if (!checkCodexSkillDestination(skillsDir, source, force)) {
      fs.renameSync(stage, dest);
      return;
    }
    // Keep the previously installed skill readable until the new payload is in place.
    for (const file of [...(payloadFile ? [payloadFile] : []), SOURCE_SIDECAR, 'SKILL.md']) {
      const target = path.join(dest, file);
      const stagedFile = path.join(stage, file);
      if (
        assertRegularFile(target) &&
        fs.readFileSync(target).equals(fs.readFileSync(stagedFile))
      ) {
        continue;
      }
      fs.renameSync(stagedFile, target);
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
