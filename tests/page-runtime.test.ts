import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPageAdapter, YOUTUBE_BUILD, YOUTUBE_PLAYER_BUILD, CURRENT_YOUTUBE_BUILD, CURRENT_YOUTUBE_PLAYER_BUILD,
  YOUTUBE_BUILD_20261119, YOUTUBE_PLAYER_BUILD_20261119, YOUTUBE_BUILD_20261120, YOUTUBE_PLAYER_BUILD_20261120,
  YOUTUBE_BUILD_20261127, YOUTUBE_PLAYER_BUILD_20261127, YOUTUBE_BUILD_20261205, YOUTUBE_PLAYER_BUILD_20261205 } from '../src/page';
import type { PageCommand, PageEvent } from '../src/protocol';

const activeMemberBuilds = [YOUTUBE_BUILD_20261120, YOUTUBE_BUILD_20261127, YOUTUBE_BUILD_20261205];
const builds = [YOUTUBE_BUILD, CURRENT_YOUTUBE_BUILD, YOUTUBE_BUILD_20261119, ...activeMemberBuilds];
// Fixture names come from the inspected native services, independently of the adapter.
function playbackFields(build: string) {
  if (build === YOUTUBE_BUILD_20261205) return { lifecycle: 'TS', autoplay: 'h1b', playlist: 'pR',
    video: 'qp', response: 'rp', seekable: 'wta', next: 'dv', previous: 'ev', autoplayMode: 'U' };
  if (build === YOUTUBE_BUILD_20261127) return { lifecycle: 'rS', autoplay: 'kXb', playlist: 'OQ',
    video: 'pp', response: 'qp', seekable: 'ita', next: 'bv', previous: 'cv', autoplayMode: 'S' };
  if (build === YOUTUBE_BUILD_20261120) return { lifecycle: 'yS', autoplay: 'tUb', playlist: 'XQ',
    video: 'wp', response: 'xp', seekable: 'gta', next: 'Iu', previous: 'Ju', autoplayMode: 'S' };
  if (build === YOUTUBE_BUILD_20261119) return { lifecycle: 'BS', autoplay: 'TTb', playlist: '$Q',
    video: 'yp', response: 'zp', seekable: 'bta', next: 'Du', previous: 'Eu', autoplayMode: 'S' };
  if (build === CURRENT_YOUTUBE_BUILD) return { lifecycle: 'iT', autoplay: 'OVb', playlist: 'IR',
    video: 'qp', response: 'rp', seekable: 'fta', next: 'vv', previous: 'wv', autoplayMode: 'I' };
  return { lifecycle: 'lT', autoplay: 'CVb', playlist: 'LR', video: 'op', response: 'pp',
    seekable: 'fta', next: 'sv', previous: 'tv', autoplayMode: 'I' };
}

