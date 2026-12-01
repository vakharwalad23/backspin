# Docs

- Allowed docs: `README.md`, `AGENTS.md` (main agent instructions),
  `CLAUDE.md` (points to AGENTS.md only), and exactly four files in
  `docs/`: `architecture.md`, `tech-stack.md`, `connections.md`,
  `observability.md`. No other markdown files.
- Update the affected doc in the same commit as the change.
- Docs describe the current state, not history; date every measurement.
- Internal notes, plans and benchmark output stay local (`.local/`,
  excluded via `.git/info/exclude`) and are never committed.
