import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SystemVolume } from '../src/lounge';
import { installPageAdapter } from '../src/page';
import type { PageCommand, PageEvent } from '../src/protocol';

const origin = 'https://www.youtube.com';
const bind = '/api/lounge/bc/bind';
const screen = { id: 'screen', type: 'LOUNGE_SCREEN' };
const a = { id: 'controller-a', type: 'REMOTE_CONTROL' }, b = { id: 'controller-b', type: 'REMOTE_CONTROL' };
const registrationId = 'c0d29e4d-bce3-4f66-935c-ff1e3ba582be';

class Xhr extends EventTarget {
  status = 200;
  responseType = '';
  responseText = '';
  body: unknown;
  open(_method: string, _url: string) {}
  send(body: unknown) { this.body = body; }

  chunk(text: string) {
    this.responseText += text;
    this.dispatchEvent(new Event('progress'));
  }

  finish(status = 200) {
    this.status = status;
    this.dispatchEvent(new Event('loadend'));
  }
}

function frame(...events: unknown[][]): string {
  const payload = JSON.stringify(events);
  return payload.length + '\n' + payload;
}

function fixture(build?: string, hasDeepLink = true, search = '') {
  const observations: PageEvent[] = [], navigations: string[] = [], callbacks = new Map<string, () => void>();
  const volume = { volume: 0.3, muted: true };
  const handlers: { [key: string]: Function } = {};
  const video = {
    ...volume, currentSrc: 'blob:content', paused: true, ended: false, seeking: false, readyState: 4, ad: false,
    currentTime: 12, duration: 70, playbackRate: 1,
    seekable: { length: 1, start: () => 0, end: () => 70 },
    closest: (selector: string) => selector.includes('.ad-showing') && video.ad ? {} : null,
    pause() { this.paused = true; },
    async play() { this.paused = false; },
  };
  let target: typeof video | undefined = video, scope = true;
  const timers: (() => void)[] = [];
  const session = {
    metadata: { title: 'The current video', artist: 'Its author' },
    setActionHandler(_action: string, _handler: Function) {},
  };
  class BrowserXhr extends Xhr {
    override open(method: string, url: string) { super.open(method, url); }
    override send(body: unknown) { super.send(body); }
  }
  const page = {
    XMLHttpRequest: BrowserXhr,
    Element: class {},
    crypto: { randomUUID: () => crypto.randomUUID() },
    performance: { now: () => 100 },
    document: {
      readyState: 'complete',
      getElementById() { return scope ? this : null; },
      querySelectorAll() { return target ? [target] : []; },
      scripts: build ? [{ src: origin + '/includes/k=' + build + '/a/m=base' }] : [],
      addEventListener(type: string, fn: Function) { handlers[type] = fn; },
    },
    location: { href: origin + '/tv' + search, replace(url: string) { navigations.push(url); } },
    navigator: { mediaSession: session },
    postMessage({ event }: { event: PageEvent }) { observations.push(event); },
    setInterval(fn: () => void) { callbacks.set('sample', fn); return 1; },
    setTimeout(fn: () => void) { timers.push(fn); return 1; },
    addEventListener(type: string, fn: Function) { handlers[type] = fn; },
    h5vcc: hasDeepLink ? undefined : {},
  };
  installPageAdapter(page as unknown as Parameters<typeof installPageAdapter>[0]);
  const deepLinks: string[] = [];
  (page.h5vcc as { runtime?: { onDeepLink: { addListener(listener: (link: string) => void): void } } }).runtime
    ?.onDeepLink.addListener(link => deepLinks.push(link));

  const command = (command: PageCommand) => handlers.message!({
    source: page, origin, data: { channel: 'youtube-tv:host', command },
  });
  const request = (url: string, body?: string) => {
    const xhr = new page.XMLHttpRequest();
    xhr.open('POST', url);
    xhr.send(body);
    return xhr;
  };
  const channel = (sid = 'new-session') => {
    request(bind).chunk(frame([0, ['c', sid]]));
    const poll = request(bind + '?RID=rpc&SID=' + sid);
    let aid = 0;
    return {
      poll,
      receive(action: string, fields: unknown) {
        const payload = frame([++aid, [action, fields]]);
        poll.chunk(payload.slice(0, 3));
        poll.chunk(payload.slice(3));
        return payload;
      },
      report(action: string, fields: Record<string, string>) {
        const form = new URLSearchParams({ count: '1', ofs: '7', req0__sc: action });
        for (const [k,v] of Object.entries(fields)) form.set('req0_' + k, v);
        return new URLSearchParams(request(bind + '?RID=14&SID=' + sid, form.toString()).body as string);
      },
    };
  };
  return {
    command, deepLinks, navigations, observations, video, session, channel,
    loadPlayerScript(instances: object) {
      Object.assign(page, { yt: { player: { instances } } });
      handlers.load?.({ target: { tagName: 'SCRIPT' } });
    },
    sample: () => callbacks.get('sample')?.(),
    fire: (type: string) => handlers[type]?.({ target: video, type }),
    pendingTimers: () => { for (const callback of timers.splice(0)) callback(); },
    replaceVideo: (video: typeof target) => { target = video; },
    withoutRoot: () => { scope = false; },
    register: (code: string, status = 200) => request('/api/lounge/pairing/register_pairing_code',
      new URLSearchParams({ pairing_code: code }).toString()).finish(status),
    events: <T extends PageEvent['type']>(type: T) =>
      observations.filter(event => event.type === type) as Extract<PageEvent, { type: T }>[],
  };
}
const status = (...controllers: typeof a[]) => ({ devices: JSON.stringify([screen, ...controllers]) });
const pair = (parameters: string, confirmOnly = false) => ({ type: 'pair' as const, id: registrationId, parameters, confirmOnly });

