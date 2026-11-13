import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, powerSaveBlocker, protocol, screen, session, Tray } from 'electron';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ConfigStore, defaultConfig, parseConfig, type AppConfig } from './config';
import { DialServer } from './dial';
import { PlaybackCoordinator } from './playback';
import { parsePageEvent, type PageCommand } from './protocol';
import { SystemAudio, nativeCommands } from './platform/audio';
import { DbusTvBackend, HomeAssistantTvBackend, type TvBackend } from './platform/tv';
import { TvAutomation } from './platform/idle';
import { ControlServer } from './control';

const ASSETS = __dirname;
const CONFIG_PATH = join(app.getPath('appData'), 'YouTubeTV', 'settings.json');
const USER_AGENT = 'Mozilla/5.0 (X11; Linux i686) AppleWebKit/534.24 (KHTML, like Gecko) Chrome/11.0.696.77 Large Screen Safari/534.24 GoogleTV/092754';
const store = new ConfigStore(CONFIG_PATH);
// Only streams from this process instance may be moved by the output selector.
const audioApplicationId = `io.github.bobozaur.YouTubeTV.${randomUUID()}`;
process.env.PULSE_PROP = `${process.env.PULSE_PROP ?? ''} application.id=${audioApplicationId}`.trim();
let config: AppConfig;
let newConfig = false;
let invalidConfig: string | undefined;
try { config = parseConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))); }
catch (error) {
  config = defaultConfig();
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') newConfig = true;
  else invalidConfig = error instanceof Error ? error.message : 'Invalid configuration';
}

app.setName('YouTubeTV');
const activeWindowBackend = config.window.backend;
app.setPath('userData', join(app.getPath('appData'), 'YouTubeTV'));
app.setDesktopName('youtube-tv.desktop');
if (config.window.backend !== 'auto') app.commandLine.appendSwitch('ozone-platform', config.window.backend);
protocol.registerSchemesAsPrivileged([{ scheme: 'ytv', privileges: { secure: true, standard: true, supportFetchAPI: true } }]);

let window: BrowserWindow | undefined;
let settingsWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let dial: DialServer | undefined;
let tv: TvAutomation | undefined;
let control: ControlServer | undefined;
let audio: SystemAudio;
let quitting = false;
let stopped = false;
let ready = false;
let pageStatus = 'Connecting';
let controllers: number | undefined;
let blocker: number | undefined;
let reconnect: NodeJS.Timeout | undefined;
let reconnectDelay = 2000;
let connecting = false;
let applyingSettings = false;
let boundsSave: NodeJS.Timeout | undefined;
const diagnostics: string[] = [];

function report(message: string): void {
  if (diagnostics.at(-1) !== message) {
    diagnostics.push(message);
    if (diagnostics.length > 30) diagnostics.shift();
    console.warn(`[YouTubeTV] ${message}`);
    refreshTray();
  }
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Operation failed';
}
function attempt(operation: () => Promise<unknown>): void {
  void operation().catch(error => report(errorMessage(error)));
}
function send(command: PageCommand): void {
  if (window && !window.isDestroyed()) window.webContents.send('page-command', command);
}
function pause(): void {
  send({ type: 'pause' });
  playback.observe({ phase: 'paused', intentional: true });
}
function show(manual = false): void {
  if (!window) return;
  if (manual || config.window.showOnPlay) window.show();
  if (window.isVisible() && !manual && config.window.fullscreenOnPlay) window.setFullScreen(true);
  if (window.isVisible() && (manual || config.window.focusOnPlay)) window.focus();
}
function hide(): void {
  if (!window) return;
  window.hide();
}

const playback = new PlaybackCoordinator({
  playing(active) {
    if (active && blocker === undefined) blocker = powerSaveBlocker.start('prevent-display-sleep');
    if (!active && blocker !== undefined) { powerSaveBlocker.stop(blocker); blocker = undefined; }
    tv?.setPlaying(active);
    refreshTray();
  },
  show: () => show(), hide,
  deliberatePlay: () => attempt(async () => tv?.deliberatePlay({ wake: config.tv.wakeOnPlay })),
}, config.window.hideOnPause);

