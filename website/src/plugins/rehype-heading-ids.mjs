// Rehype plugin: keeps the heading anchors this site has always published. Since Astro 6, a
// heading that ends in a symbol ("Setup ✅") gets a trailing hyphen in its id (`setup-`), which
// would break existing deep links. Runs right after `rehypeHeadingIds`, which assigns the ids and
// records them in `file.data.astro.headings` (the table of contents); both are updated here.
import { visit } from 'unist-util-visit';

const trim = (id) => (id.endsWith('-') ? id.slice(0, -1) : id);

export default function rehypeStableHeadingIds() {
  return (tree, file) => {
    visit(tree, 'element', (node) => {
      if (/^h[1-6]$/.test(node.tagName) && typeof node.properties?.id === 'string') {
        node.properties.id = trim(node.properties.id);
      }
    });
    for (const heading of file.data.astro?.headings ?? []) heading.slug = trim(heading.slug);
  };
}