for (const build of [undefined, 'kabuki.base_cr.en_US.unfamiliar.es5.O']) {
  test('TV documents pair and observe media with an unfamiliar or absent build identifier ' + String(build), () => {
    const cold = fixture(build);
    assert.deepEqual(cold.events('ready'), [{ type: 'ready', build }]);
    cold.command(pair('pairingCode=first&theme=cl'));
    assert.deepEqual(cold.navigations, [origin + '/tv?pairingCode=first&theme=cl']);
    const f = fixture(build, true, '?theme=cl');
    f.command(pair('pairingCode=first&theme=cl', true));
    f.register('unrelated');
    assert.equal(f.events('pair-result').length, 0);
    f.register('first');
    assert.deepEqual(f.events('pair-result'), [{ type: 'pair-result', id: registrationId, registered: true }]);
    const wire = f.channel();
    wire.receive('loungeStatus', status(a));
    assert.deepEqual(f.events('controllers').at(-1), { type: 'controllers', count: 1, known: true });
    f.command(pair('pairingCode=second&theme=cl'));
    assert.deepEqual(f.deepLinks, ['cobalt-dial:?pairingCode=second&theme=cl']);
    assert.equal(f.navigations.length, 0);
    assert.equal(f.events('play-requested').length, 0);
    wire.receive('setPlaylist', { videoId: 'video1', videoIds: 'video1,video2' });
    assert.equal(f.events('play-requested').length, 1);
    f.video.paused = false;
    f.fire('playing');
    assert.equal(f.events('playback').at(-1)?.phase, 'playing');
    assert.equal(f.events('media').at(-1)?.track?.title, f.session.metadata.title);
  });
}

test('failed registration, duplicate packets and a second sender leave the current player in place', () => {
  const f = fixture(), wire = f.channel();
  wire.receive('loungeStatus', status(a));
  const packet = wire.receive('play', {});
  f.video.paused = false;
  f.fire('playing');
  wire.poll.chunk(packet);
  assert.equal(f.events('play-requested').length, 1);
  f.command(pair('pairingCode=second&theme=cl'));
  assert.equal(f.navigations.length, 0);
  f.register('second', 503);
  assert.equal(f.events('pair-result').at(-1)?.registered, false);
  assert.equal(f.video.paused, false);
  wire.receive('loungeStatus', status(a,b));
  wire.receive('loungeStatus', status(b));
  assert.equal(f.video.paused, false);
  wire.receive('loungeStatus', status());
  wire.receive('loungeStatus', status());
  assert.equal(f.events('final-disconnect').length, 1);
  assert.equal(f.video.paused, true);
});

