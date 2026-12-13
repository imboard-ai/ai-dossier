/**
 * Plan artifact protocol (`plan:v1`) — the canonical per-issue plan stored as a GitHub
 * issue comment (#462 / RFC-0001 C.6).
 *
 * Issues used to be planned up to three times (triage, fleet prep, plan-issue). The
 * artifact replaces that with ONE plan on the issue that consumers validate-and-refine
 * instead of recreating. It lives on the issue — not a file — because batch preparation
 * runs before any branch exists.
 *
 * Everything here is pure and dependency-free (no `gh`, network, or fs) so it can be unit
 * tested directly — the same discipline as `runstate.ts`. Subprocess access lives in the
 * command layer (`commands/plan.ts`).
 */

import { isTrustedComment } from '@ai-dossier/core';
import { MAX_BODY_LENGTH, type ParsedMilestone, parseMilestone, RUNSTATE_MARKER } from './runstate';

/**
 * Opens every plan artifact comment. Unlike the runstate marker, it carries `head=` — the
 * repo HEAD the plan was written against — because `validate` measures how far the repo
 * has moved since (head-distance) as a staleness signal.
 *
 * The marker must be the FIRST characters of the comment body; readers filter on that so
 * a plan quoted inside another comment cannot impersonate an artifact.
 */
export const PLAN_MARKER_PREFIX = '<!-- plan:v1 ';

/** Closes the marker line. */
const MARKER_SUFFIX = ' -->';

/** The five sections a plan artifact must carry, in canonical order. */
export const PLAN_SECTIONS = [
  'Problem',
  'Acceptance Criteria',
  'Predicted Files',
  'Approach',
  'Test Scope',
] as const;
export type PlanSection = (typeof PLAN_SECTIONS)[number];

/** `head=<7-40 hex chars>` — the short-sha form `git rev-parse --short HEAD` prints. */
const HEAD_IN_MARKER_RE = /^<!-- plan:v1 head=([0-9a-f]{7,40}) -->$/;

/**
 * Whether a value is a well-formed `head=` stamp: 7–40 lowercase hex characters.
 * `post --head` validates its override with this, so a plan can never be posted in a
 * form its own readers would refuse to recognize.
 */
export function isHeadSha(value: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(value);
}

/**
 * GitHub rejects an issue comment over 65536 characters with an opaque 422, and
 * `execFileSync` can hit E2BIG even earlier — the same cap `runstate` defends, imported
 * so the two protocols can never drift apart on it. Checked pre-flight so the failure
 * names the size instead of surfacing as "gh failed".
 */
export const MAX_ARTIFACT_BODY_LENGTH = MAX_BODY_LENGTH;

/** A parsed plan artifact. */
export interface PlanArtifact {
  /** Repo HEAD (short sha) the plan was posted against, from the marker. */
  head: string;
  /** The full comment body, marker included — what `get` prints in text mode. */
  raw: string;
  /** The comment body without the marker line — the plan's own markdown. */
  markdown: string;
  /** Raw markdown of each required section, keyed by section name. */
  sections: Record<PlanSection, string>;
  /** Repo-relative paths extracted from the Predicted Files section. */
  predictedFiles: string[];
  /**
   * Predicted-file paths whose bullet carries the `(new)` marker — the issue's scope is to
   * create them, so `validate` skips the missing-at-HEAD check for exactly these paths.
   */
  newFiles: Set<string>;
}

/**
 * Parse the marker line of a comment body.
 *
 * Returns the `head` sha when `body` OPENS with a well-formed marker, else `null` — a
 * body that merely contains the marker somewhere does not count, which is what keeps
 * quoted plans from being read as artifacts.
 */
export function parsePlanMarker(body: string): { head: string } | null {
  const firstLine = body.split('\n', 1)[0].trim();
  const match = HEAD_IN_MARKER_RE.exec(firstLine);
  return match ? { head: match[1] } : null;
}

/**
 * Extract the body of one `## <name>` section: everything from its header to the next
 * `## ` header or end of input. An `## ` at the very start of a line is a section header;
 * deeper nesting (`###`) belongs to the enclosing section.
 */
function extractSection(markdown: string, name: PlanSection): string | null {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === `## ${name}`);
  if (start === -1) return null;
  const collected: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    collected.push(line);
  }
  return collected.join('\n').trim();
}

/**
 * One parsed Predicted Files bullet: its path, and whether it carries the `(new)` marker
 * — see {@link parsePredictedFileBullets} for the bullet grammar.
 */
