# Clean code

- No dead code, commented-out code, stray `console.log`, unused exports
  or placeholder files.
- No TODO/FIXME without the reason and the trigger that would resolve it.
- No speculative options or abstractions: one implementation means no
  interface, unless it is a storage/runtime boundary (modular-code.md).
- Prefer the platform and the standard library over a new dependency.
- Names say what a thing is; units go in names (`ms`, `bytes`).