test('a different app can request pairing without launching over the running cast', () => {
  for (const [current, requested] of [['cl', 'm'], ['m', 'cl']]) {
    const f = fixture(undefined, true, '?theme=' + current);
    const wire = f.channel();
    wire.receive('loungeStatus', status(a));
    f.command(pair(`reversePairingCode=second&theme=${requested}&dialLaunch=watch&topic=music`));
    assert.deepEqual(f.deepLinks, [`cobalt-dial:?reversePairingCode=second&theme=${current}`]);
    assert.equal(f.navigations.length, 0);
    f.register('second');
    assert.equal(f.events('pair-result').at(-1)?.registered, true);
  }
});

test('idle themes register through the startup URL, and a missing Cobalt callback affects only a warm launch', () => {
  const f = fixture();
  f.command(pair('pairingCode=music&theme=m&dialLaunch=watch&topic=music'));
  assert.deepEqual(f.navigations, [origin + '/tv?pairingCode=music&theme=m&dialLaunch=watch&topic=music']);
  assert.equal(f.deepLinks.length, 0);
  f.command(pair('pairingCode=music&theme=m&dialLaunch=watch&topic=music', true));
  assert.equal(f.events('pair-result').at(-1)?.registered, false);
  const unavailable = fixture(undefined, false);
  unavailable.command(pair('pairingCode=cold&theme=cl'));
  assert.deepEqual(unavailable.navigations, [origin + '/tv?pairingCode=cold&theme=cl']);
  const cold = fixture(undefined, false, '?theme=cl');
  cold.register('cold');
  cold.command(pair('pairingCode=cold&theme=cl', true));
  assert.equal(cold.events('pair-result').at(-1)?.registered, true);
  cold.video.paused = false;
  cold.fire('playing');
  cold.command(pair('pairingCode=unavailable'));
  assert.equal(cold.events('pair-result').at(-1)?.registered, false);
  assert.equal(cold.navigations.length, 0);
  assert.equal(cold.events('playback').at(-1)?.phase, 'playing');
});

test('transport loss, incomplete snapshots and stale packets cannot confirm the last departure', () => {
  const f = fixture(), first = f.channel('old');
  first.receive('loungeStatus', status(a));
  first.receive('loungeStatus', { devices: '[]' });
  assert.equal(f.events('controllers').at(-1)?.known, false);
  first.poll.dispatchEvent(new Event('error'));
  const current = f.channel('new');
  first.receive('loungeStatus', status());
  current.receive('loungeStatus', status());
  assert.equal(f.events('final-disconnect').length, 0);
  current.receive('loungeStatus', status(a));
  current.receive('loungeStatus', status());
  assert.equal(f.events('final-disconnect').length, 1);
});

test('a media transition with a known next item stays active when the wire clears its controls', () => {
  const f = fixture(), wire = f.channel();
  f.video.paused = false;
  f.fire('playing');
  wire.report('onStateChange', { state: '1', cpn: 'first' });
  wire.report('onHasPreviousNextChanged', { hasNext: 'true', hasPrevious: 'false' });
  wire.report('onAutoplayModeChanged', { autoplayMode: 'DISABLED' });
  wire.report('onLoopModeChanged', { loopMode: 'LOOP_MODE_OFF' });
  f.video.ended = f.video.paused = true;
  f.fire('pause');
  f.fire('ended');
  wire.report('onStateChange', { state: '0', cpn: 'first' });
  wire.report('onHasPreviousNextChanged', { hasNext: 'false', hasPrevious: 'false' });
  assert.equal(f.events('playback').filter(event => event.phase === 'ended' && event.hasNext === false).length, 0);

  f.fire('emptied');
  f.video.ended = f.video.paused = false;
  f.fire('playing');
  wire.report('onStateChange', { state: '1', cpn: 'last' });
  f.video.ended = f.video.paused = true;
  f.fire('ended');
  wire.report('onStateChange', { state: '0', cpn: 'first' });
  assert.notEqual(f.events('playback').at(-1)?.hasNext, false);
  wire.report('onStateChange', { state: '0', cpn: 'last' });
  assert.equal(f.events('playback').at(-1)?.hasNext, false);
});

