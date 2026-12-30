import { createHash } from "node:crypto";
import type { TestContext } from "vitest";

export const retryTestBodyStarted = "pwrgitRetryTestBodyStarted";
export const retryPropertySeedKey = "pwrgitRetryPropertySeed";

// Call from the test callback, after Vitest resolves its fixtures. The signal
// prevents a fixture that yields after timeout from marking the test body.
export function markRetryableTestBody(task: TestContext["task"]): void {
  if (!task.context.signal.aborted) Object.assign(task.meta, { [retryTestBodyStarted]: true });
}

// GitHub retains the run ID for local retries, fresh runners and rerun attempts.
// Vitest keeps the same ID when retrying. Include it so batches within
// a single property generate distinct sequences. Locally, keep fast-check's
// own randomness.
export function markRetryablePropertyBody(task: TestContext["task"]): { seed?: number } {
  markRetryableTestBody(task);
  const runId = process.env.GITHUB_RUN_ID;
  if (!runId || !/^\d+$/.test(runId)) return {};
  const seed = createHash("sha256").update(`${runId}:${task.id}`).digest().readInt32BE(0);
  Object.assign(task.meta, { [retryPropertySeedKey]: seed });
  return { seed };
}
