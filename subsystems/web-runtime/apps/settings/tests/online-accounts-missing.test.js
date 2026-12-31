// Settings > Online Accounts asks whether an account is missing after the stored list could not be read
// (docs/panels/online-accounts.md, "When the list can't be read").
import test from "node:test";
import assert from "node:assert/strict";

const { default: OnlineAccountsPanel } = await import("../src/client/components/panels/OnlineAccountsPanel.js");

function open({ whole, answer }) {
  const calls = [], panel = new OnlineAccountsPanel();
  panel.shell = { t: (key) => key, destructiveDialog: async (text) => { calls.push(text); return answer; }, rpc: async (method) => { calls.push(method); return {}; } };
  panel.listWhole = whole; panel.render = async () => { calls.push("drawn"); };
  return { panel, calls };
}

test("the question is there only while the list is not whole", () => {
  assert.match(open({ whole: false }).panel._missingNoteHtml(), /Is an account missing here/u);
  for (const whole of [true, null]) assert.equal(open({ whole }).panel._missingNoteHtml(), "");
});

test("nothing counts as removed before the person has read what that means and said yes", async () => {
  const no = open({ whole: false, answer: false }), yes = open({ whole: false, answer: true });
  await no.panel._nothingMissing({}); await yes.panel._nothingMissing({});
  assert.match(no.calls[0], /count as removed.*Empty Trash deletes their mails/u);
  assert.equal(no.calls.length, 1);
  assert.deepEqual(yes.calls.slice(1), ["AccountRpc.confirmAccountList", "drawn"]);
});

test("the note is one row that wraps: a settings group is a column, where the text's width would become empty height", () => {
  assert.match(open({ whole: false }).panel._missingNoteHtml(), /data-testid="online-accounts-missing" style="[^"]*flex-flow:row wrap/u);
});
