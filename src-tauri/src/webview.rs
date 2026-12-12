use std::{
    cell::{Cell, RefCell},
    ffi::CStr,
    rc::Rc,
};

use serde_json::{json, Value};
use tauri::{
    webview::{Color, NewWindowResponse},
    AppHandle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use webkit2gtk::{
    glib::{self, prelude::*},
    LoadEvent, NetworkError, PermissionRequestExt, PolicyDecisionExt, PolicyError,
    ResponsePolicyDecision, ResponsePolicyDecisionExt, ScriptDialogType, SettingsExt,
    URIResponseExt,
    UserContentInjectedFrames::TopFrame,
    UserContentManagerExt, UserScript, UserScriptInjectionTime, WebView, WebViewExt,
};
use webkit2gtk_sys as ffi;

use crate::app::on_page_event;

const TV: &str = "https://www.youtube.com/tv";
const USER_AGENT: &str = "Mozilla/5.0 (X11; Linux i686) AppleWebKit/534.24 (KHTML, like Gecko) Chrome/11.0.696.77 Large Screen Safari/534.24 GoogleTV/092754";
const WORLD: &str = "YouTubeTVReceiver";
const CHANNEL: &str = "youtubeTV";
const TV_PATHS: &[&str] = &[
    TV,
    "https://www.youtube.com/tv?*",
    "https://www.youtube.com/tv#*",
    "https://www.youtube.com/tv/*",
];

fn allowed(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "www.youtube.com"
                    | "youtube.com"
                    | "accounts.google.com"
                    | "consent.youtube.com"
                    | "consent.google.com"
            )
        )
}

fn tv_page(url: &Url) -> bool {
    allowed(url)
        && url.host_str() == Some("www.youtube.com")
        && (url.path() == "/tv" || url.path().starts_with("/tv/"))
}

fn configure_remote(view: &WebView) -> webkit2gtk::UserContentManager {
    let manager = view
        .user_content_manager()
        .expect("Wry creates a user-content manager");
    // Remote documents need neither Tauri's initialization scripts nor its native IPC.
    manager.remove_all_scripts();
    manager.unregister_script_message_handler("ipc");
    // A permitted host can redirect elsewhere without a new navigation action.
    view.connect_decide_policy(|_, decision, _| {
        let Some(response) = decision.downcast_ref::<ResponsePolicyDecision>() else {
            return false;
        };
        if !response.is_main_frame_main_resource() {
            return false;
        }
        let Some(uri) = response.response().and_then(|response| response.uri()) else {
            return false;
        };
        if uri == "about:blank" || Url::parse(&uri).is_ok_and(|url| allowed(&url)) {
            return false;
        }
        decision.ignore();
        true
    });
    view.connect_script_dialog(|_, dialog| {
        if dialog.dialog_type() == ScriptDialogType::BeforeUnloadConfirm {
            dialog.confirm_set_confirmed(true);
        }
        true
    });
    view.connect_permission_request(|_, request| {
        request.deny();
        true
    });
    manager
}

pub fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    // Configure the per-view user-content manager before the first network navigation.
    let blank = Url::parse("about:blank").map_err(tauri::Error::InvalidUrl)?;
    let popup_blank = blank.clone();
    let popup_app = app.clone();
    let window = WebviewWindowBuilder::new(app, "player", WebviewUrl::External(blank))
        .title("YouTubeTV")
        .visible(false)
        .focused(false)
        .inner_size(1280.0, 720.0)
        .background_color(Color(16, 16, 16, 255))
        .user_agent(USER_AGENT)
        .devtools(false)
        .on_navigation(|url| url.as_str() == "about:blank" || allowed(url))
        .on_download(|_, _| false)
        .on_new_window(move |url, features| {
            if !allowed(&url) || !crate::desktop::player_presented(&popup_app) {
                return NewWindowResponse::Deny;
            }
            // Preserve window.opener and cookies through the Google account flow.
            let popup = WebviewWindowBuilder::new(
                &popup_app,
                "account",
                WebviewUrl::External(popup_blank.clone()),
            )
            .window_features(features)
            .title("YouTubeTV")
            .devtools(false)
            .user_agent(USER_AGENT)
            .on_navigation(|url| url.as_str() == "about:blank" || allowed(url))
            .on_download(|_, _| false)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .build();
            let Ok(window) = popup else {
                return NewWindowResponse::Deny;
            };
            let closing = window.clone();
            let _ = window.with_webview(move |platform| {
                let view = platform.inner();
                configure_remote(&view);
                view.connect_load_failed(|_, _, _, _| true);
                view.connect_close(move |_| {
                    let _ = closing.destroy();
                });
            });
            NewWindowResponse::Create { window }
        })
        .build()?;
    let app = app.clone();
    window.with_webview(move |platform| configure_player(&app, &platform.inner()))?;
    Ok(window)
}

