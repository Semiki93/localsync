#!/bin/sh
set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "LocalSync needs Node.js 24 or newer."; exit 1; }
[ -d node_modules ] || npm install
[ -d dist ] || npm run build
exec node server/index.ts "$@"
