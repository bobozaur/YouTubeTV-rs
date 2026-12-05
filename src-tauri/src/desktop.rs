use std::{
    cell::RefCell,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use gtk::{gdk, glib, prelude::*};
use serde_json::{json, Value};
use tauri::{
    menu::{MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::{
    app::{desktop_action, remember_bounds, window_config},
    config::{WindowBounds, WindowConfig},
};

const PLAYER: &str = "player";
const SETTINGS: &str = "settings";
const SETTINGS_URL: &str = "tauri://localhost/settings.html";
const TRAY: &str = "receiver";
const SAVE_DELAY: Duration = Duration::from_millis(500);

#[derive(Default)]
struct Desktop {
    tray_status: OnceLock<MenuItem<tauri::Wry>>,
    minimized: AtomicBool,
    layout_changed: Mutex<Option<Instant>>,
}

/// Install on the GTK thread after creating the hidden player and before navigating it.
pub fn install(
    app: &AppHandle,
    window: &WebviewWindow,
    config: &WindowConfig,
) -> anyhow::Result<()> {
    let native = window.gtk_window()?;
    app.manage(Desktop::default());
    if let Err(error) = install_tray(app) {
        eprintln!("[YouTubeTV] Tray unavailable: {error}");
    }
    apply_placement(app, &native, config);
    watch_placement(app, &native);
    keyboard_shortcuts(app, &native, true);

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

pub fn show(app: &AppHandle, config: &WindowConfig, manual: bool) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(PLAYER) else {
        return Ok(());
    };
    let native = window.gtk_window()?;
    let focus = manual || config.focus_on_play;
    let reveal = manual || config.show_on_play;
    if reveal {
        let was_minimized = app
            .state::<Desktop>()
            .minimized
            .swap(false, Ordering::Relaxed);
        native.set_focus_on_map(focus);
        // A Wayland compositor can iconify a surface without reporting its state to GTK.
        if was_minimized && !has_global_position(&native) {
            native.hide();
        }
        native.deiconify();
        native.show_all();
    }
    // GTK may still report the old iconified state until the compositor answers.
    if reveal || player_presented(app) {
        if !manual && config.fullscreen_on_play {
            fullscreen(&native, config.display_id);
        }
        if focus {
            native.present_with_time(gtk::current_event_time());
        }
    }
    Ok(())
}

pub fn hide(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(PLAYER) {
        app.state::<Desktop>()
            .minimized
            .store(false, Ordering::Relaxed);
        window.gtk_window()?.hide();
    }
    Ok(())
}

pub fn minimize(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(PLAYER) {
        let native = window.gtk_window()?;
        if native.is_visible() {
            app.state::<Desktop>()
                .minimized
                .store(true, Ordering::Relaxed);
            native.iconify();
        }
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
        .inner_size(780.0, 850.0)
        .min_inner_size(540.0, 400.0)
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
                if surface_state(window).contains(gdk::WindowState::FULLSCREEN) {
                    window.unfullscreen();
                } else {
                    fullscreen(window, window_config(&app).display_id);
                }
            }
            _ => return glib::Propagation::Proceed,
        }
        glib::Propagation::Stop
    });
}

struct Display {
    index: i32,
    id: i32,
    label: String,
    area: gdk::Rectangle,
    primary: bool,
}

