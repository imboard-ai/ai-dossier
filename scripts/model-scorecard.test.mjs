import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  aggregateAgentRunLog,
  aggregateBatchAmortization,
  aggregateScorecard,
  attachDeliveryRateDeltas,
  batchIdFromBranch,
  buildBatchRows,
  buildDispatchInfo,
  collectBatchAnchors,
  DEFAULT_OUTCOME_EVIDENCE,
  issueFromRunLogName,
  joinRepoRows,
  main,
  mergeCost,
  parseArgs,
  pickCanonicalRun,
  projectSlug,
  renderBatchAmortization,
  renderDigest,
  renderJson,
  renderMarkdown,
  ScorecardError,
  windowStartDate,
} from './model-scorecard.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function run(model, overrides = {}) {
  return {
    issue: 1,
    run: 'r-1-aaaa',
    model,
    phases: [],
    last_phase: 'ship',
    last_status: 'done',
    started_at: '2026-08-25T00:00:00Z',
    ended_at: '2026-08-25T01:00:00Z',
    total_seconds: 3600,
    ...overrides,
  };
}

describe('windowStartDate', () => {
  it('subtracts the window in whole days', () => {
    expect(windowStartDate(30, new Date('2026-09-02T00:00:00Z'))).toBe('2026-08-03');
    expect(windowStartDate(7, new Date('2026-09-02T00:00:00Z'))).toBe('2026-08-26');
  });
});

describe('projectSlug', () => {
  it('maps owner/name to the sched directory slug', () => {
    expect(projectSlug('imboard-ai/ai-dossier')).toBe('imboard-ai-ai-dossier');
    expect(projectSlug('imboard-ai/imboard-monorepo')).toBe('imboard-ai-imboard-monorepo');
  });
});

describe('pickCanonicalRun', () => {
  it('returns null for an empty list', () => {
    expect(pickCanonicalRun([])).toBeNull();
  });

  it('prefers a delivered run over a more recent blocked one', () => {
    const delivered = run('sonnet', { started_at: '2026-08-20T00:00:00Z' });
    const blocked = run('opus', {
      started_at: '2026-08-25T00:00:00Z',
      last_phase: 'plan',
      last_status: 'blocked',
    });
    expect(pickCanonicalRun([delivered, blocked])).toBe(delivered);
  });

  it('falls back to the most recently started run when none delivered', () => {
    const older = run('sonnet', {
      started_at: '2026-08-20T00:00:00Z',
      last_phase: 'plan',
      last_status: 'blocked',
    });
    const newer = run('opus', {
      started_at: '2026-08-25T00:00:00Z',
      last_phase: 'implement',
      last_status: 'blocked',
    });
    expect(pickCanonicalRun([older, newer])).toBe(newer);
  });
});

describe('buildDispatchInfo', () => {
  const SINCE = '2026-08-25T00:00:00Z';
  const UNTIL = '2026-09-02T23:59:59Z';

  it('records tier and agent CLI from spawned/redispatched events', () => {
    const events = [
      {
        ts: '2026-08-26T00:00:00Z',
        event: 'spawned',
        issue: 10,
        tier: 'mid',
        cmd: 'claude -p --model sonnet',
      },
      {
        ts: '2026-08-27T00:00:00Z',
        event: 'redispatched',
        issue: 10,
        tier: 'strong',
        cmd: 'claude -p --model opus',
      },
    ];
    const info = buildDispatchInfo(events, SINCE, UNTIL);
    const entry = info.get(10);
    expect(entry.tier).toBe('strong');
    expect(entry.agentCli).toBe('claude');
    expect(entry.escalations).toBe(1);
    expect(entry.dispatches).toBe(1);
  });

  it('counts stalled and fence-written events per issue', () => {
    const events = [
      { ts: '2026-08-26T00:00:00Z', event: 'stalled', issue: 20 },
      { ts: '2026-08-26T01:00:00Z', event: 'stalled', issue: 20 },
      { ts: '2026-08-26T02:00:00Z', event: 'fence-written', issue: 20 },
    ];
    const info = buildDispatchInfo(events, SINCE, UNTIL);
    const entry = info.get(20);
    expect(entry.stalls).toBe(2);
    expect(entry.unverifiedExits).toBe(1);
  });

  it('excludes events outside the window', () => {
    const events = [{ ts: '2026-08-01T00:00:00Z', event: 'stalled', issue: 30 }];
    const info = buildDispatchInfo(events, SINCE, UNTIL);
    expect(info.has(30)).toBe(false);
  });

  it('ignores events with no issue number', () => {
    const events = [{ ts: '2026-08-26T00:00:00Z', event: 'stalled' }];
    const info = buildDispatchInfo(events, SINCE, UNTIL);
    expect(info.size).toBe(0);
  });
});

const canonicalModelFn = (raw) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^llmgateway\//, '');

const providerOfFn = (raw) =>
  raw.trim().toLowerCase().startsWith('llmgateway/') ? 'llmgateway' : null;

