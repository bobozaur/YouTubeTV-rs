import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DbusTvConfig, HomeAssistantTvConfig } from './platform/tv';

export interface AppConfig {
  version: 1;
  receiver: { name: string; uuid: string; port: number; interfaceName: string };
  autostart: boolean;
  audio: { outputSink: string | null };
  window: { showOnPlay: boolean; fullscreenOnPlay: boolean; focusOnPlay: boolean; hideOnPause: boolean;
    backend: 'auto' | 'wayland' | 'x11'; displayId?: number;
    bounds?: { x: number; y: number; width: number; height: number } };
  tv: { enabled: boolean; backend: 'dbus' | 'home-assistant'; idleSeconds: number;
    wakeOnPlay: boolean; pauseOnStandby: boolean;
    dbus: DbusTvConfig; homeAssistant: HomeAssistantTvConfig };
}

export function defaultConfig(): AppConfig {
  return {
    version: 1,
    receiver: { name: `YouTubeTV on ${hostname()}`, uuid: randomUUID(), port: 0, interfaceName: '' },
    autostart: false,
    audio: { outputSink: null },
    window: { showOnPlay: true, fullscreenOnPlay: true, focusOnPlay: true, hideOnPause: true, backend: 'auto' },
    tv: {
      enabled: false, backend: 'dbus', idleSeconds: 300, wakeOnPlay: true, pauseOnStandby: true,
      dbus: { service: 'com.home.HdmiCec', path: '/com/home/HdmiCec/Tv', interface: 'com.home.HdmiCec.Power', bus: 'system' },
      homeAssistant: { url: '', tokenFile: '', powerScriptEntity: '', statusEntity: '', selectorEntity: '',
        intentEventType: 'youtube_tv_power_request', onValues: ['on', 'On (responding)'], standbyValues: ['off', 'Off (confirmed)'] },
    },
  };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, max = 512): string {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label} is invalid`);
  return value;
}
function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be true or false`);
  return value;
}
function number(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label} is out of range`);
  return value;
}
function choice<const T extends string>(value: unknown, label: string, values: readonly T[]): T {
  if (!values.includes(value as T)) throw new Error(`${label} is invalid`);
  return value as T;
}

/** Reconstruct validated fields; untrusted JSON never becomes native command arguments wholesale. */
export function parseConfig(value: unknown): AppConfig {
  const raw = object(value, 'Configuration');
  if (raw.version !== 1) throw new Error('Unsupported configuration version');
  const receiver = object(raw.receiver, 'Receiver');
  const audio = object(raw.audio ?? {}, 'Audio');
  const window = object(raw.window, 'Window');
  const tv = object(raw.tv, 'TV');
  const dbus = object(tv.dbus, 'D-Bus');
  const ha = object(tv.homeAssistant, 'Home Assistant');
  const config: AppConfig = {
    version: 1,
    receiver: {
      name: text(receiver.name, 'Receiver name', 100), uuid: text(receiver.uuid, 'Receiver identity', 36),
      port: number(receiver.port, 'Discovery HTTP port', 0, 65535), interfaceName: text(receiver.interfaceName, 'Network interface', 64),
    },
    autostart: boolean(raw.autostart, 'Autostart'),
    audio: { outputSink: audio.outputSink == null ? null : text(audio.outputSink, 'Audio output') },
    window: {
      showOnPlay: boolean(window.showOnPlay, 'Show on play'), fullscreenOnPlay: boolean(window.fullscreenOnPlay, 'Fullscreen'),
      focusOnPlay: boolean(window.focusOnPlay, 'Focus on play'), hideOnPause: boolean(window.hideOnPause, 'Hide on pause'),
      backend: choice(window.backend, 'Window backend', ['auto', 'wayland', 'x11']),
    },
    tv: {
      enabled: boolean(tv.enabled, 'TV integration'), backend: choice(tv.backend, 'TV backend', ['dbus', 'home-assistant']),
      idleSeconds: number(tv.idleSeconds, 'TV idle timeout', 30, 86400),
      wakeOnPlay: boolean(tv.wakeOnPlay, 'TV wake on play'), pauseOnStandby: boolean(tv.pauseOnStandby, 'Pause on standby'),
      dbus: {
        service: text(dbus.service, 'D-Bus service'), path: text(dbus.path, 'D-Bus object'), interface: text(dbus.interface, 'D-Bus interface'),
        bus: choice(dbus.bus, 'D-Bus bus', ['system', 'session']),
        ...(dbus.onMethod === undefined ? {} : { onMethod: text(dbus.onMethod, 'D-Bus On method') }),
        ...(dbus.offMethod === undefined ? {} : { offMethod: text(dbus.offMethod, 'D-Bus Off method') }),
        ...(dbus.statusMethod === undefined ? {} : { statusMethod: text(dbus.statusMethod, 'D-Bus status method') }),
      },
      homeAssistant: {
        url: text(ha.url, 'Home Assistant URL', 2048), tokenFile: text(ha.tokenFile, 'Credential file', 4096),
        powerScriptEntity: text(ha.powerScriptEntity, 'TV power script'), statusEntity: text(ha.statusEntity, 'TV status entity'),
        selectorEntity: text(ha.selectorEntity ?? '', 'TV selector'),
        intentEventType: text(ha.intentEventType ?? 'youtube_tv_power_request', 'TV intent event'),
        onValues: stringArray(ha.onValues ?? ['on', 'On (responding)']), standbyValues: stringArray(ha.standbyValues ?? ['off', 'Off (confirmed)']),
      },
    },
  };
  if (!config.receiver.name.trim() || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(config.receiver.uuid)) throw new Error('Invalid receiver name or identity');
  if (config.receiver.port > 0 && config.receiver.port < 1024) throw new Error('Discovery HTTP port must be 0 or at least 1024');
  if (config.audio.outputSink !== null && (!config.audio.outputSink || /^[\s-]|\s/.test(config.audio.outputSink))) throw new Error('Invalid audio output');
  if (window.displayId !== undefined) config.window.displayId = number(window.displayId, 'Display', -2147483648, 2147483647);
  if (window.bounds !== undefined) {
    const b = object(window.bounds, 'Window bounds');
    config.window.bounds = { x: number(b.x, 'Window x', -100000, 100000), y: number(b.y, 'Window y', -100000, 100000),
      width: number(b.width, 'Window width', 320, 32768), height: number(b.height, 'Window height', 200, 32768) };
  }
  return config;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 16) throw new Error('TV state values are invalid');
  return value.map(entry => text(entry, 'TV state value', 100));
}

export class ConfigStore {
  private serial: Promise<unknown> = Promise.resolve();
  constructor(readonly path: string) {}
  async load(): Promise<AppConfig> {
    try { return parseConfig(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const config = defaultConfig();
      await this.save(config);
      return config;
    }
  }
  save(value: unknown): Promise<void> {
    const config = parseConfig(value);
    const save = this.serial.then(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      const temporary = `${this.path}.tmp`;
      await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.path);
    });
    this.serial = save.catch(() => {});
    return save;
  }
}
