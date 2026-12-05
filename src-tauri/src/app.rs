mod settings;

use crate::{
    audio::{AudioState, SystemAudio},
    config::{
        self, Config, ConfigStore, ReceiverConfig, WindowBackend, WindowBounds, WindowConfig,
    },
    control::{Action, ControlServer, Reply},
    desktop,
    dial::{DialPage, DialServer},
    media,
    playback::{
        MediaTrack, PageCommand, PageEvent, PageProtocol, PlaybackCoordinator, PlaybackEffects,
        PlaybackObservation, PlaybackPhase, PlaybackWindowAction,
    },
    tv::{PlaybackInhibitor, TvPower},
    webview,
};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{watch, Mutex as AsyncMutex};

struct Status {
    page: &'static str,
    controllers: Option<u32>,
    last_error: Option<String>,
}

struct Receiver {
    config_home: PathBuf,
    store: ConfigStore,
    config: Mutex<Config>,
    active_backend: WindowBackend,
    updates: AsyncMutex<()>,
    audio: SystemAudio,
    tv: TvPower,
    inhibitor: PlaybackInhibitor,
    playback: Mutex<PlaybackCoordinator>,
    pause_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    media: watch::Sender<Option<MediaTrack>>,
    status: Mutex<Status>,
    page: DialPage,
    dial: AsyncMutex<Option<DialServer>>,
    control: AsyncMutex<Option<ControlServer>>,
    quitting: AtomicBool,
}

pub fn run(
    config_home: PathBuf,
    store: ConfigStore,
    config: Config,
    audio_id: String,
    open_settings: bool,
) -> anyhow::Result<i32> {
    let instance = tauri_plugin_single_instance::init(|app, arguments, _| {
        if arguments.iter().any(|arg| arg == "--settings") {
            desktop_action(app, "settings");
        }
    });
    let application = tauri::Builder::default()
        .plugin(instance)
        .invoke_handler(tauri::generate_handler![
            settings::settings_load,
            settings::settings_save,
            settings::settings_command,
            settings::settings_volume,
            settings::settings_mute,
            settings::settings_output,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let audio_app = handle.clone();
            let audio_log = handle.clone();
            let audio = SystemAudio::new(
                audio_id,
                config.audio.output_sink.clone(),
                move |state| volume_feedback(&audio_app, &state),
                move |message| report(&audio_log, &message),
            )?;
            let tv = TvPower::default();
            tv.configure(&config.tv)?;
            let inhibit_log = handle.clone();
            let inhibitor = PlaybackInhibitor::new(move |message| report(&inhibit_log, &message));
            config::set_autostart(&config_home, config.autostart)?;
            let (media, media_input) = watch::channel(None);
            app.manage(Receiver {
                config_home,
                store,
                config: Mutex::new(config.clone()),
                active_backend: config.window.backend,
                updates: AsyncMutex::new(()),
                audio,
                tv,
                inhibitor,
                playback: Mutex::new(PlaybackCoordinator::new(config.window.hide_on_pause)),
                pause_timer: Mutex::new(None),
                media,
                status: Mutex::new(Status {
                    page: "Connecting",
                    controllers: None,
                    last_error: None,
                }),
                page: DialPage::default(),
                dial: AsyncMutex::new(None),
                control: AsyncMutex::new(None),
                quitting: AtomicBool::new(false),
            });
            let window = webview::create(&handle)?;
            desktop::install(&handle, &window, &config.window)?;
            let media_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                let commands = media_app.clone();
                if let Err(error) = media::serve(media_input, move |cmd| {
                    if let Err(error) = send(&commands, &cmd) {
                        report(&commands, &error);
                    }
                })
                .await
                {
                    report(&media_app, &format!("Desktop media controls: {error}"));
                }
            });
            tauri::async_runtime::spawn(async move {
                if let Err(error) = start_services(&handle).await {
                    eprintln!("[YouTubeTV] Receiver startup failed: {error}");
                    quit(&handle, 1);
                }
            });
            if open_settings {
                desktop::open_settings(app.handle())?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())?;
    Ok(application.run_return(|_, _| {}))
}

