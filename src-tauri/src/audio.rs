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

/// Set before WebKit starts so the PulseAudio client in its sandbox carries this instance's ID.
pub const APPLICATION_ID_ENV: &str = "PULSE_PROP_OVERRIDE_application.id";

const AUDIO_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_COMMAND_OUTPUT: u64 = 4 * 1024 * 1024;
const PULSE_NORMAL_VOLUME: f64 = 65_536.0;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct AudioState {
    pub sink: String,
    pub description: String,
    /// The observed OS volume can exceed 100%.
    pub volume: f64,
    pub muted: bool,
}

#[derive(Debug, Serialize)]
pub struct AudioOutput {
    pub name: String,
    pub description: String,
}

#[derive(Clone)]
pub struct SystemAudio(Arc<Audio>);

struct Audio {
    application_id: String,
    selection: AsyncMutex<Selection>,
    current: Mutex<Option<AudioState>>,
    stopped: watch::Sender<bool>,
    on_change: Box<dyn Fn(AudioState) + Send + Sync>,
    on_error: Box<dyn Fn(String) + Send + Sync>,
}

struct Selection {
    sink: Option<String>,
    reported_missing: bool,
}

enum Operation {
    Read,
    SetVolume(f64),
    AdjustVolume(f64),
    SetMute(bool),
    SelectSink(Option<String>),
}

