use std::{
    collections::HashMap,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, MutexGuard},
    time::Instant,
};

use tokio::sync::{mpsc, watch};
use zbus::{
    connection::Builder,
    fdo,
    object_server::SignalEmitter,
    zvariant::{ObjectPath, OwnedObjectPath, Value},
};

use crate::playback::{MediaPlayback, MediaTrack, PageCommand, PlaybackStart};

const PATH: &str = "/org/mpris/MediaPlayer2";
const NAME: &str = "org.mpris.MediaPlayer2.youtube_tv";
const PLAYER_INTERFACE: &str = "org.mpris.MediaPlayer2.Player";
const MICROSECONDS: f64 = 1_000_000.0;

pub(crate) async fn serve<F>(
    mut updates: watch::Receiver<Option<MediaTrack>>,
    mut starts: mpsc::Receiver<PlaybackStart>,
    send: impl Fn(PageCommand) + Send + Sync + 'static,
    pause: impl Fn() -> F + Send + Sync + 'static,
) -> zbus::Result<()>
where
    F: Future<Output = Result<(), String>> + Send + 'static,
{
    let player = Player {
        state: Arc::new(Mutex::new(MediaState::new(
            updates.borrow_and_update().clone(),
        ))),
        send: Arc::new(send),
        pause: Arc::new(move || Box::pin(pause())),
    };
    let connection = Builder::session()?
        .serve_at(PATH, Root)?
        .serve_at(PATH, player.clone())?
        .serve_at(PATH, Playback)?
        .name(NAME)?
        .build()
        .await?;

    let playback = connection
        .object_server()
        .interface::<_, Playback>(PATH)
        .await?;
    loop {
        tokio::select! {
            start = starts.recv() => {
                let Some(start) = start else { break };
                // GLib's Linux clock shares CLOCK_MONOTONIC with session consumers.
                let now = gtk::glib::monotonic_time() as u64;
                let elapsed = u64::try_from(start.at.elapsed().as_micros()).unwrap_or(u64::MAX);
                Playback::playback_started(playback.signal_emitter(), start.intentional, now.saturating_sub(elapsed)).await?;
                continue;
            }
            changed = updates.changed() => {
                if changed.is_err() { break; }
            }
        }
        let next = MediaState::new(updates.borrow_and_update().clone());
        let (properties, seeked) = {
            let mut state = player.state();
            let changes = state.changes(&next);
            *state = next;
            changes
        };
        if !properties.is_empty() {
            connection
                .emit_signal(
                    None::<&str>,
                    PATH,
                    "org.freedesktop.DBus.Properties",
                    "PropertiesChanged",
                    &(PLAYER_INTERFACE, properties, Vec::<&str>::new()),
                )
                .await?;
        }
        if let Some(position) = seeked {
            connection
                .emit_signal(None::<&str>, PATH, PLAYER_INTERFACE, "Seeked", &(position,))
                .await?;
        }
    }
    Ok(())
}

struct Playback;

#[zbus::interface(name = "io.github.bobozaur.YouTubeTV.Playback")]
impl Playback {
    #[zbus(signal)]
    async fn playback_started(
        emitter: &SignalEmitter<'_>,
        intentional: bool,
        monotonic_usec: u64,
    ) -> zbus::Result<()>;
}

struct Root;

#[zbus::interface(name = "org.mpris.MediaPlayer2")]
impl Root {
    fn raise(&self) -> fdo::Result<()> {
        Err(fdo::Error::NotSupported(
            "Use the receiver tray to show the player".into(),
        ))
    }

    fn quit(&self) -> fdo::Result<()> {
        Err(fdo::Error::NotSupported(
            "Use the receiver tray to quit".into(),
        ))
    }

