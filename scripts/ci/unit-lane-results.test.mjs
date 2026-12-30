import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyFailure, decideUnitOutcome, unitRetryOutcome } from "./retry-failures.mjs";
import { collectLaneResults, laneContext, repoRelativeFile, replayableTests } from "./unit-lane-results.mjs";
import { unitJobsPassed } from "./require-unit-jobs.mjs";

const windowsPath = "D:/a/PwrGit/PwrGit/apps/desktop/git.test.ts";
const test = (id, kind, state = "failed") => ({ id, name: id, state, failureKind: kind, unsafeFailure: kind === "unsafe", message: kind, propertySeed: 95 });
const report = (tests, reason = "failed") => ({
  complete: true, shutdownComplete: true, unhandledErrors: 0, hookErrors: 0, reason,
  suites: [{ file: windowsPath, project: "desktop", errors: 0, tests }],
});

describe("bounded unit outcome", () => {
  it("delegates only remaining exact body timeouts observed at both stages", () => {
    const kinds = ["assertion", "unsafe", "body-timeout"];
    const timeout = test("timeout", "body-timeout");
    for (const initial of kinds) {
      for (const retried of kinds) {
        for (const other of ["passed", "failed"]) {
          const verdict = decideUnitOutcome({
            first: report([test("variant", initial), timeout]),
            retry: report([test("variant", retried), test("timeout", "assertion", other)]),
            retryStatus: 1,
          });
          const expected = initial === "body-timeout" && retried === "body-timeout" && other === "passed";
          expect(replayableTests(verdict).map((test) => test.id), [initial, retried, other].join("/")).toEqual(expected ? ["variant"] : []);
        }
      }
    }
    const message = 'Test timed out in 30000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".';
    expect(classifyFailure([{ name: "Error", message }, { name: "AssertionError" }], { allowVitestTimeout: true })).toBe("assertion");
  });

  it("cannot clear an incomplete, unequally seeded or mismatched replay", () => {
    const selected = { ...test("timeout", "body-timeout"), file: windowsPath, project: "desktop" };
    const plan = { tests: [selected] };
    const passed = { ...selected, state: "passed" };
    const valid = report([passed], "passed");
    for (const [candidate, status] of [
      [null, 0], [valid, 1], [{ ...valid, shutdownComplete: false }, 0],
      [report([], "passed"), 0], [report([passed, test("extra", "assertion", "passed")], "passed"), 0],
      [report([{ ...passed, name: "other" }], "passed"), 0], [report([{ ...passed, state: "skipped" }], "passed"), 0],
      [report([{ ...passed, propertySeed: 96 }], "passed"), 0],
    ]) expect(unitRetryOutcome(plan, candidate, status).outcome).toBe("incomplete");
    expect(unitRetryOutcome(plan, valid, 0).outcome).toBe("recovered");
  });
});

