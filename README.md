# YouTubeTV

A Linux YouTube TV receiver with a tray, desktop media controls, system volume and optional TV power automation. Inspired by [marcosrg9/YouTubeTV](https://github.com/marcosrg9/YouTubeTV).

**Development preview.** Multi-controller queue inheritance is unfinished, pending traces from real YouTube phone clients. Actual playback, desktop media controls and TV hardware integration still need target testing. The receiver's private YouTube integration is checked against known web builds; an unsupported build is reported explicitly. The repository is named YouTubeTV-rs; the approved initial implementation uses Electron and TypeScript.

## Behavior

- Start at login in the tray, when enabled in Settings. Manual launch opens the existing window.
- Play requests fullscreen/focus according to your settings. Pause can hide the window. Close hides; Minimize minimizes; tray Quit exits.
- Volume and mute control the physical system audio output. The app reads existing OS state instead of restoring an old application volume over it. Output selection moves only this receiver; other applications and the OS default stay unchanged. A missing selected output temporarily falls back to the system default and is selected again when it returns.
- Optional TV integration uses an existing HDMI-CEC D-Bus service or Home Assistant power script. Idle standby defaults to five minutes and respects playback and desktop inhibitors. Explicit Off takes precedence over automatic wake.
- Each user has independent settings and browser state. This version starts with a fresh profile and does not import accounts from the previous application.

## Install and configure

Install the RPM with `dnf install ./YouTubeTV-<version>-<arch>.rpm`, or the DEB with `apt install ./YouTubeTV-<version>-<arch>.deb`, using administrator privileges. Launch **YouTubeTV**, open its tray menu and select **Settings**. Enable login startup for the intended desktop user only.

Settings and the new browser profile are stored under `$XDG_CONFIG_HOME/YouTubeTV` (normally `~/.config/YouTubeTV`). The file `settings.json` is editable while the app is closed. Home Assistant credentials belong in a separate private file referenced by Settings; they are not part of shareable configuration.

The receiver uses DIAL/SSDP on UDP 1900 and an HTTP port shown by its advertisement. Port 0 selects an available HTTP port; choose a fixed port of at least 1024 in Settings when configuring a restrictive local firewall. Phones need multicast connectivity to the receiver on the local network.

For TV automation, configure the backend's service or entity identifiers. On Wayland, `swayidle` observes desktop idleness; systemd inhibition and KDE display policy keep playback and games from triggering standby. Disable older duplicate idle scripts before enabling this integration. Home Assistant integration must emit explicit power intent before its power command, as described in the [integration guide](integrations/home-assistant.md).

Wayland compositors decide whether focus and window-position requests are accepted. Settings offers an X11 backend through Xwayland when required by a particular desktop. A backend change takes effect after restarting the app.

## Controls

The tray provides Show, Hide, Play/Pause, Next, Previous, Settings and Quit. `F11` toggles fullscreen, `Ctrl+,` opens Settings and `Ctrl+Q` quits. In the receiver, `+`/`-` changes system volume by five percentage points and `M` toggles system mute; text fields retain normal typing. YouTube retains its directional, selection and playback navigation. Media-key/MPRIS playback actions require real playback qualification; Chromium's built-in MPRIS volume setter is currently a no-op, so use system volume keys or the receiver controls for volume.

## Build

Build tools run in Docker. No global Node/npm installation is required.

```sh
./scripts/container.sh npm ci
./scripts/container.sh node node_modules/electron/install.js
./scripts/container.sh npm run check
./scripts/container.sh npm test
./scripts/container.sh npm run build
./scripts/container.sh npm run test:desktop
./scripts/container.sh npm run test:audio
./scripts/container.sh npm run package -- --x64
./scripts/container.sh npm run package -- --arm64
```

Packages are written to `release/`. Packaging an ARM64 build on x86_64 does not substitute for playback and desktop integration tests on ARM64 hardware.

## Compatibility and validation

The target environments are Fedora/Plasma and Debian or Ubuntu on ARM64 and x86_64. Each release must identify the distribution and desktop combinations actually tested. The tests cover native-control policy, settings validation, system volume ownership and lifecycle behavior. Real phone pairing, GPU video decoding, compositor focus, audio routing and TV power must also be tested on the target desktops.

The application uses a narrow isolated bridge to the remote page: Node integration is disabled, context isolation and renderer sandboxing are enabled, and native requests are validated. Pairing tokens, account data and machine-specific configuration do not belong in bug reports or the repository.

See [third-party notices](THIRD_PARTY_NOTICES.md) for attribution and licensing.
