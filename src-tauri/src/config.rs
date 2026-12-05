use std::{
    fmt,
    fs::{self, DirBuilder},
    io::{self, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use tempfile::NamedTempFile;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    version: u8,
    pub receiver: ReceiverConfig,
    pub autostart: bool,
    #[serde(default, deserialize_with = "default_on_null")]
    pub audio: AudioConfig,
    pub window: WindowConfig,
    pub tv: TvConfig,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiverConfig {
    pub name: String,
    pub uuid: String,
    pub port: u16,
    pub interface_name: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioConfig {
    pub output_sink: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowConfig {
    pub show_on_play: bool,
    pub fullscreen_on_play: bool,
    pub focus_on_play: bool,
    pub hide_on_pause: bool,
    pub backend: WindowBackend,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_id: Option<i32>,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub bounds: Option<WindowBounds>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowBackend {
    Auto,
    Wayland,
    X11,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TvConfig {
    pub enabled: bool,
    pub backend: TvBackend,
    pub wake_on_play: bool,
    #[serde(default, deserialize_with = "default_on_null")]
    pub command: CommandTvConfig,
    pub dbus: DbusTvConfig,
    pub home_assistant: HomeAssistantTvConfig,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum TvBackend {
    Dbus,
    HomeAssistant,
    Command,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct CommandTvConfig {
    pub argv: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbusTvConfig {
    pub service: String,
    pub path: String,
    pub interface: String,
    pub bus: DbusBus,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub ssh_host: Option<String>,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub on_method: Option<String>,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub off_method: Option<String>,
    #[serde(
        default,
        deserialize_with = "nonnull_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub status_method: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DbusBus {
    System,
    Session,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeAssistantTvConfig {
    pub url: String,
    pub token_file: String,
    pub power_script_entity: String,
    pub status_entity: String,
    #[serde(default = "default_on_values", deserialize_with = "resolve_on_values")]
    pub on_values: Vec<String>,
    #[serde(
        default = "default_standby_values",
        deserialize_with = "resolve_standby_values"
    )]
    pub standby_values: Vec<String>,
}

fn default_on_null<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn nonnull_option<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

fn default_on_values() -> Vec<String> {
    vec!["on".into(), "On (responding)".into()]
}

fn default_standby_values() -> Vec<String> {
    vec!["off".into(), "Off (confirmed)".into()]
}

fn resolve_on_values<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_else(default_on_values))
}

fn resolve_standby_values<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    Ok(Option::<Vec<String>>::deserialize(deserializer)?.unwrap_or_else(default_standby_values))
}

impl Default for Config {
    fn default() -> Self {
        let name = fs::read_to_string("/proc/sys/kernel/hostname")
            .map(|hostname| format!("YouTubeTV on {}", hostname.trim_end_matches('\n')))
            .unwrap_or_else(|_| "YouTubeTV".into());
        Self {
            version: 1,
            receiver: ReceiverConfig {
                name,
                uuid: Uuid::new_v4().to_string(),
                port: 0,
                interface_name: String::new(),
            },
            autostart: false,
            audio: AudioConfig::default(),
            window: WindowConfig {
                show_on_play: true,
                fullscreen_on_play: true,
                focus_on_play: true,
                hide_on_pause: true,
                backend: WindowBackend::Auto,
                display_id: None,
                bounds: None,
            },
            tv: TvConfig {
                enabled: false,
                backend: TvBackend::Dbus,
                wake_on_play: true,
                command: CommandTvConfig::default(),
                dbus: DbusTvConfig {
                    service: "com.home.HdmiCec".into(),
                    path: "/com/home/HdmiCec/Tv".into(),
                    interface: "com.home.HdmiCec.Power".into(),
                    bus: DbusBus::System,
                    ssh_host: None,
                    on_method: None,
                    off_method: None,
                    status_method: None,
                },
                home_assistant: HomeAssistantTvConfig {
                    url: String::new(),
                    token_file: String::new(),
                    power_script_entity: String::new(),
                    status_entity: String::new(),
                    on_values: default_on_values(),
                    standby_values: default_standby_values(),
                },
            },
        }
    }
}

impl Config {
    pub fn from_value(value: Value) -> Result<Self, ConfigError> {
        if value.get("version").and_then(Value::as_u64) != Some(1) {
            return Err(ConfigError::Invalid("Unsupported configuration version"));
        }
        let config: Self = serde_json::from_value(value)?;
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        if self.version != 1 {
            return Err(ConfigError::Invalid("Unsupported configuration version"));
        }
        let receiver = &self.receiver;
        validate_text(&receiver.name, 100, "Receiver name is invalid")?;
        validate_text(&receiver.interface_name, 64, "Network interface is invalid")?;
        if receiver.name.trim_matches(js_whitespace).is_empty()
            || receiver.uuid.len() != 36
            || Uuid::parse_str(&receiver.uuid).is_err()
        {
            return Err(ConfigError::Invalid("Invalid receiver name or identity"));
        }
        if (1..1024).contains(&receiver.port) {
            return Err(ConfigError::Invalid(
                "Discovery HTTP port must be 0 or at least 1024",
            ));
        }
        if let Some(output) = &self.audio.output_sink {
            validate_text(output, 512, "Audio output is invalid")?;
            if output.is_empty() || output.starts_with('-') || output.chars().any(js_whitespace) {
                return Err(ConfigError::Invalid("Invalid audio output"));
            }
        }
        if let Some(bounds) = self.window.bounds {
            if !(-100_000..=100_000).contains(&bounds.x)
                || !(-100_000..=100_000).contains(&bounds.y)
                || !(320..=32_768).contains(&bounds.width)
                || !(200..=32_768).contains(&bounds.height)
            {
                return Err(ConfigError::Invalid("Window bounds are out of range"));
            }
        }
        let tv = &self.tv;
        if tv.command.argv.len() > 32 {
            return Err(ConfigError::Invalid("TV command arguments are invalid"));
        }
        for argument in &tv.command.argv {
            validate_text(argument, 4096, "TV command argument is invalid")?;
        }
        if tv.enabled
            && tv.backend == TvBackend::Command
            && !tv
                .command
                .argv
                .first()
                .is_some_and(|program| !program.trim_matches(js_whitespace).is_empty())
        {
            return Err(ConfigError::Invalid("TV helper command is required"));
        }
        let dbus = &tv.dbus;
        for (value, error) in [
            (Some(dbus.service.as_str()), "D-Bus service is invalid"),
            (Some(dbus.path.as_str()), "D-Bus object is invalid"),
            (Some(dbus.interface.as_str()), "D-Bus interface is invalid"),
            (dbus.ssh_host.as_deref(), "D-Bus SSH target is invalid"),
            (dbus.on_method.as_deref(), "D-Bus On method is invalid"),
            (dbus.off_method.as_deref(), "D-Bus Off method is invalid"),
            (
                dbus.status_method.as_deref(),
                "D-Bus status method is invalid",
            ),
        ] {
            if let Some(value) = value {
                validate_text(value, 512, error)?;
            }
        }
        let ha = &tv.home_assistant;
        validate_text(&ha.url, 2048, "Home Assistant URL is invalid")?;
        validate_text(&ha.token_file, 4096, "Credential file is invalid")?;
        validate_text(&ha.power_script_entity, 512, "TV power script is invalid")?;
        validate_text(&ha.status_entity, 512, "TV status entity is invalid")?;
        for values in [&ha.on_values, &ha.standby_values] {
            if !(1..=16).contains(&values.len()) {
                return Err(ConfigError::Invalid("TV state values are invalid"));
            }
            for value in values {
                validate_text(value, 100, "TV state value is invalid")?;
            }
        }
        Ok(())
    }
}

fn validate_text(value: &str, max: usize, error: &'static str) -> Result<(), ConfigError> {
    if value.encode_utf16().count() > max || value.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(ConfigError::Invalid(error));
    }
    Ok(())
}

fn js_whitespace(character: char) -> bool {
    character == '\u{feff}' || (character != '\u{85}' && character.is_whitespace())
}

#[derive(Debug)]
pub enum ConfigError {
    Invalid(&'static str),
    Io(io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => formatter.write_str(message),
            Self::Io(error) => error.fmt(formatter),
            Self::Json(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ConfigError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Invalid(_) => None,
            Self::Io(error) => Some(error),
            Self::Json(error) => Some(error),
        }
    }
}

impl From<io::Error> for ConfigError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for ConfigError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

pub struct ConfigStore {
    path: PathBuf,
    access: Mutex<()>,
}

impl ConfigStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            access: Mutex::new(()),
        }
    }

    pub fn load(&self) -> Result<Config, ConfigError> {
        let _access = self
            .access
            .lock()
            .map_err(|_| ConfigError::Invalid("Settings store is unavailable"))?;
        match self.read()? {
            Some(value) => Config::from_value(value),
            None => {
                let config = Config::default();
                config.validate()?;
                self.write(serde_json::to_value(&config)?)?;
                Ok(config)
            }
        }
    }

    pub fn save(&self, config: &Config) -> Result<(), ConfigError> {
        config.validate()?;
        let _access = self
            .access
            .lock()
            .map_err(|_| ConfigError::Invalid("Settings store is unavailable"))?;
        let replacement = serde_json::to_value(config)?;
        let Some(mut current) = self.read()? else {
            return self.write(replacement);
        };
        let previous = Config::from_value(current.clone())?;
        if &previous == config {
            return Ok(());
        }
        merge_settings(&mut current, replacement, &serde_json::to_value(previous)?);
        self.write(current)
    }

    fn read(&self) -> Result<Option<Value>, ConfigError> {
        match fs::read(&self.path) {
            Ok(data) => Ok(Some(serde_json::from_slice(&data)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn write(&self, value: Value) -> Result<(), ConfigError> {
        let mut bytes = serde_json::to_vec_pretty(&value)?;
        bytes.push(b'\n');
        write_private(&self.path, &bytes)?;
        Ok(())
    }
}

// Keep unrecognized keys on disk for existing installations and rollback. Use
// the previous typed settings to identify cleared fields, including options
// omitted from the new v1 document.
fn merge_settings(current: &mut Value, replacement: Value, previous: &Value) {
    match (current, replacement) {
        (Value::Object(current), Value::Object(replacement)) => {
            if let Some(previous) = previous.as_object() {
                for key in previous.keys() {
                    if !replacement.contains_key(key) {
                        current.remove(key);
                    }
                }
            }
            for (key, value) in replacement {
                let previous = previous.get(&key).unwrap_or(&Value::Null);
                merge_settings(current.entry(key).or_insert(Value::Null), value, previous);
            }
        }
        (current, replacement) => *current = replacement,
    }
}

const AUTOSTART_ENTRY: &[u8] = b"[Desktop Entry]\nType=Application\nName=YouTubeTV\nExec=youtube-tv --background\nIcon=youtube-tv\nTerminal=false\nStartupNotify=false\n";

pub struct AutostartChange {
    path: PathBuf,
    previous: Option<Vec<u8>>,
}

impl AutostartChange {
    pub fn restore(self) -> io::Result<()> {
        match self.previous {
            Some(contents) => write_private(&self.path, &contents),
            None => remove_if_present(&self.path),
        }
    }
}

pub fn set_autostart(config_home: &Path, enabled: bool) -> io::Result<Option<AutostartChange>> {
    let path = config_home.join("autostart/youtube-tv.desktop");
    let previous = match fs::read(&path) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    let desired = enabled.then_some(AUTOSTART_ENTRY);
    if previous.as_deref() == desired {
        return Ok(None);
    }
    match desired {
        Some(contents) => write_private(&path, contents)?,
        None => remove_if_present(&path)?,
    }
    Ok(Some(AutostartChange { path, previous }))
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn write_private(path: &Path, contents: &[u8]) -> io::Result<()> {
    let directory = path
        .parent()
        .filter(|directory| !directory.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(directory)?;
    let mut temporary = NamedTempFile::new_in(directory)?;
    temporary.write_all(contents)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use serde_json::json;
    use tempfile::tempdir;

    use super::*;

    #[test]
    fn existing_settings_keep_identity_and_legacy_fields_through_edits() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("settings.json");
        let mut original = serde_json::to_value(Config::default()).unwrap();
        original["tv"]["idleSeconds"] = json!(300);
        original["tv"]["dbus"]["sshHost"] = json!("controller-alias");
        original["tv"]["homeAssistant"]["intentEventType"] = json!("old_event");
        original["window"]["displayId"] = json!(123);
        original["profile"] = json!({"choice": "classic"});
        let original_bytes = serde_json::to_vec(&original).unwrap();
        fs::write(&path, &original_bytes).unwrap();

        let store = ConfigStore::new(path.clone());
        let mut config = store.load().unwrap();
        let identity = config.receiver.uuid.clone();
        assert_eq!(config.tv.dbus.ssh_host.as_deref(), Some("controller-alias"));
        assert!(serde_json::to_value(&config)
            .unwrap()
            .get("profile")
            .is_none());
        store.save(&config).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original_bytes);

        config.receiver.name = "Updated receiver".into();
        config.tv.dbus.ssh_host = None;
        config.window.display_id = None;
        store.save(&config).unwrap();
        assert_eq!(store.load().unwrap(), config);
        assert_eq!(store.load().unwrap().receiver.uuid, identity);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["profile"], original["profile"]);
        assert_eq!(saved["tv"]["idleSeconds"], original["tv"]["idleSeconds"]);
        assert_eq!(
            saved["tv"]["homeAssistant"],
            original["tv"]["homeAssistant"]
        );
        assert!(saved["tv"]["dbus"].get("sshHost").is_none());
        assert!(saved["window"].get("displayId").is_none());
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn first_load_is_stable_and_invalid_settings_are_left_in_place() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("YouTubeTV/settings.json");
        let store = ConfigStore::new(path.clone());
        let config = store.load().unwrap();
        assert_eq!(store.load().unwrap(), config);
        assert!(!config.tv.enabled);

        fs::write(&path, "{broken").unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&config).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "{broken");
    }

    #[test]
    fn settings_edits_reject_invalid_native_arguments_and_values() {
        let valid = serde_json::to_value(Config::default()).unwrap();
        for (path, replacement) in [
            ("/autostart", json!("true")),
            ("/receiver/name", json!("receiver\nheader: x")),
            ("/receiver/port", json!(80)),
            ("/audio/outputSink", json!("--invalid")),
            ("/tv/command/argv", json!("shell words")),
            ("/tv/command/argv", json!(["helper\nargument"])),
            ("/tv/command/argv", json!(vec!["argument"; 33])),
        ] {
            let mut invalid = valid.clone();
            *invalid.pointer_mut(path).unwrap() = replacement;
            assert!(Config::from_value(invalid).is_err(), "accepted {path}");
        }
        let mut command = valid;
        command["tv"]["enabled"] = json!(true);
        command["tv"]["backend"] = json!("command");
        assert!(Config::from_value(command.clone()).is_err());
        command["tv"]["command"]["argv"] = json!(["ssh", "controller-alias", "power-helper"]);
        assert!(Config::from_value(command).is_ok());
    }

    #[test]
    fn launcher_changes_restore_previous_contents_after_a_failed_settings_update() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("autostart/youtube-tv.desktop");
        assert!(set_autostart(directory.path(), false).unwrap().is_none());
        let change = set_autostart(directory.path(), true).unwrap().unwrap();
        assert_eq!(fs::read(&path).unwrap(), AUTOSTART_ENTRY);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(set_autostart(directory.path(), true).unwrap().is_none());
        change.restore().unwrap();
        assert!(!path.exists());

        let previous = b"[Desktop Entry]\nExec=youtube-tv --background\n";
        fs::write(&path, previous).unwrap();
        let change = set_autostart(directory.path(), false).unwrap().unwrap();
        assert!(!path.exists());
        change.restore().unwrap();
        assert_eq!(fs::read(path).unwrap(), previous);
    }
}
