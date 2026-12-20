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
import { type InstalledSkill, skillBasename } from './skill-sync';

export function codexSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

function isSkillName(name: string): boolean {
  return deriveSkillName(name) === name;
}

export function validateCodexSkillSource(source: string): void {
  const name = skillBasename(source);
  if (
    !/^[a-z0-9]+(?:-+[a-z0-9]+)*(\/[a-z0-9]+(?:-+[a-z0-9]+)*)+$/.test(source) ||
    !isSkillName(name)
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
  validateCodexSkillSource(source);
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
const FINGERPRINT_FILE = '.dossier-fingerprint.json';
const PAYLOAD_FILE = /^\.dossier-([0-9a-f]{64})\.ds\.md$/;

interface Fingerprint {
  skill: string;
  payload?: string;
}

export interface CodexInstalledSkill extends InstalledSkill {
  description?: string;
  fingerprint?: Fingerprint;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Missing inventories are empty. Symlinked inventory paths are never followed. */
export function readCodexInstalledSkills(skillsDir: string): CodexInstalledSkill[] {
  if (!assertDirectory(path.dirname(skillsDir)) || !assertDirectory(skillsDir)) return [];
  return fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isSkillName(entry.name))
    .flatMap((entry) => readCodexInstalledSkill(skillsDir, entry.name) ?? [])
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

export function readCodexInstalledSkill(
  skillsDir: string,
  name: string
): CodexInstalledSkill | undefined {
  if (!isSkillName(name)) throw new Error(`Invalid Codex skill directory name: "${name}".`);
  const dir = path.join(skillsDir, name);
  if (
    !assertDirectory(path.dirname(skillsDir)) ||
    !assertDirectory(skillsDir) ||
    !assertDirectory(dir)
  ) {
    return undefined;
  }

  const skillFile = path.join(dir, 'SKILL.md');
  if (!fs.lstatSync(skillFile, { throwIfNoEntry: false })?.isFile()) return undefined;
  const skill: CodexInstalledSkill = { dir: name };

  if (fs.lstatSync(path.join(dir, SOURCE_SIDECAR), { throwIfNoEntry: false })?.isFile()) {
    const source = readSourceSidecar(dir);
    if (source && skillBasename(source) === name) {
      try {
        validateCodexSkillSource(source);
        skill.source = source;
      } catch {
        // Only an installer-written registry path provides ownership.
      }
    }
  }
  try {
    const fm = parseDossierContent(fs.readFileSync(skillFile, 'utf8')).frontmatter;
    if (typeof fm.version === 'string') skill.version = fm.version;
    if (typeof fm.description === 'string') skill.description = fm.description;
  } catch {
    // A broken local edit still belongs to its recorded source.
  }

  const fingerprintPath = path.join(dir, FINGERPRINT_FILE);
  if (skill.source && fs.lstatSync(fingerprintPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const {
        source,
        skill: digest,
        payload,
      } = JSON.parse(fs.readFileSync(fingerprintPath, 'utf8'));
      if (
        source === skill.source &&
        typeof digest === 'string' &&
        /^[0-9a-f]{64}$/.test(digest) &&
        (payload === undefined || (typeof payload === 'string' && PAYLOAD_FILE.test(payload)))
      ) {
        skill.fingerprint = { skill: digest, payload };
      }
    } catch {
      // A missing or invalid fingerprint requires checking the pinned dossier.
    }
  }
  return skill;
}

export class CodexSkillEditError extends Error {
  constructor(name: string) {
    super(
      `Codex skill '${name}' has local edits or could not be matched to its installed version. Review it, then use --force to replace or remove it.`
    );
  }
}

export function assertCodexSkillUnedited(dir: string, expected: Fingerprint): void {
  const file = path.join(dir, 'SKILL.md');
  const payload = expected.payload ? path.join(dir, expected.payload) : undefined;
  if (
    !assertRegularFile(file) ||
    sha256(fs.readFileSync(file)) !== expected.skill ||
    (payload &&
      (!assertRegularFile(payload) ||
        sha256(fs.readFileSync(payload)) !== PAYLOAD_FILE.exec(expected.payload ?? '')?.[1]))
  ) {
    throw new CodexSkillEditError(path.basename(dir));
  }
}

export function fingerprintCodexSkill(
  content: string,
  source: string,
  version: string
): Fingerprint {
  const { rendered, payloadFile } = renderCodexSkill(content, source, version);
  return { skill: sha256(rendered), payload: payloadFile };
}

export function removeCodexSkill(skillsDir: string, source: string, expected?: Fingerprint): void {
  const name = skillBasename(source);
  if (!checkCodexSkillDestination(skillsDir, source)) {
    throw new Error(`Codex skill not found: ${name}`);
  }
  const dir = path.join(skillsDir, name);
  if (expected) assertCodexSkillUnedited(dir, expected);
  const fingerprintFile = path.join(dir, FINGERPRINT_FILE);
  const hasFingerprint = assertRegularFile(fingerprintFile);
  // Keep other files in the directory, including edited or unrecognized payloads.
  const payloads = fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => {
    const match = PAYLOAD_FILE.exec(entry.name);
    return (
      entry.isFile() && match && sha256(fs.readFileSync(path.join(dir, entry.name))) === match[1]
    );
  });
  fs.unlinkSync(path.join(dir, 'SKILL.md'));
  for (const payload of payloads) fs.unlinkSync(path.join(dir, payload.name));
  if (hasFingerprint) fs.unlinkSync(fingerprintFile);
  fs.unlinkSync(path.join(dir, SOURCE_SIDECAR));
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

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
  const digest = sha256(content);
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
  {
    force,
    expected,
    existingOnly,
  }: { force?: boolean; expected?: Fingerprint; existingOnly?: boolean }
): void {
  const { rendered, payloadFile } = renderCodexSkill(content, source, version);
  const name = skillBasename(source);
  const exists = checkCodexSkillDestination(skillsDir, source, force);
  if (!exists && (existingOnly || expected)) throw new Error(`Codex skill not found: ${name}`);
  fs.mkdirSync(skillsDir, { recursive: true });
  const dest = path.join(skillsDir, name);
  // Stage outside the discovery directory so Codex only observes complete skills.
  const stage = fs.mkdtempSync(path.join(path.dirname(skillsDir), '.dossier-install-'));
  try {
    fs.writeFileSync(path.join(stage, 'SKILL.md'), rendered, 'utf8');
    writeSourceSidecar(stage, source);
    fs.writeFileSync(
      path.join(stage, FINGERPRINT_FILE),
      JSON.stringify({ source, skill: sha256(rendered), payload: payloadFile }),
      'utf8'
    );
    if (payloadFile) fs.writeFileSync(path.join(stage, payloadFile), content, 'utf8');
    if (!checkCodexSkillDestination(skillsDir, source, force)) {
      if (existingOnly || expected) throw new Error(`Codex skill not found: ${name}`);
      fs.renameSync(stage, dest);
      return;
    }
    if (expected) assertCodexSkillUnedited(dest, expected);
    for (const file of [FINGERPRINT_FILE, ...(payloadFile ? [payloadFile] : [])]) {
      assertRegularFile(path.join(dest, file));
    }
    // Keep the previously installed skill readable until the new payload is in place.
    for (const file of [
      ...(payloadFile ? [payloadFile] : []),
      SOURCE_SIDECAR,
      'SKILL.md',
      FINGERPRINT_FILE,
    ]) {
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
