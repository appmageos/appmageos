// Settings' pages for look, input and apps, on a running system (the cases: tests/helpers/part-c-cases.js).
// Run: just test-app-script <instance> <uid> settings/tests/live/part-c.live.mjs
import plan from "../qualification/part-c.json";
import { partC } from "../helpers/part-c-cases.js";
import { LiveApp } from "./live-app.mjs";

const app = new LiveApp({ uid: process.argv[2], appId: "org.appmage.Settings", name: "Settings" });
try { await partC(app, plan); } finally { await app.finish(); }