async fn start_services(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Receiver>();
    let _operation = state.updates.lock().await;
    if state.quitting.load(Ordering::Acquire) {
        return Ok(());
    }
    let receiver = state.config.lock().unwrap().receiver.clone();
    let dial = start_dial(app, &receiver).await?;
    eprintln!(
        "[YouTubeTV] Phone discovery listening on port {}",
        dial.port()
    );
    *state.dial.lock().await = Some(dial);
    let handle = app.clone();
    *state.control.lock().await = Some(
        ControlServer::start(move |action| {
            let handle = handle.clone();
            async move {
                if let Err(error) = action_request(&handle, action).await {
                    return Reply::failure(error);
                }
                Reply::success(handle.state::<Receiver>().page.is_running())
            }
        })
        .await
        .map_err(|error| error.to_string())?,
    );
    if let Err(error) = state.audio.read().await {
        report(app, &error);
    }
    Ok(())
}

async fn start_dial(app: &AppHandle, config: &ReceiverConfig) -> Result<DialServer, String> {
    let handle = app.clone();
    DialServer::start(
        &config.uuid,
        &config.name,
        config.port,
        &config.interface_name,
        app.state::<Receiver>().page.clone(),
        move |parameters, register_only| {
            send(
                &handle,
                &PageCommand::Pair {
                    parameters,
                    register_only,
                },
            )
        },
    )
    .await
    .map_err(|error| format!("Phone discovery: {error}"))
}

fn send(app: &AppHandle, command: &PageCommand) -> Result<(), String> {
    let window = app
        .get_webview_window("player")
        .ok_or("Receiver window is unavailable")?;
    let command = serde_json::to_value(command).map_err(|error| error.to_string())?;
    webview::send(&window, &command).map_err(|error| error.to_string())
}

fn volume_feedback(app: &AppHandle, state: &AudioState) {
    if app.get_webview_window("player").is_some() {
        if let Err(error) = send(
            app,
            &PageCommand::SystemVolume {
                volume: state.volume,
                muted: state.muted,
            },
        ) {
            report(app, &error);
        }
    }
}

fn report(app: &AppHandle, message: &str) {
    if let Some(state) = app.try_state::<Receiver>() {
        let mut status = state.status.lock().unwrap();
        if status.last_error.as_deref() == Some(message) {
            return;
        }
        status.last_error = Some(message.to_owned());
    }
    eprintln!("[YouTubeTV] {message}");
}

fn refresh(app: &AppHandle) {
    let state = app.state::<Receiver>();
    let text = {
        let status = state.status.lock().unwrap();
        match status.controllers {
            None => status.page.to_owned(),
            Some(1) => format!("{} · 1 controller", status.page),
            Some(count) => format!("{} · {count} controllers", status.page),
        }
    };
    if let Err(error) = desktop::refresh_tray(app, &text) {
        report(app, &error.to_string());
    }
}

pub fn window_config(app: &AppHandle) -> WindowConfig {
    app.state::<Receiver>()
        .config
        .lock()
        .unwrap()
        .window
        .clone()
}

fn ui(app: &AppHandle, f: impl FnOnce(&AppHandle) -> tauri::Result<()> + Send + 'static) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        if let Err(error) = f(&handle) {
            report(&handle, &error.to_string());
        }
    }) {
        report(app, &error.to_string());
    }
}

fn apply(app: &AppHandle, effects: PlaybackEffects) {
    let state = app.state::<Receiver>();
    if effects.wake {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = handle.state::<Receiver>().tv.wake().await {
                report(&handle, &error);
            }
        });
    }
    if let Some(active) = effects.playing {
        state.inhibitor.set_playing(active);
    }
    match effects.window {
        Some(PlaybackWindowAction::Show) => {
            ui(app, |app| desktop::show(app, &window_config(app), false))
        }
        Some(PlaybackWindowAction::Hide) => ui(app, desktop::hide),
        Some(PlaybackWindowAction::Minimize) => ui(app, desktop::minimize),
        None => (),
    }
}

