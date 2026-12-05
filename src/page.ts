import { dialPairing, type PageCommand, type PageEvent, type PageMediaTrack } from './protocol';

export const YOUTUBE_BUILD = 'kabuki.base_cr.en_US.vrXMkTEZrDk.es5.O';
export const YOUTUBE_PLAYER_BUILD = 'fad7e4e9';
export const CURRENT_YOUTUBE_BUILD = 'kabuki.base_cr.en_US.ktzbxx7TgCs.es5.O';
export const CURRENT_YOUTUBE_PLAYER_BUILD = 'ad8d59ae';
export const YOUTUBE_BUILD_20261119 = 'kabuki.base_cr.en_US.oB0Yk8isEp8.es5.O';
export const YOUTUBE_PLAYER_BUILD_20261119 = '983e9c18';
export const YOUTUBE_BUILD_20261120 = 'kabuki.base_cr.en_US.YOs-hklVpZQ.es5.O';
export const YOUTUBE_PLAYER_BUILD_20261120 = '6b3d0364';
export const YOUTUBE_BUILD_20261127 = 'kabuki.base_cr.en_US.kOH6wapiUZY.es5.O';
export const YOUTUBE_PLAYER_BUILD_20261127 = 'b485e332';
export const YOUTUBE_BUILD_20261205 = 'kabuki.base_cr.en_US.x4Ff722PKZs.es5.O';
export const YOUTUBE_PLAYER_BUILD_20261205 = '05692067';
interface NativeBuildProfile {
  playerBuilds: readonly string[];
  globals: Readonly<Record<string, string>>;
  facade: string; pair: string; volume: string; logicalVolume: string; next: string; previous: string;
  devices: string; dispatch: string; autoplayMode: string; activeDevices?: string;
}
// Private symbols are qualified per page/player build, never guessed at runtime.
const NATIVE_BUILDS: Readonly<Record<string, NativeBuildProfile>> = {
  [YOUTUBE_BUILD]: { playerBuilds: [YOUTUBE_PLAYER_BUILD], globals: {},
    facade: 'Cd', pair: 'qM', volume: 'ZI', logicalVolume: 'nU', next: 'sv', previous: 'tv',
    devices: 'Ze', dispatch: 'Tb', autoplayMode: 'I' },
  [CURRENT_YOUTUBE_BUILD]: { playerBuilds: [CURRENT_YOUTUBE_PLAYER_BUILD, 'b559f50c'],
    globals: { As: 'Cs', zJ: 'DJ', vS: 'sS', sp: 'up', Yr: '$r', Hr: 'Jr', sWb: 'EWb',
      lT: 'iT', CVb: 'OVb', LR: 'IR', op: 'qp', pp: 'rp' },
    facade: 'Dd', pair: 'tM', volume: 'eJ', logicalVolume: 'tU', next: 'vv', previous: 'wv',
    devices: 'Ze', dispatch: 'Tb', autoplayMode: 'I' },
  [YOUTUBE_BUILD_20261119]: { playerBuilds: [YOUTUBE_PLAYER_BUILD_20261119],
    globals: { As: 'Ps', zJ: 'HQ', vS: 'JR', sp: 'Cp', Yr: 'Ep', Hr: 'Wr', sWb: 'JUb',
      lT: 'BS', CVb: 'TTb', LR: '$Q', op: 'yp', pp: 'zp', kk: 'pk', fta: 'bta' },
    facade: 'Gd', pair: 'yK', volume: 'EH', logicalVolume: 'vS', next: 'Du', previous: 'Eu',
    devices: 'ef', dispatch: 'Rb', autoplayMode: 'S' },
  [YOUTUBE_BUILD_20261120]: { playerBuilds: [YOUTUBE_PLAYER_BUILD_20261120, '3dc75896'],
    globals: { As: 'Ss', zJ: 'EQ', vS: 'GR', sp: 'Ap', Yr: 'Cp', Hr: '$r', sWb: 'jVb',
      lT: 'yS', CVb: 'tUb', LR: 'XQ', op: 'wp', pp: 'xp', kk: 'rk', fta: 'gta' },
    facade: 'Gd', pair: 'DK', volume: 'KH', logicalVolume: 'xS', next: 'Iu', previous: 'Ju',
    devices: 'ff', dispatch: 'Tb', autoplayMode: 'S', activeDevices: 'F' },
  [YOUTUBE_BUILD_20261127]: { playerBuilds: [YOUTUBE_PLAYER_BUILD_20261127, '9244921b'],
    globals: { As: 'vs', zJ: 'vQ', vS: 'xR', sp: 'tp', Yr: 'vp', O: 'P', Hr: 'Tr', sWb: 'aYb',
      lT: 'rS', CVb: 'kXb', LR: 'OQ', op: 'pp', pp: 'qp', kk: 'lk', fta: 'ita' },
    facade: 'Kd', pair: 'aL', volume: 'gI', logicalVolume: 'aT', next: 'bv', previous: 'cv',
    devices: 'jf', dispatch: 'Tb', autoplayMode: 'S', activeDevices: 'F' },
  [YOUTUBE_BUILD_20261205]: { playerBuilds: [YOUTUBE_PLAYER_BUILD_20261205],
    globals: { As: 'xs', zJ: 'kJ', vS: '$R', sp: 'up', Yr: 'wp', Hr: 'Ur', sWb: 'Y1b',
      lT: 'TS', CVb: 'h1b', LR: 'pR', op: 'qp', pp: 'rp', kk: 'nk', fta: 'wta' },
    facade: 'Md', pair: 'dL', volume: 'kI', logicalVolume: 'lT', next: 'dv', previous: 'ev',
    devices: 'kf', dispatch: 'Ub', autoplayMode: 'U', activeDevices: 'F' },
};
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

