import { booleanValue, type SystemVolume } from './lounge';
import { type PageCommand, type PageEvent, type PageMediaTrack, type PlaybackPhase } from './protocol';

type Emit = (event: PageEvent) => void;

interface YouTubePlayerElement extends HTMLElement {
  setVolume?: (percent: number) => void;
  mute?: () => void;
  unMute?: () => void;
}

function mediaSession(session: MediaSession | undefined) {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
  if (session) {
    const setActionHandler = session.setActionHandler;
    session.setActionHandler = (action, handler) => {
      setActionHandler.call(session, action, handler);
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    };

    // WebKit's own MPRIS player needs native metadata. Keep the website's
    // metadata available on this session while the receiver owns desktop MPRIS.
    const property = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(session), 'metadata');
    if (property?.set && typeof MediaMetadata === 'function') {
      let metadata = session.metadata;
      property.set.call(session, new MediaMetadata());
      Object.defineProperty(session, 'metadata', {
        enumerable: property.enumerable,
        get: () => metadata,
        set(value: MediaMetadata | null) {
          if (value !== null && !(value instanceof MediaMetadata)) throw new TypeError('Expected MediaMetadata or null');
          metadata = value;
        },
      });
    }
  }
  return {
    session,
    has(action: MediaSessionAction) { return handlers.has(action); },
    invoke(action: MediaSessionAction, detail?: Partial<MediaSessionActionDetails>) {
      const handler = handlers.get(action);
      if (!handler) return false;
      handler({ action, ...detail });
      return true;
    },
  };
}

export class Player {
  private video: HTMLVideoElement | undefined;
  private media;
  private volume: SystemVolume | undefined;
  private intent: 'play' | 'pause' | undefined;
  private phase: PlaybackPhase = 'idle';
  private active = false;
  private playbackBlocked = false;
  private adPosition: number | undefined;
  private key = '';
  private trackKey = '';
  private trackId = '';
  private track: PageMediaTrack | null = null;
  private next: boolean | undefined;
  private previous: boolean | undefined;
  private autoplay: string | null = null;
  // A new receiver session defaults to loop off. The page publishes changes
  // through onLoopModeChanged / onPlaylistModeChanged.
  private loopOff: boolean | undefined = true;
  private content = '';
  private nonce: string | null = null;
  private ending: { hasNext: boolean | undefined } | undefined;
  private nativeEnd = false;
  private timer: number | undefined;

  constructor(private page: Window, private emit: Emit) {
    this.media = mediaSession(page.navigator.mediaSession);
    const doc = page.document;
    for (const event of ['play', 'playing', 'waiting', 'pause', 'ended', 'emptied', 'error', 'volumechange', 'timeupdate']) {
      doc.addEventListener(event, this.onMedia, true);
    }
    // Sample the position for MPRIS even when the timeupdate cadence changes.
    this.timer = page.setInterval(() => this.sample(), 500);
    page.addEventListener('pagehide', () => page.clearInterval(this.timer), { once: true });
  }

  get engaged(): boolean {
    const video = this.receiverVideo();
    return this.active || this.intent === 'play' || !!(video && !video.paused && !video.ended);
  }

  requestPlay(alreadyPlaying = false): void {
    this.playbackBlocked = false;
    this.intent = 'play';
    this.emit({ type: 'play-requested' });
    if (alreadyPlaying) {
      // A repeated Play can be accepted with no new 'playing' event. Require
      // the same, already-playing element to remain playable after delivery.
      const video = this.receiverVideo();
      if (this.phase === 'playing' && video) this.page.setTimeout(() => {
        if (this.intent === 'play' && this.video === video && !video.paused && !video.ended && video.readyState >= 3)
          this.playing();
      }, 0);
    }
  }

