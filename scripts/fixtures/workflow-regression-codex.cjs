const { createHash } = require('node:crypto');
const fs = require('node:fs');

const prompt = fs.readFileSync(0);
fs.appendFileSync(
  process.env.WORKFLOW_FIXTURE_LAUNCHES,
  `${JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    digest: createHash('sha256').update(prompt).digest('hex'),
  })}\n`
);

const records = [
  { type: 'thread.started', thread_id: 'offline-fixture' },
  { type: 'turn.started' },
  {
    type: 'item.completed',
    item: {
      id: 'answer',
      type: 'agent_message',
      phase: 'final_answer',
      text: 'DOSSIER_CODEX_SMOKE_OK',
    },
  },
  { type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 5 } },
];

fs.writeSync(1, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
if (process.env.WORKFLOW_FIXTURE_INTERRUPT === '1') process.kill(process.pid, 'SIGTERM');
