import { test } from 'node:test';
import assert from 'node:assert/strict';
import { controllerIds, volumeIntent } from '../src/lounge';
import { parsePageEvent } from '../src/protocol';

test('a complete membership snapshot includes the active screen and valid device identities', () => {
  const screen = { id: 'screen', type: 'LOUNGE_SCREEN' };
  assert.deepEqual(controllerIds(JSON.stringify([screen, { id: 'a' }, { name: 'b' },
    { id: 'a', type: 'REMOTE_CONTROL' }])), ['a', 'b']);
  assert.deepEqual(controllerIds([screen]), []);
  for (const invalid of [null, [], {}, '[', [{}], [{ id: 'a' }], [screen, { id: ' ' }], [screen, { id: 'a', type: {} }]])
    assert.equal(controllerIds(invalid), undefined);
});

test('phone volume accepts zero and mute-only, prefers delta, and rejects malformed percentages', () => {
  assert.deepEqual(volumeIntent({ volume: '0', muted: 'false' }), { type: 'volume', percent: 0, muted: false });
  assert.deepEqual(volumeIntent({ volume: 20, delta: '-5' }), { type: 'volume', delta: -5 });
  assert.deepEqual(volumeIntent({ muted: '1' }), { type: 'volume', muted: true });
  for (const fields of [{ volume: '' }, { volume: null }, { volume: 'NaN' }, { volume: 101 }, { delta: 200, volume: 25 }])
    assert.equal(volumeIntent(fields), undefined);
});

test('diagnostic build identifiers are optional and pairing receipts never expose codes', () => {
  assert.deepEqual(parsePageEvent({ type: 'ready' }), { type: 'ready' });
  assert.deepEqual(parsePageEvent({ type: 'ready', build: 'another.release' }), { type: 'ready', build: 'another.release' });
  assert.deepEqual(parsePageEvent({ type: 'ready', build: 'http://site/?secret=code' }), { type: 'ready' });
  assert.equal(parsePageEvent({ type: 'pair-result', id: 'code', registered: true }), undefined);
  const event = { type: 'pair-result', id: '2ddfb915-ddc9-450d-90cd-5ad73fa99800', registered: true };
  assert.deepEqual(parsePageEvent({ ...event, token: 'ignored' }), event);
});