  remote(action: string, fields: Record<string, unknown>): void {
    if (action === 'play') this.requestPlay(true);
    else if (action === 'pause' || action === 'stopVideo') this.intent = 'pause';
    else if (action === 'setPlaylist') {
      this.changeQueue();
      let videoId = fields.videoId;
      if (typeof fields.videoEntry === 'string') {
        try { videoId = JSON.parse(fields.videoEntry)?.videoId; } catch { videoId = undefined; }
      }
      if ((typeof videoId === 'string' && videoId || typeof fields.listId === 'string' && fields.listId)
        && (fields.playbackState === undefined || fields.playbackState === 'PLAYING')) {
        // A playlist replacement can keep the current content playing without
        // issuing Play. It must not leave intent for a later buffering recovery.
        if (!(this.active && this.content && this.content === videoId)) this.requestPlay();
      } else {
        this.intent = fields.playbackState === 'PAUSED' || fields.playbackState === 'CUED' ? 'pause' : undefined;
      }
    } else if (['updatePlaylist', 'next', 'previous', 'reloadWatchNext'].includes(action)) {
      this.changeQueue();
    } else if (action === 'setPlaylistMode' || action === 'setLoopMode') {
      if (booleanValue(fields.loopEnabled) !== false && fields.loopMode !== 'LOOP_MODE_OFF')
        this.loopOff = undefined;
    } else if (action === 'setAutoplayMode') {
      this.autoplay = null;
    }
  }

  report(action: string, fields: URLSearchParams): void {
    if (action === 'onHasPreviousNextChanged') {
      this.next = booleanValue(fields.get('hasNext'));
      this.previous = booleanValue(fields.get('hasPrevious'));
    } else if (action === 'onAutoplayModeChanged') {
      this.autoplay = fields.get('autoplayMode');
    } else if (action === 'onLoopModeChanged') {
      this.loopOff = fields.has('loopMode') ? fields.get('loopMode') === 'LOOP_MODE_OFF' : undefined;
    } else if (action === 'onPlaylistModeChanged') {
      const loop = booleanValue(fields.get('loopEnabled'));
      this.loopOff = loop === undefined ? undefined : !loop;
    }
    if (action === 'nowPlaying' || action === 'onStateChange') {
      const id = fields.get('videoId'), nonce = fields.get('cpn');
      if (id && id !== this.content) {
        this.content = id;
        this.nativeEnd = false;
        this.ending = undefined;
      }
      const state = fields.get('state');
      if (state === '1' && nonce) {
        this.nonce = nonce;
        this.nativeEnd = false;
      } else if (state === '0' && ((nonce && nonce === this.nonce) || (id && id === this.content))) {
        this.nativeEnd = true;
      }
      // A native pause supplies intent when the element is already paused and
      // will not emit another pause event, for example during buffering.
      if (this.intent === 'pause' && (state === '2' || state === '-1') && this.receiverVideo()?.paused)
        this.paused();
    }
    this.finishIfExhausted();
  }

  setSystemVolume(volume: SystemVolume): void {
    const previous = this.volume;
    this.volume = volume;
    const video = this.receiverVideo();
    if (video?.currentSrc) {
      // The TV player exposes the volume methods from YouTube's Player API.
      // Updating its logical controls makes the page publish the change to its
      // senders. The OS remains the audio attenuator.
      const player = video.closest<YouTubePlayerElement>('.html5-video-player');
      try {
        if (previous?.volume !== volume.volume) player?.setVolume?.(Math.min(100, volume.volume));
        if (previous?.muted !== volume.muted) {
          if (volume.muted) player?.mute?.();
          else player?.unMute?.();
        }
      } catch {
        this.emit({ type: 'diagnostic', code: 'player-volume-feedback-unavailable' });
      }
    }
    this.unity(video);
  }

  finalDisconnect(): void {
    this.playbackBlocked = true;
    this.intent = undefined;
    this.active = false;
    this.ending = undefined;
    this.nativeEnd = false;
    this.phase = 'idle';
    this.key = '';
    this.video?.pause();
    this.clearTrack();
  }

