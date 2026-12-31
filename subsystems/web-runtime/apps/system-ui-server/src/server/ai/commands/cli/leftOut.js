// Commands whose definition is wrong. One costs only itself: it is left out of os-cfg and the os tool and named here,
// everything else loads. Both name them when they start (stderr, the log); the build check fails on them.
const leftOut = new Map();

/** Leaves a command out, with the reason. */
export function leaveOut(path, error) { if (!leftOut.has(path)) leftOut.set(path, error?.message || String(error)); }

/** What was left out: [{ path, reason }]. */
export const leftOutCommands = () => [...leftOut].map(([path, reason]) => ({ path, reason }));