function media(volume: number, muted: boolean) {
  return { volume, muted, paused: false, pause() { this.paused = true; },
    addEventListener() {}, removeEventListener() {} };
}
async function harness(build = YOUTUBE_BUILD, receiverVideos: ReturnType<typeof media>[] = [],
  otherVideos: ReturnType<typeof media>[] = [], delayedRoot = false,
  options: { playerBuild?: string; theme?: 'CLASSIC' | 'MUSIC'; active?: string[]; retained?: string[]; nativeMedia?: boolean } = {}) {
  const playerBuild = options.playerBuild ?? (build === YOUTUBE_BUILD_20261205 ? YOUTUBE_PLAYER_BUILD_20261205
    : build === YOUTUBE_BUILD_20261127 ? YOUTUBE_PLAYER_BUILD_20261127
    : build === YOUTUBE_BUILD_20261120 ? YOUTUBE_PLAYER_BUILD_20261120
    : build === YOUTUBE_BUILD_20261119 ? YOUTUBE_PLAYER_BUILD_20261119
    : build === CURRENT_YOUTUBE_BUILD ? CURRENT_YOUTUBE_PLAYER_BUILD : YOUTUBE_PLAYER_BUILD);
  const events: PageEvent[] = [], sent: { action: string; parameters: unknown }[] = [];
  const commands: { action: string; parameters: unknown }[] = [], resolved: unknown[] = [], ui: unknown[] = [];
  const listeners = new Map<string, ((event?: any) => void)[]>(), subscriptions = new Map<string, (data: any) => void>();
  let devices: { id: string }[] = [], lowLevelVolumeWrites = 0;
  let retainImplicit = false, pairingFails = false, hashWrites = 0;
  let volumeMethod = 'ZI', dispatchMethod = 'Tb';
  const pairings: string[] = [], navigations: string[] = [];
  const player: Record<string, any> = {
    state: 2, isPlaying: false, isAdActive: false, hasPlaybackStarted: true, isPlaybackInitiated: true,
    nU(value: { volume: number; muted: boolean }) { ui.push(value); player.volume = value.volume; player.muted = value.muted; },
    setVolume() { lowLevelVolumeWrites++; return Promise.resolve(); }, mute() {}, unMute() {},
    onUserInitiatedTogglePlaying(callback: (paused: boolean) => void) { player.userToggle = callback; },
  };
  const volumeService = { ZI() { lowLevelVolumeWrites++; } };
  const facade = { Ze: () => devices, qM(code: string) {
    if (pairingFails) throw new Error('registration unavailable');
    pairings.push(code);
  } };
  const owner = {
    Tb(action: string, parameters: Record<string, unknown>) {
      commands.push({ action, parameters });
      if (action === 'loungeStatus') {
        let raw: unknown;
        try { raw = typeof parameters.devices === 'string' ? JSON.parse(parameters.devices) : parameters.devices; } catch { return; }
        if (Array.isArray(raw) && !retainImplicit) devices = raw;
      }
    },
    sendMessage(action: string, parameters: unknown) { sent.push({ action, parameters }); },
  };
  const resolver = { resolveCommand(command: unknown) { resolved.push(command); } };
  const x = {
    As: async () => ({ Cd: () => facade }), zJ: 'manager', vS: () => owner,
    I: { get: (token: string) => token === 'player' ? player : token === 'volume' ? volumeService : undefined },
    sWb: 'volume', Hr: 'player', kk: () => resolver,
    sp: { getInstance: () => ({}) }, O: class { constructor(readonly actionName: string) {} },
    Yr(_bus: unknown, event: { actionName: string }, _context: unknown, callback: (data: unknown) => void) {
      subscriptions.set(event.actionName, callback); return () => subscriptions.delete(event.actionName);
    },
  };
  if (build === CURRENT_YOUTUBE_BUILD) {
    // Independently shaped fixture for the inspected November 17 native build.
    const current = x as Record<string, any>;
    Object.assign(current, { Cs: async () => ({ Dd: () => facade }), DJ: x.zJ, sS: x.vS,
      up: x.sp, $r: x.Yr, Jr: x.Hr, EWb: x.sWb });
    for (const name of ['As', 'zJ', 'vS', 'sp', 'Yr', 'Hr', 'sWb']) delete current[name];
    const receiver = facade as Record<string, any>; receiver.tM = facade.qM; delete receiver.qM;
    const volume = volumeService as Record<string, any>; volume.eJ = volumeService.ZI; delete volume.ZI;
    volumeMethod = 'eJ';
    player.tU = player.nU; delete player.nU;
  }
  if (build === YOUTUBE_BUILD_20261119) {
    // November 19 also renamed instance methods and the autoplay-state field.
    const latest = x as Record<string, any>;
    Object.assign(latest, { Ps: async () => ({ Gd: () => facade }), HQ: x.zJ, JR: x.vS,
      Cp: x.sp, Ep: x.Yr, Wr: x.Hr, JUb: x.sWb, pk: x.kk });
    for (const name of ['As', 'zJ', 'vS', 'sp', 'Yr', 'Hr', 'sWb', 'kk']) delete latest[name];
    const receiver = facade as Record<string, any>;
    receiver.yK = facade.qM; receiver.ef = facade.Ze; delete receiver.qM; delete receiver.Ze;
    const volume = volumeService as Record<string, any>; volume.EH = volumeService.ZI; delete volume.ZI;
    volumeMethod = 'EH';
    const dispatcher = owner as Record<string, any>; dispatcher.Rb = owner.Tb; delete dispatcher.Tb;
    dispatchMethod = 'Rb';
    player.vS = player.nU; delete player.nU;
  }
  if (build === YOUTUBE_BUILD_20261120) {
    const latest = x as Record<string, any>;
    Object.assign(latest, { Ss: async () => ({ Gd: () => facade }), EQ: x.zJ, GR: x.vS,
      Ap: x.sp, Cp: x.Yr, $r: x.Hr, jVb: x.sWb, rk: x.kk });
    for (const name of ['As', 'zJ', 'vS', 'sp', 'Yr', 'Hr', 'sWb', 'kk']) delete latest[name];
    const receiver = facade as Record<string, any>;
    receiver.DK = facade.qM; receiver.ff = facade.Ze; delete receiver.qM; delete receiver.Ze;
    const volume = volumeService as Record<string, any>; volume.KH = volumeService.ZI; delete volume.ZI;
    volumeMethod = 'KH';
    player.xS = player.nU; delete player.nU;
  }
  if (build === YOUTUBE_BUILD_20261127) {
    const current = x as Record<string, any>;
    Object.assign(current, { vs: async () => ({ Kd: () => facade }), vQ: x.zJ, xR: x.vS,
      tp: x.sp, vp: x.Yr, P: x.O, Tr: x.Hr, aYb: x.sWb, lk: x.kk });
    for (const name of ['As', 'zJ', 'vS', 'sp', 'Yr', 'O', 'Hr', 'sWb', 'kk']) delete current[name];
    const receiver = facade as Record<string, any>;
    receiver.aL = facade.qM; receiver.jf = facade.Ze; delete receiver.qM; delete receiver.Ze;
    const volume = volumeService as Record<string, any>; volume.gI = volumeService.ZI; delete volume.ZI;
    volumeMethod = 'gI';
    player.aT = player.nU; delete player.nU;
  }
  if (build === YOUTUBE_BUILD_20261205) {
    const current = x as Record<string, any>;
    Object.assign(current, { xs: async () => ({ Md: () => facade }), kJ: x.zJ, $R: x.vS,
      up: x.sp, wp: x.Yr, Ur: x.Hr, Y1b: x.sWb, nk: x.kk });
    for (const name of ['As', 'zJ', 'vS', 'sp', 'Yr', 'Hr', 'sWb', 'kk']) delete current[name];
    const receiver = facade as Record<string, any>;
    receiver.dL = facade.qM; receiver.kf = facade.Ze; delete receiver.qM; delete receiver.Ze;
    const volume = volumeService as Record<string, any>; volume.kI = volumeService.ZI; delete volume.ZI;
    volumeMethod = 'kI';
    const dispatcher = owner as Record<string, any>; dispatcher.Ub = owner.Tb; delete dispatcher.Tb;
    dispatchMethod = 'Ub';
    player.lT = player.nU; delete player.nU;
  }
  if (activeMemberBuilds.includes(build)) {
    Object.assign(owner, {
      F: new Map(options.active?.map(id => [id, { id, type: 'REMOTE_CONTROL' }])),
      H: new Map(options.retained?.map(id => [id, { id, type: 'REMOTE_CONTROL' }])),
    });
  }
  let mutation: (() => void) | undefined;
  const root = { querySelectorAll: () => receiverVideos };
  let rootReady = !delayedRoot;
  if (delayedRoot) setTimeout(() => { rootReady = true; }, 20);
  const page = {
    __youtubeTVNativeMedia: options.nativeMedia ?? true,
    _yttv: x, location: { origin: 'https://www.youtube.com', get hash() { return ''; },
      replace(url: string) { navigations.push(url); },
      set hash(_value: string) {
        // Actual phone trace: fragment routing resets native playback before join.
        hashWrites++; player.state = -1; player.isPlaying = false; player.isPlaybackInitiated = false;
      } },
    ytcfg: { get(name: string) {
      if (name === 'INNERTUBE_CONTEXT') return { client: { theme: options.theme ?? 'CLASSIC' } };
      if (name === 'WEB_PLAYER_CONTEXT_CONFIGS') return { WEB_PLAYER_CONTEXT_CONFIG_ID_LIVING_ROOM_WATCH: {
        rootElementId: 'receiver-root', jsUrl: `/s/player/${playerBuild}/tv-player.js`,
      } };
    } },
    document: { scripts: [{ src: `https://www.youtube.com/s/_/kabuki/_/js/k=${build}/d=1/m=main` }],
      querySelectorAll: () => [...receiverVideos, ...otherVideos], getElementById: () => rootReady ? root : null },
    postMessage(value: { event: PageEvent }) { events.push(value.event); },
    addEventListener(name: string, callback: (event?: any) => void) {
      listeners.set(name, [...listeners.get(name) ?? [], callback]);
    },
  };
  const observer = globalThis.MutationObserver;
  globalThis.MutationObserver = class {
    constructor(callback: () => void) { mutation = callback; }
    observe() {} disconnect() {}
  } as unknown as typeof MutationObserver;
  try { await installPageAdapter(page as unknown as Parameters<typeof installPageAdapter>[0]); }
  catch (error) { globalThis.MutationObserver = observer; throw error; }
  return { page, events, owner, resolver, volumeService, player, sent, commands, resolved, ui, subscriptions,
    lowLevelVolumeWrites: () => lowLevelVolumeWrites, mutate: () => mutation?.(),
    retainImplicit() { retainImplicit = true; },
    pairings, navigations, hashWrites: () => hashWrites, failPairing() { pairingFails = true; },
    dispatch(action: string, parameters: Record<string, unknown>) {
      (owner as Record<string, any>)[dispatchMethod](action, parameters);
    },
    resetVolume() {
      (volumeService as Record<string, any>)[volumeMethod]();
    },
    host(command: PageCommand) {
      for (const callback of listeners.get('message') ?? []) callback({ source: page, origin: page.location.origin,
        data: { channel: 'youtube-tv:host', command } });
    },
    cleanup() {
      for (const callback of listeners.get('pagehide') ?? []) callback();
      globalThis.MutationObserver = observer;
    },
  };
}