  control(command: Exclude<PageCommand, { type: 'pair' | 'system-volume' }>): void {
    if (command.type === 'confirm-pause') {
      this.confirmPause(command.id);
      return;
    }
    const video = this.receiverVideo();
    const action = command.type === 'toggle' ? (video && !video.paused && !video.ended ? 'pause' : 'play') : command.type;
    if (action === 'play' || action === 'pause') {
      if (!video?.currentSrc && !this.media.has(action)) return;
      if (action === 'play') this.requestPlay(true);
      else this.intent = 'pause';
      if (this.media.invoke(action)) return;
      if (action === 'pause') {
        video?.pause();
        if (video?.paused) this.paused();
      } else if (video) {
        void video.play().catch(() => this.emit({ type: 'diagnostic', code: 'player-play-rejected' }));
      }
    } else if (command.type === 'seek') {
      const position = this.track?.position;
      if (!video || !position || !this.track?.canSeek || command.videoId !== this.track.id
        || !Number.isFinite(command.seconds) || command.seconds < 0 || command.seconds > position.duration) return;
      if (!this.media.invoke('seekto', { seekTime: command.seconds })) video.currentTime = command.seconds;
    } else {
      this.media.invoke(action === 'next' ? 'nexttrack' : 'previoustrack');
    }
  }

  private confirmPause(id: string): void {
    const engaged = this.engaged || Array.from(this.receiverVideos()).some(video => !video.paused && !video.ended);
    if (engaged) this.playbackBlocked = true;
    this.intent = undefined;
    this.ending = undefined;
    this.adPosition = undefined;
    try {
      if (engaged) this.media.invoke('pause');
    } catch {
      this.emit({ type: 'diagnostic', code: 'player-pause-handler-failed' });
    }
    // Cancel an outstanding play() or an asynchronous site pause, including
    // a buffering element. New deliberate Play releases the playback block.
    const videos = this.receiverVideos();
    for (const video of videos) video.pause();
    const paused = Array.from(videos).every(video => video.paused);
    if (paused && engaged) {
      this.intent = 'pause';
      this.paused();
    }
    this.emit({ type: 'pause-result', id, paused });
  }

  private receiverVideos(): NodeListOf<HTMLVideoElement> {
    const doc = this.page.document;
    // The watch container excludes home-screen previews. The main player also
    // exposes this class when the fixed container ID is absent.
    const root = doc.getElementById('ytlr-player__player-container');
    return root ? root.querySelectorAll<HTMLVideoElement>('video.html5-main-video')
      : doc.querySelectorAll<HTMLVideoElement>('.html5-video-player video.html5-main-video');
  }

  private receiverVideo(): HTMLVideoElement | undefined {
    const videos = this.receiverVideos();
    const video = videos.length === 1 ? videos[0] : undefined;
    if (video !== this.video) {
      this.video = video;
      this.adPosition = undefined;
      this.ending = undefined;
      this.nativeEnd = false;
      this.clearTrack();
      this.unity(video);
    }
    return video;
  }

  private onMedia = (event: Event): void => {
    const video = this.receiverVideo();
    if (!video || event.target !== video) return;
    switch (event.type) {
      case 'volumechange':
        this.unity(video);
        break;
      case 'play':
        if ((this.phase === 'idle' || this.phase === 'paused') && !this.intent
          && this.page.navigator.userActivation?.isActive) this.requestPlay();
        if (this.playbackBlocked) video.pause();
        break;
      case 'playing':
        if (this.playbackBlocked) {
          video.pause();
          break;
        }
        if (!video.paused && !video.ended) this.playing();
        break;
      case 'timeupdate':
        // A preroll can hand the same element back without a new playing event.
        // Wait for content to advance with the ad markers gone.
        if (this.adPosition !== undefined && !this.playbackBlocked && !video.paused && !video.ended
          && !video.seeking && video.readyState >= 3) {
          if (!this.ad(video) && video.currentTime > this.adPosition) this.playing();
          else this.adPosition = video.currentTime;
        }
        break;
      case 'waiting':
      case 'emptied':
        if (event.type === 'emptied') {
          this.ending = undefined;
          this.nativeEnd = false;
        }
        if (!video.paused || this.active || this.intent === 'play') this.observe('buffering');
        break;
      case 'pause':
        if (video.ended || this.ending) break;
        if (this.intent === 'pause' || (this.active && this.intent !== 'play' && !video.seeking && !this.ad(video)))
          this.paused();
        break;
      case 'ended':
        if (this.ad(video) || this.intent === 'play') {
          this.observe('buffering');
          break;
        }
        // The TV app clears its Next controls while handing off to another
        // video. Retain the queue information from before this item ended.
        this.ending = { hasNext: this.next };
        this.observe('ended', false, this.next === true ? true : undefined);
        this.finishIfExhausted();
        break;
      case 'error':
        if (this.intent || this.active) this.emit({ type: 'diagnostic', code: 'player-media-error' });
        this.intent = undefined;
        this.active = false;
        this.observe('idle');
        this.clearTrack();
        break;
    }
  };

