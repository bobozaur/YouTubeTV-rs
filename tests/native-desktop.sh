#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    printf '%s\n' "Usage: $0 /path/to/youtube-tv" >&2
    exit 2
fi

# Run in a container with --network none to keep DIAL discovery and the
# receiver webview independent of the host LAN and external YouTube services.
test_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
binary=$(readlink -f -- "$1")
exec dbus-run-session -- xvfb-run -a /usr/bin/python3 "$test_dir/native-desktop.py" "$binary"
