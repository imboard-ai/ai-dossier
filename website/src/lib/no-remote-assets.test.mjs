import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url));

// Scripts, styles and fonts fetched from another host: they are in no lockfile, so `npm audit`
// never sees them (#1423), and they break the README's "no third-party requests".
const REMOTE_ASSET = [
  /\b(?:import|from)\s*\(?\s*(?:\/\*[\s\S]*?\*\/\s*)*['"`](?:https?:)?\/\//,
  // An asset URL in any other string: a constant passed to import(), script.src = ..., new Worker(...)
  /['"`](?:https?:)?\/\/[^'"`\s]+?(?:\.(?:m?js|css|woff2?|ttf|otf)\b|\/\+esm)[^'"`\s]*['"`]/i,
  /<script\b[^>]*\bsrc=\{?['"`](?:https?:)?\/\//i,
  /<link\b(?=[^>]*\brel=['"](?:stylesheet|(?:module)?preload)['"])[^>]*\bhref=\{?['"`](?:https?:)?\/\//i,
  /(?:@import\s+|\burl\(\s*)['"]?(?:https?:)?\/\//,
];
const findRemoteAsset = (text) => REMOTE_ASSET.map((re) => text.match(re)?.[0]).find(Boolean);

test('detects remote scripts, styles and fonts, but not links', () => {
  for (const remote of [
    "import('https://cdn.example/x.mjs' as string)",
    "import x from 'https://cdn.example/x.mjs'",
    "import(/* @vite-ignore */ 'https://cdn.example/x')",
    "const URL_X = 'https://cdn.example/npm/x@1/+esm'; import(URL_X)",
    "script.src = 'https://cdn.example/x.js'",
    '<script is:inline src="https://cdn.example/x.js">',
    '<link rel="stylesheet" href="//cdn.example/x.css">',
    '@import "https://cdn.example/x.css";',
    'src: url(https://cdn.example/x.woff2)',
  ])
    assert.ok(findRemoteAsset(remote), remote);
  for (const fine of [
    "import('mermaid')",
    '<a href="https://example.com">',
    '<link rel="canonical" href="https://example.com">',
    "url('/fonts/x.woff2')",
    "new URL('https://example.com')",
  ])
    assert.equal(findRemoteAsset(fine), undefined, fine);
});

test('src/ loads no script, style or font from another host', () => {
  const found = readdirSync(SRC, { recursive: true })
    .filter((f) => /\.(astro|css|ts|js|mjs)$/.test(f) && !/\.test\.\w+$/.test(f))
    .map((f) => [f, findRemoteAsset(readFileSync(join(SRC, f), 'utf8'))])
    .filter(([, hit]) => hit);
  assert.deepEqual(found, []);
});
