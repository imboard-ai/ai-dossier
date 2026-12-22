import { choices } from '../../website/src/lib/challenge-feedback.mjs';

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