/** Only authoritative server snapshots change membership; transport loss retains it. */
export class ControllerPresence {
  private ids = new Set<string>();
  get hasControllers(): boolean { return this.ids.size > 0; }
  invalidate(): Extract<PageEvent, { type: 'controllers' }> {
    return { type: 'controllers', count: this.ids.size, known: false };
  }
  observe(ids: readonly string[]): { observation: Extract<PageEvent, { type: 'controllers' }>; final: boolean } {
    const next = new Set(ids);
    const final = this.ids.size > 0 && next.size === 0;
    this.ids = next;
    return { observation: { type: 'controllers', count: next.size, known: true }, final };
  }
}

/** A completed matching native response is required; restricted Next is not queue end. */
export function queueContinuation(facts: {
  responseMatches: boolean; responseComplete: boolean; adActive: boolean;
  hasNext: unknown; autoplayMode: unknown; loopMode?: unknown;
}): boolean | undefined {
  if (!facts.responseMatches || !facts.responseComplete || facts.adActive) return;
  if (facts.hasNext === true) return true;
  // UNSUPPORTED also means no remote autoplay, but includes loop modes: a
  // repeat-one playlist can lack a Next item while still continuing playback.
  const autoplayOff = (facts.autoplayMode === 'DISABLED' || facts.autoplayMode === 'UNSUPPORTED')
    && facts.loopMode === 'LOOP_MODE_OFF';
  if (facts.hasNext === false && autoplayOff) return false;
  return undefined;
}

// Native QR defaults missing type to REMOTE_CONTROL and identity to id || name.
// Reject malformed members rather than misreading a partial snapshot as empty.
export function loungeControllerIds(value: unknown): string[] | undefined {
  let devices: unknown;
  try { devices = typeof value === 'string' ? JSON.parse(value) : value; } catch { return; }
  if (!Array.isArray(devices)) return;
  const ids = new Set<string>();
  for (const value of devices) {
    const device = record(value);
    if (!device) return;
    const id = device.id || device.name, type = device.type || 'REMOTE_CONTROL';
    if (typeof id !== 'string' || !id.trim() || typeof type !== 'string') return;
    if (type !== 'LOUNGE_SCREEN') ids.add(id);
  }
  return [...ids];
}

