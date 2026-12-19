const SAFE_USER = /^[a-z_][a-z0-9_-]{0,31}$/i;

export async function grantGatewayAccess({ directory, sockets, gatewayUser, spawn = Bun.spawn }) {
  const users = [gatewayUser, "appmage-agent"].filter(Boolean);
  for (const u of users) {
    if (!SAFE_USER.test(u)) continue;
    try {
      await setAcl(["-m", `u:${u}:--x`, directory], spawn);
      for (const socket of sockets) await setAcl(["-m", `u:${u}:rw-`, socket], spawn);
    } catch {}
  }
}

async function setAcl(args, spawn) {
  const child = spawn({ cmd: ["/usr/bin/setfacl", ...args], stdout: "ignore", stderr: "pipe" });
  const status = await child.exited;
  if (status !== 0) {
    const stderr = child.stderr ? await new Response(child.stderr).text() : "";
    throw new Error(`Failed to grant gateway socket ACL: ${stderr.trim() || `setfacl exited ${status}`}`);
  }
}
