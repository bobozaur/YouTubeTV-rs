import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DialServer } from '../src/dial';

test('DIAL advertises its bound HTTP port and launches without treating DELETE as departure', async () => {
  const launches: string[] = [];
  const errors: Error[] = [];
  let state: 'stopped' | 'running' = 'stopped';
  const server = new DialServer({
    uuid: randomUUID(), name: 'TV <test> & room', interfaceName: 'absent-test-interface',
    getState: () => state, onError: error => errors.push(error),
    onLaunch: async parameters => { launches.push(parameters.get('pairingCode') ?? ''); },
  });
  await server.start();
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const description = await fetch(`${base}/description.xml`);
    assert.equal(description.headers.get('application-url'), `${base}/dial/apps/`);
    assert.match(await description.text(), /TV &lt;test&gt; &amp; room/);
    assert.match(await (await fetch(`${base}/dial/apps/YouTube`)).text(), /<state>stopped<\/state>/);
    state = 'running';
    assert.match(await (await fetch(`${base}/dial/apps/YouTube`)).text(), /allowStop="false".*<state>running<\/state>/);
    const launch = await fetch(`${base}/dial/apps/YouTube`, { method: 'POST', body: 'pairingCode=test-code' });
    assert.equal(launch.status, 201);
    assert.equal(launch.headers.get('location'), `${base}/dial/apps/YouTube/run`);
    assert.deepEqual(launches, ['test-code']);
    assert.equal((await fetch(`${base}/dial/apps/YouTube/run`, { method: 'DELETE' })).status, 405);
    assert.deepEqual(launches, ['test-code']);
    assert.equal((await fetch(`${base}/dial/apps/YouTube`, { method: 'POST', headers: { Origin: 'https://untrusted.example' } })).status, 403);
    assert.equal((await fetch(`${base}/dial/apps/YouTube`, { method: 'POST', body: 'x'.repeat(65537) })).status, 413);
    assert.deepEqual(errors, []);
  } finally { await server.stop(); }
  await assert.rejects(fetch(`${base}/description.xml`));
});

test('a failed launch does not poison the next controller pairing', async () => {
  const attempts: string[] = [];
  const server = new DialServer({
    uuid: randomUUID(), name: 'Receiver', interfaceName: 'absent-test-interface',
    getState: () => 'running', onError: () => {},
    onLaunch: async parameters => {
      const code = parameters.get('pairingCode')!;
      attempts.push(code);
      if (code === 'fails') throw new Error('Page not ready');
    },
  });
  await server.start();
  const url = `http://127.0.0.1:${server.port}/dial/apps/YouTube`;
  try {
    assert.equal((await fetch(url, { method: 'POST', body: 'pairingCode=fails' })).status, 503);
    assert.equal((await fetch(url, { method: 'POST', body: 'pairingCode=works' })).status, 201);
    assert.deepEqual(attempts, ['fails', 'works']);
  } finally { await server.stop(); }
});