export interface PredictedFileBullet {
  path: string;
  isNew: boolean;
}

/**
 * Parse one Predicted Files bullet line, or `null` when the line is not a bullet / has no
 * path.
 *
 * The format (pinned in docs/reference/plan-artifact.md) is a bullet whose path is either
 * backticked — `- `path/to/file.ts` — why` — or the first bare token — `- path/to/file.ts
 * — why`. Backticks win when present so a reason containing slashes cannot masquerade as
 * a path. A path immediately followed by `(new)` (case-insensitive, before the `—`/`-`
 * separator if any) declares the file does not exist yet — the issue's scope is to create
 * it — e.g. `- \`path/to/new-file.ts\` (new) — why`.
 */
function parseOneBullet(line: string): PredictedFileBullet | null {
  const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
  if (!bullet) return null;
  const item = bullet[1].trim();
  if (item === '') return null;

  const codeSpan = /^`([^`]+)`/.exec(item);
  const candidate = codeSpan ? codeSpan[1] : item.split(/\s+/)[0];
  const path = candidate.replace(/[,;:]$/, '').trim();
  if (path === '') return null;

  const rest = item.slice(codeSpan ? codeSpan[0].length : candidate.length);
  const isNew = /^\s*\(new\)/i.test(rest);
  return { path, isNew };
}

/**
 * Every Predicted Files bullet, one per line — see {@link parseOneBullet} for the bullet
 * grammar. The single parse pass `extractPredictedFiles`, `extractNewPredictedFiles`, and
 * `plan validate`'s per-file loop all derive their answer from, so the section is only
 * ever split and matched once.
 */
export function parsePredictedFileBullets(sectionBody: string): PredictedFileBullet[] {
  const bullets: PredictedFileBullet[] = [];
  for (const line of sectionBody.split('\n')) {
    const bullet = parseOneBullet(line);
    if (bullet) bullets.push(bullet);
  }
  return bullets;
}

/** Repo-relative paths from the Predicted Files section, one per bullet — see {@link parsePredictedFileBullets}. */
export function extractPredictedFiles(sectionBody: string): string[] {
  return parsePredictedFileBullets(sectionBody).map((b) => b.path);
}

/**
 * Paths whose Predicted Files bullet carries the `(new)` marker — see
 * {@link parsePredictedFileBullets}. These declare a file the issue's scope is to CREATE,
 * so `plan validate` skips the missing-at-HEAD check for exactly these paths and instead
 * warns when one already exists. Never a superset of {@link extractPredictedFiles}'s
 * result.
 */
export function extractNewPredictedFiles(sectionBody: string): Set<string> {
  return new Set(
    parsePredictedFileBullets(sectionBody)
      .filter((b) => b.isNew)
      .map((b) => b.path)
  );
}

/**
 * Validate a markdown document as artifact content BEFORE it is posted: every required
 * section must be present as an `## <name>` header. Returns one error line per missing
 * section; empty means postable.
 */
export function validateArtifactBody(markdown: string): string[] {
  const missing = PLAN_SECTIONS.filter((section) => extractSection(markdown, section) === null);
  return missing.map((section) => `Missing required section '## ${section}'.`);
}

/** Build the comment body for a plan: marker line, then the validated markdown. */
export function buildPlanComment(head: string, markdown: string): string {
  return `${PLAN_MARKER_PREFIX}head=${head}${MARKER_SUFFIX}\n\n${markdown.trim()}\n`;
}

/**
 * Parse a full comment body into a {@link PlanArtifact}.
 *
 * A body whose marker is well-formed but whose sections are incomplete still parses
 * (readers must be able to read a malformed artifact in order to report it) — section
 * gaps surface as empty strings, and `validateArtifactBody` on the content is what
 * judges them.
 */
export function parsePlanArtifact(body: string): PlanArtifact | null {
  const marker = parsePlanMarker(body);
  if (!marker) return null;

  const markdown = body.split('\n').slice(1).join('\n').trim();
  const sections = {} as Record<PlanSection, string>;
  for (const section of PLAN_SECTIONS) {
    sections[section] = extractSection(markdown, section) ?? '';
  }
  const predictedFileBullets = parsePredictedFileBullets(sections['Predicted Files']);
  return {
    head: marker.head,
    raw: body,
    markdown,
    sections,
    predictedFiles: predictedFileBullets.map((b) => b.path),
    newFiles: new Set(predictedFileBullets.filter((b) => b.isNew).map((b) => b.path)),
  };
}

