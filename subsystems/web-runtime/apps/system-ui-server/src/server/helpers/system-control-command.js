import { exec } from "node:child_process";

// Publication is admitted only after a successful command exit.
export function runSystemControlCommand(command, options, onSuccess, execute = exec) {
  return new Promise((resolve, reject) => {
    execute(command, options, error => {
      if (error) { resolve(false); return; }
      Promise.resolve().then(onSuccess).then(() => resolve(true), reject);
    });
  });
}
