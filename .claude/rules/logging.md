# Logging

- Structured JSON, one object per line, via `log()` from
  `@backspin/core/log`; never bare `console.log`.
- Every line carries `trace` (request/trace id), `event`, and where known
  `machine`, `project`, `checkpoint`.
- The Worker creates the trace id (or accepts `x-trace-id`), passes it to
  the Durable Object in the `x-trace-id` header, and the DO passes it into
  core calls.
- Log every state change for audit: machine create/delete, boot, restore,
  checkpoint, rewind, branch, share, GC, retention, auth failure.
- Never log secrets, API keys, tokens, share secrets, or guest data
  (terminal bytes, exec stdin/stdout, file contents).
