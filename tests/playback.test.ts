import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { PlaybackCoordinator } from '../src/playback';

function harness() {
  const events: string[] = [];
  const playback = new PlaybackCoordinator({ playing: active => events.push(active ? 'inhibit' : 'release'),
    show: () => events.push('show'), hide: () => events.push('hide'), deliberatePlay: () => events.push('wake') });
  return { events, playback };
}
test('buffering, queue transitions and steady playback do not re-show a manually hidden player', () => {
  const { playback, events } = harness();
  playback.observe({ phase: 'playing', intentional: true });
  playback.userHidden();
  playback.observe({ phase: 'buffering' });
  playback.observe({ phase: 'playing' });
  playback.observe({ phase: 'ended', hasNext: true });
  playback.observe({ phase: 'playing' });
  assert.deepEqual(events, ['wake', 'inhibit', 'show']);
  playback.stop();
});
test('intentional pause releases inhibition and final verified queue end hides the player', () => {
  const { playback, events } = harness();
  playback.observe({ phase: 'playing' });
  playback.observe({ phase: 'paused', intentional: true });
  playback.observe({ phase: 'playing', intentional: true });
  playback.observe({ phase: 'ended', hasNext: false });
  assert.deepEqual(events, ['inhibit', 'show', 'release', 'hide', 'wake', 'inhibit', 'show', 'release', 'hide']);
});
test('ordinary HTML ended without queue knowledge does not falsely claim final completion', () => {
  const { playback, events } = harness();
  playback.observe({ phase: 'playing' }); playback.observe({ phase: 'ended' });
  assert.deepEqual(events, ['inhibit', 'show']); playback.stop();
});
test('a transient pause followed by buffering does not later hide or release inhibition', async () => {
  const { playback, events } = harness();
  playback.observe({ phase: 'playing' });
  playback.observe({ phase: 'paused' });
  playback.observe({ phase: 'buffering' });
  await delay(350);
  assert.deepEqual(events, ['inhibit', 'show']);
  playback.stop();
});
