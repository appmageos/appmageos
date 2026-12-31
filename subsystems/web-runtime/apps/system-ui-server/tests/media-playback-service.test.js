// "what's playing" and "pause the music" work for any player on the session bus (MPRIS).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import dbus from "../src/server/helpers/dbus.js";
import MediaPlaybackService, { describe, pickActive } from "../src/server/services/MediaPlaybackService.js";

const V = (sig, v) => new dbus.Variant(sig, v);

/** A session bus with MPRIS players whose methods change their own state, like real players. */
function fakeBus(players) {
  const bus = new EventEmitter();
  bus.calls = [];
  const owner = (name) => `:1.${Object.keys(players).indexOf(name) + 10}`;
  const signal = (name) => bus.emit("message", { type: 4, sender: owner(name), path: "/org/mpris/MediaPlayer2", interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged",
    body: ["org.mpris.MediaPlayer2.Player", { PlaybackStatus: V("s", players[name].status), Metadata: V("a{sv}", meta(players[name])) }, []] });
  const meta = (p) => ({ "xesam:title": V("s", p.tracks[p.track]), "xesam:artist": V("as", [p.artist]), "mpris:length": V("x", 200_000_000n) });
  bus.call = async (msg) => {
    bus.calls.push(`${msg.destination} ${msg.member}`);
    const p = players[msg.destination];
    if (msg.member === "ListNames") return { body: [["org.freedesktop.DBus", "org.mpris.MediaPlayer2.playerctld", ...Object.keys(players)]] };
    if (msg.member === "GetNameOwner") return { body: [owner(msg.body[0])] };
    if (msg.member === "AddMatch") return { body: [] };
    if (msg.member === "GetAll" && msg.body[0] === "org.mpris.MediaPlayer2") return { body: [{ Identity: V("s", p.identity) }] };
    if (msg.member === "GetAll") return { body: [{ PlaybackStatus: V("s", p.status), Metadata: V("a{sv}", meta(p)), Position: V("x", 42_000_000n), Volume: V("d", p.volume), CanGoNext: V("b", true), CanSeek: V("b", true) }] };
    if (msg.member === "Get") return { body: [V("x", 61_000_000n)] };
    if (msg.member === "Pause") { p.status = "Paused"; signal(msg.destination); return { body: [] }; }
    if (msg.member === "Play") { p.status = "Playing"; signal(msg.destination); return { body: [] }; }
    if (msg.member === "PlayPause") { p.status = p.status === "Playing" ? "Paused" : "Playing"; signal(msg.destination); return { body: [] }; }
    if (msg.member === "Next") { p.track = (p.track + 1) % p.tracks.length; signal(msg.destination); return { body: [] }; }
    if (msg.member === "Set") { p.volume = msg.body[2].value; return { body: [] }; }
    if (msg.member === "Seek") { p.seeked = msg.body[0]; return { body: [] }; }
    throw new Error(`unexpected ${msg.member}`);
  };
  bus.disconnect = () => {};
  return bus;
}

async function serviceWith(players) {
  const bus = fakeBus(players);
  const emitted = [];
  const service = new MediaPlaybackService({ io: { emit: (e, d) => emitted.push([e, d]) } }, { busFactory: () => bus });
  await service.connect();
  return { service, bus, emitted };
}

test("what's playing: the playing player first, with title, artist and a fresh position", async () => {
  const { service, bus } = await serviceWith({
    "org.mpris.MediaPlayer2.spotify": { identity: "Spotify", status: "Paused", tracks: ["Old Song"], track: 0, artist: "A", volume: 0.5 },
    "org.mpris.MediaPlayer2.chromium.instance42": { identity: "Chromium", status: "Playing", tracks: ["Lo-fi beats"], track: 0, artist: "Lofi Girl", volume: 1 },
  });
  const now = await service.nowPlaying();
  assert.equal(now.playing, true);
  assert.equal(now.active.name, "Chromium");
  assert.equal(now.active.title, "Lo-fi beats");
  assert.equal(now.active.artist, "Lofi Girl");
  assert.equal(now.active.positionSeconds, 61, "Position is read at the time of asking (MPRIS never signals it)");
  assert.equal(now.active.lengthSeconds, 200);
  assert.equal(now.players.length, 2, "playerctld's copy of the active player is not counted again");
  assert.ok(!bus.calls.some((c) => c.startsWith("org.mpris.MediaPlayer2.playerctld")));
  assert.equal((await service.nowPlaying({ player: "spotify" })).active.title, "Old Song", "a player named in the request");
});

