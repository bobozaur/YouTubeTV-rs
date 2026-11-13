import { test } from "node:test";
import assert from "node:assert/strict";
import { LinuxIdlePlatform, TvAutomation, type IdlePlatform, type IdleCallbacks } from "../src/platform/idle";
import type { CommandHost } from "../src/platform/audio";
import type { TvBackend, TvEvent, TvRequest, TvStatus } from "../src/platform/tv";

class Desktop implements IdlePlatform {
  callbacks?: IdleCallbacks;
  inhibited = false;
  inhibitionError = false;
  resets: number[] = [];
  playback: boolean[] = [];
  stopped = false;
  async isInhibited() { if (this.inhibitionError) throw new Error("Unavailable"); return this.inhibited; }
  start(_seconds: number, callbacks?: IdleCallbacks) { this.callbacks = callbacks; }
  resetIdle(seconds: number) { this.resets.push(seconds); }
  setPlaybackInhibited(playing: boolean) { this.playback.push(playing); }
  stop() { this.stopped = true; }
}
class Television implements TvBackend {
  calls: Array<{ action: "on" | "off"; request?: TvRequest }> = [];
  listener?: (event: TvEvent) => void;
  state: TvStatus = "on";
  fail = false;
  async on(request?: TvRequest) { this.calls.push({ action: "on", ...(request ? { request } : {}) }); if (this.fail) throw new Error("Unavailable"); }
  async off(request?: TvRequest) { this.calls.push({ action: "off", ...(request ? { request } : {}) }); if (this.fail) throw new Error("Unavailable"); }
  async status() { return this.state; }
  subscribe(listener: (event: TvEvent) => void) { this.listener = listener; return () => { this.listener = undefined; }; }
}
function fixture() {
  const desktop = new Desktop(), tv = new Television(), diagnostics: string[] = [];
  let pauses = 0;
  const pauseReasons: Array<"explicit-off" | "observed-standby"> = [];
  const app = new TvAutomation({ enabled: true, backend: tv, platform: desktop,
    onPause: reason => { ++pauses; pauseReasons.push(reason); }, onDiagnostic: message => diagnostics.push(message) });
  app.start();
  return { app, desktop, tv, diagnostics, pauseReasons, pauses: () => pauses };
}

test("hidden playback inhibits; pause receives fresh five-minute grace and respects other apps", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, desktop, tv } = fixture();
  await Promise.resolve();
  app.setPlaying(true); t.mock.timers.tick(600_000); await app.handleIdle();
  assert.equal(tv.calls.length, 0); assert.equal(desktop.playback.at(-1), true);
  app.setPlaying(false); await app.handleIdle(); assert.equal(tv.calls.length, 0);
  t.mock.timers.tick(300_000); desktop.inhibited = true; await app.handleIdle();
  assert.equal(tv.calls.length, 0);
  desktop.inhibited = false; await app.handleIdle(); assert.equal(tv.calls.length, 0);
  t.mock.timers.tick(300_000); await app.handleIdle(); assert.deepEqual(tv.calls.map(call => call.action), ["off"]);
  await app.handleResume(); assert.deepEqual(tv.calls.map(call => call.action), ["off", "on"]);
  app.stop(); assert.equal(desktop.stopped, true); assert.equal(tv.calls.length, 2);
});

test("explicit Off beats inhibitor-change resumes and ordinary playback events until deliberate Play", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, tv, pauses } = fixture(); await Promise.resolve();
  app.setPlaying(true);
  app.observeTvEvent({ type: "intent", action: "off", origin: "ha-timer", requestId: "timer-1" });
  await app.handleResume(); app.setPlaying(true);
  t.mock.timers.tick(900_000); await app.handleIdle();
  assert.equal(tv.calls.length, 0); assert.ok(pauses() >= 1);
  app.observeTvEvent({ type: "status", status: "unknown" }); await app.handleResume();
  assert.equal(tv.calls.length, 0);
  await app.deliberatePlay(); app.setPlaying(true);
  assert.deepEqual(tv.calls.map(call => call.action), ["on"]); app.stop();
});

test("own idle Off intent is not mistaken for external explicit Off", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, tv } = fixture(); await Promise.resolve();
  t.mock.timers.tick(300_000); await app.handleIdle();
  const request = tv.calls[0]!.request!;
  app.observeTvEvent({ type: "intent", action: "off", ...request });
  app.observeTvEvent({ type: "status", status: "standby" });
  await app.handleResume(); assert.deepEqual(tv.calls.map(call => call.action), ["off", "on"]); app.stop();
});

test("new playback cancels an idle decision waiting on desktop policy", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, desktop, tv } = fixture(); await Promise.resolve();
  let complete!: (value: boolean) => void;
  desktop.isInhibited = () => new Promise(resolve => { complete = resolve; });
  t.mock.timers.tick(300_000); const idle = app.handleIdle();
  app.setPlaying(true); complete(false); await idle;
  assert.equal(tv.calls.length, 0); app.stop();
});

