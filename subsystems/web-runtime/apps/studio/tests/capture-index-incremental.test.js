import { describe, expect, test } from "bun:test";
import { takeIndexed } from "../src/server/services/StudioService.js";

// 2026-12-11: indexing re-measured every take's audio, so adopting a take into a test laptop's film outlasted the RPC deadline
describe("capture index keeps takes already indexed", () => {
  test("no marks yet: index", () => expect(takeIndexed({ events: "e.jsonl" })).toBe(false));
  test("marks without spoken lines: kept", () => expect(takeIndexed({ markList: [{ kind: "beat", label: "a", v: 1 }] })).toBe(true));
  test("spoken lines without heard times: index", () => expect(takeIndexed({ markList: [{ kind: "say", label: "x", v: 1 }] })).toBe(false));
  test("spoken lines with heard times: kept", () => expect(takeIndexed({ heard: true, markList: [{ kind: "say", label: "x", v: 1 }] })).toBe(true));
});
