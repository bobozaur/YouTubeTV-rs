use std::{
    fmt,
    fs::{self, DirBuilder},
    io::{self, Write},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tempfile::NamedTempFile;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct Config {
    version: u8,
    pub receiver: ReceiverIdentity,
    #[serde(default = "enabled")]
    pub autostart: bool,
    #[serde(default)]
    pub window: WindowConfig,
    #[serde(default, skip_serializing_if = "HooksConfig::is_empty")]
    pub hooks: HooksConfig,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub struct ReceiverIdentity {
    pub uuid: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowConfig {
    #[serde(default = "enabled")]
    pub show_on_play: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self { show_on_play: true }
    }
}

const fn enabled() -> bool {
    true
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HooksConfig {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub on_play: Vec<String>,
}

impl HooksConfig {
    fn is_empty(&self) -> bool {
        self.on_play.is_empty()
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self
            .on_play
            .first()
            .is_some_and(|program| program.trim().is_empty())
            || self.on_play.iter().any(|argument| argument.contains('\0'))
        {
            return Err(ConfigError::Invalid("Invalid onPlay command argument list"));
        }
        Ok(())
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            receiver: ReceiverIdentity {
                uuid: Uuid::new_v4().to_string(),
            },
            autostart: true,
            window: WindowConfig::default(),
            hooks: HooksConfig::default(),
        }
    }
}

impl Config {
    fn from_value(value: Value) -> Result<Self, ConfigError> {
        if value.get("version").and_then(Value::as_u64) != Some(1) {
            return Err(ConfigError::Invalid("Unsupported configuration version"));
        }
        let config: Self = serde_json::from_value(value)?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.receiver.uuid.len() != 36 || Uuid::parse_str(&self.receiver.uuid).is_err() {
            return Err(ConfigError::Invalid("Invalid receiver identity"));
        }
        self.hooks.validate()
    }
}

// Carry forward the old automatic wake command as a plain playback hook.
fn legacy_hooks(tv: &Value) -> Result<HooksConfig, &'static str> {
    if tv["enabled"].as_bool() != Some(true) || tv["wakeOnPlay"].as_bool() == Some(false) {
        return Ok(HooksConfig::default());
    }

    let on_play = match tv["backend"].as_str() {
        Some("command") => {
            let mut argv: Vec<String> = serde_json::from_value(tv["command"]["argv"].clone())
                .map_err(|_| "Invalid legacy TV helper")?;
            if argv.is_empty() {
                return Err("Missing legacy TV helper");
            }
            argv.push("on".into());
            argv
        }
        Some("dbus") => legacy_dbus_command(&tv["dbus"])?,
        Some("home-assistant") => return Err("Home Assistant TV settings require a machine hook"),
        _ => return Err("Unrecognized legacy TV settings"),
    };
    let hooks = HooksConfig { on_play };
    hooks.validate().map_err(|_| "Invalid legacy TV command")?;
    Ok(hooks)
}

fn legacy_dbus_command(dbus: &Value) -> Result<Vec<String>, &'static str> {
    let mut argv = vec!["busctl".into()];
    match dbus["bus"].as_str() {
        Some("system") => argv.push("--system".into()),
        Some("session") => argv.push("--user".into()),
        _ => return Err("Invalid legacy TV bus"),
    }
    if let Some(host) = dbus["sshHost"]
        .as_str()
        .map(str::trim)
        .filter(|host| !host.is_empty())
    {
        if dbus["bus"] != "system" || host.starts_with('-') || host.contains(char::is_whitespace) {
            return Err("Invalid legacy TV SSH target");
        }
        argv.push(format!("--host={host}"));
    }
    argv.extend(["--".into(), "call".into()]);
    for key in ["service", "path", "interface"] {
        argv.push(
            dbus[key]
                .as_str()
                .filter(|text| !text.is_empty())
                .ok_or("Incomplete legacy TV service")?
                .into(),
        );
    }
    argv.push(dbus["onMethod"].as_str().unwrap_or("PowerOn").into());
    Ok(argv)
}

