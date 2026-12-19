// Live playback from every media player (MPRIS), for the Assistant and the desktop.
import { BaseRpc, rpcMethod, z } from "../../../../user-session-server/src/runtime-kit/index.js";

export default class MediaPlaybackRpc extends BaseRpc {
  async service() {
    return this.appServer.getService("MediaPlaybackService");
  }

  @rpcMethod({ permission: "media.control", risk: "read", everyday: true,
    description: "What is playing right now in any app (a browser tab, the Media app, Spotify ...): the active player first, with title, artist, album, status (playing/paused), position and length in seconds; then every player. player narrows by app name.",
    intents: ["what's playing", "what song is this", "what am I listening to", "is anything playing", "what video is playing", "who sings this"],
    schema: z.object({ player: z.string().max(100).optional() }).optional()
  })
  async nowPlaying(params = {}) {
    return (await this.service()).nowPlaying(params || {});
  }

  @rpcMethod({ permission: "media.control", risk: "local-write", everyday: true, verifies: true,
    description: "Control what is playing in any app: play, pause, toggle, next, previous, stop, seek (seconds, negative goes back) or volume (0-100, the player's own). Acts on the active player, or the one named by player; confirms from the player.",
    intents: ["pause the music", "resume playing", "next song", "skip this track", "previous track", "go back 30 seconds", "skip ahead a minute", "stop the music", "pause the video"],
    example: { action: "pause" },
    schema: z.object({
      action: z.enum(["play", "pause", "toggle", "next", "previous", "stop", "seek", "volume"]),
      player: z.string().max(100).optional(),
      seconds: z.number().min(-36000).max(36000).optional(),
      volume: z.number().min(0).max(100).optional()
    }).refine((a) => a.action !== "seek" || a.seconds !== undefined, "seek needs seconds")
      .refine((a) => a.action !== "volume" || a.volume !== undefined, "volume needs volume (0-100)")
  })
  async control(params) {
    return (await this.service()).control(params);
  }

  @rpcMethod({ permission: "media.control", agent: false, risk: "local-write",
    description: "For our own apps: the app's player as it is now (status none or no title removes it). Sent on every change of track or status.",
    schema: z.object({
      appId: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/u),
      name: z.string().max(100).optional(),
      status: z.enum(["playing", "paused", "stopped", "none"]),
      title: z.string().max(500).optional(),
      artist: z.string().max(500).optional(),
      album: z.string().max(500).optional(),
      position: z.number().min(0).optional(),
      length: z.number().min(0).optional(),
      volume: z.number().min(0).max(100).optional(),
      canSeek: z.boolean().optional()
    })
  })
  async report(params) {
    return (await this.service()).report(params);
  }
}
