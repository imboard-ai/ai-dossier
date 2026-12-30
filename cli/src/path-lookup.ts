import { execFileSync } from 'node:child_process';

/**
 * Whether a command is on PATH. Windows has no `which`, so it uses `where`;
 * without that, every lookup there failed even with the agent installed.
 */
export function isOnPath(bin: string): boolean {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
