use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub(crate) enum PageEvent {
    Ready {
        build: Option<String>,
    },
    Playback(PlaybackObservation),
    PlayRequested,
    PauseResult {
        id: String,
        paused: bool,
    },
    Media {
        track: Option<MediaTrack>,
    },
    Volume {
        percent: Option<f64>,
        delta: Option<f64>,
        muted: Option<bool>,
    },
    Controllers {
        count: u32,
        known: bool,
    },
    PairResult {
        id: String,
        registered: bool,
    },
    FinalDisconnect,
    Diagnostic {
        code: String,
    },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub(crate) enum PageCommand {
    Pair {
        id: String,
        parameters: String,
        #[serde(rename = "confirmOnly", skip_serializing_if = "std::ops::Not::not")]
        confirm_only: bool,
    },
    Play,
    Pause,
    ConfirmPause {
        id: String,
    },
    Toggle,
    Next,
    Previous,
    Seek {
        seconds: f64,
        #[serde(rename = "videoId")]
        video_id: String,
    },
    SystemVolume {
        volume: f64,
        muted: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaTrack {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) artist: Option<String>,
    pub(crate) playback: MediaPlayback,
    pub(crate) can_next: bool,
    pub(crate) can_previous: bool,
    #[serde(default)]
    pub(crate) can_seek: bool,
    pub(crate) position: Option<MediaPosition>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum MediaPlayback {
    Playing,
    Paused,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub(crate) struct MediaPosition {
    pub(crate) seconds: f64,
    pub(crate) duration: f64,
    pub(crate) rate: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum PlaybackPhase {
    Idle,
    Playing,
    Paused,
    Buffering,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlaybackObservation {
    pub(crate) phase: PlaybackPhase,
    /// False establishes that the queue is exhausted. An absent value is inconclusive.
    pub(crate) has_next: Option<bool>,
    #[serde(default)]
    pub(crate) intentional: bool,
    #[serde(default)]
    pub(crate) advertisement: bool,
}

#[derive(Debug, Default, PartialEq, Eq)]
#[must_use]
pub(crate) struct PlaybackEffects {
    pub(crate) playing: Option<bool>,
    pub(crate) window: Option<PlaybackWindowAction>,
    pub(crate) on_play: Option<PlaybackStart>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PlaybackStart {
    pub(crate) at: Instant,
    pub(crate) intentional: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlaybackWindowAction {
    Show,
    Hide,
}

/// Owns playback presentation and inhibition. The desktop applies effects and drives `tick`.
#[derive(Default)]
pub(crate) struct PlaybackCoordinator {
    inhibited: bool,
    allow_show: bool,
    final_session: bool,
    pending_stop: Option<Instant>,
    play_requested: Option<Instant>,
    content_active: bool,
    observed_stop: bool,
}

impl PlaybackCoordinator {
    pub(crate) fn user_hidden(&mut self) {
        self.allow_show = false;
    }

    pub(crate) fn user_shown(&mut self) {
        self.allow_show = true;
    }

    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.pending_stop
    }

    pub(crate) fn play_requested(&mut self, now: Instant) -> PlaybackEffects {
        // Present accepted Play while WebKit is still preparing the media. A final
        // departure stays guarded until the renderer confirms deliberate playback.
        self.allow_show = true;
        self.pending_stop = None;
        self.play_requested = Some(now);
        PlaybackEffects {
            window: Some(PlaybackWindowAction::Show),
            ..PlaybackEffects::default()
        }
    }

    pub(crate) fn observe(
        &mut self,
        observation: PlaybackObservation,
        now: Instant,
    ) -> PlaybackEffects {
        use PlaybackPhase::{Buffering, Ended, Idle, Paused, Playing};

        if observation.phase == Playing && observation.intentional && !observation.advertisement {
            self.final_session = false;
        }
        // A confirmed final departure survives stale renderer updates and manual Show.
        if self.final_session {
            return PlaybackEffects::default();
        }

        self.pending_stop = None;
        match observation.phase {
            Playing => {
                let was_inhibited = self.inhibited;
                let on_play = if observation.advertisement {
                    None
                } else {
                    let new_content = !std::mem::replace(&mut self.content_active, true);
                    let request = self
                        .play_requested
                        .take()
                        .filter(|_| observation.intentional);
                    // A new document can report playback inherited from a previous connection.
                    (request.is_some() || (new_content && self.observed_stop)).then_some(
                        PlaybackStart {
                            at: request.unwrap_or(now),
                            intentional: request.is_some(),
                        },
                    )
                };
                PlaybackEffects {
                    playing: self.set_inhibited(true),
                    window: (!was_inhibited
                        && self.allow_show
                        && !observation.intentional
                        && !observation.advertisement)
                        .then_some(PlaybackWindowAction::Show),
                    on_play,
                }
            }
            Paused if !observation.intentional => {
                self.pending_stop = Some(now + Duration::from_millis(300));
                PlaybackEffects::default()
            }
            // Ads, buffering and transitions to another queue item keep playback active.
            Ended if observation.has_next != Some(false) => PlaybackEffects::default(),
            Buffering => PlaybackEffects::default(),
            Idle | Ended | Paused => self.finish_pause(),
        }
    }

    pub(crate) fn tick(&mut self, now: Instant) -> PlaybackEffects {
        if self.pending_stop.is_some_and(|deadline| now >= deadline) {
            self.pending_stop = None;
            self.finish_pause()
        } else {
            PlaybackEffects::default()
        }
    }

    pub(crate) fn final_disconnect(&mut self) -> PlaybackEffects {
        self.pending_stop = None;
        self.play_requested = None;
        self.content_active = false;
        self.observed_stop = false;
        PlaybackEffects {
            playing: self.set_inhibited(false),
            window: (!std::mem::replace(&mut self.final_session, true))
                .then_some(PlaybackWindowAction::Hide),
            ..PlaybackEffects::default()
        }
    }

    pub(crate) fn stop(&mut self) -> PlaybackEffects {
        self.pending_stop = None;
        self.play_requested = None;
        self.content_active = false;
        self.observed_stop = false;
        PlaybackEffects {
            playing: self.set_inhibited(false),
            ..PlaybackEffects::default()
        }
    }

    fn finish_pause(&mut self) -> PlaybackEffects {
        self.play_requested = None;
        self.content_active = false;
        self.observed_stop = true;
        PlaybackEffects {
            playing: self.set_inhibited(false),
            window: Some(PlaybackWindowAction::Hide),
            ..PlaybackEffects::default()
        }
    }

    fn set_inhibited(&mut self, active: bool) -> Option<bool> {
        (std::mem::replace(&mut self.inhibited, active) != active).then_some(active)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use PlaybackPhase::{Buffering, Ended, Idle, Paused, Playing};
    use PlaybackWindowAction::{Hide, Show};

    fn report(phase: PlaybackPhase, intentional: bool) -> PlaybackObservation {
        PlaybackObservation {
            phase,
            has_next: None,
            intentional,
            advertisement: false,
        }
    }

    #[test]
    fn page_wire_values_preserve_discriminants_and_optional_fields() {
        assert_eq!(
            serde_json::from_value::<PageEvent>(
                json!({"type":"playback", "phase":"ended", "hasNext":false})
            )
            .unwrap(),
            PageEvent::Playback(PlaybackObservation {
                phase: Ended,
                has_next: Some(false),
                intentional: false,
                advertisement: false,
            }),
        );
        assert_eq!(
            serde_json::from_value::<PageEvent>(json!({"type":"final-disconnect"})).unwrap(),
            PageEvent::FinalDisconnect,
        );
        assert_eq!(
            serde_json::from_value::<PageEvent>(json!({"type":"play-requested"})).unwrap(),
            PageEvent::PlayRequested,
        );
        assert_eq!(
            serde_json::to_value(PageCommand::SystemVolume {
                volume: 74.0,
                muted: false
            })
            .unwrap(),
            json!({"type":"system-volume", "volume":74.0, "muted":false}),
        );
        for (confirm_only, expected) in [
            (
                false,
                json!({"type":"pair", "id":"launch", "parameters":"theme=m"}),
            ),
            (
                true,
                json!({"type":"pair", "id":"launch", "parameters":"theme=m", "confirmOnly":true}),
            ),
        ] {
            assert_eq!(
                serde_json::to_value(PageCommand::Pair {
                    id: "launch".into(),
                    parameters: "theme=m".into(),
                    confirm_only,
                })
                .unwrap(),
                expected,
            );
        }
        assert!(
            serde_json::from_value::<PageEvent>(json!({"type":"playback", "phase":"invalid"}))
                .is_err()
        );
    }

    #[test]
    fn inherited_playback_inhibits_without_waking_or_showing() {
        let now = Instant::now();
        let mut player = PlaybackCoordinator::default();
        assert_eq!(
            player.observe(report(Playing, false), now),
            PlaybackEffects {
                playing: Some(true),
                on_play: None,
                window: None
            },
        );
        assert_eq!(player.play_requested(now).window, Some(Show));
        assert_eq!(
            player.observe(report(Playing, true), now),
            PlaybackEffects {
                playing: None,
                on_play: Some(PlaybackStart {
                    at: now,
                    intentional: true
                }),
                window: None
            },
        );
        player.user_hidden();
        assert_eq!(
            player.observe(report(Buffering, false), now),
            PlaybackEffects::default()
        );
        assert_eq!(
            player.observe(report(Playing, false), now),
            PlaybackEffects::default()
        );
        assert_eq!(player.observe(report(Paused, true), now).window, Some(Hide));
        player.user_shown();
        assert_eq!(
            player.observe(report(Playing, false), now).window,
            Some(Show)
        );
    }

    #[test]
    fn activation_waits_for_content_and_keeps_the_accepted_play_time() {
        let now = Instant::now();
        let later = now + Duration::from_secs(8);
        let mut player = PlaybackCoordinator::default();
        let ad = PlaybackObservation {
            advertisement: true,
            ..report(Playing, false)
        };

        assert_eq!(player.play_requested(now).window, Some(Show));
        assert_eq!(player.observe(report(Buffering, false), now).on_play, None);
        assert_eq!(player.observe(ad, now).on_play, None);
        assert_eq!(
            player.observe(report(Playing, true), later).on_play,
            Some(PlaybackStart {
                at: now,
                intentional: true
            })
        );
        assert_eq!(player.observe(ad, later).on_play, None);
        assert_eq!(player.observe(report(Playing, false), later).on_play, None);
        assert_eq!(player.observe(report(Ended, false), later).on_play, None);
        assert_eq!(player.observe(report(Playing, false), later).on_play, None);
        assert_eq!(player.play_requested(later).window, Some(Show));
        assert_eq!(
            player.observe(report(Playing, true), later).on_play,
            Some(PlaybackStart {
                at: later,
                intentional: true
            })
        );

        assert_eq!(
            player.observe(report(Paused, true), later).window,
            Some(Hide)
        );
        assert_eq!(
            player.observe(report(Playing, false), later).on_play,
            Some(PlaybackStart {
                at: later,
                intentional: false
            })
        );
        assert_eq!(player.play_requested(later).window, Some(Show));
        assert_eq!(player.stop().playing, Some(false));
        assert_eq!(player.observe(report(Playing, true), later).on_play, None);
    }

    #[test]
    fn passive_pause_cancels_on_continuation_and_only_the_current_timer_can_finish_it() {
        let now = Instant::now();
        let later = |ms| now + Duration::from_millis(ms);
        let mut player = PlaybackCoordinator::default();
        assert_eq!(
            player.observe(report(Playing, true), now).playing,
            Some(true)
        );
        assert_eq!(
            player.observe(report(Paused, false), now),
            PlaybackEffects::default()
        );
        assert_eq!(player.deadline(), Some(later(300)));
        assert_eq!(
            player.observe(report(Buffering, false), later(50)),
            PlaybackEffects::default()
        );
        assert_eq!(player.deadline(), None);
        assert_eq!(
            player.observe(report(Paused, false), later(100)),
            PlaybackEffects::default()
        );
        assert_eq!(player.tick(later(300)), PlaybackEffects::default());
        assert_eq!(
            player.tick(later(400)),
            PlaybackEffects {
                playing: Some(false),
                window: Some(Hide),
                on_play: None
            },
        );
        assert_eq!(player.tick(later(401)), PlaybackEffects::default());
    }

    #[test]
    fn accepted_play_presents_early_and_only_confirmed_playback_runs_hook_or_inhibits() {
        let now = Instant::now();
        let mut player = PlaybackCoordinator::default();
        assert_eq!(
            player.observe(report(Paused, false), now),
            PlaybackEffects::default()
        );
        assert!(player.deadline().is_some());
        let presentation = PlaybackEffects {
            window: Some(Show),
            ..PlaybackEffects::default()
        };
        assert_eq!(player.play_requested(now), presentation);
        assert_eq!(player.deadline(), None);
        assert_eq!(
            player.tick(now + Duration::from_secs(1)),
            PlaybackEffects::default()
        );

        assert_eq!(player.final_disconnect().window, Some(Hide));
        assert_eq!(player.play_requested(now), presentation);
        assert_eq!(
            player.observe(report(Idle, false), now),
            PlaybackEffects::default()
        );
        assert_eq!(
            player.observe(report(Playing, false), now),
            PlaybackEffects::default()
        );
        let started = player.observe(report(Playing, true), now);
        assert_eq!(started.playing, Some(true));
        assert!(started.on_play.is_some());
    }

    #[test]
    fn confirmed_queue_end_hides_the_window() {
        let now = Instant::now();
        let mut player = PlaybackCoordinator::default();
        assert_eq!(
            player.observe(report(Playing, true), now).playing,
            Some(true)
        );
        assert_eq!(
            player.observe(report(Paused, false), now),
            PlaybackEffects::default()
        );
        for has_next in [Some(true), None] {
            let observation = PlaybackObservation {
                has_next,
                ..report(Ended, false)
            };
            assert_eq!(player.observe(observation, now), PlaybackEffects::default());
            assert_eq!(player.deadline(), None);
        }
        let observation = PlaybackObservation {
            has_next: Some(false),
            ..report(Ended, false)
        };
        assert_eq!(
            player.observe(observation, now),
            PlaybackEffects {
                playing: Some(false),
                window: Some(Hide),
                on_play: None
            },
        );
    }

    #[test]
    fn last_disconnect_hides_once() {
        let now = Instant::now();
        let mut player = PlaybackCoordinator::default();
        assert_eq!(
            player.observe(report(Playing, true), now).playing,
            Some(true)
        );
        assert_eq!(
            player.observe(report(Paused, false), now),
            PlaybackEffects::default()
        );
        assert_eq!(
            player.final_disconnect(),
            PlaybackEffects {
                playing: Some(false),
                window: Some(Hide),
                on_play: None
            },
        );
        assert_eq!(player.deadline(), None);
        player.user_shown();
        for phase in [Paused, Idle, Buffering, Playing] {
            assert_eq!(
                player.observe(report(phase, false), now),
                PlaybackEffects::default()
            );
        }
        assert_eq!(player.final_disconnect(), PlaybackEffects::default());
        assert_eq!(player.play_requested(now).window, Some(Show));
        let restarted = player.observe(report(Playing, true), now);
        assert!(restarted.on_play.is_some());
        assert_eq!(restarted.playing, Some(true));
        assert_eq!(restarted.window, None);
        assert_eq!(player.stop().playing, Some(false));
        assert_eq!(player.stop(), PlaybackEffects::default());
    }
}
