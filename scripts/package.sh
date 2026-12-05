#!/usr/bin/env bash
# Run in the selected builder after building the frontend once.
set -euo pipefail

cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
case "${1:-}" in
  rpm) arch=x86_64; target=x86_64-unknown-linux-gnu; strip=strip ;;
  deb) arch=arm64; target=aarch64-unknown-linux-gnu; strip=aarch64-linux-gnu-strip ;;
  *) echo 'Usage: scripts/package.sh {rpm|deb}' >&2; exit 2 ;;
esac
format=$1
manifest=src-tauri/Cargo.toml
# Omit --target for the native build so tests and release builds reuse host dependencies.
target_args=()
binary_dir="${CARGO_TARGET_DIR:?run using scripts/container.sh}/release"
if [[ $format == deb ]]; then
  target_args=(--target "$target")
  binary_dir="$CARGO_TARGET_DIR/$target/release"
fi
cargo build --manifest-path "$manifest" --release --locked "${target_args[@]}"
version=$(cargo metadata --manifest-path "$manifest" --no-deps --format-version 1 |
  python3 -c 'import json,sys; print(json.load(sys.stdin)["packages"][0]["version"])')
package_version=${version/-/'~'}
out="$PWD/release"
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
payload="$tmp/payload"
install -Dm755 "$binary_dir/youtube-tv" "$payload/opt/YouTubeTV/youtube-tv"
"$strip" "$payload/opt/YouTubeTV/youtube-tv"
install -Dm755 scripts/youtube-tv-control "$payload/opt/YouTubeTV/youtube-tv-control"
mkdir -p "$payload/usr/bin"
ln -s ../../opt/YouTubeTV/youtube-tv-control "$payload/usr/bin/youtube-tv-control"
desktop-file-validate packaging/youtube-tv.desktop
install -Dm644 packaging/youtube-tv.desktop "$payload/usr/share/applications/youtube-tv.desktop"
install -Dm644 dist/tauri/icon.png "$payload/usr/share/icons/hicolor/512x512/apps/youtube-tv.png"

if [[ $format == rpm ]]; then
  install -Dm644 LICENSE "$payload/usr/share/licenses/youtube-tv/LICENSE"
  install -m644 THIRD_PARTY_NOTICES.md "$payload/usr/share/licenses/youtube-tv/"
  rpmbuild -bb --target "$arch" \
    --define "_topdir $tmp/rpmbuild" --define "_build_id_links none" \
    --define "app_version $package_version" --define "payload $payload" \
    packaging/youtube-tv.spec
  artifact="$tmp/rpmbuild/RPMS/$arch/youtube-tv-$package_version-1.$arch.rpm"
else
  install -Dm644 LICENSE "$payload/usr/share/doc/youtube-tv/copyright"
  install -m644 THIRD_PARTY_NOTICES.md "$payload/usr/share/doc/youtube-tv/"
  mkdir -p "$payload/DEBIAN"
  cat > "$payload/DEBIAN/control" <<CONTROL
Package: youtube-tv
Version: $package_version
Architecture: $arch
Section: video
Priority: optional
Maintainer: YouTubeTV contributors <98585737+bobozaur@users.noreply.github.com>
Homepage: https://github.com/bobozaur/YouTubeTV-rs
Depends: libwebkit2gtk-4.1-0, libgtk-3-0t64, libayatana-appindicator3-1, gstreamer1.0-plugins-good, gstreamer1.0-libav, pulseaudio-utils, openssh-client, systemd
Description: Linux desktop receiver for YouTube TV
 Watch YouTube TV and control playback from a paired phone.
CONTROL
  install -m755 packaging/deb-postinst "$payload/DEBIAN/postinst"
  install -m755 packaging/deb-postrm "$payload/DEBIAN/postrm"
  artifact="$tmp/youtube-tv.deb"
  # The host uid and umask must not restrict packaged directories on the receiver.
  find "$payload" -type d -exec chmod 755 {} +
  dpkg-deb --root-owner-group -Zxz --build "$payload" "$artifact"
fi
install -m644 "$artifact" "$out/YouTubeTV-$version-$arch.$format"
