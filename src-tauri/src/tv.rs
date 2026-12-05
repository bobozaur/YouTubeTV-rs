use std::{
    collections::VecDeque,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use reqwest::{Client, Url};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};

use crate::{
    audio::{native_command, run_native},
    config::{DbusBus, DbusTvConfig, HomeAssistantTvConfig, TvBackend, TvConfig},
};

const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
const POWER_TIMEOUT: Duration = Duration::from_secs(55);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TvStatus {
    On,
    Standby,
    Unknown,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum PowerAction {
    On,
    Off,
}

impl PowerAction {
    fn argument(self) -> &'static str {
        match self {
            Self::On => "on",
            Self::Off => "off",
        }
    }

    fn home_assistant_command(self) -> &'static str {
        match self {
            Self::On => "On",
            Self::Off => "Off",
        }
    }
}

enum Backend {
    Command(Vec<String>),
    Dbus(DbusTvConfig),
    HomeAssistant {
        client: Client,
        base: Url,
        config: HomeAssistantTvConfig,
    },
}

impl Backend {
    fn from_config(config: &TvConfig) -> Result<Self, String> {
        match config.backend {
            TvBackend::Command => {
                let argv = &config.command.argv;
                if argv.first().is_none_or(|program| program.trim().is_empty()) {
                    return Err("Invalid TV helper command".into());
                }
                Ok(Self::Command(argv.clone()))
            }
            TvBackend::Dbus => {
                let mut dbus = config.dbus.clone();
                validate_dbus(&mut dbus)?;
                Ok(Self::Dbus(dbus))
            }
            TvBackend::HomeAssistant => {
                let config = &config.home_assistant;
                let base = Url::parse(&config.url).map_err(|_| "Invalid Home Assistant URL")?;
                if !matches!(base.scheme(), "http" | "https")
                    || base.host().is_none()
                    || !base.username().is_empty()
                    || base.password().is_some()
                    || base.query().is_some()
                    || base.fragment().is_some()
                {
                    return Err("Invalid Home Assistant URL".into());
                }
                if !valid_entity(&config.power_script_entity, Some("script"))
                    || !valid_entity(&config.status_entity, None)
                {
                    return Err("Invalid Home Assistant entity configuration".into());
                }
                let client = Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .no_proxy()
                    .build()
                    .map_err(|_| "Home Assistant client unavailable")?;
                Ok(Self::HomeAssistant {
                    client,
                    base,
                    config: config.clone(),
                })
            }
        }
    }

