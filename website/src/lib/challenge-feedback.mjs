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
