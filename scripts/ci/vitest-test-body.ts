import type { TestContext } from "vitest";

export const retryTestBodyStarted = "pwrgitRetryTestBodyStarted";
export const retryPropertySeedKey = "pwrgitRetryPropertySeed";

// Call from the test callback, after Vitest resolves its fixtures. The signal
// prevents a fixture that yields after timeout from marking the test body.
export function markRetryableTestBody(task: TestContext["task"]): void {
  if (!task.context.signal.aborted) Object.assign(task.meta, { [retryTestBodyStarted]: true });
}

// GitHub retains the run ID for local retries, fresh runners and rerun attempts.
// Use a new seed for each CI run, and fast-check's own randomness locally.
export function retryPropertySeed(task: TestContext["task"]): number | undefined {
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId || !/^\d+$/.test(runId) || !Number.isSafeInteger(Number(runId))) return undefined;
  const seed = Number(runId) | 0;
  Object.assign(task.meta, { [retryPropertySeedKey]: seed });
  return seed;
}