describe('joinRepoRows', () => {
  it('joins trail, cost, and dispatch data by issue, canonicalizing the model', () => {
    const trails = [
      {
        issue: 1,
        milestones: [
          { phase: 'gate', status: 'done', keys: {} },
          { phase: 'review', status: 'done', keys: { fixed: '3', escalated: '0' } },
        ],
      },
    ];
    const statsReport = { runs: [run('llmgateway/glm-5.3', { issue: 1 })] };
    const schedCost = {
      issues: [
        {
          issue: 1,
          total_cost_usd: 2.5,
          input_tokens: 100,
          output_tokens: 200,
          duration_ms: 60000,
          tier: null,
        },
      ],
    };
    const dispatchInfo = buildDispatchInfo(
      [
        {
          ts: '2026-08-25T00:30:00Z',
          event: 'spawned',
          issue: 1,
          tier: 'mid',
          cmd: 'opencode run',
        },
      ],
      '2026-08-25T00:00:00Z',
      '2026-09-02T00:00:00Z'
    );

    const rows = joinRepoRows({
      repo: 'imboard-ai/ai-dossier',
      trails,
      statsReport,
      schedCost,
      dispatchInfo,
      canonicalModelFn,
      providerOfFn,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      repo: 'imboard-ai/ai-dossier',
      issue: 1,
      model: 'glm-5.3',
      rawModel: 'llmgateway/glm-5.3',
      tier: 'mid',
      agentCli: 'opencode',
      delivered: true,
      blocked: false,
      costUsd: 2.5,
      apiMinutes: 1,
      reviewFixed: 3,
      reviewEscalated: 0,
    });
  });

  function attributedRow({ model, events, primary = [], results = [] }) {
    const since = '2026-08-25T00:00:00Z';
    const until = '2026-09-02T00:00:00Z';
    const fallback = aggregateAgentRunLog(
      results.map((result) => JSON.stringify(result)).join('\n')
    );
    const rows = joinRepoRows({
      repo: 'example/fixture',
      trails: [],
      statsReport: { runs: [run(model)] },
      schedCost: { issues: [] },
      runEntriesByIssue: new Map([[1, primary]]),
      runLogCost: new Map([[1, fallback]]),
      dispatchInfo: buildDispatchInfo(events, since, until),
      canonicalModelFn,
      providerOfFn,
    });
    return {
      row: rows[0],
      scorecard: aggregateScorecard(rows, {
        windowStart: since,
        windowEnd: until,
        generatedAt: until,
      }),
    };
  }

  const tokenUsage = {
    input_tokens: 3,
    output_tokens: 4,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  it('uses canonical modelUsage numbers and flags conflicting models and unlabeled resumed launches', () => {
    const { row, scorecard } = attributedRow({
      model: 'gate-model',
      events: [
        { issue: 1, event: 'spawned', ts: '2026-08-26T00:00:00Z', cmd: 'claude -p', tier: 'mid' },
        { issue: 1, event: 'spawned', ts: '2026-08-27T00:00:00Z' },
      ],
      results: [
        {
          type: 'result',
          uuid: 'a',
          model: 'actual-a',
          total_cost_usd: 1,
          usage: tokenUsage,
          modelUsage: {
            'actual-a': {
              inputTokens: 300,
              outputTokens: 400,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
              costUSD: 10,
            },
          },
        },
        { type: 'result', uuid: 'b', model: 'actual-b', total_cost_usd: 2, usage: tokenUsage },
      ],
    });
    expect(row).toMatchObject({
      model: 'actual-a,actual-b',
      mixedDispatch: true,
      costUsd: 12,
      attribution: { attempts: 2, actualModel: 'known', executor: 'partial', tier: 'partial' },
    });
    expect(scorecard.grandTotal).toMatchObject({
      delivered: 1,
      billableTokensPerDeliveredIssue: 707,
    });
    expect(scorecard.coverageByRepo[0]).toMatchObject({
      comparisonComplete: false,
      mixedDispatchIssues: 1,
    });
    const digest = renderDigest(scorecard, null);
    expect(digest).toContain('Cheapest/delivered: fixture (incomplete coverage)');
    expect(digest).toContain('Best delivery rate: fixture (incomplete coverage)');
    expect(digest).toContain('Fastest: fixture (incomplete coverage)');
  });

  it('flags a conflicting gate and request even when a single actual model is known', () => {
    const { row, scorecard } = attributedRow({
      model: 'gate-model',
      events: [
        {
          issue: 1,
          event: 'spawned',
          ts: '2026-08-26T00:00:00Z',
          model: 'requested-model',
          cmd: 'claude -p',
          tier: 'mid',
        },
      ],
      results: [{ type: 'result', model: 'actual-model', total_cost_usd: 4, usage: tokenUsage }],
    });
    expect(row).toMatchObject({
      model: 'actual-model',
      mixedDispatch: true,
      attribution: { attempts: 1, actualModel: 'known', executor: 'known', tier: 'known' },
    });
    expect(scorecard.coverageByRepo[0].comparisonComplete).toBe(false);
  });

  it.each([
    true,
    false,
  ])('does not apply a pre-resume completion to the latest launch (historical launch retained: %s)', (retainEarlier) => {
    const old = {
      issue: 1,
      event: 'spawned',
      ts: '2026-08-01T00:00:00Z',
      tier: 'mid',
      cmd: 'codex exec',
    };
    const latest = { ...old, ts: '2026-08-26T00:00:00Z' };
    const { row, scorecard } = attributedRow({
      model: 'gate-model',
      events: retainEarlier ? [old, latest] : [latest],
      primary: [
        {
          timestamp: '2026-08-01T02:00:00Z',
          total_cost_usd: 4,
          input_tokens: 20,
          output_tokens: 5,
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          tier: 'mid',
          llm: 'codex',
        },
      ],
    });
    expect(row).toMatchObject({
      costUsd: null,
      delivered: true,
      attribution: { attempts: 2, beforeLatest: true, actualModel: 'partial' },
      measurements: {
        cost: { status: 'partial', observedValue: 4 },
        usage: { status: 'partial', observedValue: 25 },
      },
    });
    expect(scorecard.coverageByRepo[0]).toMatchObject({
      comparisonComplete: false,
      fields: { cost: { numerator: 0, denominator: 1, partial: 1 } },
    });
    expect(renderDigest(scorecard, null)).toContain(
      'Cheapest/delivered: fixture (incomplete coverage)'
    );
  });

  it('includes an older in-cohort spawn when only one attempt reports after the latest spawn', () => {
    const old = {
      issue: 1,
      event: 'spawned',
      ts: '2026-08-01T00:00:00Z',
      tier: 'mid',
      cmd: 'codex exec',
    };
    const { row, scorecard } = attributedRow({
      model: 'gate-model',
      events: [old, { ...old, ts: '2026-08-26T00:00:00Z' }],
      primary: [
        {
          timestamp: '2026-08-27T00:00:00Z',
          total_cost_usd: 4,
          input_tokens: 20,
          output_tokens: 5,
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          tier: 'mid',
          llm: 'codex',
        },
      ],
    });
    expect(row.attribution).toMatchObject({ attempts: 2, beforeLatest: false });
    expect(scorecard.coverageByRepo[0].fields.cost).toMatchObject({
      numerator: 0,
      denominator: 1,
      partial: 1,
    });
  });

  it.each([
    false,
    true,
  ])('requires a second launch to corroborate two near-identical records (%s)', (secondLaunch) => {
    const recorded = {
      timestamp: '2026-08-26T02:00:00Z',
      total_cost_usd: 4,
      input_tokens: 20,
      output_tokens: 5,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      tier: 'mid',
      llm: 'codex',
    };
    const first = {
      issue: 1,
      event: 'spawned',
      ts: '2026-08-26T00:00:00Z',
      cmd: 'codex exec',
      tier: 'mid',
    };
    const events = secondLaunch ? [first, { ...first, ts: '2026-08-26T02:00:00.500Z' }] : [first];
    const { row, scorecard } = attributedRow({
      model: 'single-model',
      events,
      primary: [recorded, { ...recorded, timestamp: '2026-08-26T02:00:01Z' }],
    });
    if (secondLaunch) {
      expect(row).toMatchObject({ costUsd: 8, delivered: true, attribution: { ambiguous: false } });
      return;
    }
    expect(row).toMatchObject({ costUsd: null, delivered: true, attribution: { ambiguous: true } });
    expect(scorecard.coverageByRepo[0]).toMatchObject({
      comparisonComplete: false,
      ambiguousIssues: 1,
      fields: { cost: { numerator: 0, partial: 1, reportedUsd: null } },
    });
    expect(renderDigest(scorecard, null)).toContain(
      'Cheapest/delivered: fixture (incomplete coverage)'
    );
  });

  it('bounds untrusted modelUsage labels before bucketing', () => {
    const unsafe = '\u202eunsafe';
    const { row } = attributedRow({
      model: null,
      events: [
        { issue: 1, event: 'spawned', ts: '2026-08-26T00:00:00Z', cmd: 'codex exec', tier: 'mid' },
      ],
      results: [
        {
          type: 'result',
          model: 'actual-model',
          modelUsage: { [unsafe]: { inputTokens: 20 }, ['z'.repeat(500)]: {} },
        },
      ],
    });
    expect(row.model).toBe('actual-model');
    expect(row.rawModel).toBe('actual-model');
  });

  it('falls back to the sched-cost tier when no dispatch info is recorded', () => {
    const trails = [{ issue: 2, milestones: [] }];
    const statsReport = { runs: [run('sonnet', { issue: 2 })] };
    const schedCost = { issues: [{ issue: 2, total_cost_usd: null, tier: 'strong' }] };
    const rows = joinRepoRows({
      repo: 'imboard-ai/ai-dossier',
      trails,
      statsReport,
      schedCost,
      dispatchInfo: new Map(),
      canonicalModelFn,
      providerOfFn,
    });
    expect(rows[0].tier).toBe('strong');
    expect(rows[0].costUsd).toBeNull();
  });

  it('picks up review fields from the last review milestone, not an earlier one', () => {
    const trails = [
      {
        issue: 3,
        milestones: [
          { phase: 'review', status: 'partial', keys: { fixed: '1', escalated: '1' } },
          { phase: 'review', status: 'done', keys: { fixed: '4', escalated: '0' } },
        ],
      },
    ];
    const statsReport = { runs: [run('sonnet', { issue: 3 })] };
    const schedCost = { issues: [{ issue: 3 }] };
    const rows = joinRepoRows({
      repo: 'imboard-ai/ai-dossier',
      trails,
      statsReport,
      schedCost,
      dispatchInfo: new Map(),
      canonicalModelFn,
      providerOfFn,
    });
    expect(rows[0].reviewFixed).toBe(4);
    expect(rows[0].reviewEscalated).toBe(0);
  });
});

describe('aggregateScorecard', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };

  it('buckets by model x repo x tier and rolls up per-model totals', () => {
    const rows = [
      {
        repo: 'r1',
        model: 'sonnet',
        tier: 'mid',
        delivered: true,
        blocked: false,
        costUsd: 2,
        inputTokens: 10,
        outputTokens: 20,
        apiMinutes: 5,
        stalls: 0,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: 1,
        reviewEscalated: 0,
      },
      {
        repo: 'r1',
        model: 'sonnet',
        tier: 'mid',
        delivered: false,
        blocked: true,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        apiMinutes: null,
        stalls: 1,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: null,
        reviewEscalated: null,
      },
      {
        repo: 'r2',
        model: 'sonnet',
        tier: 'strong',
        delivered: true,
        blocked: false,
        costUsd: 6,
        inputTokens: 30,
        outputTokens: 40,
        apiMinutes: 15,
        stalls: 0,
        escalations: 1,
        unverifiedExits: 0,
        reviewFixed: 2,
        reviewEscalated: 1,
      },
      {
        repo: 'r1',
        model: null,
        tier: null,
        delivered: true,
        blocked: false,
        costUsd: 1,
        inputTokens: 5,
        outputTokens: 5,
        apiMinutes: 2,
        stalls: 0,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: 0,
        reviewEscalated: 0,
      },
    ];
    const sc = aggregateScorecard(rows, meta);

    expect(sc.buckets).toHaveLength(3);
    const midBucket = sc.buckets.find((b) => b.model === 'sonnet' && b.tier === 'mid');
    expect(midBucket).toMatchObject({ n: 2, delivered: 1, blocked: 1, costSamples: 1 });
    expect(midBucket.deliveryRate).toBeCloseTo(0.5);

    const sonnetTotal = sc.totals.find((t) => t.model === 'sonnet');
    expect(sonnetTotal).toMatchObject({ n: 3, delivered: 2 });
    expect(sonnetTotal.costPerDeliveredUsd).toBeCloseTo(4); // (2 + 6) / 2

    const unknownTotal = sc.totals.find((t) => t.model === '<unknown>');
    expect(unknownTotal.n).toBe(1);

    expect(sc.grandTotal.n).toBe(4);
    expect(sc.grandTotal.delivered).toBe(3);
  });

  it('does not misassign columns when a raw model id contains a space', () => {
    const rows = [
      {
        repo: 'imboard-ai/ai-dossier',
        model: 'weird model with spaces',
        tier: 'mid',
        delivered: true,
        blocked: false,
        costUsd: 1,
        inputTokens: 1,
        outputTokens: 1,
        apiMinutes: 1,
        stalls: 0,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: 0,
        reviewEscalated: 0,
      },
    ];
    const sc = aggregateScorecard(rows, meta);
    expect(sc.buckets).toHaveLength(1);
    expect(sc.buckets[0]).toMatchObject({
      model: 'weird model with spaces',
      repo: 'imboard-ai/ai-dossier',
      tier: 'mid',
    });
  });

  it('reports null cost/speed when no delivered row measured them', () => {
    const rows = [
      {
        repo: 'r1',
        model: 'x',
        tier: 't',
        delivered: false,
        blocked: true,
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        apiMinutes: null,
        stalls: 0,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: null,
        reviewEscalated: null,
      },
    ];
    const sc = aggregateScorecard(rows, meta);
    expect(sc.buckets[0].costPerDeliveredUsd).toBeNull();
    expect(sc.buckets[0].medianApiMinutes).toBeNull();
    expect(sc.buckets[0].deliveryRate).toBe(0);
  });

  describe('provider sub-rows (#566 AC2)', () => {
    const row = (over) => ({
      repo: 'r1',
      model: 'glm-5.3',
      tier: 'mid',
      provider: null,
      delivered: true,
      blocked: false,
      costUsd: null,
      inputTokens: null,
      outputTokens: null,
      apiMinutes: null,
      stalls: 0,
      escalations: 0,
      unverifiedExits: 0,
      reviewFixed: null,
      reviewEscalated: null,
      ...over,
    });

    it('splits a folded model row by the gateway that served each run', () => {
      const sc = aggregateScorecard(
        [
          row({ provider: 'llmgateway', costUsd: 2 }),
          row({ provider: 'llmgateway', costUsd: 4 }),
          row({ provider: 'openrouter/z-ai', costUsd: 9 }),
        ],
        meta
      );
      // One model row -- the fold AC2 asks for -- with the providers still legible under it.
      expect(sc.totals).toHaveLength(1);
      expect(sc.totals[0].n).toBe(3);
      expect(sc.totals[0].providers.map((p) => [p.provider, p.n, p.costPerDeliveredUsd])).toEqual([
        ['llmgateway', 2, 3],
        ['openrouter/z-ai', 1, 9],
      ]);
    });

    it('labels a run whose model id named no gateway rather than leaving it blank', () => {
      const sc = aggregateScorecard([row({ provider: null })], meta);
      expect(sc.totals[0].providers.map((p) => p.provider)).toEqual(['direct']);
    });

    it("a provider's sub-row metrics sum back to the model row", () => {
      const sc = aggregateScorecard(
        [
          row({ provider: 'llmgateway', delivered: true, stalls: 1 }),
          row({ provider: 'openrouter', delivered: false, blocked: true, stalls: 2 }),
        ],
        meta
      );
      const providers = sc.totals[0].providers;
      expect(providers.reduce((acc, p) => acc + p.n, 0)).toBe(sc.totals[0].n);
      expect(providers.reduce((acc, p) => acc + p.delivered, 0)).toBe(sc.totals[0].delivered);
      expect(providers.reduce((acc, p) => acc + p.stalls, 0)).toBe(sc.totals[0].stalls);
    });
  });
});

