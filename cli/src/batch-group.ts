import { posix } from 'node:path';
import {
  type EnqueueInput,
  enqueueEntries,
  parseManifest,
  type SchedState,
} from '@ai-dossier/sched';
import {
  type AssessedIssue,
  type ComposeIssueInput,
  DEFAULT_MAX_MEMBERS,
  issuePaths,
  MIN_FORMABLE_MEMBERS,
} from './batch-compose';
import { MAX_PREDICTED_FILES } from './prescreen';
import { KEY_VALUE_RULES, requiredKeys } from './runstate';

const URGENT_TITLE = /\b(?:urgent|p0|active exploit|live security incident|ongoing data loss)\b/i;

function priority(input: ComposeIssueInput) {
  const labels = input.labels.join(' ');
  if (/\b(?:urgent|critical|security-incident|data-loss)\b/i.test(labels)) return 0;
  for (const n of [0, 1, 2, 3]) if (new RegExp(`\\bp${n}\\b`, 'i').test(labels)) return n;
  if (URGENT_TITLE.test(input.title)) return 0;
  for (const n of [1, 2, 3]) if (new RegExp(`\\bp${n}\\b`, 'i').test(input.title)) return n;
  return 2;
}

function candidate(input: ComposeIssueInput, a: AssessedIssue, base: string) {
  const c = input.classification;
  const tier = priority(input);
  // Isolate urgent reports without letting an author overwrite a maintainer's explicit tier.
  const urgent = tier === 0 || URGENT_TITLE.test(input.title);
  const paths = [
    ...new Set(issuePaths(input.body, input.predictedFiles).map((p) => posix.normalize(p))),
  ];
  const signals = new Set<string>();
  for (const path of paths) {
    if (path.endsWith('/')) signals.add(`module:${path.slice(0, -1)}`);
    else {
      signals.add(`file:${path}`);
      const dir = path.slice(0, path.lastIndexOf('/'));
      if (path.includes('/') && dir.includes('/')) signals.add(`module:${dir}`);
    }
  }
  for (const pkg of a.packages) signals.add(`workspace:${pkg}`);
  const areas = [
    ...new Set(
      (c?.areas ?? '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s !== 'none' && s !== 'unknown')
    ),
  ];
  for (const area of areas) signals.add(`area:${area}`);
  const diff = Number(c?.est_diff);
  const review =
    a.review === 'full' ||
    c?.review === 'full' ||
    diff > 400 ||
    Number(c?.est_files) > MAX_PREDICTED_FILES ||
    ['broad', 'unknown'].includes(c?.test_scope ?? '')
      ? 'full'
      : 'light';
  const risky = review === 'full' || c?.risk !== 'low';
  const limits: string[] = a.excluded.map((e) => e.code);
  if (urgent) limits.push('urgent');
  if (input.selfDependency) limits.push('self-dependency');
  if (input.unverifiedApp) limits.push('unverified-app');
  if (input.dependencyOverflow) limits.push('dependency-scan-limit');
  if (!input.predictedFiles?.length) limits.push('missing-plan');
  if (!c) limits.push('missing-classification');
  else {
    if (c.mode !== 'slot') limits.push('requires-full-cycle');
    if (
      requiredKeys('classify', 'done').some(
        (key) => !c[key] || !KEY_VALUE_RULES[key]?.test(c[key])
      ) ||
      !Number.isSafeInteger(diff) ||
      (risky && !areas.length)
    )
      limits.push('invalid-classification');
  }
  if (
    input.browserReview ||
    /visual_review\s*[:=]\s*true/i.test(input.body) ||
    input.labels.some((l) => /^(?:visual[-_]review|browser[-_]verified)$/i.test(l))
  )
    limits.push('browser-review');
  const declared = input.body.match(/^[ \t]*base_branch[ \t]*[:=][ \t]*(\S+)/im)?.[1];
  if ((declared && declared !== base) || (c?.base_branch && c.base_branch !== base))
    limits.push('different-base');
  return {
    issue: a.issue,
    title: a.title,
    tier,
    urgent,
    review,
    areas,
    risky,
    paths,
    signals,
    limits,
    exclusions: a.excluded,
    score: a.readiness.score,
    admissible: a.admissible,
  };
}
type Candidate = ReturnType<typeof candidate>;

// Prefer the strongest shared signal. Every member must have it: joining
// transitive A-B-C chains would combine unrelated changes through a bridge.
function partition(rows: Candidate[]) {
  const buckets = new Map<string, Candidate[]>();
  const remaining = new Set(rows);
  for (const row of rows) {
    if (!row.admissible || row.urgent) continue;
    for (const key of row.signals) {
      const members = buckets.get(key) ?? [];
      members.push(row);
      buckets.set(key, members);
    }
  }
  const groups: Candidate[][] = [];
  const order = ['file', 'module', 'workspace', 'area'];
  const strength = (key: string) => order.indexOf(key.split(':', 1)[0]);
  for (const [, bucket] of [...buckets].sort(
    ([x, a], [y, b]) => strength(x) - strength(y) || b.length - a.length || x.localeCompare(y)
  )) {
    const members = bucket.filter((m) => remaining.has(m));
    if (members.length < 2) continue;
    groups.push(members);
    for (const m of members) remaining.delete(m);
  }
  for (const m of remaining) groups.push([m]);
  return groups;
}

function violations(members: Candidate[], cap: number) {
  const limits = new Set(members.flatMap((m) => m.limits));
  if (members.length < MIN_FORMABLE_MEMBERS) limits.add('single');
  if (members.length > DEFAULT_MAX_MEMBERS) limits.add('max-members');
  if (members.filter((m) => m.review === 'full').length > cap) limits.add('review-full-cap');
  const files = new Set<string>(),
    areas = new Set<string>();
  for (const m of members) {
    for (const p of m.paths) {
      if (files.has(p)) limits.add('shared-code');
      files.add(p);
    }
    if (m.risky)
      for (const area of m.areas) {
        if (areas.has(area)) limits.add('same-area-risk');
        areas.add(area);
      }
  }
  return [...limits];
}

// The six-member ceiling bounds recursion depth. Prune conflicting prefixes
// and branches unable to beat the best valid split. Never label a partial
// search result maximal on an adversarial backlog.
function largestFit(members: Candidate[], cap: number) {
  let best: Candidate[] = [];
  let budget = 100000;
  function search(prefix: Candidate[], pool: Candidate[]) {
    if (prefix.length > best.length) best = prefix;
    if (best.length === DEFAULT_MAX_MEMBERS) return;
    for (let i = 0; i < pool.length && prefix.length + pool.length - i > best.length; i++) {
      if (--budget < 0) return;
      const next = [...prefix, pool[i]];
      if (next.length === 1 || !violations(next, cap).length) search(next, pool.slice(i + 1));
      if (best.length === DEFAULT_MAX_MEMBERS) return;
    }
  }
  search(
    [],
    members.filter((m) => !m.limits.length && (cap > 0 || m.review === 'light'))
  );
  return budget < 0 ? null : best.length >= MIN_FORMABLE_MEMBERS ? best : [];
}

export function groupBacklog(
  inputs: ComposeIssueInput[],
  assessed: AssessedIssue[],
  state: SchedState | null,
  cap: number,
  base: string,
  refusal: string | null
) {
  const rows = inputs
    .map((input, i) => candidate(input, assessed[i], base))
    .sort((a, b) => a.issue - b.issue);

  for (const row of rows) {
    if (refusal) row.limits.push(refusal);
    if (!state) row.limits.push('scheduler-unavailable');
  }
  const groups = partition(rows).map((members) => {
    members.sort((a, b) => a.tier - b.tier || b.score - a.score || a.issue - b.issue);
    const evidence =
      members.length === 1
        ? []
        : [...members[0].signals].filter((k) => members.every((m) => m.signals.has(k)));
    const limits = violations(members, cap);
    const split = limits.length ? largestFit(members, cap) : members;
    if (!split) limits.push('split-search-limit');
    const manifest: EnqueueInput[] = [];
    if (split?.length && state) {
      const batch = `preview-${split.map((m) => m.issue).join('-')}`;
      for (const m of split)
        manifest.push({
          issue: m.issue,
          batch,
          mode: 'slot',
          review: m.review === 'full' ? 'full' : 'light',
          base_branch: base,
        });
      try {
        enqueueEntries(state, parseManifest(manifest), new Date(0), { maxFullReviewMembers: cap });
      } catch (err) {
        limits.push(`enqueue: ${(err as Error).message}`);
        manifest.length = 0;
      }
    }
    const batchable = limits.length === 0;
    const route = !members[0].admissible
      ? 'hold'
      : batchable
        ? 'batch'
        : limits.some((l) =>
              ['shared-code', 'browser-review', 'requires-full-cycle', 'urgent', 'single'].includes(
                l
              )
            )
          ? 'full-cycle'
          : manifest.length
            ? 'split'
            : 'prepare';
    return {
      members: members.map((m) => m.issue),
      priority: `P${members[0].tier}`,
      evidence,
      ...(members[0].urgent
        ? { reason: 'Urgent issue isolated to avoid waiting for group preparation or review.' }
        : {}),
      batchable,
      limits,
      route,
      largest_split: batchable || !split ? null : manifest.map((m) => m.issue),
      manifest,
      details: members.map(({ issue, title, tier, review, areas, limits, exclusions }) => ({
        issue,
        title,
        priority: `P${tier}`,
        review,
        areas,
        exclusions,
        limits,
      })),
    };
  });
  return groups
    .sort(
      (a, b) =>
        a.priority.localeCompare(b.priority) ||
        b.members.length - a.members.length ||
        a.members[0] - b.members[0]
    )
    .map((g, i) => ({ rank: i + 1, ...g }));
}
