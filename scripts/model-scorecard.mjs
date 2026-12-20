#!/usr/bin/env node
// ------------------------------------------------------------------
// model-scorecard.mjs
//
// Standing cost/quality/speed tab per LLM (#566). Joins three sources that
// already exist but were never combined:
//   1. runstate trails (GitHub issue comments, both repos) — delivery
//      outcome, per-phase wall-clock, model identity. Parsed with the same
//      `parseMilestones`/`buildStatsReport` the `ai-dossier runstate stats`
//      command uses (required straight from `cli/dist`, not shelled out to,
//      so one `gh issue list --json comments` call per repo replaces N
//      `gh issue view` calls).
//   2. `~/.dossier/runs.jsonl` — per-issue token/cost/duration, via the same
//      `buildSchedCostReport` the `ai-dossier sched stats` command uses.
//   3. `~/.dossier/sched/<project>/events.jsonl` — per-issue dispatch tier,
//      agent CLI, and stall/escalation/unverified-exit counts. Local to
//      whichever host ran the dispatch (documented per-host gap: a run
//      dispatched from a different machine has no events.jsonl entry here).
//   4. Merged `batch/*` PRs (`gh pr list`) — the members a batch actually shipped, for the
//      Batch amortization section (#775): issues shipped per gate run, per batch and
//      against full-cycle.
//
// Deterministic — no LLM call anywhere in this script.
//
// Usage:
//   node scripts/model-scorecard.mjs [--days 30] [--since YYYY-MM-DD]
//                                     [--repos owner/name,owner/name]
//                                     [--out-md path] [--out-json path]
//                                     [--digest-out path]
//                                     [--repo-root dir] [--outcome-evidence path]
//                                     [--dry-run]
//
// Exit codes: 0 = ran (even with partial data), 1 = could not run at all
//             (no repo readable, no gh, no cli/dist build).
// ------------------------------------------------------------------

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseAgentUsage } from '@ai-dossier/core';
import {
  buildBatchRunLogEntries,
  JOURNAL_FILE,
  readJsonl,
  sanitizeSlug,
  schedRunsLogPath,
  schedStateDir,
} from '@ai-dossier/sched';

import { aggregateOutcomes, MERGE_SHA, parseOutcomeEvidence } from './model-scorecard-outcomes.mjs';

export class ScorecardError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScorecardError';
  }
}

/** Repos the scorecard covers by default — the two projects the fleet runs. */
export const DEFAULT_REPOS = ['imboard-ai/ai-dossier', 'imboard-ai/imboard-monorepo'];

/** Default output paths, shared between `parseArgs`' flag defaults and `main`'s. */
export const DEFAULT_OUT_MD = 'docs/reports/model-scorecard.md';
export const DEFAULT_OUT_JSON = 'docs/reports/evidence/model-scorecard.json';
export const DEFAULT_OUTCOME_EVIDENCE = 'docs/reports/evidence/model-scorecard-outcomes.json';

/** A model bucket's delivery rate dropping this many points week-over-week gets flagged. */
const DELIVERY_RATE_DROP_THRESHOLD = 0.1;

/** Rolling window, in days, when neither `--days` nor `--since` is given. */
export const DEFAULT_WINDOW_DAYS = 30;

/** How many regressing models the digest names before it starts counting the rest. */
const MAX_NAMED_DROPS = 3;

/**
 * `owner/name` -> the `~/.dossier/sched/<slug>/` directory name. Thin wrapper over
 * `@ai-dossier/sched`'s own `sanitizeSlug` — the package already owns this mapping
 * (`schedStateDir` uses it internally), so this exists only to give the mapping its
 * own name/test in this file rather than re-deriving it inline at each call site.
 */
