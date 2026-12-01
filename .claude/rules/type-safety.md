# Type safety and concurrency

- `strict` TypeScript everywhere; `noUncheckedIndexedAccess` on.
- No `any`. Use `unknown` and narrow. No non-null `!` unless the line
  says why it cannot be null.
- Exhaustive `switch` over unions, with a `never` check in `default`.
- Validate every value crossing a trust boundary (HTTP body, WebSocket
  message, MCP input, SQL row shape) before use.
- No shared mutable state across `await` without the machine's op queue
  (`packages/worker/src/queue.ts`); one state-changing op per machine at
  a time.
- Respect Durable Object input/output gates: do not hold a response open
  on a non-storage promise you could have awaited after storage writes.
- Alarm handlers are idempotent: re-running one after a crash or retry
  must not double-apply work.
