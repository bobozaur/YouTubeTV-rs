use std::{process::Stdio, time::Duration};

use tokio::{
    sync::{watch, Mutex},
    time::timeout,
};

use crate::audio::native_command;

const HOOK_TIMEOUT: Duration = Duration::from_secs(55);

pub struct PlaybackHook {
    program: String,
    args: Vec<String>,
    running: Mutex<()>,
    stopped: watch::Sender<bool>,
}

impl PlaybackHook {
    pub fn new(argv: Vec<String>) -> Option<Self> {
        let mut argv = argv.into_iter();
        Some(Self {
            program: argv.next()?,
            args: argv.collect(),
            running: Mutex::new(()),
            stopped: watch::Sender::new(false),
        })
    }

    pub fn stop(&self) {
        self.stopped.send_replace(true);
    }

    pub async fn run(&self) -> Result<(), String> {
        let mut stopped = self.stopped.subscribe();
        tokio::select! {
            biased;
            _ = stopped.wait_for(|&value| value) => Err("onPlay hook stopped".into()),
            result = timeout(HOOK_TIMEOUT, async {
                let _running = self.running.lock().await;
                let status = native_command(&self.program)
                    .args(&self.args)
                    .stdout(Stdio::null())
                    .status()
                    .await
                    .map_err(|error| format!("onPlay hook could not run: {error}"))?;
                if !status.success() {
                    return Err(format!("onPlay hook failed ({status})"));
                }
                Ok(())
            }) => result.map_err(|_| "onPlay hook timed out".to_string())?,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn runs_literal_arguments_and_uses_exit_status() {
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("hook output");
        let value = "literal argument; $HOME";
        let hook = PlaybackHook::new(
            [
                "/bin/sh",
                "-c",
                r#"printf '%s' "$1" > "$2""#,
                "hook-test",
                value,
                output.to_str().unwrap(),
            ]
            .map(str::to_owned)
            .to_vec(),
        )
        .unwrap();

        hook.run().await.unwrap();
        assert_eq!(std::fs::read_to_string(output).unwrap(), value);
        let failed = PlaybackHook::new(vec!["/bin/false".into()]).unwrap();
        assert!(failed.run().await.unwrap_err().contains("failed"));
        assert!(PlaybackHook::new(Vec::new()).is_none());
        hook.stop();
        assert!(hook.run().await.unwrap_err().contains("stopped"));
    }
}
