// Invoked by scripts/audio-test.sh after npm test has compiled the real provider.
const { app, BrowserWindow } = require('electron');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const { SystemAudio, nativeCommands } = require(join(__dirname, '../.cache/tests/src/platform/audio.js'));

const tag = `receiver-audio-test-${process.pid}`;
process.env.PULSE_PROP = `application.id=${tag}`;
app.disableHardwareAcceleration();
let window, audio, other;
const run = (...args) => nativeCommands.run('pactl', args);
const list = async kind => JSON.parse(await run('--format=json', 'list', kind));
async function ownStreams() {
  const [streams, clients] = await Promise.all([list('sink-inputs'), list('clients')]);
  const ids = new Set(clients.filter(client => client.properties?.['application.id'] === tag).map(client => Number(client.index)));
  return streams.filter(stream => stream.properties?.['application.id'] === tag || ids.has(Number(stream.client)));
}
async function until(predicate) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Audio fixture readiness deadline exceeded');
}
async function assertReceiverOn(sink) {
  const streams = await ownStreams();
  assert.ok(streams.length > 0, 'Chromium playback stream must remain present');
  assert.ok(streams.every(stream => stream.sink === sink), 'Receiver stream must use the selected output');
}

app.whenReady().then(async () => {
  let code = 0;
  try {
    const moduleB = (await run('load-module', 'module-null-sink', 'sink_name=test_b', 'sink_properties=device.description=Test_B')).trim();
    await run('set-sink-volume', 'test_a', '42%');
    await run('set-sink-volume', 'test_b', '73%');
    other = spawn('pacat', ['--playback', '--raw', '--rate=48000', '--channels=2', '--format=s16le', '/dev/zero'],
      { env: { ...process.env, PULSE_PROP: 'application.id=other-audio-test' }, stdio: 'ignore' });
    window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' } });
    await window.loadURL('data:text/html,<html><title>Audio qualification</title></html>');
    await window.webContents.executeJavaScript(`(async () => {
      const context = new AudioContext(); const oscillator = context.createOscillator();
      oscillator.connect(context.destination); oscillator.start(); await context.resume();
      window.testContext = context; return context.state;
    })()`);
    await until(async () => (await ownStreams()).length > 0 && (await list('sink-inputs')).length >= 2);
    const unrelated = (await list('sink-inputs')).find(stream => stream.properties?.['application.id'] === 'other-audio-test');
    assert.ok(unrelated, 'Unrelated fixture stream must be identifiable');
    const unrelatedSink = unrelated.sink;
    audio = new SystemAudio({ applicationId: tag });
    await audio.start();
    const selected = await audio.selectSink('test_b');
    assert.equal(selected.sink, 'test_b'); assert.equal(selected.volume, 73);
    assert.equal((await run('get-default-sink')).trim(), 'test_a');
    const sinkB = (await list('sinks')).find(sink => sink.name === 'test_b').index;
    await assertReceiverOn(sinkB);
    assert.equal((await list('sink-inputs')).find(stream => stream.index === unrelated.index).sink, unrelatedSink);
    await audio.setVolume(53); await audio.setMute(true);
    const levels = await list('sinks');
    assert.equal(Math.round(Object.values(levels.find(sink => sink.name === 'test_a').volume)[0].value / 65536 * 100), 42);
    assert.equal(levels.find(sink => sink.name === 'test_b').mute, true);
    await run('unload-module', moduleB);
    await until(async () => (await ownStreams()).length > 0);
    assert.equal((await audio.read()).sink, 'test_a'); assert.equal(audio.selectedSink, 'test_b');
    await run('load-module', 'module-null-sink', 'sink_name=test_b', 'sink_properties=device.description=Test_B');
    assert.equal((await audio.read()).sink, 'test_b');
    await audio.selectSink(null);
    const sinkA = (await list('sinks')).find(sink => sink.name === 'test_a').index;
    await assertReceiverOn(sinkA);
    await run('set-default-sink', 'test_b');
    // The OS may relocate other default-following applications itself. Our
    // reconciliation must preserve their routing after that external action.
    const unrelatedAfterDefault = (await list('sink-inputs')).find(stream => stream.index === unrelated.index).sink;
    for (const stream of await ownStreams()) await run('move-sink-input', String(stream.index), 'test_a');
    await audio.read();
    const currentB = (await list('sinks')).find(sink => sink.name === 'test_b').index;
    await assertReceiverOn(currentB);
    assert.equal((await list('sink-inputs')).find(stream => stream.index === unrelated.index).sink, unrelatedAfterDefault);
    await audio.setVolume(42);
    await Promise.all([audio.adjustVolume(5), audio.adjustVolume(5), audio.adjustVolume(-2)]);
    assert.equal(Math.round(audio.current.volume), 50);
    await assertReceiverOn(currentB);
    assert.ok((await ownStreams()).every(stream => Object.values(stream.volume).every(channel => channel.value === 65536)), 'No app attenuation');
    console.log(JSON.stringify({ ok: true, actualChromiumTag: true, targetedRouting: true,
      unrelatedPreserved: true, fallbackAndReconnect: true, defaultFollowing: true,
      relativeVolume: audio.current.volume, noAppAttenuation: true }));
  } catch (error) {
    code = 1; console.error(error.stack ?? String(error));
  } finally {
    audio?.stop(); other?.kill();
    if (window && !window.isDestroyed()) {
      try { await window.webContents.executeJavaScript('window.testContext?.close()'); } catch {}
      window.destroy();
    }
    app.exit(code);
  }
});
