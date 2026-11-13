import type { PageCommand, PageEvent } from './protocol';

export const YOUTUBE_BUILD = 'kabuki.base_cr.en_US.vrXMkTEZrDk.es5.O';
export const YOUTUBE_PLAYER_BUILD = 'fad7e4e9';
type VolumeEvent = Extract<PageEvent, { type: 'volume' }>;
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;

export function booleanValue(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return undefined;
}
function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))) return;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}
export function mdxVolumeIntent(value: unknown): VolumeEvent | undefined {
  const data = record(value);
  if (!data) return;
  const result: VolumeEvent = { type: 'volume' };
  const delta = numeric(data.delta), percent = numeric(data.volume), muted = booleanValue(data.muted);
  // MDX defines delta relative to the current level, even if volume is also sent.
  if (delta !== undefined && Math.abs(delta) <= 100) result.delta = delta;
  else if (data.delta === undefined && percent !== undefined && percent >= 0 && percent <= 100) result.percent = percent;
  if (muted !== undefined) result.muted = muted;
  return Object.keys(result).length > 1 ? result : undefined;
}

export function volumeActionIntent(value: unknown): VolumeEvent | undefined {
  const action = record(value);
  if (!action) return;
  switch (action.volumeControlType) {
    case 'VOLUME_CONTROL_ACTION_TYPE_MUTE': return { type: 'volume', muted: true };
    case 'VOLUME_CONTROL_ACTION_TYPE_UNMUTE': return { type: 'volume', muted: false };
    case 'VOLUME_CONTROL_ACTION_TYPE_SET_ABSOLUTE': return mdxVolumeIntent({ volume: action.volumeControlValue });
  }
}

/** Physical loss is not an explicit departure. Invalidation retains the last count. */
export class ControllerPresence {
  private ids = new Set<string>();
  private known = false;
  invalidate(): Extract<PageEvent, { type: 'controllers' }> {
    this.known = false;
    return { type: 'controllers', count: this.ids.size, known: false };
  }
  observe(ids: readonly string[], explicitDeparture?: string): { observation: Extract<PageEvent, { type: 'controllers' }>; final: boolean } {
    const next = new Set(ids);
    const final = this.known && explicitDeparture !== undefined && this.ids.has(explicitDeparture)
      && next.size === 0;
    this.ids = next; this.known = true;
    return { observation: { type: 'controllers', count: next.size, known: true }, final };
  }
}

/** A completed matching native response is required; restricted Next is not queue end. */
export function queueContinuation(facts: {
  responseMatches: boolean; responseComplete: boolean; adActive: boolean;
  hasNext: unknown; autoplayMode: unknown;
}): boolean | undefined {
  if (!facts.responseMatches || !facts.responseComplete || facts.adActive) return;
  if (facts.hasNext === true) return true;
  if (facts.hasNext === false && facts.autoplayMode === 'DISABLED') return false;
  return undefined;
}

export function explicitDeparture(value: unknown): string | undefined {
  const details = record(value);
  if (!details || booleanValue(details.ui) !== true || typeof details.deviceId !== 'string') return;
  if (['MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER',
    'MDX_SESSION_DISCONNECT_BEHAVIOR_ROUTE_UNSELECTED',
    'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER_PLAY_ON_PHONE'].includes(String(details.disconnectBehavior)))
    return details.deviceId;
  return undefined;
}

function jsonRecord(value: unknown): RecordValue | undefined {
  try { return record(typeof value === 'string' ? JSON.parse(value) : value); } catch { return; }
}

// These are foreign, minified page objects. All access remains inside one
// fingerprinted adapter, with runtime checks before installing any private hook.
type Native = Record<string, any>;
interface PageWindow extends Window {
  _yttv?: Native;
  ytcfg?: { get(name: string): unknown };
  __youtubeTVPageAdapter?: boolean;
}

/** The configured receiver root excludes preview players; ambiguity is not proof. */
export function receiverVideo(root: ParentNode | null): HTMLVideoElement | undefined {
  const videos = root?.querySelectorAll<HTMLVideoElement>('video.html5-main-video');
  return videos?.length === 1 ? videos[0] : undefined;
}

