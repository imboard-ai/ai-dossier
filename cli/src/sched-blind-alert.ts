/**
 * #1306: raise the engine-blind alert from OUTSIDE the engine. The engine
 * alerts on going blind (#1300), but it comments with its own `gh` — the very
 * thing that is broken. `sched status --alert` runs in another process
 * (typically cron), reads `engine-blind.json`, and comments with the caller's
 * `gh` once the engine has been blind past a threshold.
 *
 * One alert per blind episode, identified by its onset (`since`, which survives
 * rechecks and engine restarts) and remembered by an `O_EXCL` marker file.
 */

import { claimAlertEpisode, clearAlertEpisodes, type Journal } from '@ai-dossier/sched';
import { alertCommentedSince, type ReportingAlertNotifier } from './sched-alert';
import { blindStatusLine, currentBlindState, readBlindState } from './sched-blind';

/** Long enough for the engine's own recheck (10 min) to have confirmed it. */
export const BLIND_ALERT_AFTER_MS = 30 * 60 * 1000;
/** Operator/test override of `BLIND_ALERT_AFTER_MS` (milliseconds, positive integer). */
export const BLIND_ALERT_AFTER_ENV = 'DOSSIER_SCHED_BLIND_ALERT_AFTER_MS';

/**
 * Deliberately not the stale-lease prefix: that check clears its markers
 * whenever the lease is alive, and a blind engine's lease is.
 */
const BLIND_MARKER_PREFIX = '.blind-alerted-';

export function blindAlertAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env[BLIND_ALERT_AFTER_ENV]);
  return Number.isInteger(n) && n > 0 ? n : BLIND_ALERT_AFTER_MS;
}

export type BlindAlertOutcome =
  | 'not-blind'
  | 'below-threshold'
  | 'already-alerted'
  | 'alerted'
  /** The comment could not be posted (or the episode not recorded): the next run tries again. */
  | 'undelivered';

export interface BlindAlertOptions {
  stateDir: string;
  journal: Pick<Journal, 'append'>;
  lease: { pid: number; alive: boolean } | null;
  notify: ReportingAlertNotifier;
  /** Whether `notify` posts a comment. A stderr-only run must not use up the episode's comment. */
  commenting: boolean;
  now?: Date;
  afterMs?: number;
}

export function checkBlindAlert(opts: BlindAlertOptions): BlindAlertOutcome {
  const { stateDir } = opts;
  const now = opts.now ?? new Date();
  const recorded = readBlindState(stateDir);
  if (recorded?.status === 'sighted') clearAlertEpisodes(stateDir, BLIND_MARKER_PREFIX);
  // Null too when the blind engine is gone: the stale-lease alert covers that.
  const state = currentBlindState(recorded, opts.lease, now);
  if (state === null) return 'not-blind';
  const blindForMs = now.getTime() - Date.parse(state.since);
  if (blindForMs < (opts.afterMs ?? blindAlertAfterMs())) return 'below-threshold';
  // The engine's own comment did get out (e.g. its gh failed only on reads).
  if (opts.commenting && alertCommentedSince(stateDir, 'engine-blind', state.since)) {
    return 'already-alerted';
  }

  const episode = `${state.since}-${opts.commenting ? 'comment' : 'stderr'}`;
  try {
    if (!claimAlertEpisode(stateDir, episode, BLIND_MARKER_PREFIX)) return 'already-alerted';
  } catch (err) {
    // Without a marker every cron run would add a comment, so only complain here.
    process.stderr.write(
      `⚠ sched alert: ${blindStatusLine(state)}. Not commenting: could not record the alert marker: ${(err as Error).message}\n`
    );
    return 'undelivered';
  }

  const message = `${blindStatusLine(state)}. Blind for ${Math.round(blindForMs / 60_000)} min; last probe ${state.checked_at}. gh stderr: ${state.detail || 'none'}. Fix gh for the engine (PATH and login of pid ${state.pid}); it recovers without a restart once gh works.`;
  if (!opts.notify({ kind: 'engine-blind', message })) {
    clearAlertEpisodes(stateDir, BLIND_MARKER_PREFIX);
    return 'undelivered';
  }
  try {
    opts.journal.append(
      {
        event: 'engine-blind-alert',
        pid: state.pid,
        ...(state.reason !== undefined ? { reason: state.reason } : {}),
        gh_path: state.gh_path,
        detail: message,
      },
      now
    );
  } catch (err) {
    process.stderr.write(`⚠ sched alert: could not journal alert: ${(err as Error).message}\n`);
  }
  return 'alerted';
}
