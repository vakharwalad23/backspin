# Architecture

## Components

    clients (web UI / CLI / MCP / REST)
          |
    Worker: router, auth, static assets, MCP endpoint
          |
    Machine Durable Object (one per machine, SQLite-backed)
      - unkernel kernel (jit off), Alpine guest
      - disks: distro image (read-only) + data disk (chunked, in SQLite)
      - checkpoint engine from packages/core
          |
    R2: base image, shared chunks for branch/share/diff transfers

`packages/core` holds everything that does not depend on Cloudflare:
chunking, manifests, checkpoint and restore orchestration, GC and
retention, behind storage interfaces, so the same engine runs on Node with
a local SQLite file and a filesystem chunk store.
