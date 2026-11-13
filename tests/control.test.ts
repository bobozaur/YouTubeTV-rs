import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { ControlServer, controlRequest } from '../src/control';

test('headless control shares the running user session and returns the completed result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'youtube-tv-control-'));
  const filename = join(dir, 'control.sock');
  const calls: string[] = [];
  const server = new ControlServer(async action => { calls.push(action); return { ok: true, ready: false }; });
  try {
    await server.start(filename);
    assert.equal((await stat(filename)).mode & 0o777, 0o600);
    assert.deepEqual(await controlRequest('tv-off', filename), { ok: true, ready: false });
    assert.deepEqual(calls, ['tv-off']);
    await server.stop();
    await assert.rejects(controlRequest('status', filename));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('a control path occupied by an ordinary file is never deleted', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'youtube-tv-control-'));
  const filename = join(dir, 'control.sock');
  await writeFile(filename, 'keep');
  try {
    await assert.rejects(new ControlServer(async () => ({ ok: true })).start(filename));
    assert.equal(await readFile(filename, 'utf8'), 'keep');
  } finally { await rm(dir, { recursive: true }); }
});

test('Quit can close an idle control connection without waiting for its request timeout', { timeout: 2000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'youtube-tv-control-'));
  const filename = join(dir, 'control.sock');
  const server = new ControlServer(async () => ({ ok: true }));
  await server.start(filename);
  const client = createConnection(filename);
  try {
    await once(client, 'connect');
    const closed = once(client, 'close');
    await server.stop();
    await closed;
  } finally { client.destroy(); await rm(dir, { recursive: true, force: true }); }
});