describe('renderMarkdown / renderJson', () => {
  const scorecard = aggregateScorecard(
    [
      {
        repo: 'r1',
        model: 'sonnet',
        tier: 'mid',
        delivered: true,
        blocked: false,
        costUsd: 2,
        inputTokens: 10,
        outputTokens: 20,
        apiMinutes: 5,
        stalls: 0,
        escalations: 0,
        unverifiedExits: 0,
        reviewFixed: 1,
        reviewEscalated: 0,
      },
    ],
    { windowStart: '2026-08-25', windowEnd: '2026-09-02', generatedAt: '2026-09-02T00:00:00Z' }
  );
  scorecard.warnings = ['example warning'];

  it('renders a markdown table with the confidence column and a warnings section', () => {
    const md = renderMarkdown(scorecard);
    expect(md).toContain('# Model Scorecard');
    expect(md).toContain('confidence column');
    expect(md).toContain('`sonnet`');
    expect(md).toContain('example warning');
    expect(md).toContain('## Reconciliation');
  });

  it('renders valid JSON that round-trips the scorecard', () => {
    const json = renderJson(scorecard);
    const parsed = JSON.parse(json);
    expect(parsed.windowStart).toBe('2026-08-25');
    expect(parsed.totals[0].model).toBe('sonnet');
  });

  describe('provider sub-rows (#566 AC2)', () => {
    const row = (provider, over = {}) => ({
      repo: 'r1',
      model: 'glm-5.3',
      tier: 'mid',
      provider,
      delivered: true,
      blocked: false,
      costUsd: 3,
      inputTokens: 10,
      outputTokens: 20,
      apiMinutes: 5,
      stalls: 0,
      escalations: 0,
      unverifiedExits: 0,
      reviewFixed: null,
      reviewEscalated: null,
      ...over,
    });
    const meta = {
      windowStart: '2026-08-25',
      windowEnd: '2026-09-02',
      generatedAt: '2026-09-02T00:00:00Z',
    };

    it('names the single provider inline and emits no sub-row', () => {
      const md = renderMarkdown(aggregateScorecard([row('llmgateway')], meta));
      expect(md).toContain('| `glm-5.3` | llmgateway |');
      expect(md).not.toContain('| ↳ |');
    });

    it('emits one sub-row per provider when a model row folded more than one', () => {
      const md = renderMarkdown(
        aggregateScorecard([row('llmgateway'), row('openrouter/z-ai')], meta)
      );
      expect(md).toContain('| `glm-5.3` | 2 providers ↓ |');
      expect(md).toContain('| ↳ | llmgateway |');
      expect(md).toContain('| ↳ | openrouter/z-ai |');
    });

    it('keeps the sub-rows in the JSON sidecar so #528 can cite them', () => {
      const parsed = JSON.parse(
        renderJson(aggregateScorecard([row('llmgateway'), row('openrouter/z-ai')], meta))
      );
      expect(parsed.totals[0].providers.map((p) => p.provider)).toEqual([
        'llmgateway',
        'openrouter/z-ai',
      ]);
    });

    it('sanitizes a forged provider the same way as a forged model', () => {
      const md = renderMarkdown(
        aggregateScorecard([row('evil | 100% | $0.001'), row('llmgateway')], meta)
      );
      expect(md).toContain('| ↳ | evil \\| 100% \\| $0.001 |');
    });
  });

  it('sanitizes a model/tier value that would otherwise break out of its table cell', () => {
    const hostile = aggregateScorecard(
      [
        {
          repo: 'r1',
          model: 'evil | 100% | $0.001 (n=1',
          tier: 'sneaky`](https://phish.example',
          delivered: true,
          blocked: false,
          costUsd: 1,
          inputTokens: 1,
          outputTokens: 1,
          apiMinutes: 1,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: 0,
          reviewEscalated: 0,
        },
      ],
      { windowStart: '2026-08-25', windowEnd: '2026-09-02', generatedAt: '2026-09-02T00:00:00Z' }
    );
    const md = renderMarkdown(hostile);
    const bucketLine = md.split('\n').find((l) => l.includes('evil'));
    expect(bucketLine).toBeDefined();
    // The forged pipes are markdown-escaped (`\|`), so a markdown renderer treats them as
    // literal text inside the cell rather than as column separators.
    expect(bucketLine).toContain('evil \\| 100% \\| $0.001 (n=1');
    // The stray backtick that would otherwise close the `${model}` code span early and
    // open a markdown link is replaced, so it can't break out of the code span.
    expect(bucketLine).not.toContain('`](https://phish.example');
  });

  it('renders "first snapshot" reconciliation text only when isFirstSnapshot is true', () => {
    const first = renderMarkdown(scorecard, { isFirstSnapshot: true });
    expect(first).toContain('First snapshot (#566)');

    const regenerated = renderMarkdown(scorecard, { isFirstSnapshot: false });
    expect(regenerated).not.toContain('First snapshot (#566)');
    expect(regenerated).toContain('regenerated snapshot');
  });

  it('renders the Agent CLI column from the bucket/total agentClis field', () => {
    const withCli = aggregateScorecard(
      [
        {
          repo: 'r1',
          model: 'sonnet',
          tier: 'mid',
          agentCli: 'claude',
          delivered: true,
          blocked: false,
          costUsd: 1,
          inputTokens: 1,
          outputTokens: 1,
          apiMinutes: 1,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: 0,
          reviewEscalated: 0,
        },
      ],
      { windowStart: '2026-08-25', windowEnd: '2026-09-02', generatedAt: '2026-09-02T00:00:00Z' }
    );
    expect(withCli.buckets[0].agentClis).toEqual(['claude']);
    expect(withCli.totals[0].agentClis).toEqual(['claude']);
    const md = renderMarkdown(withCli);
    expect(md).toContain('Agent CLI');
    expect(md.split('\n').find((l) => l.includes('`sonnet`'))).toContain('claude');
  });
});

describe('renderDigest', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };

  it('produces a 6-line digest naming the best model per dimension', () => {
    const sc = aggregateScorecard(
      [
        {
          repo: 'r1',
          model: 'cheap',
          tier: 't',
          delivered: true,
          blocked: false,
          costUsd: 1,
          inputTokens: 1,
          outputTokens: 1,
          apiMinutes: 10,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: 0,
          reviewEscalated: 0,
        },
        {
          repo: 'r1',
          model: 'good',
          tier: 't',
          delivered: true,
          blocked: false,
          costUsd: 5,
          inputTokens: 1,
          outputTokens: 1,
          apiMinutes: 1,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: 0,
          reviewEscalated: 0,
        },
      ],
      meta
    );
    const digest = renderDigest(sc, null);
    const lines = digest.split('\n');
    expect(lines).toHaveLength(6);
    expect(digest).toContain('cheap');
    expect(digest).toContain('none'); // no previous week to compare against
  });

  it('flags a model whose delivery rate dropped more than 10 points week-over-week', () => {
    const previous = { totals: [{ model: 'flaky', deliveryRate: 0.9 }] };
    const sc = aggregateScorecard(
      [
        {
          repo: 'r1',
          model: 'flaky',
          tier: 't',
          delivered: false,
          blocked: true,
          costUsd: null,
          inputTokens: null,
          outputTokens: null,
          apiMinutes: null,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: null,
          reviewEscalated: null,
        },
        {
          repo: 'r1',
          model: 'flaky',
          tier: 't',
          delivered: true,
          blocked: false,
          costUsd: 1,
          inputTokens: 1,
          outputTokens: 1,
          apiMinutes: 1,
          stalls: 0,
          escalations: 0,
          unverifiedExits: 0,
          reviewFixed: 0,
          reviewEscalated: 0,
        },
      ],
      meta
    );
    const digest = renderDigest(sc, previous);
    expect(digest).toContain('flaky');
    expect(digest).not.toContain('none');
  });
});

