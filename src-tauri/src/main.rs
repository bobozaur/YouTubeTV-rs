mod app;
mod audio;
mod config;
mod control;
mod desktop;
mod dial;
mod media;
mod playback;
mod tv;
mod webview;

use anyhow::{bail, Context, Result};
use config::{ConfigStore, WindowBackend};
use std::path::PathBuf;

fn run() -> Result<i32> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--control") {
        let [_, action] = args.as_slice() else {
            eprintln!("Usage: youtube-tv --control {}", control::Action::USAGE);
            return Ok(2);
        };
        let Ok(action) = action.parse() else {
            eprintln!(
                "Unknown control action. Expected {}",
                control::Action::USAGE
            );
            return Ok(2);
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let reply = runtime.block_on(control::request(action))?;
        println!("{}", serde_json::to_string(&reply)?);
        return Ok(if reply.ok { 0 } else { 1 });
    }
    if args.iter().any(|arg| arg == "--version") {
        println!("YouTubeTV {} (Rust/Tauri)", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    if args.iter().any(|arg| arg == "--help") {
        println!(
            "youtube-tv [--background] [--settings]\nyoutube-tv --control {}",
            control::Action::USAGE
        );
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
    match config.window.backend {
        WindowBackend::Auto => {}
        WindowBackend::Wayland => std::env::set_var("GDK_BACKEND", "wayland"),
        WindowBackend::X11 => std::env::set_var("GDK_BACKEND", "x11"),
    }
    let audio_id = format!("io.github.bobozaur.YouTubeTV.{}", uuid::Uuid::new_v4());
    // WebKit's GStreamer audio process inherits this marker before GTK starts.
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
