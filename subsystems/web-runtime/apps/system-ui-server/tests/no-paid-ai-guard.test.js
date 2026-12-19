// The preload guard (bunfig.toml) blocks paid AI hosts during tests.
import { test, expect } from "bun:test";
import { isPaidAiUrl } from "./support/no-paid-ai.js";

test("paid AI hosts are recognised, others are not", () => {
  expect(isPaidAiUrl("https://api.openai.com/v1/responses")).toBe(true);
  expect(isPaidAiUrl("https://generativelanguage.googleapis.com/v1beta/models/lyria-3.5:generateContent")).toBe(true);
  expect(isPaidAiUrl("wss://api.deepgram.com/v1/listen")).toBe(true);
  expect(isPaidAiUrl("http://127.0.0.1:7070/x")).toBe(false);
  expect(isPaidAiUrl("not a url")).toBe(false);
});

test("a real request to a paid AI host is refused before leaving the machine", async () => {
  await expect(fetch("https://api.openai.com/v1/models")).rejects.toThrow(/Tests must not call paid AI APIs \(api\.openai\.com\)/);
});
