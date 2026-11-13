import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPageAdapter, YOUTUBE_BUILD, YOUTUBE_PLAYER_BUILD } from '../src/page';
import type { PageCommand, PageEvent } from '../src/protocol';

function media(volume: number, muted: boolean) {
  return { volume, muted, paused: false, pause() { this.paused = true; },
    addEventListener() {}, removeEventListener() {} };
}
async function harness(build = YOUTUBE_BUILD, receiverVideos: ReturnType<typeof media>[] = [],
  otherVideos: ReturnType<typeof media>[] = [], delayedRoot = false, mediaSession?: any) {
  const events: PageEvent[] = [], sent: { action: string; parameters: unknown }[] = [];
  const commands: { action: string; parameters: unknown }[] = [], resolved: unknown[] = [], ui: unknown[] = [];
  const listeners = new Map<string, ((event?: any) => void)[]>(), subscriptions = new Map<string, (data: any) => void>();
  let devices: { id: string }[] = [], lowLevelVolumeWrites = 0;
  const player: Record<string, any> = {
    state: 2, isPlaying: false, isAdActive: false, hasPlaybackStarted: true, isPlaybackInitiated: true,
    nU(value: { volume: number; muted: boolean }) { ui.push(value); player.volume = value.volume; player.muted = value.muted; },
    setVolume() { lowLevelVolumeWrites++; return Promise.resolve(); }, mute() {}, unMute() {},
  };
  const volumeService = { ZI() { lowLevelVolumeWrites++; } };
  const facade = { Ze: () => devices, qM() {} };
  const owner = {
    Tb(action: string, parameters: Record<string, unknown>) {
      commands.push({ action, parameters });
      if (action === 'loungeStatus') devices = JSON.parse(String(parameters.devices));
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
  let mutation: (() => void) | undefined;
  const root = { querySelectorAll: () => receiverVideos };
  let rootReady = !delayedRoot;
  if (delayedRoot) setTimeout(() => { rootReady = true; }, 20);
  const page = {
    navigator: { mediaSession }, MediaMetadata: class { constructor(value: unknown) { Object.assign(this, value); } },
    _yttv: x, location: { origin: 'https://www.youtube.com', hash: '' },
    ytcfg: { get: () => ({ WEB_PLAYER_CONTEXT_CONFIG_ID_LIVING_ROOM_WATCH: {
      rootElementId: 'receiver-root', jsUrl: `/s/player/${YOUTUBE_PLAYER_BUILD}/tv-player.js`,
    } }) },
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

test('page keeps OS volume authoritative across startup, disconnect reset, phone commands and feedback', async () => {
  const h = await harness();
  try {
    assert.equal(h.events.some(event => event.type === 'volume'), false);
    h.volumeService.ZI(); // Site disconnect/startup reset, not a user's volume action.
    await h.player.setVolume(100);
    assert.equal(h.lowLevelVolumeWrites(), 0);
    assert.equal(h.events.some(event => event.type === 'volume'), false);
    h.host({ type: 'system-volume', volume: 40, muted: false });
    assert.deepEqual(h.ui.at(-1), { volume: 40, muted: false });
    h.owner.Tb('setVolume', { volume: '25', muted: 'false' });
    assert.deepEqual(h.events.filter(event => event.type === 'volume'), [{ type: 'volume', percent: 25, muted: false }]);
    assert.equal(h.commands.length, 0); // No second HTML-player attenuation.
    h.owner.sendMessage('onVolumeChanged', { volume: 100, muted: false });
    assert.deepEqual(h.sent.at(-1)?.parameters, { volume: 40, muted: false });
    h.host({ type: 'system-volume', volume: 25, muted: true });
    assert.deepEqual(h.ui.at(-1), { volume: 25, muted: true });
    assert.equal(h.events.filter(event => event.type === 'volume').length, 1); // Read-back cannot loop into a write.
  } finally { h.cleanup(); }
});

test('semantic UI volume requests are captured while unrelated navigation stays native', async () => {
  const h = await harness();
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

test('same-page pairing changes only the fragment, and unqualified builds install no native dispatcher hook', async () => {
  const h = await harness();
  try {
    h.host({ type: 'pair', parameters: 'pairingCode=test-code&theme=cl' });
    assert.equal(h.page.location.hash, '/?pairingCode=test-code&theme=cl');
    assert.equal(h.commands.length, 0);
    assert.ok(h.events.some(event => event.type === 'ready' && event.protocol === 'observing'));
  } finally { h.cleanup(); }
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

test('raw explicit final departure is required; transport loss does not manufacture it', async () => {
  const h = await harness();
  const snapshot = (ids: string[], details?: unknown) => h.owner.Tb('loungeStatus', {
    devices: JSON.stringify(ids.map(id => ({ id }))), connectionEventDetails: JSON.stringify(details),
  });
  try {
    snapshot(['a', 'b']);
    snapshot(['b'], { deviceId: 'a', ui: 'true', disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER' });
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 0);
    h.subscriptions.get('mdx-session:disconnected')?.({});
    snapshot([], { deviceId: 'b', ui: 'true', disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER' });
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 0);
    snapshot(['b']);
    snapshot([], { deviceId: 'b', ui: 'true', disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER' });
    assert.equal(h.events.filter(event => event.type === 'final-disconnect').length, 1);
  } finally { h.cleanup(); }
});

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

function sessionFixture() {
  const handlers = new Map<string, (event: any) => void>(), positions: unknown[] = [];
  const session = { metadata: null as any, playbackState: 'none',
    setActionHandler(name: string, handler: any) { if (handler) handlers.set(name, handler); else handlers.delete(name); },
    setPositionState(value?: unknown) { positions.push(value); } };
  return { session, handlers, positions };
}
async function eventually(check: () => boolean) {
  const end = Date.now() + 2000;
  while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(check());
}
test('MediaSession uses matching native facts, routes supported actions and marks explicit Play', async () => {
  const m = sessionFixture(), h = await harness(YOUTUBE_BUILD, [], [], false, m.session);
  const x = h.page._yttv as any;
  let id = 'current', next = true;
  const response = { videoDetails: { videoId: id, title: 'Actual title', author: 'Actual author' }, playabilityStatus: { status: 'OK' } };
  x.pp = () => response; x.op = () => id; x.fta = () => true; x.lT = 'lifecycle';
  const get = x.I.get;
  x.I.get = (token: string) => token === 'lifecycle' ? {
    sv: () => ({ type: next ? 'allowedAndAvailable' : 'notAllowed' }), tv: () => ({ type: 'allowedButUnavailable' }),
  } : get(token);
  h.player.getDuration = () => 100; h.player.getCurrentTime = () => 20;
  try {
    await eventually(() => m.handlers.has('play'));
    assert.deepEqual({ ...m.session.metadata }, { title: 'Actual title', artist: 'Actual author' });
    assert.equal(m.session.playbackState, 'paused');
    assert.deepEqual(m.positions.at(-1), { duration: 100, position: 20, playbackRate: 1 });
    assert.equal(m.handlers.has('nexttrack'), true); assert.equal(m.handlers.has('previoustrack'), false);
    m.handlers.get('seekto')!({ seekTime: 35 });
    assert.deepEqual(h.commands.at(-1), { action: 'seekTo', parameters: { newTime: '35' } });
    const count = h.commands.length;
    m.handlers.get('seekto')!({ seekTime: NaN }); assert.equal(h.commands.length, count);
    m.handlers.get('play')!({}); h.player.isPlaying = true; h.player.state = 1;
    await eventually(() => h.events.some(e => e.type === 'playback' && e.phase === 'playing' && e.intentional));
    assert.equal(m.session.playbackState, 'playing');
    h.player.isPlaying = false; h.player.state = 3;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(m.session.playbackState, 'playing'); // Buffering preserves playback intention.
    h.player.state = 0; await eventually(() => m.session.playbackState === 'none');
    next = false; await eventually(() => !m.handlers.has('nexttrack'));
    id = 'different'; await eventually(() => !m.handlers.has('play'));
    assert.equal(m.session.metadata, null); assert.equal(m.session.playbackState, 'none');
    assert.equal(m.positions.at(-1), undefined);
  } finally { h.cleanup(); }
});
test('MediaSession rejects unavailable content and yields later native handlers and metadata on rollback', async () => {
  const m = sessionFixture(), h = await harness(YOUTUBE_BUILD, [], [], false, m.session);
  const x = h.page._yttv as any;
  const response = { videoDetails: { videoId: 'current', title: 'Actual title' }, playabilityStatus: { status: 'CONTENT_CHECK_REQUIRED' } };
  x.pp = () => response; x.op = () => 'current';
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(m.handlers.size, 0); assert.equal(m.session.metadata, null);
    response.playabilityStatus.status = 'OK';
    await eventually(() => m.handlers.has('play'));
    const nativeHandler = () => {};
    m.session.setActionHandler('play', nativeHandler);
    const nativeMetadata = { title: 'Site replacement' }; m.session.metadata = nativeMetadata;
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(m.handlers.get('play'), nativeHandler);
    h.cleanup();
    assert.equal(m.handlers.get('play'), nativeHandler); assert.equal(m.handlers.has('pause'), false);
    assert.equal(m.session.metadata, nativeMetadata);
  } finally { h.cleanup(); }
});
