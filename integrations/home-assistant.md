# Home Assistant TV control

The receiver calls an existing serialized Home Assistant script with `command: On` or `command: Off`. The script remains responsible for physical TV control and confirming its result. A separate status entity reports confirmed on/standby, or unknown when the network alone cannot establish power state.

Configure the Home Assistant URL, credential-file path, power-script entity and status entity in YouTubeTV Settings. Use the credentials of an account authorized for those entities. Keep the token file private to the desktop user, outside the repository. The receiver never changes the sleep-timer dropdown when waking for playback.

## Explicit Off and sleep timers

Add two optional fields, `origin` and `request_id`, to the existing power script. Immediately after validating its command, and before issuing any physical power command, emit:

```yaml
- event: youtube_tv_power_request
  event_data:
    entity_id: "{{ this.entity_id }}"
    action: "{{ command | lower }}"
    origin: "{{ origin | default('external', true) }}"
    request_id: "{{ request_id | default('', true) }}"
```

Calls from the receiver include correlation values. Ordinary dashboard actions and sleep timers omit them and are treated as explicit user commands. This prevents a delayed status reply or desktop inhibition change from waking a TV after explicit Off. Route all explicit power controls through that script. Keep physical observation separate from command dispatch; a successful HTTP request is not proof the TV switched state.

The optional selector-entity setting lets the receiver recognize existing dropdown Off actions immediately. The script event also covers repeated Off requests when the selector already says Off. Match the configured status-value strings to your sensor's values; the defaults include `On (responding)` and `Off (confirmed)`.

## A desktop that controls HDMI-CEC directly

For a receiver configured with the D-Bus backend, Home Assistant can call its per-user control helper over SSH:

```sh
/opt/YouTubeTV/youtube-tv-control tv-off
/opt/YouTubeTV/youtube-tv-control tv-on
```

The helper uses the packaged runtime and a private user socket, so it needs no display environment or global Node installation. It sends the command through the receiver's TV policy, preserving explicit-Off precedence. Use the same operating-system user as the receiver. If the app is not running, the helper reports failure; an automation can then use that TV's existing direct CEC On/Off methods. Do not retry ambiguous IR toggles through a fallback.

TV status can continue using the existing CEC service's read-only PowerStatus method. Disable the former unconditional idle/resume power script when enabling YouTubeTV's idle integration; two independent owners would defeat explicit-Off handling.
