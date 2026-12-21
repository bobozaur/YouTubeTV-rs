use std::{
    collections::HashSet,
    process::Stdio,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use serde::Serialize;
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::Command,
    sync::{watch, Mutex as AsyncMutex},
    time::{sleep, timeout},
};

const AUDIO_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_COMMAND_OUTPUT: u64 = 4 * 1024 * 1024;
const PULSE_NORMAL_VOLUME: f64 = 65_536.0;
pub(crate) const DEFAULT_SINK: &str = "@DEFAULT_SINK@";
pub(crate) const APPLICATION_ID_ENV: &str = "PULSE_PROP_OVERRIDE_application.id";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AudioState {
    pub sink: String,
    #[serde(skip)]
    sink_index: u32,
    /// The observed OS volume can exceed 100%.
    pub volume: f64,
    pub muted: bool,
}

#[derive(Clone)]
pub struct SystemAudio(Arc<Audio>);

struct Audio {
    application_id: String,
    operations: AsyncMutex<()>,
    current: Mutex<Option<AudioState>>,
    stopped: watch::Sender<bool>,
    on_change: Box<dyn Fn(AudioState) + Send + Sync>,
    on_error: Box<dyn Fn(String) + Send + Sync>,
}

enum Operation {
    Read,
    SetVolume(f64),
    AdjustVolume(f64),
    SetMute(bool),
}

impl SystemAudio {
    pub fn new(
        application_id: String,
        on_change: impl Fn(AudioState) + Send + Sync + 'static,
        on_error: impl Fn(String) + Send + Sync + 'static,
    ) -> Self {
        let (stopped, mut shutdown) = watch::channel(false);
        let audio = Arc::new(Audio {
            application_id,
            operations: AsyncMutex::new(()),
            current: Mutex::new(None),
            stopped,
            on_change: Box::new(on_change),
            on_error: Box::new(on_error),
        });
        let owner = Arc::downgrade(&audio);
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _ = shutdown.wait_for(|stopped| *stopped) => {}
                _ = subscribe(owner) => {}
            }
        });
        Self(audio)
    }

    pub fn stop(&self) {
        self.0.stopped.send_replace(true);
        self.0.current.lock().unwrap().take();
    }

    pub fn current(&self) -> Option<AudioState> {
        self.0.current.lock().unwrap().clone()
    }

    pub async fn read(&self) -> Result<AudioState, String> {
        self.perform(Operation::Read).await
    }

    pub async fn set_volume(&self, percent: f64) -> Result<AudioState, String> {
        if !percent.is_finite() {
            return Err("Volume must be finite".into());
        }
        self.perform(Operation::SetVolume(percent)).await
    }

    pub async fn adjust_volume(&self, delta: f64) -> Result<AudioState, String> {
        if !delta.is_finite() {
            return Err("Volume adjustment must be finite".into());
        }
        self.perform(Operation::AdjustVolume(delta)).await
    }

    pub async fn set_mute(&self, muted: bool) -> Result<AudioState, String> {
        self.perform(Operation::SetMute(muted)).await
    }

    async fn perform(&self, operation: Operation) -> Result<AudioState, String> {
        let mut stopped = self.0.stopped.subscribe();
        tokio::select! {
            biased;
            _ = stopped.wait_for(|stopped| *stopped) => Err("System audio is stopped".into()),
            result = self.0.apply(operation) => result,
        }
    }
}

impl Audio {
    async fn apply(&self, operation: Operation) -> Result<AudioState, String> {
        let _operation = self.operations.lock().await;
        let result = apply_to_default(operation).await;

        let mut current = self.current.lock().unwrap();
        if *self.stopped.borrow() {
            return Err("System audio is stopped".into());
        }
        let state = match result {
            Ok(result) => result,
            Err(error) => {
                current.take();
                return Err(error);
            }
        };
        let changed = current.as_ref() != Some(&state);
        if changed {
            *current = Some(state.clone());
        }
        drop(current);

        if changed {
            (self.on_change)(state.clone());
        }
        Ok(state)
    }
}