export function projectSlug(repo) {
  return sanitizeSlug(repo);
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` `days` before `now`, for `--search "updated:>=<date>"` and the events window. */
export function windowStartDate(days, now = new Date()) {
  return new Date(now.getTime() - days * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Phases whose `done` means the issue was delivered.
 *
 * Injected from `cli/dist/runstate-stats.js`'s own `DELIVERED_PHASES` (see `main`) rather
 * than copied: delivery rate is the column a routing decision turns on, and a local copy
 * that drifted from the CLI's would report a different rate than `ai-dossier runstate
 * stats` for the same trail with nothing to flag the disagreement. This fallback is only
 * for direct unit calls that pass no list.
 */
const FALLBACK_DELIVERED_PHASES = ['ship', 'report', 'batch-ship', 'batch-report'];

function isDelivered(run, deliveredPhases = FALLBACK_DELIVERED_PHASES) {
  return run.last_status === 'done' && deliveredPhases.includes(run.last_phase);
}

function isBlocked(run) {
  return run.last_status === 'blocked';
}

/**
 * One issue's representative run, when its trail carries more than one `run=` id
 * (a requeue after a batch eviction, a fresh-entry redispatch — see full-cycle-issue's
 * "Resuming"). A delivered run always wins the pick, since that is the run whose outcome
 * the issue is actually scored on; otherwise the most recently started run stands in for
 * "where this issue currently sits".
 */
export function pickCanonicalRun(runs, deliveredPhases = FALLBACK_DELIVERED_PHASES) {
  if (runs.length === 0) return null;
  const delivered = runs.find((run) => isDelivered(run, deliveredPhases));
  if (delivered) return delivered;
  return [...runs].sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))[0];
}

/** The dispatch-info shape for an issue no `spawned`/`redispatched`/`stalled`/
 * `fence-written` event ever mentioned — shared by `buildDispatchInfo`'s own default and
 * `joinRepoRows`' fallback so the two can't silently drift apart on a future field. */
function emptyDispatchEntry() {
  return {
    tier: null,
    agentCli: null,
    dispatches: 0,
    launches: [],
    latestSpawnAt: null,
    stalls: 0,
    escalations: 0,
    unverifiedExits: 0,
  };
}

/** Dispatch tier / agent CLI / stall+escalation+unverified-exit counts, keyed by issue. */
export function buildDispatchInfo(events, sinceIso, untilIso) {
  const info = new Map();
  const get = (issue) => {
    let entry = info.get(issue);
    if (!entry) {
      entry = emptyDispatchEntry();
      info.set(issue, entry);
    }
    return entry;
  };

  const seen = new Set();
  const start = Date.parse(sinceIso);
  const end = Date.parse(untilIso);
  for (const event of events) {
    if (typeof event.issue !== 'number' || typeof event.ts !== 'string') continue;
    const timestamp = Date.parse(event.ts);
    if (!Number.isFinite(timestamp) || timestamp > end) continue;
    const inWindow = timestamp >= start;
    if (!inWindow && event.event !== 'spawned') continue;
    if (!addOnce(seen, event)) continue;
    const entry = get(event.issue);
    const executor = typeof event.cmd === 'string' ? event.cmd.trim().split(/\s+/)[0] : '';
    if (event.event === 'spawned') {
      // A scored issue contributes its full history. Count successful launches,
      // including older ones and launches missing executor or tier labels.
      entry.dispatches++;
      entry.launches.push({ executor, tier: event.tier, model: event.model });
      entry.latestSpawnAt = Math.max(entry.latestSpawnAt ?? timestamp, timestamp);
    }
    if (!inWindow) continue;
    if (event.event === 'spawned' || event.event === 'redispatched') {
      if (knownLabel(event.tier)) entry.tier = event.tier;
      if (executor) entry.agentCli = executor;
    }
    if (event.event === 'redispatched') entry.escalations += 1;
    if (event.event === 'stalled') entry.stalls += 1;
    // `fence-written` is the takeover record a redispatch writes before respawning over
    // a zombie/unverified-exit run — the closest per-issue signal events.jsonl carries
    // for what the reports call "unverified-exits" (no event is named that literally).
    if (event.event === 'fence-written') entry.unverifiedExits += 1;
  }

  return info;
}

/**
 * The per-dispatch agent logs under `~/.dossier/sched/<slug>/runs/`, the third source AC1
 * names — and the one `runs.jsonl` cannot replace.
 *
 * `runs.jsonl` is written by the `ai-dossier` wrapper, so a dispatch the wrapper did not
 * observe (or observed before #564 fixed its telemetry) records `total_cost_usd: null`
 * while the agent CLI's own `result` record, appended to the run log, has the real figure.
 * On this host that gap covers most of the historical cohort, so without this source the
 * cost column is `N/A` for whole models and the report reads as "no telemetry exists" when
 * it does. Used strictly as a per-field FALLBACK (see `mergeCost`) — `runs.jsonl` stays
 * authoritative wherever it reported a value, so nothing already attributed moves.
 */
const RUN_LOG_DIR = 'runs';

/** `issue-526.log`, `batch-b-20260901-02-m2-542.log` -> the issue number they belong to. */
export function issueFromRunLogName(name) {
  const match = /-(\d+)\.log$/.exec(name);
  return match ? Number(match[1]) : null;
}

/** Sum of `values`' non-null entries, or null when none of them reported anything. */
function sumOrNull(values) {
  const present = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  return present.length > 0 ? sum(present) : null;
}

function recordKey(record, excluded) {
  return JSON.stringify(
    Object.keys(record)
      .filter((field) => field !== excluded)
      .sort()
      .map((field) => [field, record[field]])
  );
}

function addOnce(seen, record) {
  const key = recordKey(record);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function measuredNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function measuredCost(entry) {
  if (entry.cost_available === false) return { status: 'unsupported' };
  const estimate =
    entry.estimated_cost_usd ?? (entry.cost_estimated === true ? entry.total_cost_usd : null);
  if (measuredNumber(estimate)) return { status: 'estimated', value: estimate };
  if (entry.cost_estimated !== true && measuredNumber(entry.total_cost_usd)) {
    return { status: 'known', value: entry.total_cost_usd };
  }
  return { status: 'missing' };
}

function measuredUsage(entry) {
  const counts = [
    entry.input_tokens,
    entry.output_tokens,
    entry.cache_creation_tokens,
    entry.cache_read_tokens,
  ];
  if (counts.every(measuredNumber)) return { status: 'known', value: sum(counts) };
  return { status: counts.some(measuredNumber) ? 'partial' : 'missing' };
}

function issueMeasurement(primary, fallback, attempts, measure) {
  const samples = primary.map(measure);
  // A second representation of the same attempts fills an entirely absent field.
  // A partial or explicitly unpriced primary measurement cannot be completed by
  // also counting the totals from a log that may describe those same attempts.
  const chosen = samples.some((sample) => sample.status !== 'missing')
    ? samples
    : fallback.map(measure);
  const known = chosen.filter((sample) => sample.status === 'known');
  const estimates = chosen.filter((sample) => sample.status === 'estimated');
  const unsupported = chosen.filter((sample) => sample.status === 'unsupported').length;
  const observedValue = sumOrNull(known.map((sample) => sample.value));
  const estimatedValue = sumOrNull(estimates.map((sample) => sample.value));
  let status = 'missing';
  if (known.length === attempts) status = 'known';
  else if (estimates.length === attempts) status = 'estimated';
  else if (unsupported === attempts) status = 'unsupported';
  else if (chosen.some((sample) => sample.status !== 'missing')) status = 'partial';
  return { status, observedValue, estimatedValue, unsupported, fromFallback: chosen !== samples };
}

/**
 * One run log's `result` records rolled into the same field shape `buildSchedCostReport`
 * produces, so the two are mergeable without a translation layer.
 *
 * A log accumulates across redispatches (the engine appends rather than truncating), so
 * every `result` record in it is summed — that is the issue's whole dispatch cost, which is
 * what `runs.jsonl` reports too. A replay with the same result id counts once.
 */
export function aggregateAgentRunLog(text, seen = new Set()) {
  const measurements = [];
  for (const line of text.split('\n')) {
    // The log accumulates across dispatches. Normalize one terminal result at
    // a time so the canonical stream parser does not retain only the last one.
    if (!line.includes('"result"')) continue;
    try {
      const record = JSON.parse(line);
      if (record?.type !== 'result') continue;
      // Session ids survive resumption. Only a result id identifies a replay.
      if (typeof record.uuid === 'string' && record.uuid && seen.has(record.uuid)) continue;

      const parsed = parseAgentUsage(line);
      const models = Object.entries(record.modelUsage ?? {})
        .filter(([, usage]) => usage !== null && typeof usage === 'object' && !Array.isArray(usage))
        .map(([model]) => model);
      const { result_text: _result, ...usage } = parsed ?? {};
      measurements.push({
        ...usage,
        models: distinctLabels(
          [...models, usage.model].filter(
            (model) =>
              typeof model === 'string' && model.length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(model)
          )
        ).slice(0, 16),
        hasResultId: typeof record.uuid === 'string' && record.uuid !== '',
        cost_available: record.cost_available ?? usage.cost_available,
        cost_estimated: record.cost_estimated,
        estimated_cost_usd: record.estimated_cost_usd,
        duration_ms: record.duration_ms,
      });
      if (typeof record.uuid === 'string' && record.uuid) seen.add(record.uuid);
    } catch {
      // Ignore truncated result lines while retaining the other attempts.
    }
  }
  if (measurements.length === 0) return null;
  const total = (field) => sumOrNull(measurements.map((sample) => sample[field]));
  return {
    runs: measurements.length,
    measurements,
    total_cost_usd: sumOrNull(
      measurements
        .map(measuredCost)
        .filter((sample) => sample.status === 'known')
        .map((sample) => sample.value)
    ),
    input_tokens: total('input_tokens'),
    output_tokens: total('output_tokens'),
    cache_creation_tokens: total('cache_creation_tokens'),
    cache_read_tokens: total('cache_read_tokens'),
    duration_ms: total('duration_ms'),
  };
}

/**
 * `runs.jsonl`'s figure per field, falling back to the agent log's where it reported none.
 *
 * Per FIELD, not per source: a dispatch can land a duration in `runs.jsonl` and its cost
 * only in the agent log. `source` records what actually supplied the cost, so the report
 * can disclose the fallback rather than presenting both as one telemetry stream.
 */
export function mergeCost(primary, fallback) {
  if (!primary && !fallback) return null;
  const pick = (field) => {
    if (field === 'total_cost_usd' && primary?.cost === 'unpriced') return null;
    return primary?.[field] ?? fallback?.[field] ?? null;
  };
  const costFromFallback = primary?.total_cost_usd == null && fallback?.total_cost_usd != null;
  return {
    total_cost_usd: pick('total_cost_usd'),
    input_tokens: pick('input_tokens'),
    output_tokens: pick('output_tokens'),
    cache_creation_tokens: pick('cache_creation_tokens'),
    cache_read_tokens: pick('cache_read_tokens'),
    duration_ms: pick('duration_ms'),
    tier: primary?.tier ?? null,
    costSource:
      pick('total_cost_usd') == null ? null : costFromFallback ? 'agent-log' : 'runs.jsonl',
  };
}

/** Every `key=value` a review-phase milestone records that this scorecard reads. */
function reviewFieldsOf(milestones) {
  // `batch-review` posts the same keys on a batch anchor, with `ac_met`/`ac_total` rolled
  // up across members -- so an anchor's conformance counts toward its model exactly like a
  // full-cycle run's, rather than reading as a run that was never conformance-checked.
  const review = milestones.findLast((m) => m.phase === 'review' || m.phase === 'batch-review');
  if (!review) return { fixed: null, escalated: null, acMet: null, acTotal: null };
  const numeric = (key) => {
    const value = Number(review.keys[key]);
    return Number.isFinite(value) ? value : null;
  };
  const acMet = numeric('ac_met');
  const acTotal = numeric('ac_total');
  return {
    fixed: numeric('fixed'),
    escalated: numeric('escalated'),
    // Both or neither: a met count without a total is not a conformance rate, and a zero
    // total would divide by zero downstream.
    acMet: acTotal !== null && acTotal > 0 ? acMet : null,
    acTotal: acMet !== null && acTotal !== null && acTotal > 0 ? acTotal : null,
  };
}

/**
 * A run's per-phase wall-clock, in seconds, keyed by phase.
 *
 * `buildStatsReport` already derives these spans from the milestones' `at=` stamps; this
 * only reshapes them. Phases repeat within a run (ship posts twice, a resumed run repeats
 * earlier phases), so spans are summed per phase rather than last-write-wins.
 */
function phaseSecondsOf(run) {
  const byPhase = {};
  for (const phase of run.phases ?? []) {
    if (phase.seconds == null || phase.seconds < 0) continue;
    byPhase[phase.phase] = (byPhase[phase.phase] ?? 0) + phase.seconds;
  }
  return byPhase;
}

function distinctLabels(values) {
  return [
    ...new Set(
      values
        .flatMap((value) => (typeof value === 'string' ? value.split(',') : []))
        .map((value) => value.trim())
        .filter(knownLabel)
    ),
  ];
}

function labelCoverage(attempts, ...sources) {
  // These sources can describe the same launches. A field is complete only
  // when one source covers the cohort, without adding overlapping samples.
  const covered = Math.max(...sources.map((source) => source.filter(Boolean).length));
  return covered >= attempts ? 'known' : covered > 0 ? 'partial' : 'missing';
}

function omitAmbiguousReplays(primary, corroboratedAttempts) {
  if (primary.length <= corroboratedAttempts) return primary;
  const keys = primary.map((entry) => recordKey(entry, 'timestamp'));
  const seen = new Set();
  const repeated = new Set();
  for (const key of keys) {
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  // Two otherwise identical rows with distinct timestamps may be two
  // attempts or a second record of one attempt. Retain neither amount when
  // there are too few independently evidenced launches or result ids.
  return primary.filter((_, index) => !repeated.has(keys[index]));
}

function dispatchAttribution(run, dispatch, primary, secondary, normalizeModel) {
  const launches = dispatch.launches ?? [];
  const eligible = omitAmbiguousReplays(
    primary,
    Math.max(launches.length, secondary.filter((sample) => sample.hasResultId).length, 1)
  );
  const ambiguous = eligible.length < primary.length;
  const completionTimes = primary
    .map((entry) => Date.parse(entry.timestamp))
    .filter(Number.isFinite);
  // A completion before the latest launch cannot describe that launch. Even
  // when older spawn events are gone, the new attempt increases the minimum.
  const beforeLatest =
    dispatch.latestSpawnAt !== null &&
    completionTimes.length > 0 &&
    completionTimes.every((time) => time < dispatch.latestSpawnAt);
  const attempts = Math.max(
    launches.length,
    primary.length + Number(beforeLatest),
    secondary.length,
    1
  );
  const reported = distinctLabels(secondary.flatMap((sample) => sample.models ?? []));
  const gate = distinctLabels([run.model]);
  const models = reported.length ? reported : gate;
  const allModels = distinctLabels([
    ...reported,
    ...gate,
    ...launches.map((launch) => launch.model),
    ...primary.map((entry) => entry.model),
  ]);
  const comparableNames = distinctLabels(allModels.map(normalizeModel));
  const executorSources = [
    launches.map((launch) => launch.executor),
    eligible.map((entry) => entry.llm),
  ].map((source) =>
    source.map((value) => (knownLabel(value) ? value.trim().split(/[\\/]/).at(-1) : null))
  );
  const tierSources = [
    launches.map((launch) => launch.tier),
    eligible.map((entry) => entry.tier),
  ].map((source) => source.map((value) => (knownLabel(value) ? value.trim() : null)));

  return {
    attempts,
    beforeLatest,
    ambiguous,
    eligible,
    models,
    actualModel: labelCoverage(
      attempts,
      secondary.map((sample) => sample.models?.length > 0),
      [gate.length > 0]
    ),
    executor: labelCoverage(attempts, ...executorSources),
    tier: labelCoverage(attempts, ...tierSources),
    mixed:
      comparableNames.length > 1 ||
      reported.length > 1 ||
      [executorSources, tierSources].some((sources) => distinctLabels(sources.flat()).length > 1),
  };
}

/**
 * Join one repo's runstate trails, sched cost report, and dispatch info into one row per
 * issue. Pure — every input is already-parsed data, so this is unit-testable without gh,
 * `ai-dossier`, or a filesystem in sight.
 */
export function joinRepoRows({
  repo,
  trails,
  statsReport,
  schedCost,
  runLogCost = new Map(),
  runEntriesByIssue,
  dispatchInfo,
  canonicalModelFn,
  providerOfFn,
  deliveredPhases,
}) {
  const runsByIssue = new Map();
  for (const run of statsReport.runs) {
    const list = runsByIssue.get(run.issue);
    if (list) list.push(run);
    else runsByIssue.set(run.issue, [run]);
  }
  const milestonesByIssue = new Map(trails.map((t) => [t.issue, t.milestones]));
  const costByIssue = new Map(schedCost.issues.map((c) => [c.issue, c]));

  const rows = [];
  for (const [issue, runs] of runsByIssue) {
    const run = pickCanonicalRun(runs, deliveredPhases);
    if (!run) continue;
    const primaryCost = costByIssue.get(issue);
    const fallback = runLogCost.get(issue);
    const cost = mergeCost(primaryCost, fallback);
    const dispatch = dispatchInfo.get(issue) ?? emptyDispatchEntry();
    const tier = dispatch.tier ?? primaryCost?.tier ?? null;
    const primary = runEntriesByIssue?.get(issue) ?? [];
    const secondary = fallback?.measurements ?? [];
    const agentCli =
      dispatch.agentCli ??
      primary.findLast((entry) => knownLabel(entry.llm))?.llm ??
      primaryCost?.provider ??
      null;
    const { eligible, ...attribution } = dispatchAttribution(
      run,
      dispatch,
      primary,
      secondary,
      canonicalModelFn
    );
    const measure = (read) => {
      const measurement = issueMeasurement(eligible, secondary, attribution.attempts, read);
      if (attribution.ambiguous && measurement.fromFallback) {
        return { ...measurement, status: 'partial', observedValue: null, estimatedValue: null };
      }
      if (attribution.ambiguous && measurement.status === 'missing') measurement.status = 'partial';
      return measurement;
    };
    const measurements = runEntriesByIssue
      ? { cost: measure(measuredCost), usage: measure(measuredUsage) }
      : null;
    const milestones = milestonesByIssue.get(issue) ?? [];
    const { fixed, escalated, acMet, acTotal } = reviewFieldsOf(milestones);
    const mergeShas = new Set(
      milestones
        .filter(
          (milestone) =>
            (milestone.run ?? milestone.keys?.run) === run.run &&
            milestone.status === 'done' &&
            ['ship', 'batch-ship'].includes(milestone.phase) &&
            MERGE_SHA.test(milestone.keys?.merge_commit ?? '')
        )
        .map((milestone) => milestone.keys.merge_commit)
    );
    const model =
      distinctLabels(attribution.models.map(canonicalModelFn)).join(',').slice(0, 200) || null;
    const rawModel = attribution.models.join(',').slice(0, 200) || null;

    rows.push({
      repo,
      issue,
      run: run.run,
      canonicalMergeSha: mergeShas.size === 1 ? [...mergeShas][0] : null,
      canonicalMergeConflict: mergeShas.size > 1,
      model,
      rawModel,
      provider: attribution.models.length === 1 ? providerOfFn(rawModel) : null,
      tier,
      agentCli,
      measurements,
      attribution: runEntriesByIssue ? attribution : null,
      mixedDispatch: attribution.mixed,
      delivered: isDelivered(run, deliveredPhases),
      blocked: isBlocked(run),
      costUsd: measurements
        ? measurements.cost.status === 'known'
          ? measurements.cost.observedValue
          : null
        : (cost?.total_cost_usd ?? null),
      inputTokens: cost?.input_tokens ?? null,
      outputTokens: cost?.output_tokens ?? null,
      // Cache tokens are billed, and on this fleet they dominate: issue #540's published
      // 13,624,069 input tokens is 262 uncached + 244,886 cache-creation + 13,378,921
      // cache-read. Counting only the uncached term understated the column ~280x.
      cacheCreationTokens: cost?.cache_creation_tokens ?? null,
      cacheReadTokens: cost?.cache_read_tokens ?? null,
      apiMinutes: cost?.duration_ms != null ? cost.duration_ms / 60000 : null,
      costSource: measurements
        ? measurements.cost.status === 'known'
          ? measurements.cost.fromFallback
            ? 'agent-log'
            : 'runs.jsonl'
          : null
        : (cost?.costSource ?? null),
      stalls: dispatch.stalls,
      escalations: dispatch.escalations,
      unverifiedExits: dispatch.unverifiedExits,
      reviewFixed: fixed,
      reviewEscalated: escalated,
      acMet,
      acTotal,
      ciFixAttempts: ciFixAttemptsOf(milestonesByIssue.get(issue) ?? []),
      // Wall-clock, from the milestone `at=` stamps -- distinct from `apiMinutes`, which is
      // the agent's billed session time. A run that stalled overnight shows the gap here.
      wallClockMinutes: run.total_seconds != null ? run.total_seconds / 60 : null,
      phaseSeconds: phaseSecondsOf(run),
    });
  }
  return rows;
}

const UNKNOWN_MODEL_LABEL = '<unknown>';
const UNKNOWN_TIER_LABEL = '<unknown>';

/**
 * The provider label for a model id that named no gateway — the run went straight to the
 * vendor. Spelled as a word rather than left blank so a sub-row is never mistaken for a
 * missing value.
 */
const DIRECT_PROVIDER_LABEL = 'direct';

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sum(values) {
  return values.reduce((a, b) => a + b, 0);
}

/**
 * Median wall-clock seconds per phase across a bucket's rows — the "speed … per phase"
 * half of AC1. Cost has no per-phase equivalent: `runs.jsonl` bills a whole agent session,
 * which usually spans several phases (see the report's Limitations).
 */
function phaseMediansOf(rows) {
  const byPhase = new Map();
  for (const row of rows) {
    for (const [phase, seconds] of Object.entries(row.phaseSeconds ?? {})) {
      const list = byPhase.get(phase) ?? [];
      list.push(seconds);
      byPhase.set(phase, list);
    }
  }
  return [...byPhase.entries()]
    .map(([phase, samples]) => ({ phase, n: samples.length, medianSeconds: median(samples) }))
    .sort((a, b) => b.medianSeconds - a.medianSeconds);
}

const COVERAGE_FIELDS = {
  actualModel: 'Actual model',
  executor: 'Executor',
  tier: 'Tier',
  billableUsage: 'Billable usage',
  cost: 'Reported cost',
};

function knownLabel(value) {
  return typeof value === 'string' && !/^(?:unknown|<unknown>|auto|n\/a)?$/i.test(value.trim());
}

function coverageOf(rows) {
  const fields = {};
  for (const key of Object.keys(COVERAGE_FIELDS)) {
    const statuses = { known: 0, missing: 0, unsupported: 0, estimated: 0, partial: 0 };
    let knownZero = 0;
    let observedTotal = null;
    let estimatedTotal = null;
    let withUnsupportedDispatch = 0;
    for (const row of rows) {
      const measurement =
        key === 'cost'
          ? (row.measurements?.cost ?? measuredCost({ total_cost_usd: row.costUsd }))
          : key === 'billableUsage'
            ? (row.measurements?.usage ??
              measuredUsage({
                input_tokens: row.inputTokens,
                output_tokens: row.outputTokens,
                cache_creation_tokens: row.cacheCreationTokens,
                cache_read_tokens: row.cacheReadTokens,
              }))
            : null;
      if (measurement) {
        statuses[measurement.status]++;
        if (measurement.unsupported > 0) withUnsupportedDispatch++;
        const observed = measurement.observedValue ?? measurement.value;
        if (measurement.status === 'known' && observed === 0) knownZero++;
        observedTotal = sumOrNull([observedTotal, observed]);
        estimatedTotal = sumOrNull([estimatedTotal, measurement.estimatedValue]);
        continue;
      }
      const labels = { actualModel: row.model, executor: row.agentCli, tier: row.tier };
      const status = row.attribution?.[key] ?? (knownLabel(labels[key]) ? 'known' : 'missing');
      statuses[status]++;
    }
    fields[key] = {
      numerator: statuses.known,
      denominator: rows.length,
      coverage: rows.length ? statuses.known / rows.length : null,
      knownZero,
      missing: statuses.missing,
      unsupported: statuses.unsupported,
      estimated: statuses.estimated,
      partial: statuses.partial,
      ...(key === 'cost'
        ? {
            reportedUsd: observedTotal,
            estimatedUsd: estimatedTotal,
            withUnsupportedDispatch,
          }
        : {}),
    };
  }
  return fields;
}

function billableTokensOf(row) {
  if (row.measurements) {
    const usage = row.measurements.usage;
    return usage.status === 'known' ? usage.observedValue : null;
  }
  if (row.inputTokens == null || row.outputTokens == null) return null;
  return (
    row.inputTokens + row.outputTokens + (row.cacheCreationTokens ?? 0) + (row.cacheReadTokens ?? 0)
  );
}

/** One bucket's rollup: cost/quality/speed over its rows, plus the confidence count. */
function bucketFrom(rows) {
  const n = rows.length;
  const delivered = rows.filter((r) => r.delivered);
  const blocked = rows.filter((r) => r.blocked);
  const deliveredCosts = delivered.map((r) => r.costUsd).filter((v) => v != null);
  const deliveredApiMinutes = delivered.map((r) => r.apiMinutes).filter((v) => v != null);
  const fixedSamples = rows.map((r) => r.reviewFixed).filter((v) => v != null);
  const escalatedSamples = rows.map((r) => r.reviewEscalated).filter((v) => v != null);
  const agentClis = [...new Set(rows.map((r) => r.agentCli).filter((v) => v != null))].sort();
  // Conformance: summed met/total across the runs that recorded a verdict, so the rate is
  // AC-weighted (a 1-of-8 run counts eight criteria), not an average of per-run averages.
  const conformanceRows = rows.filter((r) => r.acTotal != null && r.acMet != null);
  const acMet = sum(conformanceRows.map((r) => r.acMet));
  const acTotal = sum(conformanceRows.map((r) => r.acTotal));
  const deliveredWallClock = delivered.map((r) => r.wallClockMinutes).filter((v) => v != null);
  const tokenRows = delivered.filter((row) => billableTokensOf(row) !== null);
  const cacheTokenRows = tokenRows.filter(
    (r) => r.cacheCreationTokens != null || r.cacheReadTokens != null
  );

  return {
    n,
    ...(rows.some((row) => row.measurements)
      ? {
          coverage: coverageOf(rows),
          deliveredCoverage: coverageOf(delivered),
          mixedDispatchIssues: rows.filter((row) => row.mixedDispatch).length,
        }
      : {}),
    delivered: delivered.length,
    blocked: blocked.length,
    deliveryRate: n > 0 ? delivered.length / n : null,
    costPerDeliveredUsd:
      deliveredCosts.length > 0 ? sum(deliveredCosts) / deliveredCosts.length : null,
    costSamples: deliveredCosts.length,
    // Disclosed separately so a reader can tell an `ai-dossier`-observed figure from one
    // recovered out of the agent's own log — same arithmetic, different provenance.
    costFromRunLogSamples: delivered.filter(
      (r) => r.costUsd != null && r.costSource === 'agent-log'
    ).length,
    medianApiMinutes: deliveredApiMinutes.length > 0 ? median(deliveredApiMinutes) : null,
    billableTokensPerDeliveredIssue:
      tokenRows.length > 0 ? sum(tokenRows.map(billableTokensOf)) / tokenRows.length : null,
    tokenSamples: tokenRows.length,
    cacheTokenSamples: cacheTokenRows.length,
    medianWallClockMinutes: deliveredWallClock.length > 0 ? median(deliveredWallClock) : null,
    acMet: conformanceRows.length > 0 ? acMet : null,
    acTotal: conformanceRows.length > 0 ? acTotal : null,
    conformanceRate: acTotal > 0 ? acMet / acTotal : null,
    conformanceSamples: conformanceRows.length,
    stalls: sum(rows.map((r) => r.stalls)),
    escalations: sum(rows.map((r) => r.escalations)),
    unverifiedExits: sum(rows.map((r) => r.unverifiedExits)),
    // AC1 asks for these per issue. The raw sums stay in the sidecar (they are what the
    // journal actually counted); the tables show both, since a sum alone makes a large
    // bucket look worse than a small one purely for being large.
    stallsPerIssue: n > 0 ? sum(rows.map((r) => r.stalls)) / n : null,
    escalationsPerIssue: n > 0 ? sum(rows.map((r) => r.escalations)) / n : null,
    unverifiedExitsPerIssue: n > 0 ? sum(rows.map((r) => r.unverifiedExits)) / n : null,
    reviewFixed: fixedSamples.length > 0 ? sum(fixedSamples) : null,
    reviewEscalated: escalatedSamples.length > 0 ? sum(escalatedSamples) : null,
    // Per issue, not a bucket sum: the AC asks for "review findings fixed per issue", and a
    // raw sum makes a big bucket look worse than a small one purely for being bigger.
    reviewFixedPerIssue: fixedSamples.length > 0 ? sum(fixedSamples) / fixedSamples.length : null,
    reviewEscalatedPerIssue:
      escalatedSamples.length > 0 ? sum(escalatedSamples) / escalatedSamples.length : null,
    reviewSamples: fixedSamples.length,
    phaseMedians: phaseMediansOf(rows),
    agentClis,
  };
}

/**
 * The gateways one model's runs were served through, each with its own rollup.
 *
 * Normalization folds `llmgateway/glm-5.3`, `zai-coding-plan/glm-5.3`, and
 * `openrouter/~z-ai/glm-latest` into one `glm-5.3` row — which is what makes the row
 * readable, and also what would erase the only signal that says whether a gateway is
 * costing more or delivering less than the same weights served elsewhere. This puts that
 * back underneath the row it was folded into (#566 AC2).
 */
function providerBreakdown(rows) {
  const byProvider = new Map();
  for (const row of rows) {
    const provider = row.provider ?? DIRECT_PROVIDER_LABEL;
    const list = byProvider.get(provider) ?? [];
    list.push(row);
    byProvider.set(provider, list);
  }
  return [...byProvider.entries()]
    .map(([provider, list]) => ({ provider, ...bucketFrom(list) }))
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

/**
 * Group joined rows into per (model × repo × tier) buckets, per-model totals (all
 * repos/tiers folded), and a grand total — the "Per model × repo × tier (and totals)" AC.
 */
export function aggregateScorecard(
  rows,
  { windowStart, windowEnd, generatedAt, windowDays = null, since = null, repositories = [] }
) {
  const byKey = new Map();
  const byModel = new Map();

  for (const row of rows) {
    const model = row.model ?? UNKNOWN_MODEL_LABEL;
    const tier = row.tier ?? UNKNOWN_TIER_LABEL;
    // Keyed by the structured triple, not a joined/split string -- a raw model id or a
    // future tier label could contain a space, which would silently misassign columns
    // on a string round-trip.
    const key = JSON.stringify([model, row.repo, tier]);
    const entry = byKey.get(key) ?? { model, repo: row.repo, tier, rows: [] };
    entry.rows.push(row);
    byKey.set(key, entry);

    const modelList = byModel.get(model) ?? [];
    modelList.push(row);
    byModel.set(model, modelList);
  }

  const buckets = [...byKey.values()]
    .map(({ model, repo, tier, rows: bucketRows }) => ({
      model,
      repo,
      tier,
      ...bucketFrom(bucketRows),
    }))
    .sort(
      (a, b) =>
        a.model.localeCompare(b.model) ||
        a.repo.localeCompare(b.repo) ||
        a.tier.localeCompare(b.tier)
    );

  const totals = [...byModel.entries()]
    .map(([model, list]) => ({ model, ...bucketFrom(list), providers: providerBreakdown(list) }))
    .sort((a, b) => a.model.localeCompare(b.model));

  const grandTotal = { model: 'TOTAL', ...bucketFrom(rows) };

  // Per (repo x model), folding tiers away: AC4 asks the digest for the best cost/quality/
  // speed model PER REPO, and `totals` has already folded the repos together.
  const byRepoModel = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.repo, row.model ?? UNKNOWN_MODEL_LABEL]);
    const entry = byRepoModel.get(key) ?? {
      repo: row.repo,
      model: row.model ?? UNKNOWN_MODEL_LABEL,
      rows: [],
    };
    entry.rows.push(row);
    byRepoModel.set(key, entry);
  }
  const repoTotals = [...byRepoModel.values()]
    .map(({ repo, model, rows: repoRows }) => ({ repo, model, ...bucketFrom(repoRows) }))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.model.localeCompare(b.model));

  return {
    generatedAt,
    windowStart,
    windowEnd,
    // How the window was selected, so the report can print a command that reproduces it --
    // the header said "regenerate with `npm run scorecard`", which defaults to 30 days and
    // does not reproduce a `--since` snapshot.
    windowDays,
    since,
    buckets,
    totals,
    repoTotals,
    coverageByRepo: [...new Set([...repositories, ...rows.map((row) => row.repo)])]
      .sort()
      .map((repo) => {
        const cohort = rows.filter((row) => row.repo === repo);
        const fields = coverageOf(cohort);
        const mixedDispatchIssues = cohort.filter((row) => row.mixedDispatch).length;
        const ambiguousIssues = cohort.filter((row) => row.attribution?.ambiguous).length;
        return {
          repo,
          fields,
          delivered: coverageOf(cohort.filter((row) => row.delivered)),
          mixedDispatchIssues,
          ambiguousIssues,
          mixedDeliveredIssues: cohort.filter((row) => row.mixedDispatch && row.delivered).length,
          comparisonComplete:
            mixedDispatchIssues === 0 &&
            ambiguousIssues === 0 &&
            Object.values(fields).every((field) => field.coverage === 1),
        };
      }),
    grandTotal,
    phases: phaseMediansOf(rows),
  };
}

/**
 * Attach each model's delivery-rate change against the previous snapshot — AC1's "7-day
 * regressions where known", and the input to the digest's drop line.
 *
 * Separate from {@link aggregateScorecard} because the previous sidecar is I/O: this stays
 * a pure function over two already-parsed scorecards, and a run with no prior snapshot
 * simply attaches nothing rather than inventing a baseline.
 */
export function attachDeliveryRateDeltas(scorecard, previous) {
  if (!previous || !Array.isArray(previous.totals)) return scorecard;
  const prevByModel = new Map(previous.totals.map((t) => [t.model, t]));
  for (const total of scorecard.totals) {
    const prior = prevByModel.get(total.model);
    if (!prior || prior.deliveryRate == null || total.deliveryRate == null) continue;
    total.deliveryRateDelta = total.deliveryRate - prior.deliveryRate;
    total.deliveryRateBaselineWindowEnd = previous.windowEnd ?? null;
  }
  return scorecard;
}

/**
 * Cost is the one figure whose sample count routinely differs from the bucket's `n` —
 * cost telemetry is missing for plenty of historical dispatches (#564) — so callers that
 * need to disclose it (the tables) pass `samples`; the digest's inline mention doesn't.
 */
function fmtUsd(value, samples) {
  if (value == null) return 'N/A';
  return samples == null ? `$${value.toFixed(3)}` : `$${value.toFixed(3)} (n=${samples})`;
}
function fmtPct(value) {
  return value == null ? 'N/A' : `${(value * 100).toFixed(0)}%`;
}
function fmtMin(value) {
  return value == null ? 'N/A' : value.toFixed(1);
}
function fmtTokens(value, samples) {
  if (value == null) return 'N/A';
  const rendered = Math.round(value).toLocaleString('en-US');
  return samples == null ? rendered : `${rendered} (n=${samples})`;
}
function fmtRatio(value, samples) {
  if (value == null) return 'N/A';
  return `${(value * 100).toFixed(0)}% (n=${samples})`;
}
function fmtPerIssue(value, samples) {
  return value == null ? 'N/A' : `${value.toFixed(1)} (n=${samples})`;
}
function fmtDelta(value) {
  if (value == null) return '—';
  const points = value * 100;
  return `${points >= 0 ? '+' : ''}${points.toFixed(0)}pt`;
}
/** A journal count with its per-issue rate — AC1 asks for the rate, the sum is the evidence. */
function fmtCount(total, perIssue) {
  if (perIssue == null || total === 0) return String(total ?? 0);
  return `${total} (${perIssue.toFixed(2)}/issue)`;
}
function fmtSeconds(value) {
  if (value == null) return 'N/A';
  return value >= 60 ? `${(value / 60).toFixed(1)}m` : `${Math.round(value)}s`;
}

const MAX_CELL_LENGTH = 120;

/**
 * Make a value safe to interpolate into a markdown table cell or Telegram text. Model/
 * repo/tier values originate in a `model=`/`tier=` milestone key — a GitHub issue comment
 * anyone with comment access can author (`imboard-ai/ai-dossier` is public) — so a raw
 * value like `evil | 100% | $0.01` could otherwise spoof adjacent columns, and a stray
 * backtick could break out of the `` `${model}` `` code span into a markdown link.
 */
/**
 * Cap on a rendered warning. Longer than a table cell (a warning is a sentence, not a
 * column) but still bounded — warning text embeds `model=` values read off public issue
 * comments, and the write-path length check lives in the CLI, not here.
 */
const MAX_WARNING_LENGTH = 300;

/**
 * A data warning, made safe to render as a markdown bullet.
 *
 * Warnings carry untrusted model ids, so they get the same control-character scrub as a
 * table cell plus markdown-link neutralisation: this file is committed to a PUBLIC repo,
 * where `[click here](https://evil.example)` in a warning would render as a live link.
 */
function safeWarning(value) {
  let clean = '';
  for (const char of String(value)) {
    const code = char.codePointAt(0) ?? 0;
    clean += code < 0x20 || code === 0x7f ? '\uFFFD' : char;
  }
  clean = clean.replace(/[[\]]/g, (bracket) => (bracket === '[' ? '&#91;' : '&#93;'));
  return clean.length > MAX_WARNING_LENGTH ? `${clean.slice(0, MAX_WARNING_LENGTH)}…` : clean;
}

function safeCell(value) {
  let clean = '';
  for (const char of String(value)) {
    const code = char.codePointAt(0) ?? 0;
    clean += code < 0x20 || code === 0x7f ? '\uFFFD' : char;
  }
  clean = clean.replace(/\|/g, '\\|').replace(/`/g, "'");
  return clean.length > MAX_CELL_LENGTH ? `${clean.slice(0, MAX_CELL_LENGTH)}…` : clean;
}

/** The metric cells shared by a model row, a provider sub-row, and the grand total. */
function totalCells(bucket) {
  return [
    bucket.agentClis.length ? safeCell(bucket.agentClis.join(',')) : 'unknown',
    bucket.n,
    bucket.delivered,
    fmtPct(bucket.deliveryRate),
    fmtDelta(bucket.deliveryRateDelta),
    fmtRatio(bucket.conformanceRate, bucket.conformanceSamples),
    fmtUsd(bucket.costPerDeliveredUsd, bucket.costSamples),
    fmtTokens(bucket.billableTokensPerDeliveredIssue, bucket.tokenSamples),
    fmtMin(bucket.medianApiMinutes),
    fmtMin(bucket.medianWallClockMinutes),
    fmtPerIssue(bucket.reviewFixedPerIssue, bucket.reviewSamples),
    fmtCount(bucket.stalls, bucket.stallsPerIssue),
    fmtCount(bucket.escalations, bucket.escalationsPerIssue),
    fmtCount(bucket.unverifiedExits, bucket.unverifiedExitsPerIssue),
  ].join(' | ');
}

/** The bucket table's metric cells — same rollup, without the tokens/delta columns. */
function bucketCells(bucket) {
  return [
    bucket.agentClis.length ? safeCell(bucket.agentClis.join(',')) : 'unknown',
    bucket.n,
    bucket.delivered,
    fmtPct(bucket.deliveryRate),
    fmtRatio(bucket.conformanceRate, bucket.conformanceSamples),
    fmtUsd(bucket.costPerDeliveredUsd, bucket.costSamples),
    fmtMin(bucket.medianApiMinutes),
    fmtMin(bucket.medianWallClockMinutes),
    fmtPerIssue(bucket.reviewFixedPerIssue, bucket.reviewSamples),
    fmtCount(bucket.stalls, bucket.stallsPerIssue),
    fmtCount(bucket.escalations, bucket.escalationsPerIssue),
    fmtCount(bucket.unverifiedExits, bucket.unverifiedExitsPerIssue),
  ].join(' | ');
}

/** The exact command that reproduces this snapshot's window. */
function regenerateCommand(scorecard) {
  if (scorecard.since) return `npm run scorecard -- --since ${scorecard.since}`;
  if (scorecard.windowDays) return `npm run scorecard -- --days ${scorecard.windowDays}`;
  return 'npm run scorecard';
}

function renderCoverage(records) {
  const coverageCell = (field) =>
    `${field.numerator}/${field.denominator} (${fmtPct(field.coverage)})`;
  const lines = [
    '## Attribution coverage by repository',
    '',
    'The denominator is scored issues in the selected window. Each issue counts once,',
    'including resumed runs. The issue’s dispatch history through the snapshot contributes',
    'to its coverage. Actual models come from agent results, with a milestone as evidence',
    'for one attempt. Executor and tier require recorded labels. Each evidenced dispatch',
    'must have a label or measurement for an issue to count as covered for that field.',
    'Billable usage requires all four token counters for every evidenced dispatch.',
    '',
    `| Repository | ${Object.values(COVERAGE_FIELDS).join(' | ')} | Comparison |`,
    '|---|---|---|---|---|---|---|',
  ];
  for (const { repo, fields, comparisonComplete } of records) {
    lines.push(
      `| ${safeCell(repo)} | ${Object.keys(COVERAGE_FIELDS)
        .map((key) => coverageCell(fields[key]))
        .join(' | ')} | ${comparisonComplete ? 'Complete' : 'Incomplete'} |`
    );
  }
  lines.push(
    '',
    '| Repository | Known zero USD | Missing USD | Unsupported USD | Estimated USD only | Partial USD | Reported USD subtotal | Estimated USD subtotal |',
    '|---|---:|---:|---:|---:|---:|---:|---:|'
  );
  for (const {
    repo,
    fields: { cost },
  } of records) {
    lines.push(
      `| ${safeCell(repo)} | ${cost.knownZero} | ${cost.missing} | ${cost.unsupported} | ${cost.estimated} | ${cost.partial} | ${fmtUsd(cost.reportedUsd)} | ${fmtUsd(cost.estimatedUsd)} |`
    );
  }
  lines.push(
    '',
    'A partial issue has mixed or incomplete measurements across dispatches. Subtotals',
    'include only the measured portions and may be incomplete. Reported USD is telemetry',
    'from the executor, independent of invoiced spend. Estimated USD stays separate.',
    'Subscription quota never supplies a USD amount. Model rankings remain provisional',
    'where coverage is incomplete or multiple dispatch routes contributed to an issue.',
    'Cost and tokens per delivered issue use complete measurements only. The JSON sidecar',
    'also gives coverage for delivered issues alone and counts mixed routes and suspected',
    'replays. When separate attempts cannot be corroborated, ambiguous rows are excluded',
    'from monetary and token subtotals.'
  );
  return lines;
}

function renderOutcomes(outcomes) {
  const summary = (repo, row) => {
    const { numerator, denominator, coverage } = row.costCoverage;
    return `| ${repo} | ${row.scoredIssues} | ${row.deliveredIssues} | ${row.verifiedOutcomes} | ${fmtUsd(row.knownCostPerVerifiedOutcomeUsd)} | ${numerator}/${denominator} (${fmtPct(coverage)}) |`;
  };
  const lines = [
    '## Verified outcomes',
    '',
    'A verified outcome has explicit merge proof and matching release and downstream evidence.',
    'A stage can be explicitly not applicable. The legacy delivered count is unchanged.',
    'Cost uses only verified outcomes with complete reported issue-wide USD measurements.',
    '',
    '| Repository | Scored issues | Delivered | Verified outcomes | Known cost per verified outcome | Cost coverage |',
    '|---|---:|---:|---:|---:|---:|',
    ...outcomes.byRepo.map((row) => summary(safeCell(row.repo), row)),
    summary('**TOTAL**', outcomes.total),
    '',
    '| Stage | Verified | Pending | Failed | Not applicable | Unverifiable |',
    '|---|---:|---:|---:|---:|---:|',
    ...Object.entries(outcomes.total.stages).map(
      ([stage, c]) =>
        `| ${stage} | ${c.verified} | ${c.pending} | ${c.failed} | ${c['not-applicable']} | ${c.unverifiable} |`
    ),
    '',
    'The JSON sidecar records each issue’s stage status, target, observation time, and proof',
    'reference when available. See [outcome evidence](model-scorecard-outcomes.md).',
  ];
  if (outcomes.evidenceSource === 'explicit') {
    lines.push('Pass the same file with `--outcome-evidence` when regenerating this snapshot.');
  }
  return lines;
}

export function renderMarkdown(scorecard, { isFirstSnapshot = true } = {}) {
  const lines = [
    '# Model Scorecard',
    '',
    `Generated: ${scorecard.generatedAt} | Window: ${scorecard.windowStart} → ${scorecard.windowEnd}`,
    '',
    'Cost, quality, and speed per LLM, joined from runstate trails (GitHub), `runs.jsonl`',
    '(token/cost telemetry), and `events.jsonl` (dispatch tier, stall/escalation counts).',
    `Regenerate with \`${regenerateCommand(scorecard)}\`. See #566.`,
    '',
    '**`n` is a confidence column, not a metric** — a row with `n=1` is one data point, not',
    'a trend. Read `cost/delivered` and `delivery rate` alongside `n`, never alone.',
    '',
    '## Per model × repo × tier',
    '',
    '| Model | Repo | Tier | Agent CLI | n | Delivered | Delivery rate | AC met | Cost/delivered | Median API-min | Median wall-clock-min | Review fixed/issue | Stalls | Escalations | Unverified exits |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const b of scorecard.buckets) {
    lines.push(
      `| \`${safeCell(b.model)}\` | ${safeCell(b.repo)} | ${safeCell(b.tier)} | ${bucketCells(b)} |`
    );
  }

  lines.push(
    '',
    '## Totals per model (all repos/tiers)',
    '',
    'One row per model, with the gateways it was served through as `↳` sub-rows whenever',
    'there is more than one — the fold that makes the model row readable would otherwise',
    'hide a gateway costing more or delivering less than the same weights elsewhere.',
    '',
    'Billable tokens count **uncached input + cache-creation + cache-read + output** — cache',
    'reads are billed and, on this fleet, are the dominant term (issue #540: 262 uncached vs',
    '13.4M cache-read). That is the same total `batch-pilot-2-execution.md` §13 publishes.',
    '',
    '| Model | Provider | Agent CLI | n | Delivered | Delivery rate | Δ vs prev | AC met | Cost/delivered | Billable tokens/delivered | Median API-min | Median wall-clock-min | Review fixed/issue | Stalls | Escalations | Unverified exits |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
  );
  for (const t of scorecard.totals) {
    const providers = t.providers ?? [];
    const providerCell =
      providers.length === 1 ? safeCell(providers[0].provider) : `${providers.length} providers ↓`;
    lines.push(`| \`${safeCell(t.model)}\` | ${providerCell} | ${totalCells(t)} |`);
    if (providers.length > 1) {
      for (const provider of providers) {
        lines.push(`| ↳ | ${safeCell(provider.provider)} | ${totalCells(provider)} |`);
      }
    }
  }
  const g = scorecard.grandTotal;
  lines.push(`| **TOTAL** | — | ${totalCells(g)} |`);
  if (g.costFromRunLogSamples > 0) {
    lines.push(
      '',
      `Of the ${g.costSamples} delivered issues with a cost figure, ${g.costFromRunLogSamples} were`,
      "recovered from the dispatch's own agent log because `runs.jsonl` recorded none — see",
      'Limitations.'
    );
  }

  if (scorecard.coverageByRepo?.length) lines.push('', ...renderCoverage(scorecard.coverageByRepo));
  if (scorecard.outcomes) lines.push('', ...renderOutcomes(scorecard.outcomes));

  const amortizationLines = renderBatchAmortization(scorecard.batchAmortization);
  if (amortizationLines.length > 0) lines.push('', ...amortizationLines);

  lines.push(
    '',
    '## Wall-clock per phase (all models)',
    '',
    "Median seconds between a phase's milestone and the previous one, from the trails' own",
    '`at=` stamps. Wall-clock is the only per-phase measure available: cost AND API-minutes',
    'both come from one agent session that usually spans several phases, so neither can be',
    'attributed to a phase (see Limitations).',
    '',
    '| Phase | n | Median |',
    '|---|---|---|'
  );
  for (const phase of scorecard.phases ?? []) {
    lines.push(`| ${safeCell(phase.phase)} | ${phase.n} | ${fmtSeconds(phase.medianSeconds)} |`);
  }

  lines.push('', '## Reconciliation', '');
  if (isFirstSnapshot) {
    lines.push(
      'First snapshot (#566) spot-checked against `docs/reports/batch-pilot-2-execution.md`',
      '§13.3: issue #540 ($4.173) and #542 ($5.937) — both recovered from the same',
      '`~/.dossier/runs.jsonl` this script reads, via the now-fixed `ai-dossier sched stats`',
      "(#564/#573) — matched to the cent, and #540's 13,624,069 input / 48,049 output tokens",
      'matched exactly once cache-creation and cache-read were counted as billable (they are',
      '~99.98% of that input figure). Delivery rates in this window are broadly in line',
      "with `docs/reports/model-agnostic-fleet.md`'s retrospective figures (glm-5.3 and",
      'claude-sonnet-5 both ~86-88%), though the two reports use different windows and are',
      'not expected to match exactly.'
    );
  } else {
    lines.push(
      'This is a regenerated snapshot, not the first one — see git history for',
      '`docs/reports/model-scorecard.md` for prior windows. The first-snapshot',
      'reconciliation against `batch-pilot-2-execution.md` §13.3 and',
      '`model-agnostic-fleet.md` ran once, at #566.'
    );
  }
  lines.push(
    '',
    '## Limitations',
    '',
    '- **A moving version tag folds onto its pin only where someone declared the mapping.**',
    '  `glm-latest → glm-5.3` is declared (`MODEL_ALIASES` in `cli/src/runstate-stats.ts`,',
    '  the mapping #566 states) and folds, along with every routed spelling of it. Which',
    "  pin a `-latest` tag points at is a fact about the provider's state, not about the",
    '  string, so it cannot be derived here and it goes stale the moment the provider ships',
    '  a new version under the same tag — when that happens, update the value in',
    '  `MODEL_ALIASES` rather than reading the row as one version. Undeclared tags',
    '  (`kimi-latest`, which has both `kimi-k3` and `kimi-k3-fast` as plausible pins) keep',
    '  their own row and are named in Data warnings — a guessed alias misattributes cost',
    '  and quality silently, a missing one only splits a row.',
    '- **A context-window variant keeps its own row.** `claude-opus-5[1m]` does not fold',
    '  into `claude-opus-5`: the milestone protocol says the suffix should never have been',
    '  written (`gate` records the bare model id), but 1M-context is billed differently, so',
    '  folding it would blend two cost profiles to fix a formatting slip. Read the two rows',
    '  together when judging quality, separately when judging cost.',
    '- **Telemetry coverage is limited to evidence on this host.** Global `runs.jsonl`',
    '  scheduler issue records are scoped by the recorded working directory’s local GitHub',
    '  origin. Entries without an issue unit, including ordinary CLI runs, and entries with',
    '  an unknown origin do not contribute. Repository-local agent logs can supply an absent',
    '  measurement, but their totals are never added to overlapping global entries.',
    '  The count of evidenced dispatches is a lower bound. Older or off-host attempts',
    '  may have left no dispatch evidence at all.',
    '- **`Δ vs prev` is snapshot-over-snapshot, not a strict 7-day delta.** It compares this',
    '  run against whatever sidecar is on the base branch — two overlapping 30-day windows',
    '  when the weekly cron produced both, and a longer gap whenever a weekly PR went',
    '  unmerged. A baseline older than the window raises its own data warning naming the age,',
    '  so the column is never silently stale; read it as "since the last published snapshot".',
    '- **The window selects ISSUES by last update, not runs by date.** The trail read is',
    '  `gh issue list --search "updated:>=<start>"`, and a matched issue contributes its',
    '  whole dispatch history — so an old run on an issue merely touched inside the window',
    '  counts in full. Read the window as "every run on an issue active in the last N days",',
    '  not "every run started in the last N days".',
    '- **Coverage uses recorded launches through the snapshot, including launches before',
    '  the window.** The scorecard still counts stalls and escalations inside the window.',
    '  The bucket’s tier and executor display can be unknown when the local history has',
    '  no row for the selected window. Conflicting gate, requested, or actual model labels',
    '  are flagged as mixed since their costs cannot safely be ranked under one model.',
    '- **Cost and API-minutes per phase are not separable.** A dispatch is usually one',
    '  continuous agent session covering several phases, so both are recorded per issue, not',
    '  per phase — the per-phase section above reports wall-clock only, which the milestone',
    '  `at=` stamps do carry. For a per-phase breakdown of a single run rather than a median',
    '  across many, run `ai-dossier runstate stats` directly.',
    '- **Stall/escalation/unverified-exit counts are a per-host gap.** They come from',
    '  `~/.dossier/sched/<project>/events.jsonl`, which only exists on the machine that',
    '  ran the dispatch. A run dispatched from another host reports 0 for these columns',
    '  here even if it really stalled — `fleet-cli-audit.sh` documents which hosts exist;',
    '  this script does not collect across them.',
    '- **`Cost/delivered` averages only delivered issues.** Work that was dispatched and',
    '  then blocked, evicted, or abandoned is not in the denominator or the numerator —',
    '  see the `n` vs `Delivered` columns for how much of a bucket that excludes.',
    ''
  );

  if (scorecard.warnings?.length) {
    lines.push('## Data warnings', '');
    for (const w of scorecard.warnings) lines.push(`- ${safeWarning(w)}`);
    lines.push('');
  }

  return lines.join('\n');
}

export function renderJson(scorecard) {
  return `${JSON.stringify(scorecard, null, 2)}\n`;
}

/**
 * The weekly 6-line Telegram digest: best cost/quality/speed model overall, and any model
 * whose delivery rate dropped more than 10 points week-over-week against `previous` (the
 * prior week's JSON sidecar, or null on the first run / when unavailable).
 */
export function renderDigest(scorecard, previous) {
  const best = (rows, pick, better) => {
    const eligible = rows.filter((r) => r.n > 0 && pick(r) != null);
    if (eligible.length === 0) return null;
    return eligible.reduce((a, b) => (better(pick(b), pick(a)) ? b : a));
  };
  const lower = (a, b) => a < b;
  const higher = (a, b) => a > b;

  // AC4 asks for the best model PER REPO, but the message must stay six lines whatever the
  // repo count -- so each dimension is one line listing every repo's winner, rather than
  // one line per repo.
  const repos = [...new Set(scorecard.repoTotals?.map((r) => r.repo) ?? [])].sort();
  const perRepo = (pick, better, format, compare = () => true) => {
    const parts = [];
    for (const repo of repos) {
      if (!compare(repo)) {
        parts.push(`${safeCell(shortRepo(repo))} (incomplete coverage)`);
        continue;
      }
      const rows = scorecard.repoTotals.filter((r) => r.repo === repo);
      const winner = best(rows, pick, better);
      if (winner)
        parts.push(
          `${safeCell(shortRepo(repo))} ${safeCell(winner.model)} (${format(winner)}, n=${winner.n})`
        );
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  };

  const hasAttribution = (fields) =>
    ['actualModel', 'executor', 'tier'].every((field) => fields?.[field].coverage === 1);
  const comparable = (repo, { delivered = false, cost = false } = {}) => {
    const rows = scorecard.repoTotals.filter((row) => row.repo === repo);
    if (!rows.some((row) => row.coverage)) return true; // previous scorecard schema
    const coverage = scorecard.coverageByRepo?.find((row) => row.repo === repo);
    const fields = delivered ? coverage?.delivered : coverage?.fields;
    const mixed = delivered ? coverage?.mixedDeliveredIssues : coverage?.mixedDispatchIssues;
    return (
      mixed === 0 &&
      coverage?.ambiguousIssues === 0 &&
      hasAttribution(fields) &&
      (!cost || fields?.cost.coverage === 1)
    );
  };
  const byCost = perRepo(
    (r) => r.costPerDeliveredUsd,
    lower,
    (r) => fmtUsd(r.costPerDeliveredUsd),
    (repo) => comparable(repo, { delivered: true, cost: true })
  );
  const byQuality = perRepo(
    (r) => r.deliveryRate,
    higher,
    (r) => fmtPct(r.deliveryRate),
    (repo) => comparable(repo)
  );
  const bySpeed = perRepo(
    (r) => r.medianApiMinutes,
    lower,
    (r) => `${fmtMin(r.medianApiMinutes)} API-min`,
    (repo) => comparable(repo, { delivered: true })
  );

  // The drop check stays on the repo-folded totals: it answers "did this MODEL regress",
  // and splitting it per repo would halve every already-small sample.
  // EVERY model that dropped, not just the worst: a single-slot variable reported one
  // regression and gave no sign the others existed, which is the opposite of what a
  // routing alert is for. Same one-line-many-values shape as the per-repo lines above.
  const drops = [];
  let incompleteDrops = false;
  if (previous && Array.isArray(previous.totals)) {
    const prevByModel = new Map(previous.totals.map((t) => [t.model, t]));
    for (const total of scorecard.totals.filter((t) => t.n > 0)) {
      const prev = prevByModel.get(total.model);
      if (!prev || prev.deliveryRate == null || total.deliveryRate == null) continue;
      const delta = total.deliveryRate - prev.deliveryRate;
      if (delta < -DELIVERY_RATE_DROP_THRESHOLD) {
        if (
          (total.coverage && (!hasAttribution(total.coverage) || total.mixedDispatchIssues > 0)) ||
          (prev.coverage && (!hasAttribution(prev.coverage) || prev.mixedDispatchIssues > 0))
        ) {
          incompleteDrops = true;
          continue;
        }
        drops.push({ model: total.model, delta, from: prev.deliveryRate, to: total.deliveryRate });
      }
    }
    drops.sort((a, b) => a.delta - b.delta);
  }
  // Worst first, and the tail counted rather than dropped — a truncated alert that says so
  // still tells the operator to open the report; one that stays silent does not.
  const namedDrops = drops
    .slice(0, MAX_NAMED_DROPS)
    .map((d) => `${safeCell(d.model)} ${fmtPct(d.from)} → ${fmtPct(d.to)}`)
    .join(' · ');
  const dropOverflow =
    drops.length > MAX_NAMED_DROPS ? ` (+${drops.length - MAX_NAMED_DROPS} more)` : '';

  const dropThresholdPoints = Math.round(DELIVERY_RATE_DROP_THRESHOLD * 100);
  const warningCount = scorecard.warnings?.length ?? 0;
  const lines = [
    `📊 Model scorecard (${scorecard.windowStart} → ${scorecard.windowEnd})`,
    byCost ? `💰 Cheapest/delivered: ${byCost}` : '💰 Cheapest/delivered: no data',
    byQuality ? `🎯 Best delivery rate: ${byQuality}` : '🎯 Best delivery rate: no data',
    bySpeed ? `⚡ Fastest: ${bySpeed}` : '⚡ Fastest: no data',
    drops.length > 0
      ? `📉 Delivery rate drop >${dropThresholdPoints}pt: ${namedDrops}${dropOverflow}${incompleteDrops ? ' · incomplete attribution for other models' : ''}`
      : `📉 Delivery rate drop >${dropThresholdPoints}pt: ${incompleteDrops ? 'incomplete attribution' : 'none'}`,
    warningCount > 0
      ? `🔗 docs/reports/model-scorecard.md — ⚠️ ${warningCount} data warning(s)`
      : '🔗 docs/reports/model-scorecard.md',
  ];
  return lines.join('\n');
}

/** `owner/name` -> `name`, so three repo-qualified winners still fit one digest line. */
function shortRepo(repo) {
  const slash = repo.lastIndexOf('/');
  return slash === -1 ? repo : repo.slice(slash + 1);
}

// ------------------------------------------------------------------
// Batch amortization (#775, parent #770 P6). Batching exists to pay the CI gate ONCE for
// N issues, so the number that matters per batch is issues shipped per gate run. Pure —
// `main()` passes already-read trails, merged batch PRs, and per-host journal/log readers.
// ------------------------------------------------------------------

/** A scheduler-formed batch id (`b-20260920-01`, a halved dissolve's `b-20260920-01-a`). */
export const SCHED_BATCH_ID_RE = /^b-\d{8}-\d{2,}(?:-[a-z])*$/;

/**
 * `batch/b-20260920-01-20260920` → `b-20260920-01`; `batch/m3-20260908` → `m3` (a manual
 * batch-cycle PR). Null for a non-batch branch and for a MEMBER branch
 * (`batch/<id>-m<n>-<issue>`), which is never a batch PR's head.
 */
export function batchIdFromBranch(branch) {
  if (typeof branch !== 'string' || !branch.startsWith('batch/')) return null;
  const rest = branch.slice('batch/'.length);
  if (/^b-\d{8}-\d{2,}(?:-[a-z])*-m\d+-\d+$/.test(rest)) return null;
  const id = rest.replace(/-\d{8}$/, '');
  return id === '' ? null : id;
}

/** `4036,4037` → `[4036, 4037]`; null for anything that is not a comma list of issue numbers. */
function issueListOf(value) {
  if (typeof value !== 'string' || value === '') return null;
  const parts = value.split(',');
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  return parts.map(Number);
}

/**
 * One record per batch from its ANCHOR trail — the batch line (`batch-setup` →
 * `batch-report`) the scheduler posts on the anchor issue (RFC-0001 D.2).
 *
 * Keyed by batch id: `batch=` where a milestone carries it, else derived from
 * `batch-setup`'s `branch=`. `members=` is read only from `batch-review`/`batch-ship`,
 * where it is the member LIST — `batch-report`'s `members=` is a COUNT, and a
 * single-member list is indistinguishable from a count.
 */
export function collectBatchAnchors(trails) {
  const byId = new Map();
  for (const { issue, milestones } of trails) {
    const batchLine = (milestones ?? []).filter((m) => m.phase?.startsWith('batch-'));
    if (batchLine.length === 0) continue;
    const byRun = new Map();
    for (const m of batchLine) {
      const run = m.keys?.run ?? m.run ?? '';
      const list = byRun.get(run) ?? [];
      list.push(m);
      byRun.set(run, list);
    }
    for (const list of byRun.values()) {
      const id =
        list.map((m) => m.keys?.batch).find((v) => typeof v === 'string' && v !== '') ??
        list
          .filter((m) => m.phase === 'batch-setup')
          .map((m) => batchIdFromBranch(m.keys?.branch))
          .find((v) => v !== null) ??
        null;
      if (id === null) continue;
      const record = byId.get(id) ?? {
        batch: id,
        anchor: issue,
        setupAt: null,
        members: new Set(),
        requeued: new Set(),
        dissolved: false,
        blockedReason: null,
        pr: null,
        ciFixAttempts: null,
      };
      for (const m of list) {
        const keys = m.keys ?? {};
        if (m.phase === 'batch-setup' && typeof keys.at === 'string') {
          if (record.setupAt === null || keys.at < record.setupAt) record.setupAt = keys.at;
        }
        if (m.phase === 'batch-review' || m.phase === 'batch-ship') {
          for (const n of issueListOf(keys.members) ?? []) record.members.add(n);
        }
        for (const n of issueListOf(keys.requeued) ?? []) record.requeued.add(n);
        if (keys.dissolved === 'true') record.dissolved = true;
        if (m.status === 'blocked') record.blockedReason = keys.reason ?? 'blocked';
        if (/^\d+$/.test(keys.pr ?? '')) record.pr = Number(keys.pr);
        if (m.phase === 'batch-ship' && /^\d+$/.test(keys.ci_fix_attempts ?? '')) {
          record.ciFixAttempts = Number(keys.ci_fix_attempts);
        }
      }
      byId.set(id, record);
    }
  }
  return byId;
}

/** `ci_fix_attempts=` from a full-cycle run's last `ship` milestone, or null. */
function ciFixAttemptsOf(milestones) {
  const ships = milestones.filter(
    (m) => m.phase === 'ship' && /^\d+$/.test(m.keys?.ci_fix_attempts ?? '')
  );
  return ships.length > 0 ? Number(ships.at(-1).keys.ci_fix_attempts) : null;
}

const minutesBetween = (fromIso, toIso) => {
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  return Number.isFinite(ms) && ms >= 0 ? ms / 60000 : null;
};

/**
 * One row per batch in the window, joining its anchor trail, its merged PR (whose
 * closing references are the members that actually SHIPPED — a batch blocked at
 * `batch-validate` and recovered by hand never posts `batch-ship`, so the trail alone
 * reads it as unshipped), and — on the host that ran it — its journal and dispatch logs.
 *
 * A gate run is one CI gate on one PR: `1 + ci_fix_attempts` for a shipped batch, 0 for
 * one that never opened a merged PR. `journalOf`/`tokensOf` return null off-host.
 */
export function buildBatchRows({
  repo,
  anchors,
  prs,
  windowStartIso,
  journalOf = () => null,
  tokensOf = () => null,
  prepOf = () => null,
}) {
  // A manual batch-cycle id can be reused on another day (`batch/m3-20260908`,
  // `batch/m3-20260915`); key such PRs by their full head so neither PR's shipped issues
  // are lost. Scheduler ids are unique per day, so they keep the id anchors are keyed by.
  const idCounts = new Map();
  for (const pr of prs) {
    const id = batchIdFromBranch(pr.headRefName);
    if (id !== null) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }
  const prById = new Map();
  for (const pr of prs) {
    const id = batchIdFromBranch(pr.headRefName);
    if (id === null) continue;
    const key = idCounts.get(id) > 1 ? pr.headRefName.slice('batch/'.length) : id;
    if (!prById.has(key)) prById.set(key, pr);
  }
  const ids = new Set([
    ...[...anchors.values()]
      .filter((a) => a.setupAt === null || a.setupAt >= windowStartIso || prById.has(a.batch))
      .map((a) => a.batch),
    ...prById.keys(),
  ]);

  const rows = [];
  for (const id of ids) {
    const anchor = anchors.get(id) ?? null;
    const pr = prById.get(id) ?? null;
    const journal = journalOf(id);
    const byModel = tokensOf(id);
    const prep = prepOf(id);
    const shippedIssues = (pr?.closingIssuesReferences ?? [])
      .map((ref) => ref?.number)
      .filter((n) => typeof n === 'number');
    const enqueued = new Set([
      ...(anchor?.members ?? []),
      ...(anchor?.requeued ?? []),
      ...(journal?.members ?? []),
      ...shippedIssues,
    ]);
    const evicted = new Set([
      ...(journal?.evicted ?? []),
      ...(anchor?.dissolved ? (anchor?.requeued ?? []) : []),
    ]);
    const shipped = pr !== null;
    const gateRuns = shipped ? 1 + (anchor?.ciFixAttempts ?? 0) : 0;
    const tokenTerms = (byModel ?? [])
      .map((m) => m.billable_tokens)
      .filter((v) => typeof v === 'number');
    const costTerms = (byModel ?? [])
      .map((m) => m.total_cost_usd)
      .filter((v) => typeof v === 'number');
    const outcome = shipped
      ? 'shipped'
      : anchor?.dissolved
        ? 'dissolved'
        : anchor?.blockedReason
          ? 'blocked'
          : 'open';
    rows.push({
      repo,
      batch: id,
      kind: SCHED_BATCH_ID_RE.test(id) || anchor !== null ? 'sched' : 'manual',
      anchor: anchor?.anchor ?? null,
      outcome,
      blockedReason: shipped ? null : (anchor?.blockedReason ?? null),
      pr: pr?.number ?? anchor?.pr ?? null,
      membersEnqueued: enqueued.size > 0 ? enqueued.size : null,
      membersShipped: shipped ? shippedIssues.length : 0,
      shippedIssues,
      // Every issue the batch touched — excluded from the full-cycle comparison row.
      memberIssues: [...enqueued].sort((a, b) => a - b),
      evictions: evicted.size,
      gateRuns,
      gateWallClockMinutes: shipped ? minutesBetween(pr.createdAt, pr.mergedAt) : null,
      wallClockMinutes: shipped
        ? minutesBetween(anchor?.setupAt ?? pr.createdAt, pr.mergedAt)
        : null,
      billableTokens: tokenTerms.length > 0 ? sum(tokenTerms) : null,
      costUsd: costTerms.length > 0 ? sum(costTerms) : null,
      byModel: byModel ?? null,
      // #796: batch-prep spend (upper bound), disclosed separately from billableTokens.
      prepTokens: prep?.billable_tokens ?? null,
    });
  }
  return rows.sort((a, b) => a.repo.localeCompare(b.repo) || a.batch.localeCompare(b.batch));
}

/** Per-kind rollup of batch rows: the "issues per gate run" headline and its inputs. */
function batchSummaryOf(repo, kind, rows) {
  const shipped = rows.filter((r) => r.outcome === 'shipped');
  const sized = rows.filter((r) => r.membersEnqueued !== null);
  const membersShipped = sum(shipped.map((r) => r.membersShipped));
  const gateRuns = sum(rows.map((r) => r.gateRuns));
  const perShipped = (pick) => {
    const eligible = shipped.filter((r) => pick(r) != null && r.membersShipped > 0);
    const issues = sum(eligible.map((r) => r.membersShipped));
    return issues > 0
      ? { value: sum(eligible.map(pick)) / issues, samples: eligible.length }
      : null;
  };
  const tokens = perShipped((r) => r.billableTokens);
  const cost = perShipped((r) => r.costUsd);
  const prepTokens = perShipped((r) => r.prepTokens);
  const wall = perShipped((r) => r.wallClockMinutes);
  const gateWall = shipped.map((r) => r.gateWallClockMinutes).filter((v) => v != null);
  return {
    repo,
    kind,
    batches: rows.length,
    shippedBatches: shipped.length,
    dissolvedBatches: rows.filter((r) => r.outcome === 'dissolved').length,
    blockedBatches: rows.filter((r) => r.outcome === 'blocked').length,
    singleMemberBatches: sized.filter((r) => r.membersEnqueued === 1).length,
    singleMemberShare:
      sized.length > 0 ? sized.filter((r) => r.membersEnqueued === 1).length / sized.length : null,
    membersEnqueued: sized.length > 0 ? sum(sized.map((r) => r.membersEnqueued)) : null,
    membersShipped,
    evictions: sum(rows.map((r) => r.evictions)),
    gateRuns,
    issuesPerGateRun: gateRuns > 0 ? membersShipped / gateRuns : null,
    medianGateWallClockMinutes: median(gateWall),
    wallClockPerShippedIssueMinutes: wall?.value ?? null,
    billableTokensPerShippedIssue: tokens?.value ?? null,
    tokenSamples: tokens?.samples ?? 0,
    prepTokensPerShippedIssue: prepTokens?.value ?? null,
    prepSamples: prepTokens?.samples ?? 0,
    costPerShippedIssueUsd: cost?.value ?? null,
    costSamples: cost?.samples ?? 0,
  };
}

/**
 * The full-cycle comparison row for one repo: every delivered, non-batch issue is one
 * PR, so it pays `1 + ci_fix_attempts` gate runs for exactly one shipped issue.
 */
function fullCycleSummaryOf(repo, rows) {
  const delivered = rows.filter((r) => r.delivered);
  const gateRuns = sum(delivered.map((r) => 1 + (r.ciFixAttempts ?? 0)));
  const withTokens = delivered.map(billableTokensOf).filter((value) => value !== null);
  const costs = delivered.map((r) => r.costUsd).filter((v) => v != null);
  const wall = delivered.map((r) => r.wallClockMinutes).filter((v) => v != null);
  return {
    repo,
    kind: 'full-cycle',
    batches: null,
    shippedBatches: null,
    dissolvedBatches: null,
    blockedBatches: null,
    singleMemberBatches: null,
    singleMemberShare: null,
    membersEnqueued: rows.length,
    membersShipped: delivered.length,
    evictions: null,
    gateRuns,
    issuesPerGateRun: gateRuns > 0 ? delivered.length / gateRuns : null,
    medianGateWallClockMinutes: null,
    wallClockPerShippedIssueMinutes: wall.length > 0 ? sum(wall) / wall.length : null,
    billableTokensPerShippedIssue:
      withTokens.length > 0 ? sum(withTokens) / withTokens.length : null,
    tokenSamples: withTokens.length,
    costPerShippedIssueUsd: costs.length > 0 ? sum(costs) / costs.length : null,
    costSamples: costs.length,
  };
}

/**
 * Batch amortization for the whole scorecard: per-batch rows plus, per repo, one summary
 * row each for scheduler batches, manual batch-cycle PRs, and full-cycle runs (every
 * scored issue that is neither a batch member nor a batch anchor).
 */
export function aggregateBatchAmortization(batchRows, issueRows) {
  const repos = [
    ...new Set([...batchRows.map((r) => r.repo), ...issueRows.map((r) => r.repo)]),
  ].sort();
  const summary = [];
  for (const repo of repos) {
    const repoBatches = batchRows.filter((r) => r.repo === repo);
    const batchIssues = new Set(
      repoBatches.flatMap((r) => [...r.memberIssues, ...(r.anchor !== null ? [r.anchor] : [])])
    );
    for (const kind of ['sched', 'manual']) {
      const rows = repoBatches.filter((r) => r.kind === kind);
      if (rows.length > 0) summary.push(batchSummaryOf(repo, kind, rows));
    }
    const fullCycle = issueRows.filter((r) => r.repo === repo && !batchIssues.has(r.issue));
    if (fullCycle.length > 0) summary.push(fullCycleSummaryOf(repo, fullCycle));
  }
  return { summary, batches: batchRows };
}

function fmtMinOrNa(value) {
  return value == null ? 'N/A' : `${value.toFixed(0)} min`;
}
function fmtRatioOrNa(value) {
  return value == null ? 'N/A' : value.toFixed(2);
}
function fmtTokensOrNa(value, samples) {
  if (value == null) return 'N/A';
  const text =
    value >= 1e6
      ? `${(value / 1e6).toFixed(1)}M`
      : value >= 1e3
        ? `${(value / 1e3).toFixed(0)}k`
        : `${Math.round(value)}`;
  return samples == null ? text : `${text} (n=${samples})`;
}

const BATCH_KIND_LABEL = {
  sched: 'scheduler batches',
  manual: 'manual batch-cycle PRs',
  'full-cycle': 'full-cycle (1 PR per issue)',
};

/** The "Batch amortization" markdown section (#775). Empty when there is nothing to say. */
export function renderBatchAmortization(amortization) {
  if (!amortization || amortization.summary.length === 0) return [];
  const dash = (v) => (v == null ? '—' : String(v));
  const lines = [
    '## Batch amortization',
    '',
    'Batching exists to pay the CI gate **once for N issues** (#770), so the headline is',
    '**issues shipped per gate run**. A gate run is one CI gate on one PR: `1 + ci_fix_attempts`',
    'for a merged PR (batch or full-cycle alike), 0 for a batch that never merged. Shipped',
    "members are the merged batch PR's closing references — a batch blocked at `batch-validate`",
    'and recovered by hand never posts `batch-ship`, so its trail alone reads it as unshipped.',
    '',
    '| Repo | Kind | Batches | Single-member | Shipped / dissolved / blocked | Enqueued | Shipped issues | Evictions | Gate runs | **Issues/gate run** | Median gate wall-clock | Wall-clock/shipped issue | Billable tokens/shipped issue (excl. prep) | Prep tokens/shipped issue (separate) | Cost/shipped issue |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const s of amortization.summary) {
    const outcomes =
      s.batches == null ? '—' : `${s.shippedBatches} / ${s.dissolvedBatches} / ${s.blockedBatches}`;
    const single =
      s.singleMemberShare == null
        ? '—'
        : `${s.singleMemberBatches} (${fmtPct(s.singleMemberShare)})`;
    lines.push(
      `| ${safeCell(s.repo)} | ${BATCH_KIND_LABEL[s.kind] ?? s.kind} | ${dash(s.batches)} | ${single} | ${outcomes} | ${dash(s.membersEnqueued)} | ${s.membersShipped} | ${dash(s.evictions)} | ${s.gateRuns} | **${fmtRatioOrNa(s.issuesPerGateRun)}** | ${fmtMinOrNa(s.medianGateWallClockMinutes)} | ${fmtMinOrNa(s.wallClockPerShippedIssueMinutes)} | ${fmtTokensOrNa(s.billableTokensPerShippedIssue, s.tokenSamples)} | ${fmtTokensOrNa(s.prepTokensPerShippedIssue, s.prepSamples)} | ${fmtUsd(s.costPerShippedIssueUsd, s.costSamples)} |`
    );
  }
  lines.push(
    '',
    '### Per batch',
    '',
    '| Batch | Repo | Kind | Anchor | Outcome | Enqueued | Shipped | Evictions | Gate runs | PR | Gate wall-clock | Tokens by model | Prep tokens (separate) |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|'
  );
  for (const b of amortization.batches) {
    const models =
      b.byModel == null
        ? 'N/A (not on this host)'
        : b.byModel.length === 0
          ? 'none recorded'
          : b.byModel
              .map(
                (m) =>
                  `\`${safeCell(m.model ?? UNKNOWN_MODEL_LABEL)}\` ${fmtTokensOrNa(m.billable_tokens)}`
              )
              .join(', ');
    const outcome = b.blockedReason ? `${b.outcome} (${safeCell(b.blockedReason)})` : b.outcome;
    lines.push(
      `| \`${safeCell(b.batch)}\` | ${safeCell(b.repo)} | ${b.kind} | ${b.anchor == null ? '—' : `#${b.anchor}`} | ${outcome} | ${dash(b.membersEnqueued)} | ${b.membersShipped} | ${b.evictions} | ${b.gateRuns} | ${b.pr == null ? '—' : `#${b.pr}`} | ${fmtMinOrNa(b.gateWallClockMinutes)} | ${models} | ${fmtTokensOrNa(b.prepTokens)} |`
    );
  }
  lines.push(
    '',
    '- **Tokens per shipped issue EXCLUDES prep; prep is disclosed in its own column** (#796).',
    '  `batch-issues-preparation` (the classifier agents that pick members) runs in the operator',
    '  session, not a scheduler dispatch. `sched enqueue` records the calling session id',
    '  (`CLAUDE_CODE_SESSION_ID`) per batch in `<sched-dir>/batch-prep.jsonl`, and the usage ledger',
    "  attributes that session's tokens (subagents included) from the previous enqueue of the same",
    '  session (max 6h back) to this one. It is an upper bound: unrelated operator work in that',
    '  window counts too. `N/A` = no prep session recorded on this host (batches formed before',
    '  #796 cannot be backfilled; a batch prepared on another host reads N/A).',
    '- **A dissolved batch counts every requeued member as evicted** — the dissolve requeues',
    '  all unshipped members as full-cycle runs, so none of them shipped with the batch.',
    '- **A hand-recovered batch PR records no `ci_fix_attempts`** and counts as one gate run.',
    '- **`Wall-clock/shipped issue` is amortized throughput for batches, latency for full-cycle.**',
    '  A batch row is Σ batch wall-clock ÷ Σ shipped issues (a 300-min 3-member batch reads 100',
    '  min); the full-cycle row is the mean per-issue span. Batch token/cost figures include',
    "  evicted members' dispatch spend, while full-cycle averages delivered issues only.",
    '- **Tokens by model are per-host.** They come from `~/.dossier/sched/<slug>/runs/`',
    '  (`ai-dossier sched stats --batch <id>` reads the same logs); a batch run elsewhere',
    '  reads `N/A (not on this host)`, and a subscription-plan model is tokens without cost.',
    '- **Full-cycle `Wall-clock/shipped issue` is the milestone span; batch is batch-setup →',
    '  PR merge.** Gate wall-clock is PR open → merge, which includes CI and review waits.'
  );
  return lines;
}

// ------------------------------------------------------------------
// I/O — everything below this line touches gh, the filesystem, or cli/dist.
// Kept thin and injectable so `main()` is the only place tests need to fake.
// ------------------------------------------------------------------

/** `gh issue list` is capped at this many results per call (Step below appends a warning
 * if a repo's window actually hits it, rather than silently truncating). */
const GH_ISSUE_LIST_LIMIT = 500;

function ghIssueListWithComments(repo, since, execFile) {
  let out;
  try {
    out = execFile(
      'gh',
      [
        'issue',
        'list',
        '--repo',
        repo,
        '--state',
        'all',
        '--search',
        `updated:>=${since}`,
        '--json',
        'number,comments',
        '--limit',
        String(GH_ISSUE_LIST_LIMIT),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
  } catch (err) {
    throw new ScorecardError(`gh issue list failed for ${repo}: ${err.stderr || err.message}`);
  }
  return JSON.parse(out);
}

/** Upper bound on merged batch PRs read per repo per window. */
const GH_BATCH_PR_LIMIT = 200;

/**
 * Merged PRs whose head is a batch integration branch (`batch/<id>-YYYYMMDD`), merged in
 * the window. Their closing references are the members that shipped (#775).
 */
function ghMergedBatchPrs(repo, since, execFile) {
  let out;
  try {
    out = execFile(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repo,
        '--state',
        'merged',
        '--search',
        `head:batch/ merged:>=${since}`,
        '--json',
        'number,headRefName,createdAt,mergedAt,closingIssuesReferences',
        '--limit',
        String(GH_BATCH_PR_LIMIT),
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
  } catch (err) {
    throw new ScorecardError(`gh pr list failed for ${repo}: ${err.stderr || err.message}`);
  }
  const parsed = JSON.parse(out);
  // Filter client-side too: the search qualifier is a prefix match on GitHub's side, and
  // a fake/older gh may ignore it entirely.
  return (Array.isArray(parsed) ? parsed : []).filter(
    (pr) =>
      typeof pr?.headRefName === 'string' &&
      batchIdFromBranch(pr.headRefName) !== null &&
      typeof pr.mergedAt === 'string'
  );
}

/**
 * Per-issue cost recovered from `<sched state>/runs/*.log`, keyed by issue number.
 *
 * Best-effort by design: a missing directory, an unreadable file, or a log with no `result`
 * record all mean "nothing to recover here", never a failed run — this source only ever
 * fills gaps `runs.jsonl` left, so it must not be able to break a report that was fine
 * without it.
 */
function readRunLogCosts(runLogDir) {
  const byIssue = new Map();
  const seenByIssue = new Map();
  if (!existsSync(runLogDir)) return byIssue;
  let names;
  try {
    names = readdirSync(runLogDir);
  } catch {
    return byIssue;
  }
  for (const name of names.sort()) {
    if (!name.endsWith('.log')) continue;
    const issue = issueFromRunLogName(name);
    if (issue === null) continue;
    let aggregate;
    try {
      const seen = seenByIssue.get(issue) ?? new Set();
      seenByIssue.set(issue, seen);
      aggregate = aggregateAgentRunLog(readFileSync(join(runLogDir, name), 'utf8'), seen);
    } catch {
      continue;
    }
    if (!aggregate) continue;
    const prior = byIssue.get(issue);
    if (!prior) {
      byIssue.set(issue, aggregate);
      continue;
    }
    prior.runs += aggregate.runs;
    prior.measurements.push(...aggregate.measurements);
    for (const field of [
      'total_cost_usd',
      'input_tokens',
      'output_tokens',
      'cache_creation_tokens',
      'cache_read_tokens',
      'duration_ms',
    ]) {
      prior[field] = sumOrNull([prior[field], aggregate[field]]);
    }
  }
  return byIssue;
}

function scopeRunEntries(entries, execFile, until) {
  const byRepo = new Map();
  const repoByCwd = new Map();
  const seen = new Set();
  let unattributed = 0;
  const repoOf = (cwd) => {
    if (typeof cwd !== 'string' || !cwd) return null;
    if (!repoByCwd.has(cwd)) {
      let repo = null;
      try {
        const origin = String(
          execFile('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 4096,
          })
        ).trim();
        repo =
          /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i
            .exec(origin)?.[1]
            .toLowerCase() ?? null;
      } catch {
        // An unavailable local checkout cannot establish repository identity.
      }
      repoByCwd.set(cwd, repo);
    }
    return repoByCwd.get(cwd);
  };

  for (const entry of entries) {
    const match = /^issue:(\d+)$/.exec(entry?.unit ?? '');
    if (!match) continue;
    // A timestamped exact replay can be removed. Distinct attempts, including
    // resumed attempts sharing the same issue, stay in the sample.
    const completedAt = Date.parse(entry.timestamp);
    if (Number.isFinite(completedAt) && (completedAt > until || !addOnce(seen, entry))) continue;
    const repo = repoOf(entry.cwd);
    if (!repo) {
      unattributed++;
      continue;
    }
    const issues = byRepo.get(repo) ?? new Map();
    byRepo.set(repo, issues);
    const issue = Number(match[1]);
    const rows = issues.get(issue) ?? [];
    rows.push(entry);
    issues.set(issue, rows);
  }
  return { byRepo, unattributed };
}

/** One repo's batch rows: anchors from its trails, merged batch PRs, local journal + logs. */
function batchRowsForRepo({
  repo,
  start,
  trails,
  events,
  runLogDir,
  execFile,
  warnings,
  summarizeBatchJournal,
  tokensByModel,
  prepOf,
}) {
  let batchPrs = [];
  try {
    batchPrs = ghMergedBatchPrs(repo, start, execFile);
    if (batchPrs.length >= GH_BATCH_PR_LIMIT) {
      warnings.push(
        `${repo}: gh pr list hit the ${GH_BATCH_PR_LIMIT}-PR cap for merged batch PRs — batch amortization may be truncated.`
      );
    }
  } catch (err) {
    warnings.push(
      `${repo}: merged batch PRs unavailable — ${err?.message ?? err}; batch amortization counts no shipped batches for this repo.`
    );
  }
  const hasLogs = existsSync(runLogDir);
  return buildBatchRows({
    repo,
    anchors: collectBatchAnchors(trails),
    prs: batchPrs,
    windowStartIso: `${start}T00:00:00Z`,
    journalOf: (id) => {
      const summary = summarizeBatchJournal(events, id);
      return summary.members.length > 0 || summary.suiteFailures > 0 ? summary : null;
    },
    tokensOf: (id) => {
      if (!hasLogs) return null;
      const entries = buildBatchRunLogEntries(runLogDir, id);
      return entries.length > 0 ? tokensByModel(entries) : null;
    },
    prepOf,
  });
}

function loadCliDist(repoRoot, name, expected = []) {
  const require = createRequire(import.meta.url);
  const path = resolve(repoRoot, 'cli', 'dist', name);
  if (!existsSync(path)) {
    throw new ScorecardError(
      `cli/dist/${name} not found — run 'make build-all' in ${repoRoot} before the scorecard (it needs the built CLI and packages/sched/dist).`
    );
  }
  const loaded = require(path);
  // A `cli/dist` built before this script's dependencies existed is present but incomplete,
  // and the missing export only surfaces later as `<name> is not a function` inside a
  // per-repo catch -- reported as "every repo failed", which points at gh, not the build.
  const missing = expected.filter((key) => loaded[key] === undefined);
  if (missing.length > 0) {
    throw new ScorecardError(
      `cli/dist/${name} does not export ${missing.join(', ')} — the built CLI is stale; run 'make build-all' in ${repoRoot} and retry.`
    );
  }
  return loaded;
}

export function parseArgs(argv) {
  const opts = {
    days: DEFAULT_WINDOW_DAYS,
    since: null,
    repos: DEFAULT_REPOS,
    outMd: DEFAULT_OUT_MD,
    outJson: DEFAULT_OUT_JSON,
    repoRoot: process.cwd(),
    dryRun: false,
    digestOut: null,
    outcomeEvidence: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // A flag whose value is missing used to read as `undefined` and fail much later --
    // `--days` with no operand died in `Date.toISOString` with a bare `RangeError`, and
    // `--repos` with none threw a `TypeError` on `.split`. Fail at the flag instead.
    const next = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) {
        throw new ScorecardError(`${arg} needs a value.`);
      }
      return value;
    };
    switch (arg) {
      case '--days': {
        const raw = next();
        opts.days = Number(raw);
        if (!Number.isFinite(opts.days) || opts.days <= 0) {
          throw new ScorecardError(`--days must be a positive number, got '${raw}'.`);
        }
        break;
      }
      case '--since': {
        const raw = next();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
          throw new ScorecardError(`--since must be YYYY-MM-DD, got '${raw}'.`);
        }
        opts.since = raw;
        break;
      }
      case '--repos': {
        const raw = next();
        opts.repos = raw
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean);
        // An empty list is not "every repo" -- it silently produced an empty scorecard and
        // exited 0, which the weekly cron would have committed as that week's data.
        if (opts.repos.length === 0) {
          throw new ScorecardError(`--repos needs at least one owner/name, got '${raw}'.`);
        }
        break;
      }
      case '--out-md':
        opts.outMd = next();
        break;
      case '--out-json':
        opts.outJson = next();
        break;
      case '--repo-root':
        opts.repoRoot = next();
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--digest-out':
        opts.digestOut = next();
        break;
      case '--outcome-evidence':
        opts.outcomeEvidence = next();
        break;
      default:
        throw new ScorecardError(`unrecognised argument '${arg}'.`);
    }
  }
  return opts;
}

function readOutcomeInput(inputPath, outputPaths) {
  let sourceStat;
  let contents;
  try {
    sourceStat = statSync(inputPath);
    contents = readFileSync(inputPath, 'utf8');
  } catch (err) {
    throw new ScorecardError(
      `Could not read outcome evidence (${err.code ?? 'unknown I/O error'}).`
    );
  }
  for (const path of outputPaths) {
    let output;
    try {
      output = statSync(path);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (sourceStat.dev === output.dev && sourceStat.ino === output.ino) {
      throw new ScorecardError('Outcome evidence input must be separate from scorecard outputs.');
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new ScorecardError('Outcome evidence is not valid JSON.');
  }
  try {
    return parseOutcomeEvidence(parsed);
  } catch (err) {
    throw new ScorecardError(err.message);
  }
}

/**
 * Run the whole pipeline. Every I/O boundary (gh, `ai-dossier` internals, the filesystem)
 * is an injectable parameter so tests exercise the join/aggregate/render logic above
 * against fixtures, never a live `gh` or `~/.dossier`.
 */
export function main({
  days = DEFAULT_WINDOW_DAYS,
  since = null,
  repos = DEFAULT_REPOS,
  outMd = DEFAULT_OUT_MD,
  outJson = DEFAULT_OUT_JSON,
  digestOut = null,
  outcomeEvidence = null,
  repoRoot = process.cwd(),
  dryRun = false,
  execFile = execFileSync,
  home = homedir(),
  now = new Date(),
  log = console.log,
} = {}) {
  const start = since ?? windowStartDate(days, now);
  const end = now.toISOString().slice(0, 10);
  const defaultEvidencePath = resolve(repoRoot, DEFAULT_OUTCOME_EVIDENCE);
  const evidenceSource =
    outcomeEvidence !== null ? 'explicit' : existsSync(defaultEvidencePath) ? 'default' : null;
  const inputPath =
    outcomeEvidence === null ? defaultEvidencePath : resolve(repoRoot, outcomeEvidence);
  const outputs = dryRun
    ? []
    : [outJson, outMd, digestOut].filter(Boolean).map((file) => resolve(repoRoot, file));
  const outcomeInput = evidenceSource
    ? readOutcomeInput(inputPath, outputs)
    : { targets: new Map(), observations: [] };

  const { parseMilestones } = loadCliDist(repoRoot, 'runstate.js', ['parseMilestones']);
  const { canonicalModel, buildStatsReport, providerOf, DELIVERED_PHASES } = loadCliDist(
    repoRoot,
    'runstate-stats.js',
    ['canonicalModel', 'buildStatsReport', 'providerOf', 'DELIVERED_PHASES']
  );
  const { buildSchedCostReport, summarizeBatchJournal, tokensByModel } = loadCliDist(
    repoRoot,
    'sched-run-stats.js',
    ['buildSchedCostReport']
  );
  // Batch amortization is additive: a `cli/dist` built before #775 still yields the issue
  // report, just without the section.
  const batchHelpersAvailable =
    typeof summarizeBatchJournal === 'function' && typeof tokensByModel === 'function';

  const allRows = [];
  const allBatchRows = [];
  const warnings = [];
  // #796: batch-prep tokens per batch, from the sessions `sched enqueue` recorded. Additive —
  // a `cli/dist` built before #796 just leaves the column N/A.
  let batchPrepTokens = null;
  try {
    ({ batchPrepTokens } = loadCliDist(repoRoot, join('usage', 'batch-prep.js')));
  } catch {
    // stale cli/dist: prep column stays N/A
  }
  const prepOfFor = (repo) => {
    if (typeof batchPrepTokens !== 'function') return () => null;
    let byBatch = new Map();
    try {
      byBatch = batchPrepTokens(schedStateDir(repo, home));
    } catch (err) {
      warnings.push(`${repo}: batch prep tokens unavailable — ${err?.message ?? err}.`);
    }
    return (id) => byBatch.get(id) ?? null;
  };

  if (!batchHelpersAvailable) {
    warnings.push(
      `cli/dist/sched-run-stats.js predates #775 (no summarizeBatchJournal/tokensByModel) — batch amortization is skipped; run 'make build-all' to include it.`
    );
  }
  let anyRepoSucceeded = false;

  const runsJsonlPath = schedRunsLogPath(home);
  const runsEntries = readJsonl(runsJsonlPath);
  if (runsEntries.length === 0) {
    warnings.push(
      `no local telemetry at ${runsJsonlPath} — cost/token/duration columns are unavailable on this host.`
    );
  }

  const { byRepo: runEntriesByRepo, unattributed } = scopeRunEntries(
    runsEntries,
    execFile,
    now.getTime()
  );
  if (unattributed)
    warnings.push(
      `${unattributed} scheduler record(s) lack a verifiable GitHub repository and were omitted.`
    );
  const repositories = [];
  for (const repo of new Set(repos)) {
    try {
      log(`scorecard: reading ${repo} since ${start}…`);
      const issuesWithComments = ghIssueListWithComments(repo, start, execFile);
      if (issuesWithComments.length >= GH_ISSUE_LIST_LIMIT) {
        warnings.push(
          `${repo}: gh issue list hit the ${GH_ISSUE_LIST_LIMIT}-issue cap for this window — results may be truncated.`
        );
      }
      const issueNumbers = issuesWithComments.map((i) => i.number);

      const trails = issuesWithComments.map((i) => ({
        issue: i.number,
        milestones: parseMilestones((i.comments ?? []).map((c) => c.body)),
      }));
      const statsReport = buildStatsReport({ trails, repo });
      warnings.push(...statsReport.warnings.map((w) => `${repo}: ${w}`));

      const runEntriesByIssue = runEntriesByRepo.get(repo.toLowerCase()) ?? new Map();
      const schedCost = buildSchedCostReport([...runEntriesByIssue.values()].flat(), issueNumbers);

      const runLogDir = join(schedStateDir(repo, home), RUN_LOG_DIR);
      const runLogCost = readRunLogCosts(runLogDir);
      if (runLogCost.size === 0) {
        warnings.push(
          `${repo}: no per-dispatch agent logs at ${runLogDir} — cost recovered from them is unavailable for this repo on this host.`
        );
      }

      const eventsPath = join(schedStateDir(repo, home), JOURNAL_FILE);
      const events = readJsonl(eventsPath);
      if (events.length === 0) {
        warnings.push(
          `${repo}: no local events.jsonl at ${eventsPath} — stall/escalation/agent-CLI columns are 0/unknown for this repo on this host.`
        );
      }
      const dispatchInfo = buildDispatchInfo(events, `${start}T00:00:00Z`, now.toISOString());

      const rows = joinRepoRows({
        repo,
        trails,
        statsReport,
        schedCost,
        runLogCost,
        runEntriesByIssue,
        dispatchInfo,
        canonicalModelFn: canonicalModel,
        providerOfFn: providerOf,
        deliveredPhases: DELIVERED_PHASES,
      });
      allRows.push(...rows);
      anyRepoSucceeded = true;
      repositories.push(repo);

      // Batch amortization (#775) is additive: a failure here narrows the report, it never
      // drops the repo's issue rows above.
      if (batchHelpersAvailable) {
        try {
          allBatchRows.push(
            ...batchRowsForRepo({
              repo,
              start,
              trails,
              events,
              runLogDir,
              execFile,
              warnings,
              summarizeBatchJournal,
              tokensByModel,
              prepOf: prepOfFor(repo),
            })
          );
        } catch (err) {
          warnings.push(
            `${repo}: batch amortization skipped — ${err?.message ?? err}; the issue rows above are unaffected.`
          );
        }
      }
      const recovered = rows.filter((r) => r.costSource === 'agent-log').length;
      log(
        `scorecard: ${repo} — ${issuesWithComments.length} issue(s) read, ${rows.length} scored` +
          (recovered > 0 ? `, ${recovered} cost figure(s) recovered from agent run logs` : '')
      );
    } catch (err) {
      const message = err instanceof ScorecardError ? err.message : (err?.message ?? String(err));
      warnings.push(`${repo}: skipped — ${message}`);
      log(`scorecard: ${repo} failed, continuing with other repos — ${message}`);
    }
  }

  if (!anyRepoSucceeded && repos.length > 0) {
    throw new ScorecardError(`every repo failed — see warnings: ${warnings.join(' | ')}`);
  }

  const outJsonAbs = resolve(repoRoot, outJson);
  let previous = null;
  if (existsSync(outJsonAbs)) {
    try {
      const parsed = JSON.parse(readFileSync(outJsonAbs, 'utf8'));
      // Shape-check, not just parse-check: a sidecar that is valid JSON but has no `totals`
      // (an older schema, a hand-edit, a truncated write) crashed the whole run inside the
      // digest's week-over-week comparison.
      if (Array.isArray(parsed?.totals)) {
        previous = parsed;
      } else {
        warnings.push(
          `previous sidecar at ${outJson} has no 'totals' array — week-over-week comparison is disabled for this run.`
        );
      }
    } catch (err) {
      warnings.push(
        `previous sidecar at ${outJson} is unreadable (${err?.message ?? err}) — week-over-week comparison is disabled for this run.`
      );
    }
  }

  if (previous?.outcomes?.evidenceSource && evidenceSource === null) {
    const message =
      'Prior snapshot used outcome evidence. Restore its input or pass --outcome-evidence.';
    if (!dryRun) throw new ScorecardError(message);
    warnings.push(message);
  }

  // The baseline is whatever sidecar is on the base branch. This script never merges its own
  // PR, so an unmerged week leaves a baseline older than the window while the drop line still
  // reads as week-over-week.
  if (previous?.windowEnd) {
    const baselineAgeDays = (Date.parse(end) - Date.parse(previous.windowEnd)) / MS_PER_DAY;
    if (Number.isFinite(baselineAgeDays) && baselineAgeDays > days) {
      warnings.push(
        `week-over-week baseline is the ${previous.windowEnd} snapshot (${Math.round(baselineAgeDays)} days old, window is ${days}) — the previous scorecard PR may not have merged; read the Δ column and the drop line accordingly.`
      );
    }
  }

  const scorecard = attachDeliveryRateDeltas(
    aggregateScorecard(allRows, {
      windowStart: start,
      windowEnd: end,
      generatedAt: now.toISOString(),
      windowDays: since ? null : days,
      since,
      repositories,
    }),
    previous
  );
  scorecard.outcomes = aggregateOutcomes(
    allRows,
    outcomeInput,
    scorecard.generatedAt,
    repositories
  );
  scorecard.outcomes.evidenceSource = evidenceSource;
  if (scorecard.outcomes.unmatchedRuns) {
    warnings.push(
      `${scorecard.outcomes.unmatchedRuns} run(s) with outcome evidence did not match a scored canonical run in this window.`
    );
  }
  scorecard.batchAmortization = aggregateBatchAmortization(allBatchRows, allRows);
  for (const { repo, fields, comparisonComplete } of scorecard.coverageByRepo) {
    if (fields.actualModel.denominator && !comparisonComplete) {
      warnings.push(
        `${repo}: attribution is incomplete; see covered and total issues before comparing models.`
      );
    }
  }
  scorecard.warnings = warnings;

  // An empty result is indistinguishable from a healthy one downstream: `gh` exits 0 with
  // zero issues on a search outage or a token that lost `repo` scope, and the cron would
  // commit the emptied report as that week's data.
  if (allRows.length === 0 && !dryRun && existsSync(outJsonAbs)) {
    throw new ScorecardError(
      `joined 0 issue rows for ${start} → ${end} across ${repos.join(', ')} — refusing to overwrite the existing snapshot with an empty one. Re-run with --dry-run to inspect. Warnings: ${warnings.join(' | ') || '(none)'}`
    );
  }

  for (const warning of warnings) log(`scorecard: warning — ${warning}`);

  const markdown = renderMarkdown(scorecard, { isFirstSnapshot: previous === null });
  const json = renderJson(scorecard);
  const digest = renderDigest(scorecard, previous);

  if (!dryRun) {
    mkdirSync(dirname(resolve(repoRoot, outMd)), { recursive: true });
    mkdirSync(dirname(outJsonAbs), { recursive: true });
    writeFileSync(resolve(repoRoot, outMd), markdown);
    writeFileSync(outJsonAbs, json);
    // A dedicated digest file, not a log grep — `scorecard-weekly.sh` reads this
    // directly rather than pattern-matching stdout, which would otherwise also have
    // to survive `npm install`/`make build-all`'s own output landing in the same log.
    if (digestOut) writeFileSync(resolve(repoRoot, digestOut), `${digest}\n`);
  }

  log('');
  log(digest);
  log('');
  log(dryRun ? '(dry run — nothing written)' : `Wrote ${outMd} and ${outJson}`);

  return { scorecard, markdown, json, digest };
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    main(opts);
    process.exit(0);
  } catch (err) {
    if (err instanceof ScorecardError) {
      console.error(`model-scorecard failed: ${err.message}`);
    } else {
      console.error(`model-scorecard failed (unexpected error):\n${err?.stack ?? err}`);
    }
    process.exit(1);
  }
}
