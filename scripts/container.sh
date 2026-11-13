#!/usr/bin/env bash
set -euo pipefail
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$project_dir"
docker build --build-arg "BUILDER_UID=$(id -u)" --build-arg "BUILDER_GID=$(id -g)" -t youtube-tv-build:local .
docker run --rm --init --user "$(id -u):$(id -g)" \
  --mount "type=bind,src=$project_dir,dst=/workspace" \
  youtube-tv-build:local "$@"