async fn apply_to_default(operation: Operation) -> Result<AudioState, String> {
    match operation {
        Operation::SetVolume(percent) => set_volume(DEFAULT_SINK, percent).await?,
        Operation::AdjustVolume(delta) => {
            // Read and adjust the same output even if the system default changes in between.
            let state = default_state().await?;
            set_volume(&state.sink, state.volume + delta).await?;
        }
        Operation::SetMute(muted) => {
            pactl(&["set-sink-mute", DEFAULT_SINK, if muted { "1" } else { "0" }]).await?;
        }
        Operation::Read => {}
    }
    default_state().await
}

async fn subscribe(owner: Weak<Audio>) {
    const RECONNECT: Duration = Duration::from_secs(2);
    const DEBOUNCE: Duration = Duration::from_millis(50);

    while owner.strong_count() > 0 {
        match native_command("pactl")
            .stdout(Stdio::piped())
            .arg("subscribe")
            .spawn()
        {
            Ok(mut child) => {
                if !refresh(&owner).await {
                    return;
                }
                let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if !relevant_event(&line) {
                        continue;
                    }
                    // Batch bursts of server notifications before querying the current state.
                    let batch = sleep(DEBOUNCE);
                    tokio::pin!(batch);
                    loop {
                        tokio::select! {
                            _ = &mut batch => break,
                            line = lines.next_line() => {
                                if !matches!(line, Ok(Some(_))) {
                                    break;
                                }
                            }
                        }
                    }
                    if !refresh(&owner).await {
                        return;
                    }
                }
                report_subscription_error(&owner, "Audio event subscription ended");
            }
            Err(_) => {
                if !refresh(&owner).await {
                    return;
                }
                report_subscription_error(&owner, "Audio event subscription could not start");
            }
        }
        sleep(RECONNECT).await;
    }
}

async fn refresh(owner: &Weak<Audio>) -> bool {
    let Some(audio) = owner.upgrade() else {
        return false;
    };
    match audio.apply(Operation::Read).await {
        Ok(state) => {
            if let Err(error) = route_receiver(&state, &audio.application_id).await {
                (audio.on_error)(format!("Following the system audio output: {error}"));
            }
        }
        Err(error) => {
            if !*audio.stopped.borrow() {
                (audio.on_error)(error);
            }
        }
    }
    true
}

fn report_subscription_error(owner: &Weak<Audio>, error: &str) {
    if let Some(audio) = owner.upgrade() {
        (audio.on_error)(error.into());
    }
}

fn relevant_event(line: &str) -> bool {
    line.split_once(" on ")
        .and_then(|(_, subject)| subject.split_whitespace().next())
        .is_some_and(|subject| matches!(subject, "sink" | "sink-input" | "server"))
}

async fn default_state() -> Result<AudioState, String> {
    let (default, sinks) = tokio::try_join!(pactl(&["get-default-sink"]), list("sinks"))?;
    let default = std::str::from_utf8(&default)
        .map_err(|_| "Invalid audio server response")?
        .trim();
    let sink = sinks
        .iter()
        .find(|sink| sink["name"].as_str() == Some(default))
        .ok_or("System audio output is unavailable")?;
    parse_state(sink)
}

fn parse_state(sink: &Value) -> Result<AudioState, String> {
    let name = sink["name"]
        .as_str()
        .filter(|name| !name.is_empty() && !name.starts_with('-'))
        .ok_or("Invalid audio output name")?;
    let muted = sink["mute"]
        .as_bool()
        .ok_or("Invalid audio output mute state")?;
    let channels = sink["volume"]
        .as_object()
        .filter(|channels| !channels.is_empty())
        .ok_or("Invalid audio output volume")?;
    let volume = channels
        .values()
        .try_fold(0_f64, |max, channel| {
            channel["value"]
                .as_f64()
                .filter(|value| *value >= 0.0 && *value <= f64::from(u32::MAX))
                .map(|value| max.max(value))
        })
        .ok_or("Invalid audio output volume")?;
    Ok(AudioState {
        sink: name.into(),
        sink_index: index(&sink["index"]).ok_or("Invalid audio output index")?,
        volume: (volume / PULSE_NORMAL_VOLUME * 10_000.0).round() / 100.0,
        muted,
    })
}

async fn route_receiver(state: &AudioState, application_id: &str) -> Result<(), String> {
    // Audio servers can keep an already playing stream on a previous output.
    // Move only streams belonging to this receiver.
    let (streams, clients) = tokio::try_join!(list("sink-inputs"), list("clients"))?;
    for stream in streams_to_move(&streams, &clients, application_id, state.sink_index) {
        pactl(&["move-sink-input", &stream.to_string(), DEFAULT_SINK]).await?;
    }
    Ok(())
}