fn observe(app: &AppHandle, observation: PlaybackObservation) {
    let state = app.state::<Receiver>();
    let (effects, deadline) = {
        let mut playback = state.playback.lock().unwrap();
        (
            playback.observe(observation, Instant::now()),
            playback.deadline(),
        )
    };
    let mut timer = state.pause_timer.lock().unwrap();
    if let Some(timer) = timer.take() {
        timer.abort();
    }
    if let Some(deadline) = deadline {
        let handle = app.clone();
        *timer = Some(tauri::async_runtime::spawn(async move {
            tokio::time::sleep_until(deadline.into()).await;
            ui(&handle, |app| {
                let effects = app
                    .state::<Receiver>()
                    .playback
                    .lock()
                    .unwrap()
                    .tick(Instant::now());
                apply(app, effects);
                Ok(())
            });
        }));
    }
    drop(timer);
    apply(app, effects);
}

pub fn on_page_event(app: &AppHandle, raw: Value) {
    let Some(state) = app.try_state::<Receiver>() else {
        return;
    };
    if state.quitting.load(Ordering::Acquire) {
        return;
    }
    match raw.get("type").and_then(Value::as_str) {
        Some(
            stage @ ("navigation"
            | "redirect"
            | "navigation-cancelled"
            | "pair-in-place"
            | "pair-failed"),
        ) => {
            if let Some(url) = raw.get("url").and_then(Value::as_str) {
                match stage {
                    "navigation" => state.page.navigate(url),
                    "navigation-cancelled" => {
                        state.page.cancel_navigation(url);
                        return;
                    }
                    "redirect" => {
                        state.page.redirect(url);
                        return;
                    }
                    "pair-failed" => {
                        state.page.pair_failed(url);
                        return;
                    }
                    _ => {
                        state.page.pair_in_place(url);
                        return;
                    }
                }
            }
        }
        Some("offline") => state.page.page_ready(false),
        _ => {
            let Ok(event) = serde_json::from_value::<PageEvent>(raw) else {
                return;
            };
            match event {
                PageEvent::Ready {
                    protocol,
                    build,
                    detail,
                } => {
                    let ready = protocol != PageProtocol::Unsupported;
                    eprintln!("[YouTubeTV] TV client {build}: {protocol:?}");
                    if let Some(detail) = detail {
                        report(app, &detail);
                    }
                    state.page.page_ready(ready);
                    if !ready {
                        state.media.send_replace(None);
                    }
                    state.status.lock().unwrap().page = if ready {
                        "Ready"
                    } else {
                        "YouTube compatibility update needed"
                    };
                    if let Some(audio) = state.audio.current() {
                        volume_feedback(app, &audio);
                    }
                }
                PageEvent::PlayRequested => {
                    let effects = state.playback.lock().unwrap().play_requested();
                    apply(app, effects);
                    return;
                }
                PageEvent::Playback(observation) => {
                    observe(app, observation);
                    return;
                }
                PageEvent::Volume {
                    percent,
                    delta,
                    muted,
                } => {
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = handle.state::<Receiver>();
                        let result = async {
                            if let Some(delta) = delta {
                                state.audio.adjust_volume(delta).await?;
                            } else if let Some(percent) = percent {
                                state.audio.set_volume(percent).await?;
                            }
                            if let Some(muted) = muted {
                                state.audio.set_mute(muted).await?;
                            }
                            Ok::<_, String>(())
                        }
                        .await;
                        if let Err(error) = result {
                            report(&handle, &error);
                        }
                    });
                    return;
                }
                PageEvent::Controllers { count, known } => {
                    state.status.lock().unwrap().controllers = known.then_some(count)
                }
                PageEvent::FinalDisconnect => {
                    if let Err(error) = send(app, &PageCommand::Pause) {
                        report(app, &error);
                    }
                    let effects = state.playback.lock().unwrap().final_disconnect();
                    apply(app, effects);
                    state.media.send_replace(None);
                    return;
                }
                PageEvent::Diagnostic { code } => {
                    report(app, &code);
                    return;
                }
                PageEvent::Media { track } => {
                    state.media.send_replace(track);
                    return;
                }
            }
            refresh(app);
            return;
        }
    }
    let mut status = state.status.lock().unwrap();
    status.page = if raw["type"] == "offline" {
        "Offline — reconnecting"
    } else {
        "Connecting"
    };
    status.controllers = None;
    drop(status);
    state.media.send_replace(None);
    let effects = state.playback.lock().unwrap().stop();
    apply(app, effects);
    refresh(app);
}

