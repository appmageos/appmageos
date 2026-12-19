// Check 7, engine version: the machine that renders runs the committed Studio engine (qa/engineHash.js). The caller
// gives the committed fingerprint (`engine.expected`, e.g. from `git show HEAD:` on the workstation); a different
// fingerprint here refuses the render. Without an expected value the check is skipped (an ordinary user's Studio
// has no commit to compare with), and the report says so.
import { finding } from "../common.js";

export const engine = {
  id: "engine",
  title: "Engine matches the committed one",
  run({ engine: e }) {
    if (!e?.actual) return { skipped: "this machine's engine fingerprint is unknown" };
    if (!e.expected) return { skipped: `no committed fingerprint given (this machine: ${e.actual})`, meta: { actual: e.actual } };
    const findings = e.expected === e.actual ? [] : [finding("fail", `this machine runs Studio engine ${e.actual}, the committed engine is ${e.expected}: sync the committed code (or commit what was reviewed) before a final render`)];
    return { findings, meta: { actual: e.actual, expected: e.expected } };
  },
};
