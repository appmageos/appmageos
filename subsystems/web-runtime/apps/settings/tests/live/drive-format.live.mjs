// Settings, page Disks: erase and format a drive as a person does it, then Safe Eject. The drive is made of memory for this
// run (scsi_debug, removable) and is gone afterwards. No other drive can be meant: before the password is asked for, and
// again before Erase & Format is pressed, the drive is compared with the one made here by serial number, size and its place in /sys.
// The password is not typed here: "PASSWORD MAY BE GIVEN" on stderr says when `just instance auth-prompt` may answer.
// Run: just test-app-script <instance> <uid> settings/tests/live/drive-format.live.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, readdir, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { LiveApp } from "./live-app.mjs";
import { handsOf } from "./real-hands.mjs";

const run = async (program, ...args) => (await promisify(execFile)(program, args, { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
const uid = process.argv[2], app = new LiveApp({ uid, appId: "org.appmage.Settings", name: "Settings" }), hand = handsOf(uid);
const PRODUCT = `LIVE-${randomBytes(5).toString("hex")}`, OLD = "HOLIDAY", NEW = "LIVETEST"; // a product name has 16 characters
const loaded = () => access("/sys/module/scsi_debug").then(() => true, () => false);
const ours = async () => {
  const found = [];
  for (const name of await readdir("/sys/class/block")) {
    const place = await realpath(`/sys/class/block/${name}`).catch(() => "");
    if (/\/pseudo_\d+\/adapter\d+\/host\d+\//u.test(place) && /^sd[a-z]+$/u.test(name)) found.push(name);
  }
  return found;
};
const about = async (name) => {
  const [drive] = JSON.parse(await run("lsblk", "--json", "--bytes", "--output", "KNAME,SERIAL,WWN,SIZE,MODEL,FSTYPE,LABEL,MOUNTPOINTS", `/dev/${name}`)).blockdevices;
  return drive;
};
const same = (now, then) => ["kname", "serial", "wwn", "size", "model"].every((part) => now[part] === then[part]);
const digest = async (name) => (await run("sha256sum", `/dev/${name}`)).split(" ")[0];
let drive = null, made = false;

app.cleanup(async () => {
  if (!made) return;
  for (const name of await ours()) for (const at of (await about(name)).mountpoints || []) if (at) await run("umount", at);
  await run("udevadm", "settle");
  await run("modprobe", "--remove", "scsi_debug");
  assert.equal(await loaded(), false, "The drive of the test is still there");
});

const see = async (code) => (await app.person([{ action: "eval", code }]))[0];
const click = (selector) => app.person([{ action: "wait", selector, state: "visible" }, { action: "click", selector }]);
const state = async () => (await app.assistant("app.state.read", { id: "settings.state" })).value.loadState;
const MODAL = ".disk-format-modal", SUBMIT = `${MODAL} #form-format-disk button[type=submit]`, TICK = `${MODAL} [name=understood]`;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** The drive the open question means is the one made here, now. Everything else ends the script. */
const itIsOurs = async () => {
  const names = await ours();
  assert.deepEqual(names, [drive.kname], "Another drive of memory is there");
  const now = await about(drive.kname);
  assert.ok(same(now, drive), "The drive is not the one this script made");
  const { devices } = await app.rpc("DiskRpc.inventory"); // not renewed: the page would then have to ask again
  const listed = devices.filter((item) => item.kernelName === drive.kname);
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].serial ?? drive.serial, listed[0].sizeBytes, listed[0].model], [drive.serial, drive.size, PRODUCT], "The page's list has other values for it");
  assert.equal(devices.filter((item) => String(item.model).includes(PRODUCT) && item.type === "disk").length, 1);
  const named = await see(`return document.querySelector(${JSON.stringify(MODAL)})?.textContent || "";`);
  assert.ok(named.includes(PRODUCT), "The question names another drive");
  return named;
};
const allow = (what) => console.error(`PASSWORD MAY BE GIVEN: ${what}`);

try {
  if (await loaded()) throw new Error("scsi_debug is loaded already, by somebody else: nothing was tried");
  await run("modprobe", "scsi_debug", "dev_size_mb=256", "removable=1", `inq_product=${PRODUCT}`);
  made = true;
  await run("udevadm", "settle");
  const names = await ours();
  assert.equal(names.length, 1, "Not exactly one drive was made");
  assert.equal((await about(names[0])).model, PRODUCT);
  await run("mkfs.ext4", "-q", "-L", OLD, `/dev/${names[0]}`);
  await run("udevadm", "settle");
  drive = await about(names[0]);
  assert.ok(drive.serial, "The drive has no serial number");
  console.error(`made ${JSON.stringify(drive)}`);

  const page = async () => {
    await click('[data-tab="disks"]');
    return app.until(async () => { const now = await state(); return now?.panelId === "disks" && ["ready", "locked"].includes(now.phase) && now.phase; }, "The page Disks did not open");
  };
  const BUTTON = `[...document.querySelectorAll(".btn-format-disk")].filter((button) => button.dataset.name.includes(${JSON.stringify(PRODUCT)}))`;

  await app.test("Cancel in the password window: the page stays locked and the drive as it was", { job: "disks-format", way: "failure" }, async () => {
    const before = await digest(drive.kname);
    await app.openFromLauncher();
    assert.equal(await page(), "locked");
    await click("#btn-tab-unlock");
    await wait(4000);
    console.error("the password window is open");
    await wait(3000);
    await hand.key("Escape");
    await wait(2000);
    assert.equal((await state()).phase, "locked", "Settings was unlocked without a password");
    assert.equal(await see("return document.querySelectorAll('.btn-format-disk').length;"), 0);
    assert.equal(await digest(drive.kname), before, "The drive changed after Cancel");
  });

  await app.test("The question names what is on the drive, and its button is off without the tick", { job: "disks-format", way: "person" }, async () => {
    const before = await digest(drive.kname);
    assert.deepEqual([await ours(), same(await about(drive.kname), drive)], [[drive.kname], true], "The drive is not the one this script made");
    await click("#btn-tab-unlock");
    allow(`open the page Disks, with the drive ${drive.serial} of ${drive.size} bytes`);
    await app.until(async () => (await state())?.phase === "ready", "Settings was not unlocked", 120_000);
    await app.until(() => see(`return ${BUTTON}.length === 1;`), "The page doesn't show the drive");
    await see(`${BUTTON}[0].click(); return true;`);
    const text = await itIsOurs();
    assert.ok(text.includes(OLD) && text.includes("ext4"), "The question doesn't name what is on the drive");
    await app.person([{ action: "eval", code: `const s = document.querySelector("${MODAL} [name=filesystem]"); s.value = "exfat"; s.dispatchEvent(new Event("change", { bubbles: true })); return s.value;` },
      { action: "type", selector: `${MODAL} [name=label]`, value: NEW }]);
    assert.equal(await see(`return document.querySelector(${JSON.stringify(SUBMIT)}).disabled;`), true, "The button isn't off without the tick");
    await hand.click(app.target, SUBMIT);
    await wait(3000);
    assert.equal(await see(`return Boolean(document.querySelector(${JSON.stringify(MODAL)}));`), true);
    assert.equal(await digest(drive.kname), before, "The drive changed without the tick");
  });

  await app.test("With the tick the drive is formatted to exFAT", { job: "disks-format", way: "person" }, async () => {
    await hand.click(app.target, TICK);
    await app.until(() => see(`return document.querySelector(${JSON.stringify(SUBMIT)}).disabled === false;`), "The tick doesn't switch the button on");
    await itIsOurs(); // the last look before it is erased
    await app.person([{ action: "click", selector: SUBMIT }]);
    await app.until(async () => { const now = await about(drive.kname), all = [now, ...(now.children || [])]; return all.some((part) => part.fstype === "exfat" && part.label === NEW); }, "The drive isn't exFAT", 120_000);
    assert.ok(same(await about(drive.kname), drive));
    await app.until(() => see(`return !document.querySelector(${JSON.stringify(MODAL)});`), "The question stays open");
  });

  await app.test("Safe Eject lets the drive go", { job: "disks-eject", way: "person" }, async () => {
    if ((await state()).phase !== "ready") await page();
    const disks = await app.rpc("RemovableMediaRpc.list"), mine = disks.find((item) => item.id.startsWith(`${drive.kname}:`));
    assert.ok(mine, `The drive is not among the plugged-in ones: ${JSON.stringify(disks).slice(0, 300)}`);
    await click(`.btn-removable-action[data-id=${JSON.stringify(mine.id)}]`);
    await app.until(async () => !(await ours()).includes(drive.kname) || (await app.rpc("RemovableMediaRpc.list")).find((item) => item.id === mine.id)?.state === "ejected", "The drive was not ejected", 60_000);
  });
} finally { await app.finish(); }
