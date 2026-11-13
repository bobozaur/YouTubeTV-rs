import { randomUUID } from "node:crypto";
import { nativeCommands, type CommandHost, type RunningCommand } from "./audio";
import type { TvBackend, TvEvent, TvRequest, TvStatus } from "./tv";

export interface IdleCallbacks { idle(): void; resume(): void }
/** The compositor supplies activity; desktop policy decides whether standby is allowed. */
export interface IdlePlatform {
  start(seconds: number, callbacks?: IdleCallbacks): void;
  resetIdle(seconds: number): void;
  setPlaybackInhibited(playing: boolean): void;
  isInhibited(): Promise<boolean>;
  stop(): void;
}
export interface LinuxIdleOptions {
  desktop?: "kde" | "wayland";
  commands?: CommandHost;
  onDiagnostic?: (message: string) => void;
}

export class LinuxIdlePlatform implements IdlePlatform {
  private readonly commands: CommandHost;
  private idle?: RunningCommand;
  private inhibitor?: RunningCommand;
  private inhibitorRetry?: ReturnType<typeof setTimeout>;
  private policyWatch?: RunningCommand;
  private policyRetry?: ReturnType<typeof setTimeout>;
  private policyAvailable = true;
  private callbacks?: IdleCallbacks;
  private retry?: ReturnType<typeof setTimeout>;
  private seconds = 300;
  private playing = false;
  private active = false;
  constructor(private readonly options: LinuxIdleOptions = {}) { this.commands = options.commands ?? nativeCommands; }
  start(seconds: number, callbacks?: IdleCallbacks): void {
    if (this.active) return;
    this.active = true; this.callbacks = callbacks;
    if (callbacks) {
      this.resetIdle(seconds);
      if (this.options.desktop === "kde") this.watchPolicy();
    }
  }
  private watchPolicy(): void {
    this.policyAvailable = true;
    const match = "type='signal',sender='org.kde.Solid.PowerManagement',path='/org/kde/Solid/PowerManagement/PolicyAgent',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged'";
    this.policyWatch = this.commands.watch("busctl", ["--user", "--json=short", `--match=${match}`,
      "monitor", "org.kde.Solid.PowerManagement"], line => {
      // busctl JSON monitor emits one message per line. Any active-policy change
      // starts a new compositor grace period; it is never a TV wake command.
      if (this.active && line.includes('"ActiveInhibitions"')) this.resetIdle(this.seconds);
    }, () => {
      this.policyAvailable = false;
      if (!this.active) return;
      this.options.onDiagnostic?.("KDE inhibition observation unavailable; TV idle standby is suspended");
      this.policyRetry = setTimeout(() => { if (this.active) this.watchPolicy(); }, 5000);
      this.policyRetry.unref();
    });
  }
  resetIdle(seconds: number): void {
    this.seconds = Math.max(1, Math.ceil(seconds));
    this.idle?.stop(); this.idle = undefined;
    clearTimeout(this.retry);
    if (!this.active) return;
    // swayidle executes these fixed strings; no configuration enters shell syntax.
    this.idle = this.commands.watch("swayidle", ["-w", "timeout", String(this.seconds),
      "printf 'idle\\n'", "resume", "printf 'resume\\n'"], line => {
      if (!this.active) return;
      if (line === "idle") this.callbacks?.idle();
      else if (line === "resume") this.callbacks?.resume();
    }, () => {
      if (!this.active) return;
      this.options.onDiagnostic?.("Desktop idle observation unavailable; TV idle standby is suspended");
      this.retry = setTimeout(() => this.resetIdle(this.seconds), 5000); this.retry.unref();
    });
  }
  setPlaybackInhibited(playing: boolean): void {
    this.playing = playing;
    clearTimeout(this.inhibitorRetry);
    if (!playing) { this.inhibitor?.stop(); this.inhibitor = undefined; return; }
    if (!this.active || this.inhibitor) return;
    this.inhibitor = this.commands.watch("systemd-inhibit", ["--what=idle:sleep", "--mode=block",
      "--who=YouTubeTV", "--why=Video playback", "--", "cat"], () => {}, () => {
      this.inhibitor = undefined;
      if (this.active && this.playing) {
        this.options.onDiagnostic?.("Playback sleep inhibition failed; desktop power saving may interrupt playback");
        this.inhibitorRetry = setTimeout(() => this.setPlaybackInhibited(this.playing), 5000);
        this.inhibitorRetry.unref();
      }
    });
  }
  async isInhibited(): Promise<boolean> {
    if (this.active && !this.policyAvailable) throw new Error("Desktop inhibition observation unavailable");
    const raw: unknown = JSON.parse(await this.commands.run("busctl", ["--system", "--json=short", "call",
      "org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", "ListInhibitors"]));
    if (typeof raw !== "object" || raw === null || !Array.isArray((raw as Record<string, unknown>)["data"]))
      throw new Error("Desktop inhibition state unavailable");
    const data = (raw as { data: unknown[] }).data;
    // busctl wraps the array return value in the method's result tuple.
    if (data.length !== 1 || !Array.isArray(data[0])) throw new Error("Invalid desktop inhibition response");
    for (const row of data[0] as unknown[]) {
      if (!Array.isArray(row) || row.length !== 6 || typeof row[0] !== "string" || typeof row[3] !== "string")
        throw new Error("Invalid desktop inhibitor");
      if (row[0].split(":").includes("idle") && (row[3] === "block" || row[3] === "block-weak")) return true;
    }
    if (this.options.desktop === "kde") {
      const reply = (await this.commands.run("busctl", ["--user", "call", "org.kde.Solid.PowerManagement",
        "/org/kde/Solid/PowerManagement/PolicyAgent", "org.kde.Solid.PowerManagement.PolicyAgent", "HasInhibition", "u", "4"])).trim();
      if (reply !== "b true" && reply !== "b false") throw new Error("KDE display inhibition state unavailable");
      return reply === "b true";
    }
    return false;
  }
  stop(): void {
    this.active = false; this.playing = false;
    clearTimeout(this.retry);
    clearTimeout(this.policyRetry);
    clearTimeout(this.inhibitorRetry);
    this.idle?.stop(); this.inhibitor?.stop(); this.policyWatch?.stop(); this.policyWatch = undefined;
    this.idle = undefined; this.inhibitor = undefined; this.callbacks = undefined;
  }
}

