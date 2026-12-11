import type { SettingsCommand, SettingsSnapshot } from "./settings-api";
import { tauriSettings as settings } from "./tauri-settings";

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing settings element: ${id}`);
  return value as T;
}

const input = (id: string) => element<HTMLInputElement>(id);
const form = element<HTMLFormElement>("settings-form");
const feedback = element<HTMLParagraphElement>("feedback");
const buttons = document.querySelectorAll<HTMLButtonElement>("[data-command]");
let latest: SettingsSnapshot | undefined;
let busy = false;

function message(text: string, error = false): void {
  feedback.textContent = text;
  feedback.classList.toggle("error", error);
  feedback.setAttribute("role", error ? "alert" : "status");
}

function availability(): void {
  const disabled = busy || !latest;
  input("autostart").disabled = disabled;
  input("show-on-play").disabled = disabled;
  const unchanged = input("autostart").checked === latest?.preferences.autostart
    && input("show-on-play").checked === latest?.preferences.showOnPlay;
  element<HTMLButtonElement>("save").disabled = disabled || unchanged;
  for (const button of buttons) button.disabled = disabled;
  input("audio-volume").disabled = busy || !latest?.audio;
  input("audio-muted").disabled = busy || !latest?.audio;
  element<HTMLButtonElement>("refresh").disabled = busy;
}

async function action(operation: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  availability();
  try { await operation(); }
  catch (error) { message(error instanceof Error ? error.message : "The operation failed.", true); }
  finally { busy = false; availability(); }
}

function volumeLabel(value: number | undefined): void {
  element("audio-volume-value").textContent = value === undefined ? "Unavailable" : `${value}%`;
  input("audio-volume").setAttribute("aria-valuetext", value === undefined ? "Unavailable" : `${value} percent`);
}

async function refresh(replacePreferences = false): Promise<void> {
  latest = await settings.load();
  if (replacePreferences) {
    input("autostart").checked = latest.preferences.autostart;
    input("show-on-play").checked = latest.preferences.showOnPlay;
  }
  const audio = latest.audio;
  input("audio-volume").value = String(Math.max(0, Math.min(100, audio?.volume ?? 0)));
  volumeLabel(audio?.volume);
  input("audio-muted").checked = audio?.muted ?? false;
  element("audio-note").textContent = audio
    ? "Choose your audio output in Linux Sound settings."
    : "System audio is unavailable.";
}

form.addEventListener("input", availability);
form.addEventListener("submit", event => {
  event.preventDefault();
  void action(async () => {
    await settings.save({
      autostart: input("autostart").checked,
      showOnPlay: input("show-on-play").checked,
    });
    await refresh(true);
    message("Settings saved.");
  });
});
element("refresh").addEventListener("click", () => { void action(async () => {
  await refresh(!latest);
  message("Status refreshed.");
}); });
for (const button of buttons) {
  button.addEventListener("click", () => { void action(async () => {
    const command = button.dataset["command"] as SettingsCommand;
    await settings.command(command);
    message("Playback command sent.");
  }); });
}
input("audio-volume").addEventListener("input", () => volumeLabel(input("audio-volume").valueAsNumber));
input("audio-volume").addEventListener("change", () => { void action(async () => {
  await settings.volume(input("audio-volume").valueAsNumber); await refresh();
  message("System volume updated.");
}); });
input("audio-muted").addEventListener("change", () => { void action(async () => {
  await settings.mute(input("audio-muted").checked); await refresh();
  message("System mute updated.");
}); });
void action(async () => { await refresh(true); message(""); });
