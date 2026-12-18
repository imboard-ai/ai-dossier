/**
 * Stop the engine that holds a project's lease (#1302, `service install
 * --takeover`). It signals exactly one pid, read from the lease, and only on
 * POSITIVE identity: anything that cannot be confirmed is refused. Never
 * SIGKILL — an engine that does not exit is reported, not forced.
 */

import * as fs from 'node:fs';
import {
  defaultExec,
  type EngineLeaseStatus,
  procStatFields,
  resolveProjectSlug,
  sanitizeSlug,
} from '@ai-dossier/sched';

/**
 * How long a SIGTERMed engine may take to exit. Engines before sched 0.75.0
 * gave up on a wedged tick only after 120 s, so this outlasts them too.
 */
export const TAKEOVER_STOP_TIMEOUT_MS = 130_000;

/** Process access, injectable so tests never signal a process they did not start. */
export interface ProcessOps {
  /** Start time and state of a live pid; null when gone or not exposed (no /proc). */
  stat: (pid: number) => { start: number; state: string } | null;
  argv: (pid: number) => string[] | null;
  /** The project an engine started in that process's cwd would resolve to. */
  cwdProject: (pid: number) => string | null;
  /** Throws like `process.kill`. */
  terminate: (pid: number) => void;
}

export const realProcessOps: ProcessOps = {
  stat: (pid) => {
    const fields = procStatFields(pid);
    const start = Number.parseInt(fields?.[19] ?? '', 10);
    return fields && Number.isInteger(start) ? { start, state: fields[0] } : null;
  },
  argv: (pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1);
    } catch {
      return null;
    }
  },
  cwdProject: (pid) => {
    try {
      return resolveProjectSlug(defaultExec, fs.readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      return null;
    }
  },
  terminate: (pid) => {
    process.kill(pid, 'SIGTERM');
  },
};

export type LeaseHolder = Pick<EngineLeaseStatus, 'pid' | 'pid_start'>;

/** The recorded process still exists (a zombie has already exited). */
function isRunning(holder: LeaseHolder, ops: ProcessOps): boolean {
  const stat = ops.stat(holder.pid);
  return stat !== null && stat.start === holder.pid_start && stat.state !== 'Z';
}

/** Why `holder` may NOT be signalled; null when it is confirmed to be `project`'s engine. */
export function refuseHolder(
  holder: LeaseHolder,
  project: string,
  ops: ProcessOps = realProcessOps
): string | null {
  const { pid } = holder;
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid)
    return `pid ${pid} is not an engine`;
  if (holder.pid_start === null) {
    return `the lease records no start time for pid ${pid}, so it cannot be told apart from a reused pid`;
  }
  const stat = ops.stat(pid);
  if (stat === null) return `pid ${pid} cannot be inspected`;
  if (stat.start !== holder.pid_start) {
    return `pid ${pid} was reused: it is not the process that took the lease`;
  }
  const argv = ops.argv(pid) ?? [];
  const at = argv.findIndex((arg, i) => arg === 'sched' && argv[i + 1] === 'start');
  if (at === -1) return `pid ${pid} is not a \`sched start\` process`;
  // Commander: the last --project wins; without one the engine resolved its cwd.
  let owner: string | null | undefined;
  for (let i = at + 2; i < argv.length; i++) {
    if (argv[i] === '--project') owner = argv[i + 1];
    else if (argv[i].startsWith('--project=')) owner = argv[i].slice('--project='.length);
  }
  if (owner === undefined) owner = ops.cwdProject(pid);
  if (!owner || sanitizeSlug(owner) !== sanitizeSlug(project)) {
    return `pid ${pid} runs the engine of ${owner ? `project '${owner}'` : 'an unknown project'}, not '${project}'`;
  }
  // Last, because resolving a cwd's project can take minutes (`gh`): the pid
  // must still be the process everything above was read from.
  if (!isRunning(holder, ops)) return `pid ${pid} exited while it was being checked`;
  return null;
}

export type StopOutcome = { stopped: true } | { stopped: false; reason: string };

/** SIGTERM the confirmed holder and wait for it to exit. */
export async function stopHolder(
  holder: LeaseHolder,
  project: string,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> },
  ops: ProcessOps = realProcessOps,
  beforeSignal: (pid: number) => void = () => {}
): Promise<StopOutcome> {
  // Checked here, right before the signal, whatever the caller checked earlier.
  const refusal = refuseHolder(holder, project, ops);
  if (refusal !== null) {
    // It exited on its own since the caller looked: nothing to stop.
    if (holder.pid_start !== null && !isRunning(holder, ops)) return { stopped: true };
    return { stopped: false, reason: refusal };
  }
  beforeSignal(holder.pid);
  try {
    ops.terminate(holder.pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return { stopped: true };
    return {
      stopped: false,
      reason: `could not signal pid ${holder.pid}: ${(err as Error).message}`,
    };
  }
  const deadline = clock.now() + TAKEOVER_STOP_TIMEOUT_MS;
  while (isRunning(holder, ops)) {
    if (clock.now() >= deadline) {
      return {
        stopped: false,
        // The engine treats a second SIGTERM as "exit now" (`signal-repeat`).
        reason:
          `pid ${holder.pid} did not exit within ${TAKEOVER_STOP_TIMEOUT_MS / 1000}s of SIGTERM; ` +
          're-running --takeover signals it again, which makes it exit at once',
      };
    }
    await clock.sleep(250);
  }
  return { stopped: true };
}
