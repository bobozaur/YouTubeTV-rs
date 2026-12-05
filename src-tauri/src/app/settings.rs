use super::{action_request, report, start_dial, ui, Receiver};
use crate::{
    audio::AudioState,
    config::{self, Config},
    control::Action,
    desktop,
    tv::TvStatus,
};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewWindow};

fn trusted(window: &WebviewWindow) -> Result<(), String> {
    if desktop::trusted_settings(window) {
        Ok(())
    } else {
        Err("Settings request denied".into())
    }
}

#[tauri::command]
pub(super) async fn settings_load(window: WebviewWindow, app: AppHandle) -> Result<Value, String> {
    trusted(&window)?;
    let state = app.state::<Receiver>();
    let tv_enabled = state.config.lock().unwrap().tv.enabled;
    let (outputs, audio, tv_status) =
        tokio::join!(state.audio.list_outputs(), state.audio.read(), async {
            if !tv_enabled {
                return None;
            }
            Some(state.tv.status().await.unwrap_or_else(|error| {
                report(&app, &error);
                TvStatus::Unknown
            }))
        });
    let outputs = outputs.unwrap_or_else(|error| {
        report(&app, &error);
        Vec::new()
    });
    let audio = audio.ok().or_else(|| state.audio.current());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let ui_app = app.clone();
    app.run_on_main_thread(move || {
        let _ = tx.send(desktop::displays(&ui_app));
    })
    .map_err(|error| error.to_string())?;
    let displays = rx.await.map_err(|error| error.to_string())?;
    let config = state.config.lock().unwrap().clone();
    Ok(
        json!({"config":config, "audioOutputs":outputs, "audio":audio, "displays":displays, "tvStatus":tv_status}),
    )
}

#[tauri::command]
pub(super) async fn settings_save(
    window: WebviewWindow,
    app: AppHandle,
    config: Value,
) -> Result<Value, String> {
    trusted(&window)?;
    Ok(match apply_config(&app, config).await {
        Ok(restart) => json!({"ok":true, "restartRequired":restart}),
        Err(error) => json!({"ok":false, "error":error}),
    })
}

async fn apply_config(app: &AppHandle, value: Value) -> Result<bool, String> {
    let mut next = Config::from_value(value).map_err(|error| error.to_string())?;
    let state = app.state::<Receiver>();
    let _operation = state.updates.lock().await;
    let previous = state.config.lock().unwrap().clone();
    next.receiver.uuid.clone_from(&previous.receiver.uuid);
    next.window.bounds = previous.window.bounds;
    next.audio
        .output_sink
        .clone_from(&previous.audio.output_sink);
    let restart = next.window.backend != state.active_backend;
    if previous == next {
        return Ok(restart);
    }

    let discovery_changed = next.receiver != previous.receiver;
    let tv_changed = next.tv != previous.tv;
    let mut autostart_change = None;
    let result = async {
        if discovery_changed {
            state.page.clear_handoff();
            if let Some(old) = state.dial.lock().await.take() {
                old.stop().await;
            }
            *state.dial.lock().await = Some(start_dial(app, &next.receiver).await?);
        }
        if tv_changed {
            state.tv.configure(&next.tv)?;
        }
        if previous.autostart != next.autostart {
            autostart_change = config::set_autostart(&state.config_home, next.autostart)
                .map_err(|error| error.to_string())?;
        }
        state.store.save(&next).map_err(|error| error.to_string())
    }
    .await;
    if let Err(error) = result {
        if let Some(change) = autostart_change {
            if let Err(recovery) = change.restore() {
                report(app, &format!("Restoring login startup: {recovery}"));
            }
        }
        if tv_changed {
            if let Err(recovery) = state.tv.configure(&previous.tv) {
                report(app, &format!("Restoring TV controls: {recovery}"));
            }
        }
        if discovery_changed {
            if let Some(failed) = state.dial.lock().await.take() {
                failed.stop().await;
            }
            match start_dial(app, &previous.receiver).await {
                Ok(original) => *state.dial.lock().await = Some(original),
                Err(recovery) => report(app, &format!("Restoring phone discovery: {recovery}")),
            }
        }
        return Err(error);
    }
    let display_changed = previous.window.display_id != next.window.display_id;
    state
        .playback
        .lock()
        .unwrap()
        .set_hide_on_pause(next.window.hide_on_pause);
    *state.config.lock().unwrap() = next.clone();
    if display_changed {
        ui(app, move |app| desktop::place(app, &next.window));
    }
    Ok(restart)
}

#[tauri::command]
pub(super) async fn settings_command(
    window: WebviewWindow,
    app: AppHandle,
    command: String,
) -> Result<(), String> {
    trusted(&window)?;
    let action = command
        .parse::<Action>()
        .map_err(|_| "Unknown settings action")?;
    match action {
        Action::Show | Action::Play | Action::Pause | Action::TvOn | Action::TvOff => {
            action_request(&app, action).await
        }
        _ => Err("Unknown settings action".into()),
    }
}

#[tauri::command]
pub(super) async fn settings_volume(
    window: WebviewWindow,
    app: AppHandle,
    percent: f64,
) -> Result<AudioState, String> {
    trusted(&window)?;
    app.state::<Receiver>().audio.set_volume(percent).await
}

#[tauri::command]
pub(super) async fn settings_mute(
    window: WebviewWindow,
    app: AppHandle,
    muted: bool,
) -> Result<AudioState, String> {
    trusted(&window)?;
    app.state::<Receiver>().audio.set_mute(muted).await
}

#[tauri::command]
pub(super) async fn settings_output(
    window: WebviewWindow,
    app: AppHandle,
    sink: String,
) -> Result<AudioState, String> {
    trusted(&window)?;
    let state = app.state::<Receiver>();
    let _operation = state.updates.lock().await;
    let mut next = state.config.lock().unwrap().clone();
    let previous = next.audio.output_sink.clone();
    next.audio.output_sink = (!sink.is_empty()).then_some(sink);
    let new_audio = state
        .audio
        .select_sink(next.audio.output_sink.clone())
        .await?;
    if let Err(error) = state.store.save(&next) {
        if let Err(recovery) = state.audio.select_sink(previous).await {
            report(&app, &format!("Restoring audio output: {recovery}"));
        }
        return Err(error.to_string());
    }
    *state.config.lock().unwrap() = next;
    Ok(new_audio)
}
