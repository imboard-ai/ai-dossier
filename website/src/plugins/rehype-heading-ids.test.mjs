import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehypeHeadingIds, unified } from '@astrojs/markdown-remark';
import rehypeStableHeadingIds from './rehype-heading-ids.mjs';

const render = async (markdown) => {
  const processor = unified({ rehypePlugins: [rehypeHeadingIds, rehypeStableHeadingIds] });
  const renderer = await processor.createRenderer({ syntaxHighlight: false });
  return renderer.render(markdown);
};

test('a heading ending in a symbol keeps its anchor without a trailing hyphen', async () => {
  const { code, metadata } = await render('## What works well ✅\n\n### `<Picture />`\n');
  assert.match(code, /<h2 id="what-works-well">/);
  assert.match(code, /<h3 id="picture">/);
  assert.deepEqual(
    metadata.headings.map((h) => h.slug),
    ['what-works-well', 'picture']
  );
});

test('other anchors are left alone, including repeated headings', async () => {
  const { metadata } = await render('## Set up\n\n## Set up\n\n## A - B\n');
  assert.deepEqual(
    metadata.headings.map((h) => h.slug),
    ['set-up', 'set-up-1', 'a---b']
  );
});
