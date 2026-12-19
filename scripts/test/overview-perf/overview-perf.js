// TASK-880: measures the workspace overview on a live instance, from inside the system_overlay page (run by
// scripts/test/overview-perf/run.sh through `os-cfg ui eval`). Opens the overview the way the panel does, waits
// for its live pictures, optionally moves to the next workspace and back (MOVES = true: this switches the real
// workspace), closes it, and returns the timings in milliseconds from the open request.
const MOVES = __MOVES__;
const mc = app.layoutEngine.componentManager.managedComponents;
let ov = null;
for (const [key, value] of mc) if (String(key).startsWith("OsWorkspaceOverview-")) ov = value?.instance || value?.component || value;
if (!ov) return { ok: false, error: "no workspace overview in this page" };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, ms) => { const end = performance.now() + ms; while (performance.now() < end) { if (check()) return true; await sleep(5); } return false; };
const t0 = performance.now();
await ov.rpc("DesktopWindowRpc.openTransientSurface", {
  component: "workspaces", lane: "interactive", source: { coordinateSpace: "screen" },
  anchor: { x: 0, y: 0, width: 0, height: 0 }, placement: "center",
  behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true }, props: {}
});
const opened = await until(() => ov.timings?.start >= t0 && ov.timings?.mirrorsPlaced, 3000);
const rel = value => (typeof value === "number" ? Math.round(value - t0) : null);
const open = { activate: rel(ov.timings?.start), dataReady: rel(ov.timings?.dataReady), firstFrame: rel(ov.timings?.firstFrame), picturesPlaced: rel(ov.timings?.mirrorsPlaced) };
const moves = [];
if (MOVES && opened && ov.targets.length > 1) {
  const from = ov.currentIndex;
  for (const index of [from === 0 ? 1 : from - 1, from]) {
    await ov.switchWorkspace(index);
    await until(() => ov.lastMove?.painted, 500);
    const m = ov.lastMove || {};
    moves.push({ rendered: Math.round(m.rendered - m.start), painted: Math.round(m.painted - m.start), compositorConfirmed: Math.round(m.confirmed - m.start) });
  }
}
ov.close();
const budget = { firstFrame: 150, movePainted: 34 };
const problems = [];
if (!opened) problems.push("the overview did not finish opening in 3 s");
if (open.firstFrame > budget.firstFrame) problems.push(`first frame after ${open.firstFrame} ms (budget ${budget.firstFrame})`);
for (const m of moves) if (m.painted > budget.movePainted) problems.push(`a move painted after ${m.painted} ms (budget ${budget.movePainted}, two frames)`);
return { ok: problems.length === 0, open, moves, windows: ov.targets?.map?.(t => (t.windows || []).length), budget, problems };
