import { test } from "node:test";
import assert from "node:assert/strict";
import { SystemAudio, type CommandHost } from "../src/platform/audio";

class AudioServer implements CommandHost {
  sink = "speakers";
  volume = 42;
  muted = true;
  calls: string[][] = [];
  event?: (line: string) => void;
  stopped = false;
  async run(command: string, args: readonly string[]): Promise<string> {
    this.calls.push([command, ...args]);
    switch (args[0]) {
      case "get-default-sink": return this.sink + "\n";
      case "set-default-sink": this.sink = args[1]!; return "";
      case "set-sink-volume": this.volume = Number(args[2]!.replace("%", "")); return "";
      case "set-sink-mute": this.muted = args[2] === "1"; return "";
      case "--format=json": return JSON.stringify([{ name: this.sink, description: "Output", mute: this.muted,
        volume: { left: { value: this.volume / 100 * 65536 }, right: { value: this.volume / 100 * 65536 } } }]);
      default: throw new Error("Unexpected audio command");
    }
  }
  watch(_command: string, _args: readonly string[], line: (line: string) => void) {
    this.event = line; return { stop: () => { this.stopped = true; } };
  }
}

test("startup reads OS volume/mute without restoring or changing them", async () => {
  const server = new AudioServer();
  const seen: number[] = [];
  const audio = new SystemAudio({ commands: server, onChange: state => seen.push(state.volume) });
  await audio.start();
  assert.equal(audio.current?.volume, 42); assert.equal(audio.current?.muted, true);
  assert.equal(server.calls.some(call => call.some(arg => arg.startsWith("set-"))), false);
  server.sink = "new-hdmi"; server.volume = 73; server.muted = false;
  await audio.read();
  assert.equal(audio.current?.sink, "new-hdmi"); assert.equal(audio.current?.volume, 73);
  assert.deepEqual(seen, [42, 73]);
  audio.stop(); assert.equal(server.stopped, true);
});

test("commands follow current default, preserve mute, and clamp requested volume", async () => {
  const server = new AudioServer(); const audio = new SystemAudio({ commands: server });
  await audio.setVolume(160);
  assert.equal(server.volume, 100); assert.equal(server.muted, true);
  server.sink = "bluetooth";
  assert.equal((await audio.setVolume(-3)).sink, "bluetooth");
  assert.equal(server.volume, 0);
  await audio.setMute(false); assert.equal(server.muted, false);
  assert.deepEqual(server.calls.filter(call => call[1] === "set-sink-volume").map(call => call.slice(2)),
    [["@DEFAULT_SINK@", "100%"], ["@DEFAULT_SINK@", "0%"]]);
  await assert.rejects(audio.setVolume(NaN), /finite/);
});

test("read preserves observed boosted volume and reports absent server without writes", async () => {
  const server = new AudioServer(); server.volume = 125;
  const audio = new SystemAudio({ commands: server });
  assert.equal((await audio.read()).volume, 125);
  const errors: Error[] = [];
  const unavailable = new SystemAudio({ commands: { run: async () => { throw new Error("Server unavailable"); },
    watch: () => ({ stop() {} }) }, onError: error => errors.push(error) });
  await unavailable.start(); assert.equal(unavailable.current, null); assert.equal(errors.length, 1);
  unavailable.stop();
});

class RoutingServer implements CommandHost {
  defaultSink = "speakers";
  sinks = [
    { index: 1, name: "speakers", description: "Speakers", mute: true, percent: 42 },
    { index: 2, name: "hdmi", description: "HDMI", mute: false, percent: 73 },
  ];
  clients = [
    { index: 4, properties: { "application.id": "receiver-test-instance" } },
    { index: 5, properties: { "application.id": "another-application" } },
  ];
  streams: Array<{ index: number; sink: number; client: number | string; properties: Record<string, string> }> = [
    { index: 10, sink: 1, client: "4", properties: {} },
    { index: 11, sink: 1, client: 5, properties: { "application.name": "YouTubeTV" } },
  ];
  calls: string[][] = [];
  failMove = false;
  line?: (value: string) => void;
  async run(command: string, args: readonly string[]): Promise<string> {
    this.calls.push([command, ...args]);
    if (args[0] === "get-default-sink") return this.defaultSink;
    if (args[0] === "--format=json") {
      if (args[2] === "clients") return JSON.stringify(this.clients);
      if (args[2] === "sink-inputs") return JSON.stringify(this.streams);
      if (args[2] === "sinks") return JSON.stringify(this.sinks.map(sink => ({ ...sink,
        volume: { mono: { value: sink.percent / 100 * 65536 } },
      })));
    }
    const target = this.sinks.find(sink => sink.name === (args[1] === "@DEFAULT_SINK@" ? this.defaultSink : args[1]));
    if (args[0] === "set-sink-volume" && target) { target.percent = Number(args[2]!.replace("%", "")); return ""; }
    if (args[0] === "set-sink-mute" && target) { target.mute = args[2] === "1"; return ""; }
    if (args[0] === "move-sink-input") {
      if (this.failMove) throw new Error("Stream disappeared");
      const stream = this.streams.find(stream => stream.index === Number(args[1]));
      const sink = this.sinks.find(sink => sink.name === args[2]);
      if (!stream || !sink) throw new Error("Unavailable stream/output");
      stream.sink = sink.index; return "";
    }
    throw new Error("Unexpected routing command");
  }
  watch(_command: string, _args: readonly string[], line: (value: string) => void) {
    this.line = line; return { stop() {} };
  }
}

