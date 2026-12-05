import type { AppConfig, SettingsCommand, SettingsSnapshot } from "./settings-api";
import { tauriSettings } from "./tauri-settings";

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error(`Missing settings element: ${id}`);
  return value as T;
}
const input = (id: string) => element<HTMLInputElement>(id);
const select = (id: string) => element<HTMLSelectElement>(id);
const form = element<HTMLFormElement>("settings-form");
const feedback = element<HTMLParagraphElement>("feedback");
const settings = window.settings = tauriSettings;
let baseConfig: AppConfig | undefined;
let latest: SettingsSnapshot | undefined;
let dirty = false;
let busy = false;

function message(text: string, error = false): void {
  feedback.textContent = text;
  feedback.classList.toggle("error", error);
  feedback.setAttribute("role", error ? "alert" : "status");
}
function markDirty(value: boolean): void {
  dirty = value;
  element("dirty-state").textContent = value ? "Unsaved changes" : "No unsaved changes";
}
function toggleFields(container: HTMLElement, disabled: boolean): void {
  for (const field of container.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) field.disabled = disabled;
}
function availability(): void {
  for (const field of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button"))
    field.disabled = busy || !baseConfig;
  const enabled = input("tv-enabled").checked;
  const backend = select("tv-backend").value;
  const dbus = backend === "dbus";
  element("tv-options").hidden = !enabled;
  element("tv-dbus").hidden = !dbus;
  element("tv-home-assistant").hidden = backend !== "home-assistant";
  element("tv-command").hidden = backend !== "command";
  toggleFields(element("tv-options"), busy || !baseConfig || !enabled);
  toggleFields(element("tv-dbus"), busy || !baseConfig || !enabled || !dbus);
  toggleFields(element("tv-home-assistant"), busy || !baseConfig || !enabled || backend !== "home-assistant");
  toggleFields(element("tv-command"), busy || !baseConfig || !enabled || backend !== "command");
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-command]")) {
    const tvCommand = button.dataset["command"]?.startsWith("tv-");
    button.disabled = busy || !baseConfig || !!(tvCommand && !latest?.config.tv.enabled);
  }
  const audioUnavailable = busy || !latest?.audio;
  input("audio-volume").disabled = audioUnavailable;
  input("audio-muted").disabled = audioUnavailable;
  select("audio-output").disabled = busy || !latest?.audioOutputs.length;
  element<HTMLButtonElement>("refresh").disabled = busy;
  form.setAttribute("aria-busy", String(busy));
}
function setBusy(value: boolean): void { busy = value; availability(); }
async function action(operation: () => Promise<void>): Promise<void> {
  if (busy) return;
  setBusy(true);
  try { await operation(); }
  catch (error) { message(error instanceof Error ? error.message : "The operation failed. Refresh and try again.", true); }
  finally { setBusy(false); }
}

function option(value: string, label: string): HTMLOptionElement {
  const item = document.createElement("option"); item.value = value; item.textContent = label; return item;
}
function displayChoices(snapshot: SettingsSnapshot, selected: string): void {
  const field = select("window-display");
  field.replaceChildren(option("", "Automatic"));
  for (const display of snapshot.displays) field.append(option(String(display.id), display.label));
  if (selected && !snapshot.displays.some(display => String(display.id) === selected))
    field.append(option(selected, `Unavailable display (${selected})`));
  field.value = selected;
}
function audioView(snapshot: SettingsSnapshot): void {
  const output = select("audio-output"), audio = snapshot.audio;
  const description = audio?.description ?? "currently unavailable";
  const requested = snapshot.config.audio.outputSink;
  output.replaceChildren(option("", requested === null ? `Follow system default — ${description}` : "Follow system default"));
  for (const sink of snapshot.audioOutputs) output.append(option(sink.name, sink.description || sink.name));
  const missing = requested !== null && !snapshot.audioOutputs.some(sink => sink.name === requested);
  if (missing) output.append(option(requested, `Unavailable — ${requested} (using system default)`));
  output.value = requested ?? "";
  input("audio-volume").value = String(Math.max(0, Math.min(100, audio?.volume ?? 0)));
  element("audio-volume-value").textContent = audio ? `${audio.volume}%` : "Unavailable";
  input("audio-volume").setAttribute("aria-valuetext", audio ? `${audio.volume} percent` : "Unavailable");
  input("audio-muted").checked = audio?.muted ?? false;
  element("audio-note").textContent = audio
    ? `${missing ? "Selected output is disconnected; using the system default until it returns. " : ""}Volume and mute change the physical output, including other applications using it.`
    : "System audio is unavailable. Playback remains usable; refresh after reconnecting an output.";
}
function renderForm(config: AppConfig, snapshot: SettingsSnapshot): void {
  input("receiver-name").value = config.receiver.name;
  input("receiver-interface").value = config.receiver.interfaceName;
  input("receiver-port").value = String(config.receiver.port);
  input("autostart").checked = config.autostart;
  input("show-on-play").checked = config.window.showOnPlay;
  input("fullscreen-on-play").checked = config.window.fullscreenOnPlay;
  input("focus-on-play").checked = config.window.focusOnPlay;
  input("hide-on-pause").checked = config.window.hideOnPause;
  select("window-backend").value = config.window.backend;
  displayChoices(snapshot, config.window.displayId === undefined ? "" : String(config.window.displayId));
  input("tv-enabled").checked = config.tv.enabled;
  select("tv-backend").value = config.tv.backend;
  input("tv-wake-on-play").checked = config.tv.wakeOnPlay;
  input("tv-command-argv").value = JSON.stringify(config.tv.command.argv);
  const dbus = config.tv.dbus;
  select("dbus-bus").value = dbus.bus ?? "system";
  input("dbus-ssh-host").value = dbus.sshHost ?? "";
  input("dbus-service").value = dbus.service;
  input("dbus-path").value = dbus.path;
  input("dbus-interface").value = dbus.interface;
  input("dbus-on-method").value = dbus.onMethod ?? "";
  input("dbus-off-method").value = dbus.offMethod ?? "";
  input("dbus-status-method").value = dbus.statusMethod ?? "";
  const ha = config.tv.homeAssistant;
  input("ha-url").value = ha.url;
  input("ha-token-file").value = ha.tokenFile;
  input("ha-power-script").value = ha.powerScriptEntity;
  input("ha-status-entity").value = ha.statusEntity;
}

