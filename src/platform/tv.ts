import { readFile } from "node:fs/promises";
import { nativeCommands, type CommandHost } from "./audio";

export type TvStatus = "on" | "standby" | "unknown";
export interface TvRequest { readonly origin: string; readonly requestId: string }
export type TvEvent =
  | { readonly type: "status"; readonly status: TvStatus }
  | { readonly type: "intent"; readonly action: "on" | "off"; readonly origin?: string; readonly requestId?: string };
export interface TvBackend {
  on(request?: TvRequest): Promise<void>;
  off(request?: TvRequest): Promise<void>;
  status(): Promise<TvStatus>;
  subscribe?(listener: (event: TvEvent) => void): () => void;
  stop?(): void;
}

export interface DbusTvConfig {
  service: string;
  path: string;
  interface: string;
  bus?: "system" | "session";
  onMethod?: string;
  offMethod?: string;
  statusMethod?: string;
  onValues?: readonly string[];
  standbyValues?: readonly string[];
}
function statusValue(value: unknown, on: readonly string[] = ["on"], off: readonly string[] = ["off", "standby"]): TvStatus {
  if (typeof value !== "string") return "unknown";
  const normalized = value.toLowerCase();
  if (on.some(item => item.toLowerCase() === normalized)) return "on";
  if (off.some(item => item.toLowerCase() === normalized)) return "standby";
  return "unknown";
}

export class DbusTvBackend implements TvBackend {
  constructor(private readonly config: DbusTvConfig, private readonly commands: CommandHost = nativeCommands) {
    const dotted = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)+$/;
    if (!dotted.test(config.service) || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(config.interface)
      || !/^\/(?:[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)?$/.test(config.path)
      || [config.onMethod, config.offMethod, config.statusMethod].some(method => method !== undefined && !/^[A-Za-z_]\w*$/.test(method)))
      throw new Error("Invalid TV D-Bus configuration");
  }
  private call(method: string): Promise<string> {
    return this.commands.run("busctl", [this.config.bus === "session" ? "--user" : "--system", "--json=short", "call",
      this.config.service, this.config.path, this.config.interface, method]);
  }
  async on(): Promise<void> { await this.call(this.config.onMethod ?? "PowerOn"); }
  async off(): Promise<void> { await this.call(this.config.offMethod ?? "PowerOff"); }
  async status(): Promise<TvStatus> {
    const reply: unknown = JSON.parse(await this.call(this.config.statusMethod ?? "PowerStatus"));
    if (typeof reply !== "object" || reply === null) throw new Error("Invalid TV D-Bus response");
    const data = (reply as Record<string, unknown>)["data"];
    return statusValue(Array.isArray(data) ? data[0] : undefined, this.config.onValues, this.config.standbyValues);
  }
}

export interface HomeAssistantTvConfig {
  url: string;
  tokenFile: string;
  /** Existing serialized script accepts command (On/Off), origin and request_id. */
  powerScriptEntity: string;
  statusEntity: string;
  selectorEntity?: string;
  intentEventType?: string;
  onValues?: readonly string[];
  standbyValues?: readonly string[];
  onError?: (error: Error) => void;
}

