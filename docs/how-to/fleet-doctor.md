# Check fleet readiness

Run the preflight from a Git worktree for the GitHub repository you plan to use.

```bash
ai-dossier doctor --workflow fleet-cycle
ai-dossier doctor --workflow fleet-cycle --base main --json
ai-dossier doctor --workflow fleet-cycle --declare github-read github-publish --json
```

The report shows the path and version of the running CLI. It compares the local
`origin` tracking ref and current `HEAD` against the base SHA read from GitHub.
The default base is GitHub's default branch, or `main` when that metadata is
unavailable. The check uses GitHub.com origins and never fetches a ref.

The GitHub checks use authenticated `gh api` GET requests. A successful issue
query shows read access. A repository push grant is evidence of permission, with
Git transport, credential write scopes, and branch or PR rules still outstanding.
Add `--declare github-read` or `--declare github-publish` to describe an external
connector. The report keeps declarations separate from local observations.

The worktree check uses OS access checks for the current working tree and Git
metadata. Passing those checks is limited evidence because the fleet's actual
destination and sandbox write restrictions can differ.
The executor check distinguishes a Codex binary on `PATH` from credential hints
and authenticated execution. It checks for the presence of credential sources
without reading the credential file. The dependency check looks for the Node.js
version, the project's package manager, the manifests of direct dependencies,
and test setup.
The preflight starts no model, runs no tests, and changes no repository, GitHub,
or user configuration state.

Each check and phase reports `available`, `limited`, `unavailable`, or `unknown`
with a reason. A confirmed missing capability returns exit code `1`. A completed
check with only available, limited, or unknown results returns `0`. Read the
individual results before starting phases that still need verification.