/** The canonical (latest) plan and the index of the comment carrying it. */
export interface LatestPlan {
  artifact: PlanArtifact;
  /** Index into the `commentBodies` array that was passed in. */
  index: number;
}

/**
 * The latest plan artifact across an issue's comments, oldest first.
 *
 * Supersede semantics are append-only like runstate: `post` never edits, so the LAST
 * parseable plan:v1 comment is the canonical plan and everything before it is history.
 * The index is returned so the caller can lift comment metadata (url, createdAt) from
 * the same comment without re-scanning for it.
 */
export function findLatestPlan(commentBodies: string[]): LatestPlan | null {
  let latest: LatestPlan | null = null;
  commentBodies.forEach((body, index) => {
    const parsed = parsePlanArtifact(body);
    if (parsed !== null) latest = { artifact: parsed, index };
  });
  return latest;
}

/** A comment as the trusted-plan read needs it: body plus who wrote it. */
export interface AuthoredComment {
  body: string;
  /** `authorAssociation` as gh reports it; `undefined` when gh did not report the field. */
  authorAssociation?: string;
  /** The author's login, for naming an ignored artifact. */
  author?: string;
  /** The allowlisted GitHub App that posted it, when the fetch verified one (#1289). */
  trustedApp?: string;
}

/** Where a skipped-author warning tells the operator an App identity can be trusted (#1289). */
const TRUSTED_APPS_HINT = "`runstate.trusted_apps` in the repo's default-branch .dossierrc.json";

/** A plan:v1 artifact skipped because its author is not owner/member/collaborator (#808). */
export interface IgnoredPlan {
  /** Index into the comments array that was passed in. */
  index: number;
  author: string;
  /** `authorAssociation` as reported, or `'unreported'` when gh omitted the field. */
  association: string;
}

/** The latest TRUSTED plan, plus every newer untrusted artifact that was passed over. */
export interface TrustedPlanRead {
  latest: LatestPlan | null;
  /** Untrusted plan:v1 artifacts, oldest first — only those NEWER than `latest` matter to a caller. */
  ignored: IgnoredPlan[];
}

/**
 * The latest plan artifact whose author is a repo owner / org member / collaborator (#808).
 *
 * A plan:v1 artifact is an issue comment anyone can post, and the deterministic
 * pre-screen acts on its predicted files (the `file-count` exclusion and `path-floor`
 * review reasons). Reading the LATEST artifact regardless of author lets a stranger post a
 * benign artifact over a legitimate one and dodge both. This read walks the comments and
 * only considers an artifact from a trusted author association (`isTrustedAuthorAssociation`), falling back to the
 * latest trusted one. Untrusted artifacts NEWER than the chosen one are reported in
 * `ignored` so the caller can surface them; older untrusted ones are noise and dropped.
 *
 * Fails closed: an absent or non-string `authorAssociation` is untrusted.
 */
export function findLatestTrustedPlan(comments: readonly AuthoredComment[]): TrustedPlanRead {
  let latest: LatestPlan | null = null;
  const untrusted: IgnoredPlan[] = [];
  comments.forEach((c, index) => {
    const parsed = parsePlanArtifact(c.body);
    if (parsed === null) return;
    if (isTrustedComment(c)) {
      latest = { artifact: parsed, index };
    } else {
      untrusted.push({
        index,
        author: c.author && c.author !== '' ? c.author : 'unknown',
        association: c.authorAssociation ?? 'unreported',
      });
    }
  });
  const floor = (latest as LatestPlan | null)?.index ?? -1;
  return { latest, ignored: untrusted.filter((u) => u.index > floor) };
}

/**
 * Bodies of only the comments a trusted author posted — the input for every milestone
 * (`runstate:v1`) read that ACTS on a comment. Fails closed like {@link findLatestTrustedPlan}.
 */
export function trustedCommentBodies(
  raw: ReadonlyArray<{ body?: unknown; authorAssociation?: unknown; trustedApp?: unknown }>
): string[] {
  return raw
    .filter((c) => isTrustedComment(c))
    .map((c) => (typeof c?.body === 'string' ? c.body : ''));
}

/** Project gh comments (`GhComment`-shaped, every field optional) into {@link AuthoredComment}s. */
export function toAuthoredComments(
  raw: ReadonlyArray<{
    body?: unknown;
    authorAssociation?: unknown;
    author?: { login?: unknown } | null;
    trustedApp?: unknown;
  }>
): AuthoredComment[] {
  return raw.map((c) => ({
    body: typeof c?.body === 'string' ? c.body : '',
    authorAssociation: typeof c?.authorAssociation === 'string' ? c.authorAssociation : undefined,
    author: typeof c?.author?.login === 'string' ? c.author.login : undefined,
    ...(typeof c?.trustedApp === 'string' ? { trustedApp: c.trustedApp } : {}),
  }));
}

