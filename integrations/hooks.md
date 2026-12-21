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

## Session D-Bus

The same playback event is available to an existing desktop controller on the receiver's user bus.

| Field | Value |
| --- | --- |
| Bus name | `org.mpris.MediaPlayer2.youtube_tv` |
| Object path | `/org/mpris/MediaPlayer2` |
| Interface | `io.github.bobozaur.YouTubeTV.Playback` |
| Signal | `PlaybackStarted` |
| Arguments | `b intentional`, `t monotonic_usec` |

An intentional event carries the time the receiver accepted Play, including when media confirmation follows buffering or a preroll. A passive start carries the time the receiver observed playback. Both use microseconds on the host's Linux `CLOCK_MONOTONIC` clock. Pairing, queue updates, buffering, and ads do not emit the signal. A replacement web document can report already-playing media without emitting an event.

Subscribe before playback and track the receiver's current bus owner. Use the event timestamp to discard actions superseded by a newer local request. D-Bus does not replay signals to new listeners. Configure one display action per receiver to avoid handling both the hook and this signal.

For a handoff, call `org.mpris.MediaPlayer2.Player.Pause` on the same object. It returns after the current receiver page confirms pause, including when hidden, buffering, or missing track metadata. A page change, unavailable page, or timeout returns a D-Bus error. `PlaybackStatus` is for desktop presentation, so request Pause even when track metadata is missing.
