/**
 * Reuse of a journaled exit-verification result (#1303) by the batch capability
 * runner. The matching rules live in `@ai-dossier/sched`'s `gate-checkpoint.ts`.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CapabilityGateContext, CapabilityGateResult, Journal } from '@ai-dossier/sched';
import { findGateCheckpoint, readInFlight } from '@ai-dossier/sched';
import type { GateJournal } from './cap-run-tracked';
import { readGateIdentity } from './gate-identity';

/** Hash of the batch variables a capability is run with: they can change what it checks. */
function contextHash(ctx: CapabilityGateContext): string {
  return createHash('sha256')
    .update(JSON.stringify([ctx.batchId, ctx.integrationRef ?? null, ctx.forkPoint ?? null]))
    .digest('hex');
}

/** Who a gate run is for, as the launcher journals it. */
export function gateJournalFor(
  journal: Pick<Journal, 'append'>,
  ctx: CapabilityGateContext | undefined
): GateJournal {
  if (ctx === undefined) return { journal };
  return {
    journal,
    unit: `batch:${ctx.batchId}`,
    ...(ctx.issue !== undefined ? { issue: ctx.issue } : {}),
    contextHash: contextHash(ctx),
  };
}

/**
 * The recorded pass for this exact verification step, or why there is none.
 * Only a `resumable` context is looked up. A gate still recorded in flight
 * always wins: the launcher adopts or discards it.
 */
export function reuseRecordedGate(
  worktree: string,
  capabilityId: string,
  ctx: CapabilityGateContext | undefined,
  opts: { inFlightDir: string; journal: Pick<Journal, 'append' | 'filePath'> }
): { result: CapabilityGateResult } | { miss: string | null } {
  if (ctx?.resumable !== true || ctx.issue === undefined) return { miss: null };
  const cwd = path.resolve(worktree);
  if (readInFlight(opts.inFlightDir, cwd, capabilityId) !== null) return { miss: null };
  const unit = `batch:${ctx.batchId}`;
  const lookup = findGateCheckpoint(opts.journal.filePath, {
    ...readGateIdentity(capabilityId, cwd),
    capability: capabilityId,
    cwd,
    unit,
    issue: ctx.issue,
    context_hash: contextHash(ctx),
  });
  if (!lookup.found) return { miss: lookup.reason === 'no-record' ? null : lookup.reason };
  const { event } = lookup;
  opts.journal.append({
    event: 'gate-reused',
    unit,
    issue: ctx.issue,
    capability: capabilityId,
    cwd,
    pid: event.pid,
    launcher_pid: event.launcher_pid,
    started_at: event.started_at,
    head: event.head,
    outcome: 'ok',
    detail: `cap run ${capabilityId} already passed on this exact state at ${event.ts} — not run again`,
  });
  return { result: { outcome: 'ok', durationMs: event.duration_ms ?? null } };
}
