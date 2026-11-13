import { execFile, spawn } from "node:child_process";

export interface RunningCommand { stop(): void }
/** Commands always receive argument arrays. Watch commands own their process group. */
export interface CommandHost {
  run(command: string, args: readonly string[]): Promise<string>;
  watch(command: string, args: readonly string[], line: (line: string) => void,
    exit: (error?: Error) => void): RunningCommand;
}

export const nativeCommands: CommandHost = {
  run(command, args) {
    return new Promise((resolve, reject) => {
      execFile(command, [...args], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C" } }, (error, stdout) => {
        // Never include command arguments or captured output in diagnostics.
        if (error) reject(new Error(`${command} failed (${String(error.code ?? "error")})`));
        else resolve(stdout);
      });
    });
  },
  watch(command, args, line, exit) {
    const child = spawn(command, [...args], { detached: true, stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C" } });
    let buffer = "", stopped = false, finished = false;
    const done = (error?: Error) => { if (!finished) { finished = true; if (!stopped) exit(error); } };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 64 * 1024) { buffer = ""; return; }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const value = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!stopped) line(value.trim());
      }
    });
    child.on("error", () => done(new Error(`${command} could not start`)));
    child.on("exit", (code, signal) => done(new Error(`${command} exited (${code ?? signal ?? "unknown"})`)));
    return { stop() {
      if (stopped) return;
      stopped = true;
      child.stdin.end();
      const pid = child.pid;
      if (!pid || finished) return;
      try { process.kill(-pid, "SIGTERM"); } catch { /* Already exited. */ }
      const timer = setTimeout(() => {
        if (!finished) { try { process.kill(-pid, "SIGKILL"); } catch { /* Already exited. */ } }
      }, 2000);
      timer.unref();
    } };
  },
};

export interface AudioState {
  readonly sink: string;
  readonly description: string;
  /** Observed system percentage can exceed 100; writes are limited to 0..100. */
  readonly volume: number;
  readonly muted: boolean;
}
export interface SystemAudioOptions {
  /** Unique application.id placed in PULSE_PROP before Chromium audio starts. */
  applicationId?: string;
  /** Null follows the OS default. Explicit selection never changes that default. */
  outputSink?: string | null;
  onChange?: (state: AudioState) => void;
  onError?: (error: Error) => void;
  commands?: CommandHost;
}

