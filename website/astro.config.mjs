import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';
import { isInternalDocUrl } from './src/lib/docs-links.mjs';
import { docsPageLastmod } from './src/lib/lastmod.mjs';
import remarkDocsLinks from './src/plugins/remark-docs-links.mjs';
import remarkMermaid from './src/plugins/remark-mermaid.mjs';

// SITE_URL is the single source for canonical, og:url, sitemap and robots.txt. Deliberately
// not derived from VERCEL_PROJECT_PRODUCTION_URL (a different alias than the public site).
export const DEFAULT_SITE_URL = 'https://ai-dossier.dev';
const site = process.env.SITE_URL || DEFAULT_SITE_URL;

export default defineConfig({
  site,
  output: 'static',
  trailingSlash: 'always',
  // Alias: /brand is where people look for logos; the page lives at /logo-showcase.
  redirects: { '/brand': '/logo-showcase/' },
  integrations: [
    // Keep internal notes and the noindex feedback preview out of search.
    sitemap({
      filter: (page) => {
        const { pathname } = new URL(page);
        return pathname !== '/challenge-feedback/' && !isInternalDocUrl(pathname);
      },
      // lastmod from the git history of the markdown behind each docs page; other pages omit it
      // rather than claim every deploy changed them.
      serialize(item) {
        const lastmod = docsPageLastmod(new URL(item.url).pathname);
        return lastmod ? { ...item, lastmod } : item;
      },
    }),
  ],
  markdown: {
    remarkPlugins: [remarkDocsLinks, remarkMermaid],
    shikiConfig: { themes: { light: 'github-light', dark: 'github-dark-default' } },
  },
});
