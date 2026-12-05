#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$project_dir"
stage=${1:-}
network=()
case "$stage" in
  native|arm64) cache=".cache/tauri/$stage"; shift ;;
  desktop-test) cache=.cache/tauri/native; network=(--network none); shift ;;
  *) echo 'Usage: scripts/container.sh {native|arm64|desktop-test} COMMAND [ARG...]' >&2; exit 2 ;;
esac
image="youtube-tv-tauri-$stage:local"
docker build --build-arg "BUILDER_UID=$(id -u)" --build-arg "BUILDER_GID=$(id -g)" --target "$stage" -t "$image" - < Dockerfile
mkdir -p "$cache/home" "$cache/target" .cache/tauri/cargo
exec docker run --rm --init "${network[@]}" --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$project_dir,dst=/workspace" \
  --env "HOME=/workspace/$cache/home" --env CARGO_HOME=/workspace/.cache/tauri/cargo \
  --env "CARGO_TARGET_DIR=/workspace/$cache/target" \
  "$image" "$@"
