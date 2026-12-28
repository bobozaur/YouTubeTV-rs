# Playback integration

Edit `$XDG_CONFIG_HOME/YouTubeTV/settings.json` (usually `~/.config/YouTubeTV/settings.json`) while YouTubeTV is closed. Add the optional `hooks` section alongside the existing settings.

```json
{
  "hooks": {
    "onPlay": ["/path/to/my-display-helper", "on"]
  }
}
```

`onPlay` runs when content starts or resumes, including a deliberate Play confirmed while content is already playing. Use it to wake a display or run another local command.

The first entry is the executable and the rest are literal arguments. Put multi-step commands in an executable script. The receiver runs as your user and gives the hook up to 55 seconds. Exit zero signals success. A failure is logged and casting continues. Your desktop still manages its own idle timer.

Upgrades carry forward existing command and D-Bus wake settings as `onPlay`. The app keeps active legacy Home Assistant settings for reference and logs that they need a hook. Point `onPlay` at your own helper if you use Home Assistant.

Pairing, queue updates, buffering and ads leave the hook idle. If a page reload inherits playing media, the receiver keeps the sleep lock without running the hook again.

## Desktop controls

Standard MPRIS controls are available on the session bus at `org.mpris.MediaPlayer2.youtube_tv`, path `/org/mpris/MediaPlayer2`. `org.mpris.MediaPlayer2.Player.Pause` waits for the current page to confirm pause, even when hidden, buffering or missing track metadata. A page change, unavailable page or timeout returns a D-Bus error.
