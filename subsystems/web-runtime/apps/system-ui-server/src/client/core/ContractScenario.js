import { contractError } from "./ApplicationContract.js";

/** Same scenario works with an in-process contract or exact-target transport adapter. */
export async function runContractScenario(adapter, steps) {
  const results = [];
  for (const step of steps) {
    if (step.command) {
      const outcome = await adapter.execute(step.command, step.input ?? {});
      if (step.requireVerification && outcome.verification?.passed !== true) throw contractError("VERIFICATION_FAILED", `Unverified scenario command: ${step.command}`);
      results.push({ command: step.command, outcome });
      continue;
    }
    if (!step.state || typeof step.path !== "string") throw contractError("INVALID_SCENARIO", "State assertion requires state and path");
    const timeout = step.timeoutMs ?? 0;
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 30_000) throw contractError("INVALID_SCENARIO", "Invalid assertion deadline");
    const started = Date.now();
    let actual;
    do {
      const snapshot = await adapter.read(step.state, step.input ?? {});
      actual = step.path.split(".").reduce((value, key) => value?.[key], snapshot.value);
      const matched = step.near !== undefined
        ? typeof actual === "number" && typeof step.near === "number" && Math.abs(actual - step.near) <= (step.tolerance ?? 0)
        : JSON.stringify(actual) === JSON.stringify(step.equals);
      if (matched) break;
      if (Date.now() - started >= timeout) throw contractError("SCENARIO_ASSERTION_FAILED", `Unexpected ${step.state}.${step.path}: ${JSON.stringify(actual)}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (true);
    results.push({ state: step.state, path: step.path, actual });
  }
  return { passed: true, results };
}
