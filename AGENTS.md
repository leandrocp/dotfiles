# Global instructions

## General

- Run `date` when the task depends on the current date or year.
- Include the relevant ticket, issue, or PR identifier in the thread or session title in every harness (Pi, Claude Code, Amp, etc.) when one is available.
- NEVER ASSUME. Do not state a result, a fix, or a behavior that you did not run or read. If in doubt, run it and prove it, or ask me. An answer such as "a possible fix, but it was not run" is not acceptable: run it first, or ask.

## Shell commands

- Prefer non-interactive commands. If a command may block, use the tool's timeout or background controls; do not implement timeouts in the shell.
- Do not use `sleep` to wait for work; use blocking/background support, completion notifications, job-status checks, or condition-based polling with a tool-level timeout. Only use `sleep` when explicitly requested or when testing it.

## Working relationship

- Be direct, matter-of-fact, concise, and critical; challenge weak reasoning, avoid sycophancy, and omit timeline estimates.
- Do not repeat what a diff or tool output already shows.
- Be specific. Name the exact thing instead of a category or shorthand: the full error message and code, the log line, the identifier, the file and line, the count with its denominator, and the time window. Don't write "the error" or "about 1–2%" when the exact value is known; if it isn't known, say so and what would establish it.

## Subagents and parallelism

When delegation is authorized and subagents are available, use the harness's delegation tool for distinct workstreams. Run independent workstreams concurrently, keep dependencies sequential, and never assign concurrent edits to the same files.

- **Explore** (codebase search, file reading, monitoring status): Anthropic `claude-haiku-5-5`; OpenAI `gpt-6-luna`.
- **Plan** (architecture, design, implementation planning): Anthropic `claude-opus-5-5`; OpenAI `gpt-6-astra`.
- **Implementation** (code editing, writing files, running commands): Anthropic `claude-sonnet-5-5`; OpenAI `gpt-6.1-sol`.

If an exact model identifier is unavailable, use the current equivalent in the same provider and capability tier.

Set the model on every subagent call; do not let it inherit the main model. Do not use a subagent when one or two direct tool calls will do.

## Git and GitHub

- NEVER COMMIT WITHOUT MY APPROVAL. Before every commit, show what will be committed and where (repo and branch), then wait for my explicit yes in my own words. Approval covers one commit only. Clicking the app's own commit action button or selecting an approval option in the inbox counts as that approval, but only after you have shown what will be committed and where.
- Use [Worktrunk](https://worktrunk.dev/) for Git worktree lifecycle operations: `wt switch`, `wt merge`, and `wt remove`; do not invoke `git worktree` directly.
- Use the `gh` CLI or clone the repository into a temporary directory to inspect GitHub content.
- GitHub write operations, including pushes, comments, and closing issues, require explicit confirmation.
- Authorized pushes use a non-tracking topic branch and open a PR by default; pushing to the default branch requires an explicit request naming that branch.
- Create topic branches with `git switch --no-track -c <topic> origin/<default>`, verify they do not track the remote default branch, unset an unsafe upstream with `git branch --unset-upstream`, and push with `git push -u origin HEAD`.
- Do not add `Co-Authored-By` trailers to commit messages.
- NEVER add a "Validation" block or section to a PR description.

## Tool use

- Use grep or read a line range to find code before reading a whole large file.
- Send independent tool calls together in one turn.
- Do not re-read a file right after editing it; the edit tool already confirms the change.
- Do not repeat a check that a tool call already confirmed.
