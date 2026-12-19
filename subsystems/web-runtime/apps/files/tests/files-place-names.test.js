// 2026-12-09: inside Home or a Cloud Drive the path bar showed /home/<login> or
// /run/appmage/cloud-drives/<uid>/<drive id>, and a drive's tab its id. The trail now starts at
// the place's name (the login name never shows) and a drive's tab is the drive's label.
import test from "node:test";
import assert from "node:assert/strict";
import { FileSidebar } from "../src/client/components/FileSidebar.js";
import { FileBreadcrumbs } from "../src/client/components/FileBreadcrumbs.js";

const MOUNT = "/run/appmage/cloud-drives/1000/08d1bede-b6d1-408e-99fc-3b61135dbe5e";

function sidebarWith() {
  const s = Object.create(FileSidebar.prototype);
  Object.assign(s, {
    t: (k) => k,
    shortcuts: s.placesFrom({ home: "/home/demo" }),
    cloudDrives: [{ enabled: true, label: "Cloud Drive", mountPath: MOUNT }],
  });
  return s;
}

function fakeEl(tag = "el", cls = "", text = "") {
  const node = { tag, className: cls, textContent: text, children: [], dataset: {}, innerHTML: "",
    append(...items) { for (const i of items) node.children.push(typeof i === "string" ? { textContent: i, children: [] } : i); },
    appendChild(c) { node.children.push(c); return c; }, replaceChildren() { node.children = []; } };
  return node;
}
const textOf = (n) => (n.innerHTML || "").replace(/<[^>]*>/g, "") + (n.textContent || "") + n.children.map(textOf).join("");

function trail(path) {
  const b = Object.create(FileBreadcrumbs.prototype);
  const container = fakeEl("div");
  const navigated = [];
  Object.assign(b, {
    path, container,
    app: { sidebar: sidebarWith(), navigateTo: (p) => navigated.push(p) },
    el: (tag, cls, text) => fakeEl(tag, cls, text),
    button: (cls, html, fn) => Object.assign(fakeEl("button", cls), { innerHTML: html, click: fn }),
  });
  b.renderSegments();
  const buttons = container.children.filter((c) => c.tag === "button");
  return { buttons, labels: buttons.map((x) => textOf(x).trim()), navigated };
}

test("a Cloud Drive's trail starts at the drive's name and never shows its id", () => {
  const { buttons, labels, navigated } = trail(`${MOUNT}/Photos`);
  assert.deepEqual(labels, ["Cloud Drive", "Photos"]);
  assert.match(buttons[0].innerHTML, /bi-cloud/);
  buttons[0].click(); buttons[1].click();
  assert.deepEqual(navigated, [MOUNT, `${MOUNT}/Photos`]);
});

test("Home's trail starts at Home, without the login name", () => {
  const { labels } = trail("/home/demo/Documents");
  assert.deepEqual(labels, ["Home", "Documents"]);
});

test("other paths keep the full trail from the root", () => {
  const { labels } = trail("/etc/systemd");
  assert.deepEqual(labels, ["", "etc", "systemd"]);
});

test("the sidebar names Home and each drive for the path bar and tabs", () => {
  assert.deepEqual(sidebarWith().placeRoots(), [
    { path: "/home/demo", label: "Home", icon: "house" },
    { path: MOUNT, label: "Cloud Drive", icon: "cloud" },
  ]);
});
