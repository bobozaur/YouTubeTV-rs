import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ControllerPresence, explicitDeparture, mdxVolumeIntent, queueContinuation, volumeActionIntent } from '../src/page';

test('one controller leaving cannot terminate another controller session; duplicate departures are harmless', () => {
  const membership = new ControllerPresence();
  membership.observe(['a']); membership.observe(['a', 'b']);
  assert.equal(membership.observe(['b'], 'a').final, false);
  assert.equal(membership.observe([], 'b').final, true);
  assert.equal(membership.observe([], 'b').final, false);
});
test('transport invalidation is unknown and cannot manufacture a final departure', () => {
  const membership = new ControllerPresence();
  membership.observe(['a']);
  assert.deepEqual(membership.invalidate(), { type: 'controllers', count: 1, known: false });
  assert.equal(membership.observe([], 'a').final, false);
});
test('empty snapshots and local playback without phones never imply a departure', () => {
  const membership = new ControllerPresence();
  assert.equal(membership.observe([]).final, false);
  membership.observe(['a']);
  assert.equal(membership.observe([]).final, false);
});
test('network and ambiguous disconnect reasons cannot authorize pause', () => {
  const details = { deviceId: 'a', ui: 'true', disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_NETWORK' };
  assert.equal(explicitDeparture(details), undefined);
  assert.equal(explicitDeparture({ ...details, disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_UNKNOWN' }), undefined);
  assert.equal(explicitDeparture({ ...details, ui: 'false', disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER' }), undefined);
  assert.equal(explicitDeparture({ ...details, disconnectBehavior: 'MDX_SESSION_DISCONNECT_BEHAVIOR_DISCONNECTED_BY_USER' }), 'a');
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
  const facts = { responseMatches: true, responseComplete: true, adActive: false, hasNext: false, autoplayMode: 'DISABLED' };
  assert.equal(queueContinuation(facts), false);
  assert.equal(queueContinuation({ ...facts, hasNext: true }), true);
  for (const invalid of [{ responseMatches: false }, { responseComplete: false }, { adActive: true },
    { autoplayMode: 'ENABLED' }, { hasNext: undefined }]) assert.equal(queueContinuation({ ...facts, ...invalid }), undefined);
});