test("explicit output moves existing receiver streams while preserving OS default and other apps", async () => {
  const server = new RoutingServer();
  const audio = new SystemAudio({ commands: server, applicationId: "receiver-test-instance" });
  const state = await audio.selectSink("hdmi");
  assert.equal(state.sink, "hdmi"); assert.equal(state.volume, 73); assert.equal(state.muted, false);
  assert.equal(server.defaultSink, "speakers");
  assert.deepEqual(server.streams.map(stream => stream.sink), [2, 1]);
  assert.equal(server.calls.some(call => call.includes("set-default-sink") || call.includes("set-sink-input-volume")), false);
  await audio.setVolume(50); await audio.setMute(true);
  assert.equal(server.sinks[1]!.percent, 50); assert.equal(server.sinks[1]!.mute, true);
  assert.equal(server.sinks[0]!.percent, 42); assert.equal(server.sinks[0]!.mute, true);
});

test("follow-default reroutes only receiver streams when OS default changes", async () => {
  const server = new RoutingServer();
  const audio = new SystemAudio({ commands: server, applicationId: "receiver-test-instance", outputSink: "hdmi" });
  await audio.read(); assert.equal(server.streams[0]!.sink, 2);
  await audio.selectSink(null); assert.equal(server.streams[0]!.sink, 1);
  server.defaultSink = "hdmi"; await audio.read();
  assert.deepEqual(server.streams.map(stream => stream.sink), [2, 1]);
  assert.equal(audio.selectedSink, null); assert.equal(audio.current?.sink, "hdmi");
});

test("disconnected selected output falls back without volume reset and returns when available", async () => {
  const server = new RoutingServer(), errors: Error[] = [];
  const audio = new SystemAudio({ commands: server, applicationId: "receiver-test-instance", outputSink: "hdmi",
    onError: error => errors.push(error) });
  await audio.read();
  const hdmi = server.sinks.pop()!;
  assert.equal((await audio.read()).sink, "speakers");
  assert.equal(audio.selectedSink, "hdmi"); assert.equal(server.streams[0]!.sink, 1);
  await audio.read(); assert.equal(errors.length, 1);
  assert.equal(server.calls.some(call => call[1]?.startsWith("set-")), false);
  server.sinks.push(hdmi); await audio.read();
  assert.equal(audio.current?.sink, "hdmi"); assert.equal(audio.current?.volume, 73); assert.equal(server.streams[0]!.sink, 2);
});

test("new receiver streams inherit selection; application name alone never grants ownership", async () => {
  const server = new RoutingServer();
  const audio = new SystemAudio({ commands: server, applicationId: "receiver-test-instance", outputSink: "hdmi" });
  await audio.read();
  server.streams.push({ index: 12, sink: 1, client: 99, properties: { "application.id": "receiver-test-instance" } });
  server.streams.push({ index: 13, sink: 1, client: 99, properties: { "application.name": "YouTubeTV" } });
  await audio.read();
  assert.deepEqual(server.streams.map(stream => stream.sink), [2, 1, 2, 1]);
});

test("rapid relative volume requests accumulate in one provider queue", async () => {
  const server = new AudioServer(), audio = new SystemAudio({ commands: server });
  await Promise.all([audio.adjustVolume(5), audio.adjustVolume(5), audio.adjustVolume(-2)]);
  assert.equal(audio.current?.volume, 50);
  assert.deepEqual(server.calls.filter(call => call[1] === "set-sink-volume").map(call => call[3]), ["47%", "52%", "50%"]);
  await assert.rejects(audio.adjustVolume(Infinity), /finite/);
});

test("routing failure retains previous selection; stop prevents queued mutations", async () => {
  const server = new RoutingServer();
  const audio = new SystemAudio({ commands: server, applicationId: "receiver-test-instance" });
  server.failMove = true;
  await assert.rejects(audio.selectSink("hdmi"), /disappeared/);
  assert.equal(audio.selectedSink, null);
  server.failMove = false;
  const pending = audio.selectSink("hdmi"); audio.stop();
  await assert.rejects(pending, /stopped/);
  assert.equal(server.streams[0]!.sink, 1);
});