for (const build of builds) {
  test(`page keeps OS volume authoritative across startup, disconnect reset, phone commands and feedback (${build})`, async () => {
    const h = await harness(build);
    try {
      assert.equal(h.events.some(event => event.type === 'volume'), false);
      h.resetVolume(); // Site disconnect/startup reset, not a user's volume action.
      await h.player.setVolume(100);
      assert.equal(h.lowLevelVolumeWrites(), 0);
      assert.equal(h.events.some(event => event.type === 'volume'), false);
      h.host({ type: 'system-volume', volume: 40, muted: false });
      assert.deepEqual(h.ui.at(-1), { volume: 40, muted: false });
      h.dispatch('setVolume', { volume: '25', muted: 'false' });
      assert.deepEqual(h.events.filter(event => event.type === 'volume'), [{ type: 'volume', percent: 25, muted: false }]);
      assert.equal(h.commands.length, 0); // No second HTML-player attenuation.
      h.owner.sendMessage('onVolumeChanged', { volume: 100, muted: false });
      assert.deepEqual(h.sent.at(-1)?.parameters, { volume: 40, muted: false });
      h.host({ type: 'system-volume', volume: 25, muted: true });
      assert.deepEqual(h.ui.at(-1), { volume: 25, muted: true });
      assert.equal(h.events.filter(event => event.type === 'volume').length, 1); // Read-back cannot loop into a write.
    } finally { h.cleanup(); }
  });

  test(`semantic UI volume requests are captured while unrelated navigation stays native (${build})`, async () => {
    const h = await harness(build);
    try {
      h.resolver.resolveCommand({ volumeControlAction: { volumeControlType: 'VOLUME_CONTROL_ACTION_TYPE_MUTE' } });
      assert.deepEqual(h.events.filter(event => event.type === 'volume'), [{ type: 'volume', muted: true }]);
      const navigation = { browseEndpoint: { browseId: 'home' } };
      h.resolver.resolveCommand(navigation);
      assert.deepEqual(h.resolved, [navigation]);
      h.host({ type: 'next' });
      assert.equal(h.commands.at(-1)?.action, 'next');
    } finally { h.cleanup(); }
  });

  test(`native pairing preserves current playback (${build})`, async () => {
    const h = await harness(build);
    try {
      h.host({ type: 'pair', parameters: 'pairingCode=first-code&theme=cl' });
      h.player.state = 1; h.player.isPlaying = true; h.player.currentTime = 102;
      h.player.queue = ['video-a', 'video-b'];
      // Android's observed launch shape includes topic/dialLaunch and no v/t.
      h.host({ type: 'pair', parameters: 'pairingCode=second-code&topic=test-topic&theme=cl&dialLaunch=test-launch' });
      h.host({ type: 'pair', parameters: 'reversePairingCode=reverse-code' });
      assert.deepEqual(h.pairings, ['first-code', 'second-code', 'reverse-code']);
      assert.deepEqual(h.events.filter(event => event.type === 'pair-in-place').map(event => event.url), [
        'https://www.youtube.com/tv?pairingCode=first-code&theme=cl',
        'https://www.youtube.com/tv?pairingCode=second-code&theme=cl&dialLaunch=test-launch&topic=test-topic',
      ]);
      assert.equal(h.hashWrites(), 0);
      assert.deepEqual([h.player.state, h.player.isPlaying, h.player.currentTime, h.player.queue],
        [1, true, 102, ['video-a', 'video-b']]);
      assert.equal(h.commands.length, 0);
      assert.ok(h.events.some(event => event.type === 'ready' && event.protocol === 'observing'));
    } finally { h.cleanup(); }
  });
}

test('unqualified builds install no native dispatcher hook', async () => {
  const other = await harness('unqualified-build');
  try {
    assert.ok(other.events.some(event => event.type === 'ready' && event.protocol === 'unsupported'));
    assert.equal(other.subscriptions.size, 0);
    other.owner.Tb('setVolume', { volume: 20 });
    assert.equal(other.commands.length, 1);
  } finally { other.cleanup(); }
});

