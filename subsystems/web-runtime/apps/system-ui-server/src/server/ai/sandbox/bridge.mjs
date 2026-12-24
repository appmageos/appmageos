// Runs inside the Assistant sandbox: exposes the network proxy's unix socket as
// 127.0.0.1 ports for HTTP_PROXY / ALL_PROXY, for images without socat. No logging: the
// proxy outside logs every connection. It answers every local caller on purpose: the ports exist
// only in the sandbox's own network namespace, and the proxy outside decides what may be reached.
import net from "node:net";
import { writeFileSync } from "node:fs";

const [socketPath, ...ports] = process.argv.slice(2);
let listening = 0;
for (const port of ports) {
  net.createServer((client) => {
    const upstream = net.connect(socketPath);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  }).listen(Number(port), "127.0.0.1", () => {
    // start.sh waits for this before handing the session to bash.
    if (++listening === ports.length) writeFileSync("/tmp/.appmage-proxy-ready", "");
  });
}
