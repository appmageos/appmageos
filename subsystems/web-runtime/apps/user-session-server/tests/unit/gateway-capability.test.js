import { describe, expect, test } from "bun:test";
import { CapabilityVerifier } from "../../src/gateway/CapabilityVerifier.js";

describe("gateway session capabilities", () => {
  const now = 1_750_000_000_000;
  const verifier = new CapabilityVerifier(Buffer.alloc(32, 7), { clock: () => now });

  test("issues and validates a bound, expiring identity", () => {
    const token = verifier.issue({ uid: 1000, user: "ada", appId: "core", sessionId: "s1", expiresAt: now + 1000 });
    expect(verifier.verify(token)).toEqual({ uid: "1000", user: "ada", userId: "1000", appId: "core", sessionId: "s1", exp: now + 1000 });
  });

  test("rejects tampering and expiration", () => {
    const token = verifier.issue({ uid: 1000, appId: "core", expiresAt: now - 1 });
    expect(verifier.verify(token)).toBeNull();
    expect(verifier.verify(token, { allowExpired: true })?.exp).toBe(now - 1);
    expect(verifier.verify(`${token.slice(0, -1)}x`)).toBeNull();
  });

  test("requires an application identity", () => {
    expect(() => verifier.issue({ uid: 1000, expiresAt: now + 1 })).toThrow("appId");
    expect(() => verifier.issue({ uid: 0, appId: "core", expiresAt: now + 1 })).toThrow("uid");
    expect(() => verifier.issue({ uid: 1000, appId: "../core", expiresAt: now + 1 })).toThrow("appId");
  });
});