function refreshTray(): void {
  if (!tray) return;
  const status = controllers === undefined ? pageStatus : `${pageStatus} · ${controllers} controller${controllers === 1 ? '' : 's'}`;
  tray.setToolTip(`YouTubeTV — ${status}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: status, enabled: false },
    { label: 'Show', click: () => show(true) },
    { label: 'Hide', click: () => { playback.userHidden(); hide(); } },
    { type: 'separator' },
    { label: 'Play / Pause', click: () => send({ type: 'toggle' }) },
    { label: 'Next', click: () => send({ type: 'next' }) },
    { label: 'Previous', click: () => send({ type: 'previous' }) },
    { type: 'separator' },
    { label: 'Settings…', click: openSettings },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

function trustedPage(event: Electron.IpcMainEvent): boolean {
  if (!window || event.sender !== window.webContents || event.senderFrame !== event.sender.mainFrame) return false;
  try { const url = new URL(event.senderFrame.url); return url.origin === 'https://www.youtube.com' && url.pathname.startsWith('/tv'); }
  catch { return false; }
}
function trustedSettings(event: Electron.IpcMainInvokeEvent): void {
  if (!settingsWindow || event.sender !== settingsWindow.webContents || event.senderFrame !== event.sender.mainFrame
    || event.senderFrame?.url !== 'ytv://app/settings.html') throw new Error('Settings request denied');
}

async function configureTv(): Promise<void> {
  tv?.stop(); tv = undefined;
  let backend: TvBackend | undefined;
  if (config.tv.enabled) backend = config.tv.backend === 'dbus'
    ? new DbusTvBackend(config.tv.dbus)
    : new HomeAssistantTvBackend({ ...config.tv.homeAssistant,
      selectorEntity: config.tv.homeAssistant.selectorEntity || undefined, onError: error => report(error.message) });
  tv = new TvAutomation({
    enabled: config.tv.enabled, backend, idleSeconds: config.tv.idleSeconds,
    desktop: /KDE/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') ? 'kde' : 'wayland',
    onPause: reason => { if (reason === 'explicit-off' || config.tv.pauseOnStandby) pause(); }, onDiagnostic: report,
  });
  tv.start();
  tv.setPlaying(blocker !== undefined);
}

async function configureDial(): Promise<void> {
  await dial?.stop();
  dial = new DialServer({
    ...config.receiver, interfaceName: config.receiver.interfaceName || undefined,
    getState: () => ready ? 'running' : 'stopped',
    async onLaunch(parameters) {
      if (!ready) throw new Error('Receiver is still connecting');
      send({ type: 'pair', parameters: parameters.toString() });
    },
    onError: error => report(`Discovery: ${error.message}`),
  });
  await dial.start();
}

async function setAutostart(enabled: boolean): Promise<void> {
  const directory = join(app.getPath('appData'), 'autostart');
  const filename = join(directory, 'youtube-tv.desktop');
  if (!enabled) { await rm(filename, { force: true }); return; }
  await mkdir(directory, { recursive: true });
  // Installed executable name is stable for RPM and DEB; desktop entries use no shell.
  await writeFile(filename, '[Desktop Entry]\nType=Application\nName=YouTubeTV\nExec=youtube-tv --background\nIcon=youtube-tv\nTerminal=false\nStartupNotify=false\n', { mode: 0o600 });
}

function safeBounds(): { x: number; y: number; width: number; height: number } {
  const displays = screen.getAllDisplays();
  const preferred = displays.find(value => value.id === config.window.displayId);
  const display = preferred ?? screen.getPrimaryDisplay();
  const area = display.workArea;
  const saved = config.window.bounds;
  if (saved && (preferred ? intersects(saved, preferred.workArea) : displays.some(value => intersects(saved, value.workArea)))) return saved;
  const width = Math.min(1280, area.width), height = Math.min(720, area.height);
  return { x: area.x + Math.floor((area.width - width) / 2), y: area.y + Math.floor((area.height - height) / 2), width, height };
}
function intersects(a: Electron.Rectangle, b: Electron.Rectangle): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function createWindow(): void {
  window = new BrowserWindow({
    ...safeBounds(), show: false, title: 'YouTubeTV', backgroundColor: '#101010', autoHideMenuBar: true,
    icon: join(ASSETS, 'icon.png'),
    webPreferences: { preload: join(ASSETS, 'preload.cjs'), nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
  });
  window.webContents.setWindowOpenHandler(({ url }) => ({ action: allowedNavigation(url) ? 'allow' : 'deny',
    overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } } }));
  window.webContents.on('will-navigate', (event, url) => { if (!allowedNavigation(url)) event.preventDefault(); });
  window.on('close', event => { if (!quitting) { event.preventDefault(); playback.userHidden(); hide(); } });
  window.on('minimize', () => playback.userHidden());
  const rememberBounds = () => {
    clearTimeout(boundsSave);
    boundsSave = setTimeout(() => {
      if (applyingSettings || !window || !window.isVisible() || window.isFullScreen() || window.isMinimized()) return;
      config.window.bounds = window.getBounds();
      config.window.displayId = screen.getDisplayMatching(config.window.bounds).id;
      attempt(() => store.save(config));
    }, 500);
  };
  window.on('move', rememberBounds); window.on('resize', rememberBounds);
  screen.on('display-removed', () => {
    if (window && !screen.getAllDisplays().some(value => intersects(window!.getBounds(), value.workArea))) window.setBounds(safeBounds());
  });
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { event.preventDefault(); window?.setFullScreen(!window.isFullScreen()); }
    if (input.control && input.key === ',') { event.preventDefault(); openSettings(); }
    if (input.control && input.key.toLowerCase() === 'q') { event.preventDefault(); app.quit(); }
  });
  window.webContents.on('dom-ready', () => attempt(async () => {
    const url = new URL(window!.webContents.getURL());
    if (url.origin !== 'https://www.youtube.com' || !url.pathname.startsWith('/tv')) return;
    await window!.webContents.executeJavaScript(await readFile(join(ASSETS, 'page.js'), 'utf8'));
  }));
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (!mainFrame || inPlace) return;
    ready = false; controllers = undefined; pageStatus = 'Connecting'; playback.stop(); refreshTray();
  });
  window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) { ready = false; controllers = undefined; playback.stop(); pageStatus = 'Offline — reconnecting'; refreshTray(); scheduleReconnect(); }
  });
  window.webContents.on('render-process-gone', () => {
    ready = false; playback.observe({ phase: 'idle' }); report('Receiver page stopped; reconnecting'); scheduleReconnect();
  });
}

function allowedNavigation(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' && ['www.youtube.com', 'youtube.com', 'accounts.google.com', 'consent.youtube.com', 'consent.google.com'].includes(url.hostname))
      || value === 'ytv://app/offline.html';
  } catch { return false; }
}
async function connectPage(): Promise<void> {
  if (connecting || quitting || !window) return;
  connecting = true;
  try { await window.loadURL('https://www.youtube.com/tv', { userAgent: USER_AGENT }); }
  catch { scheduleReconnect(); }
  finally { connecting = false; }
}
function scheduleReconnect(): void {
  if (quitting || reconnect) return;
  reconnect = setTimeout(() => { reconnect = undefined; attempt(connectPage); }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
}

function openSettings(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) { settingsWindow.show(); settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({ width: 780, height: 850, minWidth: 540, minHeight: 400,
    title: 'YouTubeTV Settings', autoHideMenuBar: true, icon: join(ASSETS, 'icon.png'),
    webPreferences: { preload: join(ASSETS, 'settings-preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true } });
  settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  settingsWindow.webContents.on('will-navigate', event => event.preventDefault());
  settingsWindow.on('closed', () => { settingsWindow = undefined; });
  attempt(async () => settingsWindow?.loadURL('ytv://app/settings.html'));
}

function registerIpc(): void {
  ipcMain.on('page-event', (event, raw) => {
    if (!trustedPage(event)) return;
    const value = parsePageEvent(raw);
    if (!value) return;
    switch (value.type) {
      case 'ready':
        ready = value.protocol !== 'unsupported'; reconnectDelay = 2000; clearTimeout(reconnect); reconnect = undefined;
        pageStatus = value.protocol === 'qualified' ? 'Ready' : value.protocol === 'observing' ? 'Ready — multi-phone validation pending' : 'YouTube compatibility update needed';
        if (audio.current) send({ type: 'system-volume', volume: audio.current.volume, muted: audio.current.muted });
        refreshTray(); break;
      case 'playback': playback.observe(value); break;
      case 'controllers': controllers = value.known ? value.count : undefined; refreshTray(); break;
      case 'final-disconnect': pause(); break;
      case 'diagnostic': report(value.code); break;
      case 'volume':
        attempt(async () => {
          if (value.percent !== undefined) await audio.setVolume(value.percent);
          else if (value.delta !== undefined) await audio.adjustVolume(value.delta);
          if (value.muted !== undefined) await audio.setMute(value.muted);
        }); break;
    }
  });
  ipcMain.handle('settings-load', async event => {
    trustedSettings(event);
    let audioOutputs: { name: string; description: string }[] = [];
    try {
      const sinks: unknown = JSON.parse(await nativeCommands.run('pactl', ['--format=json', 'list', 'sinks']));
      if (Array.isArray(sinks)) audioOutputs = sinks.filter(item => typeof item?.name === 'string' && typeof item?.description === 'string')
        .map(item => ({ name: item.name, description: item.description }));
      await audio.read();
    } catch (error) { report(errorMessage(error)); }
    return { config, diagnostics: [...diagnostics], audioOutputs, audio: audio.current,
      displays: screen.getAllDisplays().map(value => ({ id: value.id, label: value.label || `${value.size.width} × ${value.size.height}` })) };
  });
  ipcMain.handle('settings-save', async (event, value: unknown) => {
    trustedSettings(event);
    if (applyingSettings) return { ok: false, error: 'A settings update is already in progress' };
    applyingSettings = true;
    clearTimeout(boundsSave);
    const previous = config;
    let discoveryTouched = false, tvTouched = false, autostartTouched = false;
    try {
      const replacement = parseConfig(value);
      // Settings never changes receiver identity or overwrites more recent window placement.
      replacement.receiver.uuid = config.receiver.uuid;
      replacement.window.bounds = config.window.bounds;
      replacement.audio.outputSink = config.audio.outputSink;
      if (replacement.tv.enabled) {
        if (replacement.tv.backend === 'dbus') new DbusTvBackend(replacement.tv.dbus);
        else new HomeAssistantTvBackend({ ...replacement.tv.homeAssistant, selectorEntity: replacement.tv.homeAssistant.selectorEntity || undefined });
      }
      const restartRequired = replacement.window.backend !== activeWindowBackend;
      const discoveryChanged = JSON.stringify(replacement.receiver) !== JSON.stringify(config.receiver);
      const tvChanged = JSON.stringify(replacement.tv) !== JSON.stringify(config.tv);
      config = replacement;
      if (discoveryChanged) { discoveryTouched = true; await configureDial(); }
      if (tvChanged) { tvTouched = true; await configureTv(); }
      autostartTouched = true; await setAutostart(replacement.autostart);
      await store.save(replacement);
      playback.setHideOnPause(config.window.hideOnPause);
      if (config.window.displayId !== previous.window.displayId && window) window.setBounds(safeBounds());
      return { ok: true, restartRequired };
    } catch (error) {
      config = previous;
      const restore: Promise<unknown>[] = [];
      if (discoveryTouched) restore.push(configureDial());
      if (tvTouched) restore.push(configureTv());
      if (autostartTouched) restore.push(setAutostart(previous.autostart));
      for (const result of await Promise.allSettled(restore)) if (result.status === 'rejected') report(`Settings recovery: ${errorMessage(result.reason)}`);
      return { ok: false, error: errorMessage(error) };
    } finally { applyingSettings = false; }
  });
  ipcMain.handle('settings-command', async (event, command: unknown) => {
    trustedSettings(event);
    if (command === 'show') show(true);
    else if (command === 'play') send({ type: 'play' });
    else if (command === 'pause') pause();
    else if (command === 'tv-on') await tv?.deliberateOn();
    else if (command === 'tv-off') await tv?.explicitOff();
    else throw new Error('Unknown settings action');
  });
  ipcMain.handle('settings-volume', async (event, percent: unknown) => {
    trustedSettings(event); if (typeof percent !== 'number' || !Number.isFinite(percent)) throw new Error('Invalid volume');
    return audio.setVolume(percent);
  });
  ipcMain.handle('settings-mute', async (event, muted: unknown) => {
    trustedSettings(event); if (typeof muted !== 'boolean') throw new Error('Invalid mute state'); return audio.setMute(muted);
  });
  ipcMain.handle('settings-output', async (event, sink: unknown) => {
    trustedSettings(event);
    if (typeof sink !== 'string') throw new Error('Invalid audio output');
    if (applyingSettings) throw new Error('A settings update is already in progress');
    applyingSettings = true;
    const previous = config.audio.outputSink;
    try {
      const selected = sink || null;
      const replacement = parseConfig({ ...config, audio: { outputSink: selected } });
      const state = await audio.selectSink(selected);
      await store.save(replacement);
      config = replacement;
      return state;
    } catch (error) {
      await audio.selectSink(previous).catch(() => {});
      throw error;
    } finally { applyingSettings = false; }
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, arguments_) => {
    if (arguments_.includes('--settings')) openSettings();
    else if (!arguments_.includes('--background')) show(true);
  });
  app.on('window-all-closed', () => {});
  app.on('before-quit', event => {
    if (stopped) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearTimeout(reconnect); clearTimeout(boundsSave);
    playback.stop(); tv?.stop(); audio?.stop();
    void Promise.all([dial?.stop(), control?.stop()]).catch(error => report(errorMessage(error))).finally(() => {
      // Explicit Quit must not wait for a remote page's unload dialog/handler.
      // Close-to-tray is handled separately while quitting is false.
      stopped = true;
      for (const view of BrowserWindow.getAllWindows()) view.destroy();
      tray?.destroy(); app.quit();
    });
  });
  void app.whenReady().then(async () => {
    if (invalidConfig) {
      dialog.showErrorBox('YouTubeTV configuration needs attention', `${invalidConfig}\n\n${CONFIG_PATH}\nThe existing file has been kept.`);
      app.quit(); return;
    }
    if (newConfig) await store.save(config);
    protocol.handle('ytv', async request => {
      const url = new URL(request.url);
      const filenames = new Set(['settings.html', 'settings.css', 'settings-ui.js', 'icon.png']);
      const filename = url.pathname.slice(1);
      if (url.hostname !== 'app' || !filenames.has(filename)) return new Response('Not found', { status: 404 });
      const mime: Record<string, string> = { html: 'text/html', css: 'text/css', js: 'text/javascript', png: 'image/png' };
      return new Response(await readFile(join(ASSETS, filename)), { headers: { 'Content-Type': mime[filename.split('.').at(-1)!] } });
    });
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(webContents === window?.webContents && permission === 'fullscreen');
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => webContents === window?.webContents && permission === 'fullscreen');
    Menu.setApplicationMenu(null);
    createWindow();
    const icon = nativeImage.createFromPath(join(ASSETS, 'icon.png')).resize({ width: 24, height: 24 });
    tray = new Tray(icon);
    tray.on('click', () => { if (window?.isVisible()) { playback.userHidden(); hide(); } else show(true); });
    audio = new SystemAudio({ applicationId: audioApplicationId, outputSink: config.audio.outputSink,
      onError: error => report(error.message), onChange: state => send({ type: 'system-volume', volume: state.volume, muted: state.muted }) });
    registerIpc(); refreshTray();
    await setAutostart(config.autostart);
    await audio.start();
    await configureTv();
    await configureDial();
    control = new ControlServer(async action => {
      if ((action === 'tv-on' || action === 'tv-off') && !config.tv.enabled) return { ok: false, error: 'TV integration is disabled' };
      if (action === 'show') show(true);
      else if (action === 'hide') { playback.userHidden(); hide(); }
      else if (action === 'play') send({ type: 'play' });
      else if (action === 'pause') pause();
      else if (action === 'tv-on') await tv?.deliberateOn();
      else if (action === 'tv-off') await tv?.explicitOff();
      else if (action === 'quit') setTimeout(() => app.quit(), 100);
      return { ok: true, ready };
    });
    await control.start();
    attempt(connectPage);
    if (!process.argv.includes('--background')) show(true);
    if (process.argv.includes('--settings')) openSettings();
  }).catch(error => { report(errorMessage(error)); dialog.showErrorBox('YouTubeTV could not start', errorMessage(error)); app.quit(); });
}