    #[zbus(property)]
    fn can_raise(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn can_quit(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn has_track_list(&self) -> bool {
        false
    }

    #[zbus(property)]
    fn identity(&self) -> &str {
        "YouTubeTV"
    }

    #[zbus(property)]
    fn desktop_entry(&self) -> &str {
        "youtube-tv"
    }

    #[zbus(property)]
    fn supported_uri_schemes(&self) -> Vec<&str> {
        vec![]
    }

    #[zbus(property, name = "SupportedMimeTypes")]
    fn supported_mime_types(&self) -> Vec<&str> {
        vec![]
    }
}

#[derive(Clone)]
struct Player {
    state: Arc<Mutex<MediaState>>,
    send: Arc<dyn Fn(PageCommand) + Send + Sync>,
    pause: Arc<dyn Fn() -> PauseFuture + Send + Sync>,
}

type PauseFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;

impl Player {
    fn state(&self) -> MutexGuard<'_, MediaState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn dispatch(&self, command: Option<PageCommand>) {
        if let Some(command) = command {
            (self.send)(command);
        }
    }
}

#[zbus::interface(name = "org.mpris.MediaPlayer2.Player")]
impl Player {
    fn next(&self) {
        let command = self.state().can_next().then_some(PageCommand::Next);
        self.dispatch(command);
    }

    fn previous(&self) {
        let command = self.state().can_previous().then_some(PageCommand::Previous);
        self.dispatch(command);
    }

    async fn pause(&self) -> fdo::Result<()> {
        (self.pause)().await.map_err(fdo::Error::Failed)
    }

    fn play(&self) {
        let state = self.state();
        let command = (state.track.is_some() && !state.is_playing()).then_some(PageCommand::Play);
        drop(state);
        self.dispatch(command);
    }

    fn play_pause(&self) {
        let command = self.state().track.is_some().then_some(PageCommand::Toggle);
        self.dispatch(command);
    }

    fn stop(&self) -> fdo::Result<()> {
        Err(fdo::Error::NotSupported(
            "Use Pause to stop the current playback".into(),
        ))
    }

    fn seek(&self, offset: i64) {
        let command = self.state().seek(offset, Instant::now());
        self.dispatch(command);
    }

    fn set_position(&self, track_id: ObjectPath<'_>, position: i64) {
        let command = self.state().set_position(&track_id, position);
        self.dispatch(command);
    }

    fn open_uri(&self, _uri: &str) -> fdo::Result<()> {
        Err(fdo::Error::NotSupported(
            "Start a video from a paired YouTube controller".into(),
        ))
    }

    #[zbus(property)]
    fn playback_status(&self) -> &'static str {
        self.state().playback_status()
    }

    #[zbus(property)]
    fn rate(&self) -> f64 {
        self.state().rate()
    }

    #[zbus(property)]
    async fn set_rate(&self, rate: f64) -> fdo::Result<()> {
        if rate == 0.0 {
            self.pause().await
        } else if rate == self.state().rate() {
            Ok(())
        } else {
            Err(fdo::Error::NotSupported(
                "Adjust playback speed in YouTube".into(),
            ))
        }
    }

    #[zbus(property)]
    fn minimum_rate(&self) -> f64 {
        self.state().rate().min(1.0)
    }

    #[zbus(property)]
    fn maximum_rate(&self) -> f64 {
        self.state().rate().max(1.0)
    }

    #[zbus(property)]
    fn metadata(&self) -> PropertyValues {
        self.state().metadata()
    }

    #[zbus(property)]
    fn volume(&self) -> f64 {
        1.0
    }

    #[zbus(property)]
    fn set_volume(&self, volume: f64) -> fdo::Result<()> {
        if volume == 1.0 {
            Ok(())
        } else {
            Err(fdo::Error::NotSupported(
                "Use the system volume controls".into(),
            ))
        }
    }

    #[zbus(property(emits_changed_signal = "false"))]
    fn position(&self) -> i64 {
        self.state().position(Instant::now())
    }

    #[zbus(property)]
    fn can_go_next(&self) -> bool {
        self.state().can_next()
    }

    #[zbus(property)]
    fn can_go_previous(&self) -> bool {
        self.state().can_previous()
    }

    #[zbus(property)]
    fn can_play(&self) -> bool {
        self.state().track.is_some()
    }

