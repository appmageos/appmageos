import test from "node:test";
import assert from "node:assert/strict";
import { promiseOnly } from "../src/server/ai/tools/ClaimCheck.js";

const READ = { tool: "docs show", ok: true }, SET = { tool: "do rpc:X.set", ok: true, change: true };

test("a promise with nothing done behind it is sent back once", () => {
  for (const [said, reply, record] of [
    ["don't arrange the windows that you open", "Got it. I'll leave the windows I open where they land.", []],
    ["when you answer my phone, ask who is calling", "Got it. When I answer your phone, I'll ask who's calling. I don't have a way to save it as a permanent setting.", []],
    ["ask me about every new device", "Got it. I'll ask you about every new device before it connects.", [READ]],
    ["don't use the web any more, turn that off", "Okay, I won't use web search from here on.", [READ]],
    ["could you stop reading my mail aloud", "Sure, I will stop.", [{ ...SET, ok: false }]],
  ]) assert.match(promiseOnly({ said, reply, record })?.note || "", /find it .* run it now/u, said);
});

test("a deed, an honest limit after looking, a question back, a note or small talk is left alone", () => {
  for (const [said, reply, record] of [
    ["don't arrange the windows that you open", "Got it. I'll leave them.", [SET]],
    ["don't use the web any more, turn that off", "Okay, I won't use it here. I can't switch it off from this chat.", [READ]],
    ["mute it from now on", "Sure, I'll do that. The whole computer or only the Browser?", []],
    ["thanks, that's all", "Okay! Have a nice evening.", []],
    ["what happens at nine?", "Okay, at nine I'll remind you about the call.", []],
    ["answer in two sentences", "Got it, I'll keep it to two sentences.", []],
    ["just note that the venue holds forty people", "Noted. I'll keep that in mind.", []],
    ["", "Got it. I'll wait.", []],
  ]) assert.equal(promiseOnly({ said, reply, record }), null, said);
});