/** One-line warning naming the untrusted plan artifacts a trusted read skipped. */
export function ignoredPlanWarning(ignored: readonly IgnoredPlan[]): string {
  const who = ignored
    .map((u) => `${JSON.stringify(u.author.slice(0, 40))} (${u.association})`)
    .join(', ');
  return `Ignored ${ignored.length} newer plan:v1 artifact(s) from author(s) who are not repo owner / org member / collaborator or an allowlisted GitHub App (${TRUSTED_APPS_HINT}): ${who} — only their artifacts feed predicted files.`;
}

/**
 * Deterministic risk-floor patterns for the Predicted Files scan (#462 AC3).
 *
 * "Risk floor" is review vocabulary: the minimum review effort a change deserves. Paths
 * touching these surfaces lift the floor — the verdict carries the flag so a caller (a
 * dossier, a human) can pick a stronger review tier. Path-only by design: a deterministic
 * check must not read file contents or call a model.
 */
export interface RiskFloorPattern {
  /** Name reported in the verdict reason. */
  name: string;
  /** True when any path segment or the file stem matches. */
  matches: (path: string) => boolean;
}

/** True when any `/`-separated segment matches `re`; the file stem counts as a segment. */
function segmentMatches(path: string, re: RegExp): boolean {
  const segments = path.split('/').filter((s) => s !== '');
  // `protocol.ts` should match a `protocol` rule the same way a `protocol/` directory
  // does, so the last segment is also tested without its extension.
  const last = segments[segments.length - 1];
  if (last?.includes('.')) {
    segments.push(last.slice(0, last.lastIndexOf('.')));
  }
  return segments.some((segment) => re.test(segment));
}

export const RISK_FLOOR_PATTERNS: readonly RiskFloorPattern[] = [
  {
    name: 'auth-secrets',
    matches: (p) =>
      segmentMatches(
        p,
        /^(auth|oauth|sso|session|credential|credentials|secret|secrets|token|login|logout)$/i
      ) || /\.(pem|key|p12|pfx)$/i.test(p),
  },
  {
    name: 'payments-billing',
    matches: (p) =>
      segmentMatches(p, /^(payments?|billing|invoices?|checkout|stripe|charges?|refunds?)$/i),
  },
  {
    name: 'migrations-schema',
    matches: (p) =>
      segmentMatches(p, /^(migrations?|migrate|schema|prisma|drizzle|knex|sequelize)$/i) ||
      /\.sql$/i.test(p),
  },
  {
    name: 'protocol-contract',
    matches: (p) => segmentMatches(p, /^(protocol|wire|openapi|swagger|grpc|proto|contracts?)$/i),
  },
];

/** Every risk-floor pattern a path hits, in pattern order. */
export function scanRiskFloor(paths: readonly string[]): Array<{ path: string; pattern: string }> {
  const hits: Array<{ path: string; pattern: string }> = [];
  for (const path of paths) {
    for (const pattern of RISK_FLOOR_PATTERNS) {
      if (pattern.matches(path)) hits.push({ path, pattern: pattern.name });
    }
  }
  return hits;
}

/**
 * Whether a comment body IS an artifact comment (`plan:v1` or `runstate:v1`) rather than
 * discussion (#611). Structural, by a **well-formed** opening marker — a plan body must
 * parse under {@link parsePlanMarker}, not merely start with its prefix, so a comment
 * opening `<!-- plan:v1 spoof -->` is discussion (which is what a reader would call it)
 * rather than something the drift check silently skips. A plan or runstate comment quoted
 * inside another comment (lines starting `>`) does not open the body and is likewise NOT
 * excluded: it counts as discussion, same as a human's own words would.
 */
export function isArtifactComment(body: string): boolean {
  return parsePlanMarker(body) !== null || body.startsWith(RUNSTATE_MARKER);
}

/** One issue comment as needed to compare it against the plan's own timestamp. */
export interface TimestampedComment {
  body: string;
  createdAt: string;
}

/** The two buckets {@link discussionDrift} splits an issue's non-artifact comments into. */
export interface DiscussionDrift {
  /** Discussion older than the plan — comments the plan should already reflect. */
  predating: TimestampedComment[];
  /** Discussion newer than the plan — drift since the plan was written. */
  postdating: TimestampedComment[];
}

