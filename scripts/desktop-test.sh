#!/usr/bin/env bash
set -euo pipefail
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$project_dir"
mkdir -p .cache
test_dir=$(mktemp -d "$project_dir/.cache/desktop-test.XXXXXX")
trap 'rm -rf -- "$test_dir"' EXIT
mkdir -p "$test_dir/config" "$test_dir/runtime"
chmod 700 "$test_dir/runtime"
# This test runs inside Docker with a private display/bus and fresh browser data.
# Production launchers never disable the Chromium sandbox.
XDG_CONFIG_HOME="$test_dir/config" XDG_RUNTIME_DIR="$test_dir/runtime" \
  timeout 90s dbus-run-session -- xvfb-run -a \
  node_modules/electron/dist/electron --no-sandbox --disable-gpu tests/desktop.cjs