/** Clone the latest snapshot so identity, window bounds and unedited state maps survive. */
function editedConfig(): AppConfig {
  if (!baseConfig) throw new Error("Settings have not loaded yet.");
  const config = structuredClone(baseConfig);
  config.receiver.name = input("receiver-name").value.trim();
  config.receiver.interfaceName = input("receiver-interface").value.trim();
  config.receiver.port = input("receiver-port").valueAsNumber;
  config.autostart = input("autostart").checked;
  config.window.showOnPlay = input("show-on-play").checked;
  config.window.fullscreenOnPlay = input("fullscreen-on-play").checked;
  config.window.focusOnPlay = input("focus-on-play").checked;
  config.window.hideOnPause = input("hide-on-pause").checked;
  config.window.backend = select("window-backend").value as AppConfig["window"]["backend"];
  const display = select("window-display").value;
  if (display) config.window.displayId = Number(display); else delete config.window.displayId;
  config.tv.enabled = input("tv-enabled").checked;
  config.tv.backend = select("tv-backend").value as AppConfig["tv"]["backend"];
  config.tv.wakeOnPlay = input("tv-wake-on-play").checked;
  try { config.tv.command.argv = JSON.parse(input("tv-command-argv").value); }
  catch { throw new Error("TV command must be a JSON argument list."); }
  config.tv.dbus.bus = select("dbus-bus").value as "system" | "session";
  const sshHost = input("dbus-ssh-host").value.trim();
  if (sshHost) config.tv.dbus.sshHost = sshHost; else delete config.tv.dbus.sshHost;
  config.tv.dbus.service = input("dbus-service").value.trim();
  config.tv.dbus.path = input("dbus-path").value.trim();
  config.tv.dbus.interface = input("dbus-interface").value.trim();
  const methods = [["dbus-on-method", "onMethod"], ["dbus-off-method", "offMethod"], ["dbus-status-method", "statusMethod"]] as const;
  for (const [id, property] of methods) {
    const value = input(id).value.trim();
    if (value) config.tv.dbus[property] = value; else delete config.tv.dbus[property];
  }
  config.tv.homeAssistant.url = input("ha-url").value.trim();
  config.tv.homeAssistant.tokenFile = input("ha-token-file").value.trim();
  config.tv.homeAssistant.powerScriptEntity = input("ha-power-script").value.trim();
  config.tv.homeAssistant.statusEntity = input("ha-status-entity").value.trim();
  return config;
}

async function refresh(replaceForm: boolean): Promise<void> {
  const snapshot = await settings.load();
  latest = snapshot;
  // The live window can move while Settings is open; retain its latest saved bounds.
  baseConfig = structuredClone(snapshot.config);
  if (replaceForm) { renderForm(snapshot.config, snapshot); markDirty(false); }
  else displayChoices(snapshot, select("window-display").value);
  audioView(snapshot);
  const power = element("tv-power-status");
  const states = { on: "On", standby: "Standby", unknown: "Unknown" };
  power.hidden = !snapshot.tvStatus;
  power.textContent = snapshot.tvStatus ? `Observed power: ${states[snapshot.tvStatus]}` : "";
}

form.addEventListener("input", () => { markDirty(true); availability(); });
form.addEventListener("change", () => { markDirty(true); availability(); });
form.addEventListener("submit", event => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  void action(async () => {
    const result = await settings.save(editedConfig());
    if (!result.ok) throw new Error(result.error ?? "Settings could not be saved.");
    await refresh(true);
    message(result.restartRequired ? "Saved. Restart YouTubeTV to apply the changes that require a restart." : "Settings saved.");
  });
});
element("refresh").addEventListener("click", () => { void action(async () => {
  await refresh(!dirty); message(dirty ? "Status refreshed. Your unsaved changes are still here." : "Settings and status refreshed.");
}); });
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-command]")) {
  button.addEventListener("click", () => { void action(async () => {
    const command = button.dataset["command"] as SettingsCommand;
    await settings.command(command); await refresh(false);
    message(command.startsWith("tv-") ? "TV request sent." : "Playback command sent.");
  }); });
}
input("audio-volume").addEventListener("input", () => {
  const value = input("audio-volume").value;
  element("audio-volume-value").textContent = `${value}%`;
  input("audio-volume").setAttribute("aria-valuetext", `${value} percent`);
});
input("audio-volume").addEventListener("change", () => { void action(async () => {
  await settings.volume(input("audio-volume").valueAsNumber); await refresh(false); message("System volume updated.");
}); });
input("audio-muted").addEventListener("change", () => { void action(async () => {
  await settings.mute(input("audio-muted").checked); await refresh(false); message("System mute updated.");
}); });
select("audio-output").addEventListener("change", () => { void action(async () => {
  const name = select("audio-output").value;
  await settings.selectOutput(name);
  await refresh(false); message(name ? "Receiver output updated." : "Following the system default output.");
}); });

void action(async () => { await refresh(true); message("Settings loaded."); });
