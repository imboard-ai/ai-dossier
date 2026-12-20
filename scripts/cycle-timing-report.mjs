#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const LABELS = {
  prOpen: 'PR open',
  agent: 'Scheduler-observed agent spans',
  ciQueue: 'CI queue',
  ciExecution: 'CI execution',
  ciLog: 'CI log spans (proxy)',
  mergeWait: 'Merge wait',
  intervention: 'Recorded operator intervention',
  cycle: 'Observed cycle envelope',
  unclassified: 'Unclassified within observed envelope',
};
const CLASSIFIED = ['ciQueue', 'ciExecution', 'mergeWait', 'intervention'];
const PHASE_LABELS = new Map([
  ['merge-wait', 'awaiting-merge-to-ship-done'],
  ['batch-merge-wait', 'batch-awaiting-merge-to-ship-done'],
]);
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function time(value) {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function span(start, end, name, through, warnings, key = null) {
  const from = time(start);
  const to = time(end);
  if ((start != null && from === null) || (end != null && to === null)) {
    warnings.push(`${name}: invalid timestamp`);
  }
  if (from === null || to === null) return null;
  if (to < from) {
    warnings.push(`${name}: end before start (clock skew or invalid chronology)`);
    return null;
  }
  if (to > through) {
    warnings.push(`${name}: ends after snapshot`);
    return null;
  }
  return { from, to, key };
}

/** Union of intervals on the same UTC timeline, preserving explicit zeros. */
function union(spans) {
  const intervals = [];
  for (const { from, to } of [...spans].sort((a, b) => a.from - b.from || a.to - b.to)) {
    const prior = intervals.at(-1);
    if (prior && from <= prior.to) prior.to = Math.max(prior.to, to);
    else intervals.push({ from, to });
  }
  return intervals;
}

function milliseconds(spans) {
  return spans.reduce((sum, { from, to }) => sum + to - from, 0);
}

function uncovered(envelopes, observations) {
  const covered = union(observations.filter(({ from, to }) => to > from));
  const gaps = [];
  for (const envelope of union(envelopes)) {
    let from = envelope.from;
    for (const observation of covered) {
      if (observation.to <= from) continue;
      if (observation.from >= envelope.to) break;
      if (observation.from > from) gaps.push({ from, to: observation.from });
      from = Math.max(from, observation.to);
    }
    if (from < envelope.to) gaps.push({ from, to: envelope.to });
  }
  return gaps;
}

function summarize(spans) {
  if (spans.length === 0) return { samples: 0, summedSeconds: null, wallSeconds: null };
  const seen = new Set();
  const distinct = spans.filter(({ key, from, to }) => {
    if (key == null) return true;
    const id = JSON.stringify([key, from, to]);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return {
    samples: distinct.length,
    summedSeconds: milliseconds(distinct) / 1000,
    wallSeconds: milliseconds(union(distinct)) / 1000,
  };
}

function checkId(check) {
  if (typeof check?.id !== 'string' && !Number.isSafeInteger(check?.id)) return null;
  if (!String(check.id).trim()) return null;
  return JSON.stringify([String(check.id), check.attempt ?? null]);
}

function evidenceRecords(records, identify, fields) {
  const byId = new Map();
  const conflicts = new Set();
  for (const record of records) {
    const id = identify(record);
    if (id === null) continue;
    const signature = JSON.stringify(fields.map((field) => record[field] ?? null));
    const prior = byId.get(id);
    if (prior && prior.signature !== signature) conflicts.add(id);
    else byId.set(id, { record, signature });
  }
  return { byId, conflicts };
}

const CHECK_FIELDS = [
  'name',
  'headSha',
  'timingSource',
  'queuedAt',
  'startedAt',
  'completedAt',
  'conclusion',
];

function readChecks(cycle, catalog, through, metrics, warnings) {
  const validHeads = new Set([cycle.pr.headSha, ...(cycle.pr.headShas ?? [])].filter(Boolean));
  const seen = new Set();
  for (const check of cycle.checks ?? []) {
    const id = checkId(check);
    if (!id) {
      warnings.push('Check omitted: no attempt identity');
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    if (catalog.conflicts.has(id)) {
      warnings.push('Check omitted: conflicting observations for one attempt');
      continue;
    }
    if (!validHeads.has(check.headSha)) {
      warnings.push('Check omitted: head is not tied to this PR');
      continue;
    }
    const run = span(check.startedAt, check.completedAt, 'Check run', through, warnings, id);
    if (check.timingSource === 'job-log') {
      if (run) metrics.ciLog.push(run);
      else if (check.startedAt == null || check.completedAt == null) {
        warnings.push('Check log span unavailable: missing log endpoint');
      }
      continue;
    }
    if (check.timingSource !== 'api') {
      warnings.push('Check omitted: unknown timing source');
      continue;
    }
    const queue = span(check.queuedAt, check.startedAt, 'Check queue', through, warnings, id);
    if (queue) metrics.ciQueue.push(queue);
    else if (check.queuedAt == null || check.startedAt == null) {
      warnings.push('Check queue unavailable: missing enqueue or start timestamp');
    }
    if (run) metrics.ciExecution.push(run);
    else if (check.startedAt == null || check.completedAt == null) {
      warnings.push('Check execution unavailable: missing start or completion timestamp');
    }
  }
}

function schedulerSpans(cycle, requirePr, through, warnings) {
  const unit = `issue:${cycle.issue}`;
  const active = new Map();
  const seen = new Set();
  const spans = [];
  let ambiguous = false;
  for (const event of cycle.events ?? []) {
    if (event.unit !== unit || (event.issue != null && event.issue !== cycle.issue)) continue;
    if (event.event !== 'spawned' && event.event !== 'exit-detected') continue;
    if (event.pr != null && event.pr !== cycle.pr.number) continue;
    if (requirePr && event.pr == null) {
      ambiguous = true;
      continue;
    }
    if (
      !Number.isSafeInteger(event.slot) ||
      event.slot < 0 ||
      !Number.isSafeInteger(event.pid) ||
      event.pid <= 0
    ) {
      warnings.push('Scheduler event omitted: missing process identity');
      continue;
    }
    const key = JSON.stringify([unit, event.slot, event.pid]);
    const identity = JSON.stringify([key, event.event, event.ts]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const started = active.get(key);
    if (event.event === 'spawned') {
      if (started) {
        warnings.push('Scheduler spawn overlapped an unmatched spawn with the same identity');
        active.set(key, { ambiguous: true });
      } else {
        active.set(key, { ts: event.ts });
      }
      continue;
    }
    active.delete(key);
    if (!started || started.ambiguous) {
      warnings.push('Scheduler exit has no unique matching spawn');
      continue;
    }
    const interval = span(
      started.ts,
      event.ts,
      'Scheduler span',
      through,
      warnings,
      `${key}:${started.ts}`
    );
    if (interval) spans.push(interval);
    else if (started.ts == null || event.ts == null)
      warnings.push('Scheduler span: missing timestamp');
  }
  if (active.size) warnings.push(`${active.size} scheduler spawn(s) lack a paired exit`);
  if (ambiguous)
    warnings.push(
      'Scheduler evidence omitted: this issue has multiple PRs and the event lacks a PR link'
    );
  return spans;
}

function loadRunstate() {
  const require = createRequire(import.meta.url);
  try {
    const { parseMilestones } = require('../cli/dist/runstate.js');
    const { buildStatsReport } = require('../cli/dist/runstate-stats.js');
    return { parseMilestones, buildStatsReport };
  } catch (error) {
    throw new Error('Run make build-cli before reporting from runstate comments.', {
      cause: error,
    });
  }
}

function phaseSpans(cycle, through, warnings) {
  if (!cycle.comments?.length) return [];
  const { parseMilestones, buildStatsReport } = loadRunstate();
  const milestones = parseMilestones([...new Set(cycle.comments)]);
  const prsByRun = new Map();
  for (const row of milestones) {
    if (!row.run || !/^\d+$/.test(row.keys.pr ?? '')) continue;
    const prs = prsByRun.get(row.run) ?? new Set();
    prs.add(Number(row.keys.pr));
    prsByRun.set(row.run, prs);
  }
  const runs = new Set();
  for (const [run, prs] of prsByRun) {
    if (!prs.has(cycle.pr.number)) continue;
    if (prs.size === 1) runs.add(run);
    else warnings.push('Runstate phase attribution is ambiguous across PRs');
  }
  if (runs.size === 0) {
    warnings.push('Runstate comments have no run tied to this PR');
    return [];
  }
  const report = buildStatsReport({
    trails: [{ issue: cycle.issue, milestones: milestones.filter((row) => runs.has(row.run)) }],
  });
  const intervals = [];
  for (const run of report.runs) {
    for (const phase of run.phases) {
      const label =
        PHASE_LABELS.get(phase.phase) ??
        (/^[\w-]{1,64}$/.test(phase.phase) ? phase.phase : 'unknown');
      const interval = span(phase.started_at, phase.ended_at, `Phase ${label}`, through, warnings);
      if (interval) intervals.push({ phase: label, ...interval });
    }
  }
  if (report.warnings.some((warning) => warning.includes('unusable at='))) {
    warnings.push(
      'Runstate includes an invalid or missing timestamp; phase timing breaks at the gap'
    );
  }
  return intervals;
}

function readCycle(cycle, repeatedIssue, capturedAt, catalog) {
  const warnings = [];
  const metrics = Object.fromEntries(Object.keys(LABELS).map((name) => [name, []]));
  const { pr } = cycle;
  const through = time(capturedAt);
  const prEnd = pr.mergedAt ?? pr.closedAt ?? (pr.state === 'open' ? capturedAt : null);
  const prInterval = span(pr.createdAt, prEnd, 'PR open', through, warnings);
  if (prInterval) metrics.prOpen.push(prInterval);
  else if (pr.createdAt == null || prEnd === null)
    warnings.push(
      'PR open duration unavailable: missing creation, closure, or known-open snapshot'
    );

  readChecks(cycle, catalog, through, metrics, warnings);
  // A green check or ready-for-review event does not establish that all merge
  // requirements were met. Only externally verified eligibility starts this clock.
  const merge = span(pr.mergeEligibleAt, pr.mergedAt, 'Merge wait', through, warnings);
  if (merge) metrics.mergeWait.push(merge);
  metrics.agent = schedulerSpans(cycle, repeatedIssue, through, warnings);

  const interventions = evidenceRecords(
    cycle.interventions ?? [],
    (record) => (typeof record?.id === 'string' && record.id.trim() ? record.id : null),
    ['startedAt', 'completedAt', 'source']
  );
  for (const [id, { record }] of interventions.byId) {
    if (
      interventions.conflicts.has(id) ||
      typeof record.source !== 'string' ||
      !record.source.trim()
    ) {
      warnings.push('Intervention omitted: conflicting or unidentified evidence');
      continue;
    }
    const interval = span(
      record.startedAt,
      record.completedAt,
      'Intervention',
      through,
      warnings,
      id
    );
    if (interval) metrics.intervention.push(interval);
  }

  const phases = phaseSpans(cycle, through, warnings);
  const intervals = [...Object.values(metrics).flat(), ...phases];
  if (intervals.length) {
    // Report the bounds we actually observed. They may be only the PR window.
    const envelope = {
      from: Math.min(...intervals.map(({ from }) => from)),
      to: Math.max(...intervals.map(({ to }) => to)),
    };
    metrics.cycle.push(envelope);
    metrics.unclassified = uncovered(
      [envelope],
      CLASSIFIED.flatMap((name) => metrics[name])
    );
  }
  return {
    issue: cycle.issue,
    pr: pr.number,
    merged: time(pr.mergedAt) !== null && time(pr.mergedAt) <= through,
    metrics,
    phases,
    warnings,
  };
}

export function buildCycleTimingReport(input) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(input?.repo ?? '') ||
    time(input.capturedAt) === null ||
    !Array.isArray(input.cycles)
  ) {
    throw new Error('Expected a repository, a valid capturedAt timestamp, and a cycles array.');
  }
  const prNumbers = new Set();
  const issueCounts = new Map();
  for (const cycle of input.cycles) {
    if (
      !Number.isSafeInteger(cycle?.issue) ||
      cycle.issue <= 0 ||
      !Number.isSafeInteger(cycle.pr?.number) ||
      cycle.pr.number <= 0 ||
      prNumbers.has(cycle.pr.number)
    ) {
      throw new Error(
        'Each cycle needs a positive issue number and a distinct positive PR number.'
      );
    }
    prNumbers.add(cycle.pr.number);
    issueCounts.set(cycle.issue, (issueCounts.get(cycle.issue) ?? 0) + 1);
  }
  const catalog = evidenceRecords(
    input.cycles.flatMap((cycle) => cycle.checks ?? []),
    checkId,
    CHECK_FIELDS
  );
  const cycles = input.cycles.map((cycle) =>
    readCycle(cycle, issueCounts.get(cycle.issue) > 1, input.capturedAt, catalog)
  );
  const summarizeMetrics = (rows) => {
    const metrics = Object.fromEntries(
      Object.keys(LABELS).map((key) => [key, summarize(rows.flatMap((row) => row.metrics[key]))])
    );
    if (metrics.cycle.samples) {
      metrics.unclassified.summedSeconds ??= 0;
      metrics.unclassified.wallSeconds =
        milliseconds(
          uncovered(
            rows.flatMap((row) => row.metrics.cycle),
            rows.flatMap((row) => CLASSIFIED.flatMap((key) => row.metrics[key]))
          )
        ) / 1000;
    }
    return metrics;
  };
  const summary = summarizeMetrics(cycles);
  const summarizePhases = (phases) => {
    const groups = new Map();
    for (const row of phases) {
      const group = groups.get(row.phase) ?? [];
      group.push(row);
      groups.set(row.phase, group);
    }
    return [...groups].map(([phase, rows]) => ({ phase, ...summarize(rows) }));
  };
  const largestWait =
    ['ciQueue', 'mergeWait', 'intervention']
      .filter((key) => summary[key].samples)
      .sort((a, b) => summary[b].wallSeconds - summary[a].wallSeconds)[0] ?? null;
  const longestCiLogSeconds = cycles
    .flatMap((cycle) => cycle.metrics.ciLog)
    .reduce((max, row) => Math.max(max ?? 0, (row.to - row.from) / 1000), null);
  return {
    repo: input.repo,
    capturedAt: input.capturedAt,
    summary,
    phases: summarizePhases(cycles.flatMap((cycle) => cycle.phases)),
    largestWait,
    longestCiLogSeconds,
    cycles: cycles.map((cycle) => ({
      issue: cycle.issue,
      pr: cycle.pr,
      merged: cycle.merged,
      metrics: summarizeMetrics([cycle]),
      phases: summarizePhases(cycle.phases),
      warnings: cycle.warnings,
    })),
  };
}

function formatSeconds(seconds) {
  return seconds === null ? 'Unavailable' : `${(seconds / 60).toFixed(2)} min`;
}

export function renderCycleTimingReport(report) {
  const row = (name, timing) =>
    `| ${name} | ${timing.samples} | ${formatSeconds(timing.summedSeconds)} | ${formatSeconds(timing.wallSeconds)} |`;
  const lines = [
    '# Cycle timing report',
    '',
    `${report.repo} at ${report.capturedAt}`,
    '',
    '| Evidence | Samples | Summed | Wall |',
    '|---|---:|---:|---:|',
    ...Object.entries(report.summary).map(([key, timing]) => row(LABELS[key], timing)),
    '',
    '## Runstate milestone spans',
    '',
  ];
  if (report.phases.length) {
    lines.push(
      'Awaiting-merge-to-ship-done spans are milestone timing and can include post-merge work.',
      '',
      '| Phase | Samples | Summed | Wall |',
      '|---|---:|---:|---:|',
      ...report.phases.map((phase) => row(phase.phase.replace(/[^\w-]/g, '?'), phase))
    );
  } else {
    lines.push('No linked phase spans were available.');
  }
  lines.push(
    '',
    '## By PR',
    '',
    '| Issue | PR | PR open | CI queue | CI execution | CI log spans (wall) | Merge wait | Operator | Unclassified |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  );
  for (const { issue, pr, metrics } of report.cycles) {
    const cells = [
      'prOpen',
      'ciQueue',
      'ciExecution',
      'ciLog',
      'mergeWait',
      'intervention',
      'unclassified',
    ].map((key) => formatSeconds(metrics[key].wallSeconds));
    lines.push(`| #${issue} | #${pr} | ${cells.join(' | ')} |`);
  }
  lines.push(
    '',
    report.largestWait
      ? `Largest measured wait by wall time was ${LABELS[report.largestWait]} at ${formatSeconds(report.summary[report.largestWait].wallSeconds)}.`
      : 'No timed CI queue, merge-wait, or operator interval was available.'
  );
  if (report.longestCiLogSeconds !== null) {
    lines.push(
      `The longest individual observed CI log span was ${formatSeconds(report.longestCiLogSeconds)}.`
    );
  }
  lines.push(
    '',
    'Wall time counts overlapping intervals once. Milestone and proxy spans are shown separately and leave gaps unclassified.'
  );
  const warnings = report.cycles.flatMap((cycle) =>
    cycle.warnings.map((warning) => `- #${cycle.pr} ${warning}`)
  );
  if (warnings.length) lines.push('', '## Evidence gaps', '', ...warnings);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [path, format, ...rest] = process.argv.slice(2);
    if (!path || rest.length || (format !== undefined && format !== '--json')) {
      throw new Error('Usage: node scripts/cycle-timing-report.mjs <capture.json> [--json]');
    }
    const report = buildCycleTimingReport(JSON.parse(readFileSync(path, 'utf8')));
    process.stdout.write(
      format === '--json' ? `${JSON.stringify(report, null, 2)}\n` : renderCycleTimingReport(report)
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
