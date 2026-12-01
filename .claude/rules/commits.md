# Commits

- Conventional Commits: `type(scope): subject`. Types: feat, fix, docs,
  style, refactor, perf, test, build, ci, chore, revert.
- Subject: imperative, lowercase start, no trailing period, max 72 chars.
- Body: blank line after the subject, wrapped at 72, says what and why.
- Small logical commits; each one builds and keeps tests green.
- No trailers of any kind (no Co-Authored-By, Signed-off-by, session ids).
- Never mention AI, assistants, Claude, chats, prompts or sessions.
- Squash wip/typo/fixup noise before pushing.
- Branches: feat/*, fix/*, chore/* off `dev`; rebase on `dev` and
  fast-forward into it; `dev` fast-forwards into `main` at release.
- Before every push: `git log -p origin/<branch>..HEAD` and check for
  trailers, internal files, secrets and debug leftovers.
