const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const results = [];
app.disableHardwareAcceleration();
process.argv.push('--background', '--settings');
require(path.join(root, 'dist/main.cjs'));

async function until(condition, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await condition();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for smoke-test precondition');
}
function passed(name) { results.push(name); console.log('PASS', name); }

void (async () => {
  await app.whenReady();
  const settings = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'ytv://app/settings.html'));
  await until(() => settings.webContents.executeJavaScript('document.getElementById("feedback")?.textContent === "Settings loaded."'));
  const player = BrowserWindow.getAllWindows().find(w => w !== settings);
  assert.ok(player);
  assert.equal(player.isVisible(), false);
  passed('background startup leaves player hidden and loads Settings');
  const prefs = player.webContents.getLastWebPreferences();
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  passed('remote renderer retains isolation and sandbox');

  const snapshot = await settings.webContents.executeJavaScript('window.settings.load()');
  assert.equal(snapshot.config.version, 1);
  assert.ok(snapshot.displays.length);
  assert.equal(snapshot.diagnostics.some(value => value.startsWith('Discovery:')), false, snapshot.diagnostics.join('\n'));
  passed('the assembled application starts its discovery dependency');
  const bad = structuredClone(snapshot.config); bad.receiver.port = 22;
  const badResult = await settings.webContents.executeJavaScript(`window.settings.save(${JSON.stringify(bad)})`);
  assert.equal(badResult.ok, false);
  passed('invalid settings rejected through actual IPC');

  const next = structuredClone(snapshot.config);
  next.receiver.name = 'Isolated receiver test'; next.autostart = true;
  const saved = await settings.webContents.executeJavaScript(`window.settings.save(${JSON.stringify(next)})`);
  assert.equal(saved.ok, true);
  const persisted = JSON.parse(await readFile(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
  assert.equal(persisted.receiver.name, next.receiver.name);
  assert.match(await readFile(path.join(app.getPath('appData'), 'autostart/youtube-tv.desktop'), 'utf8'), /--background/);
  passed('settings persist and generate per-user login autostart');

  const occupied = createServer(); occupied.listen(0, '0.0.0.0'); await once(occupied, 'listening');
  next.receiver.port = occupied.address().port;
  const conflict = await settings.webContents.executeJavaScript(`window.settings.save(${JSON.stringify(next)})`);
  assert.equal(conflict.ok, false);
  assert.equal((await settings.webContents.executeJavaScript('window.settings.load()')).config.receiver.port, snapshot.config.receiver.port);
  await new Promise(resolve => occupied.close(resolve));
  passed('failed listener replacement rolls settings and discovery back');

  await settings.webContents.executeJavaScript('window.settings.command("show")');
  await until(() => player.isVisible());
  player.close();
  assert.equal(player.isDestroyed(), false); assert.equal(player.isVisible(), false);
  passed('Close hides the existing receiver without terminating it');

  const untrusted = new BrowserWindow({ show: false, webPreferences: { preload: path.join(root, 'dist/settings-preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true } });
  await untrusted.loadURL('data:text/html,<title>Untrusted</title>');
  const denied = await untrusted.webContents.executeJavaScript('window.settings.load().then(() => false, error => error.message.includes("denied"))');
  assert.equal(denied, true); untrusted.destroy();
  passed('a different renderer cannot use Settings IPC');

  const child = spawn(process.execPath, [root, '--no-sandbox', '--disable-gpu', '--background'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let childError = ''; child.stderr.on('data', bytes => { childError += bytes.toString(); });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, childError.slice(-1000));
  assert.equal(BrowserWindow.getAllWindows().length, 2); assert.equal(player.isVisible(), false);
  passed('second background launch exits without another receiver/window');

  await settings.webContents.executeJavaScript('document.getElementById("tv-enabled").click()');
  const ui = await settings.webContents.executeJavaScript('({ visible: !document.getElementById("tv-options").hidden, dirty: document.getElementById("dirty-state").textContent })');
  assert.equal(ui.visible, true); assert.equal(ui.dirty, 'Unsaved changes');
  passed('Settings controls render and expose enabled TV options');
  const unloadGuard = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
  await unloadGuard.loadURL('data:text/html,<script>window.onbeforeunload=()=>false</script>');
  app.once('will-quit', () => {
    assert.equal(unloadGuard.isDestroyed(), true);
    passed('explicit Quit destroys even a renderer that refuses ordinary close');
  });
  app.quit();
})().catch(async error => {
  console.error('FAIL', error.stack);
  app.exit(1);
});