test('unknown builds preserve existing audio, yet standard Pause can stop the page media', async () => {
  const video = media(0.25, true), preview = media(0.1, true);
  const h = await harness('unqualified-build', [video], [preview]);
  try {
    assert.deepEqual([video.volume, video.muted, preview.volume, preview.muted], [0.25, true, 0.1, true]);
    h.host({ type: 'pause' });
    assert.equal(video.paused, true); assert.equal(preview.paused, true);
    assert.deepEqual([video.volume, video.muted, preview.volume, preview.muted], [0.25, true, 0.1, true]);
    assert.equal(h.commands.length, 0);
  } finally { h.cleanup(); }
});

test('unity applies only inside the qualified receiver; ambiguous replacement rolls back every installed hook', async () => {
  const main = media(0.25, true), preview = media(0.1, true), candidates = [main];
  const h = await harness(YOUTUBE_BUILD, candidates, [preview]);
  try {
    assert.deepEqual([main.volume, main.muted, preview.volume, preview.muted], [1, false, 0.1, true]);
    const preloaded = media(0.5, true); candidates.push(preloaded); h.mutate();
    assert.deepEqual([main.volume, main.muted, preloaded.volume, preloaded.muted], [0.25, true, 0.5, true]);
    assert.equal(h.subscriptions.size, 0);
    assert.ok(h.events.some(event => event.type === 'ready' && event.protocol === 'unsupported'));
    h.owner.Tb('setVolume', { volume: 30 });
    assert.equal(h.commands.at(-1)?.action, 'setVolume');
    await h.player.setVolume(30);
    assert.equal(h.lowLevelVolumeWrites(), 1);
  } finally { h.cleanup(); }
});

test('authoritative snapshots preserve remaining controllers and resolve departure after transport loss', async () => {
  const h = await harness();
  const snapshot = (devices: unknown) => h.owner.Tb('loungeStatus', { devices });
  const finals = () => h.events.filter(event => event.type === 'final-disconnect').length;
  try {
    snapshot([{ id: 'screen', type: 'LOUNGE_SCREEN' }]); assert.equal(finals(), 0);
    snapshot([{ id: 'a' }, { id: 'b' }]);
    snapshot([{ id: 'b' }]); assert.equal(finals(), 0);
    h.subscriptions.get('mdx-session:remoteStatusChanged')?.({ devices: [] });
    h.subscriptions.get('mdx-session:disconnected')?.({});
    assert.equal(finals(), 0);
    assert.deepEqual(h.events.at(-1), { type: 'controllers', count: 1, known: false });
    snapshot('invalid JSON'); assert.equal(finals(), 0);
    snapshot([{}]); assert.equal(finals(), 0);
    snapshot([]); assert.equal(finals(), 1);
    snapshot([]); assert.equal(finals(), 1);
  } finally { h.cleanup(); }
});

for (const build of activeMemberBuilds) {
  test(`a cold DIAL launch observes members that joined before adapter setup (${build})`, async () => {
    const h = await harness(build, [], [], false,
      { theme: 'MUSIC', active: ['a', 'b'], retained: ['implicit'] });
    const latest = () => h.events.filter(event => event.type === 'controllers').at(-1);
    const finals = () => h.events.filter(event => event.type === 'final-disconnect').length;
    try {
      assert.deepEqual(latest(), { type: 'controllers', count: 2, known: true });
      h.subscriptions.get('mdx-session:disconnected')?.({});
      assert.deepEqual(latest(), { type: 'controllers', count: 2, known: false });
      assert.equal(finals(), 0);
      h.dispatch('loungeStatus', { devices: [{ id: 'b' }] });
      assert.deepEqual(latest(), { type: 'controllers', count: 1, known: true });
      assert.equal(finals(), 0);
      h.dispatch('loungeStatus', { devices: [] });
      h.dispatch('loungeStatus', { devices: [] });
      assert.deepEqual(latest(), { type: 'controllers', count: 0, known: true });
      assert.equal(finals(), 1);
    } finally { h.cleanup(); }
  });

  test(`startup without active members keeps presence unknown until the first Lounge snapshot (${build})`, async () => {
    const h = await harness(build, [], [], false, { retained: ['implicit'] });
    try {
      assert.deepEqual(h.events.filter(event => event.type === 'controllers').at(-1),
        { type: 'controllers', count: 0, known: false });
      h.dispatch('loungeStatus', { devices: [] });
      assert.deepEqual(h.events.filter(event => event.type === 'controllers').at(-1),
        { type: 'controllers', count: 0, known: true });
      assert.equal(h.events.some(event => event.type === 'final-disconnect'), false);
    } finally { h.cleanup(); }
  });
}

