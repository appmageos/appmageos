import { describe, expect, test } from "bun:test";
import { DEFAULT_LIMITS, errorEnvelope, parseClientMessage, requestEnvelope } from "../../src/shared/protocol.js";
import { hasPermission } from "../../src/shared/permissions.js";
import { decodeFrames, encodeFrame } from "../../src/session/RawTransportServer.js";

describe("session protocol", () => {
  test("accepts a versioned request envelope", () => {
    const request = requestEnvelope("1", "DemoRpc.echo", { value: 4 });
    expect(parseClientMessage(JSON.stringify(request))).toEqual(request);
  });

  test("rejects malformed, unsupported, and oversized messages", () => {
    expect(() => parseClientMessage("{" )).toThrow("valid JSON");
    expect(() => parseClientMessage('{"v":2,"type":"request"}')).toThrow("unsupported");
    expect(() => parseClientMessage(JSON.stringify(requestEnvelope(1, "X.y", { payload: "xxxx" })), { ...DEFAULT_LIMITS, maxMessageBytes: 8 })).toThrow("payload limit");
  });

  test("does not disclose internal errors", () => {
    const error = Object.assign(new Error("secret"), { expose: false });
    expect(errorEnvelope(1, error).error.message).toBe("Internal server error");
  });

  test("supports exact, namespace, and global permissions", () => {
    expect(hasPermission(["files:read"], "files:read")).toBeTrue();
    expect(hasPermission(["files:*"], "files:write")).toBeTrue();
    expect(hasPermission(["*"], "terminal:create")).toBeTrue();
    expect(hasPermission(["files:read"], "files:write")).toBeFalse();
  });

  test("frames fragmented and coalesced raw Unix relay messages", () => {
    const first = encodeFrame({ v: 1, type: "ping", id: 1 });
    const second = encodeFrame({ v: 1, type: "ping", id: 2 });
    const partial = decodeFrames(Buffer.alloc(0), first.subarray(0, 6));
    expect(partial.frames).toHaveLength(0);
    const completed = decodeFrames(partial.remainder, Buffer.concat([first.subarray(6), second]));
    expect(completed.frames.map(JSON.parse).map(frame => frame.id)).toEqual([1, 2]);
    expect(completed.remainder).toHaveLength(0);
  });

  test("rejects oversized raw relay frames before allocation", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(4096);
    expect(() => decodeFrames(Buffer.alloc(0), header, { ...DEFAULT_LIMITS, maxMessageBytes: 64 })).toThrow("payload limit");
  });
});