fn migrate_settings(value: &mut Value, config: &mut Config) -> Result<bool, ConfigError> {
    let mut changed = false;
    if let Some(tv) = value.get("tv") {
        let migration = if value.get("hooks").is_some() {
            Ok(config.hooks.clone())
        } else {
            legacy_hooks(tv)
        };
        match migration {
            Ok(hooks) => {
                if !hooks.is_empty() {
                    value["hooks"] = serde_json::to_value(&hooks)?;
                }
                config.hooks = hooks;
                value.as_object_mut().unwrap().remove("tv");
                changed = true;
            }
            Err(error) => {
                eprintln!(
                    "[YouTubeTV] {error}. Set hooks.onPlay in settings.json to migrate TV wake."
                );
            }
        }
    }

    for (section, keys) in [
        ("receiver", &["name", "interfaceName", "port"][..]),
        ("hooks", &["tvOn", "tvOff"][..]),
        (
            "window",
            &[
                "backend",
                "displayId",
                "bounds",
                "fullscreenOnPlay",
                "focusOnPlay",
                "hideOnPause",
            ][..],
        ),
    ] {
        if let Some(object) = value.get_mut(section).and_then(Value::as_object_mut) {
            for key in keys {
                changed |= object.remove(*key).is_some();
            }
        }
    }
    Ok(changed)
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
            Some(mut value) => {
                let mut config = Config::from_value(value.clone())?;
                if migrate_settings(&mut value, &mut config)? {
                    if let Err(error) = self.write(value) {
                        eprintln!("[YouTubeTV] Could not write migrated settings: {error}");
                    }
                }
                Ok(config)
            }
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
        let mut previous = Config::from_value(current.clone())?;
        let migrated = migrate_settings(&mut current, &mut previous)?;
        if !migrated && &previous == config {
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

// Keep unrelated fields from older installations when saving the preferences.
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
    fn legacy_command_survives_migration_and_preference_edits() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("settings.json");
        let mut original = serde_json::to_value(Config::default()).unwrap();
        original["receiver"]["name"] = json!("Old name");
        original["receiver"]["port"] = json!(12345);
        original["autostart"] = json!(false);
        original["window"] = json!({"showOnPlay":false, "displayId":123, "backend":"x11"});
        original["tv"] = json!({
            "enabled":true, "wakeOnPlay":true, "backend":"command",
            "command":{"argv":["/path/to/helper", "extra argument"]},
        });
        original["profile"] = json!({"choice": "classic"});
        fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();

        let store = ConfigStore::new(path.clone());
        let mut config = store.load().unwrap();
        assert!(!config.autostart);
        assert!(!config.window.show_on_play);
        assert_eq!(
            config.hooks.on_play,
            ["/path/to/helper", "extra argument", "on"]
        );
        config.window.show_on_play = true;
        store.save(&config).unwrap();
        assert_eq!(store.load().unwrap(), config);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            saved["receiver"],
            json!({"uuid":original["receiver"]["uuid"]})
        );
        assert_eq!(saved["window"], json!({"showOnPlay":true}));
        assert_eq!(saved["profile"], original["profile"]);
        assert!(saved.get("tv").is_none());
        assert_eq!(
            saved["hooks"],
            json!({"onPlay":["/path/to/helper", "extra argument", "on"]})
        );
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn legacy_dbus_uses_the_same_destination_and_respects_disabled_automatic_wake() {
        let mut tv = json!({
            "enabled":true, "wakeOnPlay":true, "backend":"dbus",
            "dbus":{
                "bus":"system", "service":"org.example.Cec", "path":"/org/example/Cec",
                "interface":"org.example.Cec.Power", "sshHost":"host-alias",
            }
        });
        assert_eq!(
            legacy_hooks(&tv).unwrap().on_play,
            [
                "busctl",
                "--system",
                "--host=host-alias",
                "--",
                "call",
                "org.example.Cec",
                "/org/example/Cec",
                "org.example.Cec.Power",
                "PowerOn",
            ]
        );
        tv["wakeOnPlay"] = json!(false);
        assert!(legacy_hooks(&tv).unwrap().is_empty());
    }

    #[test]
    fn existing_play_hook_survives_removal_of_the_manual_commands() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("settings.json");
        let mut original = serde_json::to_value(Config::default()).unwrap();
        original["hooks"] = json!({
            "onPlay":["/path/to/play"], "tvOn":["/path/to/on"], "tvOff":["/path/to/off"],
        });
        fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();

        let config = ConfigStore::new(path.clone()).load().unwrap();
        assert_eq!(config.hooks.on_play, ["/path/to/play"]);
        let saved: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(saved["hooks"], json!({"onPlay":["/path/to/play"]}));
    }

    #[test]
    fn first_load_is_stable_and_invalid_settings_are_left_in_place() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("YouTubeTV/settings.json");
        let store = ConfigStore::new(path.clone());
        let config = store.load().unwrap();
        assert_eq!(store.load().unwrap(), config);
        assert!(config.autostart);
        assert!(config.window.show_on_play);
        assert!(config.hooks.is_empty());

        fs::write(&path, "{broken").unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&config).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "{broken");
    }

    #[test]
    fn hook_values_are_literal_argument_lists_with_a_program() {
        let mut valid = serde_json::to_value(Config::default()).unwrap();
        for argv in [json!("shell words"), json!([" "]), json!(["helper", "\0"])] {
            valid["hooks"] = json!({"onPlay":argv});
            assert!(Config::from_value(valid.clone()).is_err());
        }
        valid["hooks"] = json!({"onPlay":["helper", "argument with spaces", ""]});
        assert!(Config::from_value(valid).is_ok());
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