    #[zbus(property(emits_changed_signal = "const"))]
    fn can_pause(&self) -> bool {
        true
    }

    #[zbus(property)]
    fn can_seek(&self) -> bool {
        self.state().can_seek()
    }

    #[zbus(property(emits_changed_signal = "false"))]
    fn can_control(&self) -> bool {
        true
    }

    #[zbus(signal)]
    async fn seeked(
        emitter: &zbus::object_server::SignalEmitter<'_>,
        position: i64,
    ) -> zbus::Result<()>;
}

type PropertyValues = HashMap<&'static str, Value<'static>>;

struct MediaState {
    track: Option<MediaTrack>,
    track_path: Option<OwnedObjectPath>,
    observed: Instant,
}

impl MediaState {
    fn new(track: Option<MediaTrack>) -> Self {
        let track_path = track.as_ref().and_then(|track| {
            // A literal underscore is escaped too, keeping the path mapping injective.
            let id = track.id.replace('_', "_5f").replace('-', "_2d");
            OwnedObjectPath::try_from(format!("{PATH}/track/{id}")).ok()
        });
        Self {
            track,
            track_path,
            observed: Instant::now(),
        }
    }

    fn is_playing(&self) -> bool {
        self.track
            .as_ref()
            .is_some_and(|track| track.playback == MediaPlayback::Playing)
    }