pub fn desktop_action(app: &AppHandle, action: &str) {
    let Some(state) = app.try_state::<Receiver>() else {
        return;
    };
    if state.quitting.load(Ordering::Acquire) {
        return;
    }
    let command = match action {
        "show" => {
            state.playback.lock().unwrap().user_shown();
            ui(app, |app| desktop::show(app, &window_config(app), true));
            return;
        }
        "hide" | "manual-minimize" => {
            state.playback.lock().unwrap().user_hidden();
            if action == "hide" {
                ui(app, desktop::hide);
            }
            return;
        }
        "settings" => {
            ui(app, desktop::open_settings);
            return;
        }
        "quit" => {
            quit(app, 0);
            return;
        }
        "player-destroyed" => {
            eprintln!("[YouTubeTV] Receiver window closed unexpectedly");
            quit(app, 1);
            return;
        }
        "toggle" => PageCommand::Toggle,
        "play" => PageCommand::Play,
        "pause" => PageCommand::Pause,
        "next" => PageCommand::Next,
        "previous" => PageCommand::Previous,
        _ => return,
    };
    if let Err(error) = send(app, &command) {
        report(app, &error);
    }
    if command == PageCommand::Pause {
        ui(app, |app| {
            observe(
                app,
                PlaybackObservation {
                    phase: PlaybackPhase::Paused,
                    intentional: true,
                    has_next: None,
                },
            );
            Ok(())
        });
    }
}

async fn action_request(app: &AppHandle, action: Action) -> Result<(), String> {
    let state = app.state::<Receiver>();
    match action {
        Action::TvOn | Action::TvOff => {
            if !state.config.lock().unwrap().tv.enabled {
                return Err("TV integration is disabled".into());
            }
            if action == Action::TvOn {
                state.tv.on().await
            } else {
                state.tv.off().await
            }
        }
        Action::Quit => {
            let handle = app.clone();
            // The local client must receive its acknowledgement before its socket closes.
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                quit(&handle, 0);
            });
            Ok(())
        }
        Action::Status => Ok(()),
        _ => {
            desktop_action(app, action.as_str());
            Ok(())
        }
    }
}

pub fn remember_bounds(app: &AppHandle, bounds: WindowBounds, display_id: Option<i32>) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<Receiver>();
        let _operation = state.updates.lock().await;
        if state.quitting.load(Ordering::Acquire) {
            return;
        }
        let mut config = state.config.lock().unwrap();
        if config.window.display_id != display_id || config.window.bounds == Some(bounds) {
            return;
        }
        let mut changed = config.clone();
        changed.window.bounds = Some(bounds);
        match state.store.save(&changed) {
            Ok(()) => *config = changed,
            Err(error) => {
                drop(config);
                report(&handle, &error.to_string());
            }
        }
    });
}

fn quit(app: &AppHandle, code: i32) {
    let state = app.state::<Receiver>();
    if state.quitting.swap(true, Ordering::AcqRel) {
        return;
    }
    state.page.page_ready(false);
    state.audio.stop();
    state.tv.stop();
    state.inhibitor.stop();
    if let Some(timer) = state.pause_timer.lock().unwrap().take() {
        timer.abort();
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<Receiver>();
        let _operation = state.updates.lock().await;
        if let Some(dial) = state.dial.lock().await.take() {
            dial.stop().await;
        }
        if let Some(control) = state.control.lock().await.take() {
            control.stop().await;
        }
        handle.exit(code);
    });
}