fn attached_displays(display: &gdk::Display) -> Vec<Display> {
    let primary = display.primary_monitor();
    let mut attached = Vec::<Display>::new();
    for index in 0..display.n_monitors() {
        let Some(monitor) = display.monitor(index) else {
            continue;
        };
        let area = monitor.workarea();
        if area.width() <= 0 || area.height() <= 0 {
            continue;
        }
        let label = monitor
            .model()
            .filter(|model| !model.is_empty())
            .map_or_else(
                || format!("Display {}", index + 1),
                |model| model.to_string(),
            );
        let identity = format!(
            "{:?}/{:?}/{}x{}",
            monitor.manufacturer(),
            monitor.model(),
            monitor.width_mm(),
            monitor.height_mm()
        );
        // GDK 3 exposes monitor metadata but no portable connector identifier. The first
        // display of a model gets the same ID across power cycles. Distinguish duplicates
        // in their enumeration order for the current layout.
        let mut id = identity.bytes().fold(0x811c_9dc5u32, |hash, byte| {
            (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
        }) as i32;
        while attached.iter().any(|entry| entry.id == id) {
            id = id.wrapping_add(1);
        }
        attached.push(Display {
            index,
            id,
            label,
            area,
            primary: primary.as_ref() == Some(&monitor),
        });
    }
    attached
}

pub fn displays(app: &AppHandle) -> Vec<Value> {
    app.get_webview_window(PLAYER)
        .and_then(|window| window.gtk_window().ok())
        .map_or_else(Vec::new, |window| {
            attached_displays(&window.display())
                .into_iter()
                .map(|display| json!({"id": display.id, "label": display.label}))
                .collect()
        })
}

fn fullscreen(window: &gtk::ApplicationWindow, preferred: Option<i32>) {
    let display = window.display();
    let selected = preferred.and_then(|id| {
        attached_displays(&display)
            .into_iter()
            .find(|monitor| monitor.id == id)
    });
    if let Some(monitor) = selected {
        window.fullscreen_on_monitor(&display.default_screen(), monitor.index);
    } else {
        window.fullscreen();
    }
}

fn surface_state(window: &gtk::ApplicationWindow) -> gdk::WindowState {
    window
        .window()
        .map_or_else(gdk::WindowState::empty, |surface| surface.state())
}

fn has_global_position(window: &gtk::ApplicationWindow) -> bool {
    window.display().type_().name() == "GdkX11Display"
}

fn intersects(bounds: WindowBounds, area: &gdk::Rectangle) -> bool {
    let (x, y) = (i64::from(bounds.x), i64::from(bounds.y));
    let (left, top) = (i64::from(area.x()), i64::from(area.y()));
    x < left + i64::from(area.width())
        && x + i64::from(bounds.width) > left
        && y < top + i64::from(area.height())
        && y + i64::from(bounds.height) > top
}

fn native_bounds(
    window: &gtk::ApplicationWindow,
    saved: Option<WindowBounds>,
) -> Option<WindowBounds> {
    let (width, height) = window.size();
    let (x, y) = if has_global_position(window) {
        window.position()
    } else {
        saved.map_or((0, 0), |bounds| (bounds.x, bounds.y))
    };
    ((320..=32_768).contains(&width)
        && (200..=32_768).contains(&height)
        && (-100_000..=100_000).contains(&x)
        && (-100_000..=100_000).contains(&y))
    .then_some(WindowBounds {
        x,
        y,
        width: width as u32,
        height: height as u32,
    })
}

/// Place on the GTK thread when the preferred display changes.
pub fn place(app: &AppHandle, config: &WindowConfig) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(PLAYER) {
        apply_placement(app, &window.gtk_window()?, config);
    }
    Ok(())
}