test('canonical native state distinguishes pause, buffering and unverified queue end', async () => {
  const h = await harness();
  async function observed(phase: string): Promise<void> {
    const deadline = Date.now() + 2000;
    while (!h.events.some(event => event.type === 'playback' && event.phase === phase) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(h.events.some(event => event.type === 'playback' && event.phase === phase));
  }
  try {
    await observed('paused');
    h.player.state = 3;
    await observed('buffering');
    h.player.state = 0;
    await observed('ended');
    const end = h.events.find(event => event.type === 'playback' && event.phase === 'ended');
    assert.ok(end?.type === 'playback' && end.hasNext === undefined);
  } finally { h.cleanup(); }
});

test('page waits for receiver root bootstrap before installing qualified audio hooks', async () => {
  const video = media(0.25, true);
  const h = await harness(YOUTUBE_BUILD, [video], [], true);
  try {
    assert.ok(h.events.some(event => event.type === 'ready' && event.protocol === 'observing'));
    assert.equal(h.events.some(event => event.type === 'diagnostic'), false);
    assert.deepEqual([video.volume, video.muted], [1, false]);
  } finally { h.cleanup(); }
});

async function eventually(check: () => boolean) {
  const end = Date.now() + 2000;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check());
}
for (const build of builds) {
  test(`desktop media observations report matching native playback and seek capabilities (${build})`, async () => {
    const h = await harness(build), fields = playbackFields(build);
    const x = h.page._yttv as any;
    let next = true;
    const response = { videoDetails: { videoId: 'current', title: 'Actual title', author: 'Actual author' }, playabilityStatus: { status: 'OK' } };
    x[fields.response] = () => response; x[fields.video] = () => 'current'; x[fields.seekable] = () => true; x[fields.lifecycle] = 'lifecycle';
    const get = x.I.get;
    x.I.get = (token: string) => token === 'lifecycle' ? {
      [fields.next]: () => ({ type: next ? 'allowedAndAvailable' : 'notAllowed' }),
      [fields.previous]: () => ({ type: 'allowedButUnavailable' }),
    } : get(token);
    let position = 20;
    h.player.getDuration = () => 100; h.player.getCurrentTime = () => position;
    const track = () => h.events.findLast(e => e.type === 'media')?.track;
    try {
      await eventually(() => track()?.playback === 'paused');
      assert.deepEqual(track(), { id: 'current', title: 'Actual title', artist: 'Actual author', playback: 'paused',
        canNext: true, canPrevious: false, canSeek: true, position: { duration: 100, seconds: 20, rate: 1 } });
      h.host({ type: 'seek', seconds: 35, videoId: 'current' });
      assert.deepEqual(h.commands.at(-1), { action: 'seekTo', parameters: { newTime: '35' } });
      const count = h.commands.length;
      h.host({ type: 'seek', seconds: 30, videoId: 'previous-video' });
      h.host({ type: 'seek', seconds: NaN, videoId: 'current' });
      assert.equal(h.commands.length, count);
      h.host({ type: 'play' }); h.player.isPlaying = true; h.player.state = 1;
      await eventually(() => h.events.some(e => e.type === 'playback' && e.phase === 'playing' && e.intentional));
      assert.equal(track()?.playback, 'playing');
      h.player.isPlaying = false; h.player.state = 3; position = 21; next = false;
      await eventually(() => track()?.position?.seconds === 21);
      assert.equal(track()?.playback, 'playing');
      assert.equal(track()?.canNext, false);
      h.player.state = 0;
      await eventually(() => track() === null);
    } finally { h.cleanup(); }
  });
}
test('desktop media uses site metadata and the receiver video clock when native fields are absent', async () => {
  let firstSeekableSecond = 10;
  const video = Object.assign(media(1, false), { duration: 75, currentTime: 22, playbackRate: 1,
    seekable: { length: 1, start: () => firstSeekableSecond, end: () => 75 } });
  const h = await harness(YOUTUBE_BUILD_20261205, [video]);
  const fields = playbackFields(YOUTUBE_BUILD_20261205), x = h.page._yttv as any;
  Object.assign(h.page, { navigator: { mediaSession: { metadata: { title: 'Current title', artist: 'Current artist' } } } });
  x[fields.response] = () => ({ videoDetails: { videoId: 'live-track', title: '' }, playabilityStatus: { status: 'OK' } });
  x[fields.video] = () => 'live-track'; x[fields.seekable] = () => false;
  const track = () => h.events.findLast(e => e.type === 'media')?.track;
  try {
    h.player.state = 1; h.player.isPlaying = true;
    await eventually(() => track()?.playback === 'playing');
    assert.deepEqual(track(), { id: 'live-track', title: 'Current title', artist: 'Current artist', playback: 'playing',
      canNext: false, canPrevious: false, canSeek: false, position: { duration: 75, seconds: 22, rate: 1 } });
    firstSeekableSecond = 0;
    video.currentTime = 24;
    await eventually(() => track()?.position?.seconds === 24);
    assert.equal(track()?.canSeek, true);
  } finally { h.cleanup(); }
});

test('desktop media observations reject unavailable or mismatched native content', async () => {
  const h = await harness();
  const x = h.page._yttv as any;
  const response = { videoDetails: { videoId: 'current', title: 'Actual title' }, playabilityStatus: { status: 'CONTENT_CHECK_REQUIRED' } };
  let id = 'current';
  x.pp = () => response; x.op = () => id;
  const track = () => h.events.findLast(e => e.type === 'media')?.track;
  try {
    h.player.state = 1; h.player.isPlaying = true;
    await eventually(() => h.events.some(e => e.type === 'playback' && e.phase === 'playing'));
    assert.equal(track(), null);
    response.playabilityStatus.status = 'OK';
    await eventually(() => track()?.id === 'current');
    id = 'different';
    await eventually(() => track() === null);
  } finally { h.cleanup(); }
});

test('page emits desktop media observations only after the native bridge takes ownership', async () => {
  const h = await harness(YOUTUBE_BUILD, [], [], false, { nativeMedia: false });
  try {
    const x = h.page._yttv as any;
    x.pp = () => ({ videoDetails: { videoId: 'current', title: 'Actual title' }, playabilityStatus: { status: 'OK' } });
    x.op = () => 'current'; h.player.state = 1; h.player.isPlaying = true;
    await eventually(() => h.events.some(e => e.type === 'playback' && e.phase === 'playing'));
    assert.equal(h.events.some(e => e.type === 'media'), false);
  } finally { h.cleanup(); }
});

test('ui=false final raw snapshot ends the session even when native logical associations remain', async () => {
  const h = await harness();
  const snapshot = (ids: string[]) => h.owner.Tb('loungeStatus', {
    devices: JSON.stringify(ids.map(id => ({ id }))),
    connectionEventDetails: JSON.stringify({ deviceId: 'b', ui: false }),
  });
  try {
    snapshot(['a', 'b']);
    h.retainImplicit();
    snapshot(['b']);
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 0);
    snapshot([]);
    assert.deepEqual(h.events.filter(event => event.type === 'controllers').at(-1),
      { type: 'controllers', count: 0, known: true });
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 1);
    snapshot([]);
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 1);
  } finally { h.cleanup(); }
});