export interface TvAutomationOptions {
  enabled?: boolean;
  backend?: TvBackend;
  idleSeconds?: number;
  desktop?: "kde" | "wayland";
  platform?: IdlePlatform;
  onPause: (reason: "explicit-off" | "observed-standby") => void | Promise<void>;
  onDiagnostic?: (message: string) => void;
  statusIntervalMs?: number;
  /** Dispatch is not confirmation; await observed status for at most this long. */
  powerConfirmationMs?: number;
}

/** A command completing confirms dispatch, not the physical TV's power state. */
export class TvAutomation {
  private readonly platform: IdlePlatform;
  private readonly seconds: number;
  private readonly origin = `receiver:${randomUUID()}`;
  private readonly ownRequests = new Set<string>();
  private active = false;
  private playing = false;
  private explicitStandby = false;
  private idleStandby = false;
  private generation = 0;
  private powerGeneration = 0;
  private freshUntil = 0;
  private lastStatus: TvStatus = "unknown";
  private statusRevision = 0;
  private transition?: { action: "on" | "off"; requestId: string; sawStandby: boolean };
  private transitionTimer?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private poll?: ReturnType<typeof setInterval>;
  private readingStatus = false;
  private idleCheck = false;
  private serial: Promise<void> = Promise.resolve();
  constructor(private readonly options: TvAutomationOptions) {
    this.seconds = options.idleSeconds ?? 300;
    if (!Number.isFinite(this.seconds) || this.seconds <= 0) throw new Error("TV idle duration must be positive");
    if (options.powerConfirmationMs !== undefined && (!Number.isFinite(options.powerConfirmationMs) || options.powerConfirmationMs <= 0))
      throw new Error("TV confirmation deadline must be positive");
    this.platform = options.platform ?? new LinuxIdlePlatform({ desktop: options.desktop,
      onDiagnostic: message => options.onDiagnostic?.(message) });
  }
  start(): void {
    if (this.active) return;
    this.active = true;
    this.freshUntil = Date.now() + this.seconds * 1000;
    this.platform.start(this.seconds, this.tvEnabled ? {
      idle: () => { void this.handleIdle(); }, resume: () => { void this.handleResume(); },
    } : undefined);
    this.platform.setPlaybackInhibited(this.playing);
    if (!this.tvEnabled) return;
    this.unsubscribe = this.options.backend?.subscribe?.(event => this.observeTvEvent(event));
    void this.readStatus();
    this.poll = setInterval(() => { void this.readStatus(); }, this.options.statusIntervalMs ?? 15_000);
    this.poll.unref();
  }
  stop(): void {
    this.active = false; ++this.generation;
    clearInterval(this.poll); this.clearTransition(); this.unsubscribe?.(); this.unsubscribe = undefined;
    this.platform.stop(); this.options.backend?.stop?.();
    // Neither stopping nor quitting is a TV power-off command.
  }
  setPlaying(playing: boolean): void {
    if (this.tvEnabled && playing && this.explicitStandby) { this.pause("explicit-off"); return; }
    if (this.playing === playing) return;
    this.playing = playing; ++this.generation;
    if (this.active) {
      this.platform.setPlaybackInhibited(playing);
      if (!playing && this.tvEnabled) this.freshGrace();
    }
  }
  /** Only call for a new intentional Play/Resume, never ordinary progress or reconnect. */
  deliberatePlay(options: { wake?: boolean } = {}): Promise<void> {
    if (!this.tvEnabled) return Promise.resolve();
    this.explicitStandby = false; this.idleStandby = false; ++this.generation; ++this.powerGeneration; ++this.statusRevision;
    this.clearTransition();
    this.freshGrace();
    return options.wake === false ? Promise.resolve() : this.power("on");
  }
  deliberateOn(): Promise<void> { return this.deliberatePlay(); }
  explicitOff(): Promise<void> {
    if (!this.tvEnabled) return Promise.resolve();
    this.latchOff();
    return this.power("off");
  }
  observeTvEvent(event: TvEvent): void {
    if (!this.tvEnabled) return;
    ++this.statusRevision;
    if (event.type === "intent") {
      if (event.origin === this.origin && event.requestId && this.ownRequests.has(event.requestId)) return;
      if (event.action === "off") this.latchOff();
      else {
        this.explicitStandby = false; this.idleStandby = false; ++this.generation; ++this.powerGeneration;
        this.beginTransition("on", event.requestId ?? randomUUID()); this.freshGrace();
      }
      return;
    }
    const previous = this.lastStatus;
    this.lastStatus = event.status;
    if (event.status === "on") {
      if (this.transition?.action === "on") this.clearTransition();
      if (!this.transition) this.idleStandby = false;
      return;
    }
    if (event.status === "standby" && this.transition?.action === "on") {
      // An On request can take seconds to reach the TV. Old Off state is not
      // a new explicit Off intent and must not cancel the in-flight wake.
      this.transition.sawStandby = true; return;
    }
    if (event.status === "standby" && this.transition?.action === "off") this.clearTransition();
    if (event.status === "standby" && previous !== "standby") {
      if (!this.idleStandby && !this.explicitStandby) this.pause("observed-standby");
    }
  }
  async handleIdle(): Promise<void> {
    if (!this.tvEnabled || this.playing || this.explicitStandby || this.idleStandby || this.idleCheck || this.transition) return;
    if (Date.now() < this.freshUntil) {
      this.platform.resetIdle((this.freshUntil - Date.now()) / 1000); return;
    }
    this.idleCheck = true;
    const generation = this.generation;
    try {
      const inhibited = await this.platform.isInhibited();
      if (!this.tvEnabled || generation !== this.generation || this.playing || this.explicitStandby) return;
      if (inhibited) { this.freshGrace(); return; }
      this.idleStandby = true;
      // Failed dispatch is already reported by power(). Idle observation must
      // remain alive without producing an unhandled rejection or blind retry.
      await this.power("off", generation).catch(() => {});
    } catch { this.idleStandby = false; this.diagnostic("TV idle standby unavailable; desktop inhibition could not be checked"); }
    finally { this.idleCheck = false; }
  }
  async handleResume(): Promise<void> {
    if (!this.tvEnabled || !this.idleStandby || this.explicitStandby) return;
    this.idleStandby = false; ++this.generation; this.freshGrace();
    await this.power("on").catch(() => {});
  }
  private latchOff(): void {
    const alreadyLatched = this.explicitStandby;
    this.explicitStandby = true; this.idleStandby = false; ++this.generation; ++this.powerGeneration;
    this.clearTransition();
    if (!alreadyLatched) this.pause("explicit-off");
  }
  private pause(reason: "explicit-off" | "observed-standby"): void {
    try { void Promise.resolve(this.options.onPause(reason)).catch(() => this.diagnostic("Could not pause playback after TV standby")); }
    catch { this.diagnostic("Could not pause playback after TV standby"); }
  }
  private freshGrace(): void {
    this.freshUntil = Date.now() + this.seconds * 1000;
    if (this.active) this.platform.resetIdle(this.seconds);
  }
  private diagnostic(message: string): void { this.options.onDiagnostic?.(message); }
  private get tvEnabled(): boolean { return this.active && this.options.enabled === true && !!this.options.backend; }
  private clearTransition(): void {
    clearTimeout(this.transitionTimer); this.transitionTimer = undefined; this.transition = undefined;
  }
  private beginTransition(action: "on" | "off", requestId: string): void {
    this.clearTransition();
    this.transition = { action, requestId, sawStandby: false };
    this.transitionTimer = setTimeout(() => {
      const pending = this.transition;
      if (!this.tvEnabled || !pending || pending.requestId !== requestId) return;
      this.clearTransition();
      this.diagnostic(`TV ${action} request was not confirmed before the deadline`);
      if (action === "on" && pending.sawStandby && this.lastStatus === "standby" && !this.explicitStandby)
        this.pause("observed-standby");
    }, this.options.powerConfirmationMs ?? 45_000);
    this.transitionTimer.unref();
  }
  private power(action: "on" | "off", expectedGeneration?: number): Promise<void> {
    const powerGeneration = ++this.powerGeneration;
    const request: TvRequest = { origin: this.origin, requestId: randomUUID() };
    this.beginTransition(action, request.requestId);
    const operation = this.serial.then(async () => {
      if (!this.tvEnabled || !this.options.backend || powerGeneration !== this.powerGeneration
        || (expectedGeneration !== undefined && this.generation !== expectedGeneration)) {
        if (this.transition?.requestId === request.requestId) this.clearTransition();
        if (action === "off" && expectedGeneration !== undefined) this.idleStandby = false;
        return;
      }
      // Suppress an On queued before a later explicit external Off.
      if (action === "on" && this.explicitStandby) return;
      this.ownRequests.add(request.requestId);
      if (this.ownRequests.size > 64) this.ownRequests.delete(this.ownRequests.values().next().value!);
      try { await this.options.backend[action](request); }
      catch { if (this.transition?.requestId === request.requestId) this.clearTransition();
        if (action === "off" && expectedGeneration !== undefined) this.idleStandby = false;
        const message = `TV ${action} request failed; physical power state remains unconfirmed`;
        this.diagnostic(message);
        throw new Error(message);
      }
    });
    this.serial = operation.catch(() => {});
    return operation;
  }
  private async readStatus(): Promise<void> {
    if (!this.tvEnabled || this.readingStatus || !this.options.backend) return;
    this.readingStatus = true;
    const generation = this.generation;
    const revision = this.statusRevision;
    try {
      const status = await this.options.backend.status();
      // Discard a status request begun before an intervening power intent.
      if (this.tvEnabled && generation === this.generation && revision === this.statusRevision)
        this.observeTvEvent({ type: "status", status });
    } catch {
      if (this.tvEnabled && generation === this.generation && revision === this.statusRevision) {
        this.diagnostic("TV status unavailable; retaining unknown power state"); this.lastStatus = "unknown";
      }
    }
    finally { this.readingStatus = false; }
  }
}
