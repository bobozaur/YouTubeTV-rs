import { contextBridge, ipcRenderer } from "electron";
import type { AppConfig } from "./config";
import type { AudioState } from "./platform/audio";

export interface SettingsSnapshot {
  config: AppConfig;
  diagnostics: string[];
  displays: Array<{ id: number; label: string }>;
  audioOutputs: Array<{ name: string; description: string }>;
  audio: AudioState | null;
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

const settings: SettingsApi = {
  load: () => ipcRenderer.invoke("settings-load"),
  save: config => ipcRenderer.invoke("settings-save", config),
  command: command => ipcRenderer.invoke("settings-command", command),
  volume: percent => ipcRenderer.invoke("settings-volume", percent),
  mute: muted => ipcRenderer.invoke("settings-mute", muted),
  selectOutput: name => ipcRenderer.invoke("settings-output", name),
};
contextBridge.exposeInMainWorld("settings", settings);

declare global {
  interface Window { settings: SettingsApi }
}
