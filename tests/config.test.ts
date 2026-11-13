import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConfigStore, defaultConfig, parseConfig } from '../src/config';

test('fresh configuration has stable identity across reloads and does not turn on TV integration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'youtube-tv-config-'));
  try {
    const store = new ConfigStore(join(directory, 'settings.json'));
    const initial = await store.load();
    assert.equal(initial.tv.enabled, false);
    assert.equal(initial.receiver.uuid, (await store.load()).receiver.uuid);
  } finally { await rm(directory, { recursive: true }); }
});

test('broken configuration is reported and retained rather than replaced with defaults', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'youtube-tv-config-'));
  try {
    const filename = join(directory, 'settings.json');
    await writeFile(filename, '{broken');
    await assert.rejects(new ConfigStore(filename).load());
    assert.equal(await readFile(filename, 'utf8'), '{broken');
  } finally { await rm(directory, { recursive: true }); }
});

test('configuration rejects invalid ports, types, and header/control injection', () => {
  const valid = defaultConfig();
  assert.throws(() => parseConfig({ ...valid, autostart: 'true' }));
  assert.throws(() => parseConfig({ ...valid, receiver: { ...valid.receiver, name: 'receiver\nheader: x' } }));
  assert.throws(() => parseConfig({ ...valid, receiver: { ...valid.receiver, port: 80 } }));
  assert.throws(() => parseConfig({ ...valid, tv: { ...valid.tv, idleSeconds: NaN } }));
});
