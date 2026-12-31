// The list's contact names were drawn in --os-on-color (white, the colour for text ON the accent) on the list's
// light background, so in light mode every name was invisible and only the company line showed (test laptop, 2026-12-09).
import test from "node:test";
import assert from "node:assert/strict";
import { ContactsListPane } from "../src/client/components/ContactsListPane.js";

test("a contact's name in the list uses the primary text colour, not the on-accent colour", () => {
  const list = { innerHTML: "", querySelectorAll: () => [] };
  const pane = Object.create(ContactsListPane.prototype);
  pane.container = { querySelector: sel => (sel === "#contacts-cards-list" ? list : null), querySelectorAll: () => [] };
  pane.renderedChunkLimit = 50;
  pane.t = s => s;
  pane._bindCardEvents = () => {};
  try {
    pane._renderCards({ contacts: [{ id: "c1", displayName: "Dr. Kiran Zelmont", organizations: [{ name: "Bright Smile Dental Clinic" }] }], selectedContactId: null, selectedContactIds: new Set(), isMultiSelectMode: false, isLoading: false });
  } catch { /* event binding needs a DOM; the markup is already written */ }
  const span = list.innerHTML.match(/<span style="([^"]*)" data-i18n-skip>Dr\. Kiran Zelmont<\/span>/u);
  assert.ok(span, "the name is rendered");
  assert.doesNotMatch(span[1], /--os-on-color/u);
  assert.match(span[1], /color:var\(--os-text-primary/u);
});
