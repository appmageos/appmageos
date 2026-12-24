import { execFile } from "node:child_process";

// The command is a program and its arguments. Publication is admitted only after a successful command exit.
export function runSystemControlCommand([file, ...args], options, onSuccess, execute = execFile) {
  return new Promise((resolve, reject) => {
    execute(file, args, options, error => { // env-ok: every caller's options carry a built env
      if (error) { resolve(false); return; }
      Promise.resolve().then(onSuccess).then(() => resolve(true), reject);
    });
  });
}
