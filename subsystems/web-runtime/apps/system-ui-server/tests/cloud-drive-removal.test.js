// Files that are only in a cloud drive's cache are lost with the drive. So a drive, or an account with one, stays while any
// wait for their upload; losing them is a choice that only the person can make, never the Assistant.
import { expect, test } from "bun:test";
import StorageAccountService from "../src/server/services/StorageAccountService.js";
import StorageRpc from "../src/server/rpc/StorageRpc.js";
import UserAccountService from "../src/server/services/UserAccountService.js";
import CloudDrivesPanel from "../../settings/src/client/components/panels/CloudDrivesPanel.js";
import OnlineAccountsPanel from "../../settings/src/client/components/panels/OnlineAccountsPanel.js";
import { runAsAgent } from "../src/server/helpers/agent-actor.js";

const drive = { driveId: "11111111-1111-4111-8111-111111111111", label: "Cloud", accountId: "oa", enabled: true, ownerUid: 1000, assignedUids: [1000], assignmentMode: "selected" };
const storage = (files) => {
  const service = Object.create(StorageAccountService.prototype), sent = [];
  service.read = async () => ({ files }); service.mutate = async (args) => { sent.push(args[0]); return { success: true }; };
  service.listDrives = async () => [drive]; service.listSyncPolicies = service.listHomeSync = service.listBackups = async () => [];
  return { service, sent };
};

test("a drive with files that wait is not removed; without any it is", async () => {
  const waits = storage(3), free = storage(0);
  await expect(waits.service.removeDrive(drive.driveId)).rejects.toMatchObject({ code: "UPLOADS_WAITING", files: 3 });
  expect(waits.sent).toEqual([]);
  await free.service.removeDrive(drive.driveId);
  expect(free.sent).toEqual(["storage-drive-remove"]);
});

test("when nobody can say how many wait, the drive stays", async () => {
  const { service, sent } = storage(0);
  service.read = async () => { throw new Error("no answer"); };
  await expect(service.removeDrive(drive.driveId)).rejects.toThrow("no answer");
  expect(sent).toEqual([]);
});

test("losing the files is the person's choice: the Assistant cannot make it", async () => {
  const { service, sent } = storage(3);
  await expect(runAsAgent(() => service.removeDriveAnyway(drive.driveId))).rejects.toMatchObject({ code: "HUMAN_ONLY" });
  expect(sent).toEqual([]);
  await service.removeDriveAnyway(drive.driveId);
  expect(sent).toEqual(["storage-drive-remove-anyway"]);
  const source = await Bun.file(new URL("../src/server/rpc/StorageRpc.js", import.meta.url)).text();
  expect(source).toMatch(/asksPerson: [^\n]*risk: "destructive"[^\n]*\n\s*async removeDriveAnyway/u);
  expect(typeof StorageRpc.prototype.removeDriveAnyway).toBe("function");
});

test("an online account with such a drive stays, also with force", async () => {
  const { service } = storage(2), removed = [];
  const accounts = Object.create(UserAccountService.prototype);
  Object.assign(accounts, { _accounts: new Map([["oa", { id: "oa", scope: "user", assignedUid: 1000, providerId: "x" }]]), appServer: { getService: async () => service }, _getCurrentOwnerId: () => "u", _getCurrentOwnerUid: () => 1000, getCredentials: async () => { removed.push("read"); return null; }, removeCredentials: async () => { removed.push("gone"); } });
  await expect(accounts.removeAccount("oa")).rejects.toMatchObject({ code: "ACCOUNT_IN_USE" });
  await expect(accounts.removeAccount("oa", { force: true })).rejects.toMatchObject({ code: "UPLOADS_WAITING" });
  expect(removed).toEqual([]);
});

test("Settings says how many wait, waiting is the way out, and only a yes loses them", async () => {
  for (const [files, answer, expected] of [[3, false, []], [3, true, ["StorageRpc.removeDriveAnyway"]]]) {
    const called = [], asked = [];
    const panel = new CloudDrivesPanel();
    panel.drives = [drive]; panel.me = 1000; panel.render = async () => {};
    panel.shell = { elevationToken: "user-scope", t: (key, params = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => params[name]), showStatus() {}, log: { warn() {} },
      rpc: async (method) => { if (method === "StorageRpc.waitingUploads") return { files }; called.push(method); return {}; },
      destructiveDialog: async (text, options) => { asked.push({ text, ...options }); return answer; } };
    await panel.action(drive.driveId, "remove", {});
    expect(called).toEqual(expected);
    expect(asked).toEqual([expect.objectContaining({ humanOnly: true, text: expect.stringContaining("not uploaded yet: 3."), labels: { primary: "Remove and lose the files", secondary: "Wait for the upload" } })]);
  }
});

test("an account that is still used is refused with what to do", async () => {
  const said = [], panel = Object.create(OnlineAccountsPanel.prototype);
  Object.defineProperty(panel, "log", { value: { warn() {} } });
  panel.shell = { t: (key) => key, alertDialog: async (text) => { said.push(text); } };
  await panel.accountNotRemoved({ code: "ACCOUNT_IN_USE" }); await panel.accountNotRemoved({});
  expect(said).toEqual([expect.stringContaining("Remove it first"), expect.stringContaining("Try again")]);
});