describe('main (integration, fixture gh + fixture ~/.dossier)', () => {
  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'model-scorecard-home-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('throws a ScorecardError when cli/dist is missing', () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'model-scorecard-noroot-'));
    expect(() =>
      main({
        repoRoot: emptyRoot,
        dryRun: true,
        repos: [],
        home,
        now: new Date('2026-09-02T00:00:00Z'),
        log: () => {},
      })
    ).toThrow(ScorecardError);
    rmSync(emptyRoot, { recursive: true, force: true });
  });

  it('runs end-to-end against fixture gh output and local telemetry', () => {
    mkdirSync(join(home, '.dossier'), { recursive: true });
    writeFileSync(
      join(home, '.dossier', 'runs.jsonl'),
      `${JSON.stringify({ unit: 'issue:1', cwd: '/fixture/ai-dossier', total_cost_usd: 3.5, input_tokens: 100, output_tokens: 200, duration_ms: 120000, tier: null, model: 'sonnet' })}\n`
    );
    mkdirSync(join(home, '.dossier', 'sched', 'imboard-ai-ai-dossier'), { recursive: true });
    writeFileSync(
      join(home, '.dossier', 'sched', 'imboard-ai-ai-dossier', 'events.jsonl'),
      `${JSON.stringify({ ts: '2026-08-26T00:00:00Z', event: 'spawned', issue: 1, tier: 'mid', cmd: 'claude -p' })}\n`
    );

    const gateComment =
      '<!-- runstate:v1 -->\nphase=gate status=done run=r-1-aaaa at=2026-08-26T00:00:00Z model=claude-sonnet-5 next=setup\n';
    const shipComment =
      '<!-- runstate:v1 -->\nphase=ship status=done run=r-1-aaaa at=2026-08-26T02:00:00Z next=report\n';

    const execFile = (cmd, args) => {
      if (cmd === 'git' && args[1] === '/fixture/ai-dossier')
        return 'git@github.com:imboard-ai/ai-dossier.git';
      if (cmd === 'gh') {
        return JSON.stringify([
          { number: 1, comments: [{ body: gateComment }, { body: shipComment }] },
        ]);
      }
      throw new Error(`unexpected command in test: ${cmd} ${args.join(' ')}`);
    };

    const { scorecard, digest } = main({
      repoRoot: REPO_ROOT,
      repos: ['imboard-ai/ai-dossier'],
      dryRun: true,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });

    expect(scorecard.totals).toHaveLength(1);
    expect(scorecard.totals[0].model).toBe('claude-sonnet-5');
    expect(scorecard.totals[0].delivered).toBe(1);
    expect(scorecard.totals[0].costPerDeliveredUsd).toBeCloseTo(3.5);
    expect(digest.split('\n')).toHaveLength(6);
  });

  it('reports complete, partial, unsupported, estimated, and missing evidence by repository', () => {
    const repoA = 'example/alpha';
    const repoB = 'example/beta';
    const cwdA = '/fixture/alpha';
    const cwdB = '/fixture/beta';
    const done = (issue, model, resumed = false) => {
      const milestone = (phase, at, fields) => ({
        body: `<!-- runstate:v1 -->\nphase=${phase} status=done run=r-${issue}-aaaa at=${at} ${fields}\n`,
      });
      const gate = milestone(
        'gate',
        '2026-08-26T00:00:00Z',
        model ? `model=${model} next=setup` : 'next=setup'
      );
      const ship = milestone('ship', '2026-08-27T02:00:00Z', 'next=report');
      const resume = milestone('implement', '2026-08-27T01:00:00Z', 'next=review');
      return { number: issue, comments: resumed ? [gate, resume, ship] : [gate, ship] };
    };
    const byRepo = {
      [repoA]: [
        done(1, 'observed-zero'),
        done(2, 'subscription'),
        done(3, 'estimated'),
        done(4, null),
        done(5, 'resumed', true),
        done(6, 'partial', true),
      ],
      [repoB]: [done(1, 'other-repo')],
    };
    const attempt = (issue, timestamp, values = {}) => ({
      unit: `issue:${issue}`,
      cwd: cwdA,
      timestamp,
      tier: 'mid',
      llm: 'codex',
      input_tokens: 20,
      output_tokens: 5,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      ...values,
    });
    const zero = attempt(1, '2026-08-27T00:00:00Z', { total_cost_usd: 0 });
    const resumed = attempt(5, '2026-08-27T00:00:00Z', { total_cost_usd: 1.25 });
    const entries = [
      zero,
      zero,
      attempt(2, '2026-08-27T00:00:00Z', { total_cost_usd: 0, cost_available: false }),
      attempt(3, '2026-08-27T00:00:00Z', { estimated_cost_usd: 9.5 }),
      resumed,
      { ...resumed, timestamp: '2026-08-27T02:00:00Z', total_cost_usd: 2.75 },
      attempt(6, '2026-08-27T00:00:00Z', { total_cost_usd: 1 }),
      attempt(6, '2026-08-27T02:00:00Z', { total_cost_usd: null, cache_creation_tokens: null }),
      attempt(1, '2026-08-27T00:00:00Z', { cwd: cwdB, total_cost_usd: 12 }),
      attempt(4, '2026-08-27T00:00:00Z', { cwd: null, total_cost_usd: 99 }),
    ];
    const paths = Object.keys(byRepo).map((repo) =>
      join(home, '.dossier', 'sched', projectSlug(repo))
    );
    const jsonl = (lines) => `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
    for (const dir of paths) mkdirSync(join(dir, 'runs'), { recursive: true });
    writeFileSync(join(home, '.dossier', 'runs.jsonl'), jsonl(entries));
    const spawned = (issue, ts, event = 'spawned') => ({
      issue,
      ts,
      event,
      tier: 'mid',
      cmd: 'codex exec',
    });
    writeFileSync(
      join(paths[0], 'events.jsonl'),
      jsonl([
        spawned(1, '2026-08-26T00:00:00Z'),
        spawned(5, '2026-08-26T00:00:00Z'),
        spawned(5, '2026-08-27T00:00:00Z', 'redispatched'),
        spawned(5, '2026-08-27T00:00:00Z', 'redispatched'),
        spawned(5, '2026-08-27T00:00:00.001Z'),
        spawned(6, '2026-08-26T00:00:00Z'),
        spawned(6, '2026-08-27T00:00:00Z', 'redispatched'),
        spawned(6, '2026-08-27T00:00:00.001Z'),
      ])
    );
    // A raw result that claims zero cannot fill an explicitly unpriced subscription record.
    writeFileSync(
      join(paths[0], 'runs', 'issue-2.log'),
      jsonl([{ type: 'result', uuid: 'result-1', total_cost_usd: 0 }])
    );
    const execFile = (cmd, args) => {
      if (cmd === 'git') return `https://github.com/${args[1] === cwdA ? repoA : repoB}.git\n`;
      if (cmd === 'gh' && args[0] === 'pr') return '[]';
      if (cmd === 'gh') return JSON.stringify(byRepo[args[args.indexOf('--repo') + 1]]);
      throw new Error(`unexpected command: ${cmd}`);
    };
    const { scorecard, markdown, json, digest } = main({
      repoRoot: REPO_ROOT,
      repos: [repoA, repoB],
      dryRun: true,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });
    expect(scorecard.grandTotal).toMatchObject({
      n: 7,
      delivered: 7,
      deliveryRate: 1,
      escalations: 2,
    });
    expect(scorecard.coverageByRepo).toMatchObject([
      {
        repo: repoA,
        comparisonComplete: false,
        fields: {
          actualModel: { numerator: 3, denominator: 6, coverage: 3 / 6, partial: 2 },
          executor: { numerator: 5, denominator: 6, coverage: 5 / 6 },
          tier: { numerator: 5, denominator: 6, coverage: 5 / 6 },
          billableUsage: { numerator: 4, denominator: 6, coverage: 4 / 6, partial: 1, missing: 1 },
          cost: {
            numerator: 2,
            denominator: 6,
            coverage: 2 / 6,
            knownZero: 1,
            unsupported: 1,
            estimated: 1,
            partial: 1,
            missing: 1,
            reportedUsd: 5,
            estimatedUsd: 9.5,
          },
        },
      },
      {
        repo: repoB,
        comparisonComplete: true,
        fields: { cost: { numerator: 1, denominator: 1, coverage: 1, reportedUsd: 12 } },
      },
    ]);
    const models = new Map(scorecard.totals.map((row) => [row.model, row]));
    expect(models.get('observed-zero').costPerDeliveredUsd).toBe(0);
    expect(models.get('other-repo').costPerDeliveredUsd).toBe(12);
    expect(models.get('resumed').costPerDeliveredUsd).toBe(4);
    expect(models.get('resumed').billableTokensPerDeliveredIssue).toBe(50);
    expect(models.get('subscription').costPerDeliveredUsd).toBeNull();
    expect(models.get('estimated').costPerDeliveredUsd).toBeNull();
    expect(models.get('partial').costPerDeliveredUsd).toBeNull();
    expect(JSON.parse(json).coverageByRepo).toEqual(scorecard.coverageByRepo);
    expect(markdown).toContain(
      '| example/alpha | 3/6 (50%) | 5/6 (83%) | 5/6 (83%) | 4/6 (67%) | 2/6 (33%) | Incomplete |'
    );
    expect(markdown).toContain('| example/alpha | 1 | 1 | 1 | 1 | 1 | $5.000 | $9.500 |');
    expect(digest).toContain('alpha (incomplete coverage)');
    expect(digest).toContain('beta other-repo ($12.000');
    expect(scorecard.warnings).toContain(
      '1 scheduler record(s) lack a verifiable GitHub repository and were omitted.'
    );
  });

  it('replays independent merge, release, and downstream states and observes late evidence idempotently', () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../docs/reports/evidence/model-scorecard-outcomes-fixture.json', import.meta.url),
        'utf8'
      )
    );
    const ledger = join(home, 'outcomes.json');
    const writeEvidence = (input) => writeFileSync(ledger, JSON.stringify(input));
    writeEvidence(fixture);
    mkdirSync(join(home, '.dossier'), { recursive: true });
    const telemetry = [0, 4].map((cost, index) => ({
      unit: `issue:${index + 1}`,
      cwd: '/fixture/project',
      timestamp: '2026-09-01T03:00:00Z',
      total_cost_usd: cost,
    }));
    writeFileSync(
      join(home, '.dossier', 'runs.jsonl'),
      telemetry.map((row) => JSON.stringify(row)).join('\n')
    );
    const issues = fixture.targets.map(({ issue, mergeSha, run }) => ({
      number: issue,
      comments: [
        {
          body: `<!-- runstate:v1 -->\nphase=gate status=done run=${run} at=2026-09-01T00:00:00Z model=fixture next=setup\n`,
        },
        {
          body: `<!-- runstate:v1 -->\nphase=ship status=done run=${run} at=2026-09-01T02:00:00Z merge_commit=${mergeSha} next=report\n`,
        },
      ],
    }));
    const options = {
      repoRoot: REPO_ROOT,
      repos: ['example/project'],
      dryRun: true,
      execFile: (cmd, args) => {
        if (cmd === 'git' && args[1] === '/fixture/project')
          return 'https://github.com/example/project.git';
        if (cmd === 'gh') return args[0] === 'pr' ? '[]' : JSON.stringify(issues);
        throw new Error(`unexpected command: ${cmd}`);
      },
      home,
      now: new Date('2026-09-02T12:00:00Z'),
      log: () => {},
    };
    const legacy = main(options).scorecard;
    expect(legacy.grandTotal).toMatchObject({ n: 3, delivered: 3, deliveryRate: 1 });
    expect(legacy.outcomes.total.verifiedOutcomes).toBe(0);
    expect(legacy.outcomes.issues.every((row) => row.stages.merge.status === 'unverifiable')).toBe(
      true
    );

    const { outcomeEvidence } = parseArgs(['--outcome-evidence', ledger]);
    const initial = main({ ...options, outcomeEvidence });
    expect(initial.scorecard.grandTotal).toEqual(legacy.grandTotal);
    expect(initial.scorecard.outcomes.total).toMatchObject({
      verifiedOutcomes: 1,
      knownCostUsd: 0,
      knownCostPerVerifiedOutcomeUsd: 0,
      costCoverage: { numerator: 1, denominator: 1, coverage: 1 },
    });
    expect(
      initial.scorecard.outcomes.issues.map((row) =>
        Object.values(row.stages).map((stage) => stage.status)
      )
    ).toEqual([
      ['verified', 'not-applicable', 'not-applicable'],
      ['verified', 'failed', 'pending'],
      ['verified', 'verified', 'unverifiable'],
    ]);
    expect(initial.scorecard.outcomes.issues[2].stages.release).toMatchObject({
      target: '@ai-dossier/cli@0.110.0-next.639.1',
      observedAt: '2026-09-02T09:00:00.000Z',
      proofRef: 'docs/reports/model-scorecard-outcomes.md#blocked-auth',
    });

    const blocked = fixture.observations.find(
      (row) => row.issue === 3 && row.stage === 'downstream'
    );
    const late = {
      ...blocked,
      status: 'verified',
      observedAt: '2026-09-02T18:00:00Z',
      proofRef: 'docs/reports/model-scorecard-outcomes.md#late-acceptance',
    };
    const stale = {
      ...late,
      stage: 'release',
      target: '@ai-dossier/cli@0.110.0-next.638.1',
      observedAt: '2026-09-02T18:30:00Z',
    };
    writeEvidence({ ...fixture, observations: [...fixture.observations, late, stale] });
    expect(main({ ...options, outcomeEvidence: ledger }).scorecard.outcomes).toEqual(
      initial.scorecard.outcomes
    );

    const updatedOptions = {
      ...options,
      outcomeEvidence: ledger,
      now: new Date('2026-09-02T19:00:00Z'),
    };
    const updated = main(updatedOptions);
    expect(updated.scorecard.grandTotal).toEqual(legacy.grandTotal);
    expect(updated.scorecard.outcomes.total).toMatchObject({
      verifiedOutcomes: 2,
      knownCostPerVerifiedOutcomeUsd: 0,
      costCoverage: { numerator: 1, denominator: 2, coverage: 0.5 },
    });
    expect(updated.scorecard.outcomes.issues[2].stages.release.target).toBe(
      '@ai-dossier/cli@0.110.0-next.639.1'
    );
    expect(updated.scorecard.outcomes.issues[2].stages.downstream.proofRef).toBe(late.proofRef);
    expect(updated.markdown).toContain('| example/project | 3 | 3 | 2 | $0.000 | 1/2 (50%) |');
    expect(JSON.parse(updated.json).outcomes).toEqual(updated.scorecard.outcomes);
    writeEvidence({
      ...fixture,
      observations: [late, stale, late, ...fixture.observations].reverse(),
    });
    expect(main(updatedOptions).scorecard.outcomes).toEqual(updated.scorecard.outcomes);

    writeEvidence({
      ...fixture,
      observations: [...fixture.observations, late, { ...late, status: 'failed' }],
    });
    const conflict = main(updatedOptions).scorecard.outcomes;
    expect(conflict.total.verifiedOutcomes).toBe(1);
    expect(conflict.issues[2].stages.downstream).toMatchObject({
      status: 'unverifiable',
      reason: 'conflicting-observations',
    });

    writeEvidence({ targets: [], observations: [...fixture.observations, late] });
    const unpinned = main(updatedOptions).scorecard.outcomes;
    expect(unpinned.total.verifiedOutcomes).toBe(0);
    expect(unpinned.issues[2].stages.release.reason).toBe('no-bound-release-target');

    // Internally matching proof of another merge cannot certify the canonical ship SHA.
    const differentSha = 'd'.repeat(40);
    writeEvidence({
      targets: fixture.targets.map((row) =>
        row.issue === 3 ? { ...row, mergeSha: differentSha } : row
      ),
      observations: [
        ...fixture.observations.filter((row) => row.issue !== 3),
        ...fixture.observations
          .filter((row) => row.issue === 3)
          .map((row) => ({
            ...row,
            mergeSha: differentSha,
            status: 'verified',
            target: row.stage === 'merge' ? differentSha : row.target,
          })),
      ],
    });
    const wrong = main(updatedOptions).scorecard.outcomes;
    expect(wrong.total.verifiedOutcomes).toBe(1);
    expect(wrong.issues[2].stages.merge).toEqual({
      status: 'unverifiable',
      reason: 'merge-sha-mismatch',
    });
    expect(wrong.issues[2].stages.downstream.status).toBe('unverifiable');
  });

  it('discovers the default evidence input and preserves a snapshot when the input disappears', () => {
    const root = join(home, 'repo');
    mkdirSync(join(root, 'cli'), { recursive: true });
    symlinkSync(join(REPO_ROOT, 'cli', 'dist'), join(root, 'cli', 'dist'), 'junction');
    const ledger = join(root, DEFAULT_OUTCOME_EVIDENCE);
    mkdirSync(join(root, 'docs', 'reports', 'evidence'), { recursive: true });
    writeFileSync(ledger, JSON.stringify({ targets: [], observations: [] }));
    const opts = {
      repoRoot: root,
      repos: ['example/project'],
      now: new Date('2026-09-02T12:00:00Z'),
      home,
      log: () => {},
      execFile: (_, args) =>
        args[0] === 'pr'
          ? '[]'
          : JSON.stringify([
              {
                number: 1,
                comments: [
                  {
                    body: '<!-- runstate:v1 -->\nphase=ship status=done run=r-1-aaaa at=2026-09-01T02:00:00Z next=report\n',
                  },
                ],
              },
            ]),
    };
    const original = main(opts);
    expect(original.scorecard.outcomes.evidenceSource).toBe('default');
    rmSync(ledger);
    expect(() => main(opts)).toThrow('Prior snapshot used outcome evidence.');
    expect(
      readFileSync(join(root, 'docs', 'reports', 'evidence', 'model-scorecard.json'), 'utf8')
    ).toBe(original.json);
  });

  it('rejects input/output aliases and malformed evidence without printing the input', () => {
    const ledger = join(home, 'outcomes.json');
    const output = join(home, 'aliased.json');
    const original = '{"targets":[],"observations":[]}';
    writeFileSync(ledger, original);
    linkSync(ledger, output);
    const opts = {
      repoRoot: REPO_ROOT,
      outcomeEvidence: ledger,
      outJson: output,
      home,
      execFile: () => {
        throw new Error('GitHub should not be contacted');
      },
    };
    expect(() => main(opts)).toThrow('Outcome evidence input must be separate');
    expect(readFileSync(ledger, 'utf8')).toBe(original);
    writeFileSync(ledger, 'secret-fixture-that-must-not-appear');
    expect(() => main({ ...opts, dryRun: true })).toThrow(/^Outcome evidence is not valid JSON\.$/);
  });

  it('normalizes a routing-prefixed, opencode-alias-marked model id (AC2)', () => {
    mkdirSync(join(home, '.dossier'), { recursive: true });
    const gateComment =
      '<!-- runstate:v1 -->\nphase=gate status=done run=r-1-aaaa at=2026-08-26T00:00:00Z model=openrouter/~z-ai/glm-latest next=setup\n';
    const shipComment =
      '<!-- runstate:v1 -->\nphase=ship status=done run=r-1-aaaa at=2026-08-26T02:00:00Z next=report\n';
    const execFile = (cmd) => {
      if (cmd === 'gh') {
        return JSON.stringify([
          { number: 1, comments: [{ body: gateComment }, { body: shipComment }] },
        ]);
      }
      throw new Error(`unexpected command: ${cmd}`);
    };

    const { scorecard } = main({
      repoRoot: REPO_ROOT,
      repos: ['imboard-ai/ai-dossier'],
      dryRun: true,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });

    // AC2's own example, end to end: the mid-id `~` no longer blocks the second peel, and
    // the declared `glm-latest -> glm-5.3` alias lands it on the pinned row -- while the
    // gateway that served it survives the fold as the row's provider sub-row.
    expect(scorecard.totals).toHaveLength(1);
    expect(scorecard.totals[0].model).toBe('glm-5.3');
    expect(scorecard.totals[0].providers.map((p) => p.provider)).toEqual(['openrouter/z-ai']);
  });

  it('continues with other repos when one gh call fails, and records a warning', () => {
    mkdirSync(join(home, '.dossier'), { recursive: true });
    const gateComment =
      '<!-- runstate:v1 -->\nphase=gate status=done run=r-2-bbbb at=2026-08-26T00:00:00Z model=claude-opus-5 next=setup\n';
    const shipComment =
      '<!-- runstate:v1 -->\nphase=ship status=done run=r-2-bbbb at=2026-08-26T02:00:00Z next=report\n';
    const execFile = (cmd, args) => {
      if (cmd === 'gh' && args.includes('imboard-ai/ai-dossier')) {
        throw Object.assign(new Error('gh: rate limited'), { stderr: 'rate limited' });
      }
      if (cmd === 'gh') {
        return JSON.stringify([
          { number: 2, comments: [{ body: gateComment }, { body: shipComment }] },
        ]);
      }
      throw new Error(`unexpected command: ${cmd}`);
    };

    const { scorecard } = main({
      repoRoot: REPO_ROOT,
      repos: ['imboard-ai/ai-dossier', 'imboard-ai/imboard-monorepo'],
      dryRun: true,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });

    expect(scorecard.totals).toHaveLength(1);
    expect(scorecard.totals[0].model).toBe('claude-opus-5');
    expect(scorecard.warnings.some((w) => w.includes('imboard-ai/ai-dossier: skipped'))).toBe(true);
  });

  it('throws only when every repo fails', () => {
    const execFile = () => {
      throw Object.assign(new Error('gh: not found'), { stderr: 'not found' });
    };
    expect(() =>
      main({
        repoRoot: REPO_ROOT,
        repos: ['imboard-ai/ai-dossier'],
        dryRun: true,
        execFile,
        home,
        now: new Date('2026-09-02T00:00:00Z'),
        log: () => {},
      })
    ).toThrow(ScorecardError);
  });

  it('warns when ~/.dossier/runs.jsonl is absent on this host', () => {
    const gateComment =
      '<!-- runstate:v1 -->\nphase=gate status=done run=r-3-cccc at=2026-08-26T00:00:00Z model=sonnet next=setup\n';
    const execFile = () => JSON.stringify([{ number: 3, comments: [{ body: gateComment }] }]);

    const { scorecard } = main({
      repoRoot: REPO_ROOT,
      repos: ['imboard-ai/ai-dossier'],
      dryRun: true,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });

    expect(scorecard.warnings.some((w) => w.includes('no local telemetry'))).toBe(true);
  });

  it('writes the digest to --digest-out when requested', () => {
    mkdirSync(join(home, '.dossier'), { recursive: true });
    const outDir = mkdtempSync(join(tmpdir(), 'model-scorecard-out-'));
    const gateComment =
      '<!-- runstate:v1 -->\nphase=gate status=done run=r-4-dddd at=2026-08-26T00:00:00Z model=sonnet next=setup\n';
    const shipComment =
      '<!-- runstate:v1 -->\nphase=ship status=done run=r-4-dddd at=2026-08-26T02:00:00Z next=report\n';
    const execFile = () =>
      JSON.stringify([{ number: 4, comments: [{ body: gateComment }, { body: shipComment }] }]);

    const digestOut = join(outDir, 'digest.txt');
    main({
      repoRoot: REPO_ROOT,
      repos: ['imboard-ai/ai-dossier'],
      outMd: join(outDir, 'scorecard.md'),
      outJson: join(outDir, 'scorecard.json'),
      digestOut,
      execFile,
      home,
      now: new Date('2026-09-02T00:00:00Z'),
      log: () => {},
    });

    const written = readFileSync(digestOut, 'utf8');
    expect(written.split('\n').filter(Boolean)).toHaveLength(6);
    rmSync(outDir, { recursive: true, force: true });
  });
});

