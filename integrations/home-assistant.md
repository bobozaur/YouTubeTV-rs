# TV power integration

Enable TV control and wake-on-play in Settings. The app requests On when actual playback starts or resumes and when a new explicit Play is accepted while already playing. Pairing, steady progress and buffering do not request power. Wake is asynchronous: unavailable TV control reports a diagnostic while playback, sleep inhibition and window presentation continue. No request is replayed merely because the GUI starts, Settings changes or a connection becomes available.

TV buttons and the packaged user helper provide plain On/Off:

```sh
/opt/YouTubeTV/youtube-tv-control tv-on
/opt/YouTubeTV/youtube-tv-control tv-off
```

These require the receiver to be running as the same operating-system user. Its private user socket needs no display environment or global Node installation. CLI success means the configured backend operation completed; it does not universally confirm physical power. GUI `status` reports receiver readiness, not TV state. Power operations allow55 seconds and the TV-power CLI reply allows65 seconds; ordinary control/audio operations retain their shorter timeouts. An opposite request may wait behind a running operation, so a CLI timeout means completion is unknown, not that no power command was sent. There is no automatic retry.

Requests are serialized. Adjacent identical requests share one pending operation; an opposite request preserves ordering, and a later completed request is never cached as perceived TV state. Reconfiguration or Quit cancels undispatched work without issuing power. Already-dispatched operations cannot be undone. A later accepted Play may retry a failed wake; there is no automatic power retry.

## Existing HDMI-CEC service

The D-Bus backend calls configurable zero-argument On, Off and status methods. A blank SSH target uses local D-Bus; a configured target uses `busctl --host` and the System bus. Keep SSH identity, batch mode and trusted host keys in the calling user's normal SSH configuration. Method completion acknowledges that service's operation; its own documented contract determines whether it waited for physical confirmation. Use its read-only status for confirmed on/standby/unknown state.

## Existing command helper

Configure a JSON argument list, for example:

```json
{
  "enabled": true,
  "backend": "command",
  "wakeOnPlay": true,
  "command": { "argv": ["/path/to/power-helper", "--device", "configured-device"] }
}
```

This is the `tv` section's power selection; keep its other backend settings when editing an existing file. The app appends exactly one literal argument: `on`, `off` or `status`. It runs the executable directly without a local shell. For SSH, use an existing restricted alias/remote helper in the argument list and keep credentials outside settings and the repository.

The helper must exit0 and print one JSON object with `state` equal to `on`, `off` or `unknown`; optional `detail` is ignored. Power On must return `on`, and Off must return `off`, after whatever physical confirmation the helper promises. Unknown, a mismatched state, invalid output, timeout or nonzero exit fails the power operation. Status maps `off` to standby and preserves `unknown`. Power gets55 seconds; status gets10 seconds. Output and arguments are not copied into diagnostics. Reuse an existing helper's serialization, input selection and hardware timing instead of duplicating that policy in the app.

## Home Assistant

Configure the HA URL, private token-file path, power-script entity and status entity. The account needs ordinary access to that script and entity; there is no event subscription or administrator-only `call_service` permission requirement. The receiver calls `POST /api/services/script/turn_on` with the configured entity and `variables.command` set to `On` or `Off`. This endpoint acknowledges script dispatch, not physical completion. A separate status query reads the existing entity and maps known on/off values; unavailable/unrecognized values remain unknown. Match state-value settings to the existing sensor when needed.

The app never changes a sleep-timer selector, intercepts HA intents or records manual-Off policy. Standalone desktop idle/resume and HA automation remain external; they must keep working after the receiver exits. Do not reroute those independent controls through an app that may be closed. The receiver still holds playback sleep inhibitors even with TV control disabled. Existing v1 `idleSeconds`, `pauseOnStandby`, `selectorEntity` and `intentEventType` settings are retired and safely ignored on load; a legacy `tv-policy.json` is unused.
