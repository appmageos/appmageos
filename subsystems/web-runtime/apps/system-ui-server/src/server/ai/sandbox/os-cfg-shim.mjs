// `os-cfg` inside the Assistant sandbox. The sandbox has no session RPC socket,
// so this sends the arguments to the session server's broker, which checks them against the
// conversation's permissions (risk class, approvals, profile rules) and runs the real
// os-cfg outside the sandbox, streaming its output back.
import net from "node:net";

const SOCKET = "/run/appmage-agent/os-cfg.sock";
const socket = net.connect(SOCKET);
socket.on("error", (error) => {
  process.stderr.write(`os-cfg: the Assistant's os-cfg bridge is unavailable (${error.code || error.message}).\n`);
  process.exit(70);
});
socket.write(`${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() })}\n`);
let buffer = "";
socket.setEncoding("utf8");
socket.on("data", (data) => {
  buffer += data;
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const frame = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (frame.o) process.stdout.write(Buffer.from(frame.o, "base64"));
    if (frame.e) process.stderr.write(Buffer.from(frame.e, "base64"));
    if ("x" in frame) {
      process.exitCode = frame.x;
      socket.end();
    }
  }
});
