#!/bin/bash
# Run inside the project's build container. No host display/audio sockets are used.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
test -f .cache/tests/src/platform/audio.js || { echo 'Run npm test first.' >&2; exit 1; }
mkdir -p .codex-space
work=$(mktemp -d "$root/.codex-space/audio-test.XXXXXX")
pulse_pid=
cleanup() {
  if [[ -n $pulse_pid ]]; then
    kill "$pulse_pid" >/dev/null 2>&1 || true
    wait "$pulse_pid" 2>/dev/null || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p "$work/runtime" "$work/config/pulse"
chmod 700 "$work/runtime"
export XDG_RUNTIME_DIR="$work/runtime"
export XDG_CONFIG_HOME="$work/config"
export PULSE_SERVER="unix:$work/runtime/native"
export PULSE_COOKIE="$work/cookie"
cat >"$work/config/pulse/daemon.conf" <<'EOF'
flat-volumes = no
EOF
cat >"$work/pulse.pa" <<EOF
.fail
load-module module-native-protocol-unix socket="$work/runtime/native" auth-anonymous=1
load-module module-null-sink sink_name=test_a sink_properties=device.description=Test_A
load-module module-rescue-streams
set-default-sink test_a
EOF
pulseaudio -n --daemonize=no --exit-idle-time=-1 --use-pid-file=no --file="$work/pulse.pa" --log-target="file:$work/pulse.log" &
pulse_pid=$!
for ((attempt=0; attempt<100; attempt++)); do
  if pactl info >/dev/null 2>&1; then break; fi
  if ! kill -0 "$pulse_pid" 2>/dev/null; then cat "$work/pulse.log" >&2; exit 1; fi
  sleep 0.1
done
pactl info >/dev/null
xvfb-run -a dbus-run-session -- node_modules/.bin/electron --no-sandbox tests/audio-desktop.cjs
