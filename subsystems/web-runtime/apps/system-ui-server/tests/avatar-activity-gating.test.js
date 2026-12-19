// subsystems/web-runtime/apps/system-ui-server/tests/avatar-activity-gating.test.js
// Tests avatar activity gating and coding-agent capability boundaries.

import { describe, it, expect } from "bun:test";
import { AIBackendManager } from "../src/server/ai/AIBackendManager.js";
import { AI_ACTIVITIES, AI_CAPABILITIES } from "../src/server/ai/AICapabilities.js";

describe("Avatar Activity Gating & Capability Isolation", () => {
  it("activity 'avatar' resolves chat models and strictly excludes coding-agent backends", async () => {
    const manager = new AIBackendManager(null, null, null);

    // Register a chat backend
    manager.registerLocalBackend({
      id: "local:chat:gemini",
      name: "Gemini Chat",
      capabilities: [AI_CAPABILITIES.CHAT, AI_CAPABILITIES.VISION],
      models: ["gemini-2.5-flash"],
      health: "healthy",
      handler: { chat: async () => ({ text: "hello" }) }
    });

    // Register a coding-agent CLI backend
    manager.registerLocalBackend({
      id: "cli:claude-code:acc_123",
      name: "Claude Code CLI",
      capabilities: [AI_CAPABILITIES.CODING_AGENT],
      models: ["claude-3-7-sonnet"],
      health: "healthy",
      handler: { executeTurn: async () => ({ type: "message", content: "code done" }) }
    });

    // Resolve for avatar activity
    const resolvedAvatar = await manager.resolveBackend({
      activity: AI_ACTIVITIES.AVATAR
    });

    expect(resolvedAvatar.backendId).toBe("local:chat:gemini");
    expect(resolvedAvatar.capability).toBe(AI_CAPABILITIES.CHAT);

    // Resolve for coding-agent activity
    const resolvedCoding = await manager.resolveBackend({
      activity: AI_ACTIVITIES.CODING_AGENT
    });

    expect(resolvedCoding.backendId).toBe("cli:claude-code:acc_123");
    expect(resolvedCoding.capability).toBe(AI_CAPABILITIES.CODING_AGENT);
  });
});
