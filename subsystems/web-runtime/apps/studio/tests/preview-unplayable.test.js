import { describe, expect, test } from "bun:test";
import { unplayablePlan } from "../src/client/preview/PreviewEngine.js";

// showcase preview 2026-12-11: the shared preview link was blank while plan.json held only a compile error
describe("the preview page is never blank", () => {
  test("a plan plays: nothing to show instead", () => {
    expect(unplayablePlan({ plan: { layers: [] }, error: { stage: "compile", problems: ["x"] } })).toBeNull();
  });
  test("only an error: the problem in plain words", () => {
    const p = unplayablePlan({ kind: "studio-preview", live: true, error: { stage: "compile", revision: "7868d5555fd6aa", at: "2026-12-10T19:48:00Z",
      problems: ['clip s08-make-one.c-app: in mark "netflix-start" is not in take s08-make-one'] } }, { status: 503 });
    expect(p.title).toBe("Can't show this revision");
    expect(p.lines[0]).toBe('This revision did not compile: clip s08-make-one.c-app: in mark "netflix-start" is not in take s08-make-one.');
    expect(p.lines.join("\n")).toContain("Revision 7868d555");
  });
  test("no answer at all still says something", () => {
    expect(unplayablePlan(null, { status: 502 }).lines[0]).toContain("answered 502");
  });
});
