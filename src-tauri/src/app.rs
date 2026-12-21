mod settings;

use crate::{
    audio::{AudioState, SystemAudio},
    config::{self, Config, ConfigStore, ReceiverIdentity},
    desktop,
    dial::{DialPage, DialServer},
    hooks::PlaybackHook,
    inhibit::PlaybackInhibitor,
    media,
    playback::{
        MediaTrack, PageCommand, PageEvent, PlaybackCoordinator, PlaybackEffects,
        PlaybackObservation, PlaybackStart, PlaybackWindowAction,
    },
    webview,
};
use serde_json::Value;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot, watch, Mutex as AsyncMutex};

struct Status {
    page: &'static str,
    controllers: Option<u32>,
    last_error: Option<String>,
}

struct PendingPause {
    id: String,
    document: u32,
    result: oneshot::Sender<bool>,
}

struct Receiver {
    config_home: PathBuf,
    store: ConfigStore,
    config: Mutex<Config>,
    updates: AsyncMutex<()>,
    audio: SystemAudio,
    on_play: Option<Arc<PlaybackHook>>,
    inhibitor: PlaybackInhibitor,
    playback: Mutex<PlaybackCoordinator>,
    pause_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pending_pause: Mutex<Option<PendingPause>>,
    playback_starts: mpsc::Sender<PlaybackStart>,
    media: watch::Sender<Option<MediaTrack>>,
    status: Mutex<Status>,
    page: DialPage,
    dial: AsyncMutex<Option<DialServer>>,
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
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let audio_app = handle.clone();
            let audio_log = handle.clone();
            let audio = SystemAudio::new(
                audio_id,
                move |state| volume_feedback(&audio_app, &state),
                move |message| report(&audio_log, &message),
            );
            let inhibit_log = handle.clone();
            let inhibitor = PlaybackInhibitor::new(move |message| report(&inhibit_log, &message));
            config::set_autostart(&config_home, config.autostart)?;
            let (media, media_input) = watch::channel(None);
            let (playback_starts, starts) = mpsc::channel(16);
            app.manage(Receiver {
                config_home,
                store,
                config: Mutex::new(config.clone()),
                updates: AsyncMutex::new(()),
                audio,
                on_play: PlaybackHook::new(config.hooks.on_play.clone()).map(Arc::new),
                inhibitor,
                playback: Mutex::new(PlaybackCoordinator::default()),
                pause_timer: Mutex::new(None),
                pending_pause: Mutex::new(None),
                playback_starts,
                media,
                status: Mutex::new(Status {
                    page: "Connecting",
                    controllers: None,
                    last_error: None,
                }),
                page: DialPage::default(),
                dial: AsyncMutex::new(None),
                quitting: AtomicBool::new(false),
            });
            let window = webview::create(&handle)?;
            desktop::install(&handle, &window)?;
            let media_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                let commands = media_app.clone();
                let transport = media_app.clone();
                if let Err(error) = media::serve(
                    media_input,
                    starts,
                    move |cmd| {
                        if let Err(error) = send(&commands, &cmd) {
                            report(&commands, &error);
                        }
                    },
                    move || {
                        let handle = transport.clone();
                        async move { confirm_pause(&handle).await }
                    },
                )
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
    if let Err(error) = state.audio.read().await {
        report(app, &error);
    }
    Ok(())
}

async fn start_dial(app: &AppHandle, identity: &ReceiverIdentity) -> Result<DialServer, String> {
    let name = std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .filter(|hostname| !hostname.trim().is_empty())
        .map_or_else(
            || "YouTubeTV".into(),
            |hostname| format!("YouTubeTV on {}", hostname.trim()),
        );
    let handle = app.clone();
    DialServer::start(
        &identity.uuid,
        &name,
        app.state::<Receiver>().page.clone(),
        move |delivery| {
            send_to_document(
                &handle,
                delivery.document,
                &PageCommand::Pair {
                    id: delivery.id.clone(),
                    parameters: delivery.parameters.clone(),
                    confirm_only: delivery.confirm_only,
                },
            )
        },
    )
    .await
    .map_err(|error| format!("Phone discovery: {error}"))
}

fn send(app: &AppHandle, command: &PageCommand) -> Result<(), String> {
    if let Some(document) = app.state::<Receiver>().page.document() {
        send_to_document(app, document, command)?;
    }
    Ok(())
}

fn send_to_document(app: &AppHandle, document: u32, command: &PageCommand) -> Result<(), String> {
    let window = app
        .get_webview_window("player")
        .ok_or("Receiver window is unavailable")?;
    let command = serde_json::to_value(command).map_err(|error| error.to_string())?;
    webview::send(&window, document, &command).map_err(|error| error.to_string())
}

