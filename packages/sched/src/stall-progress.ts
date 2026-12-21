import type { SlotEntry } from './types';

export const MAX_CALLS = 32;
export const MAX_CALL_ID = 128;
interface Work {
  at: number;
  kind: 'reviewer completed' | 'test work advanced';
}

// OpenCode JSON tool events in this dispatch's own log. Never interpret
// ordinary assistant text, process liveness or filesystem timestamps as work.
// Completion timestamps survive replay. A running test requires an advancing
// machine-readable count in addition to the provider timestamp.
export function latestWork(
  content: string | null,
  phase: string | null,
  slot: SlotEntry,
  now: Date
): (Work & { counts: [string, number][] }) | null {
  if (!content || !slot.spawned_at || !slot.last_progress_at) return null;
  const start = Date.parse(slot.spawned_at);
  const since = Date.parse(slot.last_progress_at);
  let latest: Work | null = null;
  const seen = new Map<string, number>(slot.work_counts);
  for (const line of content.split('\n')) {
    if (!line.includes('tool_use')) continue;
    try {
      const row = JSON.parse(line);
      const part = row?.part;
      const state = part?.state;
      const id = part?.callID;
      if (
        row.type !== 'tool_use' ||
        part?.type !== 'tool' ||
        typeof id !== 'string' ||
        !id ||
        id.length > MAX_CALL_ID ||
        typeof row.sessionID !== 'string' ||
        !row.sessionID ||
        part.sessionID !== row.sessionID ||
        !Number.isSafeInteger(state?.time?.start) ||
        state.time.start < start
      )
        continue;
      const completed = state.status === 'completed';
      const at = completed ? state.time.end : row.timestamp;
      if (!Number.isSafeInteger(at) || at < state.time.start || at > now.getTime()) continue;
      let kind: Work['kind'];
      let count = 1;
      if (
        phase === 'review' &&
        part.tool === 'task' &&
        completed &&
        typeof state.input?.description === 'string' &&
        /\breview(?:er)?\b/i.test(state.input?.description ?? '')
      ) {
        kind = 'reviewer completed';
      } else if (
        part.tool === 'bash' &&
        typeof state.input?.command === 'string' &&
        (completed || state.status === 'running') &&
        /^(?:(?:npm|pnpm|yarn|bun|make) (?:run )?test\b|(?:npx )?(?:vitest|jest|pytest)\b|ai-dossier cap run (?:test\.|gate\.))/u.test(
          state.input?.command ?? ''
        )
      ) {
        const output = completed ? state.output : state.metadata?.output;
        if (typeof output !== 'string') continue;
        count = 0;
        for (const match of output.matchAll(
          /^(?:ok (\d+)\b|[ \t]*(?:Tests?[ \t]+)?(\d+) passed\b)/gm
        )) {
          count = Math.max(count, Number(match[1] ?? match[2]));
        }
        kind = 'test work advanced';
      } else continue;
      if (!Number.isSafeInteger(count) || count <= (seen.get(id) ?? 0)) continue;
      // At capacity, an unknown older call may have been evicted. Only
      // newly started calls or tracked counters can then earn credit.
      if (slot.work_counts?.length === MAX_CALLS && !seen.has(id) && state.time.start <= since)
        continue;
      seen.delete(id);
      seen.set(id, count);
      if (at > since && (!latest || at > latest.at)) latest = { at, kind };
    } catch {
      // Ignore partial lines, damaged JSON and malformed event payloads.
    }
  }
  return latest ? { ...latest, counts: [...seen].slice(-MAX_CALLS) } : null;
}
