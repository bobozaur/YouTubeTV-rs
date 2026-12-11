use super::{desktop_action, report, Receiver};
use crate::{audio::AudioState, config, desktop};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, WebviewWindow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Preferences {
    autostart: bool,
    show_on_play: bool,
}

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
    let audio = state
        .audio
        .read()
        .await
        .ok()
        .or_else(|| state.audio.current());
    let config = state.config.lock().unwrap();
    Ok(json!({
        "preferences": {
            "autostart":config.autostart,
            "showOnPlay":config.window.show_on_play,
        },
        "audio":audio,
    }))
}

#[tauri::command]
pub(super) async fn settings_save(
    window: WebviewWindow,
    app: AppHandle,
    preferences: Preferences,
) -> Result<(), String> {
    trusted(&window)?;
    let state = app.state::<Receiver>();
    let _operation = state.updates.lock().await;
    let previous = state.config.lock().unwrap().clone();
    let mut next = previous.clone();
    next.autostart = preferences.autostart;
    next.window.show_on_play = preferences.show_on_play;
    if previous == next {
        return Ok(());
    }
    let launcher = if previous.autostart != next.autostart {
        config::set_autostart(&state.config_home, next.autostart)
            .map_err(|error| error.to_string())?
    } else {
        None
    };
    if let Err(error) = state.store.save(&next) {
        if let Some(change) = launcher {
            if let Err(recovery) = change.restore() {
                report(&app, &format!("Restoring login startup: {recovery}"));
            }
        }
        return Err(error.to_string());
    }
    *state.config.lock().unwrap() = next;
    Ok(())
}

#[tauri::command]
pub(super) async fn settings_command(
    window: WebviewWindow,
    app: AppHandle,
    command: String,
) -> Result<(), String> {
    trusted(&window)?;
    match command.as_str() {
        "show" | "play" | "pause" => {
            desktop_action(&app, &command);
            Ok(())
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
