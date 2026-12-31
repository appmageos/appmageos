// What is playing now, from every player on the session bus (MPRIS 2.2: browsers and
// WebKitGTK pages via their media session, our Media app, Spotify, mpv ...), and control of it.
// One source for the Assistant, the panel media widget and the lock screen.
//
// First-party apps report their own players (report()): WebKit publishes MPRIS for our pages only
// sometimes (live 2026-12-05: an autoplayed or app-started video in the Media app often never got a
// bus name, a page play() after a pause did). Their controls go back to the app as an event and are
// confirmed by its next report. Other apps (Chromium, Firefox, Spotify, mpv) come from MPRIS.
//
// Plain D-Bus messages, not proxy objects: a failed getProxyObject left dbus-next's bus unusable
// (see voip/BaresipControl.js), and players come and go all the time. Change comes from signals
// (NameOwnerChanged, PropertiesChanged); only Position, which MPRIS never signals, is read on demand.
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import dbus from "../helpers/dbus.js";
import { holdBus, sessionBus } from "../helpers/system-bus.js";

const MEDIA = "org.appmage.Media";
const PREFIX = "org.mpris.MediaPlayer2.";
const PATH = "/org/mpris/MediaPlayer2";
const ROOT = "org.mpris.MediaPlayer2";
const PLAYER = "org.mpris.MediaPlayer2.Player";
const PROPS = "org.freedesktop.DBus.Properties";
// playerctld re-publishes whichever player it thinks is active; listing it too would count that
// player twice.
const PROXIES = new Set(["org.mpris.MediaPlayer2.playerctld"]);
const ACTIONS = { play: "Play", pause: "Pause", toggle: "PlayPause", next: "Next", previous: "Previous", stop: "Stop" };

const plain = (v) => {
  if (v instanceof dbus.Variant) return plain(v.value);
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
};

/** One player's state from its MPRIS properties (Metadata keys as the spec names them). */
export function describe(name, root = {}, player = {}) {
  const m = player.Metadata || {};
  const artists = Array.isArray(m["xesam:artist"]) ? m["xesam:artist"] : (m["xesam:artist"] ? [m["xesam:artist"]] : []);
  const us = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v / 1e6) : null);
  return {
    player: name.slice(PREFIX.length),
    name: root.Identity || name.slice(PREFIX.length).split(".")[0],
    desktopEntry: root.DesktopEntry || null,
    status: ["Playing", "Paused", "Stopped"].includes(player.PlaybackStatus) ? player.PlaybackStatus.toLowerCase() : "stopped",
    title: m["xesam:title"] || null,
    artist: artists.join(", ") || null,
    album: m["xesam:album"] || null,
    url: m["xesam:url"] || null,
    artUrl: m["mpris:artUrl"] || null,
    lengthSeconds: us(m["mpris:length"]),
    positionSeconds: us(player.Position),
    volume: Number.isFinite(player.Volume) ? Math.round(player.Volume * 100) : null,
    can: { play: player.CanPlay !== false, pause: player.CanPause !== false, next: player.CanGoNext === true, previous: player.CanGoPrevious === true, seek: player.CanSeek === true, control: player.CanControl !== false },
  };
}

/** A player reported by one of our apps, shaped like describe(); position moves on while playing. */
export function describeApp(r, now = Date.now()) {
  const playing = r.status === "playing";
  const moved = playing && Number.isFinite(r.position) ? r.position + (now - r.at) / 1000 : r.position;
  const len = Number.isFinite(r.length) && r.length > 0 ? Math.round(r.length) : null;
  return {
    player: r.appId, name: r.name || r.appId, desktopEntry: r.appId,
    status: ["playing", "paused"].includes(r.status) ? r.status : "stopped",
    title: r.title || null, artist: r.artist || null, album: r.album || null, url: null, artUrl: null,
    lengthSeconds: len, positionSeconds: Number.isFinite(moved) ? Math.round(len ? Math.min(moved, len) : moved) : null,
    volume: Number.isFinite(r.volume) ? Math.round(r.volume) : null,
    can: { play: true, pause: true, next: true, previous: true, seek: r.canSeek !== false, control: true },
  };
}

/**
 * The player a request means, like playerctld: one that is playing (the most recent to start),
 * else the most recently changed one. `want` narrows by name ("spotify", "browser").
 */
export function pickActive(players, want = null) {
  let list = [...players];
  if (want) {
    const w = String(want).toLowerCase();
    list = list.filter((p) => [p.state.player, p.state.name, p.state.desktopEntry].some((x) => String(x || "").toLowerCase().includes(w)));
  }
  const playing = list.filter((p) => p.state.status === "playing").sort((a, b) => b.startedAt - a.startedAt);
  if (playing.length) return playing[0];
  return list.sort((a, b) => b.changedAt - a.changedAt)[0] || null;
}

