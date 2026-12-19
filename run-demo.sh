#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
exec node bin/waxwing.mjs demo