pub fn send(window: &WebviewWindow, document: u32, command: &Value) -> tauri::Result<()> {
    // Evaluate in the isolated world so a command queued for a prior document
    // cannot reach a replacement page, even on the same origin.
    let script = format!("globalThis.sendReceiverCommand?.({document},{command})");
    window.with_webview(move |platform| evaluate(&platform.inner(), &script))
}

fn evaluate(view: &WebView, script: &str) {
    view.evaluate_javascript(
        script,
        Some(WORLD),
        None,
        None::<&gtk::gio::Cancellable>,
        |_| {},
    );
}

// Music can alternate between the loading background and the finished song
// details. Request full frames before the page creates its compositor, while
// keeping hardware acceleration enabled.
fn configure_player_compositing(settings: &webkit2gtk::Settings) {
    let mut status = "WebKit has no partial compositing switch, using its default";
    // SAFETY: We own the list until unref. Each in-range feature and its
    // NUL-terminated identifier are borrowed from that list. The player holds
    // the settings on the GTK thread for the duration of these calls.
    unsafe {
        let features = ffi::webkit_settings_get_all_features();
        for index in 0..ffi::webkit_feature_list_get_length(features) {
            let feature = ffi::webkit_feature_list_get(features, index);
            let id = CStr::from_ptr(ffi::webkit_feature_get_identifier(feature));
            if id != c"UseDamagingInformationForCompositing" {
                continue;
            }
            ffi::webkit_settings_set_feature_enabled(settings.as_ptr(), feature, 0);
            status = if ffi::webkit_settings_get_feature_enabled(settings.as_ptr(), feature) == 0 {
                "Player uses full-frame compositing"
            } else {
                "WebKit kept partial compositing enabled for the player"
            };
            break;
        }
        ffi::webkit_feature_list_unref(features);
    }
    eprintln!("[YouTubeTV] {status}");
}

