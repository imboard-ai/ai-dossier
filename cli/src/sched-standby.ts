/**
 * Standby record (#1302). A supervised `sched start` that finds another engine
 * holding the lease exits 0, and systemd retries it: the unit is a standby that
 * takes over when that engine exits. To systemd this looks the same as a unit
 * whose engine exits for any other reason, so the refused start leaves a record
 * of which run it was.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeAtomic } from '@ai-dossier/sched';

const STANDBY_FILE = 'engine-standby.json';

/**
 * Whether systemd started THIS process. `INVOCATION_ID` alone is inherited by
 * everything a unit spawns; systemd >= 248 also names the process it started.
 */
export function startedBySystemd(env: NodeJS.ProcessEnv, pid: number): boolean {
  return (
    Boolean(env.INVOCATION_ID) &&
    (env.SYSTEMD_EXEC_PID === undefined || env.SYSTEMD_EXEC_PID === String(pid))
  );
}

export interface StandbyRecord {
  /** The refused process — the unit's `ExecMainPID` once it has exited. */
  pid: number;
  /** systemd's `INVOCATION_ID` for that run. */
  invocation_id: string;
  /** The engine that held the lease; null when it was still starting. */
  holder_pid: number | null;
  at: string;
}

export function writeStandbyRecord(stateDir: string, record: StandbyRecord): void {
  try {
    writeAtomic(path.join(stateDir, STANDBY_FILE), `${JSON.stringify(record)}\n`);
  } catch (err) {
    // Advisory, but say why `service status` will call this unit not supervised.
    console.error(
      `⚠ sched: could not record the standby in ${stateDir}: ${(err as Error).message}`
    );
  }
}

export function readStandbyRecord(stateDir: string): StandbyRecord | null {
  try {
    const r = JSON.parse(
      fs.readFileSync(path.join(stateDir, STANDBY_FILE), 'utf8')
    ) as Partial<StandbyRecord> | null;
    return r !== null && typeof r.pid === 'number' && typeof r.invocation_id === 'string'
      ? {
          pid: r.pid,
          invocation_id: r.invocation_id,
          holder_pid: typeof r.holder_pid === 'number' ? r.holder_pid : null,
          at: typeof r.at === 'string' ? r.at : '',
        }
      : null;
  } catch {
    return null;
  }
}
