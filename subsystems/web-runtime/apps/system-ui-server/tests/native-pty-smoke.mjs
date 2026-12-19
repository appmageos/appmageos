import { spawn } from "child_process";

const helper = process.env.APPMAGE_PTY_HELPER || "/usr/bin/appmage-pty-helper";
const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const child = spawn(helper, [
  "--shell", "/bin/bash", "--cwd", "/tmp",
  "--uid", String(uid), "--gid", String(gid), "--cols", "80", "--rows", "24"
], { stdio: ["pipe", "pipe", "pipe"] });

let output = "";
let frames = "";
let commandSent = false;
const timeout = setTimeout(() => {
  child.kill("SIGKILL");
  throw new Error(`Native PTY smoke test timed out: ${JSON.stringify(output)}`);
}, 5000);

child.stdout.setEncoding("utf8");
child.stdout.on("data", chunk => {
  frames += chunk;
  const lines = frames.split("\n");
  frames = lines.pop() || "";
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.type !== "data") continue;
    output += Buffer.from(message.data, "base64").toString("utf8");
    if (!commandSent) {
      commandSent = true;
      const data = Buffer.from("printf APPMAGE_NATIVE_PTY_OK; exit\r", "utf8").toString("base64");
      child.stdin.write(`${JSON.stringify({ type: "input", data })}\n`);
    }
  }
});

const exitCode = await new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("exit", code => resolve(code));
});
clearTimeout(timeout);

if (exitCode !== 0 || !output.includes("APPMAGE_NATIVE_PTY_OK")) {
  throw new Error(`Native PTY smoke test failed (${exitCode}): ${JSON.stringify(output)}`);
}

process.stdout.write("Native interactive PTY smoke test passed.");
