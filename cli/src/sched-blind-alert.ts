/**
 * #1306: raise the engine-blind alert from OUTSIDE the engine. The engine
 * alerts on going blind (#1300), but it comments with its own `gh` — the very
 * thing that is broken. `sched status --alert` runs in another process
 * (typically cron), reads `engine-blind.json`, and comments with the caller's
 * `gh` once the engine has been blind past a threshold.
 *
 * One alert per blind episode, identified by its onset (`since`, which survives
 * rechecks and engine restarts) and remembered by an `O_EXCL` marker file. The
 * marker is empty while an alert is being raised and says `delivered` after.
 */

import * as fs from 'node:fs';
import {
  alertMarkerPath,
  claimAlertEpisode,
  clearAlertEpisodes,
  type Journal,
} from '@ai-dossier/sched';
import { type AlertCommentApi, alertCommentedSince, createAlertNotifier } from './sched-alert';
import { blindStatusLine, currentBlindState, positiveIntEnv, readBlindState } from './sched-blind';

export const BLIND_ALERT_AFTER_MS = 30 * 60 * 1000;
/** Operator/test override of `BLIND_ALERT_AFTER_MS` (milliseconds, positive integer). */
export const BLIND_ALERT_AFTER_ENV = 'DOSSIER_SCHED_BLIND_ALERT_AFTER_MS';
/**
 * The engine rechecks only between ticks, and one tick can be an hour-long
 * gate. Until a second probe confirms the first, the threshold is this many
 * times longer, so one network blip before such a tick raises no alert.
 */
export const UNCONFIRMED_FACTOR = 4;
/** Older than any live attempt (`gh repo view` 120 s + two 30 s calls): its process died before delivering. */
export const ABANDONED_CLAIM_MS = 10 * 60 * 1000;

/**
 * Deliberately not the stale-lease prefix: that check clears its markers
 * whenever the lease is alive, and a blind engine's lease is.
 */
const BLIND_MARKER_PREFIX = '.blind-alerted-';
const DELIVERED = 'delivered\n';

export function blindAlertAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  return positiveIntEnv(BLIND_ALERT_AFTER_ENV, BLIND_ALERT_AFTER_MS, env);
}

export type BlindAlertOutcome =
  | 'not-blind'
  | 'below-threshold'
  | 'already-alerted'
  | 'alerted'
  /** The comment could not be posted (or the episode not recorded): the next run tries again. */
  | 'undelivered';

export interface BlindAlertOptions {
  project: string;
  /** The project's repository; resolved only when a comment is due. */
  repo: () => string | undefined;
  /** Without one the alert is the stderr line and the journal event. */
  alertIssue: number | undefined;
  stateDir: string;
  journal: Pick<Journal, 'append'>;
  lease: { pid: number; alive: boolean } | null;
  now?: Date;
  afterMs?: number;
  api?: AlertCommentApi;
}

/** Claim the episode, taking over a claim whose process died before it delivered. */
function claim(stateDir: string, episode: string, marker: string): boolean {
  if (claimAlertEpisode(stateDir, BLIND_MARKER_PREFIX, episode)) return true;
  try {
    if (fs.readFileSync(marker, 'utf8') === DELIVERED) return false;
    if (Date.now() - fs.statSync(marker).mtimeMs < ABANDONED_CLAIM_MS) return false;
  } catch {
    return false; // another watcher just released it: the next run decides
  }
  fs.rmSync(marker, { force: true });
  return claimAlertEpisode(stateDir, BLIND_MARKER_PREFIX, episode);
}

export function checkBlindAlert(opts: BlindAlertOptions): BlindAlertOutcome {
  const { stateDir, project, alertIssue } = opts;
  const now = opts.now ?? new Date();
  const recorded = readBlindState(stateDir);
  if (recorded?.status === 'sighted') clearAlertEpisodes(stateDir, BLIND_MARKER_PREFIX);
  // Null too when the blind engine is gone: the stale-lease alert covers that.
  const state = currentBlindState(recorded, opts.lease, now);
  if (state === null) return 'not-blind';

  const blindForMs = now.getTime() - Date.parse(state.since);
  const confirmed = Date.parse(state.checked_at) > Date.parse(state.since);
  const afterMs = (opts.afterMs ?? blindAlertAfterMs()) * (confirmed ? 1 : UNCONFIRMED_FACTOR);
  if (blindForMs < afterMs) return 'below-threshold';

  const commenting = alertIssue !== undefined;
  // The engine's own comment did get out (e.g. its gh failed only on reads).
  if (commenting && alertCommentedSince(stateDir, 'engine-blind', state.since)) {
    return 'already-alerted';
  }
  // A stderr-only run (an operator's shell) must not use up the episode's comment.
  const episode = `${state.since}-${commenting ? 'comment' : 'stderr'}`;
  const marker = alertMarkerPath(stateDir, BLIND_MARKER_PREFIX, episode);
  try {
    if (!claim(stateDir, episode, marker)) return 'already-alerted';
  } catch (err) {
    // Without a marker every cron run would alert again, so only complain here.
    process.stderr.write(
      `⚠ sched alert: ${blindStatusLine(state)}. Not commenting: could not record the alert marker: ${(err as Error).message}\n`
    );
    return 'undelivered';
  }

  // Quoted as code so an `@name` or `#123` in it neither notifies nor links.
  const ghStderr = state.detail ? `\`${state.detail.replace(/`/g, "'")}\`` : 'none';
  const message = `${blindStatusLine(state)}. Blind for ${Math.round(blindForMs / 60_000)} min; last probe ${state.checked_at}. gh stderr: ${ghStderr}. Fix gh for the engine (PATH and login of pid ${state.pid}); it recovers without a restart once gh works.`;
  const notify = createAlertNotifier(project, opts.repo, alertIssue, {
    stateDir,
    now: () => now,
    episode: { key: `engine-blind ${project} ${state.since}`, since: state.since },
    ...(opts.api ? { api: opts.api } : {}),
  });
  if (!notify({ kind: 'engine-blind', message })) {
    fs.rmSync(marker, { force: true });
    return 'undelivered';
  }
  try {
    fs.writeFileSync(marker, DELIVERED, { mode: 0o600 });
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
    process.stderr.write(`⚠ sched alert: could not record the alert: ${(err as Error).message}\n`);
  }
  return 'alerted';
}