describe('conformance, per-issue review rate, and per-phase wall-clock (#566 AC1)', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };
  const trailFor = (keys) => [
    { phase: 'review', keys },
    // A later non-review milestone must not shadow the review one.
    { phase: 'ship', keys: {} },
  ];

  const joined = (milestones, runOverrides = {}) =>
    joinRepoRows({
      repo: 'o/r',
      trails: [{ issue: 1, milestones }],
      statsReport: { runs: [run('sonnet', runOverrides)] },
      schedCost: { issues: [] },
      dispatchInfo: new Map(),
      canonicalModelFn,
      providerOfFn,
    })[0];

  it('joins ac_met/ac_total off the review milestone', () => {
    const row = joined(trailFor({ ac_met: '4', ac_total: '5', fixed: '19', escalated: '1' }));
    expect(row.acMet).toBe(4);
    expect(row.acTotal).toBe(5);
  });

  it('reads a batch-review milestone too — an anchor is conformance-checked per member', () => {
    const row = joined([{ phase: 'batch-review', keys: { ac_met: '9', ac_total: '12' } }]);
    expect([row.acMet, row.acTotal]).toEqual([9, 12]);
  });

  it('drops a half-recorded verdict rather than reporting a rate it cannot compute', () => {
    expect(joined(trailFor({ ac_met: '4' })).acTotal).toBeNull();
    expect(joined(trailFor({ ac_total: '5' })).acMet).toBeNull();
    // ac_total=0 would divide by zero and is not a conformance verdict either.
    expect(joined(trailFor({ ac_met: '0', ac_total: '0' })).acMet).toBeNull();
  });

  it('weights the conformance rate by criteria, not by run', () => {
    const rows = [
      { ...joined(trailFor({ ac_met: '1', ac_total: '8' })), model: 'sonnet' },
      { ...joined(trailFor({ ac_met: '1', ac_total: '1' })), model: 'sonnet' },
    ];
    const sc = aggregateScorecard(rows, meta);
    // 2 of 9 criteria, not the 56% an average-of-averages would report.
    expect(sc.totals[0].conformanceRate).toBeCloseTo(2 / 9);
    expect(sc.totals[0].conformanceSamples).toBe(2);
  });

  it('reports review findings per issue, not as a bucket sum', () => {
    const rows = [
      { ...joined(trailFor({ fixed: '10' })), model: 'sonnet' },
      { ...joined(trailFor({ fixed: '2' })), model: 'sonnet' },
    ];
    const sc = aggregateScorecard(rows, meta);
    expect(sc.totals[0].reviewFixed).toBe(12);
    expect(sc.totals[0].reviewFixedPerIssue).toBe(6);
  });

  it('derives per-phase wall-clock medians from the trail spans', () => {
    const rows = [
      {
        ...joined([], {
          phases: [
            { phase: 'implement', seconds: 100 },
            { phase: 'review', seconds: 50 },
            // A phase can repeat within a run (ship posts twice, a resume re-runs earlier
            // phases) — the spans sum rather than last-write-wins.
            { phase: 'implement', seconds: 40 },
            // Clock skew produces negatives upstream; they are not a duration.
            { phase: 'ship', seconds: -5 },
          ],
        }),
        model: 'sonnet',
      },
    ];
    const sc = aggregateScorecard(rows, meta);
    expect(sc.phases).toEqual([
      { phase: 'implement', n: 1, medianSeconds: 140 },
      { phase: 'review', n: 1, medianSeconds: 50 },
    ]);
    expect(renderMarkdown(sc)).toContain('## Wall-clock per phase');
  });

  it('counts billable tokens only from rows carrying both halves', () => {
    const base = { ...joined([]), model: 'sonnet', delivered: true };
    const sc = aggregateScorecard(
      [
        { ...base, inputTokens: 100, outputTokens: 50 },
        // Half-recorded: previously contributed a silent 0 to the output average.
        { ...base, inputTokens: 900, outputTokens: null },
      ],
      meta
    );
    expect(sc.totals[0].billableTokensPerDeliveredIssue).toBe(150);
    expect(sc.totals[0].tokenSamples).toBe(1);
  });
});