test("control: pause, next, volume and seek act on the active player and are confirmed by it", async () => {
  const players = { "org.mpris.MediaPlayer2.vlc": { identity: "VLC", status: "Playing", tracks: ["One", "Two"], track: 0, artist: "B", volume: 0.8 } };
  const { service, emitted } = await serviceWith(players);
  const paused = await service.control({ action: "pause" });
  assert.deepEqual([paused.ok, paused.verified, paused.now.status], [true, true, "paused"]);
  assert.ok(emitted.some(([e, d]) => e === "media-playback-changed" && d.active?.status === "paused"), "the desktop hears the change");
  assert.equal((await service.control({ action: "next" })).now.title, "Two");
  assert.equal((await service.control({ action: "volume", volume: 30 })).ok, true);
  assert.equal(players["org.mpris.MediaPlayer2.vlc"].volume, 0.3);
  await service.control({ action: "seek", seconds: -30 });
  assert.equal(players["org.mpris.MediaPlayer2.vlc"].seeked, -30_000_000n);
});

test("nothing open: says so instead of claiming", async () => {
  const { service } = await serviceWith({});
  assert.equal((await service.nowPlaying()).active, null);
  assert.equal((await service.control({ action: "pause" })).code, "NOTHING_PLAYING");
});

test("players come and go with their bus names", async () => {
  const players = { "org.mpris.MediaPlayer2.mpv": { identity: "mpv", status: "Playing", tracks: ["Clip"], track: 0, artist: "C", volume: 1 } };
  const { service, bus } = await serviceWith(players);
  assert.equal(service.snapshot().players.length, 1);
  bus.emit("message", { member: "NameOwnerChanged", interface: "org.freedesktop.DBus", body: ["org.mpris.MediaPlayer2.mpv", ":1.10", ""] });
  await new Promise((r) => setImmediate(r));
  assert.equal(service.snapshot().players.length, 0);
});

test("describe and pickActive follow the MPRIS fields", () => {
  const d = describe("org.mpris.MediaPlayer2.firefox.instance_1_2", { Identity: "Firefox" }, { PlaybackStatus: "Paused", Metadata: { "xesam:title": "Talk", "xesam:artist": "X" }, Volume: 0.25 });
  assert.deepEqual([d.player, d.name, d.status, d.volume], ["firefox.instance_1_2", "Firefox", "paused", 25]);
  const older = { state: { status: "playing", player: "a" }, startedAt: 1, changedAt: 5 };
  const newer = { state: { status: "playing", player: "b" }, startedAt: 2, changedAt: 3 };
  assert.equal(pickActive([older, newer]), newer, "the most recent to start playing");
  assert.equal(pickActive([{ state: { status: "paused", player: "p" }, startedAt: 0, changedAt: 9 }, { state: { status: "stopped", player: "q" }, startedAt: 0, changedAt: 1 }]).state.player, "p");
});

test("our own app's player: reported by the app, found, controlled through the app, confirmed by its next report", async () => {
  const { service, bus, emitted } = await serviceWith({});
  // The Media app plays a video; WebKit published no MPRIS player for it (live, 2026-12-05).
  service.report({ appId: "org.appmage.Media", name: "Media", status: "playing", title: "Agentic AI short", position: 10, length: 74, volume: 0 });
  const now = await service.nowPlaying();
  assert.deepEqual([now.playing, now.active.name, now.active.title, now.active.lengthSeconds], [true, "Media", "Agentic AI short", 74]);
  assert.ok(!bus.calls.some((c) => c.includes("Properties Get")), "no bus read for an app player");
  // The app obeys the control event and reports again.
  const pausing = service.control({ action: "pause" });
  await new Promise((r) => setTimeout(r, 20));
  const sent = emitted.find(([e]) => e === "media-playback-control");
  assert.deepEqual(sent?.[1], { appId: "org.appmage.Media", action: "pause" });
  service.report({ appId: "org.appmage.Media", name: "Media", status: "paused", title: "Agentic AI short", position: 11, length: 74 });
  const paused = await pausing;
  assert.deepEqual([paused.ok, paused.verified, paused.now.status], [true, true, "paused"]);
});

