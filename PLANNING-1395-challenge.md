# Signed skill challenge
## Problem
Two-minute claims have no measured baseline. A generic verification failure could be mistaken for successful detection.
## Acceptance Criteria
- [ ] Give newcomers one clear start, prerequisites, expected messages, a safe exit and an optional next step. Explain what verification proves and when the agent actually runs. No sign-in or tracking for the verification exercise.
- [ ] Link a separate useful task from the starter collection with explicit permissions and expected output. Treat five minutes as a target. Record setup time separately and avoid promising an unmeasured duration.
- [ ] Test on a clean disposable environment. Verify original, tampered and missing-file outcomes, persistent settings unchanged, and working README and built-site paths on desktop and narrow screens.
## Approach
Keep the pinned demo, add a missing-file control and point to the separate daily summary.
## Reachability Evidence
README and homepage link directly to the guide. Source contains the duration claim. No production access.
## Predicted Files
- README.md
- website/src/pages/index.astro
- docs/how-to/verify-signed-skill.md
- scripts/verify-signed-skill.test.mjs
## Reusable Code
Reuse the fixture, CLI and starter guide.
## Risk Areas
Trust must expire on exit. No matching homepage or demo trap found.
## Test Scope
Check messages and settings with temporary HOME, build site and follow links in Chromium.
## Open Questions
None.
## Visual Review
true
## Base Branch
main