function playerApi() {
  const state = { volume: 31, muted: true };
  const changes: SystemVolume[] = [];
  const events = new Map<string, Set<(value: SystemVolume) => void>>();
  function fire(name: string) {
    if (name === 'onVolumeChange') changes.push({ ...state });
    events.get(name)?.forEach(listener => listener({ ...state }));
  }
  const api = {
    getVolume: () => state.volume,
    isMuted: () => state.muted,
    setVolume(volume: number) { state.volume = volume; fire('onVolumeChange'); },
    mute() { state.muted = true; fire('onVolumeChange'); },
    unMute() { state.muted = false; fire('onVolumeChange'); },
    addEventListener(name: string, listener: (value: SystemVolume) => void) {
      if (!events.has(name)) events.set(name, new Set());
      events.get(name)!.add(listener);
    },
    removeEventListener(name: string, listener: (value: SystemVolume) => void) {
      events.get(name)?.delete(listener);
    },
  };
  return { api, state, changes, fire };
}

test('cast volume follows the confirmed mixer level and preserves YouTube’s per-video normalization', () => {
  const f = fixture(), wire = f.channel();
  const player = playerApi();
  const instances = { createFromWebPlayerContextConfig: (_id: string) => player.api };
  f.loadPlayerScript(instances);
  const app = instances.createFromWebPlayerContextConfig('ytlr-player__player-container');
  const feedback: SystemVolume[] = [];
  const report = (volume: SystemVolume) => feedback.push(volume);
  app.addEventListener('onReady', () => app.addEventListener('onVolumeChange', report));
  f.command({ type: 'system-volume', volume: 28, muted: true });
  player.fire('onReady');
  assert.deepEqual(player.state, { volume: 28, muted: false });
  player.changes.length = 0;
  assert.deepEqual(feedback, [{ volume: 28, muted: true }]);
  assert.equal(f.video.volume, 0.3);
  assert.equal(f.video.muted, true);

  f.video.paused = f.video.muted = false;
  f.fire('playing');
  f.video.volume = 0.15;
  f.fire('volumechange');
  f.sample();
  assert.deepEqual(f.events('volume'), []);
  wire.receive('setVolume', { volume: '5', muted: 'false' });
  app.setVolume(5);
  app.unMute();
  wire.receive('setVolume', { delta: '-5' });
  app.mute();
  assert.deepEqual(f.events('volume'), [
    { type: 'volume', percent: 5, muted: false }, { type: 'volume', delta: -5 },
  ]);
  assert.deepEqual(player.state, { volume: 28, muted: false });
  assert.equal(feedback.length, 1);
  const body = wire.report('onVolumeChanged', { volume: '100', muted: 'false' });
  assert.equal(body.get('req0_volume'), '28');
  assert.equal(body.get('req0_muted'), 'true');
  assert.equal(body.get('ofs'), '7');

  f.command({ type: 'system-volume', volume: 5, muted: false });
  f.command({ type: 'system-volume', volume: 5, muted: false });
  assert.deepEqual(player.changes, [{ volume: 5, muted: false }]);
  player.api.setVolume(100);
  player.api.mute();
  assert.deepEqual(player.state, { volume: 5, muted: false });
  f.command({ type: 'system-volume', volume: 0, muted: true });
  assert.equal(player.state.volume, 0);
  assert.deepEqual(feedback.slice(1), [{ volume: 5, muted: false }, { volume: 0, muted: true }]);
  assert.equal(f.video.volume, 0.15);
  assert.equal(f.video.muted, false);
  app.removeEventListener('onVolumeChange', report);
  f.command({ type: 'system-volume', volume: 50, muted: false });
  assert.equal(feedback.length, 3);
});