test("an app that does not act is not reported as done; one that closes is gone", async () => {
  const { service } = await serviceWith({});
  service.report({ appId: "org.appmage.Media", status: "playing", title: "Song", position: 0, length: 100 });
  const result = await service.control({ action: "pause" });
  assert.deepEqual([result.ok, result.code], [false, "NOT_CONFIRMED"]);
  service.report({ appId: "org.appmage.Media", status: "none" });
  assert.equal((await service.nowPlaying()).active, null);
  service.report({ appId: "org.appmage.Media", status: "paused", title: "Old" });
  service.appPlayers.get("org.appmage.Media").report.at -= 61000;
  assert.equal((await service.nowPlaying()).active, null, "silent for 60 s: the window went away");
});

test("sound that goes on after the Media app was closed can still be paused", async () => {
  const { service } = await serviceWith({});
  const engine = { state: { status: "playing", track: { title: "Radio" }, position: 5 }, getPlaybackState() { return this.state; },
    pauseTrack() { this.state.status = "paused"; }, resumeTrack() { this.state.status = "playing"; }, stopTrack() { this.state = { status: "idle", track: null }; } };
  service.appServer.getService = async (name) => (name === "AudioEngineService" ? engine : null);
  assert.equal((await service.control({ action: "toggle" })).ok, true);
  assert.equal(engine.state.status, "paused");
  assert.equal((await service.control({ action: "toggle", player: "org.appmage.Media" })).ok, true);
  assert.equal(engine.state.status, "playing");
  assert.equal((await service.control({ action: "next" })).code, "NOT_SUPPORTED", "one track, no queue");
  assert.equal((await service.control({ action: "pause", player: "Spotify" })).code, "NOTHING_PLAYING");
  await service.control({ action: "stop" });
  assert.equal((await service.control({ action: "toggle" })).code, "NOTHING_PLAYING");
});

const soundEngine = (status) => ({ state: { status, track: { title: "Radio" }, position: 5 }, getPlaybackState() { return { ...this.state }; },
  pauseTrack() { this.state.status = "paused"; }, resumeTrack() { this.state.status = "playing"; } });

test("sound that is playing comes before a paused browser tab", async () => {
  const tab = { identity: "Chromium", status: "Paused", tracks: ["Video"], track: 0, artist: "X", volume: 1 };
  const { service } = await serviceWith({ "org.mpris.MediaPlayer2.chromium.instance1": tab });
  const engine = soundEngine("playing");
  service.appServer.getService = async (name) => (name === "AudioEngineService" ? engine : null);
  assert.equal((await service.control({ action: "toggle" })).player, "Media");
  assert.deepEqual([engine.state.status, tab.status], ["paused", "Paused"]);
  assert.equal((await service.control({ action: "toggle" })).player, "Chromium", "both paused: the player that is open");
  assert.deepEqual([engine.state.status, tab.status], ["paused", "Playing"]);
});

test("the Media window went away without saying so: the key still reaches its sound", { timeout: 15_000 }, async () => {
  const { service } = await serviceWith({});
  const engine = soundEngine("playing");
  service.appServer.getService = async (name) => (name === "AudioEngineService" ? engine : null);
  service.report({ appId: "org.appmage.Media", name: "Media", status: "playing", title: "Radio", position: 1, length: 74 });
  assert.equal((await service.control({ action: "toggle" })).ok, true);
  assert.equal(engine.state.status, "paused");
  const next = await service.control({ action: "next" });
  assert.equal(next.code, "NOT_CONFIRMED", "Media may be open on its last track: it is not called closed");
});

test("WebKit's copy of our page is not listed twice", async () => {
  const { service } = await serviceWith({
    "org.mpris.MediaPlayer2.com.appmage.shell.desktop.Sandboxed.instance-45": { identity: "shell", status: "Playing", tracks: ["Agentic AI short"], track: 0, artist: "X", volume: 1 },
    "org.mpris.MediaPlayer2.spotify": { identity: "Spotify", status: "Paused", tracks: ["Other"], track: 0, artist: "Y", volume: 1 },
  });
  service.report({ appId: "org.appmage.Media", name: "Media", status: "playing", title: "Agentic AI short", position: 1, length: 74 });
  assert.deepEqual((await service.nowPlaying()).players.map((p) => p.name).sort(), ["Media", "Spotify"]);
});
