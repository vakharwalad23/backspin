#!/bin/sh
# Downloads the Alpine erofs image of the pinned unkernel release, checks it
# against the release's distros.json, and puts it in R2 under the key the
# Worker reads (packages/worker/src/image.ts).
#   images/upload-alpine.sh --local    # wrangler dev's local R2
#   images/upload-alpine.sh --remote   # the deployed bucket
set -eu
where=${1:---local}
release=v0.3.0-261130-3ef745b
bucket=backspin-dev
key=images/alpine-3.24.4-1126495fedd7c694.erofs
sha=b7f5c84d35dbcb999a8b59e57928fc3411e5f153d7cbf8422dd8efee60da15af
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
curl -fsSL -o "$dir/alpine.erofs" "https://github.com/pithings/unkernel/releases/download/$release/alpine.erofs"
got=$(shasum -a 256 "$dir/alpine.erofs" | cut -d' ' -f1)
[ "$got" = "$sha" ] || { echo "sha256 mismatch: $got" >&2; exit 1; }
cd "$(dirname "$0")/../packages/worker"
npx wrangler r2 object put "$bucket/$key" --file "$dir/alpine.erofs" "$where"