test('the first phone step from zero sets the player level before unmuting', () => {
  const f = fixture(), wire = f.channel(), player = playerApi();
  const instances = { createFromWebPlayerContextConfig: (_id: string) => player.api };
  f.loadPlayerScript(instances);
  const app = instances.createFromWebPlayerContextConfig('ytlr-player__player-container');
  f.command({ type: 'system-volume', volume: 0, muted: true });
  assert.equal(player.changes.length, 0);
  player.fire('onReady');
  assert.deepEqual(player.state, { volume: 0, muted: true });
  wire.receive('setVolume', { delta: '5' });
  app.setVolume(5);
  app.unMute();
  assert.deepEqual(player.state, { volume: 0, muted: true });
  f.command({ type: 'system-volume', volume: 5, muted: false });
  assert.deepEqual(player.changes, [
    { volume: 0, muted: true }, { volume: 5, muted: true }, { volume: 5, muted: false },
  ]);
  assert.deepEqual(f.events('volume'), [{ type: 'volume', delta: 5 }]);
});

test('only the active main player receives system volume feedback', () => {
  const f = fixture();
  const preview = playerApi(), first = playerApi(), next = playerApi();
  const instances = { createFromWebPlayerContextConfig: (_target: { id: string }, player: typeof first) => player.api };
  f.loadPlayerScript(instances);
  f.loadPlayerScript(instances);
  assert.equal(instances.createFromWebPlayerContextConfig({ id: 'preview' }, preview), preview.api);
  const container = { id: 'ytlr-player__player-container' };
  const previous: SystemVolume[] = [], active: SystemVolume[] = [];
  instances.createFromWebPlayerContextConfig(container, first).addEventListener('onVolumeChange', v => previous.push(v));
  first.fire('onReady');
  assert.deepEqual(first.changes, []);
  f.command({ type: 'system-volume', volume: 140, muted: false });
  assert.equal(first.state.volume, 100);
  instances.createFromWebPlayerContextConfig(container, next).addEventListener('onVolumeChange', v => active.push(v));
  f.command({ type: 'system-volume', volume: 36.8, muted: false });
  first.fire('onReady');
  next.fire('onReady');
  assert.equal(first.state.volume, 100);
  assert.equal(next.state.volume, 37);
  assert.deepEqual(previous, [{ volume: 100, muted: false }]);
  assert.deepEqual(active, [...previous, { volume: 36.8, muted: false }]);
});

test('a failed TV app volume listener cannot block other listeners or expose its error', () => {
  const f = fixture();
  const instances = { createFromWebPlayerContextConfig: (_id: string) => playerApi().api };
  f.loadPlayerScript(instances);
  const app = instances.createFromWebPlayerContextConfig('ytlr-player__player-container');
  const feedback: SystemVolume[] = [];
  app.addEventListener('onVolumeChange', () => { throw new Error('page details'); });
  app.addEventListener('onVolumeChange', value => feedback.push(value));
  f.command({ type: 'system-volume', volume: 25, muted: true });
  assert.deepEqual(feedback, [{ volume: 25, muted: true }]);
  assert.deepEqual(f.events('diagnostic'), [{ type: 'diagnostic', code: 'player-volume-feedback-unavailable' }]);
});

test('a different player layout never causes raw media gain or mute to be overwritten', () => {
  const f = fixture();
  f.withoutRoot();
  f.command({ type: 'system-volume', volume: 5, muted: false });
  f.fire('volumechange');
  f.sample();
  assert.equal(f.video.volume, 0.3);
  assert.equal(f.video.muted, true);
});

test('desktop actions use site Media Session handlers and seek only on the current track', () => {
  const f = fixture();
  const calls: string[] = [];
  for (const action of ['play', 'pause', 'nexttrack', 'seekto']) {
    f.session.setActionHandler(action, (details: {action: string; seekTime?: number}) => calls.push(
      details.action === 'seekto' ? 'seek ' + details.seekTime : details.action));
  }
  f.command({ type: 'play' });
  assert.deepEqual(calls, ['play']);
  f.video.paused = false;
  f.fire('playing');
  const track = f.events('media').at(-1)?.track;
  assert.ok(track?.canSeek);
  f.command({ type: 'next' });
  f.command({ type: 'seek', seconds: 20, videoId: 'retired' });
  f.command({ type: 'seek', seconds: 31, videoId: track.id });
  f.command({ type: 'pause' });
  assert.deepEqual(calls, ['play', 'nexttrack', 'seek 31', 'pause']);
});