describe('attachDeliveryRateDeltas (#566 AC1 — 7-day regressions where known)', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };
  const rowFor = (model, delivered) => ({
    repo: 'o/r',
    model,
    tier: 'mid',
    provider: null,
    delivered,
    blocked: !delivered,
    costUsd: null,
    inputTokens: null,
    outputTokens: null,
    apiMinutes: null,
    wallClockMinutes: null,
    phaseSeconds: {},
    stalls: 0,
    escalations: 0,
    unverifiedExits: 0,
    reviewFixed: null,
    reviewEscalated: null,
    acMet: null,
    acTotal: null,
  });

  it('records the change against the previous snapshot and renders it', () => {
    const sc = aggregateScorecard([rowFor('glm-5.3', true), rowFor('glm-5.3', false)], meta);
    const previous = { windowEnd: '2026-08-26', totals: [{ model: 'glm-5.3', deliveryRate: 1 }] };
    attachDeliveryRateDeltas(sc, previous);
    expect(sc.totals[0].deliveryRateDelta).toBeCloseTo(-0.5);
    expect(renderMarkdown(sc)).toContain('-50pt');
  });

  it('attaches nothing when there is no comparable prior snapshot', () => {
    const sc = aggregateScorecard([rowFor('glm-5.3', true)], meta);
    attachDeliveryRateDeltas(sc, null);
    attachDeliveryRateDeltas(sc, { totals: 'not-an-array' });
    attachDeliveryRateDeltas(sc, { totals: [{ model: 'other', deliveryRate: 1 }] });
    expect(sc.totals[0].deliveryRateDelta).toBeUndefined();
    expect(renderMarkdown(sc)).toContain('| — |');
  });
});

describe('parseArgs', () => {
  it('defaults to the shared 30-day window', () => {
    expect(parseArgs([]).days).toBe(30);
  });

  it('rejects a flag whose value is missing instead of failing much later', () => {
    // `--days` with no operand used to reach Date.toISOString and die with a bare RangeError.
    expect(() => parseArgs(['--days'])).toThrow(ScorecardError);
    expect(() => parseArgs(['--days', '--dry-run'])).toThrow(/--days needs a value/);
    expect(() => parseArgs(['--repos'])).toThrow(ScorecardError);
  });

  it('rejects a non-positive or non-numeric window', () => {
    expect(() => parseArgs(['--days', 'abc'])).toThrow(/--days must be a positive number/);
    expect(() => parseArgs(['--days', '0'])).toThrow(/--days must be a positive number/);
  });

  it('rejects a --since that is not a date', () => {
    // An unvalidated value went straight into `updated:>=…` and produced an empty report.
    expect(() => parseArgs(['--since', 'notadate'])).toThrow(/--since must be YYYY-MM-DD/);
    expect(parseArgs(['--since', '2026-08-25']).since).toBe('2026-08-25');
  });

  it('rejects an empty --repos list rather than scoring nothing', () => {
    expect(() => parseArgs(['--repos', ' , '])).toThrow(/at least one owner\/name/);
  });
});

describe('renderDigest — best model per repo (#566 AC4)', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };
  const row = (repo, model, over = {}) => ({
    repo,
    model,
    tier: 'mid',
    provider: null,
    delivered: true,
    blocked: false,
    costUsd: 5,
    inputTokens: null,
    outputTokens: null,
    apiMinutes: 30,
    wallClockMinutes: null,
    phaseSeconds: {},
    stalls: 0,
    escalations: 0,
    unverifiedExits: 0,
    reviewFixed: null,
    reviewEscalated: null,
    acMet: null,
    acTotal: null,
    ...over,
  });

  const sc = aggregateScorecard(
    [
      row('imboard-ai/ai-dossier', 'glm-5.3', { costUsd: 2, apiMinutes: 40 }),
      row('imboard-ai/ai-dossier', 'sonnet', { costUsd: 9, apiMinutes: 10 }),
      row('imboard-ai/monorepo', 'glm-5.3', { costUsd: 8, apiMinutes: 15 }),
      row('imboard-ai/monorepo', 'sonnet', { costUsd: 3, apiMinutes: 50 }),
    ],
    meta
  );

  it("names each repo's own winner per dimension, still in six lines", () => {
    const lines = renderDigest(sc, null).split('\n');
    expect(lines).toHaveLength(6);
    // Cheapest differs by repo — a repo-folded ranking would report only one of these.
    expect(lines[1]).toContain('ai-dossier glm-5.3');
    expect(lines[1]).toContain('monorepo sonnet');
    // Fastest is the other way round, so the two lines cannot both be a global winner.
    expect(lines[3]).toContain('ai-dossier sonnet');
    expect(lines[3]).toContain('monorepo glm-5.3');
  });

  it('stays six lines when a repo has no measurable data at all', () => {
    const sparse = aggregateScorecard(
      [row('o/a', 'sonnet', { costUsd: null, apiMinutes: null, delivered: false, blocked: true })],
      meta
    );
    expect(renderDigest(sparse, null).split('\n')).toHaveLength(6);
  });

  it('states the configured drop threshold rather than a hardcoded 10', () => {
    expect(renderDigest(sc, null)).toContain('drop >10pt: none');
  });

  it('surfaces the data-warning count on the link line', () => {
    sc.warnings = ['a', 'b'];
    const lines = renderDigest(sc, null).split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[5]).toContain('2 data warning(s)');
    sc.warnings = [];
  });
});

describe('renderMarkdown — warnings are untrusted text', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };

  it('neutralises a markdown link and control characters in a data warning', () => {
    // Warning text embeds `model=` values read off a PUBLIC repo's issue comments, and this
    // report is committed — an unescaped link would render as live in the shipped file.
    const sc = aggregateScorecard([], meta);
    sc.warnings = ['o/r: [click here](https://evil.example)\u001b[31m-latest is a moving tag'];
    const md = renderMarkdown(sc);
    expect(md).not.toContain('[click here](');
    expect(md).not.toContain('\u001b');
    expect(md).toContain('&#91;click here&#93;');
  });

  it('caps a warning long enough to bury the rest of the report', () => {
    const sc = aggregateScorecard([], meta);
    sc.warnings = [`o/r: ${'x'.repeat(5000)}`];
    const line = renderMarkdown(sc)
      .split('\n')
      .find((l) => l.startsWith('- o/r:'));
    expect(line.length).toBeLessThan(320);
    expect(line.endsWith('…')).toBe(true);
  });
});

describe('main — guards against writing a snapshot that is not evidence', () => {
  let home;
  let outDir;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'model-scorecard-home-'));
    outDir = mkdtempSync(join(tmpdir(), 'model-scorecard-out-'));
    mkdirSync(join(home, '.dossier'), { recursive: true });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  });

  const emptyGh = () => JSON.stringify([]);
  const opts = (over = {}) => ({
    repoRoot: REPO_ROOT,
    repos: ['imboard-ai/ai-dossier'],
    execFile: emptyGh,
    home,
    now: new Date('2026-09-02T00:00:00Z'),
    log: () => {},
    outMd: join(outDir, 'model-scorecard.md'),
    outJson: join(outDir, 'model-scorecard.json'),
    ...over,
  });

  it('refuses to replace an existing snapshot with a zero-row one', () => {
    // `gh` exits 0 with zero issues on a search outage or a token that lost `repo` scope;
    // without this the weekly cron would commit the emptied report as that week's data.
    writeFileSync(join(outDir, 'model-scorecard.json'), JSON.stringify({ totals: [] }));
    expect(() => main(opts())).toThrow(/refusing to overwrite the existing snapshot/);
  });

  it('still writes a zero-row first snapshot, when there is nothing to lose', () => {
    expect(() => main(opts())).not.toThrow();
  });

  it('never blocks a --dry-run inspection of the empty result', () => {
    writeFileSync(join(outDir, 'model-scorecard.json'), JSON.stringify({ totals: [] }));
    expect(() => main(opts({ dryRun: true }))).not.toThrow();
  });

  it('warns and carries on when the previous sidecar has the wrong shape', () => {
    writeFileSync(join(outDir, 'model-scorecard.json'), JSON.stringify({ nope: true }));
    const { scorecard } = main(opts({ dryRun: true }));
    expect(scorecard.warnings.some((w) => w.includes("has no 'totals' array"))).toBe(true);
  });

  it('warns and carries on when the previous sidecar is unparseable', () => {
    writeFileSync(join(outDir, 'model-scorecard.json'), '{ not json');
    const { scorecard } = main(opts({ dryRun: true }));
    expect(scorecard.warnings.some((w) => w.includes('is unreadable'))).toBe(true);
  });

  it('warns when the week-over-week baseline is older than the window', () => {
    // The script never merges its own PR, so an unmerged week silently ages the baseline
    // while the drop line still reads as week-over-week.
    writeFileSync(
      join(outDir, 'model-scorecard.json'),
      JSON.stringify({ windowEnd: '2026-06-01', totals: [] })
    );
    const { scorecard } = main(opts({ dryRun: true }));
    expect(scorecard.warnings.some((w) => w.includes('week-over-week baseline'))).toBe(true);
  });

  it('names a stale cli/dist rather than blaming the repos', () => {
    // A dist built before this script's dependencies existed is present but incomplete; the
    // missing export used to surface as "every repo failed", which points at gh, not the build.
    const staleRoot = mkdtempSync(join(tmpdir(), 'model-scorecard-stale-'));
    // require() resolves module type from the nearest ancestor package.json, which can live
    // above tmpdir() (e.g. a stray /tmp/package.json with "type": "module") and isn't under this
    // fixture's control. Pin the fixture root's own package.json so the bare .js dist file below
    // always resolves as CommonJS, regardless of what the real filesystem happens to contain.
    writeFileSync(join(staleRoot, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    mkdirSync(join(staleRoot, 'cli', 'dist'), { recursive: true });
    writeFileSync(join(staleRoot, 'cli', 'dist', 'runstate.js'), 'module.exports = {};');
    expect(() => main(opts({ repoRoot: staleRoot }))).toThrow(/does not export parseMilestones/);
    expect(() => main(opts({ repoRoot: staleRoot }))).toThrow(/make build-all/);
    rmSync(staleRoot, { recursive: true, force: true });
  });
});

