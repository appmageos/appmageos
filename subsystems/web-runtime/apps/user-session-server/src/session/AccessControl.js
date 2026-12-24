import { Logger } from "../runtime-kit/index.js";
import { childEnvironment } from "../runtime-kit/ChildEnvironment.js";

const SAFE_USER = /^[a-z_][a-z0-9_-]{0,31}$/i;

export async function grantGatewayAccess({ directory, sockets, gatewayUser, spawn = Bun.spawn }) {
  const users = [gatewayUser, "appmage-agent"].filter(Boolean);
  for (const u of users) {
    if (!SAFE_USER.test(u)) continue;
    try {
      // The folder last: whoever can see a socket can also open it.
      for (const socket of sockets) await setAcl(["-m", `u:${u}:rw-`, socket], spawn);
      await setAcl(["-m", `u:${u}:--x`, directory], spawn);
    } catch (error) {
      // Without this the gateway cannot reach the session: no page of it loads.
      if (u === gatewayUser) Logger.getLogger("session-access").error("The gateway was not let in to this session", { error: error?.message });
    }
  }
}

async function setAcl(args, spawn) {
  const child = spawn({ cmd: ["/usr/bin/setfacl", ...args], stdout: "ignore", stderr: "pipe", env: childEnvironment() });
  const status = await child.exited;
  if (status !== 0) {
    const stderr = child.stderr ? await new Response(child.stderr).text() : "";
    throw new Error(`Failed to grant gateway socket ACL: ${stderr.trim() || `setfacl exited ${status}`}`);
  }
}
