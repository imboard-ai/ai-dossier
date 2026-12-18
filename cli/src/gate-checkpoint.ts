/**
 * The batch capability runner's side of gate checkpoints (#1303): who a gate run
 * is for, and whether a recorded pass already answers it. The matching rules
 * live in `@ai-dossier/sched`'s `gate-checkpoint.ts`.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CapabilityGateContext, CapabilityGateResult, Journal } from '@ai-dossier/sched';
import { batchUnit, findGateCheckpoint, readInFlight } from '@ai-dossier/sched';
import { batchGateVars } from './batch-suite-runner';
import type { GateJournal } from './cap-run-tracked';
import { readGateIdentity } from './gate-identity';

/**
 * Either the recorded pass for this exact verification step, or the journal
 * context to run the gate with. Only a `resumable` context is looked up, and a
 * gate still recorded in flight always wins: the launcher adopts or discards it.
 */
export function prepareGate(
  worktree: string,
  capabilityId: string,
  ctx: CapabilityGateContext | undefined,
  opts: { inFlightDir: string; journal: Pick<Journal, 'append' | 'filePath'> }
): { reused: CapabilityGateResult } | { gate: GateJournal } {
  const { journal } = opts;
  if (ctx === undefined) return { gate: { journal } };
  const { issue } = ctx;
  const unit = batchUnit(ctx.batchId);
  const contextHash = createHash('sha256')
    .update(JSON.stringify(batchGateVars(ctx)))
    .digest('hex');
  const gate: GateJournal = {
    journal,
    unit,
    contextHash,
    ...(issue !== undefined ? { issue } : {}),
  };
  const cwd = path.resolve(worktree);
  if (
    ctx.resumable !== true ||
    issue === undefined ||
    ctx.forkPoint === undefined ||
    readInFlight(opts.inFlightDir, cwd, capabilityId) !== null
  ) {
    return { gate };
  }
  let treeUnknown: string | undefined;
  const lookup = findGateCheckpoint(
    journal.filePath,
    { capability: capabilityId, cwd, unit, issue },
    () => {
      const now = readGateIdentity(capabilityId, cwd);
      treeUnknown = now.treeUnknown;
      return { ...now, context_hash: contextHash };
    }
  );
  if (!lookup.found) {
    if (lookup.reason === 'no-record') return { gate };
    const cause = treeUnknown !== undefined ? ` (worktree state: ${treeUnknown})` : '';
    return {
      gate: { ...gate, launchDetail: `recorded result not reusable: ${lookup.reason}${cause}` },
    };
  }
  const { event } = lookup;
  journal.append({
    event: 'gate-reused',
    unit,
    issue,
    capability: capabilityId,
    cwd,
    pid: event.pid,
    launcher_pid: event.launcher_pid,
    started_at: event.started_at,
    head: event.head,
    outcome: 'ok',
    detail: `cap run ${capabilityId} already passed on this exact state at ${event.ts} — not run again`,
  });
  return { reused: { outcome: 'ok', durationMs: event.duration_ms ?? null } };
}