/**
 * Non-artifact comments on the issue, split by whether they predate or postdate the plan
 * comment itself (#611). `head-distance` measures the plan's drift against the
 * **repository**; this measures its drift against the **issue's own discussion** — the one
 * place a human posts a correction. A comment whose timestamp cannot be parsed, or ties the
 * plan's own timestamp exactly, counts as neither (there is nothing actionable to report);
 * {@link unreadableCommentCount} reports the former separately so they are not silently
 * dropped. An unparseable `planCreatedAt` yields both buckets empty — with no plan
 * timestamp there is nothing to compare against, which callers must report rather than
 * mistake for "this issue has no discussion".
 */
export function discussionDrift(
  comments: readonly TimestampedComment[],
  planCreatedAt: string
): DiscussionDrift {
  const planTime = Date.parse(planCreatedAt);
  const predating: TimestampedComment[] = [];
  const postdating: TimestampedComment[] = [];
  if (Number.isNaN(planTime)) return { predating, postdating };

  for (const comment of comments) {
    if (isArtifactComment(comment.body)) continue;
    const time = Date.parse(comment.createdAt);
    if (Number.isNaN(time)) continue;
    if (time < planTime) predating.push(comment);
    else if (time > planTime) postdating.push(comment);
  }
  return { predating, postdating };
}

/**
 * How many non-artifact comments carry a `createdAt` {@link discussionDrift} could not
 * parse, and so placed in neither bucket. Reported rather than dropped: an under-count is
 * indistinguishable from a quiet issue otherwise (#611).
 */
export function unreadableCommentCount(comments: readonly TimestampedComment[]): number {
  let unreadable = 0;
  for (const comment of comments) {
    if (isArtifactComment(comment.body)) continue;
    if (Number.isNaN(Date.parse(comment.createdAt))) unreadable += 1;
  }
  return unreadable;
}

/** The most recent `createdAt` among a set of comments, or `null` when the set is empty or every timestamp is unparseable. */
export function newestTimestamp(comments: readonly TimestampedComment[]): string | null {
  let newest: { at: string; time: number } | null = null;
  for (const comment of comments) {
    const time = Date.parse(comment.createdAt);
    if (Number.isNaN(time)) continue;
    if (newest === null || time > newest.time) newest = { at: comment.createdAt, time };
  }
  return newest?.at ?? null;
}

/** An untrusted-author milestone a trusted read skipped. */
export interface IgnoredMilestone {
  author: string;
  association: string;
  phase: string;
  status: string;
}

/**
 * The runstate trail restricted to trusted authors (#932), plus the untrusted milestones
 * NEWER than the latest trusted one (older untrusted ones are noise). Fails closed: an
 * absent or non-string `authorAssociation` is untrusted.
 */
export function readTrustedMilestones(
  raw: ReadonlyArray<{
    body?: unknown;
    authorAssociation?: unknown;
    author?: { login?: unknown } | null;
    trustedApp?: unknown;
  }>
): { milestones: ParsedMilestone[]; ignored: IgnoredMilestone[] } {
  const milestones: ParsedMilestone[] = [];
  const untrusted: Array<IgnoredMilestone & { index: number }> = [];
  let floor = -1;
  raw.forEach((c, index) => {
    const parsed = parseMilestone(typeof c?.body === 'string' ? c.body : '');
    if (parsed === null) return;
    if (isTrustedComment(c)) {
      milestones.push(parsed);
      floor = index;
    } else {
      untrusted.push({
        index,
        author: typeof c?.author?.login === 'string' ? c.author.login : 'unknown',
        association: typeof c?.authorAssociation === 'string' ? c.authorAssociation : 'unreported',
        phase: parsed.phase,
        status: parsed.status,
      });
    }
  });
  return { milestones, ignored: untrusted.filter((u) => u.index > floor) };
}

/** One-line warning naming the untrusted milestones a trusted read skipped. */
export function ignoredMilestoneWarning(ignored: readonly IgnoredMilestone[]): string {
  const who = ignored
    .map(
      (u) =>
        `${JSON.stringify(u.author.slice(0, 40))} (${u.association}) phase=${JSON.stringify(u.phase.slice(0, 40))} status=${JSON.stringify(u.status.slice(0, 40))}`
    )
    .join(', ');
  return `Ignored ${ignored.length} newer runstate milestone(s) from author(s) who are not repo owner / org member / collaborator or an allowlisted GitHub App (${TRUSTED_APPS_HINT}): ${who} — only trusted milestones drive the scheduler.`;
}
