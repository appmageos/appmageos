// Where a new contact is saved, said before it is saved: Contacts, Phone and Mail use one module.
import test from "node:test";
import assert from "node:assert/strict";
import { askWhere, contactPlaces, whereSaved } from "../src/client/components/OsContactPlaces.js";
import { MailDetailPane } from "../../mail/src/client/components/MailDetailPane.js";

const t = (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_all, name) => values[name]);
const LOCAL = { id: "source_local", displayName: "AppMageOS Local Contacts", writable: true };
const GOOGLE = { id: "source_g", displayName: "ada@example.org", writable: true, isDefault: true };

test("every writable account and this computer are offered; unreadable places mean this computer", () => {
  assert.deepEqual(contactPlaces([LOCAL, GOOGLE, { id: "source_w", displayName: "WhatsApp" }], t).map(({ id, isDefault }) => [id, isDefault]), [["source_g", true], ["source_local", false]]);
  for (const none of [null, [], [LOCAL]]) assert.deepEqual(contactPlaces(none, t), [{ id: "source_local", name: "Only on this computer", own: true, isDefault: true }]);
  assert.deepEqual(contactPlaces([LOCAL, GOOGLE], t).map((place) => whereSaved(place, t)), ["This contact is saved in ada@example.org and on this computer.", "This contact is saved only on this computer."]);
});

test("the dialog says where, offers this computer, and anything else saves nothing", async () => {
  for (const [answer, place] of [["source_g", "source_g"], ["source_local", "source_local"], ["cancel", null], [undefined, null]]) {
    let asked;
    const showDialog = async (...question) => { asked = question; return answer; };
    assert.equal(await askWhere({ showDialog, name: "Priya", sources: [LOCAL, GOOGLE], t }), place);
    assert.match(asked[1], /Save Priya in Contacts\?\nThis contact is saved in ada@example\.org/u);
    assert.deepEqual(asked[2].actions.map(({ label }) => label), ["Cancel", "Only on this computer", "Save in ada@example.org"]);
  }
});

test("Mail saves a sender under the name, where the person chose, and a failure is not said as success", async () => {
  for (const fails of [false, true]) {
    const sent = [], said = [], pane = Object.create(MailDetailPane.prototype);
    Object.defineProperty(pane, "log", { value: { warn() {} } });
    pane.callbacks = { showDialog: async () => "source_local", alertDialog: async (text) => { said.push(text); } };
    pane.store = { rpc: async (method, params) => { if (method === "ContactsRpc.listSources") return [LOCAL, GOOGLE]; if (fails) throw new Error("raw words"); sent.push(params); } };
    await pane._saveSender({ email: "priya@example.org", name: "Priya" });
    assert.deepEqual(sent, fails ? [] : [{ displayName: "Priya", emails: [{ value: "priya@example.org", label: "work" }], sourceId: "source_local" }]);
    assert.match(said.join(), fails ? /couldn't be saved/u : /is in Contacts now/u);
  }
});