impl SystemAudio {
    pub fn new(
        application_id: String,
        output_sink: Option<String>,
        on_change: impl Fn(AudioState) + Send + Sync + 'static,
        on_error: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        if output_sink.as_deref().is_some_and(|sink| !valid_sink(sink)) {
            return Err("Invalid audio output".into());
        }
        if !valid_sink(&application_id) || application_id.len() > 256 {
            return Err("Invalid receiver audio identity".into());
        }

        let (stopped, mut shutdown) = watch::channel(false);
        let audio = Arc::new(Audio {
            application_id,
            selection: AsyncMutex::new(Selection {
                sink: output_sink,
                reported_missing: false,
            }),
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
        Ok(Self(audio))
    }

    pub fn stop(&self) {
        self.0.stopped.send_replace(true);
        self.0.current.lock().unwrap().take();
    }

    pub fn current(&self) -> Option<AudioState> {
        self.0.current.lock().unwrap().clone()
    }

    pub async fn list_outputs(&self) -> Result<Vec<AudioOutput>, String> {
        let sinks = list("sinks").await?;
        Ok(sinks
            .into_iter()
            .filter_map(|sink| {
                let name = sink["name"].as_str().filter(|name| valid_sink(name))?;
                let description = sink["description"].as_str().unwrap_or(name);
                Some(AudioOutput {
                    name: name.into(),
                    description: description.into(),
                })
            })
            .collect())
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

    pub async fn select_sink(&self, sink: Option<String>) -> Result<AudioState, String> {
        if sink.as_deref().is_some_and(|sink| !valid_sink(sink)) {
            return Err("Invalid audio output".into());
        }
        self.perform(Operation::SelectSink(sink)).await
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
        let mut selection = self.selection.lock().await;
        let selected = match &operation {
            Operation::SelectSink(sink) => sink.as_deref(),
            _ => selection.sink.as_deref(),
        };
        let result = self.apply_to_output(&operation, selected).await;

        let mut current = self.current.lock().unwrap();
        if *self.stopped.borrow() {
            return Err("System audio is stopped".into());
        }
        let (state, missing) = match result {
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

        if let Operation::SelectSink(sink) = operation {
            selection.sink = sink;
            selection.reported_missing = false;
        }
        if missing && !selection.reported_missing {
            (self.on_error)(
                "Selected receiver output is unavailable; following the system default until it reconnects"
                    .into(),
            );
        }
        selection.reported_missing = missing;
        if changed {
            (self.on_change)(state.clone());
        }
        Ok(state)
    }

    async fn apply_to_output(
        &self,
        operation: &Operation,
        selected: Option<&str>,
    ) -> Result<(AudioState, bool), String> {
        match operation {
            Operation::SetVolume(percent) => {
                let sink = target_for_write(selected).await?;
                set_volume(&sink, *percent).await?;
            }
            Operation::AdjustVolume(delta) => {
                // Use the same sink for the read and write even if the OS default changes in between.
                let (sink, _) = output(selected).await?;
                let state = parse_state(&sink)?;
                set_volume(&state.sink, state.volume + delta).await?;
            }
            Operation::SetMute(muted) => {
                let sink = target_for_write(selected).await?;
                pactl(&["set-sink-mute", &sink, if *muted { "1" } else { "0" }]).await?;
            }
            Operation::Read | Operation::SelectSink(_) => {}
        }

        let (sink, missing) = output(selected).await?;
        let state = parse_state(&sink)?;
        self.route_receiver(&sink, &state.sink).await?;
        Ok((state, missing))
    }

    async fn route_receiver(&self, sink: &Value, name: &str) -> Result<(), String> {
        let target = index(&sink["index"]).ok_or("Invalid audio output identity")?;
        let (streams, clients) = tokio::try_join!(list("sink-inputs"), list("clients"))?;
        for stream in streams_to_move(&streams, &clients, &self.application_id, target)? {
            pactl(&["move-sink-input", &stream.to_string(), name]).await?;
        }
        Ok(())
    }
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
    if let Err(error) = audio.apply(Operation::Read).await {
        if !*audio.stopped.borrow() {
            (audio.on_error)(error);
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
        .is_some_and(|subject| matches!(subject, "sink-input" | "sink" | "server"))
}

async fn target_for_write(selected: Option<&str>) -> Result<String, String> {
    if selected.is_none() {
        return Ok("@DEFAULT_SINK@".into());
    }
    let (sink, _) = output(selected).await?;
    Ok(sink["name"].as_str().unwrap().into())
}

async fn output(selected: Option<&str>) -> Result<(Value, bool), String> {
    let (default, sinks) = tokio::try_join!(pactl(&["get-default-sink"]), list("sinks"))?;
    let default = std::str::from_utf8(&default)
        .map_err(|_| "Invalid audio server response")?
        .trim();
    let mut fallback = None;
    for sink in sinks {
        let name = sink["name"].as_str().filter(|name| valid_sink(name));
        if name.is_some() && name == selected {
            return Ok((sink, false));
        }
        if name == Some(default) {
            fallback = Some(sink);
        }
    }
    fallback
        .map(|sink| (sink, selected.is_some()))
        .ok_or_else(|| "Audio output is unavailable".into())
}

fn parse_state(sink: &Value) -> Result<AudioState, String> {
    let name = sink["name"].as_str().ok_or("Invalid audio output name")?;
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
        description: sink["description"].as_str().unwrap_or(name).into(),
        volume: (volume / PULSE_NORMAL_VOLUME * 10_000.0).round() / 100.0,
        muted,
    })
}

fn streams_to_move(
    streams: &[Value],
    clients: &[Value],
    application_id: &str,
    target: u32,
) -> Result<Vec<u32>, &'static str> {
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
        .map(|stream| index(&stream["index"]).ok_or("Invalid receiver audio stream identity"))
        .collect()
}

fn index(value: &Value) -> Option<u32> {
    if let Some(text) = value.as_str() {
        if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        return text.parse().ok();
    }
    value.as_u64()?.try_into().ok()
}

fn valid_sink(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.bytes().any(|byte| byte <= b' ' || byte == 127)
}

async fn set_volume(sink: &str, percent: f64) -> Result<(), String> {
    let percent = format!("{}%", percent.clamp(0.0, 100.0));
    pactl(&["set-sink-volume", sink, &percent]).await?;
    Ok(())
}

async fn list(kind: &str) -> Result<Vec<Value>, String> {
    serde_json::from_slice(&pactl(&["--format=json", "list", kind]).await?)
        .map_err(|_| "Invalid audio server response".into())
}

async fn pactl(args: &[&str]) -> Result<Vec<u8>, String> {
    run_native("pactl", args, AUDIO_TIMEOUT)
        .await
        .map_err(|reason| format!("pactl {reason}"))
}

pub(crate) fn native_command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env("LC_ALL", "C")
        .env_remove(APPLICATION_ID_ENV)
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
            "name": "speakers", "mute": true,
            "volume": {"left": {"value": 81920}, "right": {"value": 65536}}
        }))
        .unwrap();
        assert_eq!(state.volume, 125.0);
        assert!(state.muted);
        assert_eq!(state.description, "speakers");
    }

    #[test]
    fn moves_only_this_instances_streams_and_skips_already_routed_ones() {
        let clients = json!([
            {"index": 1, "properties": {"application.id": "receiver-instance"}},
            {"index": 2, "properties": {"application.id": "other-instance"}}
        ]);
        let streams = json!([
            {"index": 11, "client": "1", "sink": 1},
            {"index": 12, "client": 2, "sink": 1, "properties": {"application.name": "YouTubeTV"}},
            {"index": 13, "client": 2, "sink": 1, "properties": {"application.id": "receiver-instance"}},
            {"index": 14, "client": 1, "sink": 4}
        ]);
        assert_eq!(
            streams_to_move(
                streams.as_array().unwrap(),
                clients.as_array().unwrap(),
                "receiver-instance",
                4,
            ),
            Ok(vec![11, 13])
        );
    }

    #[test]
    fn reacts_to_state_and_routing_events_without_refreshing_for_its_own_pactl_clients() {
        for kind in ["sink", "sink-input", "server"] {
            assert!(relevant_event(&format!("Event 'change' on {kind} #1")));
        }
        assert!(!relevant_event("Event 'new' on client #1"));
        assert!(!relevant_event("Event 'change' on source #1"));
    }
}