test("unknown inhibition prevents standby; missing backend leaves playback usable; errors never toggle retry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, desktop, tv, diagnostics } = fixture(); await Promise.resolve();
  desktop.inhibitionError = true; t.mock.timers.tick(300_000); await app.handleIdle();
  assert.equal(tv.calls.length, 0); assert.equal(diagnostics.length, 1);
  desktop.inhibitionError = false; tv.fail = true; await app.handleIdle();
  assert.equal(tv.calls.length, 1); assert.equal(diagnostics.length, 2);
  app.stop();
  const disabled = new TvAutomation({ enabled: true, platform: desktop, onPause() { assert.fail("Must not pause"); } });
  disabled.start(); disabled.setPlaying(true); await disabled.deliberatePlay(); await disabled.explicitOff(); disabled.stop();
});

test("queued wake cannot undo a later external Off", async () => {
  const { app, tv } = fixture(); await Promise.resolve();
  const wake = app.deliberatePlay();
  app.observeTvEvent({ type: "intent", action: "off", origin: "ha" });
  await wake; assert.equal(tv.calls.length, 0); app.stop();
});

test("cancelling queued idle Off does not leave a phantom idle-owned standby", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, tv } = fixture(); await Promise.resolve();
  t.mock.timers.tick(300_000);
  const idle = app.handleIdle();
  await Promise.resolve(); app.setPlaying(true); await idle;
  assert.equal(tv.calls.length, 0);
  app.setPlaying(false); t.mock.timers.tick(300_000); await app.handleIdle();
  assert.deepEqual(tv.calls.map(call => call.action), ["off"]); app.stop();
});

test("Linux policy combines logind idle inhibitors and KDE display policy, never sleep-only inhibitors", async () => {
  const calls: string[][] = [];
  let kde = true, idle = false;
  const commands: CommandHost = { watch: () => ({ stop() {} }), async run(command, args) {
    calls.push([command, ...args]);
    if (args.includes("ListInhibitors")) return JSON.stringify({ type: "a(ssssuu)", data: [[
      [idle ? "idle:sleep" : "sleep", "game", "playing", "block", 1001, 10],
    ]] });
    return kde ? "b true\n" : "b false\n";
  } };
  const desktop = new LinuxIdlePlatform({ commands, desktop: "kde" });
  assert.equal(await desktop.isInhibited(), true);
  kde = false; assert.equal(await desktop.isInhibited(), false);
  idle = true; assert.equal(await desktop.isInhibited(), true);
  assert.ok(calls.some(call => call.includes("HasInhibition") && call.at(-1) === "4"));
});

test("Linux helpers own inhibition lifetime and rearm on KDE policy changes without sending wake", () => {
  const children: Array<{ command: string; args: readonly string[]; line: (value: string) => void; stopped: boolean }> = [];
  const commands: CommandHost = {
    run: async () => { throw new Error("No power commands expected"); },
    watch(command, args, line) {
      const child = { command, args, line, stopped: false }; children.push(child);
      return { stop() { child.stopped = true; } };
    },
  };
  let idle = 0, resumes = 0;
  const desktop = new LinuxIdlePlatform({ commands, desktop: "kde" });
  desktop.start(300, { idle: () => { ++idle; }, resume: () => { ++resumes; } });
  desktop.setPlaybackInhibited(true); desktop.setPlaybackInhibited(true);
  assert.equal(children.filter(child => child.command === "systemd-inhibit").length, 1);
  const inhibitor = children.find(child => child.command === "systemd-inhibit")!;
  assert.ok(inhibitor.args.includes("--what=idle:sleep"));
  const observer = children.find(child => child.command === "swayidle")!;
  observer.line("idle"); assert.equal(idle, 1);
  const policy = children.find(child => child.command === "busctl")!;
  policy.line('{"payload":{"data":["org.kde.Solid.PowerManagement.PolicyAgent",{},["ActiveInhibitions"]]}}');
  assert.equal(observer.stopped, true); assert.equal(resumes, 0);
  assert.equal(children.filter(child => child.command === "swayidle").length, 2);
  desktop.setPlaybackInhibited(false); assert.equal(inhibitor.stopped, true);
  desktop.stop(); assert.ok(children.every(child => child.stopped));
});

test("disabled or missing TV backend still inhibits ordinary playback without idle observation", async () => {
  for (const enabled of [false, true]) {
    const desktop = new Desktop();
    const app = new TvAutomation({ enabled, platform: desktop, onPause() { assert.fail("No TV pause expected"); } });
    app.start(); assert.equal(desktop.callbacks, undefined);
    app.setPlaying(true); assert.equal(desktop.playback.at(-1), true);
    await app.handleIdle(); await app.handleResume(); await app.explicitOff();
    app.observeTvEvent({ type: "intent", action: "off" });
    app.setPlaying(false); assert.equal(desktop.playback.at(-1), false);
    app.stop(); assert.equal(desktop.stopped, true);
  }
});

