import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkStaleLeaseAlert, Journal, SchedStore } from '@ai-dossier/sched';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AlertCommentApi, createAlertNotifier } from '../sched-alert';
import { BLIND_STATE_FILE, createBlindMonitor, type GhProbeResult } from '../sched-blind';
import {
  ABANDONED_CLAIM_MS,
  BLIND_ALERT_AFTER_MS,
  type BlindAlertOptions,
  blindAlertAfterMs,
  checkBlindAlert,
  UNCONFIRMED_FACTOR,
} from '../sched-blind-alert';

const MIN = 60_000;
const ENGINE_PID = 4242;
const UNAUTH: GhProbeResult = {
  ok: false,
  reason: 'gh-unauthenticated',
  ghPath: '/usr/bin/gh',
  stderrTail: 'please run: gh auth login',
};
const SIGHTED: GhProbeResult = { ok: true, ghPath: '/usr/bin/gh' };

describe('engine-blind alert from outside the engine (#1306)', () => {
  let home: string;
  let dir: string;
  let store: SchedStore;
  let clock: number;
  let journal: Journal;
  let probe: GhProbeResult;
  let created: string[];
  let updated: string[];
  let watcherGhWorks: boolean;
  let stderr: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-blind-alert-'));
    store = new SchedStore(path.join(home, 'state'));
    dir = store.dir;
    fs.mkdirSync(dir, { recursive: true });
    clock = Date.parse('2026-12-14T10:00:00Z');
    journal = new Journal(dir);
    created = [];
    updated = [];
    watcherGhWorks = true;
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => {
      stderr.push(String(s));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const now = () => new Date(clock);
  const api: AlertCommentApi = {
    create: (_repo, _issue, body) => {
      if (!watcherGhWorks) throw new Error('gh: not logged in');
      created.push(body);
      return 1000 + created.length;
    },
    update: (_repo, _id, body) => {
      updated.push(body);
      return true;
    },
    find: (_repo, _issue, _since, text) => {
      const i = created.findIndex((body) => body.includes(text));
      return i === -1 ? null : 1001 + i;
    },
  };
  /** The engine's side: the real monitor, whose own comments never get out unless `engineApi` is given. */
  const engineProbe = async (result: GhProbeResult, engineApi?: AlertCommentApi) => {
    probe = result;
    await createBlindMonitor({
      stateDir: dir,
      journal,
      probe: async () => probe,
      notify: createAlertNotifier('p', 'o/r', engineApi ? 945 : undefined, {
        stateDir: dir,
        now,
        ...(engineApi ? { api: engineApi } : {}),
      }),
      now,
      recheckMs: 1,
      pid: ENGINE_PID,
    }).afterTick('');
  };
  const watch = (over: Partial<BlindAlertOptions> = {}) =>
    checkBlindAlert({
      project: 'acme-widget',
      repo: () => 'acme/widget',
      alertIssue: 945,
      stateDir: dir,
      journal,
      lease: { pid: ENGINE_PID, alive: true },
      now: now(),
      api,
      ...over,
    });
  /** Blind at the onset and confirmed by a recheck — what a live engine records. */
  const goBlind = async (engineApi?: AlertCommentApi) => {
    await engineProbe(UNAUTH, engineApi);
    clock += 10 * MIN;
    await engineProbe(UNAUTH, engineApi);
    clock -= 10 * MIN;
  };
  const alertEvents = () => journal.read().filter((e) => e.event === 'engine-blind-alert');

  it('blind past the threshold: exactly one comment, and none per later run while it stays blind', async () => {
    await goBlind();
    expect(watch()).toBe('below-threshold');
    clock += BLIND_ALERT_AFTER_MS - 1;
    expect(watch()).toBe('below-threshold');
    expect(created).toHaveLength(0);

    clock += 1;
    expect(watch()).toBe('alerted');
    // 3.5 days of a 5-minute cron, with the engine's rechecks in between.
    for (let i = 0; i < 1008; i++) {
      clock += 5 * MIN;
      if (i % 2 === 0) await engineProbe(UNAUTH);
      expect(watch()).toBe('already-alerted');
    }
    expect(created).toHaveLength(1);
    expect(updated).toHaveLength(0);
    expect(created[0]).toContain('sched alert (engine-blind)');
    expect(created[0]).toContain('ENGINE BLIND: gh unauthenticated');
    expect(created[0]).toContain('Blind for 30 min');
    expect(created[0]).toContain('please run: gh auth login');
    expect(alertEvents()).toHaveLength(1);
    expect(alertEvents()[0]).toMatchObject({ pid: ENGINE_PID, reason: 'gh-unauthenticated' });
  });

  it('engine-sighted clears the condition; a later episode alerts again with a NEW comment, even within the hour', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');

    clock += MIN;
    await engineProbe(SIGHTED);
    expect(watch()).toBe('not-blind');
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('.blind-alerted-'))).toEqual([]);

    clock += MIN;
    await goBlind();
    expect(watch()).toBe('below-threshold');
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');
    expect(watch()).toBe('already-alerted');
    expect(created).toHaveLength(2);
    expect(updated).toHaveLength(0);
  });

  it('a recovery no watcher run saw still separates the two episodes', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    watch();
    clock += MIN;
    await engineProbe(SIGHTED);
    clock += MIN;
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');
    expect(created).toHaveLength(2);
  });

  it('the stale-lease check, which clears its own markers for a live engine, does not re-arm this alert', async () => {
    vi.spyOn(store, 'engineLeaseStatus').mockReturnValue({
      pid: ENGINE_PID,
      alive: true,
      updated_at: now().toISOString(),
    } as ReturnType<SchedStore['engineLeaseStatus']>);
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');
    expect(
      checkStaleLeaseAlert(store, journal, () => {}, now(), {
        hungAfterMs: 2 * BLIND_ALERT_AFTER_MS,
      })
    ).toBe('alive');
    expect(watch()).toBe('already-alerted');
    expect(created).toHaveLength(1);
  });

  it('a comment that could not be posted is retried until one gets out', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    watcherGhWorks = false;
    expect(watch()).toBe('undelivered');
    expect(watch()).toBe('undelivered');
    expect(alertEvents()).toHaveLength(0);
    watcherGhWorks = true;
    expect(watch()).toBe('alerted');
    expect(watch()).toBe('already-alerted');
    expect(created).toHaveLength(1);
  });

  it("does not repeat the engine's own comment when that one did get out", async () => {
    await goBlind(api);
    expect(created).toHaveLength(1);
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('already-alerted');
    clock += 3 * 60 * MIN;
    expect(watch()).toBe('already-alerted');
    expect(created).toHaveLength(1);
  });

  it('a POST that GitHub accepted but gh reported as failed is found by the retry, not repeated', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    const flaky: AlertCommentApi = {
      ...api,
      create: (...args) => {
        api.create(...args);
        throw new Error('ETIMEDOUT');
      },
    };
    expect(watch({ api: flaky })).toBe('undelivered');
    expect(watch({ api: flaky })).toBe('alerted');
    expect(watch({ api: flaky })).toBe('already-alerted');
    expect(created).toHaveLength(1);
  });

  it('a watcher killed between claiming and posting does not lose the alert', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    const marker = path.join(dir, '.blind-alerted-2026-12-14T10_00_00.000Z-comment');
    fs.writeFileSync(marker, ''); // claimed, never delivered
    expect(watch()).toBe('already-alerted'); // could still be running
    const old = new Date(Date.now() - ABANDONED_CLAIM_MS - MIN);
    fs.utimesSync(marker, old, old);
    expect(watch()).toBe('alerted');
    fs.utimesSync(marker, old, old); // delivered: age no longer matters
    fs.rmSync(path.join(dir, '.alert-comments.json'));
    expect(watch()).toBe('already-alerted');
    expect(created).toHaveLength(1);
  });

  it('an engine restarted while still blind does not repeat the watcher’s comment', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');
    for (let pid = 1; pid <= 3; pid++) {
      clock += 61 * MIN;
      await createBlindMonitor({
        stateDir: dir,
        journal,
        probe: async () => UNAUTH,
        notify: createAlertNotifier('acme-widget', 'acme/widget', 945, { stateDir: dir, now, api }),
        now,
        pid,
      }).preflight();
    }
    expect(created).toHaveLength(1);
    expect(updated).toHaveLength(0);
  });

  it('one unconfirmed probe before a long tick waits longer, but not forever', async () => {
    await engineProbe(UNAUTH);
    clock += UNCONFIRMED_FACTOR * BLIND_ALERT_AFTER_MS - 1;
    expect(watch()).toBe('below-threshold');
    clock += 1;
    expect(watch()).toBe('alerted');
  });

  it('quotes gh stderr as code, so a name or number in it neither notifies nor links', async () => {
    const noisy: GhProbeResult = { ...UNAUTH, stderrTail: 'run `gh auth login` @octocat #12' };
    await engineProbe(noisy);
    clock += UNCONFIRMED_FACTOR * BLIND_ALERT_AFTER_MS;
    expect(watch()).toBe('alerted');
    expect(created[0]).toContain("`run 'gh auth login' @octocat #12`");
  });

  it('a blind record without a usable onset is ignored', () => {
    fs.writeFileSync(path.join(dir, BLIND_STATE_FILE), '{"status":"blind","pid":4242}');
    expect(watch()).toBe('not-blind');
  });

  it('a run without an alert issue warns once on stderr and leaves the comment for the cron run', async () => {
    await goBlind();
    clock += BLIND_ALERT_AFTER_MS;
    stderr = [];
    expect(watch({ alertIssue: undefined })).toBe('alerted');
    expect(watch({ alertIssue: undefined })).toBe('already-alerted');
    expect(stderr.join('')).toContain('engine-blind');
    expect(created).toHaveLength(0);
    expect(watch()).toBe('alerted');
    expect(created).toHaveLength(1);
  });

  it("a blind engine that is gone is the stale-lease alert's business", async () => {
    await engineProbe(UNAUTH);
    clock += 24 * 60 * MIN;
    expect(watch({ lease: { pid: ENGINE_PID, alive: false } })).toBe('not-blind');
    expect(created).toHaveLength(0);
  });

  // root ignores directory permissions
  it.skipIf(process.getuid?.() === 0)(
    'never comments when it cannot remember the episode (one comment per cron run otherwise)',
    async () => {
      await goBlind();
      clock += BLIND_ALERT_AFTER_MS;
      fs.chmodSync(dir, 0o500);
      try {
        expect(watch()).toBe('undelivered');
      } finally {
        fs.chmodSync(dir, 0o700);
      }
      expect(created).toHaveLength(0);
      expect(stderr.join('')).toContain('could not record the alert marker');
    }
  );

  it('the threshold override accepts a positive integer only', () => {
    expect(blindAlertAfterMs({})).toBe(BLIND_ALERT_AFTER_MS);
    expect(blindAlertAfterMs({ DOSSIER_SCHED_BLIND_ALERT_AFTER_MS: '5000' })).toBe(5000);
    for (const bad of ['0', '-1', 'x', '1.5', '']) {
      expect(blindAlertAfterMs({ DOSSIER_SCHED_BLIND_ALERT_AFTER_MS: bad })).toBe(
        BLIND_ALERT_AFTER_MS
      );
    }
  });
});
