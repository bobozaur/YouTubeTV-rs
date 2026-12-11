use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};

use gtk::{gdk, glib, prelude::*};
use tauri::{
    menu::{MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::app::desktop_action;

const PLAYER: &str = "player";
const SETTINGS: &str = "settings";
const SETTINGS_URL: &str = "tauri://localhost/settings.html";
const TRAY: &str = "receiver";

#[derive(Default)]
struct Desktop {
    tray_status: OnceLock<MenuItem<tauri::Wry>>,
    minimized: AtomicBool,
    playback_fullscreen: AtomicBool,
}

/// Install on the GTK thread after creating the hidden player and before navigating it.
pub fn install(app: &AppHandle, window: &WebviewWindow) -> anyhow::Result<()> {
    let native = window.gtk_window()?;
    app.manage(Desktop::default());
    if let Err(error) = install_tray(app) {
        eprintln!("[YouTubeTV] Tray unavailable: {error}");
    }
    keyboard_shortcuts(app, &native, true);
    let screen = native.display().default_screen();
    let player = native.downgrade();
    let action_app = app.clone();
    screen.connect_monitors_changed(move |_| {
        let desktop = action_app.state::<Desktop>();
        if desktop.playback_fullscreen.load(Ordering::Relaxed) && player_presented(&action_app) {
            if let Some(window) = player
                .upgrade()
                .filter(|window| !surface_state(window).contains(gdk::WindowState::FULLSCREEN))
            {
                // A compositor can decline fullscreen while the output is powered off.
                window.fullscreen();
            }
        }
    });

    let action_app = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            desktop_action(&action_app, "hide");
        }
        WindowEvent::Destroyed => desktop_action(&action_app, "player-destroyed"),
        _ => {}
    });
    let action_app = app.clone();
    native.connect_window_state_event(move |window, event| {
        if event.changed_mask().contains(gdk::WindowState::ICONIFIED) && window.is_visible() {
            let minimized = event
                .new_window_state()
                .contains(gdk::WindowState::ICONIFIED);
            let was_minimized = action_app
                .state::<Desktop>()
                .minimized
                .swap(minimized, Ordering::Relaxed);
            if minimized && !was_minimized {
                action_app
                    .state::<Desktop>()
                    .playback_fullscreen
                    .store(false, Ordering::Relaxed);
                desktop_action(&action_app, "manual-minimize");
            }
        }
        glib::Propagation::Proceed
    });
    Ok(())
}

fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::new(app, "Connecting", false, None::<&str>)?;
    let menu = MenuBuilder::new(app)
        .item(&status)
        .text("show", "Show")
        .text("hide", "Hide")
        .separator()
        .text("toggle", "Play / Pause")
        .text("next", "Next")
        .text("previous", "Previous")
        .separator()
        .text("settings", "Settings…")
        .text("quit", "Quit")
        .build()?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .title("YouTubeTV")
        .tooltip("YouTubeTV — Connecting")
        .menu(&menu)
        .on_menu_event(|app, event| desktop_action(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                desktop_action(tray.app_handle(), "show");
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    let _ = app.state::<Desktop>().tray_status.set(status);
    Ok(())
}

pub fn refresh_tray(app: &AppHandle, status: &str) -> tauri::Result<()> {
    if let Some(desktop) = app.try_state::<Desktop>() {
        if let Some(item) = desktop.tray_status.get() {
            item.set_text(status)?;
        }
    }
    if let Some(tray) = app.tray_by_id(TRAY) {
        tray.set_tooltip(Some(format!("YouTubeTV — {status}")))?;
    }
    Ok(())
}

pub fn show(app: &AppHandle, fullscreen: bool, show_hidden: bool) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(PLAYER) else {
        return Ok(());
    };
    if !show_hidden && !player_presented(app) {
        return Ok(());
    }
    let native = window.gtk_window()?;
    let desktop = app.state::<Desktop>();
    desktop
        .playback_fullscreen
        .store(fullscreen, Ordering::Relaxed);
    if fullscreen {
        native.fullscreen();
    }
    if show_hidden {
        let was_minimized = desktop.minimized.swap(false, Ordering::Relaxed);
        native.set_focus_on_map(true);
        // GTK cannot undo iconification on every Wayland compositor. Remap in that case.
        if was_minimized {
            native.hide();
        }
        native.deiconify();
        native.show_all();
    }
    native.present_with_time(gtk::current_event_time());
    Ok(())
}

pub fn hide(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(PLAYER) {
        let desktop = app.state::<Desktop>();
        desktop.playback_fullscreen.store(false, Ordering::Relaxed);
        desktop.minimized.store(false, Ordering::Relaxed);
        window.gtk_window()?.hide();
    }
    Ok(())
}

pub fn player_presented(app: &AppHandle) -> bool {
    app.try_state::<Desktop>()
        .is_some_and(|desktop| !desktop.minimized.load(Ordering::Relaxed))
        && app
            .get_webview_window(PLAYER)
            .and_then(|window| window.gtk_window().ok())
            .is_some_and(|native| {
                native.is_visible() && !surface_state(&native).contains(gdk::WindowState::ICONIFIED)
            })
}

pub fn open_settings(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(SETTINGS) {
        window
            .gtk_window()?
            .present_with_time(gtk::current_event_time());
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App("settings.html".into()))
        .title("YouTubeTV Settings")
        .inner_size(560.0, 500.0)
        .min_inner_size(360.0, 360.0)
        .devtools(false)
        .on_navigation(settings_url)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()?;
    keyboard_shortcuts(app, &window.gtk_window()?, false);
    Ok(())
}

fn settings_url(url: &Url) -> bool {
    url.as_str() == SETTINGS_URL
}

pub fn trusted_settings(window: &WebviewWindow) -> bool {
    window.label() == SETTINGS && window.url().is_ok_and(|url| settings_url(&url))
}

fn keyboard_shortcuts(app: &AppHandle, window: &gtk::ApplicationWindow, player: bool) {
    use gdk::{keys::constants, ModifierType};
    let app = app.clone();
    window.connect_key_press_event(move |window, event| {
        match (
            event.keyval().to_lower(),
            event.state() & gtk::accelerator_get_default_mod_mask(),
        ) {
            (constants::q, ModifierType::CONTROL_MASK) => desktop_action(&app, "quit"),
            (constants::comma, ModifierType::CONTROL_MASK) => desktop_action(&app, "settings"),
            (constants::F11, modifiers) if player && modifiers.is_empty() => {
                app.state::<Desktop>()
                    .playback_fullscreen
                    .store(false, Ordering::Relaxed);
                if surface_state(window).contains(gdk::WindowState::FULLSCREEN) {
                    window.unfullscreen();
                } else {
                    window.fullscreen();
                }
            }
            _ => return glib::Propagation::Proceed,
        }
        glib::Propagation::Stop
    });
}

fn surface_state(window: &gtk::ApplicationWindow) -> gdk::WindowState {
    window
        .window()
        .map_or_else(gdk::WindowState::empty, |surface| surface.state())
}
