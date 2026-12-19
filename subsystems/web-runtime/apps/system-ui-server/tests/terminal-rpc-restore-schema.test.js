import { test, expect } from "bun:test";
import TerminalRpc from "../src/server/rpc/TerminalRpc.js";
import { getRpcMethods } from "../../user-session-server/src/runtime-kit/index.js";

// Found live on a test laptop: the restore RPC's schema stripped `titleLocked`, so a locked tab never matched its saved descriptor and
// came back with a fresh identity and the shell's own title.
// standard-decorator metadata is registered by an instance initializer, so one instance is created first
const schemaOf = name => {
  try { new TerminalRpc({ getService: async () => null, io: {} }, {}); } catch { /* the metadata is registered before any use */ }
  return getRpcMethods(TerminalRpc).get(name)?.schema ?? null;
};

test("restoreSession and createSession keep titleLocked through their schema", () => {
  for (const method of ["restoreSession", "createSession"]) {
    const schema = schemaOf(method);
    expect(schema, `${method} has a schema`).toBeTruthy();
    const parsed = schema.parse({ profile: "sh", title: "pinned", titleLocked: true, closeBehavior: "keep-until-logout", cols: 80, rows: 24 });
    expect(parsed.titleLocked).toBe(true);
    expect(parsed.title).toBe("pinned");
  }
});
