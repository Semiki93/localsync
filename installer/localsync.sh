#!/bin/sh
dir=$(dirname "$(readlink -f "$0")")
exec "$dir/node" "$dir/server/index.ts" "$@"
