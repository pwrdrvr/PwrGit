import { appendFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { beforeEach, expect } from "vitest";
import { gitLaunchCircuitBreaker } from "../git-launch-circuit-breaker";
import { GitTripwire } from "./git-tripwire";

const directory = process.env.PWRGIT_GIT_DIAGNOSTICS_DIR;
const file = directory ? join(directory, `git-${process.pid}-${randomUUID()}.jsonl`) : undefined;
let artifactFailed = false;
const observedSuites = new Set([
  "branch-lifecycle.test.ts",
  "partial-staging.test.ts",
  "project-tools.integration.test.ts",
  "rebase-assistant.test.ts",
  "remote.test.ts",
  "repo-indexer.property.test.ts",
]);
beforeEach(context => {
  // Fast back-to-back real-Git test cases must not accumulate into the
  // process-wide launch-rate window across tests.
  gitLaunchCircuitBreaker.reset();
  const suite = basename(expect.getState().testPath ?? "");
  if (!observedSuites.has(suite)) return;
  const tripwire = new GitTripwire(row => {
    const line = JSON.stringify({ suite, testId: context.task.id, workerPid: process.pid, ...row });
    if (file && directory) {
      try { mkdirSync(directory, { recursive: true }); appendFileSync(file, `${line}\n`); }
      catch {
        if (!artifactFailed) process.stderr.write("[git-tripwire] artifact unavailable\n");
        artifactFailed = true;
      }
    }
    if (row.alert) process.stderr.write(`[git-tripwire] ${line}\n`);
  });
  context.onTestFinished(() => tripwire.finish(context.task.result?.state === "fail"));
});
