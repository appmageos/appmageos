import { describe, expect, test } from "bun:test";
import { getRunningCaptureSources } from "../src/server/helpers/os-config/Audio.js";

const node = (id, state, props) => ({ id, info: { state, props } });

describe("PipeWire microphone privacy", () => {
  test("reports every running capture stream and ignores devices and idle streams", () => {
    const sources = getRunningCaptureSources([
      node(10, "running", { "media.class": "Audio/Source", "node.name": "alsa_input" }),
      node(11, "idle", { "media.class": "Stream/Input/Audio", "application.name": "Idle recorder" }),
      node(12, "running", { "media.class": "Stream/Input/Audio", "application.name": "appmage-wakeword-server" }),
      node(13, "running", { "media.class": "Stream/Input/Audio", "media.name": "Avatar microphone" }),
      node(14, "running", { "media.class": "Stream/Input/Audio" }),
    ]);

    expect(sources.map(source => source.nodeId)).toEqual([12, 13, 14]);
    expect(sources.map(source => source.purpose)).toEqual(["wake-word", "avatar", "unknown"]);
    expect(sources[0].localOnly).toBe(true);
  });
});

// A remote desktop session turned the microphone indicator orange before the viewer had enabled
// any mic (2026-12-04): the session's remote-microphone relay ("AppMage_Remote_Microphone input",
// no application name) was counted as an unknown app recording. It belongs to remote streaming.
test("the remote session's microphone relay is remote streaming, not an app using the mic", async () => {
  const { parsePactlSourceOutputs, getRunningCaptureSources } = await import("../src/server/helpers/os-config/Audio.js");
  const pactl = `Source Output #16489
	Source: 16481
	Corked: no
	Properties:
		node.name = "input.appmage_remote_mic_ad5b8857_e00c_4b57_8b74_a0493cb03a7c_source"
		media.name = "AppMage_Remote_Microphone input"
Source Output #13630
	Source: 16488
	Corked: no
	Properties:
		application.name = "appmage-wakeword-detection"
		node.name = "appmage-wakeword-capture"
		media.name = "-"
`;
  const parsed = parsePactlSourceOutputs(pactl);
  expect(parsed.map((s) => s.purpose)).toEqual(["remote-streaming", "wake-word"]);
  const dumped = getRunningCaptureSources([{ id: 89, info: { state: "running", props: {
    "media.class": "Stream/Input/Audio",
    "node.name": "input.appmage_remote_mic_ad5b8857_e00c_4b57_8b74_a0493cb03a7c_source",
    "media.name": "AppMage_Remote_Microphone input",
  } } }]);
  expect(dumped[0].purpose).toBe("remote-streaming");
});

// The recorder and the remote desktop are one program. A recording with the microphone was counted as the
// remote desktop's own stream, so the panel showed no microphone sign while it recorded a voice.
test("a recording with the microphone lights the microphone sign", async () => {
  const { parsePactlSourceOutputs } = await import("../src/server/helpers/os-config/Audio.js");
  const props = { "media.class": "Stream/Input/Audio", "application.name": "AppMageOS recorder", "application.process.binary": "appmage-streamd", "node.name": "appmage-streamd", "media.name": "Record Stream" };
  expect(getRunningCaptureSources([node(20, "running", props)])[0]).toMatchObject({ purpose: "recording", applicationName: "AppMageOS recorder" });
  expect(getRunningCaptureSources([node(21, "running", { ...props, "application.name": "appmage-streamd" })])[0].purpose).toBe("remote-streaming");
  const pactl = `Source Output #7\n\tSource: 5\n\tCorked: no\n\tProperties:\n\t\tapplication.name = "AppMageOS recorder"\n\t\tnode.name = "appmage-streamd"\n\t\tmedia.name = "Record Stream"\n`;
  expect(parsePactlSourceOutputs(pactl)[0].purpose).toBe("recording");
  const check = "AppMageOS sound check";
  expect(getRunningCaptureSources([node(22, "running", { ...props, "application.name": check })])[0].purpose).toBe("sound-check");
  expect(parsePactlSourceOutputs(pactl.replace("AppMageOS recorder", check))[0].purpose).toBe("sound-check");
});