test("wake-on-play disabled still clears explicit Off suppression", async () => {
  const { app, desktop, tv, pauses } = fixture(); await Promise.resolve();
  await app.explicitOff(); const before = pauses();
  await app.deliberatePlay({ wake: false }); app.setPlaying(true);
  assert.equal(pauses(), before); assert.equal(desktop.playback.at(-1), true);
  assert.deepEqual(tv.calls.map(call => call.action), ["off"]); app.stop();
});

test("observed standby and explicit Off have different pause reasons", async () => {
  const { app, pauseReasons, desktop } = fixture(); await Promise.resolve();
  app.setPlaying(true);
  app.observeTvEvent({ type: "status", status: "standby" });
  assert.deepEqual(pauseReasons, ["observed-standby"]);
  // The application decides whether observed standby pauses actual media.
  assert.equal(desktop.playback.at(-1), true);
  app.observeTvEvent({ type: "intent", action: "off", origin: "ha-timer" });
  assert.deepEqual(pauseReasons, ["observed-standby", "explicit-off"]); app.stop();
});

test("old standby while waking from idle does not cancel wake or pause new playback", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, tv, pauses } = fixture(); await Promise.resolve();
  t.mock.timers.tick(300_000); await app.handleIdle();
  await app.handleResume();
  app.observeTvEvent({ type: "status", status: "standby" });
  app.setPlaying(true); assert.equal(pauses(), 0);
  assert.deepEqual(tv.calls.map(call => call.action), ["off", "on"]);
  app.observeTvEvent({ type: "status", status: "on" }); app.stop();
});

test("explicit Off overrides pending wake immediately and never auto-wakes on status", async () => {
  const { app, tv, pauseReasons } = fixture(); await Promise.resolve();
  await app.deliberateOn();
  app.observeTvEvent({ type: "intent", action: "off", origin: "ha-timer" });
  app.observeTvEvent({ type: "status", status: "on" });
  app.observeTvEvent({ type: "status", status: "standby" });
  await app.handleResume();
  assert.deepEqual(pauseReasons, ["explicit-off"]);
  assert.deepEqual(tv.calls.map(call => call.action), ["on"]); app.stop();
});

test("newer external On cancels a queued local Off", async () => {
  const { app, tv } = fixture(); await Promise.resolve();
  const off = app.explicitOff();
  app.observeTvEvent({ type: "intent", action: "on", origin: "ha-dashboard" });
  await off; assert.equal(tv.calls.length, 0); app.stop();
});

test("unconfirmed wake has a bounded deadline and no power retries", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const tv = new Television(), desktop = new Desktop(), reasons: string[] = [], diagnostics: string[] = [];
  const app = new TvAutomation({ enabled: true, backend: tv, platform: desktop, powerConfirmationMs: 2000,
    onPause: reason => { reasons.push(reason); }, onDiagnostic: value => diagnostics.push(value) });
  app.start(); await Promise.resolve(); await app.deliberateOn();
  app.observeTvEvent({ type: "status", status: "standby" });
  t.mock.timers.tick(1999); assert.equal(reasons.length, 0);
  t.mock.timers.tick(1); assert.deepEqual(reasons, ["observed-standby"]);
  assert.ok(diagnostics.some(value => value.includes("not confirmed")));
  assert.deepEqual(tv.calls.map(call => call.action), ["on"]); app.stop();
});

test("status poll begun before newer confirmed On cannot replay stale standby", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const { app, tv, pauses } = fixture(); await Promise.resolve(); await app.deliberateOn();
  let complete!: (status: TvStatus) => void;
  tv.status = () => new Promise(resolve => { complete = resolve; });
  t.mock.timers.tick(15_000);
  app.observeTvEvent({ type: "status", status: "on" });
  complete("standby"); await Promise.resolve();
  assert.equal(pauses(), 0); app.stop();
});

test("explicit power dispatch failure rejects so callers can report failure or use their fallback", async () => {
  const { app, tv, diagnostics, pauseReasons } = fixture(); await Promise.resolve(); tv.fail = true;
  await assert.rejects(app.deliberateOn(), /TV on request failed/);
  await assert.rejects(app.explicitOff(), /TV off request failed/);
  assert.deepEqual(tv.calls.map(call => call.action), ["on", "off"]);
  assert.deepEqual(pauseReasons, ["explicit-off"]);
  assert.equal(diagnostics.length, 2);
  await app.handleResume(); assert.equal(tv.calls.length, 2); app.stop();
});

test("idle and resume dispatch failures are reported and contained without automatic retries", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { app, tv, diagnostics } = fixture(); await Promise.resolve();
  tv.fail = true; t.mock.timers.tick(300_000);
  await assert.doesNotReject(app.handleIdle());
  assert.equal(diagnostics.length, 1); assert.match(diagnostics[0]!, /TV off request failed/);
  tv.fail = false; await app.handleIdle();
  tv.fail = true; await assert.doesNotReject(app.handleResume());
  assert.deepEqual(tv.calls.map(call => call.action), ["off", "off", "on"]);
  assert.equal(diagnostics.length, 2); assert.match(diagnostics[1]!, /TV on request failed/);
  await app.handleResume(); assert.equal(tv.calls.length, 3); app.stop();
});
