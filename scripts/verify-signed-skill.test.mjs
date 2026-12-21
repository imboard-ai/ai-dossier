import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';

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
    curl() {
      case "$2" in
        https://raw.githubusercontent.com/imboard-ai/ai-dossier/7cb945e846d2003182b642841515ac6fa461c08e/examples/test/hello-world.ds.md)
          cp "$FIXTURE" "$4" ;;
        https://dossier-registry.vercel.app/api/v1/dossiers/imboard-ai/git/fleet-cycle/content)
          echo '  dossier.signature: {"public_key":"m97FPrnq/zKlQArLvJl3bTZCUMWWpp/d0UJ/OfUKZeE="}' > "$4" ;;
        *) return 1 ;;
      esac
    }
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
}, 30000);
