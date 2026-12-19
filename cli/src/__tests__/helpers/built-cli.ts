import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';

const CLI_SRC = path.resolve(import.meta.dirname, '../..');
/** The built CLI, which the real-process tests load in their child processes. */
export const CLI_DIST = path.resolve(CLI_SRC, '../dist');
const SCHED = path.resolve(CLI_SRC, '../../packages/sched');

/** Built modules those tests depend on, with their sources. */
const BUILT: Array<[dist: string, src: string, names: string[]]> = [
  [
    CLI_DIST,
    CLI_SRC,
    [
      'engine-stop-control',
      'cap-envelope',
      'cap-run-tracked',
      'sched-tick-runner',
      'gate-checkpoint',
      'gate-identity',
    ],
  ],
  [path.join(SCHED, 'dist'), path.join(SCHED, 'src'), ['in-flight']],
];

/** Fail loudly rather than run stale code: a green run against an old build proves nothing. */
export function expectBuiltCliFresh(): void {
  for (const [dist, source, names] of BUILT) {
    for (const name of names) {
      const built = path.join(dist, `${name}.js`);
      expect(fs.existsSync(built), `missing ${built} — run \`make build-all\``).toBe(true);
      const src = path.join(source, `${name}.ts`);
      expect(
        fs.statSync(built).mtimeMs,
        `${built} is older than ${src} — run \`make build-all\``
      ).toBeGreaterThanOrEqual(fs.statSync(src).mtimeMs);
    }
  }
}
