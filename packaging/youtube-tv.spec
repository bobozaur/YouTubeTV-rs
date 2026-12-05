Name: youtube-tv
Version: %{app_version}
Release: 1
Summary: Linux desktop receiver for YouTube TV
License: MIT
URL: https://github.com/bobozaur/YouTubeTV-rs
Requires: webkit2gtk4.1, gtk3, libayatana-appindicator-gtk3
Requires: gstreamer1-plugins-good, gstreamer1-plugin-libav
Requires: pulseaudio-utils, openssh-clients, systemd
Requires(posttrans): alternatives
Requires(postun): alternatives

%description
YouTube TV desktop receiver with phone pairing, system audio controls
and optional TV automation.

%install
mkdir -p "%{buildroot}"
cp -a "%{payload}/." "%{buildroot}/"

# Run after the old package's postun. Some previous versions removed the
# launcher alternative unconditionally, even during a successful upgrade.
%posttrans
update-alternatives --install /usr/bin/youtube-tv youtube-tv /opt/YouTubeTV/youtube-tv 100

%postun
if [ "$1" -eq 0 ]; then
    update-alternatives --remove youtube-tv /opt/YouTubeTV/youtube-tv
fi

%files
%dir /opt/YouTubeTV
/opt/YouTubeTV/youtube-tv
/opt/YouTubeTV/youtube-tv-control
/usr/bin/youtube-tv-control
/usr/share/applications/youtube-tv.desktop
/usr/share/icons/hicolor/512x512/apps/youtube-tv.png
%license /usr/share/licenses/youtube-tv
