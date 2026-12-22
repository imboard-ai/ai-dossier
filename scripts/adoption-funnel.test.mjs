import { describe, expect, it, vi } from 'vitest';

import {
  collectMetrics,
  divergence,
  fetchJson,
  latestLedger,
  parseLedgerComment,
  rankFor,
  renderLedger,
  run,
} from './adoption-funnel.mjs';
import { selfServiceWeek, verificationTable, verificationWeek } from './verification-week.mjs';

const current = {
  collected_at: '2026-10-01T00:00:00.000Z',
  packages: [
    { name: '@ai-dossier/cli', weekly_downloads: 120, daily_downloads: 20, version_count: 4 },
  ],
  ranks: { 'agent skills': { '@ai-dossier/cli': 2 } },
  github: { stars: 10, unique_clones_14d: 4, unique_views_14d: 8, release_asset_downloads: 30 },
};

describe('adoption funnel ledger', () => {
  it('finds a package rank and treats missing results as unranked', () => {
    expect(rankFor([{ package: { name: '@ai-dossier/cli' } }], '@ai-dossier/cli')).toBe(1);
    expect(rankFor([], '@ai-dossier/cli')).toBeNull();
  });

  it('only sends the workflow token to GitHub', async () => {
    const headers = [];
    const fetchImpl = async (_url, options) => {
      headers.push(options.headers);
      return { ok: true, json: async () => ({}) };
    };
    await fetchJson('https://api.npmjs.org/downloads/point/last-day/example', {
      fetchImpl,
      token: 'secret',
    });
    await fetchJson('https://api.github.com/repos/imboard-ai/ai-dossier', {
      fetchImpl,
      token: 'secret',
    });
    expect(headers[0].authorization).toBeUndefined();
    expect(headers[1].authorization).toBe('Bearer secret');
  });

  it('flags npm growth when GitHub signals remain flat', () => {
    const prior = { ...current, packages: [{ ...current.packages[0], weekly_downloads: 100 }] };
    expect(divergence(current, prior)).toMatchObject({ flagged: true });
  });

  it('reports unknown instead of flagging when GitHub traffic is unavailable', () => {
    const prior = {
      ...current,
      packages: [{ ...current.packages[0], weekly_downloads: 100 }],
      github: { ...current.github, unique_clones_14d: null, unique_views_14d: null },
    };
    const latest = {
      ...current,
      github: { ...current.github, unique_clones_14d: null, unique_views_14d: null },
    };

    expect(divergence(latest, prior)).toEqual({
      flagged: false,
      reason: 'Unknown: GitHub traffic unavailable.',
    });
  });

  it('renders failed npm searches as unavailable, not unranked', async () => {
    const fetchImpl = async (url) => {
      if (url.startsWith('https://api.npmjs.org/downloads/')) {
        return { ok: true, json: async () => ({ downloads: 1 }) };
      }
      if (url.startsWith('https://registry.npm.org/')) {
        return { ok: true, json: async () => ({ versions: {} }) };
      }
      if (url.startsWith('https://registry.npmjs.com/-/v1/search?')) {
        if (url.includes('text=agent%20skills')) {
          return { ok: false, status: 503, statusText: 'Service Unavailable' };
        }
        return { ok: true, json: async () => ({ objects: [] }) };
      }
      if (url === 'https://api.github.com/repos/imboard-ai/ai-dossier') {
        return { ok: true, json: async () => ({ stargazers_count: 10 }) };
      }
      if (url.endsWith('/traffic/clones') || url.endsWith('/traffic/views')) {
        return { ok: false, status: 403, statusText: 'Forbidden' };
      }
      if (url.endsWith('/releases?per_page=100')) {
        return { ok: true, json: async () => [] };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const metrics = await collectMetrics({ repo: 'imboard-ai/ai-dossier', fetchImpl });
    const body = renderLedger(metrics, null);
    const persisted = parseLedgerComment(body);

    expect(metrics.ranks['agent skills']['@ai-dossier/cli']).toBeNull();
    expect(metrics.rank_search_status['agent skills']).toBe('unavailable');
    expect(metrics.ranks['claude code skill']['@ai-dossier/cli']).toBeNull();
    expect(body).toContain('@ai-dossier/cli: unavailable');
    expect(body).toContain('@ai-dossier/cli: unranked');
    expect(persisted.ranks['agent skills']['@ai-dossier/cli']).toBeNull();
    expect(persisted.rank_search_status['agent skills']).toBe('unavailable');
  });

  it('renders a parseable structured ledger comment', () => {
    const body = renderLedger(current, null);
    expect(body).toContain('Baseline entry.');
    expect(parseLedgerComment(body)).toEqual(current);
  });
});

describe('guided verification', () => {
  const row = { entry: 'guide', agent: 'none', visits: 8, starts: 6, copies: null, confirmed: 3 };
  const prior = { week: '2026-12-14', rows: [row] };
  const latest = { week: '2026-12-21', rows: [{ ...row, confirmed: 4 }] };
  it('compares adjacent UTC weeks only for matching pairs', () => {
    expect(verificationWeek(JSON.stringify(prior), '2026-12-27T23:59:59Z')).toEqual(prior);
    expect(verificationTable(latest, prior)).toContain('8 (+0) | 6 (+0) | unavailable | 4 (+1)');
    expect(verificationTable(latest, { ...prior, week: '2026-12-07' })).not.toContain('(+1)');
    expect(
      verificationTable(latest, { ...prior, rows: [{ ...row, agent: 'codex' }] })
    ).not.toContain('(+1)');
  });
  it('rejects stale, duplicate, malformed and private fields before persistence', () => {
    for (const data of [
      undefined,
      {},
      latest,
      { ...prior, rows: [row, row] },
      ...[
        { agent: 'secret' },
        { prompt: 'secret' },
        { starts: -1 },
        { visits: 'secret' },
        { copies: 0.2 },
      ].map((fields) => ({ ...prior, rows: [{ ...row, ...fields }] })),
    ]) {
      expect(verificationWeek(JSON.stringify(data), '2026-12-21')).toBeNull();
    }
  });
  it('supports historical comments and missing providers', () => {
    expect(renderLedger(current, null)).toContain('Unavailable. Downloads');
    const ledger = { ...current, verification: latest };
    const body = renderLedger(ledger, { ...current, verification: prior });
    expect(parseLedgerComment(body)).toEqual(ledger);
    expect(body).toContain('4 (+1)');
  });
});

function offlineFetch(onPost) {
  return async (url, options) => {
    if (options.method === 'POST') {
      onPost(JSON.parse(options.body).body);
      return { ok: true };
    }
    if (url.includes('/comments?')) return { ok: true, json: async () => [] };
    throw new Error('offline');
  };
}

it('never posts raw input even when providers are offline', async () => {
  let posted;
  const fetchImpl = offlineFetch((body) => {
    posted = body;
  });
  await run({ repo: 'org/project', issue: 985, fetchImpl, verificationInput: 'secret' });
  expect(posted).not.toContain('secret');
  expect(parseLedgerComment(posted).verification).toBeNull();
  expect(posted).toContain('Unavailable. Downloads');
});

it('takes the newest Actions ledger across chronological pages despite forged markers', async () => {
  const comment = (stars, login = 'github-actions[bot]') => ({
    user: { login },
    body: renderLedger({ ...current, github: { ...current.github, stars } }, null),
  });
  const pages = [Array(100).fill(comment(1)), [comment(2), comment(3), comment(4, 'other')]];
  const fetchImpl = async (url) => ({
    ok: true,
    json: async () => pages[Number(new URL(url).searchParams.get('page')) - 1],
  });
  const result = await latestLedger({ repo: 'org/project', issue: 985, fetchImpl });
  expect(result.github.stars).toBe(3);
});

describe('optional self-service week', () => {
  const row = {
    route: 'guide',
    cohort: 'organic',
    source: 'anonymous',
    unit: 'submission',
    stage: 'verification',
    count: 5,
    coverage: 'partial',
  };
  const parse = (...rows) =>
    selfServiceWeek(JSON.stringify({ week: '2026-09-21', rows }), current.collected_at);

  it('keeps absent input out of historical ledgers and rejects stale or malformed input', () => {
    const absent = selfServiceWeek('', current.collected_at);
    expect(renderLedger({ ...current, self_service: absent }, null)).toBe(
      renderLedger(current, null)
    );
    for (const input of [
      'bad',
      JSON.stringify({ rows: [row] }),
      JSON.stringify({ week: '2026-09-14', rows: [row] }),
    ])
      expect(selfServiceWeek(input, current.collected_at)).toBeNull();
    expect(parse()).toBeNull();
    expect(parse(row, { ...row, coverage: 'complete' })).toBeNull();
  });

  it('keeps five anonymous successes including repeats separate from eligible people', () => {
    const data = parse(row);
    const body = renderLedger({ ...current, self_service: data }, null);
    expect(parseLedgerComment(body).self_service.rows).toEqual([row]);
    expect(body).toContain('anonymous | submission | verification | 5');
    expect(body).not.toContain('| person |');
  });

  it('separates cohorts, declined responses and measured zero', () => {
    const data = parse(
      row,
      { ...row, cohort: 'facilitated', count: null },
      { ...row, cohort: 'paid', count: 0 },
      { ...row, source: 'eligible-deduplicated', unit: 'person', stage: 'useful-task', count: 1 }
    );
    const body = renderLedger({ ...current, self_service: data }, null);
    expect(body).toContain('facilitated | anonymous | submission | verification | unknown');
    expect(body).toContain('paid | anonymous | submission | verification | 0');
    expect(body).toContain('eligible-deduplicated | person | useful-task | 1');
  });

  it('keeps repeated follow-up answers in each week as submissions, never returning people', () => {
    const answer = { ...row, stage: 'different-task' };
    const priorCollectedAt = '2026-09-24T00:00:00.000Z';
    const prior = selfServiceWeek(
      JSON.stringify({ week: '2026-09-14', rows: [answer] }),
      priorCollectedAt
    );
    expect(prior.rows).toEqual([answer]);
    const data = parse(
      row,
      answer,
      { ...row, stage: 'share-attempt', count: 1 },
      { ...row, stage: 'neither', count: 2 }
    );
    const body = renderLedger(
      { ...current, self_service: data },
      { ...current, collected_at: priorCollectedAt, self_service: prior }
    );
    expect(parseLedgerComment(body).self_service.rows).toEqual(data.rows);
    expect(body).toContain('anonymous | submission | different-task | 5 | partial');
    expect(body).toContain('anonymous | submission | share-attempt | 1');
    expect(body).toContain('Returning developers: unknown');
    expect(body).not.toContain('| person |');
    expect(body).not.toContain('teammate-use');
  });

  it('keeps missing follow-up unknown and observed zero separate by cohort', () => {
    const task = { ...row, source: 'observed', unit: 'session', stage: 'different-task' };
    const data = parse(
      { ...task, count: null, coverage: 'unknown' },
      { ...task, cohort: 'paid', count: 0, coverage: 'complete' },
      { ...task, stage: 'teammate-use', count: 1 },
      { ...row, stage: 'different-task' }
    );
    const body = renderLedger({ ...current, self_service: data }, null);
    expect(body).toContain('organic | observed | session | different-task | unknown | unknown');
    expect(body).toContain('paid | observed | session | different-task | 0 | complete');
    expect(body).toContain('organic | observed | session | teammate-use | 1');
    expect(body).toContain('organic | anonymous | submission | different-task | 5');
    expect(parse(row).rows).toEqual([row]);
  });

  it('rejects invalid follow-up evidence and unmeasured zero', () => {
    const answer = { ...row, stage: 'share-attempt' };
    const observed = { ...answer, source: 'observed', unit: 'session' };
    for (const invalid of [
      observed,
      { ...observed, stage: 'verification' },
      { ...answer, stage: 'teammate-use' },
      { ...answer, stage: 'skip' },
      { ...answer, count: 0, coverage: 'unknown' },
      { ...answer, count: null },
      { ...answer, source: 'eligible-deduplicated', unit: 'person' },
    ])
      expect(parse(invalid)).toBeNull();
    expect(parse(answer, answer)).toBeNull();
  });

  it('rejects unsupported signals and leaked fields across the entire week', () => {
    const start = { ...row, stage: 'start' };
    expect(parse(start, row).rows).toEqual([start, row]);
    for (const patch of [
      { stage: 'download' },
      { source: 'automation' },
      { unit: 'person' },
      { source: 'eligible-deduplicated' },
      { count: -1 },
      { count: 1.2 },
      { coverage: 'bad' },
      { email: 'private' },
    ])
      expect(parse(start, { ...row, ...patch })).toBeNull();
  });
});

it('posts only validated self-service rows with the existing guided ledger offline', async () => {
  let posted;
  const fetchImpl = offlineFetch((body) => {
    posted = body;
  });
  const week = '2026-09-21';
  const guided = {
    week,
    rows: [{ entry: 'guide', agent: 'none', visits: 2, starts: 1, copies: null, confirmed: 1 }],
  };
  const data = {
    week,
    rows: [
      {
        route: 'registry',
        cohort: 'organic',
        source: 'anonymous',
        unit: 'submission',
        stage: 'exposure',
        count: 3,
        coverage: 'partial',
      },
    ],
  };
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(current.collected_at));
    const execute = (selfServiceInput) =>
      run({
        repo: 'org/project',
        issue: 985,
        fetchImpl,
        verificationInput: JSON.stringify(guided),
        selfServiceInput,
      });
    const old = await execute();
    expect((await execute('')).body).toBe(old.body);
    expect(parseLedgerComment(old.body)).not.toHaveProperty('self_service');
    const invalid = await execute('private');
    expect(warning.mock.calls).toEqual([['SELF_SERVICE_WEEK unavailable: invalid JSON']]);
    expect(invalid.body).not.toContain('private');
    expect(parseLedgerComment(invalid.body).self_service).toBeNull();
    const result = await execute(JSON.stringify(data));
    expect(posted).toBe(result.body);
    expect(parseLedgerComment(posted)).toEqual({
      ...old.current,
      verification: guided,
      self_service: data,
    });
  } finally {
    warning.mockRestore();
    vi.useRealTimers();
  }
});