fn streams_to_move(
    streams: &[Value],
    clients: &[Value],
    application_id: &str,
    target: u32,
) -> Vec<u32> {
    let owns =
        |entry: &Value| entry["properties"]["application.id"].as_str() == Some(application_id);
    let owned_clients: HashSet<_> = clients
        .iter()
        .filter(|client| owns(client))
        .filter_map(|client| index(&client["index"]))
        .collect();
    streams
        .iter()
        .filter(|stream| {
            index(&stream["sink"]) != Some(target)
                && (owns(stream)
                    || index(&stream["client"])
                        .is_some_and(|client| owned_clients.contains(&client)))
        })
        .filter_map(|stream| index(&stream["index"]))
        .collect()
}

fn index(value: &Value) -> Option<u32> {
    if let Some(text) = value.as_str() {
        return text.parse().ok();
    }
    value.as_u64()?.try_into().ok()
}

async fn set_volume(sink: &str, percent: f64) -> Result<(), String> {
    let percent = format!("{}%", percent.clamp(0.0, 100.0));
    pactl(&["set-sink-volume", sink, &percent]).await?;
    Ok(())
}

async fn pactl(args: &[&str]) -> Result<Vec<u8>, String> {
    run_native("pactl", args, AUDIO_TIMEOUT)
        .await
        .map_err(|reason| format!("pactl {reason}"))
}

async fn list(kind: &str) -> Result<Vec<Value>, String> {
    serde_json::from_slice(&pactl(&["--format=json", "list", kind]).await?)
        .map_err(|_| "Invalid audio server response".into())
}

pub(crate) fn native_command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env("LC_ALL", "C")
        .env_remove(APPLICATION_ID_ENV)
        .env_remove(crate::WEBKIT_INVISIBLE_PLAYBACK)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

/// Keep command arguments and raw output out of diagnostics.
pub(crate) async fn run_native(
    program: &str,
    args: &[&str],
    budget: Duration,
) -> Result<Vec<u8>, &'static str> {
    let mut command = native_command(program);
    command.args(args).stdout(Stdio::piped());
    timeout(budget, async {
        let mut child = command.spawn().map_err(|_| "could not start")?;
        let mut output = Vec::new();
        child
            .stdout
            .take()
            .unwrap()
            .take(MAX_COMMAND_OUTPUT + 1)
            .read_to_end(&mut output)
            .await
            .map_err(|_| "output could not be read")?;
        if output.len() as u64 > MAX_COMMAND_OUTPUT {
            return Err("output exceeded the size limit");
        }
        if !child.wait().await.is_ok_and(|status| status.success()) {
            return Err("failed");
        }
        Ok(output)
    })
    .await
    .map_err(|_| "timed out")?
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn uses_raw_highest_channel_and_preserves_boost_and_mute() {
        let state = parse_state(&json!({
            "name": "speakers", "index": 1, "mute": true,
            "volume": {"left": {"value": 81920}, "right": {"value": 65536}}
        }))
        .unwrap();
        assert_eq!(state.volume, 125.0);
        assert!(state.muted);
        assert_eq!(state.sink, "speakers");
    }

    #[test]
    fn follows_the_system_output_for_only_this_receivers_streams() {
        let clients = [
            json!({"index": 1, "properties": {"application.id": "receiver-instance"}}),
            json!({"index": 2, "properties": {"application.id": "other-instance"}}),
        ];
        let streams = [
            json!({"index": 11, "client": "1", "sink": 1}),
            json!({"index": 12, "client": 2, "sink": 1}),
            json!({"index": 13, "client": 2, "sink": 1, "properties": {"application.id": "receiver-instance"}}),
            json!({"index": 14, "client": 1, "sink": 4}),
        ];
        assert_eq!(
            streams_to_move(&streams, &clients, "receiver-instance", 4),
            vec![11, 13]
        );
    }

    #[test]
    fn refreshes_for_output_and_server_events() {
        for kind in ["sink", "sink-input", "server"] {
            assert!(relevant_event(&format!("Event 'change' on {kind} #1")));
        }
        assert!(!relevant_event("Event 'new' on client #1"));
        assert!(!relevant_event("Event 'change' on source #1"));
    }
}
