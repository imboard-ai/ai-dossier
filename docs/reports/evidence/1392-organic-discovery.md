# Can developers find a first-use guide?

**Decision for [#1391](https://github.com/imboard-ai/ai-dossier/issues/1391), 22 December 2026.** Keep all five landing pages. Test a direct homepage link for sharing a skill across agents. Before investing in new acquisition channels, establish whether any of these guides already receive relevant search impressions.

## What the site exposes

Local Astro build at `eae97cf`. These tasks are hypotheses in a developer's words. Each linked label is the exact HTML title and each destination is the page's canonical URL. All five pages are present in `sitemap-0.xml`, allowed by `robots.txt` (`User-agent: *`, `Allow: /`) and have no robots meta restriction. This describes static crawlability only. Live responses, crawler access and indexing remain unknown.

| Task | Landing page | Direct link from homepage | Next action in the guide |
| --- | --- | --- | --- |
| Share one skill across Claude Code and Codex | [Share a Claude Code skill with Codex \| AI Dossier](https://ai-dossier.dev/docs/how-to/share-claude-code-skill-with-codex/) | No | Find the registry version, inspect the pinned release and preview it with a dry run before installing. |
| Check a skill before using it | [Verify a signed agent skill before running it \| AI Dossier](https://ai-dossier.dev/docs/how-to/verify-signed-skill/) | Yes | Compare the signing key, then verify the original and see the edited copy rejected without executing the skill. |
| Install a registry skill for Codex | [Install and manage registry skills for Codex \| AI Dossier](https://ai-dossier.dev/docs/how-to/codex-skills/) | Yes | Install with `--for codex` and look for the skill with `$` in Codex. |
| Preview a workflow in Codex | [Run a dossier with Codex \| AI Dossier](https://ai-dossier.dev/docs/how-to/codex-run/) | Yes | Check `codex --version` and preview the local workflow with `--llm codex --dry-run`. |
| Test skill integration in an isolated workspace | [Verify the Codex integration in a disposable workspace \| AI Dossier](https://ai-dossier.dev/docs/how-to/codex-walkthrough/) | No | Build the CLI and run the offline integration test with the stub executable. |

The [README](../../../README.md) links to the sharing and verification guides. The sharing article links onward to verification. Both Codex installation and execution articles link to the disposable walkthrough. The missing homepage shortcuts therefore leave alternate routes.

## What discovery evidence exists?

For **every row**, organic queries, impressions, clicks and site referrals are **unknown**. No authorized observation window or per-guide dataset was supplied. The following dates describe the records checked, with no inference about demand from npm rank or downloads.

| Public record | Window and coverage |
| --- | --- |
| [#985 weekly ledger](https://github.com/imboard-ai/ai-dossier/issues/985#issuecomment-7904441051) | Collected 21 December 2026 at 07:03 UTC. Website traffic explicitly excluded. Rolling 14-day GitHub views and clones unavailable. No guide or query breakdown. |
| [#987 website measurement](https://github.com/imboard-ai/ai-dossier/issues/987#issuecomment-6012534404) | 6 October 2026 decision request about provider, metric and access. No referral series. |
| [#1037 search setup](https://github.com/imboard-ai/ai-dossier/issues/1037#issuecomment-6039334437) | 7 October 2026 update reports Search Console and Bing setup. Impression tracking and sitemap fetch confirmation still open in that update. No page/query export. |

## Gaps in priority order

1. **Unknown search exposure across all five pages.** If the owner authorizes an aggregate export, request the last 28 complete days by page and unbranded query, recording property, dates, suppressed rows and coverage. Keep missing rows unknown. If relevant impressions already exist, investigate click-through before adding pages.
2. **Sharing has no homepage shortcut.** First experiment: add one descriptive link alongside Codex installation. Rebuild and require the homepage to link directly to the sharing canonical path, the sharing article to retain its verification link and all link checks to pass. That tests navigation only. With authorized coverage, compare sharing-page impressions and clicks across equal 28-day windows before and after the change, recording other releases. Without coverage, leave the effect on discovery unknown.
3. **The disposable walkthrough takes an extra hop.** Keep its two contextual entry points for now. It requires a working checkout and serves a narrower task.

## Repeat the audit

From the repository root with website dependencies installed (`npm ci --prefix website`), use Bash. These checks read local output. Inspect article text for next actions and follow contextual links separately. The literal checks assume the audited Astro markup (double quotes and attribute order). Inspect the HTML manually if its format changes, especially before interpreting missing robots directives.

```bash
set -eu
cd website
ASTRO_TELEMETRY_DISABLED=1 npm run build
npm test
npm run check:links
npm run check:canonical
npm run check:discovery
cat dist/robots.txt
for slug in share-claude-code-skill-with-codex verify-signed-skill codex-skills codex-run codex-walkthrough; do
  route="/docs/how-to/$slug/"
  page="dist${route}index.html"
  url="https://ai-dossier.dev$route"
  grep -oE '<title>[^<]+|<meta name="robots"[^>]*>' "$page"
  grep -Fq "<link rel=\"canonical\" href=\"$url\"" "$page"
  grep -Fq "<loc>$url</loc>" dist/sitemap-0.xml
  if grep -Fq -e "href=\"$route\"" -e "href=\"$url\"" dist/index.html; then echo direct; else echo "no direct link found"; fi
done

# Isolate one real route in a tiny fixture without its destination.
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
printf '%s\n' '<a href="/docs/how-to/verify-signed-skill/">Verify first</a>' > "$fixture/index.html"
if node scripts/check-links.mjs "$fixture" > "$fixture/result" 2>&1; then
  echo 'Missing guide went undetected' >&2
  exit 1
fi
grep -F 'broken link /docs/how-to/verify-signed-skill/' "$fixture/result"
```

Observed at the audited revision: 36 website tests passed, 169 HTML files checked, 480 URLs on the canonical host, four discovery files clean. The isolated fixture failed as expected with `/index.html: broken link /docs/how-to/verify-signed-skill/`.
