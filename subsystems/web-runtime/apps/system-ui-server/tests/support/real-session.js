// A test has a home and a runtime folder of its own (scripts/lib/test-home.mjs), so it reaches no session. The few that
// prove something with the real user manager (systemd-run --user --scope) import this file first. Such a test gives every
// path it uses itself: the home stays the test's.
const real = JSON.parse(process.env.APPMAGE_TEST_REAL_SESSION || "{}");
for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (real[name]) process.env[name] = real[name];
