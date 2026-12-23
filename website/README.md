# Website

Static site for AI Dossier: landing page, docs and registry browser, built with
[Astro](https://astro.build). It is a standalone project (its own `package-lock.json`), **not** an
npm workspace, so `make build-all`, the publish pipeline and the version-bump check never see it.

> **Part of the ai-dossier ecosystem**: use [`@ai-dossier/cli`](../cli/README.md) to author portable AI-agent skills, [`@ai-dossier/mcp-server`](../mcp-server/README.md) to use them with MCP clients, and the [ai-dossier project](https://github.com/imboard-ai/ai-dossier) for the complete platform.

```bash
cd website
npm ci
npm run dev        # http://localhost:4321
npm run build      # -> dist/
npm test           # unit tests, plus a check that src/ loads no script, style or font from another host
npm run check:links  # after a build: every internal link/anchor in dist/ resolves, and every
                     # GitHub link to a repo file points at a file that exists
```

Needs Node 22.23.4+ (the minimum of Astro 7.5.3, and what CI runs).

`package.json` has one `overrides` entry: svgo 4.1.0, which Astro depends on, still asks for
`css-select` 6 and `css-what` 7, whose advisories are only fixed in later majors. Remove it once svgo
itself requires `css-select` 7 or later.

## Where content comes from

| Page | Source |
|---|---|
| `/docs/**` | The repository's own `../docs/**/*.md`, rendered in place at build time (no copy). `docs/planning/**` and `docs/reports/evidence/**` are skipped. A remark plugin (`src/plugins/remark-docs-links.mjs`) turns relative links between docs into site routes and links to anything else (source files, repo-root files, images) into GitHub URLs. |
| `/registry/**` | The registry API, fetched **at build time** (`src/lib/registry.mjs`): `GET /dossiers`, then each dossier's `.ds.md` header for risk level and signature. The browser never calls the API, so the registry's CORS allowlist needs no change. The registry pages show header values as published; they do not verify signatures. |
| `/case-study/` | Hand-written (`src/pages/case-study.astro`); every figure is sourced on the page. |

Registry freshness equals rebuild cadence. Follow-up (not set up): a Vercel deploy hook triggered by
a daily GitHub Action cron, or on registry publish.

Environment: `REGISTRY_API_URL` (default the production registry), `REGISTRY_OPTIONAL=1` (build with
no registry pages if the API is unreachable; used in PR CI), `SITE_URL` (canonical/sitemap origin;
defaults to `https://ai-dossier.dev`; `npm run check:canonical` fails the build if any page's canonical host differs).

## Vercel settings

| Setting | Value |
|---|---|
| Root Directory | `website` |
| Framework Preset | Astro |
| Install Command | `npm ci` |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Node.js version | taken from `engines.node`, which overrides the project setting; a `>=` range gets Vercel's latest major |
| Include files outside Root Directory | enabled (the default): the build reads `../docs` |

No analytics, cookies or third-party requests. Browser code is never loaded from a CDN: it would be
missing from `package-lock.json`, so `npm audit` would not cover it. Mermaid, for example, is a normal
dependency that Vite bundles; only docs pages with a diagram download it.

Images in `../docs` are not checked. There are none today, and adding one would break the rule: a relative
image is rewritten to `raw.githubusercontent.com`.

## Design system

Tokens (colors, type scale, radii) live in `src/styles/global.css`: dark-first, light via `prefers-color-scheme`, one accent. Fonts are self-hosted in `public/fonts/` (Inter and JetBrains Mono variable, latin subset from `@fontsource-variable/*`, SIL OFL, licenses alongside); the site loads nothing from third-party origins.