export class SystemAudio {
  private readonly commands: CommandHost;
  private value: AudioState | null = null;
  private subscription?: RunningCommand;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private active = false;
  private stopped = false;
  private requestedSink: string | null;
  private missingSelectionReported = false;
  private serial: Promise<unknown> = Promise.resolve();
  constructor(private readonly options: SystemAudioOptions = {}) {
    this.commands = options.commands ?? nativeCommands;
    this.requestedSink = options.outputSink ?? null;
    if (this.requestedSink !== null && !validSink(this.requestedSink)) throw new Error("Invalid audio output");
    if (options.applicationId !== undefined && (!options.applicationId || options.applicationId.length > 256
      || /[\x00-\x20]/.test(options.applicationId))) throw new Error("Invalid receiver audio identity");
    if (this.requestedSink !== null && !options.applicationId) throw new Error("Receiver audio identity is not configured");
  }
  get current(): AudioState | null { return this.value; }
  get selectedSink(): string | null { return this.requestedSink; }
  async start(): Promise<void> {
    if (this.active) return;
    this.active = true; this.stopped = false;
    this.subscribe();
    try { await this.read(); } catch (error) { this.report(error); }
  }
  stop(): void {
    this.active = false; this.stopped = true; this.value = null;
    this.subscription?.stop(); this.subscription = undefined;
    clearTimeout(this.refreshTimer); clearTimeout(this.reconnectTimer);
  }
  private report(error: unknown): void {
    if (this.stopped) return;
    this.options.onError?.(error instanceof Error ? error : new Error("System audio unavailable"));
  }
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(() => {
      if (this.stopped) throw new Error("System audio is stopped");
      return operation();
    }).catch(error => { this.value = null; throw error; });
    this.serial = result.catch(() => {});
    return result;
  }
  private subscribe(): void {
    this.subscription = this.commands.watch("pactl", ["subscribe"], line => {
      if (!/ on (sink-input|sink|server)(?:\s|$)/.test(line) || !this.active) return;
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => { void this.read().catch(error => this.report(error)); }, 50);
    }, error => {
      if (!this.active) return;
      this.report(error ?? new Error("Audio event subscription ended"));
      this.reconnectTimer = setTimeout(() => {
        if (!this.active) return;
        this.subscribe(); void this.read().catch(failure => this.report(failure));
      }, 2000);
    });
  }
  read(): Promise<AudioState> { return this.enqueue(() => this.readNow()); }
  private async output(): Promise<Record<string, unknown>> {
    if (this.stopped) throw new Error("System audio is stopped");
    const fallback = (await this.commands.run("pactl", ["get-default-sink"])).trim();
    const list: unknown = JSON.parse(await this.commands.run("pactl", ["--format=json", "list", "sinks"]));
    if (this.stopped) throw new Error("System audio is stopped");
    if (!Array.isArray(list)) throw new Error("Invalid audio server response");
    const records = list.filter((entry: unknown): entry is Record<string, unknown> => typeof entry === "object" && entry !== null);
    const selected = this.requestedSink === null ? undefined : records.find(entry => entry["name"] === this.requestedSink);
    const item = selected ?? records.find(entry => entry["name"] === fallback);
    if (!item || typeof item["name"] !== "string" || !validSink(item["name"])) throw new Error("Audio output is unavailable");
    if (this.requestedSink !== null && !selected) {
      if (!this.missingSelectionReported) this.report(new Error("Selected receiver output is unavailable; following the system default until it reconnects"));
      this.missingSelectionReported = true;
    } else this.missingSelectionReported = false;
    return item;
  }
  private async readNow(): Promise<AudioState> {
    const item = await this.output();
    const sink = item["name"] as string;
    if (typeof item["mute"] !== "boolean" || typeof item["volume"] !== "object"
      || item["volume"] === null) throw new Error("Default audio output is unavailable");
    const channels = Object.values(item["volume"] as Record<string, unknown>).map(channel => {
      if (typeof channel !== "object" || channel === null) return NaN;
      const value = (channel as Record<string, unknown>)["value"];
      return typeof value === "number" ? value / 65536 * 100 : NaN;
    });
    if (!channels.length || channels.some(value => !Number.isFinite(value) || value < 0))
      throw new Error("Invalid audio output volume");
    const state: AudioState = Object.freeze({ sink, description: typeof item["description"] === "string"
      ? item["description"] : sink, volume: Math.round(Math.max(...channels) * 100) / 100, muted: item["mute"] });
    await this.routeReceiver(item);
    if (this.stopped) throw new Error("System audio is stopped");
    const changed = JSON.stringify(state) !== JSON.stringify(this.value);
    this.value = state;
    if (changed) this.options.onChange?.(state);
    return state;
  }
  private async routeReceiver(sink: Record<string, unknown>): Promise<void> {
    if (!this.options.applicationId || this.stopped) return;
    const target = audioIndex(sink["index"]);
    if (target === undefined) throw new Error("Invalid audio output identity");
    const [rawStreams, rawClients] = await Promise.all([
      this.commands.run("pactl", ["--format=json", "list", "sink-inputs"]),
      this.commands.run("pactl", ["--format=json", "list", "clients"]),
    ]);
    const streams: unknown = JSON.parse(rawStreams), clients: unknown = JSON.parse(rawClients);
    if (!Array.isArray(streams) || !Array.isArray(clients)) throw new Error("Invalid audio stream response");
    const ownedClients = new Set(clients.filter(client => audioProperties(client)?.["application.id"] === this.options.applicationId)
      .map(client => audioIndex(record(client)?.["index"])).filter(index => index !== undefined));
    for (const raw of streams) {
      const stream = record(raw);
      if (!stream) continue;
      const client = audioIndex(stream["client"]);
      if (audioProperties(stream)?.["application.id"] !== this.options.applicationId
        && !(client !== undefined && ownedClients.has(client))) continue;
      const index = audioIndex(stream["index"]);
      if (index === undefined) throw new Error("Invalid receiver audio stream identity");
      if (this.stopped) return;
      if (audioIndex(stream["sink"]) !== target)
        await this.commands.run("pactl", ["move-sink-input", String(index), sink["name"] as string]);
    }
  }
  setVolume(percent: number): Promise<AudioState> {
    if (!Number.isFinite(percent)) return Promise.reject(new Error("Volume must be finite"));
    return this.enqueue(() => this.setVolumeNow(percent));
  }
  /** Keep read-modify-write in the same queue so rapid media-key increments accumulate. */
  adjustVolume(delta: number): Promise<AudioState> {
    if (!Number.isFinite(delta)) return Promise.reject(new Error("Volume adjustment must be finite"));
    return this.enqueue(async () => this.setVolumeNow((await this.readNow()).volume + delta));
  }
  private async setVolumeNow(percent: number): Promise<AudioState> {
    const target = this.requestedSink === null ? "@DEFAULT_SINK@" : (await this.output())["name"] as string;
    if (this.stopped) throw new Error("System audio is stopped");
    await this.commands.run("pactl", ["set-sink-volume", target, `${Math.max(0, Math.min(100, percent))}%`]);
    return this.readNow();
  }
  setMute(muted: boolean): Promise<AudioState> {
    return this.enqueue(async () => {
      const target = this.requestedSink === null ? "@DEFAULT_SINK@" : (await this.output())["name"] as string;
      if (this.stopped) throw new Error("System audio is stopped");
      await this.commands.run("pactl", ["set-sink-mute", target, muted ? "1" : "0"]);
      return this.readNow();
    });
  }
  /** Routes only this receiver. A missing selected device temporarily follows the OS default. */
  selectSink(sink: string | null): Promise<AudioState> {
    if (sink !== null && !validSink(sink)) return Promise.reject(new Error("Invalid audio output"));
    if (!this.options.applicationId) return Promise.reject(new Error("Receiver audio identity is not configured"));
    return this.enqueue(async () => {
      const previous = this.requestedSink;
      this.requestedSink = sink; this.missingSelectionReported = false;
      try { return await this.readNow(); }
      catch (error) { this.requestedSink = previous; throw error; }
    });
  }
}

function validSink(value: string): boolean { return !!value && !value.startsWith("-") && !/[\x00-\x20]/.test(value); }
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function audioProperties(value: unknown): Record<string, unknown> | undefined { return record(record(value)?.["properties"]); }
function audioIndex(value: unknown): number | undefined {
  const index = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
}
