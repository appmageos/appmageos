// A MageLink phone camera reaches this computer only after the person here allows it
// (streamd asks on a user-only socket), and the panel's camera indicator shows it while live.
import { describe, expect, test } from "bun:test";
import net from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RemoteCameraConsent, remoteCameraSocketPath } from "../src/server/helpers/os-config/RemoteCamera.js";
import CameraPrivacy from "../src/server/helpers/os-config/CameraPrivacy.js";

async function rig(answers) {
  const dir = await mkdtemp(path.join(tmpdir(), "remote-camera-"));
  const socketPath = path.join(dir, "appmage-remote-camera", "camera.sock");
  const changes = [];
  const asked = [];
  let clock = 1000;
  const consent = new RemoteCameraConsent({
    socketPath,
    now: () => clock,
    ask: async (req) => { asked.push(req); return answers.shift() || "deny"; },
    onChange: (cameras) => changes.push(cameras.length),
  });
  await consent.start();
  return { consent, socketPath, changes, asked, dir, tick: (ms) => { clock += ms; } };
}

/** What streamd does: one request line, one answer line, then the connection is the lease. */
function request(socketPath, body = { t: "camera-request", sessionId: "s-123456789", codec: "VP8" }) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let data = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify(body)}\n`));
    conn.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\n")) resolve({ answer: JSON.parse(data.split("\n")[0]), conn });
    });
    conn.on("error", reject);
  });
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("phone camera consent", () => {
  test("allowed: the lease holds the indicator until streamd closes it", async () => {
    const r = await rig(["allow"]);
    const { answer, conn } = await request(r.socketPath);
    expect(answer).toEqual({ t: "allow" });
    expect(r.asked[0].sessionId).toBe("s-123456789");
    expect(r.consent.cameras().length).toBe(1);
    conn.destroy();
    await settle();
    expect(r.consent.cameras().length).toBe(0);
    expect(r.changes).toEqual([1, 0]);
    await r.consent.stop();
    await rm(r.dir, { recursive: true, force: true });
  });

  test("Don't allow: refused, then 60 s of quiet without asking again", async () => {
    const r = await rig(["deny", "allow"]);
    expect((await request(r.socketPath)).answer.code).toBe("CAMERA_NOT_ALLOWED");
    expect((await request(r.socketPath)).answer.code).toBe("CAMERA_NOT_ALLOWED");
    expect(r.asked.length).toBe(1);
    r.tick(61_000);
    expect((await request(r.socketPath)).answer.t).toBe("allow");
    expect(r.asked.length).toBe(2);
    await r.consent.stop();
    await rm(r.dir, { recursive: true, force: true });
  });

  test("a question that could not be shown is told apart from a refusal and starts no quiet minute", async () => {
    const r = await rig(["allow"]);
    const ask = r.consent.ask;
    r.consent.ask = async () => { throw new Error("locked"); };
    const unseen = (await request(r.socketPath)).answer;
    expect([unseen.t, unseen.code]).toEqual(["deny", "CAMERA_QUESTION_NOT_SHOWN"]);
    r.consent.ask = ask;
    expect((await request(r.socketPath)).answer.t).toBe("allow");
    await r.consent.stop();
    await rm(r.dir, { recursive: true, force: true });
  });

  test("one question at a time; a malformed request is refused unasked", async () => {
    let release;
    const r = await rig([]);
    r.consent.ask = () => new Promise((resolve) => { release = resolve; });
    const first = request(r.socketPath);
    await settle();
    expect((await request(r.socketPath)).answer.t).toBe("deny");
    release("deny");
    expect((await first).answer.t).toBe("deny");
    expect((await request(r.socketPath, { t: "something-else" })).answer.t).toBe("deny");
    await r.consent.stop();
    await rm(r.dir, { recursive: true, force: true });
  });

  test("the socket is the person's alone", async () => {
    const r = await rig([]);
    expect((await stat(r.socketPath)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(r.socketPath))).mode & 0o777).toBe(0o700);
    expect(remoteCameraSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/appmage-remote-camera/camera.sock");
    await r.consent.stop();
    await rm(r.dir, { recursive: true, force: true });
  });

  test("the panel indicator names a live phone camera even with no camera device here", async () => {
    const events = [];
    const service = { appServer: { io: { emit: (name, e) => events.push([name, e]) } } };
    const privacy = new CameraPrivacy(service, { autoStart: false, devRoot: "/nonexistent-dev", procRoot: "/nonexistent-proc" });
    await privacy.setRemoteCameras([{ sessionId: "s1" }]);
    expect(privacy.getCameraInUse()).toBe(true);
    expect(privacy.getCameraUsers()[0]).toMatchObject({ app: "Phone camera (AppMage Link)", via: "magelink" });
    await privacy.setRemoteCameras([]);
    expect(privacy.getCameraInUse()).toBe(false);
    expect(events.map(([, e]) => e.active)).toEqual([true, false]);
    privacy.onDestroy();
  });
});