export default class MediaPlaybackService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.players = new Map(); // well-known name -> { owner, root, props, state, startedAt, changedAt }
    this.appPlayers = new Map(); // appId -> { report, state, startedAt, changedAt } (report())
    this.owners = new Map(); // unique name (":1.42") -> well-known name
    this.waiting = new Set(); // control() waits for an app's next report
    this.bus = null;
    this.busFactory = config.busFactory || (() => sessionBus());
    this.held = null;
    this.retryMs = config.retryMs;
  }

  async initialize() {
    void this.connect();
  }

  async destroy() {
    this.held?.close();
    this.held = this.bus = null;
  }

  call(destination, iface, member, signature = "", body = [], path = PATH) {
    if (!this.bus) return Promise.reject(new Error("the session bus is not connected"));
    return this.bus.call(new dbus.Message({ destination, path, interface: iface, member, signature, body }));
  }

  /** Settles after the first attempt; a lost bus is connected again by itself. */
  connect() {
    this.held ||= holdBus(this.busFactory, (bus) => this.watch(bus), { name: "media playback", retryMs: this.retryMs, onLost: () => this.forget() });
    return this.held.ready;
  }

  /** Without the bus nothing is known about its players. */
  forget() {
    this.bus = null;
    const had = this.players.size;
    this.players.clear();
    this.owners.clear();
    if (had) this.changed();
  }

  async watch(bus) {
    this.bus = bus;
    this.bus.on("message", (msg) => this.onMessage(msg).catch(() => {}));
    for (const rule of [
      `type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0namespace='org.mpris.MediaPlayer2'`,
      `type='signal',interface='${PROPS}',member='PropertiesChanged',path='${PATH}'`,
    ]) {
      await this.call("org.freedesktop.DBus", "org.freedesktop.DBus", "AddMatch", "s", [rule], "/org/freedesktop/DBus");
    }
    const names = (await this.call("org.freedesktop.DBus", "org.freedesktop.DBus", "ListNames", "", [], "/org/freedesktop/DBus")).body[0];
    await Promise.all(names.filter((n) => n.startsWith(PREFIX) && !PROXIES.has(n)).map((n) => this.add(n)));
  }

  async add(name) {
    try {
      const owner = (await this.call("org.freedesktop.DBus", "org.freedesktop.DBus", "GetNameOwner", "s", [name], "/org/freedesktop/DBus")).body[0];
      const [root, props] = await Promise.all([
        this.call(name, PROPS, "GetAll", "s", [ROOT]).then((r) => plain(r.body[0])).catch(() => ({})),
        this.call(name, PROPS, "GetAll", "s", [PLAYER]).then((r) => plain(r.body[0])).catch(() => ({})),
      ]);
      const now = Date.now();
      const entry = { owner, root, props, state: describe(name, root, props), changedAt: now, startedAt: props.PlaybackStatus === "Playing" ? now : 0 };
      this.players.set(name, entry);
      this.owners.set(owner, name);
      this.changed();
    } catch (error) {
      this.log.debug?.("Media playback: player not readable", { name, error: error.message });
    }
  }

  remove(name) {
    const entry = this.players.get(name);
    if (!entry) return;
    this.players.delete(name);
    this.owners.delete(entry.owner);
    this.changed();
  }

  async onMessage(msg) {
    if (msg.member === "NameOwnerChanged" && msg.interface === "org.freedesktop.DBus") {
      const [name, , newOwner] = msg.body;
      if (!name.startsWith(PREFIX) || PROXIES.has(name)) return;
      if (newOwner) await this.add(name); else this.remove(name);
      return;
    }
    if (msg.member === "PropertiesChanged" && msg.path === PATH) {
      const name = this.owners.get(msg.sender);
      const entry = name && this.players.get(name);
      if (!entry) return;
      const [iface, changed, invalidated] = msg.body;
      const values = plain(changed || {});
      if (iface === PLAYER) {
        const wasPlaying = entry.props.PlaybackStatus === "Playing";
        Object.assign(entry.props, values);
        // Metadata is a whole new map on a track change; a player may only invalidate it.
        if ((invalidated || []).length) {
          const fresh = await this.call(name, PROPS, "GetAll", "s", [PLAYER]).then((r) => plain(r.body[0])).catch(() => null);
          if (fresh) entry.props = fresh;
        }
        if (!wasPlaying && entry.props.PlaybackStatus === "Playing") entry.startedAt = Date.now();
      } else if (iface === ROOT) {
        Object.assign(entry.root, values);
      } else return;
      entry.state = describe(name, entry.root, entry.props);
      entry.changedAt = Date.now();
      this.changed();
    }
  }

  changed() {
    try { this.appServer?.io?.emit?.("media-playback-changed", this.snapshot()); } catch {}
  }

  /** Every player: our apps' own reports, then MPRIS ones that are not the same page again. */
  entries() {
    const now = Date.now();
    // An app re-reports every 20 s while open; one silent for 60 s closed without saying so.
    for (const [appId, p] of this.appPlayers) if (now - p.report.at > 60000) this.appPlayers.delete(appId);
    const apps = [...this.appPlayers.values()].map((p) => ({ ...p, state: describeApp(p.report, now) }));
    const titles = new Set(apps.map((p) => p.state.title).filter(Boolean));
    // WebKit's copy of one of our pages (bus name com.appmage.shell...) when it does publish one.
    const bus = [...this.players.values()].filter((p) => !(p.state.player.startsWith("com.appmage.") && titles.has(p.state.title)));
    return [...apps, ...bus];
  }

  snapshot(want = null) {
    const all = this.entries();
    const active = pickActive(all, want);
    return {
      playing: all.some((p) => p.state.status === "playing"),
      active: active ? active.state : null,
      players: all.map((p) => p.state),
    };
  }

  /**
   * A first-party app's player as it is now (status none removes it). The app sends one on every
   * change of track or status; position is the app's at that moment.
   */
  report({ appId, name, status, title, artist, album, position, length, volume, canSeek } = {}) {
    if (!appId) return { ok: false, code: "INVALID_ARGS", error: "appId is required" };
    const before = this.appPlayers.get(appId);
    if (status === "none" || !title) {
      if (before) { this.appPlayers.delete(appId); this.changed(); }
      return { ok: true };
    }
    const now = Date.now();
    const report = { appId, name, status, title, artist, album, position: Number(position), length: Number(length), volume: Number(volume), canSeek, at: now };
    const startedAt = status === "playing" && before?.report.status !== "playing" ? now : (before?.startedAt || 0);
    this.appPlayers.set(appId, { report, startedAt, changedAt: now });
    this.changed();
    for (const wait of this.waiting) wait();
    return { ok: true };
  }

  /** What is playing now (position read fresh), the active player first. */
  async nowPlaying({ player = null } = {}) {
    if (!this.bus) await this.connect();
    const active = pickActive(this.entries(), player);
    const name = active && [...this.players].find(([, p]) => p === active)?.[0];
    if (name) {
      const position = await this.call(name, PROPS, "Get", "ss", [PLAYER, "Position"]).then((r) => plain(r.body[0])).catch(() => null);
      if (Number.isFinite(position)) { active.props.Position = position; active.state = describe(name, active.root, active.props); }
    }
    return { ok: true, ...this.snapshot(player) };
  }

  /** play, pause, toggle, next, previous, stop, seek (seconds, + or -) or volume (0-100); confirmed. */
  async control({ action, player = null, seconds, volume } = {}) {
    if (!this.bus) await this.connect();
    const target = pickActive(this.entries(), player);
    // What is really playing comes before a player that only holds media, such as a paused browser tab.
    const background = target?.state.status === "playing" ? null : await this.controlBackground({ action, player, seconds, playingOnly: Boolean(target) });
    if (background) return background;
    if (!target) return { ok: false, code: "NOTHING_PLAYING", error: player ? `No media player named ${player} is open.` : "No app is playing or holding media right now." };
    if (target.report) {
      const engine = await this.backgroundSound();
      const answer = await this.controlApp(target, { action, seconds, volume });
      // The Media window can go away without saying so; its sound goes on in the engine.
      const gone = answer.code === "NOT_CONFIRMED" && target.report.appId === MEDIA && engine && engine.status === (await this.backgroundSound())?.status;
      const reached = gone && await this.controlBackground({ action, player: MEDIA, seconds });
      return reached?.ok ? reached : answer;
    }
    const name = [...this.players].find(([, p]) => p === target)?.[0];
    const before = { ...target.state };
    try {
      if (ACTIONS[action]) await this.call(name, PLAYER, ACTIONS[action]);
      else if (action === "seek") await this.call(name, PLAYER, "Seek", "x", [BigInt(Math.round(Number(seconds || 0) * 1e6))]);
      else if (action === "volume") await this.call(name, PROPS, "Set", "ssv", [PLAYER, "Volume", new dbus.Variant("d", Math.max(0, Math.min(100, Number(volume))) / 100)]);
      else return { ok: false, code: "INVALID_ARGS", error: "action is play, pause, toggle, next, previous, stop, seek or volume." };
    } catch (error) {
      return { ok: false, code: "PLAYER_REFUSED", error: error.message, player: target.state.name };
    }
    // Confirm from the player itself, as it reports it (signals usually arrive first).
    const expect = confirms(action, before, volume);
    let now = target.state;
    for (let i = 0; i < 15; i++) {
      const fresh = await this.call(name, PROPS, "GetAll", "s", [PLAYER]).then((r) => plain(r.body[0])).catch(() => null);
      if (fresh) { target.props = fresh; now = target.state = describe(name, target.root, fresh); }
      if (expect(now)) return { ok: true, verified: true, action, player: now.name, now };
      await new Promise((r) => setTimeout(r, 100));
    }
    return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `${now.name} did not ${action} (checked for 1.5 s).`, player: now.name, now };
  }

  /**
   * Sound the audio engine goes on playing after the Media app was closed: no app reports it any more.
   * It has one track and no queue. Null when there is none (with `playingOnly`: none that is playing).
   */
  async controlBackground({ action, player, seconds, playingOnly = false }) {
    if (player && !"media org.appmage.media".includes(String(player).toLowerCase())) return null;
    const before = await this.backgroundSound();
    if (!before || (playingOnly && before.status === "paused")) return null;
    const engine = await this.audioEngine();
    const name = "Media";
    const wanted = action === "toggle" ? (before.status === "paused" ? "play" : "pause") : action;
    try {
      if (wanted === "play") await engine.resumeTrack();
      else if (wanted === "pause") await engine.pauseTrack();
      else if (wanted === "stop") await engine.stopTrack();
      else if (wanted === "seek") await engine.seekTrack({ position: Math.max(0, (Number(before.position) || 0) + Number(seconds || 0)) });
      else return { ok: false, verified: false, code: "NOT_SUPPORTED", error: `${name} is closed, so it can't ${wanted}. Open it first.`, player: name };
    } catch (error) { return { ok: false, verified: false, code: "PLAYER_REFUSED", error: error.message, player: name }; }
    return { ok: true, verified: true, action, player: name };
  }

  audioEngine() {
    return Promise.resolve(this.appServer?.getService?.("AudioEngineService")).catch(() => null);
  }

  /** The audio engine's track with its status and position, or null. */
  async backgroundSound() {
    const { track, status, position } = (await this.audioEngine())?.getPlaybackState?.() || {};
    return track && ["playing", "paused", "loading"].includes(status) ? { track, status, position } : null;
  }

  /** Ask our app to act (it listens for media-playback-control) and wait for its report to show it. */
  async controlApp(target, { action, seconds, volume }) {
    const appId = target.report.appId;
    const before = describeApp(target.report);
    const expect = confirms(action, before, volume);
    this.appServer?.io?.emit?.("media-playback-control", { appId, action, ...(seconds !== undefined ? { seconds } : {}), ...(volume !== undefined ? { volume } : {}) });
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const entry = this.appPlayers.get(appId);
      const now = entry ? describeApp(entry.report) : { ...before, status: "stopped" };
      if (entry && entry.report.at > target.report.at && expect(now)) return { ok: true, verified: true, action, player: now.name, now };
      if (!entry) return action === "stop" ? { ok: true, verified: true, action, player: before.name, now } : { ok: false, verified: false, code: "PLAYER_CLOSED", error: `${before.name} closed its player.` };
      await new Promise((resolve) => { const done = () => { this.waiting.delete(done); resolve(); }; this.waiting.add(done); setTimeout(done, 200); });
    }
    return { ok: false, verified: false, code: "NOT_CONFIRMED", error: `${before.name} did not ${action} (checked for 2.5 s).`, player: before.name, now: describeApp(this.appPlayers.get(appId)?.report || target.report) };
  }
}

/** Whether a player's new state shows the action happened. */
function confirms(action, before, volume) {
  return {
    play: (s) => s.status === "playing", pause: (s) => s.status !== "playing", stop: (s) => s.status !== "playing",
    toggle: (s) => s.status !== before.status,
    next: (s) => s.title !== before.title || s.url !== before.url,
    previous: (s) => s.title !== before.title || s.url !== before.url || (s.positionSeconds ?? 99) < 3,
    seek: () => true, volume: (s) => s.volume === null || Math.abs(s.volume - Number(volume)) <= 2,
  }[action] || (() => true);
}
