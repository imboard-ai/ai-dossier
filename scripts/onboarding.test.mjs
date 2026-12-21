import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const guide = read('docs/getting-started/README.md');

test('getting started links and verifies the same signed example', () => {
  const example = 'examples/test/hello-world.ds.md';
  assert.ok(guide.includes(`](../../${example})`));
  assert.ok(
    guide.includes(
      `ai-dossier verify https://raw.githubusercontent.com/imboard-ai/ai-dossier/main/${example}`
    )
  );
  assert.match(read(example), /dossier\.signature:/);
});

test('npm onboarding lists both channels and the CLI Node floor', () => {
  const floor = JSON.parse(read('cli/package.json')).engines.node.replace(/^>=/, '');
  for (const page of [guide, read('website/src/pages/index.astro')]) {
    assert.ok(page.includes(`Node.js ${floor} or newer`));
    assert.match(page, /latest/);
    assert.match(page, /next/);
  }
  assert.doesNotMatch(read('README.md'), /CLI v\d+\.\d+\.\d+/);
});