    async fn power(&self, action: PowerAction) -> Result<(), String> {
        match self {
            Self::Command(argv) => {
                let expected = match action {
                    PowerAction::On => TvStatus::On,
                    PowerAction::Off => TvStatus::Standby,
                };
                if call_helper(argv, action.argument(), POWER_TIMEOUT).await? != expected {
                    return Err(format!(
                        "TV helper did not confirm {}",
                        action.home_assistant_command()
                    ));
                }
            }
            Self::Dbus(config) => {
                let method = match action {
                    PowerAction::On => config.on_method.as_deref().unwrap_or("PowerOn"),
                    PowerAction::Off => config.off_method.as_deref().unwrap_or("PowerOff"),
                };
                call_dbus(config, method, POWER_TIMEOUT).await?;
            }
            Self::HomeAssistant {
                client,
                base,
                config,
            } => {
                // Script dispatch acknowledges the operation. Status reports physical state separately.
                call_home_assistant(
                    client,
                    base,
                    config,
                    "/api/services/script/turn_on",
                    Some(json!({
                        "entity_id": config.power_script_entity,
                        "variables": { "command": action.home_assistant_command() }
                    })),
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn status(&self) -> Result<TvStatus, String> {
        match self {
            Self::Command(argv) => call_helper(argv, "status", STATUS_TIMEOUT).await,
            Self::Dbus(config) => {
                let method = config.status_method.as_deref().unwrap_or("PowerStatus");
                let response = call_dbus(config, method, STATUS_TIMEOUT).await?;
                let reply: Value =
                    serde_json::from_slice(&response).map_err(|_| "Invalid TV D-Bus response")?;
                if !reply.is_object() {
                    return Err("Invalid TV D-Bus response".into());
                }
                Ok(status_value(
                    reply["data"][0].as_str(),
                    &["on"],
                    &["off", "standby"],
                ))
            }
            Self::HomeAssistant {
                client,
                base,
                config,
            } => {
                let reply = call_home_assistant(
                    client,
                    base,
                    config,
                    &format!("/api/states/{}", config.status_entity),
                    None,
                )
                .await?;
                Ok(status_value(
                    reply["state"].as_str(),
                    &config.on_values,
                    &config.standby_values,
                ))
            }
        }
    }
}

async fn call_helper(argv: &[String], action: &str, budget: Duration) -> Result<TvStatus, String> {
    let (program, args) = argv.split_first().ok_or("Invalid TV helper command")?;
    let args: Vec<_> = args.iter().map(String::as_str).chain([action]).collect();
    let output = run_native(program, &args, budget)
        .await
        .map_err(|reason| format!("TV helper {reason}"))?;
    let reply: Value = serde_json::from_slice(&output).map_err(|_| "Invalid TV helper response")?;
    match reply["state"].as_str() {
        Some("on") => Ok(TvStatus::On),
        Some("off") => Ok(TvStatus::Standby),
        Some("unknown") => Ok(TvStatus::Unknown),
        _ => Err("Invalid TV helper power state".into()),
    }
}

async fn call_dbus(
    config: &DbusTvConfig,
    method: &str,
    budget: Duration,
) -> Result<Vec<u8>, String> {
    let host = config
        .ssh_host
        .as_ref()
        .map(|host| format!("--host={host}"));
    let timeout_arg = format!("--timeout={}s", budget.as_secs());
    let bus = match config.bus {
        DbusBus::System => "--system",
        DbusBus::Session => "--user",
    };
    let mut args = vec![bus, &timeout_arg];
    args.extend(host.as_deref());
    args.extend([
        "--json=short",
        "call",
        &config.service,
        &config.path,
        &config.interface,
        method,
    ]);
    run_native("busctl", &args, budget)
        .await
        .map_err(|reason| format!("busctl {reason}"))
}

fn validate_dbus(config: &mut DbusTvConfig) -> Result<(), String> {
    config.ssh_host = config
        .ssh_host
        .as_deref()
        .map(str::trim)
        .filter(|host| !host.is_empty())
        .map(str::to_owned);
    if let Some(host) = &config.ssh_host {
        if host.len() > 512
            || host.starts_with('-')
            || host
                .chars()
                .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '/')
        {
            return Err("Invalid TV SSH target".into());
        }
        if config.bus == DbusBus::Session {
            return Err("TV over SSH requires the system D-Bus bus".into());
        }
    }
    let valid_path = config.path.strip_prefix('/').is_some_and(|path| {
        path.is_empty()
            || path.split('/').all(|part| {
                !part.is_empty()
                    && part
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            })
    });
    let valid_dotted_name = |value: &str, allow_hyphens| {
        value.contains('.') && value.split('.').all(|part| identifier(part, allow_hyphens))
    };
    if !valid_path
        || !valid_dotted_name(&config.service, true)
        || !valid_dotted_name(&config.interface, false)
        || [
            config.on_method.as_deref(),
            config.off_method.as_deref(),
            config.status_method.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|method| !identifier(method, false))
    {
        return Err("Invalid TV D-Bus configuration".into());
    }
    Ok(())
}

fn identifier(value: &str, allow_hyphens: bool) -> bool {
    let mut bytes = value.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && bytes.all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || (allow_hyphens && byte == b'-')
        })
}

fn valid_entity(value: &str, required_domain: Option<&str>) -> bool {
    value.split_once('.').is_some_and(|(domain, entity)| {
        !domain.is_empty()
            && !entity.is_empty()
            && required_domain.is_none_or(|required| domain == required)
            && domain
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
            && entity
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

async fn call_home_assistant(
    client: &Client,
    base: &Url,
    config: &HomeAssistantTvConfig,
    endpoint: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let token_text = tokio::fs::read_to_string(&config.token_file)
        .await
        .map_err(|_| "Home Assistant credential unavailable")?;
    let token = token_text.trim();
    if token.is_empty() || token.contains(['\r', '\n']) {
        return Err("Home Assistant credential unavailable".into());
    }

    let url = format!("{}{endpoint}", base.as_str().trim_end_matches('/'));
    let request = match body {
        Some(body) => client.post(&url).timeout(POWER_TIMEOUT).json(&body),
        None => client.get(&url).timeout(STATUS_TIMEOUT),
    };
    let response = request
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "Home Assistant request failed")?;
    if !response.status().is_success() {
        return Err(format!(
            "Home Assistant request failed (HTTP {})",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|_| "Invalid Home Assistant response".into())
}

fn status_value(
    value: Option<&str>,
    on: &[impl AsRef<str>],
    standby: &[impl AsRef<str>],
) -> TvStatus {
    let Some(value) = value.map(str::to_lowercase) else {
        return TvStatus::Unknown;
    };
    if on.iter().any(|item| item.as_ref().to_lowercase() == value) {
        TvStatus::On
    } else if standby
        .iter()
        .any(|item| item.as_ref().to_lowercase() == value)
    {
        TvStatus::Standby
    } else {
        TvStatus::Unknown
    }
}

#[derive(Clone, Default)]
pub struct TvPower(Arc<Mutex<PowerState>>);

#[derive(Default)]
struct PowerState {
    backend: Option<Arc<Backend>>,
    wake_on_play: bool,
    stopped: bool,
    draining: bool,
    running: Option<PowerRequest>,
    pending: VecDeque<PowerRequest>,
}

type PowerResult = Option<Result<(), String>>;

struct PowerRequest {
    action: PowerAction,
    backend: Arc<Backend>,
    result: watch::Sender<PowerResult>,
}

impl TvPower {
    pub fn configure(&self, config: &TvConfig) -> Result<(), String> {
        let backend = config
            .enabled
            .then(|| Backend::from_config(config))
            .transpose()?;
        let mut state = self.0.lock().unwrap();
        if state.stopped {
            return Err("TV power control is stopped".into());
        }
        state.backend = backend.map(Arc::new);
        state.wake_on_play = config.wake_on_play;
        state.cancel_pending("TV settings changed before the request was dispatched");
        Ok(())
    }

    pub fn stop(&self) {
        let mut state = self.0.lock().unwrap();
        state.stopped = true;
        state.backend = None;
        state.cancel_pending("TV power control stopped before the request was dispatched");
    }

    pub async fn wake(&self) -> Result<(), String> {
        self.request(PowerAction::On, true).await
    }

    pub async fn on(&self) -> Result<(), String> {
        self.request(PowerAction::On, false).await
    }

    pub async fn off(&self) -> Result<(), String> {
        self.request(PowerAction::Off, false).await
    }

    pub async fn status(&self) -> Result<TvStatus, String> {
        let backend = self
            .0
            .lock()
            .unwrap()
            .backend
            .clone()
            .ok_or("TV integration is disabled")?;
        backend.status().await
    }

    async fn request(&self, action: PowerAction, automatic: bool) -> Result<(), String> {
        let mut result = {
            let mut state = self.0.lock().unwrap();
            if automatic && (!state.wake_on_play || state.backend.is_none()) {
                return Ok(());
            }
            let backend = state.backend.clone().ok_or("TV integration is disabled")?;
            state.enqueue(action, backend, self)
        };
        let completed = result
            .wait_for(Option::is_some)
            .await
            .map_err(|_| "TV power request ended before completion")?
            .clone()
            .unwrap();
        completed
    }

    async fn drain(&self) {
        loop {
            let (action, backend) = {
                let mut state = self.0.lock().unwrap();
                let Some(request) = state.pending.pop_front() else {
                    state.draining = false;
                    return;
                };
                let dispatch = (request.action, request.backend.clone());
                state.running = Some(request);
                dispatch
            };
            let result = backend.power(action).await;

            let mut state = self.0.lock().unwrap();
            let request = state.running.take().unwrap();
            request.result.send_replace(Some(result));
        }
    }
}

impl PowerState {
    fn enqueue(
        &mut self,
        action: PowerAction,
        backend: Arc<Backend>,
        owner: &TvPower,
    ) -> watch::Receiver<PowerResult> {
        if let Some(last) = self.pending.back().or(self.running.as_ref()) {
            if last.action == action && Arc::ptr_eq(&last.backend, &backend) {
                return last.result.subscribe();
            }
        }

        let (sender, receiver) = watch::channel(None);
        self.pending.push_back(PowerRequest {
            action,
            backend,
            result: sender,
        });
        if !self.draining {
            self.draining = true;
            let owner = owner.clone();
            tauri::async_runtime::spawn(async move { owner.drain().await });
        }
        receiver
    }

    fn cancel_pending(&mut self, message: &str) {
        // The dispatched request keeps its original backend. Reconfiguration only cancels queued work.
        for request in self.pending.drain(..) {
            request.result.send_replace(Some(Err(message.into())));
        }
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Playback {
    Idle,
    Playing,
    Stopped,
}

/// Holds a logind idle lock during playback, with sleep inhibition where allowed.
pub struct PlaybackInhibitor {
    playback: watch::Sender<Playback>,
}

impl PlaybackInhibitor {
    pub fn new(on_error: impl Fn(String) + Send + Sync + 'static) -> Self {
        let (playback, state) = watch::channel(Playback::Idle);
        tauri::async_runtime::spawn(inhibit_while_playing(state, on_error));
        Self { playback }
    }

    pub fn set_playing(&self, playing: bool) {
        let next = if playing {
            Playback::Playing
        } else {
            Playback::Idle
        };
        self.playback.send_if_modified(|current| {
            if *current == Playback::Stopped || *current == next {
                return false;
            }
            *current = next;
            true
        });
    }

    pub fn stop(&self) {
        self.playback.send_replace(Playback::Stopped);
    }
}

async fn inhibit_while_playing(mut state: watch::Receiver<Playback>, on_error: impl Fn(String)) {
    loop {
        let playing = state
            .wait_for(|state| *state != Playback::Idle)
            .await
            .is_ok_and(|state| *state == Playback::Playing);
        if !playing {
            return;
        }

        // A caller outside a graphical login can be allowed idle inhibition
        // even when logind would require authentication for sleep inhibition.
        if hold_inhibitor(inhibitor_command("--what=idle:sleep"), &mut state).await
            || hold_inhibitor(inhibitor_command("--what=idle"), &mut state).await
        {
            continue;
        }
        if *state.borrow() == Playback::Playing {
            on_error(
                "Playback sleep inhibition failed; desktop power saving may interrupt playback"
                    .into(),
            );
        }
        tokio::select! {
            _ = state.wait_for(|state| *state != Playback::Playing) => {}
            _ = sleep(Duration::from_secs(5)) => {}
        }
    }
}

fn inhibitor_command(what: &str) -> tokio::process::Command {
    let mut command = native_command("systemd-inhibit");
    command
        .args([
            "--no-ask-password",
            what,
            "--mode=block",
            "--who=YouTubeTV",
            "--why=Video playback",
            "--",
            "cat",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null());
    command
}

/// Returns true once playback stops, and false if the helper exits early.
async fn hold_inhibitor(
    mut command: tokio::process::Command,
    state: &mut watch::Receiver<Playback>,
) -> bool {
    if *state.borrow() != Playback::Playing {
        return true;
    }
    let Ok(mut child) = command.spawn() else {
        return false;
    };
    // Child::wait closes its own stdin. Keep the pipe here so cat holds the lock
    // until pause or Quit closes it.
    let pipe = child.stdin.take();
    let release = tokio::select! {
        biased;
        _ = state.wait_for(|state| *state != Playback::Playing) => true,
        _ = child.wait() => false,
    };
    drop(pipe);
    if release {
        let _ = timeout(Duration::from_secs(2), child.wait()).await;
    }
    release
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        io::Write,
        pin::Pin,
        task::{Context, Waker},
    };

    use tempfile::NamedTempFile;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
    };

    use crate::config::Config;

    use super::*;

    #[tokio::test]
    async fn inhibitor_keeps_stdin_open_until_playback_stops() {
        let directory = tempfile::tempdir().unwrap();
        let started = directory.path().join("started");
        let released = directory.path().join("released");
        let mut command = native_command("/bin/sh");
        command
            .args(["-c", r#"touch "$1"; cat; touch "$2""#, "inhibitor-test"])
            .arg(&started)
            .arg(&released)
            .stdin(Stdio::piped())
            .stdout(Stdio::null());
        let (playback, mut state) = watch::channel(Playback::Playing);
        let mut hold = std::pin::pin!(hold_inhibitor(command, &mut state));
        let ready = async {
            while !started.exists() {
                sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::select! {
            _ = &mut hold => panic!("inhibitor ended before pause"),
            result = timeout(Duration::from_secs(2), ready) => result.unwrap(),
        }
        assert!(timeout(Duration::from_millis(100), &mut hold)
            .await
            .is_err());
        assert!(!released.exists());

        playback.send_replace(Playback::Idle);
        assert!(timeout(Duration::from_secs(2), &mut hold).await.unwrap());
        assert!(released.exists());
    }

    async fn home_assistant_fixture() -> (TcpListener, NamedTempFile, TvConfig) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut token = NamedTempFile::new().unwrap();
        token.write_all(b"test-token\n").unwrap();
        let mut tv = Config::default().tv;
        tv.enabled = true;
        tv.backend = TvBackend::HomeAssistant;
        tv.home_assistant.url = format!("http://{}/receiver/", listener.local_addr().unwrap());
        tv.home_assistant.token_file = token.path().to_str().unwrap().into();
        tv.home_assistant.power_script_entity = "script.tv".into();
        tv.home_assistant.status_entity = "binary_sensor.tv".into();
        (listener, token, tv)
    }

    async fn next_request(listener: &TcpListener) -> (TcpStream, String, Value) {
        timeout(STATUS_TIMEOUT, async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut headers = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                }
                headers.push_str(&line);
            }

            let mut body = vec![0; length];
            reader.read_exact(&mut body).await.unwrap();
            let body = if body.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&body).unwrap()
            };
            (stream, headers, body)
        })
        .await
        .expect("TV backend did not request the mock Home Assistant server")
    }

    async fn reply(mut stream: TcpStream, status: &str, body: &str) {
        stream
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
    }

    fn enqueue(future: Pin<&mut impl Future>) {
        assert!(future
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
    }

    #[tokio::test]
    async fn power_serializes_and_coalesces_adjacent_duplicates() {
        let (server, _token, config) = home_assistant_fixture().await;
        let tv = TvPower::default();
        tv.wake().await.unwrap();
        tv.configure(&config).unwrap();

        let mut first = std::pin::pin!(tv.wake());
        enqueue(first.as_mut());
        let (stream, headers, body) = next_request(&server).await;
        assert!(headers.starts_with("POST /receiver/api/services/script/turn_on HTTP/1.1\r\n"));
        assert!(headers
            .to_ascii_lowercase()
            .contains("\r\nauthorization: bearer test-token\r\n"));
        assert_eq!(
            body,
            json!({"entity_id": "script.tv", "variables": {"command": "On"}})
        );

        let mut duplicate = std::pin::pin!(tv.on());
        let mut off = std::pin::pin!(tv.off());
        let mut last = std::pin::pin!(tv.on());
        enqueue(duplicate.as_mut());
        enqueue(off.as_mut());
        enqueue(last.as_mut());
        assert_eq!(tv.0.lock().unwrap().pending.len(), 2);

        reply(stream, "200 OK", "[]").await;
        first.await.unwrap();
        duplicate.await.unwrap();

        let (stream, _, body) = next_request(&server).await;
        assert_eq!(body["variables"]["command"], "Off");
        reply(stream, "200 OK", "[]").await;
        off.await.unwrap();

        let (stream, _, body) = next_request(&server).await;
        assert_eq!(body["variables"]["command"], "On");
        reply(stream, "200 OK", "[]").await;
        last.await.unwrap();
        assert!(tv.0.lock().unwrap().pending.is_empty());
    }

    #[tokio::test]
    async fn reconfigure_and_quit_cancel_undispatched_requests_without_replaying_wake() {
        let (server, _token, mut config) = home_assistant_fixture().await;
        let tv = TvPower::default();
        tv.configure(&config).unwrap();

        let mut active = std::pin::pin!(tv.wake());
        enqueue(active.as_mut());
        let (stream, _, body) = next_request(&server).await;
        assert_eq!(body["variables"]["command"], "On");

        let mut stale = std::pin::pin!(tv.off());
        enqueue(stale.as_mut());
        config.wake_on_play = false;
        tv.configure(&config).unwrap();
        assert!(stale.await.unwrap_err().contains("settings changed"));
        tv.wake().await.unwrap();
        assert!(tv.0.lock().unwrap().pending.is_empty());

        let mut cancelled = std::pin::pin!(tv.on());
        enqueue(cancelled.as_mut());
        tv.stop();
        assert!(cancelled.await.unwrap_err().contains("stopped"));
        tv.wake().await.unwrap();
        assert_eq!(tv.on().await.unwrap_err(), "TV integration is disabled");

        reply(stream, "401 Unauthorized", "{}").await;
        assert_eq!(
            active.await.unwrap_err(),
            "Home Assistant request failed (HTTP 401)"
        );
    }

    #[tokio::test]
    async fn status_only_reports_configured_home_assistant_states() {
        let (server, _token, config) = home_assistant_fixture().await;
        let tv = TvPower::default();
        tv.configure(&config).unwrap();
        let check = async {
            let (stream, headers, _) = next_request(&server).await;
            assert!(headers.starts_with("GET /receiver/api/states/binary_sensor.tv HTTP/1.1\r\n"));
            reply(stream, "200 OK", r#"{"state":"OFF (CONFIRMED)"}"#).await;
        };
        let (result, ()) = tokio::join!(tv.status(), check);
        assert_eq!(result.unwrap(), TvStatus::Standby);
    }

    #[tokio::test]
    async fn command_helper_gets_literal_arguments_and_must_confirm_the_requested_state() {
        let mut config = Config::default().tv;
        config.enabled = true;
        config.backend = TvBackend::Command;
        config.command.argv = [
            "/bin/sh",
            "-c",
            concat!(
                r#"test "$1" = "argument; with spaces" || exit 1; "#,
                r#"case "$2" in on) printf '{"state":"on"}' ;; "#,
                r#"*) printf '{"state":"unknown"}' ;; esac"#,
            ),
            "mock-helper",
            "argument; with spaces",
        ]
        .map(String::from)
        .to_vec();
        let tv = TvPower::default();
        tv.configure(&config).unwrap();
        tv.on().await.unwrap();
        assert_eq!(tv.status().await.unwrap(), TvStatus::Unknown);
        assert_eq!(tv.off().await.unwrap_err(), "TV helper did not confirm Off");
    }

    #[test]
    fn dbus_validates_zero_argument_methods_and_system_bus_ssh_targets() {
        let mut config = Config::default().tv.dbus;
        config.ssh_host = Some(" lan-controller ".into());
        validate_dbus(&mut config).unwrap();
        assert_eq!(config.ssh_host.as_deref(), Some("lan-controller"));

        config.bus = DbusBus::Session;
        assert_eq!(
            validate_dbus(&mut config).unwrap_err(),
            "TV over SSH requires the system D-Bus bus"
        );
        config.ssh_host = Some("-invalid".into());
        assert_eq!(
            validate_dbus(&mut config).unwrap_err(),
            "Invalid TV SSH target"
        );
        config.ssh_host = Some(" ".into());
        config.status_method = Some("Invalid Method".into());
        assert_eq!(
            validate_dbus(&mut config).unwrap_err(),
            "Invalid TV D-Bus configuration"
        );
    }
}