test('cue, buffering, ad ends and loop mode preserve the distinction between playback and exhaustion', () => {
  const f = fixture(), wire = f.channel();
  wire.receive('setPlaylist', { videoId: 'video1', playbackState: 'CUED' });
  assert.equal(f.events('play-requested').length, 0);
  f.video.paused = false;
  f.fire('waiting');
  assert.equal(f.events('playback').at(-1)?.phase, 'buffering');
  assert.ok(f.events('playback').every(event => event.phase !== 'playing'));

  f.fire('playing');
  wire.report('onStateChange', { state: '1', cpn: 'content' });
  wire.report('onHasPreviousNextChanged', { hasNext: 'false', hasPrevious: 'false' });
  wire.report('onAutoplayModeChanged', { autoplayMode: 'DISABLED' });
  f.video.ad = f.video.ended = f.video.paused = true;
  f.fire('ended');
  assert.equal(f.events('playback').at(-1)?.phase, 'buffering');

  f.video.ad = f.video.ended = f.video.paused = false;
  f.fire('playing');
  wire.report('onLoopModeChanged', { loopMode: 'LOOP_MODE_ONE' });
  f.video.ended = f.video.paused = true;
  f.fire('ended');
  wire.report('onStateChange', { state: '0', cpn: 'content' });
  assert.equal(f.events('playback').at(-1)?.hasNext, undefined);
});

test('preroll retains Play intent and content confirmation also supports repeated Play', () => {
  const f = fixture(), wire = f.channel();
  wire.receive('play', {});
  f.video.paused = false;
  f.video.ad = true;
  f.fire('playing');
  assert.equal(f.events('playback').at(-1)?.advertisement, true);
  assert.equal(f.events('playback').at(-1)?.intentional, false);

  f.video.ad = false;
  f.video.currentTime = 0;
  f.fire('timeupdate');
  f.video.currentTime = 0.25;
  f.fire('timeupdate');
  assert.equal(f.events('playback').at(-1)?.advertisement, undefined);
  assert.equal(f.events('playback').at(-1)?.intentional, true);

  wire.receive('play', {});
  f.pendingTimers();
  assert.equal(f.events('playback').filter(event => event.intentional).length, 2);

  wire.report('onStateChange', { videoId: 'original', state: '1', cpn: 'content' });
  wire.receive('setPlaylist', { videoId: 'original', videoIds: 'original,next', playbackState: 'PLAYING' });
  f.fire('waiting');
  f.fire('playing');
  assert.equal(f.events('play-requested').length, 2);
  assert.equal(f.events('playback').at(-1)?.intentional, false);
});

test('confirmed pause cancels buffering and pending Play without media metadata', () => {
  const f = fixture(), wire = f.channel();
  const id = 'a4d85327-d382-4b54-ab30-7cb9e36034a3';
  f.session.metadata.title = '';
  wire.receive('play', {});
  f.fire('waiting');
  assert.equal(f.events('playback').at(-1)?.phase, 'buffering');
  assert.equal(f.events('media').length, 0);

  f.command({ type: 'confirm-pause', id });
  assert.deepEqual(f.observations.at(-1), { type: 'pause-result', id, paused: true });
  assert.equal(f.events('playback').at(-1)?.phase, 'paused');
  f.video.paused = false;
  f.fire('playing');
  assert.equal(f.video.paused, true);
  assert.equal(f.events('playback').at(-1)?.phase, 'paused');

  wire.receive('play', {});
  f.video.paused = false;
  f.fire('playing');
  assert.equal(f.events('playback').at(-1)?.intentional, true);
  assert.equal(f.events('playback').at(-1)?.phase, 'playing');
});

test('confirmed pause on idle does not block a future playback start', () => {
  const f = fixture();
  const id = 'a4d85327-d382-4b54-ab30-7cb9e36034a3';
  f.command({ type: 'confirm-pause', id });
  assert.deepEqual(f.observations.at(-1), { type: 'pause-result', id, paused: true });
  f.video.paused = false;
  f.fire('playing');
  assert.equal(f.events('playback').at(-1)?.phase, 'playing');
});
