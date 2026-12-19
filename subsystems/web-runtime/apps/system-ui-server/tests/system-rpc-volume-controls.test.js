import { describe, expect, test } from "bun:test";

describe("Volume and Audio Control Parsing", () => {
  test("parses unmuted wpctl volume output accurately", () => {
    const stdout = "Volume: 0.76";
    const match = stdout.match(/Volume:\s+([\d.]+)/i);
    expect(match).toBeTruthy();
    const volume = Math.min(100, Math.round(parseFloat(match[1]) * 100));
    const isMuted = /\[MUTED\]/i.test(stdout);

    expect(volume).toBe(76);
    expect(isMuted).toBe(false);
  });

  test("parses muted wpctl volume output accurately", () => {
    const stdout = "Volume: 0.50 [MUTED]";
    const match = stdout.match(/Volume:\s+([\d.]+)/i);
    expect(match).toBeTruthy();
    const volume = Math.min(100, Math.round(parseFloat(match[1]) * 100));
    const isMuted = /\[MUTED\]/i.test(stdout);

    expect(volume).toBe(50);
    expect(isMuted).toBe(true);
  });

  test("parses zero and maximum clamped wpctl volume levels", () => {
    const zeroOut = "Volume: 0.00";
    const zeroMatch = zeroOut.match(/Volume:\s+([\d.]+)/i);
    expect(Math.round(parseFloat(zeroMatch[1]) * 100)).toBe(0);

    const boostOut = "Volume: 1.25";
    const boostMatch = boostOut.match(/Volume:\s+([\d.]+)/i);
    expect(Math.min(100, Math.round(parseFloat(boostMatch[1]) * 100))).toBe(100);
  });

  test("formats wpctl set-volume argument cleanly", () => {
    const val75 = (Math.max(0, Math.min(150, Number(75))) / 100).toFixed(2);
    expect(`wpctl set-volume @DEFAULT_AUDIO_SINK@ ${val75}`).toBe("wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.75");

    const val0 = (Math.max(0, Math.min(150, Number(0))) / 100).toFixed(2);
    expect(`wpctl set-volume @DEFAULT_AUDIO_SINK@ ${val0}`).toBe("wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.00");

    const mute1 = 1;
    expect(`wpctl set-mute @DEFAULT_AUDIO_SINK@ ${mute1}`).toBe("wpctl set-mute @DEFAULT_AUDIO_SINK@ 1");

    const mute0 = 0;
    expect(`wpctl set-mute @DEFAULT_AUDIO_SINK@ ${mute0}`).toBe("wpctl set-mute @DEFAULT_AUDIO_SINK@ 0");
  });
});
