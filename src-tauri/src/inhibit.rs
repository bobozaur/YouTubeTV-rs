use std::{process::Stdio, time::Duration};

use tokio::{
    sync::watch,
    time::{sleep, timeout},
};

use crate::audio::native_command;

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
}
