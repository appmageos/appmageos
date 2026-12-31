import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import Audio, { parseWpctlStatus } from "../src/server/helpers/os-config/Audio.js";

const status = fs.readFileSync(path.join(import.meta.dir, "fixtures/wpctl-status-bluetooth-headset.txt"), "utf8");

// A real `wpctl status` with a Bluetooth headset (A2DP) connected and playing.
// Headset sink 96 is the default output at 45%; WirePlumber's headset
// microphone loopback (87) sits under Filters and is the default input.
function helper(getVolume = "Volume: 0.80") {
  const audio = Object.create(Audio.prototype);
  const commands = [];
  audio.service = { identity: { requireCurrentUser: () => ({ username: "u", uid: 1000 }) }, log: {} };
  audio._scheduleStateBroadcast = () => {};
  audio._run = async (_user, argv) => {
    const cmd = argv.join(" ");
    if (cmd === "wpctl status") return status;
    if (cmd.startsWith("wpctl get-volume")) return getVolume;
    commands.push(cmd);
    return "";
  };
  return { audio, commands };
}

describe("audio devices", () => {
  test("a Bluetooth headset microphone under Filters is offered and is the default input", () => {
    const { sinks, sources } = parseWpctlStatus(status);
    expect(sinks.map(s => [s.id, s.name, s.isDefault, s.volume])).toEqual([
      [45, "Built-in Audio Analog Stereo", false, 100],
      [96, "OnePlus Bullets Wireless Z2", true, 45]
    ]);
    expect(sources.map(s => [s.id, s.name, s.isDefault])).toEqual([
      [44, "Built-in Audio Analog Stereo", false],
      [87, "OnePlus Bullets Wireless Z2 microphone", true]
    ]);
    // Our own echo-cancel nodes are internal, never devices.
    expect([...sinks, ...sources].some(n => n.name.startsWith("echo-cancel"))).toBe(false);
  });

  test("state reads the headset microphone volume that wpctl status omits", async () => {
    const { audio } = helper("Volume: 0.62");
    const state = await audio.getAudioState();
    expect(state.defaultSourceId).toBe(87);
    expect(state.inputVolume).toBe(62);
    expect(state.defaultSinkId).toBe(96);
    expect(state.volume).toBe(45);
  });

  test("choosing a device never pushes the previous device's volume onto it", async () => {
    const { audio, commands } = helper();
    // The panel saves everything: built-in was at 100% when the user picks it.
    await audio.onSettingsChanged({ defaultSinkId: 45, volume: 100, muted: false, defaultSourceId: 87, inputVolume: 80, inputMuted: false }, {});
    expect(commands).toEqual(["wpctl set-default 45"]);
  });

  test("a volume change applies to the current device only when it differs", async () => {
    const { audio, commands } = helper();
    await audio.onSettingsChanged({ defaultSinkId: 96, volume: 30, muted: false, defaultSourceId: 87, inputVolume: 80, inputMuted: false }, {});
    expect(commands).toEqual(["wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.30"]);
  });

  test("saving unchanged settings runs nothing", async () => {
    const { audio, commands } = helper();
    await audio.onSettingsChanged({ defaultSinkId: 96, volume: 45, muted: false, defaultSourceId: 87, inputVolume: 80, inputMuted: false }, {});
    expect(commands).toEqual([]);
  });

  test("a sound system that does not answer gives an error, never an invented volume", async () => {
    const { audio } = helper();
    audio.service.log = { error() {} };
    audio._run = async () => null;
    await expect(audio.getAudioState()).rejects.toMatchObject({ code: "AUDIO_STATE_UNREADABLE" });
  });
});
