export interface Preferences {
  autostart: boolean;
  showOnPlay: boolean;
}

export interface SettingsSnapshot {
  preferences: Preferences;
  audio: { volume: number; muted: boolean } | null;
}

export type SettingsCommand = "show" | "play" | "pause";

export interface SettingsApi {
  load(): Promise<SettingsSnapshot>;
  save(preferences: Preferences): Promise<void>;
  command(command: SettingsCommand): Promise<void>;
  volume(percent: number): Promise<unknown>;
  mute(muted: boolean): Promise<unknown>;
}
