// Optional guided and self-service aggregates. Never persist raw input in the public ledger.
const entries = ['readme', 'homepage', 'registry', 'guide', 'unknown'];
const agents = ['codex', 'claude-code', 'none', 'unknown'];
const stages = ['visits', 'starts', 'copies', 'confirmed'];

function previousMonday(timestamp) {
  const date = new Date(timestamp);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7) - 7);
  return date.toISOString().slice(0, 10);
}

const isCount = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);

function parseWeek(input, collectedAt, rowKey, limit = Infinity, warn = () => {}) {
  const reject = (reason) => {
    warn(reason);
    return null;
  };
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    return reject('invalid JSON');
  }
  if (data?.week !== previousMonday(collectedAt)) return reject('expected previous UTC week');
  if (
    Object.keys(data).length !== 2 ||
    !Array.isArray(data.rows) ||
    !data.rows.length ||
    data.rows.length > limit
  )
    return reject('invalid aggregate or row count');
  const seen = new Set();
  for (const [index, row] of data.rows.entries()) {
    const key = row && rowKey(row);
    if (!key) return reject(`invalid row ${index + 1}`);
    if (seen.has(key)) return reject(`duplicate row ${index + 1}`);
    seen.add(key);
  }
  return data;
}

export function verificationWeek(input, collectedAt) {
  return parseWeek(input, collectedAt, (row) => {
    if (
      !entries.includes(row.entry) ||
      !agents.includes(row.agent) ||
      Object.keys(row).length !== 2 + stages.length ||
      stages.some((stage) => !isCount(row[stage]))
    )
      return null;
    return `${row.entry}/${row.agent}`;
  });
}

export function verificationTable(current, prior) {
  const title = '### First verification · optional sessions';
  if (!current) return `${title}\n\nUnavailable. Downloads do not confirm verification.`;
  const previous = verificationWeek(JSON.stringify(prior), current.week);
  const rows = current.rows.map((row) => {
    const before = previous?.rows.find((r) => r.entry === row.entry && r.agent === row.agent);
    const values = stages.map((stage) => {
      const value = row[stage];
      if (value === null) return 'unavailable';
      const last = before?.[stage];
      if (last == null) return String(value);
      return `${value} (${value >= last ? '+' : ''}${value - last})`;
    });
    return `| ${[row.entry, row.agent, ...values].join(' | ')} |`;
  });
  return [
    title,
    '',
    'Week of ' +
      current.week +
      ' UTC. Changes in parentheses compare the preceding week where available. Self-selected reports cannot establish a conversion rate.',
    '',
    '| Entry | Agent | Visits | Demo starts | Copy clicks | First success reported |',
    '| --- | --- | ---: | ---: | ---: | ---: |',
    ...rows,
  ].join('\n');
}

const initialStages = ['exposure', 'start', 'verification', 'useful-task'];

function validEvidence({ source, unit, stage, count, coverage }) {
  const anonymous = source === 'anonymous' && unit === 'submission';
  if (initialStages.includes(stage))
    return anonymous || (source === 'eligible-deduplicated' && unit === 'person');

  // Follow-up has no person counts. Unmeasured outcomes must stay unknown.
  if ((coverage === 'unknown') !== (count === null)) return false;
  if (anonymous) return ['different-task', 'share-attempt', 'neither'].includes(stage);
  return (
    source === 'observed' &&
    unit === 'session' &&
    ['different-task', 'teammate-use'].includes(stage)
  );
}

// A source is an assertion by the aggregate provider, never inferred from volume.
export function selfServiceWeek(input, collectedAt, warn) {
  if (!input) return undefined;
  return parseWeek(
    input,
    collectedAt,
    (row) => {
      const { route, cohort, source, stage, count, coverage } = row;
      if (
        Object.keys(row).length !== 7 ||
        !entries.includes(route) ||
        !['organic', 'facilitated', 'paid'].includes(cohort) ||
        !validEvidence(row) ||
        !['complete', 'partial', 'unknown'].includes(coverage) ||
        !isCount(count)
      )
        return null;
      return [route, cohort, source, stage].join('/');
    },
    100,
    warn
  );
}

export function selfServiceTable(data) {
  if (data === undefined) return '';
  const heading = '\n\n### Opt-in self-service results\n\n';
  if (!data) return `${heading}Unavailable.`;
  const followUp = data.rows.some(({ stage }) => !initialStages.includes(stage))
    ? ' Returning developers: unknown. A sharing attempt does not establish teammate use.'
    : '';
  return (
    heading +
    [
      `Week of ${data.week} UTC. Submissions may repeat. Never sum rows to infer distinct eligible people.${followUp}`,
      '',
      '| Route | Cohort | Source | Unit | Stage | Count | Coverage |',
      '| --- | --- | --- | --- | --- | ---: | --- |',
      ...data.rows.map(
        ({ route, cohort, source, unit, stage, count, coverage }) =>
          `| ${[route, cohort, source, unit, stage, count ?? 'unknown', coverage].join(' | ')} |`
      ),
    ].join('\n')
  );
}
