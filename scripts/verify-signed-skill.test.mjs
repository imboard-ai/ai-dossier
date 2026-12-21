import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('signed skill walkthrough blocks, allows, then rejects the edit', () => {
  const guide = readFileSync(
    new URL('../docs/how-to/verify-signed-skill.md', import.meta.url),
    'utf8'
  );
  const [, script] = guide.match(/```bash\n([\s\S]+?)\n```/);
  const local = (path) => fileURLToPath(new URL(path, import.meta.url));
  const result = spawnSync(
    'bash',
    [
      '-c',
      `
    curl() { cp "$FIXTURE" "$4"; }
    ${script}
  `,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: local('../cli/bin') + delimiter + process.env.PATH,
        FIXTURE: local('../examples/test/hello-world.ds.md'),
      },
    }
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(
    result.stdout,
    /Valid signature but key is not in trusted list.*Recommendation: BLOCK.*hello.ds.md exit 1/s
  );
  assert.match(result.stdout, /Signature VERIFIED.*Recommendation: ALLOW.*hello.ds.md exit 0/s);
  assert.match(result.stdout, /Checksum INVALID.*edited.ds.md exit 1/s);
});
