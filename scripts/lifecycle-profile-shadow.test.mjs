import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { recommendLifecycle } from './lifecycle-profile-shadow.mjs';

const issue = {
  run: 'example/repo#1:r-1-abc',
  title: 'Clarify diagram captions',
  body: 'Adjust the caption wording.',
  labels: [],
  files: ['docs/diagrams.md'],
  visualReview: false,
  classification: { risk: 'low', confidence: 0.95, estimatedLines: 6, testScope: 'focused' },
};

describe('lifecycle profile pilot', () => {
  it('reuses the prescreen but never makes a batch decision', () => {
    const recommendation = recommendLifecycle({ ...issue, labels: ['decision-pending'] });
    expect(recommendation).toMatchObject({
      mode: 'shadow',
      classifier: 'prescreen:v4',
      profile: 'micro',
      prescreenChecks: ['hard-block-label'],
      fullReview: true,
    });
    expect(recommendation).not.toHaveProperty('verdict');
    expect(recommendation.requirements).toEqual(
      expect.arrayContaining(['repository-test-and-ci-gates', 'full-review', 'security-review'])
    );
    const independentMicro = recommendLifecycle(issue);
    expect(independentMicro).toMatchObject({
      profile: 'micro',
      fullReview: false,
      visualRequired: false,
      policy: {
        planning: 'short-plan-with-acceptance-criteria-and-risk-check',
        review: 'conformance-plus-all-existing-path-and-dimension-triggers',
      },
    });
  });

  it('resumes from serialized state and never drops discovered risk or visual checks', () => {
    const first = recommendLifecycle(issue);
    const raised = recommendLifecycle(
      { ...issue, files: ['.github/workflows/ci.yml'], visualReview: true },
      JSON.parse(JSON.stringify(first))
    );
    expect(raised.profile).toBe('critical');
    expect(
      recommendLifecycle({ ...issue, files: ['src/auth/session.ts'] }).prescreenChecks
    ).toContain('path-floor');
    const resumed = recommendLifecycle(issue, raised);
    expect(resumed.profile).toBe('critical');
    expect(resumed.requirements).toEqual(
      expect.arrayContaining(['security-review', 'visual-conformance', 'blind-conformance'])
    );
    expect(() => recommendLifecycle({ ...issue, run: 'example/repo#2:r-2-ab' }, raised)).toThrow(
      'incompatible lifecycle snapshot'
    );
    for (const malformed of [{ schema: 'obsolete' }, { mode: 'active' }, { classifier: 'old' }]) {
      expect(() => recommendLifecycle(issue, { ...raised, ...malformed })).toThrow(
        'incompatible lifecycle snapshot'
      );
    }
  });

  it('retains current defaults for unknowns and accepts a newly discovered risk', () => {
    const unknown = { ...issue, classification: undefined, visualReview: undefined };
    expect(recommendLifecycle(unknown).profile).toBe('current-defaults');
    expect(recommendLifecycle({ ...unknown, discoveredRisk: true }).profile).toBe('critical');
  });

  it('replays historical classifier decisions against preserved issue text', () => {
    const history = JSON.parse(
      readFileSync(
        new URL('../cli/src/__tests__/fixtures/prescreen-regression-issues.json', import.meta.url),
        'utf8'
      )
    );
    const cases = [
      [3403, 'med', 0.85, 140, 'focused', false, 'critical'],
      [3839, 'low', 0.95, 150, 'focused', true, 'standard'],
      [3923, 'med', 0.85, 280, 'broad', false, 'standard'],
      [3901, 'med', 0.75, 700, 'broad', false, 'critical'],
    ];
    for (const [
      number,
      risk,
      confidence,
      estimatedLines,
      testScope,
      visualReview,
      profile,
    ] of cases) {
      const result = recommendLifecycle({
        ...history.find((entry) => entry.number === number),
        run: `imboard-ai/imboard-monorepo#${number}:r-${number}-shadow`,
        classification: { risk, confidence, estimatedLines, testScope },
        visualReview,
      });
      expect(result.profile).toBe(profile);
      expect(result.requirements).toEqual(
        expect.arrayContaining([
          'blind-conformance',
          'repository-test-and-ci-gates',
          'commit-bound-verdict-and-release-evidence',
          'existing-merge-and-deploy-authorization',
          ...(visualReview ? ['visual-conformance'] : []),
          ...(profile === 'critical' ? ['security-review', 'risk-regression-and-rollback'] : []),
        ])
      );
    }
  });
});