// These are foreign, minified page objects. All access remains inside one
// fingerprinted adapter, with runtime checks before installing any private hook.
type Native = Record<string, any>;
interface PageWindow extends Window {
  _yttv?: Native;
  ytcfg?: { get(name: string): unknown };
  __youtubeTVPageAdapter?: boolean;
  __youtubeTVNativeMedia?: boolean;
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
  let owner: Native | undefined, facade: Native | undefined, nativePlayer: Native | undefined, x: Native | undefined;
  let ready = false, intent: 'play' | 'pause' | undefined, lastPlayback = '';
  let queueSnapshot: { videoId: string; hasNext: boolean } | undefined;
  let invalidQueueResponse: Native | undefined, continuationPending = false, finalDeparture = false;
  let bindings = NATIVE_BUILDS[YOUTUBE_BUILD]!;
  let processingLoungeStatus = false, suppressVolume = false;
  const patchedPlayers = new WeakSet<object>();
  const attachedVideos = new Map<HTMLVideoElement, { volume: number; muted: boolean; changed: () => void }>();
  const restorations: (() => void)[] = [];
  let receiverRoot: HTMLElement | null = null, receiverRootId = '', observer: MutationObserver | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let updateLogicalVolume: (() => void) | undefined;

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
  // The MDX receiver selects videoEntry.videoId (when supplied), videoId, or a listId.
  // Empty queue updates and cue requests must not present the player.
  function playlistIntent(parameters: Native): 'play' | 'pause' | undefined {
    let videoId = parameters.videoId;
    if (parameters.videoEntry) {
      try { videoId = JSON.parse(parameters.videoEntry)?.videoId; } catch { videoId = undefined; }
    }
    if (!videoId && !parameters.listId) return;
    if (parameters.playbackState === 'PAUSED' || parameters.playbackState === 'CUED') return 'pause';
    if (parameters.playbackState === undefined || parameters.playbackState === 'PLAYING') return 'play';
  }
  function pair(launch: string, registerOnly: boolean): void {
    const pairing = dialPairing(new URLSearchParams(launch));
    if (!pairing) { diagnostic('unsupported-pairing-parameters'); return; }
    const { code, theme, themeUrl, receiptUrl } = pairing;
    const client = record(record(page.ytcfg?.get('INNERTUBE_CONTEXT'))?.client);
    const receiverTheme = client?.theme === 'MUSIC' ? 'm' : 'cl';
    const switchTheme = themeUrl && theme !== receiverTheme;
    // After the last controller leaves, the native player can retain its previous
    // playing/buffering state and queue until the next session starts.
    const active = !registerOnly && switchTheme && (presence.hasControllers || (!finalDeparture && (
      nativePlayer?.isPlaying === true || nativePlayer?.state === 3 || intent === 'play' || continuationPending)));
    let failure: string | undefined;
    if (registerOnly && (!theme || client?.theme !== (theme === 'm' ? 'MUSIC' : 'CLASSIC'))) {
      failure = 'native-pairing-theme-mismatch';
    } else if (switchTheme && !active) {
      // Rust retains the code until the new theme's adapter has installed its hooks.
      try { page.location.replace(themeUrl); return; } catch { failure = 'native-pairing-theme-launch-failed'; }
    } else if (switchTheme && theme !== 'm') {
      // Classic advertises Music sender compatibility. Music has no corresponding Classic sender support.
      failure = 'native-pairing-theme-mismatch';
    } else {
      try { facade![bindings.pair](code); } catch { failure = 'native-pairing-registration-failed'; }
    }
    if (failure) diagnostic(failure);
    if (receiptUrl) emit({ type: failure ? 'pair-failed' : 'pair-in-place', url: receiptUrl });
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
      pair(command.parameters, command.registerOnly === true);
      return;
    }
    const action = command.type === 'toggle' ? nativePlayer?.isPlaying ? 'pause' : 'play' : command.type;
    if (action === 'seek') {
      if (command.type === 'seek' && Number.isFinite(command.seconds) && command.seconds >= 0
        && (command.videoId === undefined || command.videoId === x?.op?.()))
        owner[bindings.dispatch]('seekTo', { newTime: String(command.seconds) });
    } else if (['play', 'pause', 'next', 'previous'].includes(action)) owner[bindings.dispatch](action, {});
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
    const runtime = await bootstrapValue(() => page._yttv);
    qualificationStage = 'native-build-unsupported';
    const urls = [...page.document.scripts].map(script => script.src);
    const builds = new Set(urls.map(url => url.match(/\/k=([^/]+)\/.*\/m=(?:base|main)(?:$|[,&])/)).filter(Boolean).map(match => match![1]));
    build = builds.size === 1 ? [...builds][0] : 'unknown';
    const profile = NATIVE_BUILDS[build];
    if (!profile) throw new Error('Unsupported page build');
    bindings = profile;
    // Read aliases through getters because lazy native modules populate the
    // runtime after bootstrap. Do not add aliases to the foreign global object.
    x = Object.create(runtime) as Native;
    for (const [alias, name] of Object.entries(bindings.globals))
      Object.defineProperty(x, alias, { get: () => runtime[name] });
    qualificationStage = 'native-bootstrap-unavailable';
    await bootstrapValue(() => x?.As && x?.zJ && x?.vS ? true : undefined);
    if (!x?.Yr || !x?.O || !x?.sp?.getInstance) throw new Error('Unsupported page interface');
    qualificationStage = 'receiver-config-unavailable';
    const receiver = await bootstrapValue(() => {
      const configurations = record(page.ytcfg?.get('WEB_PLAYER_CONTEXT_CONFIGS'));
      const value = record(configurations?.WEB_PLAYER_CONTEXT_CONFIG_ID_LIVING_ROOM_WATCH);
      return typeof value?.rootElementId === 'string' && typeof value.jsUrl === 'string' ? value : undefined;
    });
    qualificationStage = 'receiver-player-unsupported';
    const playerUrl = receiver?.jsUrl;
    if (typeof receiver?.rootElementId !== 'string'
      || typeof playerUrl !== 'string' || !bindings.playerBuilds.some(hash => playerUrl.includes(`/s/player/${hash}/`)))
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
    facade = manager[bindings.facade]();
    owner = x.vS();
    if (typeof facade?.[bindings.devices] !== 'function' || typeof facade?.[bindings.pair] !== 'function'
      || typeof owner?.[bindings.dispatch] !== 'function' || typeof owner?.sendMessage !== 'function')
      throw new Error('Unsupported receiver shape');
    qualificationStage = 'volume-interface-unsupported';
    const mdxVolume = x.I.get(x.sWb), resolver = x.kk();
    if (typeof mdxVolume?.[bindings.volume] !== 'function' || typeof resolver?.resolveCommand !== 'function')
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
      if (Array.isArray(data?.devices) && data.devices.length === 0 && !processingLoungeStatus)
        emit(presence.invalidate());
    });

    const originalDispatch = owner[bindings.dispatch];
    replace(owner, bindings.dispatch, function (this: Native, action: string, parameters: Native = {}) {
      if (action === 'setVolume') { volume(mdxVolumeIntent(parameters)); feedback(); return; }
      const requested = action === 'setPlaylist' ? playlistIntent(parameters)
        : action === 'play' || action === 'pause' ? action : undefined;
      if (['setPlaylist', 'updatePlaylist', 'next', 'previous', 'stopVideo', 'setPlaylistMode', 'reloadWatchNext'].includes(action)) {
        queueSnapshot = undefined;
        try { invalidQueueResponse = x!.I.get(x!.lT)?.getWatchNextResponse(); } catch { /* No qualified queue yet. */ }
      }
      if (action === 'stopVideo' || action === 'pause') continuationPending = false;
      // Preserve native playlist commands; pairing does not authorize suppressing
      // an arbitrary first media request from an unidentified controller.
      const wasProcessing = processingLoungeStatus;
      processingLoungeStatus = wasProcessing || action === 'loungeStatus';
      try {
        const result = originalDispatch.call(this, action, parameters);
        // WebKit can withhold the first decoded frame while its window is minimized.
        // Present after native command acceptance; the player still reports actual playback.
        if (requested) intent = requested;
        if (requested === 'play') {
          finalDeparture = false;
          emit({ type: 'play-requested' });
        }
        return result;
      } finally {
        processingLoungeStatus = wasProcessing;
        if (action === 'loungeStatus') {
          // The facade also includes implicit retained associations. The wire snapshot,
          // unlike a local transport reset, authoritatively lists active members.
          const ids = loungeControllerIds(parameters.devices);
          if (ids === undefined) emit(presence.invalidate());
          else {
            const result = presence.observe(ids);
            emit(result.observation);
            if (result.final) {
              finalDeparture = true; intent = undefined; continuationPending = false;
              emit({ type: 'final-disconnect' });
            }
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
    // The native volume method is also called with 100 after disconnect. Real phone
    // requests are intercepted above; reset/initialization must not write the OS.
    replace(mdxVolume, bindings.volume, () => {});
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
      if (typeof candidate?.[bindings.logicalVolume] !== 'function' || typeof candidate?.setVolume !== 'function') return;
      nativePlayer = candidate;
      if (patchedPlayers.has(candidate)) return;
      patchedPlayers.add(candidate);
      const update = candidate[bindings.logicalVolume];
      updateLogicalVolume = () => {
        if (system) update.call(candidate, { volume: Math.min(100, system.volume), muted: system.muted });
      };
      replace(candidate, bindings.logicalVolume, () => updateLogicalVolume?.());
      replace(candidate, 'setVolume', () => Promise.resolve());
      replace(candidate, 'mute', () => Promise.resolve());
      replace(candidate, 'unMute', () => Promise.resolve());
      const unsubscribe = candidate.onUserInitiatedTogglePlaying?.((paused: unknown) => {
        // The inspected source emits true for user pause and false for user play.
        if (paused === true) intent = 'pause';
        else if (paused === false) { intent = 'play'; finalDeparture = false; }
      });
      if (typeof unsubscribe === 'function') restorations.push(unsubscribe);
      updateLogicalVolume();
    }
    let previousTrack = '';
    let playback: PageMediaTrack['playback'] | undefined;
    function sampleMedia(): void {
      try {
        const response = typeof x!.pp === 'function' ? x!.pp() : undefined;
        const details = response?.videoDetails;
        const current = typeof x!.op === 'function' ? x!.op() : undefined;
        const active = typeof current === 'string' && !!current && details?.videoId === current
          && response?.playabilityStatus?.status === 'OK' && nativePlayer?.isAdActive === false
          && nativePlayer.isPlaybackInitiated === true;
        playback = !active ? undefined : nativePlayer!.isPlaying === true ? 'playing'
          : nativePlayer!.state === 0 ? undefined : nativePlayer!.state === 2 ? 'paused' : playback;
        let track: PageMediaTrack | null = null;
        if (playback && active) {
          const lifecycle = x!.lT ? x!.I.get(x!.lT) : undefined;
          const siteMetadata = page.navigator?.mediaSession?.metadata;
          const title = typeof details.title === 'string' && details.title.trim() ? details.title : siteMetadata?.title ?? '';
          const artist = typeof details.author === 'string' && details.author.trim() ? details.author : siteMetadata?.artist;
          track = {
            id: current, title, artist, playback,
            canNext: lifecycle?.[bindings.next]?.().type === 'allowedAndAvailable',
            canPrevious: lifecycle?.[bindings.previous]?.().type === 'allowedAndAvailable',
            canSeek: false,
          };
          const video = receiverVideo(receiverRoot);
          const domTimeline = video && Number.isFinite(video.duration) && video.duration > 0
            && Number.isFinite(video.currentTime) && video.currentTime >= 0 && video.currentTime <= video.duration;
          const duration = domTimeline ? video.duration : nativePlayer!.getDuration?.();
          const seconds = domTimeline ? video.currentTime : nativePlayer!.getCurrentTime?.();
          if (Number.isFinite(duration) && duration > 0 && Number.isFinite(seconds) && seconds >= 0 && seconds <= duration) {
            const rate = video?.playbackRate, seekable = domTimeline ? video.seekable : undefined;
            // A partial DVR/seekable window gives a timeline without promising whole-track seeking.
            track.canSeek = (typeof x!.fta === 'function' && x!.fta() === true)
              || !!(seekable && seekable.length === 1 && seekable.start(0) <= 0.25 && seekable.end(0) >= duration - 0.25);
            track.position = { seconds, duration, rate: typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : 1 };
          }
        }
        const key = JSON.stringify(track);
        if (key !== previousTrack) { emit({ type: 'media', track }); previousTrack = key; }
      } catch { diagnostic('media-session-update-unavailable'); }
    }
    function sample(): void {
      if (!ready) return;
      try {
        patchPlayer(); attachVideos();
        if (!ready || !nativePlayer) return;
        if (page.__youtubeTVNativeMedia === true) sampleMedia();
        const state = nativePlayer.state;
        let hasNext: boolean | undefined;
        try {
          const lifecycle = x!.I.get(x!.lT), response = lifecycle.getWatchNextResponse();
          const videoId = x!.op(), current = response?.currentVideoEndpoint?.watchEndpoint?.videoId;
          const complete = Array.isArray(response?.contents?.singleColumnWatchNextResults?.autoplay?.autoplay?.sets);
          if (!videoId || queueSnapshot?.videoId !== videoId) queueSnapshot = undefined;
          if (response && Object.keys(response).length) {
            // Fresh response facts always supersede the previous queue. A queue
            // edit cannot reuse the still-installed response from before it.
            queueSnapshot = undefined;
            const next = lifecycle.hasNext();
            if (response !== invalidQueueResponse && typeof videoId === 'string' && !!videoId && current === videoId && complete
              && nativePlayer.isAdActive === false && typeof next === 'boolean')
              queueSnapshot = { videoId, hasNext: next };
          }
          // Native End clears WatchNext to {} before the next sample. Retain its
          // matching queue facts, but always read autoplay and loop state afresh.
          hasNext = queueContinuation({ responseMatches: !!queueSnapshot, responseComplete: !!queueSnapshot,
            adActive: nativePlayer.isAdActive !== false, hasNext: queueSnapshot?.hasNext,
            autoplayMode: x!.I.get(x!.CVb)?.[bindings.autoplayMode], loopMode: x!.LR ? x!.I.get(x!.LR)?.loopMode?.get?.() : undefined });
        } catch {
          queueSnapshot = undefined;
          if (state === 0 && nativePlayer.hasPlaybackStarted === true) diagnostic('native-queue-end-unavailable');
        }
        let phase: Extract<PageEvent, { type: 'playback' }>['phase'] | undefined;
        if (nativePlayer.isPlaying === true) phase = 'playing';
        else if (state === 3) phase = 'buffering';
        else if (state === 2) phase = 'paused';
        else if (state === 0 && nativePlayer.isAdActive === true) phase = 'buffering';
        else if (state === 0 && nativePlayer.hasPlaybackStarted === true) phase = 'ended';
        else if (nativePlayer.isPlaybackInitiated === false && lastPlayback) phase = continuationPending ? 'buffering' : 'idle';
        if (!phase) return;
        if (phase === 'ended') continuationPending = hasNext !== false;
        else {
          hasNext = undefined;
          if (phase === 'playing' || phase === 'paused' || phase === 'idle') continuationPending = false;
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
    ready = true;
    observer = new MutationObserver(attachVideos);
    observer.observe(receiverRoot, { childList: true, subtree: true });
    emit({ type: 'ready', build, protocol: 'observing', detail: 'Initial-join playback attribution awaits two-phone qualification.' });
    // A DIAL launch can connect before adapter setup. The qualified map holds
    // active Lounge members and excludes the facade's retained associations.
    const activeDevices = bindings.activeDevices ? owner[bindings.activeDevices] : undefined;
    const initialIds = activeDevices instanceof Map ? loungeControllerIds([...activeDevices.values()]) : undefined;
    emit(initialIds?.length ? presence.observe(initialIds).observation : presence.invalidate());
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