async fn confirm_pause(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<Receiver>();
    let id = uuid::Uuid::new_v4().to_string();
    let (result, confirmation) = oneshot::channel();
    let document = {
        let mut pending = state.pending_pause.lock().unwrap();
        if pending.is_some() {
            return Err("A receiver pause is already pending".into());
        }
        let document = state
            .page
            .ready_document()
            .ok_or("The receiver page is unavailable")?;
        *pending = Some(PendingPause {
            id: id.clone(),
            document,
            result,
        });
        document
    };
    let result =
        match send_to_document(app, document, &PageCommand::ConfirmPause { id: id.clone() }) {
            Ok(()) => tokio::time::timeout(Duration::from_secs(2), confirmation).await,
            Err(error) => {
                state
                    .pending_pause
                    .lock()
                    .unwrap()
                    .take_if(|pending| pending.id == id);
                return Err(error);
            }
        };
    state
        .pending_pause
        .lock()
        .unwrap()
        .take_if(|pending| pending.id == id);
    match result {
        Ok(Ok(true)) => Ok(()),
        Ok(Ok(false)) => Err("The receiver page did not pause playback".into()),
        Ok(Err(_)) => Err("The receiver page changed before confirming pause".into()),
        Err(_) => Err("The receiver page timed out confirming pause".into()),
    }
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
    if let Some(start) = effects.on_play {
        eprintln!("[YouTubeTV] Playback confirmed");
        if let Err(error) = state.playback_starts.try_send(start) {
            report(app, &format!("Could not publish playback start: {error}"));
        }
        if let Some(hook) = state.on_play.clone() {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                match hook.run().await {
                    Ok(()) => eprintln!("[YouTubeTV] onPlay hook finished"),
                    Err(error) => report(&handle, &error),
                }
            });
        }
    }
    if let Some(active) = effects.playing {
        state.inhibitor.set_playing(active);
    }
    match effects.window {
        Some(PlaybackWindowAction::Show) => {
            let show_on_play = state.config.lock().unwrap().window.show_on_play;
            ui(app, move |app| desktop::show(app, true, show_on_play));
        }
        Some(PlaybackWindowAction::Hide) => ui(app, desktop::hide),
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
    match raw["type"].as_str() {
        Some("navigation") => {
            state.page.navigate();
            state.pending_pause.lock().unwrap().take();
            return;
        }
        Some("navigation-cancelled") => {
            state.page.cancel_navigation();
            return;
        }
        Some("committed") => {
            let document = raw["document"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok());
            if let Some(url) = raw["url"].as_str() {
                state.page.commit(document, url);
            }
        }
        Some("offline") => state.page.offline(),
        _ => {
            let Some(document) = raw["document"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
            else {
                return;
            };
            if state.page.document() != Some(document) {
                return;
            }
            let Ok(event) = serde_json::from_value::<PageEvent>(raw["event"].clone()) else {
                return;
            };
            match event {
                PageEvent::Ready { build } => {
                    eprintln!(
                        "[YouTubeTV] TV document ready ({})",
                        build.as_deref().unwrap_or("build ID unavailable")
                    );
                    // Load the current OS volume before DIAL can release a pairing code.
                    if let Some(audio) = state.audio.current() {
                        volume_feedback(app, &audio);
                    }
                    if state.page.page_ready(document) {
                        state.status.lock().unwrap().page = "Ready";
                    }
                }
                PageEvent::PairResult { id, registered } => {
                    if state.page.pair_result(document, &id, registered) && registered {
                        eprintln!("[YouTubeTV] DIAL pairing registered");
                    }
                    return;
                }
                PageEvent::PlayRequested => {
                    eprintln!("[YouTubeTV] Play requested");
                    let effects = state
                        .playback
                        .lock()
                        .unwrap()
                        .play_requested(Instant::now());
                    apply(app, effects);
                    return;
                }
                PageEvent::PauseResult { id, paused } => {
                    let mut pending = state.pending_pause.lock().unwrap();
                    if let Some(request) = pending.take_if(|request| {
                        request.document == document
                            && request.id == id
                            && state.page.ready_document() == Some(document)
                    }) {
                        let _ = request.result.send(paused);
                    }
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
                    eprintln!("[YouTubeTV] Final controller departed");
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
    state.pending_pause.lock().unwrap().take();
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
            ui(app, |app| desktop::show(app, false, true));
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
}

fn quit(app: &AppHandle, code: i32) {
    let state = app.state::<Receiver>();
    if state.quitting.swap(true, Ordering::AcqRel) {
        return;
    }
    state.page.offline();
    state.pending_pause.lock().unwrap().take();
    state.audio.stop();
    if let Some(hook) = &state.on_play {
        hook.stop();
    }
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
        handle.exit(code);
    });
}
