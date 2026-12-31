import test from "node:test";
import assert from "node:assert/strict";
import { controlProblems } from "../check-client-controls.mjs";

test("a button with only a picture needs a name", () => {
  assert.equal(controlProblems('x\n<button class="c"><i class="bi bi-x-lg"></i></button>')[0], "2: a button with only a picture has no name; give it an aria-label");
  assert.equal(controlProblems('<button>\n <svg viewBox="0 0 1 1"><path d="M0 0"/></svg>\n</button>').length, 1);
  assert.equal(controlProblems('<button class="x ${on ? "on" : ""}" data-id="${escapeHtml(c.id)}"><i></i></button>').length, 1, "a value inside another attribute is no name");
  for (const fine of ['<button class="x" ${name}><i></i></button>', '<button aria-label="Close"><i class="bi bi-x-lg"></i></button>', '<button title="${t("Close")}"><i></i></button>', '<button><i class="bi"></i>Close</button>',
    '<button><i class="bi"></i><span></span></button>', '<button class="filled-later"></button>', '<button><i class="bi"></i> ${t("Close")}</button>']) assert.deepEqual(controlProblems(fine), [], fine);
});

test("an inline outline:none hides the keyboard's place", () => {
  assert.equal(controlProblems('<input type="text" style="width:100%; outline:none;">').length, 1);
  assert.equal(controlProblems('<select style="outline: 0"></select>').length, 1);
  assert.deepEqual(controlProblems('<input style="outline-offset:0; width:1px">'), []);
});
