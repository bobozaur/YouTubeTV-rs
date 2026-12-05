import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ControllerPresence, loungeControllerIds, mdxVolumeIntent, queueContinuation, volumeActionIntent } from '../src/page';
import { dialPairing } from '../src/protocol';

test('page pairing preserves the validated code and only the TV theme parameters', () => {
  const code = 'first & key=#+value';
  const launch = dialPairing(new URLSearchParams({ reversePairingCode: code, theme: 'm',
    dialLaunch: 'watch', topic: 'music', unrelated: 'discard' }));
  assert.ok(launch?.themeUrl);
  assert.deepEqual([launch.code, launch.theme], [code, 'm']);
  const destination = new URL(launch.themeUrl);
  assert.equal(destination.origin + destination.pathname, 'https://www.youtube.com/tv');
  assert.deepEqual(Object.fromEntries(destination.searchParams), {
    theme: 'm', dialLaunch: 'watch', topic: 'music',
  });
  assert.equal(new URL(launch.receiptUrl!).searchParams.get('reversePairingCode'), code);
  assert.deepEqual(dialPairing(new URLSearchParams('pairingCode=older')), { code: 'older', theme: null });
  assert.equal(dialPairing(new URLSearchParams('pairingCode=older&theme=unknown')), undefined);
});

test('authoritative membership tracks remaining controllers and emits final only once', () => {
  const membership = new ControllerPresence();
  assert.equal(membership.observe([]).final, false);
  membership.observe(['a']); membership.observe(['a', 'b', 'c', 'b']);
  assert.equal(membership.observe(['a', 'c']).final, false);
  assert.equal(membership.observe(['c', 'a']).final, false);
  assert.equal(membership.observe(['c']).final, false);
  assert.equal(membership.observe([]).final, true);
  assert.equal(membership.observe([]).final, false);
});
test('transport invalidation retains baseline until a fresh authoritative snapshot resolves it', () => {
  const membership = new ControllerPresence();
  membership.observe(['a']);
  assert.deepEqual(membership.invalidate(), { type: 'controllers', count: 1, known: false });
  assert.deepEqual(membership.invalidate(), { type: 'controllers', count: 1, known: false });
  assert.equal(membership.observe([]).final, true);
  assert.equal(membership.observe([]).final, false);
});
test('native snapshot normalization excludes screens and follows native identity/type defaults', () => {
  assert.deepEqual(loungeControllerIds(JSON.stringify([
    { id: 'screen', type: 'LOUNGE_SCREEN' }, { id: 'a' }, { name: 'b' },
    { id: '', name: 'c', type: '' }, { id: 'a', type: 'REMOTE_CONTROL' },
  ])), ['a', 'b', 'c']);
  assert.deepEqual(loungeControllerIds([{ id: 'screen', type: 'LOUNGE_SCREEN' }]), []);
  for (const value of [null, {}, 'not JSON', '[', [null], [{}], [{ id: 3 }], [{ id: ' ' }], [{ id: 'a', type: {} }]])
    assert.equal(loungeControllerIds(value), undefined);
});
test('MDX volume accepts zero and mute-only, prefers delta, and rejects malformed percentages', () => {
  assert.deepEqual(mdxVolumeIntent({ volume: '0', muted: 'false' }), { type: 'volume', percent: 0, muted: false });
  assert.deepEqual(mdxVolumeIntent({ volume: 20, delta: '-5' }), { type: 'volume', delta: -5 });
  assert.deepEqual(mdxVolumeIntent({ muted: '1' }), { type: 'volume', muted: true });
  for (const value of [null, { volume: '' }, { volume: null }, { volume: 'NaN' }, { volume: 101 }, { delta: 200, volume: 25 }])
    assert.equal(mdxVolumeIntent(value), undefined);
});
test('only explicit volume commands produce intents, not playback or initialization objects', () => {
  assert.deepEqual(volumeActionIntent({ volumeControlType: 'VOLUME_CONTROL_ACTION_TYPE_SET_ABSOLUTE', volumeControlValue: 40 }), { type: 'volume', percent: 40 });
  assert.deepEqual(volumeActionIntent({ volumeControlType: 'VOLUME_CONTROL_ACTION_TYPE_MUTE' }), { type: 'volume', muted: true });
  assert.equal(volumeActionIntent({ volume: 100 }), undefined);
  assert.equal(volumeActionIntent({ playerControlType: 'PLAYER_CONTROL_ACTION_TYPE_PLAY' }), undefined);
});
test('final queue end requires a matching complete native response, no ad, and disabled autoplay', () => {
  const facts = { responseMatches: true, responseComplete: true, adActive: false, hasNext: false, autoplayMode: 'DISABLED', loopMode: 'LOOP_MODE_OFF' };
  assert.equal(queueContinuation(facts), false);
  assert.equal(queueContinuation({ ...facts, hasNext: true }), true);
  for (const invalid of [{ responseMatches: false }, { responseComplete: false }, { adActive: true },
    { autoplayMode: 'ENABLED' }, { loopMode: 'LOOP_MODE_ONE' }, { loopMode: 'LOOP_MODE_ALL' },
    { loopMode: undefined }, { hasNext: undefined }]) assert.equal(queueContinuation({ ...facts, ...invalid }), undefined);
});


test('an exhausted queue can finish with unsupported remote autoplay only when loop is explicitly off', () => {
  const facts = { responseMatches: true, responseComplete: true, adActive: false,
    hasNext: false, autoplayMode: 'UNSUPPORTED', loopMode: 'LOOP_MODE_OFF' };
  assert.equal(queueContinuation(facts), false);
  assert.equal(queueContinuation({ ...facts, hasNext: true }), true);
  for (const loopMode of ['LOOP_MODE_ONE', 'LOOP_MODE_ALL', undefined, 'unknown'])
    assert.equal(queueContinuation({ ...facts, loopMode }), undefined);
  for (const invalid of [{ responseMatches: false }, { responseComplete: false }, { adActive: true },
    { autoplayMode: 'ENABLED' }, { autoplayMode: undefined }, { hasNext: undefined }])
    assert.equal(queueContinuation({ ...facts, ...invalid }), undefined);
});
