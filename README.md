# backspin

Time travel for running Linux machines on Cloudflare.

backspin boots real Linux machines ([unkernel](https://unkernel.dev):
Linux compiled to WebAssembly, running unmodified aarch64 Alpine) inside
Cloudflare Durable Objects and records a continuous, deduplicated history
of each machine. From any moment you can:

- rewind a running machine to a checkpoint or a timestamp,
- branch a new machine (the original keeps running),
- diff two moments (which files changed),
- share a frozen moment as a link that opens a read-only fork,
- run long jobs that survive Durable Object eviction.

Status: under construction. See [AGENTS.md](AGENTS.md) for the layout and
commands.

## License

MIT for backspin's own code. unkernel's SDK is MIT; its kernel
(`unkernel.wasm`) is GPL-2.0, see Credits once the Worker ships it.
