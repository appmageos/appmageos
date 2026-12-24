/**
 * [program, arguments] that run ARGV (a program and its arguments) in USER's graphical session. No shell reads
 * them: a value of a setting or a device stays one argument, whatever is in it.
 */
export function sessionCommand(user, argv, { pulse = false, root = process.getuid?.() === 0 } = {}) {
  const runtimeDir = `/run/user/${user.uid}`;
  const inSession = ["WAYLAND_DISPLAY=wayland-1", `XDG_RUNTIME_DIR=${runtimeDir}`, ...(pulse ? [`PULSE_RUNTIME_PATH=${runtimeDir}/pulse`] : []), ...argv];
  return root ? ["runuser", ["-u", user.username, "--", "env", ...inSession]] : ["env", inSession];
}