  private ad(video: HTMLVideoElement): boolean {
    return video.closest('.ad-showing, .ad-interrupting') !== null;
  }

  private unity(video: HTMLVideoElement | undefined): void {
    if (!video) return;
    if (video.volume !== 1) video.volume = 1;
    if (video.muted) video.muted = false;
  }

  private changeQueue(): void {
    this.next = this.previous = undefined;
    this.ending = undefined;
    this.nativeEnd = false;
    this.nonce = null;
  }

  private finishIfExhausted(): void {
    if (this.ending?.hasNext === false && this.nativeEnd && this.loopOff === true
      && (this.autoplay === 'DISABLED' || this.autoplay === 'UNSUPPORTED')) {
      this.active = false;
      this.observe('ended', false, false);
      this.clearTrack();
    }
  }

  private playing(): void {
    const video = this.video;
    this.active = true;
    this.ending = undefined;
    this.nativeEnd = false;
    if (video && this.ad(video)) {
      this.adPosition = video.currentTime;
      this.observe('playing', false, undefined, true);
      return;
    }
    this.adPosition = undefined;
    const intentional = this.intent === 'play';
    this.intent = undefined;
    this.observe('playing', intentional);
    this.sample();
  }

  private paused(): void {
    const intentional = this.intent === 'pause';
    this.intent = undefined;
    this.active = false;
    this.observe('paused', intentional);
    this.sample();
  }

  private observe(phase: PlaybackPhase, intentional = false, hasNext?: boolean, advertisement = false): void {
    const key = phase + '/' + String(hasNext) + '/' + String(advertisement);
    this.phase = phase;
    if (this.key !== key || intentional) {
      this.key = key;
      this.emit({ type: 'playback', phase, intentional, hasNext, ...(advertisement ? { advertisement } : {}) });
    }
  }

  private clearTrack(): void {
    this.trackKey = '';
    this.trackId = '';
    if (!this.track) return;
    this.track = null;
    this.emit({ type: 'media', track: null });
  }

  private sample(): void {
    const video = this.receiverVideo(), metadata = this.media.session?.metadata;
    if (!video?.currentSrc || !metadata?.title || this.ad(video) || this.phase === 'idle') return;
    if (this.phase === 'ended' && !this.active) return;
    const identity = JSON.stringify([this.content, metadata.title, metadata.artist]);
    if (identity !== this.trackKey) {
      this.trackKey = identity;
      this.trackId = this.page.crypto.randomUUID();
    }
    const position = Number.isFinite(video.duration) && video.duration > 0
      && video.currentTime >= 0 && video.currentTime <= video.duration && video.playbackRate > 0
      ? { seconds: video.currentTime, duration: video.duration, rate: video.playbackRate }
      : undefined;
    const seekable = video.seekable;
    const track: PageMediaTrack = {
      id: this.trackId, title: metadata.title, artist: metadata.artist,
      playback: this.phase === 'paused' ? 'paused' : 'playing',
      canPrevious: this.previous ?? this.media.has('previoustrack'),
      canNext: this.next ?? this.media.has('nexttrack'),
      canSeek: !!position && seekable.length === 1 && seekable.start(0) <= 0.25 && seekable.end(0) >= video.duration - 0.25,
      position,
    };
    if (JSON.stringify(this.track) !== JSON.stringify(track)) {
      this.track = track;
      this.emit({ type: 'media', track });
    }
  }
}