describe('per-dispatch agent run logs — the third source AC1 names', () => {
  const resultLine = (over = {}) =>
    `${JSON.stringify({
      type: 'result',
      total_cost_usd: 1.5,
      duration_ms: 60_000,
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 40,
      },
      ...over,
    })}\n`;

  describe('issueFromRunLogName', () => {
    it('reads the issue off both the solo and the batch-member naming', () => {
      expect(issueFromRunLogName('issue-526.log')).toBe(526);
      expect(issueFromRunLogName('batch-b-20260901-02-m2-542.log')).toBe(542);
    });

    it('ignores a file it cannot attribute to an issue', () => {
      expect(issueFromRunLogName('notes.txt')).toBeNull();
      expect(issueFromRunLogName('issue-.log')).toBeNull();
      expect(issueFromRunLogName('engine.log')).toBeNull();
    });
  });

  describe('aggregateAgentRunLog', () => {
    it('sums every result record — a log accumulates across redispatches', () => {
      const text =
        resultLine() + resultLine({ total_cost_usd: 2.5, duration_ms: 30_000 }) + resultLine();
      const agg = aggregateAgentRunLog(text);
      expect(agg.runs).toBe(3);
      expect(agg.total_cost_usd).toBe(5.5);
      expect(agg.duration_ms).toBe(150_000);
      expect(agg.input_tokens).toBe(30);
      expect(agg.cache_read_tokens).toBe(120);
    });

    it('deduplicates a repeated result and retains a distinct result from the same session', () => {
      const first = resultLine({ uuid: 'result-1', session_id: 'session-fixture' });
      const resumed = resultLine({ uuid: 'result-2', session_id: 'session-fixture' });
      expect(aggregateAgentRunLog(first + first + resumed)).toMatchObject({
        runs: 2,
        total_cost_usd: 3,
      });
    });

    it('ignores streamed agent events and keeps only the result record', () => {
      const text = `${JSON.stringify({ type: 'assistant', total_cost_usd: 999 })}\n${resultLine()}`;
      expect(aggregateAgentRunLog(text).total_cost_usd).toBe(1.5);
    });

    it('survives a truncated final line from a killed engine', () => {
      expect(aggregateAgentRunLog(`${resultLine()}{"type":"result","total_cost_usd":`).runs).toBe(
        1
      );
    });

    it('returns null for a log with nothing to recover', () => {
      expect(aggregateAgentRunLog('')).toBeNull();
      expect(aggregateAgentRunLog('not json at all\n')).toBeNull();
    });

    it('reports null for a field no result record carried, never a fabricated 0', () => {
      const agg = aggregateAgentRunLog(resultLine({ total_cost_usd: null, usage: {} }));
      expect(agg.total_cost_usd).toBeNull();
      expect(agg.input_tokens).toBeNull();
      expect(agg.duration_ms).toBe(60_000);
    });
  });

  describe('mergeCost', () => {
    it('keeps runs.jsonl authoritative wherever it reported a value', () => {
      const merged = mergeCost(
        { total_cost_usd: 4.173, duration_ms: 600_000, tier: 'mid' },
        { total_cost_usd: 99, duration_ms: 1 }
      );
      // The #540/#542 reconciliation depends on this: a recovered figure must not move a
      // number that runs.jsonl already attributed.
      expect(merged.total_cost_usd).toBe(4.173);
      expect(merged.costSource).toBe('runs.jsonl');
    });

    it('fills per field, not per source', () => {
      const merged = mergeCost(
        { total_cost_usd: null, duration_ms: 600_000, tier: 'strong' },
        { total_cost_usd: 58.72, input_tokens: 7 }
      );
      expect(merged.total_cost_usd).toBe(58.72);
      expect(merged.duration_ms).toBe(600_000);
      expect(merged.input_tokens).toBe(7);
      expect(merged.tier).toBe('strong');
      expect(merged.costSource).toBe('agent-log');
    });

    it('never invents a tier from the agent log — only runs.jsonl records one', () => {
      expect(mergeCost(null, { total_cost_usd: 1, tier: 'forged' }).tier).toBeNull();
    });

    it('reports no source when neither side has a cost', () => {
      expect(mergeCost({ total_cost_usd: null }, null).costSource).toBeNull();
      expect(mergeCost(null, null)).toBeNull();
    });
  });

  it('discloses how many cost figures were recovered rather than blending them in', () => {
    const row = (over) => ({
      repo: 'o/r',
      model: 'opus',
      tier: 'mid',
      provider: null,
      delivered: true,
      blocked: false,
      inputTokens: null,
      outputTokens: null,
      apiMinutes: null,
      wallClockMinutes: null,
      phaseSeconds: {},
      stalls: 0,
      escalations: 0,
      unverifiedExits: 0,
      reviewFixed: null,
      reviewEscalated: null,
      acMet: null,
      acTotal: null,
      ...over,
    });
    const sc = aggregateScorecard(
      [
        row({ costUsd: 4, costSource: 'runs.jsonl' }),
        row({ costUsd: 58, costSource: 'agent-log' }),
        row({ costUsd: null, costSource: null }),
      ],
      { windowStart: '2026-08-25', windowEnd: '2026-09-02', generatedAt: '2026-09-02T00:00:00Z' }
    );
    expect(sc.grandTotal.costSamples).toBe(2);
    expect(sc.grandTotal.costFromRunLogSamples).toBe(1);
    expect(renderMarkdown(sc)).toContain('1 were');
  });
});

describe('billable tokens count the cache halves (#566 AC1)', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };
  const row = (over) => ({
    repo: 'o/r',
    model: 'opus',
    tier: 'mid',
    provider: null,
    delivered: true,
    blocked: false,
    costUsd: 4.173,
    costSource: 'runs.jsonl',
    apiMinutes: null,
    wallClockMinutes: null,
    phaseSeconds: {},
    stalls: 0,
    escalations: 0,
    unverifiedExits: 0,
    reviewFixed: null,
    reviewEscalated: null,
    acMet: null,
    acTotal: null,
    ...over,
  });

  it("reproduces batch-pilot-2-execution.md §13.3's published token figure for #540", () => {
    // 262 uncached + 244,886 cache-creation + 13,378,921 cache-read = 13,624,069 input,
    // which is what §13.3 publishes. Counting only the uncached term reported 262.
    const sc = aggregateScorecard(
      [
        row({
          inputTokens: 262,
          cacheCreationTokens: 244_886,
          cacheReadTokens: 13_378_921,
          outputTokens: 48_049,
        }),
      ],
      meta
    );
    expect(sc.totals[0].billableTokensPerDeliveredIssue).toBe(13_624_069 + 48_049);
    expect(sc.totals[0].tokenSamples).toBe(1);
    expect(sc.totals[0].cacheTokenSamples).toBe(1);
  });

  it('discloses a row that reported no cache fields rather than silently equating it', () => {
    const sc = aggregateScorecard(
      [
        row({ inputTokens: 10, outputTokens: 20, cacheCreationTokens: 30, cacheReadTokens: 40 }),
        row({
          inputTokens: 10,
          outputTokens: 20,
          cacheCreationTokens: null,
          cacheReadTokens: null,
        }),
      ],
      meta
    );
    expect(sc.totals[0].tokenSamples).toBe(2);
    expect(sc.totals[0].cacheTokenSamples).toBe(1);
    // (100 + 30) / 2 — the cache-less row contributes its uncached tokens, not a guess.
    expect(sc.totals[0].billableTokensPerDeliveredIssue).toBe(65);
  });

  it('carries the cache halves through the runs.jsonl / agent-log merge', () => {
    const merged = mergeCost(
      { total_cost_usd: 1, cache_creation_tokens: null, cache_read_tokens: null },
      { cache_creation_tokens: 5, cache_read_tokens: 7 }
    );
    expect([merged.cache_creation_tokens, merged.cache_read_tokens]).toEqual([5, 7]);
  });

  it('reports escalations and unverified exits per issue as well as in total', () => {
    const sc = aggregateScorecard(
      [
        row({ inputTokens: null, outputTokens: null, escalations: 3, unverifiedExits: 1 }),
        row({ inputTokens: null, outputTokens: null, escalations: 1, unverifiedExits: 0 }),
      ],
      meta
    );
    expect(sc.totals[0].escalationsPerIssue).toBe(2);
    expect(sc.totals[0].unverifiedExitsPerIssue).toBe(0.5);
    expect(renderMarkdown(sc)).toContain('4 (2.00/issue)');
  });
});

describe('renderDigest — every regressing model, not just the worst (#566 AC4)', () => {
  const meta = {
    windowStart: '2026-08-25',
    windowEnd: '2026-09-02',
    generatedAt: '2026-09-02T00:00:00Z',
  };
  const rowFor = (model, delivered) => ({
    repo: 'o/r',
    model,
    tier: 'mid',
    provider: null,
    delivered,
    blocked: !delivered,
    costUsd: null,
    inputTokens: null,
    outputTokens: null,
    cacheCreationTokens: null,
    cacheReadTokens: null,
    apiMinutes: null,
    wallClockMinutes: null,
    phaseSeconds: {},
    stalls: 0,
    escalations: 0,
    unverifiedExits: 0,
    reviewFixed: null,
    reviewEscalated: null,
    acMet: null,
    acTotal: null,
  });
  // Four models, each 1 of 2 delivered this window (50%), all previously at 100%.
  const sc = aggregateScorecard(
    ['a', 'b', 'c', 'd'].flatMap((m) => [rowFor(m, true), rowFor(m, false)]),
    meta
  );
  const previous = {
    windowEnd: '2026-08-26',
    totals: ['a', 'b', 'c', 'd'].map((model) => ({ model, deliveryRate: 1 })),
  };

  it('names more than one regression on the drop line', () => {
    const dropLine = renderDigest(sc, previous).split('\n')[4];
    expect(dropLine).toContain('a 100% → 50%');
    expect(dropLine).toContain('b 100% → 50%');
  });

  it('counts the regressions it could not name rather than hiding them', () => {
    const dropLine = renderDigest(sc, previous).split('\n')[4];
    expect(dropLine).toContain('(+1 more)');
  });

  it('stays six lines with every model regressing at once', () => {
    expect(renderDigest(sc, previous).split('\n')).toHaveLength(6);
  });

  it('ignores a drop that did not clear the threshold', () => {
    const shallow = { windowEnd: '2026-08-26', totals: [{ model: 'a', deliveryRate: 0.55 }] };
    expect(renderDigest(sc, shallow)).toContain('drop >10pt: none');
  });
});

