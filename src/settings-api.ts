/** Version 1 settings exchanged with the trusted native Settings commands. */
export interface AppConfig {
  version: 1;
  receiver: { name: string; uuid: string; port: number; interfaceName: string };
  autostart: boolean;
  audio: { outputSink: string | null };
  window: {
    showOnPlay: boolean;
    fullscreenOnPlay: boolean;
    focusOnPlay: boolean;
    hideOnPause: boolean;
    backend: "auto" | "wayland" | "x11";
    displayId?: number;
    bounds?: { x: number; y: number; width: number; height: number };
  };
  tv: {
    enabled: boolean;
    backend: "dbus" | "home-assistant" | "command";
    wakeOnPlay: boolean;
    command: { argv: string[] };
    dbus: {
      bus: "system" | "session";
      service: string;
      path: string;
      interface: string;
      sshHost?: string;
      onMethod?: string;
      offMethod?: string;
      statusMethod?: string;
    };
    homeAssistant: {
      url: string;
      tokenFile: string;
      powerScriptEntity: string;
      statusEntity: string;
      onValues: string[];
      standbyValues: string[];
    };
  };
}

export interface SettingsSnapshot {
  config: AppConfig;
  displays: Array<{ id: number; label: string }>;
  audioOutputs: Array<{ name: string; description: string }>;
  audio: { sink: string; description: string; volume: number; muted: boolean } | null;
  tvStatus?: "on" | "standby" | "unknown";
}
export interface SettingsSaveResult { ok: boolean; error?: string; restartRequired?: boolean }
export type SettingsCommand = "show" | "play" | "pause" | "tv-on" | "tv-off";
export interface SettingsApi {
  load(): Promise<SettingsSnapshot>;
  save(config: AppConfig): Promise<SettingsSaveResult>;
  command(command: SettingsCommand): Promise<unknown>;
  volume(percent: number): Promise<unknown>;
  mute(muted: boolean): Promise<unknown>;
  selectOutput(name: string): Promise<unknown>;
}

declare global {
  interface Window { settings?: SettingsApi }
}
