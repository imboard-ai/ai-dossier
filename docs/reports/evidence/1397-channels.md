# Two guide experiments for owner approval

22 December 2026 · [Owner queue #1037](https://github.com/imboard-ai/ai-dossier/issues/1037) · Drafts only. Nothing submitted.

[The discovery audit](1392-organic-discovery.md) found no guide-level traffic baseline. Check available search evidence first. Prioritize DEV for the sharing task because the homepage lacked that shortcut at audit time. Hold Hacker News for a separate test of whether readers find the verification exercise useful. Neither requires contacting people individually.

## DEV tutorial

Rules checked 22 December 2026. [DEV terms §11](https://dev.to/terms) require substantial, relevant material with rights to share it and prohibit primarily promotional or backlink content. [AI guidance](https://dev.to/guidelines-for-ai-assisted-articles-on-dev) requires disclosure and fact-checking and bars promotion of any business, program or course in AI-assisted articles. Keep the example strictly educational. If the project link would constitute promotion, do not submit. A project contributor can teach the cache failure in a standalone tutorial after reproducing it and adding firsthand observations. Readers following relevant tags such as #cli can discover it in their feed.

### Draft for a contributor to adapt

**Why does the same skill pin work on only one laptop?**

I contribute to Dossier. AI helped draft this example.

You want Claude Code and Codex to use the same instructions. Before installing anything, try this with the Dossier CLI in each environment.

```sh
ai-dossier info imboard-ai/git/today-summary-skill@1.0.3
ai-dossier run imboard-ai/git/today-summary-skill@1.0.3 --dry-run --llm codex
```

Check the version and verification output. A warm cache can retain an older release after the registry moves on. If the clean machine reports VERSION_NOT_FOUND, pause. Check the current listing and review the new source before changing either pin. Dropping the pin on just one machine makes the comparison ambiguous.

Even matching versions can hide a replacement. Compare the signed original's checksum with the reviewed copy on each machine. Stop on a mismatch or an unknown signer. In [Share a Claude Code skill with Codex](https://ai-dossier.dev/docs/how-to/share-claude-code-skill-with-codex/), follow “verification demo” before the install commands. Can you tell an edited file from a missing one?

## Hacker News regular link submission

Rules checked 22 December 2026. [HN guidelines](https://news.ycombinator.com/newsguidelines.html) allow occasional sharing of one's work by genuine participants. Use the original source and title, avoid promotion, never solicit votes or comments, automate posting or use generated text. [Show HN](https://news.ycombinator.com/showhn.html) excludes reading material. Use the regular new submissions feed where curious developers browse technical links. Skip if participation is mainly promotional or the source fails the current rules.

### Owner briefing only — never paste generated material into HN

Draft link target [Verify a signed agent skill before running it](https://ai-dossier.dev/docs/how-to/verify-signed-skill/). The owner must independently check the source and its authorship, take the title directly from the live page and write any discussion personally from scratch.

Example to test before deciding: start at “Check the key first” and run the Bash block. Predict which checks fail before reading “Compare your results”. An unknown signer, a changed instruction and a missing file all return 1. Only the edited copy should say Checksum INVALID. Confirm that trusting the independently checked key changes the unchanged file's result to 0. Match all four messages and codes without running the skill. Five minutes after setup is a target, not a measured result.

## Launch checklist for the owner

- [ ] Approve each venue separately in #1037. Check search coverage, recent duplicate submissions, account eligibility, rights, disclosure and current rules again. Hold any uncertain submission.
- [ ] Open each canonical link live, follow the sharing page's verification demo and reproduce both tasks in a disposable environment. Update stale versions and confirm the key independently.
- [ ] Confirm which aggregate reports are available with permission. Record launch dates and other promotions. Publish manually only after approval. No tracking changes, messages or vote requests.

## Compare the first 14 days after each approved launch

Use 14 full UTC days starting the day after each post. Record days 1–7 and 8–14 separately for each channel and landing page. In #987 compare available aggregate referred visits from dev.to and news.ycombinator.com to the same source and page over the preceding 14 full days. Record missing referrers or unavailable reports as unknown. Use zero only with observed coverage. Other posts, stripped referrals and the extra sharing-page step limit comparisons.

Keep [guided confirmation](../../how-to/measure-first-verification.md) separate in #985. Only voluntary first-success yes answers count there (first three results seen together for the first time). Finishing the challenge requires all four. Without approved observations, completion stays unknown for both channels. Never attribute guided totals to a venue or infer success from visits.

If both weeks exceed their corresponding baseline weeks, consider another task on that channel. If coverage is complete and neither week improves, pause it. For mixed or missing evidence, defer the choice. This tests discovery only.