test('pairing validation and native failure produce diagnostics without routing or playback commands', async () => {
  const h = await harness();
  try {
    for (const parameters of ['', 'theme=cl', 'pairingCode=test-code&theme=k', 'pairingCode=test-code&theme='])
      h.host({ type: 'pair', parameters });
    assert.equal(h.pairings.length, 0);
    assert.ok(h.events.some(event => event.type === 'diagnostic' && event.code === 'unsupported-pairing-parameters'));
    h.failPairing();
    h.host({ type: 'pair', parameters: 'pairingCode=test-code&theme=cl' });
    assert.ok(h.events.some(event => event.type === 'diagnostic' && event.code === 'native-pairing-registration-failed'));
    h.page.location.replace = () => { throw new Error('navigation unavailable'); };
    h.host({ type: 'pair', parameters: 'pairingCode=other-code&theme=m' });
    assert.ok(h.events.some(event => event.type === 'diagnostic' && event.code === 'native-pairing-theme-launch-failed'));
    assert.deepEqual(h.events.filter(event => event.type === 'pair-failed').map(event => event.url), [
      'https://www.youtube.com/tv?pairingCode=test-code&theme=cl',
      'https://www.youtube.com/tv?pairingCode=other-code&theme=m',
    ]);
    assert.equal(h.hashWrites(), 0); assert.equal(h.navigations.length, 0); assert.equal(h.commands.length, 0);
  } finally { h.cleanup(); }
});

test('post-navigation pairing requires the requested native theme on the ready page', async () => {
  for (const nativeTheme of ['MUSIC', 'CLASSIC'] as const) {
    const h = await harness(YOUTUBE_BUILD_20261205, [], [], false, { theme: nativeTheme });
    try {
      const theme = nativeTheme === 'MUSIC' ? 'm' : 'cl';
      const mismatch = theme === 'm' ? 'cl' : 'm';
      const register = (requested: string) => h.host({ type: 'pair', registerOnly: true,
        parameters: 'reversePairingCode=first%26caller&theme=' + requested });
      assert.ok(h.events.some(event => event.type === 'ready' && event.protocol === 'observing'));
      register(mismatch);
      assert.deepEqual(h.pairings, []);
      register(theme);
      assert.deepEqual(h.pairings, ['first&caller']);
      h.page.ytcfg.get = () => undefined;
      register('cl');
      assert.deepEqual(h.pairings, ['first&caller']);
      assert.deepEqual(h.navigations, []);
      const receipt = 'https://www.youtube.com/tv?reversePairingCode=first%26caller&theme=';
      assert.deepEqual(h.events.filter(event => event.type === 'pair-in-place' || event.type === 'pair-failed'), [
        { type: 'pair-failed', url: receipt + mismatch },
        { type: 'pair-in-place', url: receipt + theme },
        { type: 'pair-failed', url: receipt + 'cl' },
      ]);
    } finally { h.cleanup(); }
  }
});

for (const build of activeMemberBuilds) {
  test(`an idle Classic receiver forwards only supported Music launch parameters to the official TV page (${build})`, async () => {
    const h = await harness(build);
    try {
      h.host({ type: 'pair', parameters: new URLSearchParams({
        pairingCode: 'fixture&value', theme: 'm', dialLaunch: 'watch', topic: 'music',
        reversePairingCode: 'secondary-code', url: 'https://example.invalid', loader: 'test-loader',
      }).toString() });
      assert.deepEqual(h.navigations, ['https://www.youtube.com/tv?theme=m&dialLaunch=watch&topic=music']);
      assert.equal(h.events.some(event => event.type === 'pair-in-place'), false);
      assert.deepEqual(h.pairings, []);
      assert.equal(h.hashWrites(), 0);
      assert.deepEqual(h.commands, []);
    } finally { h.cleanup(); }
  });

  test(`Music joins in place on Classic while playback, buffering or other controllers need the session (${build})`, async () => {
    const h = await harness(build);
    try {
      h.player.state = 1; h.player.isPlaying = true; h.player.currentTime = 102;
      h.player.queue = ['video-a', 'video-b'];
      h.host({ type: 'pair', parameters: 'pairingCode=during-playback&theme=m' });
      assert.deepEqual([h.player.state, h.player.isPlaying, h.player.currentTime, h.player.queue],
        [1, true, 102, ['video-a', 'video-b']]);
      h.player.state = 3; h.player.isPlaying = false;
      h.host({ type: 'pair', parameters: 'pairingCode=during-buffering&theme=m' });
      h.player.state = 2;
      h.dispatch('loungeStatus', { devices: [{ id: 'a' }, { id: 'b' }] });
      h.subscriptions.get('mdx-session:disconnected')?.({});
      h.host({ type: 'pair', parameters: 'pairingCode=during-transport-loss&theme=m' });
      assert.deepEqual(h.pairings, ['during-playback', 'during-buffering', 'during-transport-loss']);
      assert.deepEqual(h.navigations, []);
      assert.equal(h.hashWrites(), 0);
      assert.equal(h.events.some(event => event.type === 'final-disconnect'), false);
      assert.deepEqual(h.events.filter(event => event.type === 'controllers').at(-1),
        { type: 'controllers', count: 2, known: false });
    } finally { h.cleanup(); }
  });

  test(`Music pairs in place with matching or omitted theme and switches to Classic once idle (${build})`, async () => {
    const h = await harness(build, [], [], false, { theme: 'MUSIC' });
    try {
      h.player.state = 1; h.player.isPlaying = true;
      h.host({ type: 'pair', parameters: 'reversePairingCode=music-code&theme=m' });
      h.host({ type: 'pair', parameters: 'pairingCode=omitted-theme' });
      h.host({ type: 'pair', parameters: 'pairingCode=blocked-classic&theme=cl' });
      assert.deepEqual(h.pairings, ['music-code', 'omitted-theme']);
      assert.deepEqual(h.navigations, []);
      assert.ok(h.events.some(event => event.type === 'diagnostic' && event.code === 'native-pairing-theme-mismatch'));
      h.player.state = 2; h.player.isPlaying = false;
      h.host({ type: 'pair', parameters: 'reversePairingCode=classic-code&theme=cl&dialLaunch=browse' });
      assert.deepEqual(h.navigations, ['https://www.youtube.com/tv?theme=cl&dialLaunch=browse']);
      assert.deepEqual(h.pairings, ['music-code', 'omitted-theme']);
    } finally { h.cleanup(); }
  });
}

