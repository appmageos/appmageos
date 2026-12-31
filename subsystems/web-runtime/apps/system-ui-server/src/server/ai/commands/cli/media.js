// `media`: playback in any app (MediaPlaybackRpc, MPRIS) and the media library, radio and playlists
// (MediaRpc), one definition for os-cfg and the Assistant's `os` tool (CliGroup.js).
import { z } from "zod";
import { defineCliGroup, asksAgain, covered } from "./CliGroup.js";
import { playWords, radioTags, playlistNamed, stationStream, songSource } from "../packs/reach.js";

const limit = (n) => z.number().int().positive().max(200).default(n);

export const MEDIA_CLI = defineCliGroup({
  namespace: "media",
  rpcClass: "MediaRpc",
  description: "Music, radio and playlists",
  docs: "agent.data",
  reference: "summary",
  commands: {
    // Live playback from every player (MPRIS), not only the Media app.
    status: { description: "What is playing right now in any app (title, artist, paused or playing, position)", risk: "read", effect: "read", quick: true, intents: ["what is playing", "what song is this", "what am i listening to"], to: () => ({ rpc: "MediaPlaybackRpc.nowPlaying", params: {} }) },
    history: { description: "Recently played, continue watching and the library", risk: "read", effect: "read", intents: ["recently played", "what did i listen to", "continue watching"], to: () => ({ rpc: "MediaRpc.getHomeState", params: {} }) },
    pause: { allowance: asksAgain("changes what the person is listening to or watching"), description: "Pause what is playing (any app)", risk: "local-write", effect: "change", quick: true, intents: ["pause the music", "turn the music off", "pause the video"], to: () => ({ rpc: "MediaPlaybackRpc.control", params: { action: "pause" } }) },
    resume: { allowance: asksAgain("changes what the person is listening to or watching"), description: "Resume playing", risk: "local-write", effect: "change", quick: true, intents: ["resume the music", "keep playing", "unpause"], to: () => ({ rpc: "MediaPlaybackRpc.control", params: { action: "play" } }) },
    next: { allowance: asksAgain("changes what the person is listening to or watching"), description: "Skip to the next track or video", risk: "local-write", effect: "change", quick: true, intents: ["next song", "play the next track", "skip this song"], to: () => ({ rpc: "MediaPlaybackRpc.control", params: { action: "next" } }) },
    previous: { allowance: asksAgain("changes what the person is listening to or watching"), description: "Previous track", risk: "local-write", effect: "change", intents: ["previous song", "go back a song"], to: () => ({ rpc: "MediaPlaybackRpc.control", params: { action: "previous" } }) },
    seek: { allowance: asksAgain("changes what the person is listening to or watching"), description: "Jump forward or back by seconds (negative goes back)", risk: "local-write", effect: "change", intents: ["skip ahead 30 seconds", "go back 10 seconds", "rewind a bit", "fast forward a minute", "jump forward"], examples: [{ cmd: "media seek -30" }], args: z.object({ seconds: z.number() }), positional: ["seconds"], to: (a) => ({ rpc: "MediaPlaybackRpc.control", params: { action: "seek", seconds: a.seconds } }) },
    radio: { description: "Find radio stations", risk: "read", effect: "read", flags: { limit: "-l, --limit <n>" }, intents: ["play the radio", "radio station", "fm"], args: z.object({ query: z.string().optional(), limit: limit(10) }), positional: ["query"], to: (a) => (a.query ? { rpc: "MediaRpc.searchRadio", params: { name: a.query, limit: a.limit } } : { rpc: "MediaRpc.getRadioHome", params: {} }) },
    playlists: { description: "Your media playlists", risk: "read", effect: "read", intents: ["my playlist"], to: () => ({ rpc: "MediaRpc.listPlaylists", params: {} }) },
    // 2026-12-09 showcase s05: "play some focus music" ran media resume ("No app is playing").
    // Starting music is its own command: a playlist of the person's, a song in their library, or a
    // radio station for the words or mood, opened in Media.
    play: { allowance: asksAgain("changes what the person is listening to or watching"),
      description: "Start music: your playlist, a library song or artist, or radio for a mood (focus, jazz)", risk: "local-write", effect: "change", quick: true,
      intents: ["play some focus music", "play music", "put on some jazz", "play my workout playlist", "play something relaxing", "play some music while I work", "play lofi", "play songs by"],
      examples: [{ cmd: "media play focus" }, { cmd: "media play Road trip" }],
      args: z.object({ query: z.string().default("") }),
      positional: ["query"],
      to: async (a, ctx) => {
        const words = playWords(a.query);
        // Read back what is playing now (title, artist, station), so the reply names it.
        const open = (value) => ({ entry: "app:org.appmage.Media:playback.open", input: { value }, readBack: { method: "MediaPlaybackRpc.nowPlaying", params: {} } });
        const playlists = await ctx.readRpc("MediaRpc.listPlaylists", {}).catch(() => []);
        const playlist = playlistNamed(words, playlists);
        if (playlist) return open(`playlist:${playlist.id}`);
        if (words.length) {
          const songs = await ctx.readRpc("MediaRpc.getSongs", { search: words.join(" "), limit: 5 }).catch(() => []);
          const song = (Array.isArray(songs) ? songs : songs?.songs || []).find(songSource);
          if (song) return open(songSource(song));
        }
        for (const tag of radioTags(words.length ? words : ["focus"])) {
          const stations = await ctx.readRpc("MediaRpc.searchRadio", { tag, limit: 5 }).catch(() => []);
          const station = (Array.isArray(stations) ? stations : []).find(stationStream);
          if (station) return open(stationStream(station));
        }
        return { result: { ok: false, code: "NOTHING_TO_PLAY", error: `Nothing to play for "${a.query || "music"}": no playlist, library song or radio station matched. Say so; offer media radio to look for stations.` } };
      },
    },
    scan: { allowance: asksAgain("rewrites the library's own list"), description: "Scan ~/Music and ~/Videos into the media library", risk: "local-write", rpc: "scanLibrary", params: () => ({}) },
  },
});
