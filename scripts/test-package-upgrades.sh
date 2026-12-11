#!/usr/bin/env bash
# Exercise real package transactions in disposable containers. The Debian
# transaction uses its native package manager with the payload's architecture.
set -euo pipefail

check_new_launcher() {
  test "$(readlink -f /usr/bin/youtube-tv)" = /opt/YouTubeTV/youtube-tv
  test -x /usr/bin/youtube-tv
  "${runner[@]}" /usr/bin/youtube-tv --version | grep -Fq '(Rust/Tauri)'
  for path in /opt/YouTubeTV/youtube-tv-control /usr/bin/youtube-tv-control; do
    test ! -e "$path" && test ! -L "$path" || return 1
  done
  grep -Fxq 'Exec=/usr/bin/youtube-tv' /usr/share/applications/youtube-tv.desktop
  test -s /usr/share/icons/hicolor/512x512/apps/youtube-tv.png
}

if [[ ${1:-} == --inside-rpm || ${1:-} == --inside-deb ]]; then
  test -e /.dockerenv && test "${PACKAGE_UPGRADE_TEST:-}" = 1 || exit 2
  runner=()
  if [[ $1 == --inside-rpm ]]; then
    dnf -y install /packages/old.rpm alternatives
    dnf -y install /packages/new.rpm
    rpm -q youtube-tv | grep -F "$(rpm -qp /packages/new.rpm)"
    check_new_launcher
    dnf -y reinstall /packages/new.rpm
    check_new_launcher
    rpm -e youtube-tv
  else
    arch=$(dpkg-deb -f /packages/new.deb Architecture)
    if [[ $arch != "$(dpkg --print-architecture)" ]]; then
      dpkg --add-architecture "$arch"
      case "$arch" in
        arm64) runner=(qemu-aarch64) ;;
        amd64) runner=(qemu-x86_64) ;;
        *) echo "Unsupported test architecture: $arch" >&2; exit 2 ;;
      esac
    fi
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    if (( ${#runner[@]} )); then apt-get install -y --no-install-recommends qemu-user; fi
    apt-get install -y --no-install-recommends /packages/old.deb
    apt-get install -y --no-install-recommends /packages/new.deb
    test "$(dpkg-query -W -f='${Version}' "youtube-tv:$arch")" = "$(dpkg-deb -f /packages/new.deb Version)"
    check_new_launcher
    apt-get install -y --no-install-recommends --reinstall /packages/new.deb
    check_new_launcher
    apt-get purge -y "youtube-tv:$arch"
  fi
  for path in /usr/bin/youtube-tv /usr/bin/youtube-tv-control /etc/alternatives/youtube-tv \
    /opt/YouTubeTV/youtube-tv-control /usr/share/applications/youtube-tv.desktop; do
    test ! -e "$path" && test ! -L "$path" || exit 1
  done
  echo 'PASS upgrade, reinstall and final removal'
  exit 0
fi

if [[ $# != 3 ]]; then echo 'Usage: test-package-upgrades.sh {rpm|deb} OLD NEW' >&2; exit 2; fi
case "$1" in
  rpm) image=fedora:45 ;;
  deb) image=debian:trixie-slim ;;
  *) exit 2 ;;
esac
docker run --rm --init --env PACKAGE_UPGRADE_TEST=1 \
  --mount "type=bind,src=$(realpath -- "$0"),dst=/test.sh,readonly" \
  --mount "type=bind,src=$(realpath -- "$2"),dst=/packages/old.$1,readonly" \
  --mount "type=bind,src=$(realpath -- "$3"),dst=/packages/new.$1,readonly" \
  "$image" bash /test.sh "--inside-$1"
