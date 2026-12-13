/**
 * Which issue-comment authors an artifact reader may act on (#808).
 *
 * `plan:v1` and `runstate:v1` artifacts are ordinary issue comments, so anyone who can
 * comment can forge one. GitHub's `author_association` for the comment is the check every
 * reader shares: repo OWNER, org MEMBER, or COLLABORATOR. It is a coarse "belongs to the
 * project" signal, NOT a proof of write permission (a MEMBER need not have push access; a
 * COLLABORATOR may be read/triage only) — it needs no extra API call and is what `gh issue
 * view --json comments` already returns.
 *
 * GitHub's `CommentAuthorAssociation` has no BOT value, and a comment posted with a GitHub
 * App / Actions token reports NONE or CONTRIBUTOR: such artifacts are NOT trusted by
 * association. A fleet that posts as a GitHub App is trusted only through an explicit
 * per-repo allowlist of App slugs (#1289) — see {@link trustedAppFor} and
 * {@link isTrustedComment}.
 */
export const TRUSTED_AUTHOR_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);

/**
 * True only for a string naming a trusted association. Fails closed: an absent field (a gh
 * that does not report it) or any non-string is untrusted.
 */
export function isTrustedAuthorAssociation(value: unknown): boolean {
  return typeof value === 'string' && TRUSTED_AUTHOR_ASSOCIATIONS.has(value);
}

/**
 * GitHub App slugs: lowercase letters, digits and hyphens, never a hyphen at either end. A
 * value outside this grammar (a wildcard, an uppercase login) is dropped from an allowlist
 * rather than matched loosely.
 */
const APP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

/**
 * The repo-level config file whose {@link TRUSTED_APPS_KEY} lists the GitHub Apps a reader
 * trusts (#1289). Readers fetch it from the repository's DEFAULT branch on GitHub — never a
 * local checkout or a PR branch — so changing it takes the same push access as the code.
 */
export const TRUSTED_APPS_CONFIG_FILE = '.dossierrc.json';

/** The literal top-level key (dotted, not nested) holding the allowlisted App slugs. */
export const TRUSTED_APPS_KEY = 'runstate.trusted_apps';

/** Where a skipped-author warning tells the operator an App identity can be trusted. */
export const TRUSTED_APPS_HINT = `\`${TRUSTED_APPS_KEY}\` in the repo's default-branch ${TRUSTED_APPS_CONFIG_FILE}`;

/**
 * Apps that can never be allowlisted: their identity is shared by every workflow or bot run
 * on the repository, so a workflow that echoes attacker text into a comment (`issue_comment`,
 * `pull_request_target`) would become a trusted milestone source.
 */
const UNTRUSTABLE_APPS: ReadonlySet<string> = new Set(['github-actions', 'dependabot']);

/**
 * The allowlist of GitHub Apps whose comments count as trusted (#1289), from a config value.
 *
 * Since App identities post with `author_association: NONE`, a fleet whose agents post as
 * an App (not as the operator's user) needs a way to trust them. The trust is EXPLICIT and
 * per App: trusting every bot would let any App installed with `issues:write` forge
 * milestones. Anything that is not an array of valid slugs contributes nothing (fail
 * closed); `github-actions` and `dependabot` are always dropped; duplicates are dropped.
 */
export function parseTrustedApps(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const slugs = value.filter(
    (v): v is string => typeof v === 'string' && APP_SLUG_RE.test(v) && !UNTRUSTABLE_APPS.has(v)
  );
  return [...new Set(slugs)];
}

/** The REST facts about who posted a comment — `GET /repos/{o}/{r}/issues/{n}/comments`. */
export interface AppAuthorship {
  /** `performed_via_github_app.slug` — absent when no App posted it. */
  appSlug?: unknown;
  /** `user.type` — `Bot` for an App's installation identity. */
  userType?: unknown;
  /** `user.login` — `<slug>[bot]` for an App's installation identity. */
  userLogin?: unknown;
}

/**
 * The allowlisted App that posted a comment as ITSELF, or null (#1289).
 *
 * All three facts must agree: `performed_via_github_app.slug` is on the allowlist, the
 * author is a `Bot`, and its login is exactly `<slug>[bot]`. The login alone proves
 * nothing (it is not the field GitHub sets for the App), and the App field alone is not
 * enough either: GitHub also sets it when a USER acts through an App on their own behalf,
 * which would let anyone who authorised the App post as a trusted identity.
 */
export function trustedAppFor(
  authorship: AppAuthorship,
  trustedApps: readonly string[]
): string | null {
  const slug = authorship.appSlug;
  if (typeof slug !== 'string' || !trustedApps.includes(slug)) return null;
  if (authorship.userType !== 'Bot') return null;
  if (authorship.userLogin !== `${slug}[bot]`) return null;
  return slug;
}

/**
 * Whether a comment counts as trusted: a trusted author association, OR the reader
 * verified it was posted by an allowlisted GitHub App (`trustedApp`, set only by the
 * comment fetch after {@link trustedAppFor} agreed — gh's own JSON never carries it).
 */
export function isTrustedComment(comment: {
  authorAssociation?: unknown;
  trustedApp?: unknown;
}): boolean {
  if (isTrustedAuthorAssociation(comment.authorAssociation)) return true;
  return typeof comment.trustedApp === 'string' && comment.trustedApp !== '';
}