export async function installPageAdapter(page: PageWindow = window as PageWindow): Promise<void> {
  if (page.__youtubeTVPageAdapter) return;
  page.__youtubeTVPageAdapter = true;
  const emit = (event: PageEvent) => page.postMessage({ channel: 'youtube-tv:page', event }, page.location.origin);
  const diagnostics = new Set<string>();
  const diagnostic = (code: string) => {
    if (!diagnostics.has(code)) { diagnostics.add(code); emit({ type: 'diagnostic', code }); }
  };
  const presence = new ControllerPresence();
  let system: { volume: number; muted: boolean } | undefined;
  let owner: Native | undefined, nativePlayer: Native | undefined, x: Native | undefined;
  let ready = false, intent: 'play' | 'pause' | undefined, lastPlayback = '';
  let dispatchingMdx = false, suppressVolume = false;
  const patchedPlayers = new WeakSet<object>();
  const attachedVideos = new Map<HTMLVideoElement, { volume: number; muted: boolean; changed: () => void }>();
  const restorations: (() => void)[] = [];
  let receiverRoot: HTMLElement | null = null, receiverRootId = '', observer: MutationObserver | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let updateLogicalVolume: (() => void) | undefined;
  let updateMediaSession: (() => void) | undefined;

  function unity(video: HTMLVideoElement): void {
    if (video.volume !== 1) video.volume = 1;
    if (video.muted) video.muted = false;
  }
  function attachVideos(): void {
    if (!ready) return;
    const currentRoot = page.document.getElementById(receiverRootId);
    if (currentRoot !== receiverRoot) {
      observer?.disconnect(); receiverRoot = currentRoot;
      if (receiverRoot) observer?.observe(receiverRoot, { childList: true, subtree: true });
    }
    const video = receiverVideo(receiverRoot);
    if ((receiverRoot?.querySelectorAll('video.html5-main-video').length ?? 0) > 1) {
      unsupported('receiver-video-ambiguous'); return;
    }
    for (const [previous, original] of attachedVideos) {
      if (previous === video) continue;
      previous.removeEventListener('volumechange', original.changed);
      previous.volume = original.volume; previous.muted = original.muted;
      attachedVideos.delete(previous);
    }
    if (video) {
      if (!attachedVideos.has(video)) {
        const changed = () => { if (ready && receiverVideo(receiverRoot) === video) unity(video); };
        attachedVideos.set(video, { volume: video.volume, muted: video.muted, changed });
      // Never interpret volumechange as user intent: initialization, ad fades and
      // reconnect resets generate the same event. The OS is the only attenuator.
        video.addEventListener('volumechange', changed);
      }
      unity(video);
    }
  }
  function replace(target: Native, key: string, replacement: unknown): void {
    const original = target[key]; target[key] = replacement;
    restorations.push(() => { if (target[key] === replacement) target[key] = original; });
  }
  function rollback(): void {
    ready = false; clearInterval(timer); observer?.disconnect();
    for (const restore of restorations.splice(0).reverse()) {
      try { restore(); } catch { diagnostic('native-hook-rollback-failed'); }
    }
    for (const [video, original] of attachedVideos) {
      video.removeEventListener('volumechange', original.changed);
      video.volume = original.volume; video.muted = original.muted;
    }
    attachedVideos.clear();
  }
  function unsupported(code: string): void {
    rollback(); diagnostic(code);
    emit({ type: 'ready', build, protocol: 'unsupported', detail: 'This YouTube build or native interface is not qualified.' });
    emit(presence.invalidate());
  }

  function feedback(): void {
    if (!ready || !system || !owner) return;
    updateLogicalVolume?.();
    owner.sendMessage('onVolumeChanged', { volume: Math.min(100, system.volume), muted: system.muted });
  }
  function volume(event: VolumeEvent | undefined): void {
    if (event && !suppressVolume) emit(event);
  }
  function control(command: PageCommand): void {
    if (command.type === 'system-volume') {
      if (!Number.isFinite(command.volume) || command.volume < 0 || typeof command.muted !== 'boolean') return;
      system = { volume: command.volume, muted: command.muted };
      suppressVolume = true;
      try { feedback(); attachVideos(); } finally { suppressVolume = false; }
      return;
    }
    if (!ready || !owner) {
      if (command.type === 'pause') {
        // Emergency/basic Pause remains available without any private page API.
        const media = [...page.document.querySelectorAll<HTMLMediaElement>('video, audio')];
        for (const item of media) item.pause();
        if (media.length && media.every(item => item.paused)) emit({ type: 'playback', phase: 'paused', intentional: true });
      } else diagnostic('page-command-before-protocol-ready');
      return;
    }
    if (command.type === 'pair') {
      const parameters = new URLSearchParams(command.parameters);
      if ((!parameters.get('pairingCode') && !parameters.get('reversePairingCode'))
        || (parameters.has('theme') && parameters.get('theme') !== 'cl')) {
        diagnostic('unsupported-pairing-parameters'); return;
      }
      parameters.set('theme', 'cl');
      page.location.hash = '/?' + parameters.toString();
      return;
    }
    const action = command.type === 'toggle' ? nativePlayer?.isPlaying ? 'pause' : 'play' : command.type;
    if (action === 'seek') {
      if (command.type === 'seek' && Number.isFinite(command.seconds) && command.seconds >= 0)
        owner.Tb('seekTo', { newTime: String(command.seconds) });
    } else if (['play', 'pause', 'next', 'previous'].includes(action)) owner.Tb(action, {});
  }
  page.addEventListener('message', event => {
    if (event.source !== page || event.origin !== page.location.origin || event.data?.channel !== 'youtube-tv:host') return;
    const command = event.data.command as PageCommand | undefined;
    if (command && typeof command.type === 'string') control(command);
  });

  const editable = (target: EventTarget | null): boolean => target instanceof Element
    && (!!target.closest('input, textarea, select, [contenteditable="true"]'));
  page.addEventListener('keydown', event => {
    if (!ready || !event.isTrusted || event.ctrlKey || event.altKey || event.metaKey || editable(event.target)) return;
    let request: VolumeEvent | undefined;
    if (event.key === '+' || event.key === '=') request = { type: 'volume', delta: 5 };
    else if (event.key === '-') request = { type: 'volume', delta: -5 };
    else if (event.key.toLowerCase() === 'm' && system) request = { type: 'volume', muted: !system.muted };
    if (request) { event.preventDefault(); event.stopImmediatePropagation(); volume(request); }
    // Directional/navigation keys remain owned by YouTube. Desktop audio keys
    // remain owned by the OS, avoiding a second volume change from this page.
  }, true);

  let build = 'unknown', qualificationStage = 'native-bootstrap-unavailable';
  const bootstrapDeadline = Date.now() + 30_000;
  async function bootstrapValue<T>(read: () => T | undefined | null): Promise<T> {
    do {
      const value = read();
      if (value !== undefined && value !== null) return value;
      await new Promise(resolve => setTimeout(resolve, 500));
    } while (Date.now() < bootstrapDeadline);
    throw new Error('Native bootstrap deadline exceeded');
  }
  try {
    x = await bootstrapValue(() => {
      const value = page._yttv;
      return value?.As && value?.zJ && value?.vS ? value : undefined;
    });
    qualificationStage = 'native-build-unsupported';
    const urls = [...page.document.scripts].map(script => script.src);
    const builds = new Set(urls.map(url => url.match(/\/k=([^/]+)\/.*\/m=(?:base|main)(?:$|[,&])/)).filter(Boolean).map(match => match![1]));
    build = builds.size === 1 ? [...builds][0] : 'unknown';
    if (build !== YOUTUBE_BUILD || !x?.As || !x?.zJ || !x?.vS || !x?.Yr || !x?.O || !x?.sp?.getInstance)
      throw new Error('Unsupported page build');
    qualificationStage = 'receiver-config-unavailable';
    const receiver = await bootstrapValue(() => {
      const configurations = record(page.ytcfg?.get('WEB_PLAYER_CONTEXT_CONFIGS'));
      const value = record(configurations?.WEB_PLAYER_CONTEXT_CONFIG_ID_LIVING_ROOM_WATCH);
      return typeof value?.rootElementId === 'string' && typeof value.jsUrl === 'string' ? value : undefined;
    });
    qualificationStage = 'receiver-player-unsupported';
    if (typeof receiver?.rootElementId !== 'string'
      || typeof receiver.jsUrl !== 'string' || !receiver.jsUrl.includes(`/s/player/${YOUTUBE_PLAYER_BUILD}/`))
      throw new Error('Unsupported receiver player');
    receiverRootId = receiver.rootElementId;
    qualificationStage = 'receiver-root-unavailable';
    receiverRoot = await bootstrapValue(() => page.document.getElementById(receiverRootId));
    qualificationStage = 'mdx-bootstrap-unavailable';
    let managerTimer: ReturnType<typeof setTimeout> | undefined;
    const manager = await Promise.race([x.As(x.zJ), new Promise<never>((_resolve, reject) => {
      managerTimer = setTimeout(() => reject(new Error('MDX bootstrap timeout')), 35_000);
    })]).finally(() => clearTimeout(managerTimer));
    qualificationStage = 'receiver-interface-unsupported';
    const facade = manager.Cd();
    owner = x.vS();
    if (typeof facade?.Ze !== 'function' || typeof facade?.qM !== 'function'
      || typeof owner?.Tb !== 'function' || typeof owner?.sendMessage !== 'function')
      throw new Error('Unsupported receiver shape');
    qualificationStage = 'volume-interface-unsupported';
    const mdxVolume = x.I.get(x.sWb), resolver = x.kk();
    if (typeof mdxVolume?.ZI !== 'function' || typeof resolver?.resolveCommand !== 'function')
      throw new Error('Unsupported volume shape');
    qualificationStage = 'native-hook-installation-failed';
    const bus = x.sp.getInstance();
    const subscribe = (name: string, callback: (data: Native) => void) => {
      const unsubscribe = x!.Yr(bus, new x!.O(name), presence, callback);
      if (typeof unsubscribe === 'function') restorations.push(unsubscribe);
    };
    subscribe('mdx-session:disconnected', () => emit(presence.invalidate()));
    subscribe('mdx-session:remoteConnected', () => { feedback(); });
    subscribe('mdx-session:remoteStatusChanged', data => {
      // A transport reset emits [] without a Lounge membership snapshot.
      if (Array.isArray(data?.devices) && data.devices.length === 0 && !dispatchingMdx)
        emit(presence.invalidate());
    });

    const originalDispatch = owner.Tb;
    replace(owner, 'Tb', function (this: Native, action: string, parameters: Native = {}) {
      if (action === 'setVolume') { volume(mdxVolumeIntent(parameters)); feedback(); return; }
      if (action === 'play') intent = 'play';
      if (action === 'pause') intent = 'pause';
      if (action === 'setPlaylist' && nativePlayer?.isPlaybackInitiated === false) intent = 'play';
      // Joining an already controlled session and later Play remain observational
      // until the real sender metadata contract is qualified. Never drop first.
      const details = action === 'loungeStatus' ? jsonRecord(parameters.connectionEventDetails) : undefined;
      dispatchingMdx = true;
      try { return originalDispatch.call(this, action, parameters); }
      finally {
        dispatchingMdx = false;
        if (action === 'loungeStatus') {
          let snapshot: unknown;
          try { snapshot = typeof parameters.devices === 'string' ? JSON.parse(parameters.devices) : parameters.devices; } catch { /* Unknown membership. */ }
          if (!Array.isArray(snapshot)) emit(presence.invalidate());
          else {
            const ids = facade.Ze().map((device: Native) => device.id).filter((id: unknown): id is string => typeof id === 'string');
            const result = presence.observe(ids, explicitDeparture(details));
            emit(result.observation);
            if (result.final) emit({ type: 'final-disconnect' });
          }
        }
      }
    });
    const originalSend = owner.sendMessage;
    replace(owner, 'sendMessage', function (this: Native, action: string, parameters: Native = {}) {
      if (action === 'onVolumeChanged') {
        if (!system) return;
        parameters = { volume: Math.min(100, system.volume), muted: system.muted };
      }
      return originalSend.call(this, action, parameters);
    });
    // In this build ZI is also called with 100 after disconnect. Real phone
    // requests are intercepted above; reset/initialization must not write the OS.
    replace(mdxVolume, 'ZI', () => {});
    const resolve = resolver.resolveCommand;
    replace(resolver, 'resolveCommand', function (this: Native, command: Native, ...rest: unknown[]) {
      const action = volumeActionIntent(command?.volumeControlAction);
      if (action) { volume(action); return; }
      const signal = command?.signalAction?.signal;
      if (signal === 'VOLUME_UP' || signal === 'VOLUME_DOWN') {
        volume({ type: 'volume', delta: signal === 'VOLUME_UP' ? 5 : -5 }); return;
      }
      if (signal === 'MUTE' || signal === 'UNMUTE') {
        volume({ type: 'volume', muted: signal === 'MUTE' }); return;
      }
      return resolve.call(this, command, ...rest);
    });

    function patchPlayer(): void {
      const candidate = x!.I.get(x!.Hr);
      if (typeof candidate?.nU !== 'function' || typeof candidate?.setVolume !== 'function') return;
      nativePlayer = candidate;
      if (patchedPlayers.has(candidate)) return;
      patchedPlayers.add(candidate);
      const update = candidate.nU;
      updateLogicalVolume = () => {
        if (system) update.call(candidate, { volume: Math.min(100, system.volume), muted: system.muted });
      };
      replace(candidate, 'nU', () => updateLogicalVolume?.());
      replace(candidate, 'setVolume', () => Promise.resolve());
      replace(candidate, 'mute', () => Promise.resolve());
      replace(candidate, 'unMute', () => Promise.resolve());
      const unsubscribe = candidate.onUserInitiatedTogglePlaying?.((paused: unknown) => {
        // The inspected source emits true for user pause and false for user play.
        if (paused === true) intent = 'pause';
        else if (paused === false) intent = 'play';
      });
      if (typeof unsubscribe === 'function') restorations.push(unsubscribe);
      updateLogicalVolume();
    }
    // This fingerprint has no first-party MediaSession handlers. Yield each
    // action if the site subsequently installs one; the standard API has no getter.
    function installMediaSession(): void {
      const session = page.navigator?.mediaSession;
      const Metadata = (page as unknown as { MediaMetadata?: typeof MediaMetadata }).MediaMetadata;
      if (!session || typeof session.setActionHandler !== 'function' || !Metadata) return;
      if (session.metadata || session.playbackState !== 'none') return;
      const originalSet = session.setActionHandler.bind(session);
      const actions = new Map<MediaSessionAction, MediaSessionActionHandler>();
      const yielded = new Set<MediaSessionAction>();
      const originalMetadata = session.metadata, originalState = session.playbackState;
      let ownMetadata: MediaMetadata | null = null, metadataKey = '', ownState: MediaSessionPlaybackState | undefined;
      let positionOwned = false;
      replace(session as unknown as Native, 'setActionHandler', (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
        yielded.add(action); actions.delete(action); originalSet(action, handler);
      });
      const action = (name: MediaSessionAction, handler: MediaSessionActionHandler | undefined) => {
        if (yielded.has(name)) return;
        if (!handler) {
          if (actions.delete(name)) originalSet(name, null);
        } else if (!actions.has(name)) {
          try { originalSet(name, handler); actions.set(name, handler); }
          catch { diagnostic('media-session-action-unavailable'); }
        }
      };
      restorations.push(() => {
        for (const name of actions.keys()) originalSet(name, null);
        if (session.metadata === ownMetadata) session.metadata = originalMetadata;
        if (ownState && session.playbackState === ownState) session.playbackState = originalState;
        if (positionOwned) session.setPositionState?.();
      });
      updateMediaSession = () => {
        try {
          const response = typeof x!.pp === 'function' ? x!.pp() : undefined;
          const details = response?.videoDetails;
          const current = typeof x!.op === 'function' ? x!.op() : undefined;
          const active = !!current && details?.videoId === current && response?.playabilityStatus?.status === 'OK'
            && nativePlayer?.isAdActive === false && nativePlayer.isPlaybackInitiated === true;
          const lifecycle = x!.lT ? x!.I.get(x!.lT) : undefined;
          const duration = nativePlayer?.getDuration?.(), position = nativePlayer?.getCurrentTime?.();
          const seekable = active && typeof x!.fta === 'function' && x!.fta() === true
            && Number.isFinite(duration) && duration > 0 && Number.isFinite(position) && position >= 0 && position <= duration;
          action('play', active ? () => control({ type: 'play' }) : undefined);
          action('pause', active ? () => control({ type: 'pause' }) : undefined);
          action('nexttrack', active && lifecycle?.sv?.().type === 'allowedAndAvailable'
            ? () => { intent = 'play'; control({ type: 'next' }); } : undefined);
          action('previoustrack', active && lifecycle?.tv?.().type === 'allowedAndAvailable'
            ? () => { intent = 'play'; control({ type: 'previous' }); } : undefined);
          action('seekto', seekable ? event => {
            const seconds = event.seekTime;
            if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 && seconds <= nativePlayer!.getDuration())
              control({ type: 'seek', seconds });
          } : undefined);
          const metadata = active && typeof details.title === 'string' && details.title.trim()
            ? { title: details.title, ...(typeof details.author === 'string' ? { artist: details.author } : {}) } : undefined;
          const key = JSON.stringify(metadata ?? null);
          if (key !== metadataKey) {
            // Do not overwrite metadata installed subsequently by the site.
            if (session.metadata === ownMetadata) {
              ownMetadata = metadata ? new Metadata(metadata) : null;
              session.metadata = ownMetadata;
            }
            metadataKey = key;
          }
          const state: MediaSessionPlaybackState = !active ? 'none' : nativePlayer!.isPlaying === true ? 'playing'
            : nativePlayer!.state === 0 ? 'none' : nativePlayer!.state === 2 ? 'paused' : ownState ?? 'none';
          session.playbackState = ownState = state;
          if (seekable && typeof session.setPositionState === 'function') {
            const rate = receiverVideo(receiverRoot)?.playbackRate;
            session.setPositionState({ duration, position, playbackRate: typeof rate === 'number' && rate > 0 ? rate : 1 });
            positionOwned = true;
          } else if (positionOwned) { session.setPositionState?.(); positionOwned = false; }
        } catch { diagnostic('media-session-update-unavailable'); }
      };
    }
    function sample(): void {
      if (!ready) return;
      try {
        patchPlayer(); attachVideos();
        if (!ready || !nativePlayer) return;
        updateMediaSession?.();
        const state = nativePlayer.state;
        let phase: Extract<PageEvent, { type: 'playback' }>['phase'] | undefined;
        if (nativePlayer.isPlaying === true) phase = 'playing';
        else if (state === 3) phase = 'buffering';
        else if (state === 2) phase = 'paused';
        else if (state === 0 && nativePlayer.isAdActive === true) phase = 'buffering';
        else if (state === 0 && nativePlayer.hasPlaybackStarted === true) phase = 'ended';
        else if (nativePlayer.isPlaybackInitiated === false && lastPlayback) phase = 'idle';
        if (!phase) return;
        let hasNext: boolean | undefined;
        if (phase === 'ended') {
          try {
            const lifecycle = x!.I.get(x!.lT), response = lifecycle.getWatchNextResponse();
            const current = response?.currentVideoEndpoint?.watchEndpoint?.videoId;
            const complete = Array.isArray(response?.contents?.singleColumnWatchNextResults?.autoplay?.autoplay?.sets);
            hasNext = queueContinuation({ responseMatches: !!current && current === x!.op(), responseComplete: complete,
              adActive: nativePlayer.isAdActive !== false, hasNext: lifecycle.hasNext(), autoplayMode: x!.I.get(x!.CVb)?.I });
          } catch { diagnostic('native-queue-end-unavailable'); }
        }
        const intentional = (phase === 'playing' && intent === 'play') || (phase === 'paused' && intent === 'pause');
        const key = JSON.stringify({ phase, hasNext });
        if (key !== lastPlayback || intentional) {
          emit({ type: 'playback', phase, ...(hasNext !== undefined ? { hasNext } : {}), ...(intentional ? { intentional: true } : {}) });
          lastPlayback = key;
        }
        if (intentional) intent = undefined;
      } catch { unsupported('native-playback-observation-unavailable'); }
    }
    installMediaSession();
    ready = true;
    observer = new MutationObserver(attachVideos);
    observer.observe(receiverRoot, { childList: true, subtree: true });
    emit({ type: 'ready', build, protocol: 'observing', detail: 'Initial-join playback attribution awaits two-phone qualification.' });
    emit(presence.invalidate());
    sample();
    if (!ready) return;
    timer = setInterval(sample, 250);
    page.addEventListener('pagehide', rollback, { once: true });
    feedback();
  } catch {
    unsupported(qualificationStage);
  }
}

if (typeof window !== 'undefined' && location.origin === 'https://www.youtube.com') void installPageAdapter();
