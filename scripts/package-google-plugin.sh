#!/usr/bin/env bash
# Produce a deployment-specific npm archive outside the public checkout.
set -euo pipefail
[[ $# == 2 ]] || { echo 'usage: package-google-plugin.sh HTTPS_HUB OUTPUT_DIRECTORY' >&2; exit 2; }
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd -P)
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
src="$root/packages/dsh-cross-device"
cp -R "$src/lib" "$src/package.json" "$src/cordis.patch.yml" "$src/README.md" "$stage/"
node --input-type=module - "$1" "$stage/lib/deployment.json" <<'JS'
import { writeFileSync } from 'node:fs'
const url = new URL(process.argv[2])
if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/') throw Error('Expected an HTTPS Hub origin')
writeFileSync(process.argv[3], JSON.stringify({ hub_url: url.origin }) + '\n')
JS
(cd "$stage" && npm pack --ignore-scripts --pack-destination "$out")