    fn playback_status(&self) -> &'static str {
        match self.track.as_ref().map(|track| track.playback) {
            Some(MediaPlayback::Playing) => "Playing",
            Some(MediaPlayback::Paused) => "Paused",
            None => "Stopped",
        }
    }

    fn rate(&self) -> f64 {
        self.track
            .as_ref()
            .and_then(|track| track.position)
            .map_or(1.0, |position| position.rate)
    }

    fn position(&self, now: Instant) -> i64 {
        let Some(position) = self.track.as_ref().and_then(|track| track.position) else {
            return 0;
        };
        let elapsed = if self.is_playing() {
            now.duration_since(self.observed).as_secs_f64() * position.rate
        } else {
            0.0
        };
        ((position.seconds + elapsed).min(position.duration) * MICROSECONDS).round() as i64
    }

    fn can_next(&self) -> bool {
        self.track.as_ref().is_some_and(|track| track.can_next)
    }

    fn can_previous(&self) -> bool {
        self.track.as_ref().is_some_and(|track| track.can_previous)
    }

    fn can_seek(&self) -> bool {
        self.track
            .as_ref()
            .is_some_and(|track| track.can_seek && track.position.is_some())
    }

    fn metadata(&self) -> PropertyValues {
        let (Some(track), Some(path)) = (&self.track, &self.track_path) else {
            return PropertyValues::new();
        };
        let mut metadata = HashMap::from([
            ("mpris:trackid", Value::from(path.clone())),
            ("xesam:title", Value::from(track.title.clone())),
        ]);
        if let Some(artist) = &track.artist {
            metadata.insert("xesam:artist", Value::from(vec![artist.clone()]));
        }
        if let Some(position) = track.position {
            metadata.insert(
                "mpris:length",
                Value::I64((position.duration * MICROSECONDS).round() as i64),
            );
        }
        metadata
    }

    fn seek(&self, offset: i64, now: Instant) -> Option<PageCommand> {
        let track = self.track.as_ref().filter(|track| track.can_seek)?;
        let length = (track.position?.duration * MICROSECONDS).round() as i64;
        let position = self.position(now).saturating_add(offset).max(0);
        if position > length {
            return track.can_next.then_some(PageCommand::Next);
        }
        Some(PageCommand::Seek {
            seconds: position as f64 / MICROSECONDS,
            video_id: track.id.clone(),
        })
    }

    fn set_position(&self, track_id: &ObjectPath<'_>, position: i64) -> Option<PageCommand> {
        let path = self.track_path.as_ref()?;
        let track = self.track.as_ref().filter(|track| track.can_seek)?;
        let length = (track.position?.duration * MICROSECONDS).round() as i64;
        if path.as_str() != track_id.as_str() || !(0..=length).contains(&position) {
            return None;
        }
        Some(PageCommand::Seek {
            seconds: position as f64 / MICROSECONDS,
            video_id: track.id.clone(),
        })
    }

    fn changes(&self, next: &Self) -> (PropertyValues, Option<i64>) {
        let mut changes = HashMap::new();
        if self.playback_status() != next.playback_status() {
            changes.insert("PlaybackStatus", Value::from(next.playback_status()));
        }
        if self.rate() != next.rate() {
            let rate = next.rate();
            changes.insert("Rate", Value::F64(rate));
            changes.insert("MinimumRate", Value::F64(rate.min(1.0)));
            changes.insert("MaximumRate", Value::F64(rate.max(1.0)));
        }
        for (name, previous, current) in [
            ("CanPlay", self.track.is_some(), next.track.is_some()),
            ("CanGoNext", self.can_next(), next.can_next()),
            ("CanGoPrevious", self.can_previous(), next.can_previous()),
            ("CanSeek", self.can_seek(), next.can_seek()),
        ] {
            if previous != current {
                changes.insert(name, Value::Bool(current));
            }
        }
        let track_changed = self.track_path != next.track_path;
        let metadata_changed = match (&self.track, &next.track) {
            (Some(old), Some(new)) => {
                old.title != new.title
                    || old.artist != new.artist
                    || old.position.map(|p| p.duration) != new.position.map(|p| p.duration)
            }
            _ => track_changed,
        };
        if track_changed || metadata_changed {
            changes.insert("Metadata", Value::from(next.metadata()));
        }
        let position = next.position(next.observed);
        let discontinuity = self.position(next.observed).abs_diff(position) > 750_000;
        let has_position = |state: &Self| {
            state
                .track
                .as_ref()
                .is_some_and(|track| track.position.is_some())
        };
        let seeked = (!track_changed && has_position(self) && has_position(next) && discontinuity)
            .then_some(position);
        (changes, seeked)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::playback::MediaPosition;
    use std::time::Duration;
    use tokio::sync::oneshot;
    use zbus::{export::futures_core::Stream, Connection, Proxy};

    async fn next_message<S: Stream + Unpin>(stream: &mut S) -> S::Item {
        tokio::time::timeout(
            Duration::from_secs(3),
            std::future::poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)),
        )
        .await
        .expect("session-bus message timed out")
        .expect("session-bus stream ended")
    }

    #[tokio::test]
    #[ignore = "run under dbus-run-session"]
    async fn session_bus_signals_and_acknowledges_pause_without_metadata() {
        let client = Connection::session().await.unwrap();
        let bus = fdo::DBusProxy::new(&client).await.unwrap();
        let mut acquired = bus
            .receive_name_owner_changed_with_args(&[(0, NAME)])
            .await
            .unwrap();
        let (_updates, input) = watch::channel(None);
        let (starts, events) = mpsc::channel(1);
        let (pauses, mut requests) = mpsc::channel::<oneshot::Sender<Result<(), String>>>(1);
        let service = tokio::spawn(serve(
            input,
            events,
            |_| unreachable!(),
            move || {
                let pauses = pauses.clone();
                async move {
                    let (reply, result) = oneshot::channel();
                    pauses.send(reply).await.unwrap();
                    result.await.unwrap()
                }
            },
        ));
        next_message(&mut acquired).await;
        let player = Proxy::new(&client, NAME, PATH, PLAYER_INTERFACE)
            .await
            .unwrap();
        assert_eq!(
            player
                .get_property::<String>("PlaybackStatus")
                .await
                .unwrap(),
            "Stopped"
        );
        assert!(player.get_property::<bool>("CanPause").await.unwrap());

        for result in [Ok(()), Err("The receiver page changed".to_owned())] {
            let player = player.clone();
            let call = tokio::spawn(async move { player.call::<_, _, ()>("Pause", &()).await });
            let reply = tokio::time::timeout(Duration::from_secs(3), requests.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(
                !call.is_finished(),
                "Pause returned before the renderer replied"
            );
            let success = result.is_ok();
            reply.send(result).unwrap();
            assert_eq!(call.await.unwrap().is_ok(), success);
        }

        let playback = Proxy::new(&client, NAME, PATH, "io.github.bobozaur.YouTubeTV.Playback")
            .await
            .unwrap();
        let mut started = playback.receive_signal("PlaybackStarted").await.unwrap();
        let earlier = Instant::now() - Duration::from_secs(2);
        starts
            .send(PlaybackStart {
                at: earlier,
                intentional: true,
            })
            .await
            .unwrap();
        let message = next_message(&mut started).await;
        let (intentional, timestamp) = message.body().deserialize::<(bool, u64)>().unwrap();
        let age = gtk::glib::monotonic_time() as u64 - timestamp;
        assert!(intentional);
        assert!(
            (1_990_000..3_000_000).contains(&age),
            "unexpected event age {age}"
        );

        drop(starts);
        service.await.unwrap().unwrap();
    }

    fn track(id: &str) -> MediaTrack {
        MediaTrack {
            id: id.into(),
            title: "A video".into(),
            artist: Some("An artist".into()),
            playback: MediaPlayback::Playing,
            can_next: true,
            can_previous: false,
            can_seek: true,
            position: Some(MediaPosition {
                seconds: 9.0,
                duration: 30.0,
                rate: 1.0,
            }),
        }
    }

    #[test]
    fn relative_seek_uses_signed_microseconds_and_current_position() {
        let state = MediaState::new(Some(track("video-id")));
        let at = state.observed + Duration::from_secs(2);
        assert_eq!(
            state.seek(-2_500_000, at),
            Some(PageCommand::Seek {
                seconds: 8.5,
                video_id: "video-id".into()
            }),
        );
        assert_eq!(
            state.seek(i64::MIN, at),
            Some(PageCommand::Seek {
                seconds: 0.0,
                video_id: "video-id".into()
            }),
        );
        assert_eq!(state.seek(i64::MAX, at), Some(PageCommand::Next));
    }

    #[test]
    fn absolute_position_rejects_stale_tracks_and_out_of_bounds_requests() {
        let state = MediaState::new(Some(track("video-id")));
        let stale_track = MediaState::new(Some(track("video_id")));
        let id = state.track_path.as_ref().unwrap();
        assert_eq!(
            state.set_position(stale_track.track_path.as_ref().unwrap(), 9_750_000),
            None
        );
        assert_eq!(state.set_position(id, -1), None);
        assert_eq!(state.set_position(id, 30_000_001), None);
        assert_eq!(
            state.set_position(id, 9_750_000),
            Some(PageCommand::Seek {
                seconds: 9.75,
                video_id: "video-id".into()
            }),
        );
    }

    #[test]
    fn observed_position_does_not_by_itself_allow_seek() {
        let mut track = track("video");
        track.can_seek = false;
        let state = MediaState::new(Some(track));
        assert_eq!(state.position(state.observed), 9_000_000);
        assert!(!state.can_seek());
        assert!(state.seek(500_000, state.observed).is_none());
        assert!(state
            .set_position(state.track_path.as_ref().unwrap(), 10_000_000)
            .is_none());
    }

    #[test]
    fn ordinary_progress_emits_no_property_changes_and_a_seek_emits_position() {
        let prior = MediaState::new(Some(track("video")));
        let mut current = MediaState::new(prior.track.clone());
        current.observed = prior.observed + Duration::from_secs(1);
        current
            .track
            .as_mut()
            .unwrap()
            .position
            .as_mut()
            .unwrap()
            .seconds = 10.0;
        assert_eq!(prior.changes(&current), (PropertyValues::new(), None));
        current
            .track
            .as_mut()
            .unwrap()
            .position
            .as_mut()
            .unwrap()
            .seconds = 20.0;
        assert_eq!(
            prior.changes(&current),
            (PropertyValues::new(), Some(20_000_000))
        );
    }
}
