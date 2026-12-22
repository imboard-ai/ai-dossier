import { expect, test, vi } from 'vitest';
import { previewOutcome } from '../website/src/lib/challenge-feedback.mjs';
import { syntheticFeedback } from './fixtures/challenge-feedback.mjs';
import { selfServiceTable, selfServiceWeek } from './verification-week.mjs';

test('skip, missing and unrecognized choices never call the adapter', async () => {
  const record = vi.fn();
  for (const choice of ['skip', undefined, 'private/repo', { stage: 'verification' }]) {
    expect(await previewOutcome(choice, record)).toContain('Nothing sent');
  }
  expect(record).not.toHaveBeenCalled();
  expect(await previewOutcome('verification')).toContain('Preview only');
});

test('recording failure is optional and does not expose errors or prevent another choice', async () => {
  const record = vi.fn().mockRejectedValue(new Error('private log'));
  expect(await previewOutcome('verification', record)).toBe(
    'Feedback unavailable. You can continue.'
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(await previewOutcome('useful-task')).toContain('daily summary');
});

test('replays count submissions only, with stuck stages outside the weekly report', async () => {
  const fixture = syntheticFeedback();
  const report = () =>
    selfServiceWeek(JSON.stringify({ week: '2026-12-14', rows: fixture.rows() }), '2026-12-22');
  for (const choice of ['skip', 'key', 'private/repo', 'key']) {
    await previewOutcome(choice, fixture.record);
  }
  expect(fixture.count('key')).toBe(2);
  expect(report().rows.map((row) => row.count)).toEqual([null, null]);
  for (let i = 0; i < 5; i++) await previewOutcome('useful-task', fixture.record);
  expect(report().rows.map((row) => row.count)).toEqual([null, 5]);
  await previewOutcome('verification', fixture.record);
  const fields = {
    route: 'guide',
    cohort: 'organic',
    source: 'anonymous',
    unit: 'submission',
    coverage: 'partial',
  };
  expect(report().rows).toEqual([
    { ...fields, stage: 'verification', count: 1 },
    { ...fields, stage: 'useful-task', count: 5 },
  ]);
  expect(selfServiceTable(report())).toContain('Submissions may repeat');
});
