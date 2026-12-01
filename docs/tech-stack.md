# Tech stack

| Dependency | Version | Why | What breaks if it changes |
| --- | --- | --- | --- |
| TypeScript | 7.0.2 | strict typing across all packages | typecheck only; no emitted runtime code depends on it |
| pnpm | 10.33.0 | workspaces | install and scripts |
| Node | >= 24 | CLI runtime, `node:sqlite` for the Node adapter | Node adapter and CLI |
