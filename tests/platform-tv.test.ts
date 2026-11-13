import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbusTvBackend, HomeAssistantTvBackend, type TvEvent } from "../src/platform/tv";
import type { CommandHost } from "../src/platform/audio";

test("CEC keeps existing zero-argument methods and maps only confirmed known states", async () => {
  const calls: string[][] = [];
  let value = "Standby";
  const commands: CommandHost = { watch: () => ({ stop() {} }), async run(command, args) {
    calls.push([command, ...args]); return JSON.stringify({ type: "s", data: [value] });
  } };
  const backend = new DbusTvBackend({ service: "com.home.HdmiCec", path: "/com/home/HdmiCec/Tv",
    interface: "com.home.HdmiCec.Power" }, commands);
  assert.equal(await backend.status(), "standby"); value = "On";
  assert.equal(await backend.status(), "on"); value = "Unknown";
  assert.equal(await backend.status(), "unknown");
  await backend.on(); await backend.off();
  assert.deepEqual(calls.at(-1), ["busctl", "--system", "--json=short", "call", "com.home.HdmiCec",
    "/com/home/HdmiCec/Tv", "com.home.HdmiCec.Power", "PowerOff"]);
  assert.throws(() => new DbusTvBackend({ service: "com.home.Cec;evil", path: "/tv", interface: "com.home.Power" }), /configuration/);
});

async function homeAssistant(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "receiver-tv-test-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, "test-credential\n", { mode: 0o600 });
  const requests: Array<{ url: string; body: unknown; authorization: string | undefined }> = [];
  let state = "on", httpStatus = 200;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      requests.push({ url: request.url!, body: text ? JSON.parse(text) : undefined, authorization: request.headers.authorization });
      response.writeHead(httpStatus, { "Content-Type": "application/json" });
      response.end(JSON.stringify(request.url?.includes("/states/") ? { state } : []));
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true }); });
  const address = server.address(); assert.ok(address && typeof address === "object");
  const config = { url: `http://127.0.0.1:${address.port}`, tokenFile, powerScriptEntity: "script.tv_power",
    statusEntity: "binary_sensor.tv_status", selectorEntity: "input_select.tv_sleep", intentEventType: "tv_power_intent" };
  return { config, requests, setState: (value: string) => { state = value; }, setHttpStatus: (value: number) => { httpStatus = value; } };
}

test("HA uses existing On/Off command script without touching sleep selector", async t => {
  const fixture = await homeAssistant(t), backend = new HomeAssistantTvBackend(fixture.config);
  await backend.on({ origin: "receiver:test", requestId: "intent-1" });
  await backend.off({ origin: "receiver:test", requestId: "intent-2" });
  assert.deepEqual(fixture.requests.map(request => request.url), ["/api/services/script/turn_on", "/api/services/script/turn_on"]);
  assert.deepEqual(fixture.requests[1]!.body, { entity_id: "script.tv_power",
    variables: { command: "Off", origin: "receiver:test", request_id: "intent-2" } });
  assert.equal(fixture.requests[0]!.authorization, "Bearer test-credential");
  assert.equal(await backend.status(), "on"); fixture.setState("unavailable");
  assert.equal(await backend.status(), "unknown");
  fixture.setHttpStatus(401);
  await assert.rejects(backend.on(), error => error instanceof Error && !error.message.includes("test-credential") && error.message.includes("401"));
  backend.stop();
});

class FakeSocket extends EventTarget {
  static instances: FakeSocket[] = [];
  sent: Record<string, unknown>[] = [];
  constructor(_url: string | URL) { super(); FakeSocket.instances.push(this); }
  send(value: string) { this.sent.push(JSON.parse(value) as Record<string, unknown>); }
  close() { this.dispatchEvent(new Event("close")); }
  message(value: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); }
}

test("HA authenticates events, separates confirmed status from explicit intent, and stops subscriptions", async t => {
  const fixture = await homeAssistant(t), backend = new HomeAssistantTvBackend(fixture.config);
  await backend.status(); // Load local credentials before substituting only the socket transport.
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  t.after(() => { backend.stop(); globalThis.WebSocket = original; });
  const events: TvEvent[] = [];
  const unsubscribe = backend.subscribe(event => events.push(event));
  await Promise.resolve();
  const socket = FakeSocket.instances.at(-1)!; assert.ok(socket);
  socket.message({ type: "auth_required" });
  assert.deepEqual(socket.sent[0], { type: "auth", access_token: "test-credential" });
  socket.message({ type: "auth_ok" });
  assert.deepEqual(socket.sent.slice(1).map(item => item["event_type"]), ["state_changed", "tv_power_intent"]);
  socket.message({ type: "event", event: { event_type: "state_changed", data: {
    entity_id: "binary_sensor.tv_status", new_state: { state: "unavailable" },
  } } });
  socket.message({ type: "event", event: { event_type: "tv_power_intent", data: {
    entity_id: "script.other_tv", action: "off", origin: "ha",
  } } });
  socket.message({ type: "event", event: { event_type: "tv_power_intent", data: {
    entity_id: "script.tv_power", action: "off", origin: "receiver:test", request_id: "request-1",
  } } });
  socket.message({ type: "event", event: { event_type: "state_changed", data: {
    entity_id: "input_select.tv_sleep", old_state: { state: "30 min" }, new_state: { state: "Off" },
  } } });
  assert.deepEqual(events, [{ type: "status", status: "unknown" },
    { type: "intent", action: "off", origin: "receiver:test", requestId: "request-1" },
    { type: "intent", action: "off", origin: "selector" }]);
  unsubscribe();
  socket.message({ type: "event", event: { event_type: "tv_power_intent", data: {
    entity_id: "script.tv_power", action: "on",
  } } });
  assert.equal(events.length, 3);
});