describe("Windows lane manifests", () => {
  const context = laneContext({ GITHUB_RUN_ID: "62", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "example",
    GITHUB_REF: "refs/heads/main", PWRGIT_TEST_PLAN: '{"windowsUnit":[1,2]}' });
  const manifest = (number, attempt, outcome, replay = []) => ({
    name: `windows-${number}-attempt-${attempt}.json`,
    manifest: { schemaVersion: 1, run: { ...context.run, attempt }, lane: { platform: "windows", number, total: 2 },
      outcome, evidence: { first: "1".repeat(64), retry: outcome === "passed" ? null : "2".repeat(64) }, replay },
  });
  const replay = (id, file = "apps/desktop/git.test.ts") => ({ id, file, name: id, project: "desktop", first: "timeout", retry: "timeout" });

  it("uses the newest valid result per lane and refuses incomplete or mixed run evidence", () => {
    const oldLane = manifest(1, 1, "delegated", [replay("old")]);
    const newLane = manifest(1, 2, "recovered");
    const otherLane = manifest(2, 1, "delegated", [replay("current")]);
    const set = [otherLane, oldLane, newLane];
    const result = collectLaneResults(context, set);
    expect(result.tests.map((test) => test.id)).toEqual(["current"]);
    expect(collectLaneResults(context, set.toReversed()).digest).toBe(result.digest);
    expect(collectLaneResults(context, [otherLane, oldLane]).digest).not.toBe(result.digest);
    for (const field of Object.keys(context.run)) {
      const modified = structuredClone(oldLane);
      modified.manifest.run[field] = field === "attempt" ? 3 : "different";
      expect(() => collectLaneResults(context, [modified, otherLane]), field).toThrow();
    }
    for (const invalid of [
      [oldLane], [oldLane, otherLane, manifest(3, 2, "passed")], [oldLane, oldLane, otherLane],
      [otherLane, manifest(1, 2, "delegated", [replay("current")])],
      [otherLane, manifest(1, 2, "delegated", [replay("escape", "../git.test.ts")])],
      [otherLane, manifest(1, 2, "delegated")],
      [otherLane, manifest(1, 2, "delegated", Array.from({ length: 20 }, (_, i) => replay(String(i))))],
    ]) expect(() => collectLaneResults(context, invalid)).toThrow();
  });

  it("round trips a Windows module across checkout roots and refuses unsafe paths", () => {
    const relative = repoRelativeFile("d:\\a\\pwrgit\\PwrGit", windowsPath);
    expect(relative).toBe("apps/desktop/git.test.ts");
    expect(repoRelativeFile("C:/runner/work/new", `C:/runner/work/new/${relative}`)).toBe(relative);
    for (const file of ["D:/a/PwrGit/PwrGit2/file", "D:/a/PwrGit/PwrGit/../file", "D:/a/PwrGit/PwrGit/file:stream"]) {
      expect(() => repoRelativeFile("D:/a/PwrGit/PwrGit", file)).toThrow();
    }
  });
});

it("requires replay exactly when eligible Windows timeouts exist", () => {
  const states = ["success", "failure", "skipped", "cancelled", ""];
  for (const windowsScheduled of [false, true]) {
    const valid = windowsScheduled ? new Set(["success/success/success/skipped/0", "success/success/success/success/1"]) : new Set();
    for (const linux of states) for (const windows of states) for (const collector of states) for (const replay of states) {
      for (const count of ["", "0", "1", "junk"]) {
        const key = [linux, windows, collector, replay, count].join("/");
        const expected = windowsScheduled ? valid.has(key)
          : linux === "success" && windows === "skipped" && collector === "skipped" && replay === "skipped";
        expect(unitJobsPassed({ linux, windows, collector, replay, count, windowsScheduled }), key).toBe(expected);
      }
    }
  }
  const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const gate = workflow.split("\n  test:\n")[1].split("\n  desktop-e2e:\n")[0];
  expect(gate).toContain("needs: [changes, linux-test, windows-test, windows-unit-results, windows-unit-replay]");
  // Branch protection counts a skipped required check as satisfied.
  expect(gate).toMatch(/^    name: Test$/m);
  expect(gate).toContain("    if: >-\n      always() &&\n      needs.changes.outputs.code_impacting == 'true'\n");
  for (const [name, value] of Object.entries({
    LINUX_RESULT: "needs.linux-test.result",
    WINDOWS_SCHEDULED: "fromJSON(needs.changes.outputs.plan).windowsUnit[0] == 1",
    WINDOWS_RESULT: "needs.windows-test.result",
    WINDOWS_COLLECTOR_RESULT: "needs.windows-unit-results.result",
    WINDOWS_REPLAY_RESULT: "needs.windows-unit-replay.result",
    WINDOWS_REPLAY_COUNT: "needs.windows-unit-results.outputs.count",
  })) expect(gate.split("\n"), name).toContain(`          ${name}: \${{ ${value} }}`);
  const script = gate.match(/run: node (.+)/)[1];
  expect(script).toBe("scripts/ci/require-unit-jobs.mjs");
  const root = fileURLToPath(new URL("../..", import.meta.url));
  for (const [count, result, status] of [["0", "skipped", 0], ["1", "success", 0], ["1", "skipped", 1], ["", "skipped", 1]]) {
    const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: { ...process.env, LINUX_RESULT: "success",
      WINDOWS_RESULT: "success", WINDOWS_COLLECTOR_RESULT: "success", WINDOWS_SCHEDULED: "true",
      WINDOWS_REPLAY_COUNT: count, WINDOWS_REPLAY_RESULT: result } });
    expect(run.status, run.stderr).toBe(status);
  }
});
