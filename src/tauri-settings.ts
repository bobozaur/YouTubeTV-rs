import type { SettingsApi } from "./settings-api";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
    };
  }
}

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const tauri = window.__TAURI_INTERNALS__;
  if (!tauri) throw new Error("Settings require the YouTubeTV application.");
  try {
    return await tauri.invoke<T>(command, args);
  } catch (error) {
    throw typeof error === "string" ? new Error(error) : error;
  }
}

export const tauriSettings: SettingsApi = {
  load: () => invoke("settings_load"),
  save: config => invoke("settings_save", { config }),
  command: command => invoke("settings_command", { command }),
  volume: percent => invoke("settings_volume", { percent }),
  mute: muted => invoke("settings_mute", { muted }),
  selectOutput: sink => invoke("settings_output", { sink }),
};