/** HTTP powers/status plus authenticated state and explicit-intent WebSocket events. */
export class HomeAssistantTvBackend implements TvBackend {
  private readonly base: URL;
  private token?: Promise<string>;
  private socket?: WebSocket;
  private reconnect?: ReturnType<typeof setTimeout>;
  private listeners = new Set<(event: TvEvent) => void>();
  private sequence = 0;
  constructor(private readonly config: HomeAssistantTvConfig) {
    this.base = new URL(config.url);
    if (!["http:", "https:"].includes(this.base.protocol) || this.base.username || this.base.password
      || this.base.search || this.base.hash) throw new Error("Invalid Home Assistant URL");
    if (!/^script\.[a-z0-9_]+$/.test(config.powerScriptEntity)
      || !/^[a-z_]+\.[a-z0-9_]+$/.test(config.statusEntity)
      || (config.selectorEntity !== undefined && !/^[a-z_]+\.[a-z0-9_]+$/.test(config.selectorEntity)))
      throw new Error("Invalid Home Assistant entity configuration");
  }
  private credentials(): Promise<string> {
    return this.token ??= readFile(this.config.tokenFile, "utf8").then(value => {
      const token = value.trim();
      if (!token || /[\r\n]/.test(token)) throw new Error("Home Assistant credential unavailable");
      return token;
    }).catch(() => { this.token = undefined; throw new Error("Home Assistant credential unavailable"); });
  }
  private endpoint(path: string): URL { return new URL(`${this.base.pathname.replace(/\/$/, "")}${path}`, this.base); }
  private async request(path: string, body?: unknown): Promise<unknown> {
    const token = await this.credentials();
    let response: Response;
    try {
      response = await fetch(this.endpoint(path), {
        method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch { throw new Error("Home Assistant request failed"); }
    if (!response.ok) throw new Error(`Home Assistant request failed (HTTP ${response.status})`);
    try { return await response.json(); } catch { throw new Error("Invalid Home Assistant response"); }
  }
  private async power(action: "on" | "off", request?: TvRequest): Promise<void> {
    await this.request("/api/services/script/turn_on", { entity_id: this.config.powerScriptEntity,
      variables: { command: action === "on" ? "On" : "Off", origin: request?.origin ?? "receiver", request_id: request?.requestId ?? "" } });
  }
  on(request?: TvRequest): Promise<void> { return this.power("on", request); }
  off(request?: TvRequest): Promise<void> { return this.power("off", request); }
  async status(): Promise<TvStatus> {
    const reply = await this.request(`/api/states/${this.config.statusEntity}`);
    return statusValue(record(reply)?.["state"], this.config.onValues, this.config.standbyValues);
  }
  subscribe(listener: (event: TvEvent) => void): () => void {
    this.listeners.add(listener);
    if (!this.socket && !this.reconnect) void this.connect();
    return () => { this.listeners.delete(listener); if (!this.listeners.size) this.disconnect(); };
  }
  stop(): void { this.listeners.clear(); this.disconnect(); }
  private emit(event: TvEvent): void { for (const listener of this.listeners) listener(event); }
  private disconnect(): void {
    clearTimeout(this.reconnect); this.reconnect = undefined;
    const socket = this.socket; this.socket = undefined;
    socket?.close();
  }
  private async connect(): Promise<void> {
    if (!this.listeners.size || this.socket) return;
    try {
      const token = await this.credentials();
      if (!this.listeners.size || this.socket) return;
      const url = this.endpoint("/api/websocket");
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      this.socket = socket;
      const authTimer = setTimeout(() => socket.close(), 15_000);
      authTimer.unref();
      socket.addEventListener("message", message => {
        if (this.socket !== socket) return;
        try {
          const value = record(JSON.parse(String(message.data)));
          if (value?.["type"] === "auth_required") socket.send(JSON.stringify({ type: "auth", access_token: token }));
          else if (value?.["type"] === "auth_ok") {
            clearTimeout(authTimer);
            socket.send(JSON.stringify({ id: ++this.sequence, type: "subscribe_events", event_type: "state_changed" }));
            if (this.config.intentEventType) socket.send(JSON.stringify({ id: ++this.sequence, type: "subscribe_events", event_type: this.config.intentEventType }));
          } else if (value?.["type"] === "auth_invalid") {
            this.config.onError?.(new Error("Home Assistant authentication rejected")); socket.close();
          } else if (value?.["type"] === "result" && value["success"] === false) {
            this.config.onError?.(new Error("Home Assistant event subscription rejected")); socket.close();
          } else if (value?.["type"] === "event") this.event(value["event"]);
        } catch { this.config.onError?.(new Error("Invalid Home Assistant event")); }
      });
      socket.addEventListener("error", () => { this.config.onError?.(new Error("Home Assistant event connection failed")); socket.close(); });
      socket.addEventListener("close", () => {
        clearTimeout(authTimer);
        if (this.socket !== socket) return;
        this.socket = undefined; this.retry();
      });
    } catch { this.config.onError?.(new Error("Home Assistant event connection unavailable")); this.retry(); }
  }
  private retry(): void {
    if (!this.listeners.size || this.reconnect) return;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; void this.connect(); }, 5000);
    this.reconnect.unref();
  }
  private event(raw: unknown): void {
    const event = record(raw), data = record(event?.["data"]);
    if (!event || !data) return;
    if (event["event_type"] === "state_changed") {
      if (data["entity_id"] === this.config.statusEntity)
        this.emit({ type: "status", status: statusValue(record(data["new_state"])?.["state"], this.config.onValues, this.config.standbyValues) });
      if (this.config.selectorEntity && data["entity_id"] === this.config.selectorEntity) {
        const old = record(data["old_state"])?.["state"], next = record(data["new_state"])?.["state"];
        if (typeof next === "string" && next.toLowerCase() === "off" && old !== next)
          this.emit({ type: "intent", action: "off", origin: "selector" });
      }
    } else if (this.config.intentEventType && event["event_type"] === this.config.intentEventType
      && data["entity_id"] === this.config.powerScriptEntity && (data["action"] === "on" || data["action"] === "off")) {
      this.emit({ type: "intent", action: data["action"],
        ...(typeof data["origin"] === "string" ? { origin: data["origin"] } : {}),
        ...(typeof data["request_id"] === "string" ? { requestId: data["request_id"] } : {}) });
    }
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
