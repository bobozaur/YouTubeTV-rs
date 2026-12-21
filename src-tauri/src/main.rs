mod app;
mod audio;
mod config;
mod desktop;
mod dial;
mod hooks;
mod inhibit;
mod media;
mod playback;
mod webview;

use anyhow::{bail, Context, Result};
use config::ConfigStore;
use std::path::PathBuf;

const WEBKIT_INVISIBLE_PLAYBACK: &str = "WEBKIT_GST_ALLOW_PLAYBACK_OF_INVISIBLE_VIDEOS";

fn run() -> Result<i32> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "--version") {
        println!("YouTubeTV {} (Rust/Tauri)", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    if args.iter().any(|arg| arg == "--help") {
        println!("youtube-tv [--background] [--settings]");
        return Ok(0);
    }
    if args
        .iter()
        .any(|arg| !matches!(arg.as_str(), "--background" | "--settings"))
    {
        bail!("Unknown launch argument. See youtube-tv --help.");
    }

    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .context("Cannot locate the user's configuration directory")?;
    let path = config_home.join("YouTubeTV/settings.json");
    let store = ConfigStore::new(path.clone());
    let config = store
        .load()
        .with_context(|| format!("Cannot load {}", path.display()))?;
    std::env::set_var("GDK_BACKEND", "wayland");
    // Music hides its video behind album art. WebKit otherwise suspends the
    // muted pipeline, so the song stops advancing and YouTube times out.
    std::env::set_var(WEBKIT_INVISIBLE_PLAYBACK, "1");
    let audio_id = format!("io.github.bobozaur.YouTubeTV.{}", uuid::Uuid::new_v4());
    // Let WebKit open audio on the system default even if the server remembers another route.
    std::env::set_var("PULSE_SINK", audio::DEFAULT_SINK);
    std::env::set_var(audio::APPLICATION_ID_ENV, &audio_id);
    app::run(
        config_home,
        store,
        config,
        audio_id,
        args.iter().any(|arg| arg == "--settings"),
    )
}

fn main() {
    std::panic::set_hook(Box::new(|panic| {
        eprintln!("[YouTubeTV] Fatal error: {panic}");
        std::process::exit(1);
    }));
    let code = match run() {
        Ok(code) => code,
        Err(error) => {
            eprintln!("[YouTubeTV] {error:#}");
            1
        }
    };
    std::process::exit(code);
}