for (const build of builds) {
  test(`Android PLAY_ON_PHONE uses raw membership and the final Pause stays native (${build})`, async () => {
    const h = await harness(build);
    const snapshot = (ids: string[], leaving?: string) => h.dispatch('loungeStatus', {
      devices: JSON.stringify([{ id: 'screen', type: 'LOUNGE_SCREEN' }, ...ids.map(id => ({ id }))]),
      connectionEventDetails: JSON.stringify(leaving ? { deviceId: leaving, ui: true,
        disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER_PLAY_ON_PHONE' } : {}),
    });
    try {
      snapshot(['a', 'b']); h.retainImplicit();
      snapshot(['a'], 'b');
      assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 0);
      snapshot([], 'a');
      assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 1);
      assert.deepEqual(h.events.filter(event => event.type === 'controllers').at(-1),
        { type: 'controllers', count: 0, known: true });
      h.host({ type: 'pause' });
      assert.deepEqual(h.commands.at(-1), { action: 'pause', parameters: {} });
      await eventually(() => h.events.some(event => event.type === 'playback' && event.phase === 'paused' && event.intentional));
    } finally { h.cleanup(); }
  });
}

test('a confirmed final departure releases theme changes while a new local or remote Play protects its session', async () => {
  for (const resume of ['none', 'local', 'remote', 'playlist', 'member']) {
    const h = await harness(YOUTUBE_BUILD_20261205, [], [], false, { theme: 'MUSIC' });
    try {
      h.dispatch('loungeStatus', { devices: [{ id: 'previous' }] });
      h.dispatch('play', {});
      h.player.state = 3; h.player.isPlaying = true;
      // The old native player still reports buffering/playing after confirmed departure.
      h.dispatch('loungeStatus', { devices: [] });
      h.host({ type: 'pause' });
      if (resume === 'remote') h.dispatch('play', {});
      if (resume === 'local') h.player.userToggle(false);
      if (resume === 'playlist') h.dispatch('setPlaylist', { videoId: 'new' });
      if (resume === 'member') h.dispatch('loungeStatus', { devices: [{ id: 'new' }] });
      h.host({ type: 'pair', parameters: 'pairingCode=next&theme=cl' });
      assert.deepEqual(h.navigations, resume === 'none' ? ['https://www.youtube.com/tv?theme=cl'] : [], resume);
    } finally { h.cleanup(); }
  }
});

test('pairing, cue and later Play report distinct native playback intent', async () => {
  const h = await harness();
  const playback = () => h.events.findLast(event => event.type === 'playback');
  const requests = () => h.events.filter(event => event.type === 'play-requested').length;
  try {
    h.host({ type: 'pair', parameters: 'pairingCode=test-code&theme=cl' });
    h.player.state = 1; h.player.isPlaying = true;
    await eventually(() => playback()?.phase === 'playing');
    assert.deepEqual(playback(), { type: 'playback', phase: 'playing' });
    assert.equal(requests(), 0);

    h.owner.Tb('setPlaylist', { videoId: 'video-a', playbackState: 'PAUSED',
      prioritizeMobileSenderPlaybackStateOnConnection: 'true' });
    h.player.state = 2; h.player.isPlaying = false;
    await eventually(() => playback()?.phase === 'paused');
    assert.deepEqual(playback(), { type: 'playback', phase: 'paused', intentional: true });

    assert.equal(requests(), 0);
    // Prior playback leaves this field true before the later explicit Play.
    assert.equal(h.player.isPlaybackInitiated, true);
    h.owner.Tb('setPlaylist', { videoId: 'video-b',
      prioritizeMobileSenderPlaybackStateOnConnection: 'true' });
    assert.equal(requests(), 1);
    assert.equal(playback()?.phase, 'paused');
    h.player.state = 1; h.player.isPlaying = true;
    await eventually(() => playback()?.phase === 'playing');
    assert.deepEqual(playback(), { type: 'playback', phase: 'playing', intentional: true });
    assert.equal(requests(), 1);
    assert.deepEqual(h.commands.map(command => command.action), ['setPlaylist', 'setPlaylist']);
  } finally { h.cleanup(); }
});

test('only play and playback-starting native playlist selections request presentation', async () => {
  const h = await harness();
  try {
    const requests = () => h.events.filter(event => event.type === 'play-requested').length;
    h.subscriptions.get('mdx-session:disconnected')?.({});
    h.subscriptions.get('mdx-session:remoteConnected')?.({});
    h.dispatch('getNowPlaying', {});
    h.dispatch('updatePlaylist', { videoId: 'v' });
    h.dispatch('setPlaylist', { videoIds: 'queue-only' });
    h.dispatch('setPlaylist', { videoEntry: 'bad-json' });
    h.dispatch('setPlaylist', { videoId: 'v', playbackState: 'CUED' });
    h.dispatch('setPlaylist', { listId: 'l', playbackState: 'PAUSED' });
    assert.equal(requests(), 0);
    h.host({ type: 'play' });
    assert.equal(requests(), 1);
    h.dispatch('setPlaylist', { videoEntry: JSON.stringify({ videoId: 'v' }), playbackState: 'PLAYING' });
    h.dispatch('setPlaylist', { listId: 'new-list' });
    assert.equal(requests(), 3);
  } finally { h.cleanup(); }
});