fn apply_placement(app: &AppHandle, window: &gtk::ApplicationWindow, config: &WindowConfig) {
    let displays = attached_displays(&window.display());
    let Some(target) = displays
        .iter()
        .find(|entry| Some(entry.id) == config.display_id)
        .or_else(|| {
            displays.iter().find(|entry| {
                config
                    .bounds
                    .is_some_and(|bounds| intersects(bounds, &entry.area))
            })
        })
        .or_else(|| displays.iter().find(|entry| entry.primary))
        .or_else(|| displays.first())
    else {
        return;
    };
    let state = surface_state(window);
    if state.contains(gdk::WindowState::FULLSCREEN) {
        if Some(target.id) == config.display_id {
            window.fullscreen_on_monitor(&window.display().default_screen(), target.index);
        }
        return;
    }
    if state.intersects(gdk::WindowState::ICONIFIED | gdk::WindowState::MAXIMIZED) {
        return;
    }

    let area = &target.area;
    let (width, height) = config.bounds.map_or((1280, 720), |bounds| {
        (bounds.width as i32, bounds.height as i32)
    });
    let width = width.min(area.width());
    let height = height.min(area.height());
    let (offset_x, offset_y) = (area.width() - width, area.height() - height);
    let (x, y) = config
        .bounds
        .filter(|bounds| intersects(*bounds, area))
        .map_or_else(
            || {
                (
                    area.x().saturating_add(offset_x / 2),
                    area.y().saturating_add(offset_y / 2),
                )
            },
            |bounds| {
                (
                    bounds.x.clamp(area.x(), area.x().saturating_add(offset_x)),
                    bounds.y.clamp(area.y(), area.y().saturating_add(offset_y)),
                )
            },
        );
    if let Ok(mut changed) = app.state::<Desktop>().layout_changed.lock() {
        *changed = Some(Instant::now());
    }
    window.resize(width, height);
    if has_global_position(window) {
        window.move_(x, y);
    }
}

fn watch_placement(app: &AppHandle, native: &gtk::ApplicationWindow) {
    let pending = Rc::new(RefCell::new(None::<glib::SourceId>));
    let configure_pending = pending.clone();
    let placement_app = app.clone();
    native.connect_configure_event(move |window, _| {
        if let Some(timer) = configure_pending.borrow_mut().take() {
            timer.remove();
        }
        let window = window.downgrade();
        let pending = configure_pending.clone();
        let app = placement_app.clone();
        let event_time = Instant::now();
        let timer = glib::timeout_add_local_once(SAVE_DELAY, move || {
            pending.borrow_mut().take();
            let Some(window) = window.upgrade() else {
                return;
            };
            if !window.is_visible()
                || app.state::<Desktop>().minimized.load(Ordering::Relaxed)
                || surface_state(&window).intersects(
                    gdk::WindowState::ICONIFIED
                        | gdk::WindowState::MAXIMIZED
                        | gdk::WindowState::FULLSCREEN,
                )
                || attached_displays(&window.display()).is_empty()
                || app
                    .state::<Desktop>()
                    .layout_changed
                    .lock()
                    .is_ok_and(|changed| {
                        changed.is_some_and(|changed| {
                            event_time.saturating_duration_since(changed) <= SAVE_DELAY
                        })
                    })
            {
                return;
            }
            let config = window_config(&app);
            if let Some(bounds) = native_bounds(&window, config.bounds)
                .filter(|bounds| Some(*bounds) != config.bounds)
            {
                remember_bounds(&app, bounds, config.display_id);
            }
        });
        *configure_pending.borrow_mut() = Some(timer);
        false
    });

    let screen = native.display().default_screen();
    let window = native.downgrade();
    let placement_app = app.clone();
    let monitor_changed = screen.connect_monitors_changed(move |_| {
        let Some(window) = window.upgrade() else {
            return;
        };
        if let Ok(mut changed) = placement_app.state::<Desktop>().layout_changed.lock() {
            *changed = Some(Instant::now());
        }
        let config = window_config(&placement_app);
        let displays = attached_displays(&window.display());
        if displays.is_empty() {
            return;
        }
        let preferred_connected = displays
            .iter()
            .any(|display| Some(display.id) == config.display_id);
        let offscreen = has_global_position(&window)
            && native_bounds(&window, config.bounds).is_some_and(|bounds| {
                !displays
                    .iter()
                    .any(|display| intersects(bounds, &display.area))
            });
        if preferred_connected || offscreen || !window.is_visible() {
            apply_placement(&placement_app, &window, &config);
        }
    });
    let monitor_changed = RefCell::new(Some(monitor_changed));
    native.connect_destroy(move |_| {
        if let Some(timer) = pending.borrow_mut().take() {
            timer.remove();
        }
        if let Some(handler) = monitor_changed.borrow_mut().take() {
            screen.disconnect(handler);
        }
    });
}
