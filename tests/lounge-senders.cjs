"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { decodeReceiverQueue } = require("./lounge-queue.cjs");
const BASE = "https://www.youtube.com/api/lounge";
const argv = process.argv.slice(2);
const allowed = new Set(["--dial-url", "--receiver-name", "--out", "--mode", "--theme", "--video", "--replacement-video"]);
const values = {};
for (let i = 0; i < argv.length; i += 2) {
  if (!allowed.has(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith("--")) {
    console.error(JSON.stringify({ kind: "failure", stage: "InvalidArguments" }));
    process.exit(2);
  }
  values[argv[i]] = argv[i + 1];
}
const dialUrl = values["--dial-url"], expectedName = values["--receiver-name"] || "YouTubeTV Test", mode = values["--mode"] || "playback";
const mutedMusic = mode === "muted-music";
const theme = values["--theme"] || (mutedMusic ? "m" : "cl");
if (!dialUrl || !values["--out"] || !["playback", "connect-only", "muted-music"].includes(mode)
    || !["cl", "m"].includes(theme) || (mutedMusic && theme !== "m")) {
  console.error(JSON.stringify({ kind: "failure", stage: "MissingOrInvalidArguments" }));
  process.exit(2);
}
let target;
try { target = new URL(dialUrl); }
catch { console.error(JSON.stringify({kind: "failure", stage: "InvalidDialEndpoint"})); process.exit(2); }
if (target.protocol !== "http:" || target.username || target.password || target.pathname !== "/dial/apps/YouTube") {
  console.error(JSON.stringify({ kind: "failure", stage: "InvalidDialEndpoint" }));
  process.exit(2);
}
const directory = path.resolve(values["--out"]);
fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
fs.chmodSync(directory, 0o700);
const rawPath = path.join(directory, "raw.jsonl"), safePath = path.join(directory, "events.jsonl");
for (const file of [rawPath, safePath]) {
  const fd = fs.openSync(file, "a", 0o600);
  fs.fchmodSync(fd, 0o600);
  fs.closeSync(fd);
}
const started = Date.now(), identities = new Map(), videos = new Map();
// Album-art tracks keep the video out of WebKit's viewport during playback.
const [first, secondVideo] = mutedMusic ? ["lYBUbBu4W08", "5w3rRFWzjcM"]
  : theme === "m" ? ["dQw4w9WgXcQ", "4fndeDfaWCg"] : ["aqz-KE-bpKQ", "jNQXAC9IVRw"];
const firstVideo = values["--video"] || first;
if (!/^[A-Za-z0-9_-]{11}$/.test(firstVideo) || firstVideo === secondVideo) {
  console.error(JSON.stringify({ kind: "failure", stage: "InvalidFirstVideo" })); process.exit(2);
}
videos.set(firstVideo, "video-A");
videos.set(secondVideo, "video-B");
// Reuse the known playable public video by default; replacing the queue and seeking
// avoids making final-departure continuity depend on another video's availability.
const replacementVideo = values["--replacement-video"] || firstVideo;
if (!/^[A-Za-z0-9_-]{11}$/.test(replacementVideo)) {
  console.error(JSON.stringify({kind: "failure", stage: "InvalidReplacementVideo"})); process.exit(2);
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function raw(kind, data) {
  fs.appendFileSync(rawPath, JSON.stringify({ ms: Date.now() - started, kind, ...data }) + "\n", { mode: 0o600 });
}
function safe(kind, data = {}) {
  const row = { ms: Date.now() - started, kind, ...data };
  fs.appendFileSync(safePath, JSON.stringify(row) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(row));
}
function parseJson(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return void 0;
  }
}
function videoAlias(value) {
  if (!value) return void 0;
  if (!videos.has(value)) videos.set(value, "video-" + (videos.size + 1));
  return videos.get(value);
}
// BrowserChannel uses decimal-length-prefixed JSON frames, not one JSON body.
class Frames {
  constructor(emit) {
    this.buffer = "";
    this.emit = emit;
  }
  push(text) {
    this.buffer += text;
    while (this.buffer.length) {
      this.buffer = this.buffer.replace(/^\s*\n/, "");
      const match = this.buffer.match(/^(\d+)\n/);
      if (!match) break;
      const n = Number(match[1]), start = match[0].length;
      if (this.buffer.length < start + n) break;
      const text2 = this.buffer.slice(start, start + n);
      this.buffer = this.buffer.slice(start + n);
      this.emit(JSON.parse(text2));
    }
  }
}
async function request(url, options = {}) {
  const headers = { "Origin": "https://www.youtube.com", "User-Agent": "Mozilla/5.0 LoungeAutomation/1.0", ...options.headers };
  if (options.body instanceof URLSearchParams) headers["Content-Type"] = "application/x-www-form-urlencoded";
  const response = await fetch(url, { ...options, headers, credentials: "omit", signal: options.signal || AbortSignal.timeout(2e4) });
  return response;
}
class Sender {
  constructor(label) {
    this.label = label;
    this.id = randomUUID();
    identities.set(this.id, label);
    this.rid = 1;
    this.ofs = 0;
    this.aid = -1;
    this.playbackRevision = 0;
    this.state = { queue: [] };
    this.stopped = false;
  }
  common() {
    return { SID: this.sid, gsessionid: this.gsessionid, loungeIdToken: this.token, name: this.label, id: this.id, device: "REMOTE_CONTROL", app: "youtube-desktop", VER: "8", v: "2", AID: String(this.aid) };
  }
  event(frame) {
    if (!Array.isArray(frame)) return;
    for (const item of frame) {
      if (!Array.isArray(item) || !Array.isArray(item[1])) continue;
      const [aid, [name, params]] = item;
      this.aid = Math.max(this.aid, Number(aid));
      if (name === "c") this.sid = params;
      if (name === "S") this.gsessionid = params;
      raw("event", { sender: this.label, aid, name, params });
      if (name === "onVolumeChanged") this.mutedAtZero = String(params?.volume) === "0" && String(params?.muted) === "true";
      if (name === "playlistModified" && params?.videoIds !== void 0) this.state.queue = String(params.videoIds).split(",").filter(Boolean);
      if (name === "nowPlaying" || name === "onStateChange") {
        if (name === "nowPlaying" && !params?.videoId) {
          this.state = { queue: [], devices: this.state.devices };
        }
        if (params?.currentTimeSec !== undefined && params.currentTime === undefined) delete this.state.currentTime;
        if (params?.videoId && params.videoId !== this.state.videoId) {
          delete this.state.playabilityStatus;
          delete this.state.currentTime;
          delete this.state.currentTimeSec;
        }
        Object.assign(this.state, params);
        this.playbackRevision++;
        // Current TV receivers return the complete queue here; playlistModified
        // often carries only listId/firstVideoId and must not clear the queue.
        const expanded = decodeReceiverQueue(params?.mdxExpandedReceiverVideoIdList);
        if (expanded !== undefined) this.state.queue = expanded;
      }
      if (name === "loungeStatus") {
        const devices = parseJson(params?.devices);
        // Only a complete membership snapshot can authorize a playlist change.
        this.state.devices = Array.isArray(devices) && devices.every(d => d && typeof (d.id || d.name) === "string"
          && (d.id || d.name).trim() && (!d.type || typeof d.type === "string"))
          ? devices.map(d => ({ id: d.id || d.name, type: d.type || "REMOTE_CONTROL" })) : undefined;
      }
      const reduced = { sender: this.label, event: name, fields: params && typeof params === "object" ? Object.keys(params) : [] };
      if (name === "loungeScreenDisconnected" && typeof params?.reason === "string" && /^[A-Za-z_ -]{1,120}$/.test(params.reason))
        reduced.reason = params.reason;
      if (name === "playlistModified") reduced.queue = (this.state.queue || []).map(videoAlias);
      if (name === "nowPlaying" || name === "onStateChange") {
        reduced.video = videoAlias(params?.videoId);
        reduced.position = Number(params?.currentTime || params?.currentTimeSec || 0);
        reduced.state = params?.state;
      }
      if (name === "loungeStatus") reduced.controllers = (this.state.devices || []).filter((d) => d.type !== "LOUNGE_SCREEN").map((d) => identities.get(d.id) || "other-controller");
      if (!["noop", "c", "S"].includes(name)) safe("event", reduced);
    }
  }
  async pair() {
    const pairingCode = randomUUID();
    raw("identity", { sender: this.label, id: this.id, pairingCode });
    const launch = new URLSearchParams({ pairingCode, theme });
    const headers = {};
    if (theme === "m") {
      launch.set("dialLaunch", "watch");
      launch.set("topic", "music");
      headers.Origin = "package:com.google.android.apps.youtube.music";
    }
    const dialResponse = await request(dialUrl, { method: "POST", body: launch, headers });
    await dialResponse.text();
    if (dialResponse.status !== 201) throw new Error("DialPairingFailed");
    safe("dial-paired", { sender: this.label, status: dialResponse.status });
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const response = await request(BASE + "/pairing/get_screen", { method: "POST", body: new URLSearchParams({ pairing_code: pairingCode }),
        signal: AbortSignal.timeout(Math.max(1, Math.min(20_000, deadline - Date.now()))) });
      const text = await response.text();
      raw("pair-result", { sender: this.label, status: response.status, body: text });
      if (response.ok) {
        const info = JSON.parse(text).screen;
        if (info?.loungeToken) {
          this.token = info.loungeToken;
          this.screenId = info.screenId;
          safe("paired", { sender: this.label });
          return;
        }
      }
      await delay(Math.max(0, Math.min(1000, deadline - Date.now())));
    }
    throw new Error("PairingTimedOut");
  }
  async connect() {
    const query = new URLSearchParams({ RID: String(this.rid++), VER: "8", CVER: "1", auth_failure_option: "send_error" });
    // A fresh identity is an explicit user connection. ui=false requests an
    // automatic reconnect, which requires a previously established sender theme.
    const body = new URLSearchParams({ app: "youtube-desktop", "mdx-version": "3", name: this.label, id: this.id, device: "REMOTE_CONTROL", capabilities: "que,dsdtr,atp,vsp", magnaKey: "cloudPairedDevice", ui: "true", theme, loungeIdToken: this.token });
    raw("bind-request", { sender: this.label, query: query.toString(), body: body.toString() });
    const response = await request(BASE + "/bc/bind?" + query, { method: "POST", body });
    const text = await response.text();
    raw("bind-response", { sender: this.label, status: response.status, body: text });
    if (!response.ok) throw new Error("BindFailed");
    new Frames((frame) => this.event(frame)).push(text);
    if (!this.sid || !this.gsessionid) throw new Error("MissingSessionIds");
    safe("connected", { sender: this.label, independentIdentity: true });
    this.pollTask = this.poll();
  }
  async poll() {
    while (!this.stopped) {
      this.abort = new AbortController();
      const timer = setTimeout(() => this.abort.abort(), 5e4);
      try {
        const query = new URLSearchParams({ ...this.common(), RID: "rpc", CI: "0", TYPE: "xmlhttp", t: "1" });
        const response = await request(BASE + "/bc/bind?" + query, { signal: this.abort.signal });
        if (!response.ok) {
          raw("poll-error", { sender: this.label, status: response.status, body: await response.text() });
          this.pollFailed = true;
          this.state.devices = undefined;
          safe("poll-error", { sender: this.label, status: response.status });
          return;
        }
        const frames = new Frames((frame) => this.event(frame)), decoder = new TextDecoder();
        for await (const chunk of response.body) {
          const text = decoder.decode(chunk, { stream: true });
          raw("poll-chunk", { sender: this.label, text });
          frames.push(text);
        }
        frames.push(decoder.decode());
      } catch (error) {
        if (!this.stopped) safe("poll-retry", { sender: this.label, errorClass: error.name });
      } finally {
        clearTimeout(timer);
      }
      if (!this.stopped) await delay(200);
    }
  }
  async command(action, parameters = {}, signal) {
    const query = new URLSearchParams({ ...this.common(), RID: String(this.rid++), CVER: "1" });
    const body = new URLSearchParams({ count: "1", ofs: String(this.ofs++), req0__sc: action });
    for (const [key, value] of Object.entries(parameters)) body.set("req0_" + key, String(value));
    raw("command-request", { sender: this.label, action, query: query.toString(), body: body.toString() });
    const response = await request(BASE + "/bc/bind?" + query, { method: "POST", body, signal });
    const text = await response.text();
    raw("command-response", { sender: this.label, action, status: response.status, body: text });
    safe("command", { sender: this.label, action, status: response.status });
    if (!response.ok) throw new Error("CommandFailed");
  }
  snapshot() {
    return { sender: this.label, video: videoAlias(this.state.videoId), queue: (this.state.queue || []).map(videoAlias), position: Number(this.state.currentTime ?? this.state.currentTimeSec ?? 0), state: this.state.state, playabilityStatus: typeof this.state.playabilityStatus === "string" ? this.state.playabilityStatus : void 0, controllers: (this.state.devices || []).filter((d) => d.type !== "LOUNGE_SCREEN").map((d) => identities.get(d.id) || "other-controller") };
  }
  // TYPE=terminate is an explicit Lounge departure, never a DIAL DELETE.
  async disconnect() {
    if (this.terminated) return;
    this.stopped = true;
    this.abort?.abort();
    await this.pollTask;
    if (!this.sid) return;
    const query = new URLSearchParams({ ...this.common(), RID: String(this.rid++), CVER: "1", auth_failure_option: "send_error" });
    const response = await request(BASE + "/bc/bind?" + query, { method: "POST", body: new URLSearchParams({ ui: "", TYPE: "terminate", clientDisconnectReason: "MDX_SESSION_DISCONNECT_REASON_DISCONNECTED_BY_USER" }) });
    raw("disconnect-response", { sender: this.label, status: response.status, body: await response.text() });
    safe("disconnected", { sender: this.label, status: response.status });
    if (!response.ok) throw new Error("DisconnectFailed");
    this.terminated = true;
  }
}
(async () => {
  const description = await request(new URL("/description.xml", dialUrl));
  const xml = await description.text();
  const encodedName = expectedName.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
  if (!description.ok || !xml.includes("<friendlyName>" + encodedName + "</friendlyName>")) throw new Error("WrongReceiverName");
  safe("target-confirmed", { receiverNameMatched: true, mode, theme });
  const a = new Sender("Automated Sender A"), b = new Sender("Automated Sender B");
  const snapshots = [], assertions = [];
  function persist() {
    fs.writeFileSync(path.join(directory, "summary.json"), JSON.stringify({ snapshots, assertions }, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(path.join(directory, "summary.json"), 0o600);
  }
  function verify(name, condition) {
    assertions.push({ name, passed: !!condition });
    safe("assertion", { name, passed: !!condition });
    persist();
    if (!condition) throw new Error(name);
  }
  function checkpoint(phase) {
    const entry = { phase, a: a.snapshot(), b: b.snapshot() };
    snapshots.push(entry);
    safe("checkpoint", entry);
    persist();
  }
  const exactMembers = (sender, expected) => {
    const devices = sender.state.devices;
    if (!devices) return false;
    const ids = devices.filter(d => d.type !== "LOUNGE_SCREEN").map(d => d.id);
    return ids.length === expected.length && expected.every(member => ids.includes(member.id));
  };
  const sameQueue = (left, right) => left.length === right.length && left.every((id, i) => right[i] === id);
  const isPlaying = (sender, video) => sender.state.videoId === video && String(sender.state.state) === "1"
    && sender.state.playabilityStatus === "OK";
  const position = sender => Number(sender.state.currentTime ?? sender.state.currentTimeSec);
  async function waitFor(name, condition, { timeout = 15_000, refresh = [], query = "getNowPlaying" } = {}) {
    const deadline = Date.now() + timeout;
    let nextRefresh = 0;
    while (Date.now() < deadline) {
      if ([a, b].some(sender => !sender.stopped && sender.pollFailed)) throw new Error("LoungePollFailed");
      if (condition()) return;
      if (refresh.length && Date.now() >= nextRefresh) {
        const signal = AbortSignal.timeout(Math.max(1, Math.min(20_000, deadline - Date.now())));
        await Promise.all(refresh.map(sender => sender.command(query, {}, signal)));
        nextRefresh = Date.now() + 1500;
      }
      await delay(Math.max(0, Math.min(200, deadline - Date.now())));
    }
    checkpoint(name + "-timeout");
    verify(name, false);
  }
  async function membership(observers, members, label) {
    await waitFor(label, () => {
      if (observers.some(observer => observer.state.devices?.some(d => d.type !== "LOUNGE_SCREEN" && !identities.has(d.id))))
        throw new Error("UnexpectedController");
      return observers.every(observer => exactMembers(observer, members));
    });
  }

  const startedVideos = new Set();
  try {
    const startupDeadline = Date.now() + 45_000;
    while (true) {
      const remaining = startupDeadline - Date.now();
      if (remaining <= 0) throw new Error("ReceiverReadinessTimedOut");
      const response = await request(dialUrl, { signal: AbortSignal.timeout(Math.min(remaining, 20_000)) });
      const service = await response.text();
      if (response.ok && /<state>running<\/state>/.test(service)) break;
      await delay(Math.max(0, Math.min(500, startupDeadline - Date.now())));
    }
    await a.pair();
    await a.connect();
    await membership([a], [a], "ExclusiveInitialController");
    checkpoint("A-connected");
    let before, beforeTime;
    if (mode !== "connect-only") {
      verify("ExclusiveInitialController", exactMembers(a, [a]));
      await a.command("setPlaylist", { videoId: firstVideo, videoIds: firstVideo + "," + secondVideo, currentIndex: 0, currentTime: 30 });
      startedVideos.add(firstVideo);
      startedVideos.add(secondVideo);
      // Registration and transport ACKs precede media startup. Take two real player positions.
      let firstPosition;
      await waitFor("InitialPlaybackAndQueue", () => {
        if (!isPlaying(a, firstVideo) || !(position(a) >= 30) || !sameQueue(a.state.queue, [firstVideo, secondVideo])) return false;
        firstPosition ??= position(a);
        return position(a) > firstPosition;
      }, { timeout: 55_000, refresh: [a] });
      before = a.snapshot();
      beforeTime = Date.now();
      checkpoint("A-playing-before-B");
      verify("InitialVideoPlaying", before.video === "video-A" && isPlaying(a, firstVideo) && before.position > firstPosition);
      verify("InitialQueueHasTwoVideos", sameQueue(before.queue, ["video-A", "video-B"]));
      if (mutedMusic) {
        await a.command("setVolume", { volume: 0, muted: true });
        // The first volume event can precede the system mixer's acknowledgment.
        await waitFor("MutedAtZero", () => a.mutedAtZero, { refresh: [a], query: "getVolume" });
        const mutedPosition = position(a);
        await waitFor("CurrentSongAdvancesMuted", () => isPlaying(a, firstVideo) && position(a) > mutedPosition + 3,
          { refresh: [a] });
        checkpoint("current-song-muted");
        await a.command("next");
        // A suspended WebKit pipeline can still emit 'playing' at time zero.
        await waitFor("NextSongAdvancesMuted", () => isPlaying(a, secondVideo) && position(a) > 3,
          { timeout: 55_000, refresh: [a] });
        checkpoint("next-song-muted");
        verify("OutputStayedMutedAtZero", a.mutedAtZero);
        return;
      }
    }

    await b.pair();
    await b.connect();
    await membership([a, b], [a, b], "TwoIndependentControllers");
    verify("TwoIndependentControllers", a.id !== b.id && a.screenId === b.screenId && exactMembers(a, [a, b]) && exactMembers(b, [a, b]));
    let replaced;
    if (mode === "playback") {
      await waitFor("JoinedPlaybackAndQueue", () => isPlaying(b, firstVideo) && position(b) > before.position
        && sameQueue(b.state.queue, [firstVideo, secondVideo]), { timeout: 30_000 });
      checkpoint("B-joined-without-play");
      const joined = b.snapshot();
      verify("JoinRetainsCurrentVideo", joined.video === before.video && isPlaying(b, firstVideo));
      verify("JoinRetainsQueue", sameQueue(joined.queue, before.queue));
      // Pairing can take longer on a cold receiver. A jump beyond elapsed wall time is still a seek.
      verify("JoinPositionAdvances", joined.position > before.position && joined.position <= before.position + (Date.now() - beforeTime) / 1000 + 5);
      verify("ExclusiveBeforeReplacement", exactMembers(a, [a, b]) && exactMembers(b, [a, b]));
      const listId = b.state.listId;
      verify("SharedActiveQueue", typeof listId === "string" && !!listId && listId === a.state.listId);
      const revisions = [a.playbackRevision, b.playbackRevision];
      // Android sends PLAYLIST_SET with the active list ID for a playlist replacement.
      // Keep the old queue in place until the replacement request reaches the receiver.
      await b.command("setPlaylist", {
        listId, videoId: replacementVideo, videoIds: replacementVideo, currentIndex: 0, currentTime: 0,
        eventDetails: JSON.stringify({ eventType: "PLAYLIST_SET", videoIds: [replacementVideo] }),
        sourceDeviceType: "REMOTE_CONTROL", videoEntry: JSON.stringify({ videoId: replacementVideo }),
        audioOnly: theme === "m", playbackState: "PLAYING", prioritizeMobileSenderPlaybackStateOnConnection: true,
      });
      startedVideos.add(replacementVideo);
      // Asking for nowPlaying would hide a missing push to the first controller.
      await waitFor("BothControllersReceiveReplacement", () => [a, b].every((sender, index) =>
        sender.playbackRevision > revisions[index] && isPlaying(sender, replacementVideo)
        && sameQueue(sender.state.queue, [replacementVideo])), { timeout: 55_000 });
      checkpoint("B-replaced-queue");
      replaced = b.snapshot();
      verify("DeliberatePlayAppliesRequestedVideo", a.snapshot().video === videoAlias(replacementVideo) && replaced.video === videoAlias(replacementVideo));
      verify("DeliberateReplacementKeepsOnlyRequestedVideo", [a, b].every(sender => sameQueue(sender.state.queue, [replacementVideo])));
      verify("ReplacementVideoPlaying", isPlaying(b, replacementVideo));
    } else {
      checkpoint("B-connected");
    }

    await a.disconnect();
    await membership([b], [b], "FirstDepartureKeepsRemainingController");
    verify("FirstDepartureKeepsRemainingController", exactMembers(b, [b]));
    if (mode === "playback") {
      // Measure from confirmed departure, so a last update from before A left cannot pass.
      const departurePosition = Math.max(position(b), replaced.position);
      await waitFor("PlaybackAfterDeparture", () => isPlaying(b, replacementVideo) && position(b) > departurePosition
        && sameQueue(b.state.queue, [replacementVideo]), { timeout: 20_000, refresh: [b] });
      verify("FirstDepartureKeepsPlaybackMoving", b.snapshot().video === replaced.video && position(b) > departurePosition);
      verify("FirstDepartureKeepsQueue", sameQueue(b.snapshot().queue, replaced.queue));
    }
    checkpoint("A-left-B-remains");
    await b.disconnect();
    checkpoint("B-left-final");
  } catch (error) {
    if (startedVideos.size) {
      // Pause only media observed from an accepted test playlist, while our controllers still own the session.
      const candidates = [b, a].filter(sender => sender.sid && !sender.terminated);
      const foreign = candidates.some(sender => sender.state.devices?.some(d => d.type !== "LOUNGE_SCREEN" && !identities.has(d.id))
        || (sender.state.videoId && !startedVideos.has(sender.state.videoId)));
      if (!foreign) {
        for (const sender of candidates.filter(sender => startedVideos.has(sender.state.videoId)
          && sender.state.devices?.some(d => d.id === sender.id))) {
          try { await sender.command("pause"); break; }
          catch { safe("cleanup-pause-failed", { sender: sender.label }); }
        }
      }
    }
    throw error;
  } finally {
    await Promise.allSettled([a.disconnect(), b.disconnect()]);
  }
})().catch((error) => {
  raw("failure", { errorClass: error.name, stack: error.stack });
  safe("failure", { errorClass: error.name, stage: error.message && /^[A-Za-z]+$/.test(error.message) ? error.message : "TransportFailure" });
  process.exitCode = 1;
});