for (const build of builds) {
  test(`native queue teardown preserves continuation and final exhaustion (${build})`, async () => {
    const h = await harness(build), x = h.page._yttv as any, fields = playbackFields(build);
    let next = true, loopMode = 'LOOP_MODE_OFF';
    let response: any = { currentVideoEndpoint: { watchEndpoint: { videoId: 'current' } },
      contents: { singleColumnWatchNextResults: { autoplay: { autoplay: { sets: [{ mode: 'NORMAL' }] } } } } };
    const get = x.I.get;
    Object.assign(x, { [fields.lifecycle]: 'lifecycle', [fields.autoplay]: 'autoplay', [fields.playlist]: 'playlist',
      [fields.video]: () => 'current',
      [fields.response]: () => ({ videoDetails: { videoId: 'current', title: 'Playing video' }, playabilityStatus: { status: 'OK' } }) });
    x.I.get = (token: string) => token === 'lifecycle'
      ? { getWatchNextResponse: () => response, hasNext: () => next }
      : token === 'autoplay' ? { [fields.autoplayMode]: 'UNSUPPORTED' }
      : token === 'playlist' ? { loopMode: { get: () => loopMode } } : get(token);
    const observe = async (phase: string, hasNext?: boolean) => {
      const since = h.events.length;
      await eventually(() => h.events.slice(since)
        .some(event => event.type === 'playback' && event.phase === phase && event.hasNext === hasNext));
    };
    try {
      h.dispatch('loungeStatus', { devices: [{ id: 'a' }, { id: 'b' }] });
      h.host({ type: 'pair', parameters: 'pairingCode=join-code&theme=cl' });
      assert.deepEqual(h.pairings, ['join-code']);
      h.player.state = 1; h.player.isPlaying = true;
      await observe('playing');
      h.player.state = 0; h.player.isPlaying = false;
      await observe('ended', true);
      // Real native sequence: End clears WatchNext, then loading reports no playback.
      const completeResponse = response; response = {};
      h.player.state = 5; h.player.hasPlaybackStarted = false; h.player.isPlaybackInitiated = false;
      await observe('buffering');
      response = { ...completeResponse }; h.player.hasPlaybackStarted = true; h.player.isPlaybackInitiated = true;
      h.player.isAdActive = true;
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(h.events.some(e => e.type === 'playback' && e.phase === 'ended' && e.hasNext === false), false);
      h.player.isAdActive = false; h.player.state = 1; h.player.isPlaying = true; next = false;
      await observe('playing');
      h.player.state = 3; h.player.isPlaying = false;
      await observe('buffering');
      // Captured final-end failure: valid hasNext=false while playing, then {} at End.
      response = {}; loopMode = 'LOOP_MODE_ONE'; h.player.state = 0;
      await observe('ended');
      loopMode = 'LOOP_MODE_OFF';
      await observe('ended', false);
      assert.equal(h.events.findLast(e => e.type === 'media')?.track, null);
      assert.deepEqual(h.events.filter(e => e.type === 'controllers').at(-1), { type: 'controllers', count: 2, known: true });
      assert.equal(h.events.some(e => e.type === 'final-disconnect'), false);
    } finally { h.cleanup(); }
  });
}

for (const build of builds) {
  test(`queue edits and new video invalidate retained exhaustion (${build})`, async () => {
    const h = await harness(build), x = h.page._yttv as any, fields = playbackFields(build);
    let id = 'video-a', next = false, autoplay = 'DISABLED';
    const complete = () => ({ currentVideoEndpoint: { watchEndpoint: { videoId: id } },
      contents: { singleColumnWatchNextResults: { autoplay: { autoplay: { sets: [] } } } } });
    let response: any = complete();
    Object.assign(x, { [fields.lifecycle]: 'lifecycle', [fields.autoplay]: 'autoplay', [fields.playlist]: 'playlist',
      [fields.video]: () => id });
    const get = x.I.get;
    x.I.get = (token: string) => token === 'lifecycle' ? { getWatchNextResponse: () => response, hasNext: () => next }
      : token === 'autoplay' ? { [fields.autoplayMode]: autoplay } : token === 'playlist' ? { loopMode: { get: () => 'LOOP_MODE_OFF' } } : get(token);
    const last = () => h.events.filter(e => e.type === 'playback').at(-1) as Extract<PageEvent, { type: 'playback' }>;
    const tick = () => new Promise(resolve => setTimeout(resolve, 300));
    try {
      h.player.state = 1; h.player.isPlaying = true; await tick();
      h.dispatch('updatePlaylist', { eventDetails: '{}' });
      await tick(); // Still-installed pre-edit response must not become valid again.
      response = {}; h.player.state = 0; h.player.isPlaying = false; await tick();
      assert.equal(last().phase, 'ended'); assert.equal(last().hasNext, undefined);
      response = complete(); next = true; await tick();
      assert.equal(last().hasNext, true); // Fresh nonempty facts supersede retained false.
      response = complete(); next = false; h.player.state = 1; h.player.isPlaying = true; await tick();
      response = {}; autoplay = 'ENABLED'; h.player.state = 0; h.player.isPlaying = false; await tick();
      assert.equal(last().hasNext, undefined); // Autoplay is read at End, not cached.
      autoplay = 'DISABLED'; id = 'video-b'; await tick();
      assert.equal(last().hasNext, undefined); // Same queue cannot prove a new video's end.
      response = complete(); await tick(); assert.equal(last().hasNext, false);
      response = { currentVideoEndpoint: { watchEndpoint: { videoId: id } } }; await tick();
      assert.equal(last().hasNext, undefined); // Incomplete fresh facts invalidate the cache.
    } finally { h.cleanup(); }
  });
}


test('qualified player fingerprints apply only to their matching page build', async () => {
  const cases = [
    { build: CURRENT_YOUTUBE_BUILD, playerBuild: 'b559f50c', qualified: true },
    { build: CURRENT_YOUTUBE_BUILD, playerBuild: 'unqualified-player', qualified: false },
    { build: YOUTUBE_BUILD_20261120, playerBuild: '3dc75896', qualified: true },
    { build: YOUTUBE_BUILD_20261120, playerBuild: YOUTUBE_PLAYER_BUILD_20261119, qualified: false },
    { build: YOUTUBE_BUILD_20261127, playerBuild: '9244921b', qualified: true },
    { build: YOUTUBE_BUILD_20261127, playerBuild: YOUTUBE_PLAYER_BUILD_20261120, qualified: false },
    { build: YOUTUBE_BUILD_20261205, playerBuild: YOUTUBE_PLAYER_BUILD_20261127, qualified: false },
  ];
  for (const { build, playerBuild, qualified } of cases) {
    const h = await harness(build, [], [], false, { playerBuild });
    try {
      const ready = h.events.find(e => e.type === 'ready');
      assert.equal(ready?.type === 'ready' && ready.protocol, qualified ? 'observing' : 'unsupported');
      if (!qualified) {
        assert.equal(h.subscriptions.size, 0);
        h.dispatch('setVolume', { volume: 20 });
        assert.equal(h.commands.length, 1);
        assert.equal(h.events.some(e => e.type === 'volume'), false);
      }
    } finally { h.cleanup(); }
  }
});
