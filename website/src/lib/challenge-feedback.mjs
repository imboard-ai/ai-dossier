export const choices = new Map([
  ['skip', 'Skip feedback'],
  ['verification', 'I verified the signed file'],
  ['useful-task', 'I ran the daily summary and checked its result'],
  ['setup', 'Stuck installing the CLI'],
  ['key', 'Stuck confirming the signing key'],
  ['download', 'Stuck downloading the example'],
  ['check', 'Stuck comparing verification results'],
  ['task', 'Stuck running or checking the daily summary'],
]);

// The site supplies no adapter. Only offline fixtures inject a counter.
export async function previewOutcome(choice, record) {
  if (!choices.has(choice) || choice === 'skip') return 'Skipped. Nothing sent.';
  if (!record) return `Preview only. Nothing sent. ${choices.get(choice)}.`;
  try {
    await record(choice);
    return 'Recorded.';
  } catch {
    return 'Feedback unavailable. You can continue.';
  }
}

// Synthetic guide cohort only. Stuck stages have no weekly ledger field.
export function syntheticFeedback() {
  const counts = new Map();
  return {
    record(choice) {
      if (choices.has(choice) && choice !== 'skip') {
        counts.set(choice, (counts.get(choice) ?? 0) + 1);
      }
    },
    count(choice) {
      return counts.get(choice);
    },
    rows() {
      return ['verification', 'useful-task'].map((stage) => ({
        route: 'guide',
        cohort: 'organic',
        source: 'anonymous',
        unit: 'submission',
        stage,
        count: counts.get(stage) ?? null,
        coverage: counts.has(stage) ? 'partial' : 'unknown',
      }));
    },
  };
}
