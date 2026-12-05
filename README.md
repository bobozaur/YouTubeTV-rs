# YouTubeTV

A Linux YouTube TV receiver built with Rust, Tauri and WebKitGTK. It provides a tray, desktop media controls, system volume and optional TV power automation. Inspired by [marcosrg9/YouTubeTV](https://github.com/marcosrg9/YouTubeTV).

**Development preview.** The receiver checks the YouTube TV page and player against known web builds and reports unsupported builds in the tray. Video availability depends on YouTube. Phone pairing, TV wake, GPU decoding and desktop integration require qualification on each target system.

## Behavior

- YouTubeTV starts hidden in the tray at login or when launched manually. Launching it again preserves the current window visibility.
- Play can show the player fullscreen and give it focus, according to your settings. Hiding or closing the window during playback keeps the cast running. Pause can hide the player. When the last controller disconnects, playback stops and the player minimizes. Tray Quit exits the receiver.
- Volume and mute control the physical system audio output. The app reads existing OS state instead of restoring an old application volume over it. Output selection moves only this receiver; other applications and the OS default stay unchanged. A missing selected output temporarily falls back to the system default and is selected again when it returns.
- Optional TV control sends On when playback starts or resumes or a new explicit Play is accepted, including hidden playback. Pairing alone, progress and buffering do not wake the TV. TV On/Off buttons use the configured backend. Failures are printed to standard error while playback continues. Desktop idle and resume automation runs independently.
- Finishing the final queued video follows the configured pause window behavior and releases playback sleep locks. Queued next items, autoplay, loop playback, ads and buffering keep the playback session active.
- Each desktop user has independent receiver settings and browser state.

## Install and configure

Install the Fedora x86_64 package with `sudo dnf install ./YouTubeTV-<version>-x86_64.rpm` or the Debian ARM64 package with `sudo apt install ./YouTubeTV-<version>-arm64.deb`. The package upgrades the installed `youtube-tv` application. Launch **YouTubeTV** and select **Show** from the tray to open the player, or **Settings** to configure the receiver. Enable login startup for the intended desktop user only.

Version 1 settings and receiver identity carry forward from `$XDG_CONFIG_HOME/YouTubeTV/settings.json` (normally `~/.config/YouTubeTV/settings.json`). Edit that file while the app is closed. Retired idle, standby and Home Assistant intent fields stay in the file for compatibility and have no effect on current TV control. Store Home Assistant credentials in the separate private file referenced in Settings.

WebKitGTK uses its own profile in the user's data directory under `io.github.bobozaur.YouTubeTV`, typically `~/.local/share/io.github.bobozaur.YouTubeTV`. If you used a signed-in Chromium profile, sign in again when you first use the WebKit receiver. The previous browser profile remains available to the previous version.

The receiver uses DIAL/SSDP on UDP 1900 and an HTTP port shown by its advertisement. Port 0 selects an available HTTP port; choose a fixed port of at least 1024 in Settings when configuring a restrictive local firewall. Phones need multicast connectivity to the receiver on the local network, UDP1900 and access to the advertised HTTP port. A fixed HTTP port is easier to allow through a desktop firewall; a local readiness check does not prove discovery from a phone. DIAL accepts native `package:` senders and HTTPS YouTube origins, while unrelated website origins are rejected.

For a controller reached over SSH, set the optional `tv.dbus.sshHost` in Settings or configuration. A blank or absent target keeps local D-Bus behavior. Remote connections require the System bus and use native `busctl --host` with the controller's `systemd-stdio-bridge`. Configure the calling user's SSH identity, `BatchMode yes` and trusted host keys through normal SSH configuration before enabling automation. Connection failures and timeouts are printed to standard error. [busctl manual](https://www.freedesktop.org/software/systemd/man/latest/busctl.html)

For TV control, enable the backend and wake-on-play in Settings. D-Bus supports an existing local or SSH CEC service, the helper backend supports a command argument list, and Home Assistant uses a power script and status entity. Independent desktop idle and Home Assistant automations continue to run after YouTubeTV exits. The Linux `systemd-inhibit` fallback holds an idle lock during playback and adds a sleep lock where permitted, including when TV control is disabled. See the [integration guide](integrations/home-assistant.md) for backend and confirmation details.

Wayland compositors decide whether focus and window-position requests are accepted. Settings offers an X11 backend through Xwayland when required by a particular desktop. A backend change takes effect after restarting the app.

## Controls

The tray provides Show, Hide, Play/Pause, Next, Previous, Settings and Quit. `F11` toggles fullscreen, `Ctrl+,` opens Settings and `Ctrl+Q` quits. In the receiver, `+` and `-` change system volume by five percentage points and `M` toggles mute. Text fields retain normal typing. Compatible desktops can use MPRIS for media playback controls. Use the system volume keys or receiver controls to adjust volume.

With the receiver running as the same user, `youtube-tv-control` accepts `show`, `hide`, `play`, `pause`, `tv-on`, `tv-off`, `status` and `quit` over its private socket. It also works from SSH sessions without a display environment. Run `youtube-tv --settings` to open Settings directly.

## Build

Build the browser assets and the native packages from an x86_64 Linux Docker host. Node and npm are build and test tools. The installed receiver uses the system WebKitGTK and GTK libraries, the Ayatana tray integration, GStreamer codecs, `pactl`, OpenSSH and systemd tools.

```sh
./scripts/container.sh native bash -ec 'npm ci && npm run build'
./scripts/container.sh native bash -ec 'npm run check && npm test && cargo test --locked --release --manifest-path src-tauri/Cargo.toml'
./scripts/container.sh native ./scripts/package.sh rpm
./scripts/container.sh arm64 ./scripts/package.sh deb
```

Packages are written to `release/`. To check upgrade, reinstall and final uninstall in a disposable distro container, run `scripts/test-package-upgrades.sh rpm OLD.rpm NEW.rpm` or `scripts/test-package-upgrades.sh deb OLD.deb NEW.deb` with the corresponding artifacts.

## Compatibility and validation

Fatal errors end the receiver process and write a diagnostic to standard error. Running `youtube-tv` from a terminal shows the diagnostic. For a desktop launch recorded by systemd, use `journalctl -b -t youtube-tv` to see the receiver's logs from this boot.

The automated tests cover the browser adapter, settings migration, DIAL, native control, and playback and TV-power policy. Qualify phone pairing, GPU video decoding, compositor focus, audio routing and TV power on the target desktops.

WebKit uses an isolated JavaScript world for receiver observations. Tauri application commands are available only in the trusted local Settings window. Keep pairing tokens, account data and machine-specific configuration out of bug reports and repository files.

YouTube can change its web build independently of the installed receiver. If the tray says **YouTube compatibility update needed**, install a receiver update. The adapter includes Classic and Music TV profiles for builds observed through December 5, 2026. When an idle receiver switches between YouTube and YouTube Music, it waits for the requested theme to become ready and register the controller before acknowledging pairing. A second controller joining an active session keeps the existing queue.

See [third-party notices](THIRD_PARTY_NOTICES.md) for attribution and licensing.

## Optional real receiver protocol test

`tests/lounge-senders.cjs` is a dependency-free Node 24 client for the real YouTube Lounge/DIAL protocol. It is opt-in and is not run by `npm test`. Playback mode starts public media and replaces the queue on the selected receiver. Use a receiver you have permission to test. For a silent test, use a muted or virtual audio output. Keep the receiver's TV power backend disabled when the test excludes hardware wake.

```sh
./scripts/container.sh native node tests/lounge-senders.cjs \
  --dial-url 'http://<receiver-address>:<advertised-port>/dial/apps/YouTube' \
  --receiver-name '<exact-advertised-name>' \
  --out .codex-space/lounge-test --mode playback
```

The receiver name is checked before pairing; its default is `YouTubeTV Test`. Each sender uses a distinct generated identity and independent persistent Lounge session. Playback mode checks real playing state, initial queue, second-controller join without replacement, advancing position, deliberate replacement playlist, and continued playback after the first sender leaves. The default replacement reuses the first public video with a shorter queue; same-video playlist updates are not assumed to seek. `--replacement-video` optionally selects another public video. The client decodes both observed comma-separated and JSON-array expanded queues, then terminates the final sender normally. Receiver-side observations are required to confirm the final pause/hide behavior.

Use `--theme cl` for YouTube or `--theme m` for YouTube Music. Each theme has a playable test queue. Use `--mode connect-only` to check pairing, membership and departures without starting media. Playback checks require YouTube to report playing media with advancing timestamps. Actual phone app versions may differ in how they handle an automatic initial playlist.

Results contain aliased sender/video labels. The output directory is mode700 and raw traces/results mode600: raw traces contain temporary pairing/session credentials and must remain private and untracked. Existing files are appended, so use a new directory for each run. The adapter pauses/minimizes after a validated Lounge membership snapshot transitions from nonempty to empty; a local transport reset or malformed snapshot alone does not establish final departure.
