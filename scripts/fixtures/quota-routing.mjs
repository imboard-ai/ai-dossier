/** Synthetic, matched capture. No provider credentials, prompt payloads or service calls. */
import { pathToFileURL } from 'node:url';

const when = '2026-12-06T12:00:00Z';
const repo = 'example/shadow';
const dossier = { name: 'example/workflow/full-cycle', version: '2.4.1' };

const capacity = (remaining, availability = 'available') => ({
  availability,
  remaining,
  window: remaining === null ? null : 'synthetic-five-hour',
});
const attempt = (
  profile,
  executor,
  model,
  apiCostUsd,
  response = 'completed',
  intervened = false
) => ({
  actual: { profile, executor, model, dossierVersion: dossier.version },
  apiCostUsd,
  response,
  intervened,
  proof: null,
});

export function makeFixture() {
  const outcomeEvidence = { targets: [], observations: [] };
  function verified(issue, trial, capture) {
    const mergeSha = `${issue.toString(16)}${trial}`.padStart(40, '0');
    const run = `r-${issue}-${trial}`;
    const releaseTarget = mergeSha;
    const identity = { repo, issue, run, mergeSha };
    outcomeEvidence.targets.push({ ...identity, releaseTarget });
    for (const stage of ['merge', 'release', 'downstream']) {
      outcomeEvidence.observations.push({
        ...identity,
        stage,
        status: 'verified',
        target: releaseTarget,
        observedAt: when,
        proofRef: `synthetic/${run}#${stage}`,
      });
    }
    return { ...capture, proof: { run, mergeSha, releaseTarget } };
  }

  function task(id, issue, fields, trials) {
    return {
      id,
      repo,
      issue,
      dossier: { ...dossier },
      phase: 'plan',
      taskClass: 'routine',
      boundary: 'fixture-public',
      allowedProviders: ['openai', 'zai', 'anthropic'],
      minimumTier: 'mechanical',
      requested: { route: 'openai/mechanical', explicit: false },
      ...fields,
      trials,
    };
  }
  function trial(id, capacities, attempts = {}) {
    return { id, capacity: capacities, attempts };
  }
  const review = {
    phase: 'review',
    taskClass: 'critical',
    minimumTier: 'strong',
    requested: { route: 'openai/strong', explicit: false },
  };
  return {
    asOf: '2026-12-06T13:00:00Z',
    providers: {
      openai: { billing: 'api', boundaries: ['fixture-public', 'fixture-restricted'] },
      zai: { billing: 'subscription', boundaries: ['fixture-public'] },
      anthropic: { billing: 'api', boundaries: ['fixture-public'] },
    },
    fallbacks: {
      'plan/routine': 'zai/mechanical',
      'implement/standard': 'anthropic/mid',
      'review/critical': 'zai/strong',
    },
    tasks: [
      task(
        'subscription-recovery',
        101,
        {},
        ['a', 'b'].map((id) =>
          trial(
            id,
            { openai: capacity(0), zai: capacity(5) },
            {
              'zai/mechanical': verified(
                101,
                id,
                attempt('zai', 'opencode', 'zai-coding-plan/glm-5.3-flash', null)
              ),
            }
          )
        )
      ),
      task(
        'runtime-quota',
        102,
        {
          phase: 'implement',
          taskClass: 'standard',
          minimumTier: 'mid',
          requested: { route: 'openai/mid', explicit: false },
        },
        ['a', 'b'].map((id) =>
          trial(
            id,
            { openai: capacity(2), anthropic: capacity(4) },
            {
              'openai/mid': attempt(
                'openai',
                'opencode',
                'openai/gpt-5.6-luna',
                2,
                'quota-exhausted'
              ),
              'anthropic/mid': verified(102, id, attempt('anthropic', 'claude', 'sonnet', 3)),
            }
          )
        )
      ),
      task('unavailable-fallback', 103, review, [
        trial('a', { openai: capacity(null, 'unavailable'), zai: capacity(null, 'unavailable') }),
      ]),
      task('unknown-quota', 104, review, [
        trial('a', { openai: capacity(null), zai: capacity(5) }),
      ]),
      task(
        'explicit-provider',
        105,
        {
          requested: { route: 'openai/mechanical', explicit: true },
        },
        [trial('a', { openai: capacity(0), zai: capacity(5) })]
      ),
      task('allowlist-restriction', 106, { allowedProviders: ['openai'] }, [
        trial('a', { openai: capacity(0), zai: capacity(5) }),
      ]),
      task('data-boundary', 107, { ...review, boundary: 'fixture-restricted' }, [
        trial('a', { openai: capacity(0), zai: capacity(5) }),
      ]),
      task(
        'shared-verification',
        108,
        {
          phase: 'verify',
          taskClass: 'critical',
          minimumTier: 'strong',
          requested: { route: 'openai/strong', explicit: false },
        },
        [
          trial(
            'a',
            { openai: capacity(3) },
            {
              'openai/strong': verified(
                108,
                'a',
                attempt('openai', 'opencode', 'openai/gpt-6-astra', 0, 'completed', true)
              ),
            }
          ),
        ]
      ),
      task('measured-failure', 109, {}, [
        trial(
          'a',
          { openai: capacity(3), zai: capacity(5) },
          {
            'openai/mechanical': attempt(
              'openai',
              'opencode',
              'openai/gpt-5.6-luna',
              1,
              'task-failed'
            ),
          }
        ),
      ]),
    ],
    outcomeEvidence,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(makeFixture(), null, 2)}\n`);
}