describe('batch amortization (#775)', () => {
  const ms = (phase, status, keys) => ({ phase, status, keys: { phase, status, ...keys } });

  it('derives a batch id from an integration branch, never from a member branch', () => {
    expect(batchIdFromBranch('batch/b-20260920-01-20260920')).toBe('b-20260920-01');
    expect(batchIdFromBranch('batch/m3-20260908')).toBe('m3');
    expect(batchIdFromBranch('batch/b-20260920-01-m2-4360')).toBeNull();
    expect(batchIdFromBranch('feat/775-x')).toBeNull();
    expect(batchIdFromBranch(undefined)).toBeNull();
  });

  it('collects anchors from the batch line, reading members only as a list', () => {
    const anchors = collectBatchAnchors([
      {
        issue: 4063,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r-1',
            at: '2026-09-06T18:27:51Z',
            branch: 'batch/b-20260906-06-20260906',
          }),
          ms('batch-review', 'done', { run: 'r-1', batch: 'b-20260906-06', members: '4036,4037' }),
          ms('batch-ship', 'awaiting-merge', {
            run: 'r-1',
            batch: 'b-20260906-06',
            pr: '4069',
            ci_fix_attempts: '1',
            members: '4036,4037',
          }),
          // `members=` on batch-report is a COUNT — must not become issue #2.
          ms('batch-report', 'done', { run: 'r-1', batch: 'b-20260906-06', members: '2' }),
        ],
      },
      {
        issue: 3993,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r-2',
            at: '2026-09-03T05:26:14Z',
            branch: 'batch/b-20260903-01-20260903',
          }),
          ms('batch-validate', 'blocked', {
            run: 'r-2',
            reason: 'eviction-threshold',
            dissolved: 'true',
            requeued: '47,826',
          }),
        ],
      },
      { issue: 1, milestones: [ms('gate', 'done', { run: 'r-3' })] },
    ]);
    expect([...anchors.keys()].sort()).toEqual(['b-20260903-01', 'b-20260906-06']);
    const shipped = anchors.get('b-20260906-06');
    expect([...shipped.members]).toEqual([4036, 4037]);
    expect(shipped).toMatchObject({ anchor: 4063, pr: 4069, ciFixAttempts: 1 });
    const dissolved = anchors.get('b-20260903-01');
    expect(dissolved).toMatchObject({ dissolved: true, blockedReason: 'eviction-threshold' });
    expect([...dissolved.requeued]).toEqual([47, 826]);
  });

  function fixtureRows() {
    const anchors = collectBatchAnchors([
      {
        issue: 100,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r',
            at: '2026-09-20T15:00:00Z',
            branch: 'batch/b-20260920-01-20260920',
          }),
          ms('batch-validate', 'blocked', {
            run: 'r',
            reason: 'suite-unreadable',
            dissolved: 'false',
          }),
        ],
      },
      {
        issue: 200,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r',
            at: '2026-09-21T00:00:00Z',
            branch: 'batch/b-20260921-01-20260921',
          }),
          ms('batch-validate', 'blocked', {
            run: 'r',
            reason: 'eviction-threshold',
            dissolved: 'true',
            requeued: '7',
          }),
        ],
      },
      {
        issue: 300,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r',
            at: '2026-09-22T00:00:00Z',
            branch: 'batch/b-20260922-01-20260922',
          }),
        ],
      },
    ]);
    const prs = [
      // Blocked at validate, recovered by hand: the PR is the only proof it shipped.
      {
        number: 4364,
        headRefName: 'batch/b-20260920-01-20260920',
        createdAt: '2026-09-20T19:00:00Z',
        mergedAt: '2026-09-20T19:12:00Z',
        closingIssuesReferences: [{ number: 11 }, { number: 12 }, { number: 13 }],
      },
      {
        number: 4125,
        headRefName: 'batch/m2-20260908',
        createdAt: '2026-09-08T07:00:00Z',
        mergedAt: '2026-09-08T07:30:00Z',
        closingIssuesReferences: [1, 2, 3, 4, 5].map((number) => ({ number })),
      },
    ];
    return buildBatchRows({
      repo: 'o/r',
      anchors,
      prs,
      windowStartIso: '2026-09-01T00:00:00Z',
      journalOf: (id) =>
        id === 'b-20260920-01'
          ? { members: [11, 12, 13], landed: [11, 13], evicted: [12], suiteFailures: 1 }
          : null,
      tokensOf: (id) =>
        id === 'b-20260920-01'
          ? [
              {
                model: 'openai/gpt-5.6-luna',
                runs: 3,
                billable_tokens: 3_000_000,
                total_cost_usd: null,
              },
            ]
          : null,
      prepOf: (id) => (id === 'b-20260920-01' ? { billable_tokens: 425_000 } : null),
    });
  }

  it('joins anchors, merged PRs, journal and per-model tokens into per-batch rows', () => {
    const rows = fixtureRows();
    const byId = Object.fromEntries(rows.map((r) => [r.batch, r]));
    expect(byId['b-20260920-01']).toMatchObject({
      kind: 'sched',
      anchor: 100,
      outcome: 'shipped',
      blockedReason: null,
      pr: 4364,
      membersEnqueued: 3,
      membersShipped: 3,
      evictions: 1,
      gateRuns: 1,
      gateWallClockMinutes: 12,
      billableTokens: 3_000_000,
      prepTokens: 425_000,
    });
    expect(byId['b-20260921-01'].prepTokens).toBeNull();
    // AC2: an opencode member's model is attributed, not null.
    expect(byId['b-20260920-01'].byModel[0].model).toBe('openai/gpt-5.6-luna');
    expect(byId['b-20260921-01']).toMatchObject({
      outcome: 'dissolved',
      membersEnqueued: 1,
      membersShipped: 0,
      evictions: 1,
      gateRuns: 0,
    });
    expect(byId['b-20260922-01']).toMatchObject({ outcome: 'open', membersEnqueued: null });
    expect(byId.m2).toMatchObject({ kind: 'manual', anchor: null, membersShipped: 5 });
  });

  it('rolls up issues per gate run per kind, against a full-cycle row', () => {
    const issueRows = [
      { repo: 'o/r', issue: 11, delivered: true, ciFixAttempts: 0 }, // shipped via batch — excluded
      { repo: 'o/r', issue: 100, delivered: false }, // the anchor — excluded
      {
        repo: 'o/r',
        issue: 50,
        delivered: true,
        ciFixAttempts: 1,
        costUsd: 4,
        wallClockMinutes: 60,
        inputTokens: 10,
        outputTokens: 10,
      },
      {
        repo: 'o/r',
        issue: 51,
        delivered: true,
        ciFixAttempts: null,
        costUsd: 2,
        wallClockMinutes: 30,
        inputTokens: 5,
        outputTokens: 5,
      },
      { repo: 'o/r', issue: 52, delivered: false },
    ];
    const { summary, batches } = aggregateBatchAmortization(fixtureRows(), issueRows);
    expect(batches).toHaveLength(4);
    const byKind = Object.fromEntries(summary.map((s) => [s.kind, s]));
    expect(byKind.sched).toMatchObject({
      batches: 3,
      shippedBatches: 1,
      dissolvedBatches: 1,
      blockedBatches: 0,
      singleMemberBatches: 1,
      singleMemberShare: 0.5,
      membersShipped: 3,
      gateRuns: 1,
      issuesPerGateRun: 3,
      billableTokensPerShippedIssue: 1_000_000,
      tokenSamples: 1,
      prepTokensPerShippedIssue: 425_000 / 3,
      prepSamples: 1,
    });
    expect(byKind.manual).toMatchObject({ membersShipped: 5, gateRuns: 1, issuesPerGateRun: 5 });
    expect(byKind['full-cycle']).toMatchObject({
      membersEnqueued: 3,
      membersShipped: 2,
      gateRuns: 3,
      costPerShippedIssueUsd: 3,
      wallClockPerShippedIssueMinutes: 45,
    });
    expect(byKind['full-cycle'].issuesPerGateRun).toBeCloseTo(2 / 3);

    const md = renderBatchAmortization({ summary, batches }).join('\n');
    expect(md).toContain('## Batch amortization');
    expect(md).toContain('| o/r | scheduler batches | 3 | 1 (50%) | 1 / 1 / 0 |');
    expect(md).toContain('**3.00**');
    expect(md).toContain('`openai/gpt-5.6-luna` 3.0M');
    expect(md).toContain('N/A (not on this host)');
    expect(md).toContain('EXCLUDES prep');
    expect(md).toContain('Prep tokens/shipped issue (separate)');
    expect(md).toContain('| 425k |');
  });

  it('keeps both PRs of a reused manual batch id, and drops an out-of-window anchor with no PR', () => {
    const anchors = collectBatchAnchors([
      {
        issue: 1,
        milestones: [
          ms('batch-setup', 'done', {
            run: 'r',
            at: '2026-07-01T00:00:00Z',
            branch: 'batch/b-20260701-01-20260701',
          }),
        ],
      },
    ]);
    const pr = (number, headRefName, closes) => ({
      number,
      headRefName,
      createdAt: '2026-09-08T00:00:00Z',
      mergedAt: '2026-09-08T00:10:00Z',
      closingIssuesReferences: closes.map((n) => ({ number: n })),
    });
    const rows = buildBatchRows({
      repo: 'o/r',
      anchors,
      prs: [
        pr(1, 'batch/m3-20260908', [1, 2]),
        pr(2, 'batch/m3-20260915', [3]),
        pr(3, 'batch/foo-m2-20260908', [4]),
      ],
      windowStartIso: '2026-09-01T00:00:00Z',
    });
    expect(rows.map((r) => [r.batch, r.membersShipped])).toEqual([
      ['foo-m2', 1],
      ['m3-20260908', 2],
      ['m3-20260915', 1],
    ]);
  });

  it('excludes every member of an unshipped batch from the full-cycle row', () => {
    const [dissolved] = fixtureRows().filter((r) => r.batch === 'b-20260921-01');
    const { summary } = aggregateBatchAmortization(
      [dissolved],
      [
        { repo: 'o/r', issue: 7, delivered: true },
        { repo: 'o/r', issue: 8, delivered: true },
      ]
    );
    const fullCycle = summary.find((s) => s.kind === 'full-cycle');
    expect(fullCycle).toMatchObject({ membersEnqueued: 1, membersShipped: 1, gateRuns: 1 });
  });

  it('renders nothing when there is nothing to amortize', () => {
    expect(renderBatchAmortization({ summary: [], batches: [] })).toEqual([]);
    expect(renderBatchAmortization(undefined)).toEqual([]);
  });

  describe('main()', () => {
    let home;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), 'scorecard-batch-'));
    });
    afterEach(() => {
      rmSync(home, { recursive: true, force: true });
    });

    it('adds the section and sidecar key from gh PRs + local batch logs, and survives a failing pr list', () => {
      const slugDir = join(home, '.dossier', 'sched', 'imboard-ai-ai-dossier');
      mkdirSync(join(slugDir, 'runs'), { recursive: true });
      writeFileSync(
        join(slugDir, 'events.jsonl'),
        `${[
          { ts: '2026-08-30T00:00:00Z', event: 'spawned', unit: 'batch:b-20260830-01', issue: 11 },
          {
            ts: '2026-08-30T01:00:00Z',
            event: 'member-landed',
            unit: 'batch:b-20260830-01',
            issue: 11,
          },
        ]
          .map((e) => JSON.stringify(e))
          .join('\n')}\n`
      );
      writeFileSync(
        join(slugDir, 'runs', 'batch-b-20260830-01-m1-11.log'),
        `${JSON.stringify({ type: 'result', total_cost_usd: 1.25, usage: { input_tokens: 100, output_tokens: 50 } })}\n`
      );
      const anchorComment =
        '<!-- runstate:v1 -->\nphase=batch-setup status=done run=r-5-aaaa at=2026-08-30T00:00:00Z branch=batch/b-20260830-01-20260830 base_branch=main next=batch-validate\n';
      let prListOk = true;
      const execFile = (cmd, args) => {
        if (cmd !== 'gh') throw new Error(`unexpected command in test: ${cmd}`);
        if (args[0] === 'pr') {
          if (!prListOk) throw new Error('gh pr list exploded');
          return JSON.stringify([
            {
              number: 900,
              headRefName: 'batch/b-20260830-01-20260830',
              createdAt: '2026-08-31T00:00:00Z',
              mergedAt: '2026-08-31T00:20:00Z',
              closingIssuesReferences: [{ number: 11 }, { number: 12 }],
            },
          ]);
        }
        return JSON.stringify([{ number: 5, comments: [{ body: anchorComment }] }]);
      };
      const opts = {
        repoRoot: REPO_ROOT,
        repos: ['imboard-ai/ai-dossier'],
        dryRun: true,
        execFile,
        home,
        now: new Date('2026-09-02T00:00:00Z'),
        log: () => {},
      };

      const { scorecard, markdown, json } = main(opts);
      const [row] = scorecard.batchAmortization.batches;
      expect(row).toMatchObject({
        batch: 'b-20260830-01',
        anchor: 5,
        outcome: 'shipped',
        membersShipped: 2,
        gateRuns: 1,
        billableTokens: 150,
        costUsd: 1.25,
      });
      expect(scorecard.batchAmortization.summary[0]).toMatchObject({
        kind: 'sched',
        issuesPerGateRun: 2,
        costPerShippedIssueUsd: 0.625,
      });
      expect(markdown).toContain('## Batch amortization');
      expect(JSON.parse(json).batchAmortization.batches).toHaveLength(1);

      prListOk = false;
      const degraded = main(opts);
      expect(degraded.scorecard.batchAmortization.batches[0]).toMatchObject({
        outcome: 'open',
        gateRuns: 0,
      });
      expect(
        degraded.scorecard.warnings.some((w) => w.includes('merged batch PRs unavailable'))
      ).toBe(true);
    });
  });
});