fn configure_player(app: &AppHandle, view: &WebView) {
    let manager = configure_remote(view);
    if let Some(settings) = WebViewExt::settings(view) {
        configure_player_compositing(&settings);
        settings.set_media_playback_requires_user_gesture(false);
        settings.set_enable_mediasource(true);
        settings.set_enable_fullscreen(true);
        settings.set_javascript_can_open_windows_automatically(false);
    }
    let recovery = Rc::new(Recovery {
        delay: Cell::new(2),
        timer: RefCell::new(None),
    });

    // Wry creates a separate user-content manager for each webview, including
    // related account popups. Only this view registers the receiver channel.
    let app_handle = app.clone();
    let receiver = view.downgrade();
    // Wry also listens to *all* ordinary script-message-received signals.
    // The reply channel is distinct; WebKit automatically replies with undefined.
    manager.connect_local(
        "script-message-with-reply-received::youtubeTV",
        false,
        move |args| {
            let uri = receiver.upgrade().and_then(|view| view.uri());
            if uri
                .and_then(|uri| Url::parse(&uri).ok())
                .is_some_and(|url| tv_page(&url))
            {
                if let Ok(value) = args[1].get::<javascriptcore::Value>() {
                    if let Ok(observation) = serde_json::from_str::<Value>(&value.to_string()) {
                        on_page_event(&app_handle, observation);
                    }
                }
            }
            Some(true.to_value())
        },
    );
    if !manager.register_script_message_handler_with_reply(CHANNEL, Some(WORLD)) {
        eprintln!("[YouTubeTV] Receiver bridge registration failed");
        return;
    }
    manager.add_script(&UserScript::for_world(
        include_str!("../../dist/tauri/bridge.js"),
        TopFrame,
        UserScriptInjectionTime::Start,
        WORLD,
        TV_PATHS,
        &[],
    ));
    manager.add_script(&UserScript::new(
        include_str!("../../assets/tauri-frames.js"),
        TopFrame,
        UserScriptInjectionTime::Start,
        TV_PATHS,
        &[],
    ));
    manager.add_script(&UserScript::new(
        include_str!("../../dist/tauri/page.js"),
        TopFrame,
        UserScriptInjectionTime::Start,
        TV_PATHS,
        &[],
    ));

    let app_handle = app.clone();
    let document = Cell::new(0_u32);
    let retry = recovery.clone();
    view.connect_load_changed(move |view, event| match event {
        LoadEvent::Started => {
            retry.cancel();
            on_page_event(&app_handle, json!({"type":"navigation"}));
        }
        LoadEvent::Committed => {
            let url = view.uri().unwrap_or_default();
            let id = Url::parse(&url).ok().filter(tv_page).map(|_| {
                let id = document.get().wrapping_add(1);
                document.set(id);
                retry.delay.set(2);
                id
            });
            on_page_event(
                &app_handle,
                json!({"type":"committed","document":id,"url":url.as_str()}),
            );
            if let Some(id) = id {
                evaluate(
                    view,
                    &format!(
                        "globalThis.receiverDocument = {id}; globalThis.activateReceiver?.({id})"
                    ),
                );
            }
        }
        _ => {}
    });
    let retry = recovery.clone();
    let app_handle = app.clone();
    view.connect_decide_policy(move |view, decision, _| {
        let Some(response) = decision.downcast_ref::<ResponsePolicyDecision>() else {
            return false;
        };
        if !response.is_main_frame_main_resource() {
            return false;
        }
        let Some(response) = response.response() else {
            return false;
        };
        if response.status_code() < 400 {
            return false;
        }
        decision.ignore();
        retry.schedule(&app_handle, view);
        true
    });
    let retry = recovery.clone();
    let app_handle = app.clone();
    view.connect_load_failed(move |view, _, _, error| {
        if error.matches(NetworkError::Cancelled)
            || error.matches(PolicyError::FrameLoadInterruptedByPolicyChange)
        {
            on_page_event(&app_handle, json!({"type":"navigation-cancelled"}));
        } else {
            retry.schedule(&app_handle, view);
        }
        true // WebKit's default handler would display its stock error document.
    });
    let app_handle = app.clone();
    view.connect_web_process_terminated(move |view, _| recovery.schedule(&app_handle, view));
    view.load_uri(TV);
}

struct Recovery {
    delay: Cell<u32>,
    timer: RefCell<Option<glib::SourceId>>,
}

impl Recovery {
    fn cancel(&self) {
        if let Some(timer) = self.timer.take() {
            timer.remove();
        }
    }

    fn schedule(self: &Rc<Self>, app: &AppHandle, view: &WebView) {
        if self.timer.borrow().is_some() {
            return;
        }
        on_page_event(app, json!({"type":"offline"}));
        let delay = self.delay.get();
        self.delay.set((delay * 2).min(60));
        let recovery = self.clone();
        let receiver = view.downgrade();
        let timer = glib::timeout_add_seconds_local_once(delay, move || {
            recovery.timer.take();
            if let Some(view) = receiver.upgrade() {
                view.load_uri(TV);
            }
        });
        self.timer.replace(Some(timer));
    }
}
