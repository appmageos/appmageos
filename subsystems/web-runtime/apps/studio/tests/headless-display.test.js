// The private render display must never appear as $XDG_RUNTIME_DIR/wayland-N, where session
// tooling (appmage-remote-sessionctl) discovers the user's compositor and imports it into the
// user manager — that pointed xdg-desktop-portal-wlr at Studio's invisible display.
import { test, expect } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile, chmod, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HeadlessDisplay } from "../src/server/render/HeadlessDisplay.js";

// A stand-in compositor: binds wayland-7 in whatever XDG_RUNTIME_DIR it is given, like wayfire.
const FAKE_WAYFIRE = `#!/usr/bin/env bun
import net from "node:net";
import path from "node:path";
const sock = path.join(process.env.XDG_RUNTIME_DIR, "wayland-7");
net.createServer().listen(sock, () => console.log("Using socket name wayland-7"));
process.on("SIGTERM", () => process.exit(0));
`;

test("the headless display binds its socket in a private directory, not beside the user's compositor", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "studio-runtime-"));
  const bin = await mkdtemp(path.join(os.tmpdir(), "studio-fake-wayfire-"));
  const wayfire = path.join(bin, "wayfire");
  await writeFile(wayfire, FAKE_WAYFIRE);
  await chmod(wayfire, 0o755);
  const display = new HeadlessDisplay({ width: 64, height: 64, runtimeDir, wayfire, startTimeoutMs: 10000 });
  try {
    await display.start();
    const top = await readdir(runtimeDir);
    expect(top.filter(name => /^wayland-\d+$/.test(name))).toEqual([]);   // invisible to `find $XDG_RUNTIME_DIR -maxdepth 1 -name 'wayland-*'`
    expect(path.isAbsolute(display.socket)).toBe(true);
    expect(path.dirname(path.dirname(display.socket))).toBe(runtimeDir);
    expect((await stat(path.dirname(display.socket))).mode & 0o777).toBe(0o700);
    const env = display.env({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/bus" });
    expect(env.WAYLAND_DISPLAY).toBe(display.socket);
    expect(env.XDG_RUNTIME_DIR).toBe(runtimeDir);                          // clients keep the user's runtime dir
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/bus");
  } finally {
    await display.stop();
    expect(await readdir(runtimeDir)).toEqual([]);                          // private directory removed on stop
    await rm(runtimeDir, { recursive: true, force: true });
    await rm(bin, { recursive: true, force: true });
  }
});

// As wayfire logs it; without 3D the card refuses the compositor's buffers and no frame is ever shown.
const withCard = (card) => `#!/usr/bin/env bun
import net from "node:net";
import path from "node:path";
import { appendFileSync } from "node:fs";
const renderer = process.env.WLR_RENDERER ?? "gles2";
appendFileSync(path.join(import.meta.dir, "started"), renderer + "\\n");
if (renderer === "gles2") console.log("[render/gles2/renderer.c:541] GL renderer: ${card}" + "\\n" + "x".repeat(9000));
net.createServer().listen(path.join(process.env.XDG_RUNTIME_DIR, "wayland-7"), () => console.log("Using socket name wayland-7"));
process.on("SIGTERM", () => process.exit(0));
`;

test("with a 3D card the display uses it, without one it draws without OpenGL, and knows that the next time", async () => {
  const runtimeDir = await mkdtemp(path.join(os.tmpdir(), "studio-runtime-"));
  const started = async card => {
    const bin = await mkdtemp(path.join(os.tmpdir(), "studio-fake-wayfire-"));
    const wayfire = path.join(bin, "wayfire");
    await writeFile(wayfire, withCard(card), { mode: 0o755 });
    const display = new HeadlessDisplay({ width: 64, height: 64, runtimeDir, wayfire, startTimeoutMs: 10000 });
    try {
      await display.start();
      expect((await stat(display.socket)).isSocket()).toBe(true);
      return (await readFile(path.join(bin, "started"), "utf8")).trim().split("\n");
    } finally { await display.stop(); await rm(bin, { recursive: true, force: true }); }
  };
  try {
    expect(await started("Mesa Intel(R) Graphics")).toEqual(["gles2"]);
    expect(await started("llvmpipe (LLVM 23.1.5, 256 bits)")).toEqual(["gles2", "pixman"]);
    expect(await started("llvmpipe (LLVM 23.1.5, 256 bits)")).toEqual(["pixman"]);
    expect(await readdir(runtimeDir)).toEqual([]);
  } finally { await rm(runtimeDir, { recursive: true, force: true }); }
});
