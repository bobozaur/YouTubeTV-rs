# YouTubeTV

A Linux YouTube TV receiver built with Rust, Tauri and WebKitGTK. It provides a tray, desktop media controls, system volume and an optional playback hook. Inspired by [marcosrg9/YouTubeTV](https://github.com/marcosrg9/YouTubeTV).

The receiver runs YouTube’s TV web application, which manages sign-in, playback and queues.

## Behavior

- YouTubeTV starts hidden in the tray. **Start hidden in the tray when I log in** and **Show on playback** are both on by default. Launching it again keeps the current window visibility.
- Play opens the player fullscreen and requests focus. Turning off Show on playback keeps a hidden player hidden. The player’s Close button hides the window in the tray and keeps the cast running. Pause hides the window. When the last phone leaves, the receiver pauses and hides the player. Tray Quit exits the receiver.
- Joining a cast keeps the current video, position and queue. Playback continues when one phone leaves and another remains connected.
- Choose your audio output in Linux Sound settings. Phone and receiver controls adjust the system volume and mute. The YouTube player follows the system volume on every output. YouTube can still normalize loudness per video.
- Starting or resuming content emits a desktop playback signal and runs the optional machine command. Pairing alone leaves the TV asleep. The command can wake a display or perform another local action. Playback continues if the command fails.
- Pause and the end of the queue hide the player and release the playback sleep locks. Queued next items, autoplay, loop playback, ads and buffering keep the playback session active.
- Each desktop user has independent receiver settings and browser state.

## Install and configure

Install the Fedora x86_64 package with `sudo dnf install ./YouTubeTV-<version>-x86_64.rpm` or the Debian ARM64 package with `sudo apt install ./YouTubeTV-<version>-arm64.deb`. The package upgrades the installed `youtube-tv` application. Launch **YouTubeTV** and select **Show** from the tray to open the player, or **Settings** to configure the receiver. Enable login startup for the intended desktop user only.

The receiver requires a Wayland session. It requests fullscreen and focus through GTK. Your compositor decides where the window goes and whether it can take focus.

The receiver requires WebKitGTK 2.42 or newer. To reduce flashing behind album art, the player asks WebKit to redraw the whole frame when it supports that option. Hardware acceleration stays enabled. This can increase GPU use, especially at high resolutions.

Settings and receiver identity live in `$XDG_CONFIG_HOME/YouTubeTV/settings.json` (normally `~/.config/YouTubeTV/settings.json`). Upgrades keep the UUID, saved login and Show on playback preferences, and the WebKit profile. WebKitGTK stores its profile under `io.github.bobozaur.YouTubeTV` in the user's data directory. Sign in once in the WebKit receiver if you previously used a Chromium profile.

Phones see the receiver as `YouTubeTV on <hostname>`. The OS chooses the network route and an available TCP port. LAN discovery uses DIAL/SSDP on UDP 1900. Phones need multicast access and access to the TCP port advertised by the receiver. DIAL accepts native `package:` senders and HTTPS YouTube origins.

Use the [playback integration](integrations/hooks.md) if playback needs to wake a sleeping display. An existing desktop controller can subscribe on the session D-Bus, or you can configure a machine hook in `settings.json` while the app is closed. Existing hooks and wake settings remain supported. Desktop idle automation stays independent. During playback, including hidden playback, the receiver holds a logind idle lock and adds a sleep lock where permitted.

## Controls

The tray provides Show, Hide, Play/Pause, Next, Previous, Settings and Quit. `F11` toggles fullscreen, `Ctrl+,` opens Settings and `Ctrl+Q` quits. In the receiver, `+` and `-` change system volume by five percentage points and `M` toggles mute. Text fields retain normal typing. Compatible desktops can use MPRIS for media playback controls. Use the system volume keys or receiver controls to adjust volume.

Run `youtube-tv --settings` to open Settings directly.

## Build

Build the browser assets and the native packages from an x86_64 Linux Docker host. Node and npm are build and test tools. The installed receiver uses the system WebKitGTK and GTK libraries, the Ayatana tray integration, GStreamer codecs, `pactl` and systemd tools.

```sh
./scripts/container.sh native bash -ec 'npm ci && npm run build'
./scripts/container.sh native bash -ec 'npm run check && npm test && cargo test --locked --release --manifest-path src-tauri/Cargo.toml'
./scripts/container.sh native ./scripts/package.sh rpm
./scripts/container.sh arm64 ./scripts/package.sh deb
```

Packages are written to `release/`. To check upgrade, reinstall and final uninstall in a disposable distro container, run `scripts/test-package-upgrades.sh rpm OLD.rpm NEW.rpm` or `scripts/test-package-upgrades.sh deb OLD.deb NEW.deb` with the corresponding artifacts.

## Compatibility and validation

Fatal errors end the receiver process and write a diagnostic to standard error. Running `youtube-tv` from a terminal shows the diagnostic. For a desktop launch recorded by systemd, use `journalctl -b -t youtube-tv` to see the receiver's logs from this boot.

The automated tests cover the browser adapter, settings migration, DIAL, playback and the command hook. The Lounge sender test exercises YouTube’s server with independent controller identities. The isolated Wayland desktop test covers hidden startup, Settings and DIAL discovery.

WebKit uses an isolated JavaScript world for receiver observations. Tauri application commands are available only in the trusted local Settings window. Keep pairing tokens, account data and machine-specific configuration out of bug reports and repository files.

DIAL handles LAN discovery and launch. The receiver uses Cobalt’s documented deep-link callback to pair with a running YouTube TV page. The callback carries the pairing code and the page’s current theme. The page registers the code with YouTube under its existing screen identity. YouTube can reject a controller that connects with a different theme, leaving the current cast playing. An idle receiver uses the TV app’s launch URL for its first pairing, a Classic/Music theme switch, or pairing when the deep-link callback is unavailable. YouTube removes the one-time code from the address during navigation. A launch is acknowledged after the matching registration succeeds. [DIAL specification](https://www.dial-multiscreen.org/dial/protocol-specification) · [Cobalt deep links](https://cobalt.googlesource.com/cobalt/+/d2bc3b69d823bbaf46d1c4355b23486a85a6d791/cobalt/doc/deep_links.md)

HTML media events tell the receiver when video is playing. Media Session supplies desktop track details and controls. YouTube’s private Lounge protocol reports phone actions, connected phones and whether the queue will continue. If a phone briefly loses Wi-Fi or YouTube sends only part of the controller list, the receiver keeps the cast going. Once YouTube confirms the last phone has left, the receiver pauses and hides the player. The sleep lock stays on through a queued next item or an ad. [HTML media events](https://html.spec.whatwg.org/multipage/media.html#mediaevents) · [Media Session](https://www.w3.org/TR/mediasession/)

The TV app receives system volume changes through its Player API `onVolumeChange` subscription. The receiver intercepts the main player’s `createFromWebPlayerContextConfig` call so each phone command reaches the mixer once. It sets the player to the resulting system level, capped at 100%. YouTube retains control of the underlying media element’s volume and mute.

Ordinary changes to YouTube’s asset URLs or generated JavaScript names require no receiver update. Google can change its TV launch, Player or Lounge interfaces independently. Logs identify a failed registration or unavailable deep-link callback without including pairing codes. Browser playback and desktop controls continue when a new pairing fails.

See [third-party notices](THIRD_PARTY_NOTICES.md) for attribution and licensing.

## Optional real receiver protocol test

`tests/lounge-senders.cjs` is a dependency-free Node 24 client for the real YouTube Lounge/DIAL protocol. It is opt-in and is not run by `npm test`. Playback mode starts public media and checks that a second controller joins without interrupting playback. The second controller then sends a playlist replacement using the active queue and waits for YouTube to push the new queue to both controllers. Use a receiver you have permission to test. For a silent test, use a muted or virtual audio output. Use a virtual display and an isolated hook for wake tests.

```sh
./scripts/container.sh native node tests/lounge-senders.cjs \
  --dial-url 'http://<receiver-address>:<advertised-port>/dial/apps/YouTube' \
  --receiver-name '<exact-advertised-name>' \
  --out .codex-space/lounge-test --mode playback
```

The receiver name is checked before pairing; its default is `YouTubeTV Test`. Each sender uses a distinct generated identity and independent persistent Lounge session. Playback mode checks real playing state, initial queue, second-controller join without replacement, advancing position, deliberate replacement playlist, and continued playback after the first sender leaves. The default replacement reuses the first public video with a shorter queue; same-video playlist updates are not assumed to seek. `--replacement-video` optionally selects another public video. The client decodes both observed comma-separated and JSON-array expanded queues, then terminates the final sender normally. Receiver-side observations are required to confirm the final pause/hide behavior.

Use `--theme cl` for YouTube or `--theme m` for YouTube Music. Each theme has a playable test queue. Use `--mode connect-only` to check pairing, membership and departures without starting media. Playback checks require YouTube to report playing media with advancing timestamps. Actual phone app versions may differ in how they handle an automatic initial playlist.

Use `--mode muted-music` with an isolated receiver and virtual audio output. This test sets the system volume to zero and leaves it muted. It checks that YouTube Music keeps advancing through a track change while album art hides the video.

Results contain aliased sender and video labels. The output directory is mode 700 and raw traces and results are mode 600. Raw traces contain temporary pairing and session credentials and must stay private and untracked. Use a new directory for each run because existing files are appended.
