import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canRetryAfterShutdown, classifyFailure, failureDetails, groupUnitRetries, isUnitRunComplete, planE2eRetry, planUnitRetry, verifyE2eRetry, verifyInitialE2eRun, verifyInitialUnitRun, verifyUnitRetry, unsafeFailure } from "./retry-failures.mjs";

const test = (id, name, state = "failed") => ({ id, name, state, unsafeFailure: false });
const report = (tests, overrides = {}) => ({
  complete: true, shutdownComplete: true,
  reason: "failed",
  unhandledErrors: 0, hookErrors: 0,
  suites: [{ project: "desktop-main", file: "/repo/example.test.ts", errors: 0, tests }],
  ...overrides,
});

describe("failure classification", () => {
  it("fails closed when error evidence is missing, infrastructural, or not an assertion", () => {
    expect(unsafeFailure([])).toBe(true);
    expect(unsafeFailure([{ message: "worker vanished" }])).toBe(true);
    expect(unsafeFailure([{ name: "AssertionError", message: "listen EPERM" }])).toBe(true);
    expect(unsafeFailure([{ name: "AssertionError", message: "expected 1 to be 2" }])).toBe(false);
    expect(unsafeFailure([{ message: "Error: \u001b[2mexpect(\u001b[22mreceived)" }])).toBe(false);
  });

  it("accepts a confirmed worktree-list exit only for E2E and only with clean error evidence", () => {
    const command = "Command failed: git worktree list\nfatal: Invalid path '/repo/.git/worktrees/fix-cache-installer': No such file or directory";
    const exit = { message: `TestCommandExitError: ${command}` };
    const e2e = { allowCommandExit: true };
    expect(unsafeFailure([exit], e2e)).toBe(false);
    expect(unsafeFailure([{ message: `${exit.message.replaceAll("\n", "\r\n")}\r\n` }], e2e)).toBe(false);
    expect(unsafeFailure([exit])).toBe(true);
    expect(unsafeFailure([{ message: `Error: ${command}` }], e2e)).toBe(true);
    for (const reason of ["Permission denied", "No space left on device"]) {
      expect(unsafeFailure([{ message: exit.message.replace("No such file or directory", reason) }], e2e)).toBe(true);
      expect(unsafeFailure([{ message: `${exit.message}\nfatal: ${reason}\n` }], e2e)).toBe(true);
    }
    expect(unsafeFailure([{ message: exit.message.replace("git worktree list", "git add README.md") }], e2e)).toBe(true);
    expect(unsafeFailure([{ message: exit.message.replace("/.git/worktrees/", "/elsewhere/") }], e2e)).toBe(true);
    expect(unsafeFailure([{ message: `${exit.message} (EIO)` }], e2e)).toBe(true);
    expect(unsafeFailure([exit, { message: "Error: worker process exited unexpectedly (code=23, signal=null)" }], e2e)).toBe(true);
  });

  it("accepts the Vitest test-body timeout diagnostic only for unit retries with clean error evidence", () => {
    const message = 'Test timed out in 20000ms.\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".';
    const timeout = { name: "Error", message };
    const unit = { allowVitestTimeout: true };
    expect(unsafeFailure([timeout], unit)).toBe(false);
    expect(unsafeFailure([{ ...timeout, message: message.replace("\n", "\r\n") }], unit)).toBe(false);
    expect(unsafeFailure([timeout], { allowCommandExit: true })).toBe(true);
    expect(unsafeFailure([{ ...timeout, code: "ETIMEDOUT" }], unit)).toBe(true);
    expect(unsafeFailure([{ ...timeout, message: "Test timed out in 20000ms." }], unit)).toBe(true);
    expect(unsafeFailure([timeout, { name: "Error", message: "Worker exited unexpectedly" }], unit)).toBe(true);
  });

  it("accepts generated fast-check assertions only when the seed matches propertySeed and the cause is a clean assertion", () => {
    const fcError = (seed, path, cause) => ({
      name: "Error",
      message: `Property failed after 12 tests\n{ seed: ${seed}, path: "${path}", endOnFailure: true }\nCounterexample: [true, []]\nShrunk 3 time(s)`,
      cause,
    });
    const cleanCauses = [
      { name: "AssertionError", message: "expected true to be false" },
      { name: "Caused by: AssertionError", message: "expected true to be false" },
      { name: "Error", message: "Error: expect(received).toEqual(expected)" },
      { name: "Error", message: "Property failed by returning false" },
      { name: "Caused by: Error", message: "Property failed by returning false" },
    ];
    const unsafeCauses = [
      undefined,
      { name: "TypeError", message: "Cannot read properties of undefined" },
      { name: "AssertionError", message: "listen EPERM" },
      { name: "Error", code: "ENOENT", message: "spawn git ENOENT" },
      { name: "AssertionError", message: "expected ok", cause: { name: "Error", code: "ECONNRESET", message: "socket hang up" } },
    ];

    fc.assert(fc.property(
      fc.integer({ min: -2147483648, max: 2147483647 }),
      fc.integer({ min: -2147483648, max: 2147483647 }),
      fc.array(fc.nat(30), { minLength: 1, maxLength: 6 }).map((parts) => parts.join(":")),
      (seed, otherSeed, path) => {
        for (const cause of cleanCauses) {
          const details = failureDetails([fcError(seed, path, cause)], { propertySeed: seed });
          expect(details.failureKind).toBe("assertion");
          expect(details.unsafeFailure).toBe(false);
          expect(details.propertyPath).toBe(path);
          expect(classifyFailure([fcError(seed, path, cause)], {})).toBe("unsafe");
          if (otherSeed !== seed) {
            expect(classifyFailure([fcError(seed, path, cause)], { propertySeed: otherSeed })).toBe("unsafe");
          }
        }
        for (const cause of unsafeCauses) {
          expect(classifyFailure([fcError(seed, path, cause)], { propertySeed: seed })).toBe("unsafe");
        }
      },
    ), { numRuns: 40 });

    // Seed 0 is a valid safe integer and must not be treated as absent.
    expect(failureDetails([fcError(0, "0:0", cleanCauses[0])], { propertySeed: 0 })).toMatchObject({
      failureKind: "assertion",
      unsafeFailure: false,
      propertyPath: "0:0",
    });

    // Interrupted or precondition-exhausted properties cannot be retried as assertions.
    expect(classifyFailure([{ name: "Error", message: "Property interrupted after 3 tests\n{ seed: 7 }", cause: cleanCauses[0] }], { propertySeed: 7 })).toBe("unsafe");
    expect(classifyFailure([{ name: "Error", message: "Failed to run property, too many pre-condition failures encountered\n{ seed: 7 }", cause: cleanCauses[0] }], { propertySeed: 7 })).toBe("unsafe");
  });
});

describe("unit retry selection", () => {
  it("requires every scheduled module and test to reach a result", () => {
    const module = { key: "project:file", tests: [{ id: "test", state: "passed", completed: true }] };
    const run = { reason: "failed", planned: [module.key], finished: [module.key], modules: [module], collected: [{ key: module.key, ids: ["test"] }] };
    expect(isUnitRunComplete(run)).toBe(true);
    expect(isUnitRunComplete({ ...run, planned: [module.key, "project:missing"] })).toBe(false);
    expect(isUnitRunComplete({ ...run, finished: [] })).toBe(false);
    expect(isUnitRunComplete({ ...run, reason: "interrupted" })).toBe(false);
    expect(isUnitRunComplete({ ...run, modules: [{ ...module, tests: [{ state: "pending", completed: false }] }] })).toBe(false);
    expect(isUnitRunComplete({ ...run, modules: [{ ...module, tests: [{ state: "skipped", mode: "run", started: false, completed: true }] }] })).toBe(false);
    expect(isUnitRunComplete({ ...run, modules: [{ ...module, tests: [{ id: "test", state: "skipped", mode: "skip", started: true, completed: true }] }] })).toBe(true);
  });

  it("rejects a successful-looking unit command when its report is incomplete", () => {
    const first = { ...report([test("a", "a", "passed")]), reason: "passed" };
    expect(verifyInitialUnitRun(first)).toBe(true);
    expect(verifyInitialUnitRun(first, { requireShutdown: true })).toBe(true);
    expect(verifyInitialUnitRun({ ...first, shutdownComplete: false })).toBe(true);
    expect(verifyInitialUnitRun({ ...first, shutdownComplete: false }, { requireShutdown: true })).toBe(false);
    expect(verifyInitialUnitRun({ ...first, complete: false })).toBe(false);
    expect(verifyInitialUnitRun({ ...first, suites: [] })).toBe(false);
    expect(verifyInitialUnitRun({ ...first, unhandledErrors: 1 })).toBe(false);
    expect(verifyInitialUnitRun({ ...first, suites: [{ project: "p", file: "f", errors: 0, hookErrors: 0, tests: [test("a", "a", "skipped")] }] })).toBe(false);
  });
  it("selects exactly the initially failed cases, regardless of order", () => {
    for (let count = 1; count <= 20; count++) {
      const cases = Array.from({ length: count }, (_, i) => test(`f${i}`, `case ${i}`));
      const initial = report([test("passed", "passing case", "passed"), ...cases]);
      const plan = planUnitRetry(initial, 20);
      expect(plan.tests.map((entry) => entry.id)).toEqual(cases.map((entry) => entry.id));
      expect(planUnitRetry(report([...initial.suites[0].tests].reverse()), 20).tests.map((entry) => entry.id).sort())
        .toEqual(cases.map((entry) => entry.id).sort());
    }
  });

  it("refuses excess, incomplete, unhandled, and suite-level failures", () => {
    expect(() => planUnitRetry(report([]), 20)).toThrow();
    expect(() => planUnitRetry(report([{ ...test("a", "a"), unsafeFailure: true }]), 20)).toThrow();
    expect(() => planUnitRetry(report([test("a", "a")], { hookErrors: 1 }), 20)).toThrow();
    expect(() => planUnitRetry(report(Array.from({ length: 21 }, (_, i) => test(`${i}`, `${i}`))), 20)).toThrow();
    expect(() => planUnitRetry(report([test("a", "a")], { complete: false }), 20)).toThrow();
    expect(() => planUnitRetry(report([test("a", "a")], { unhandledErrors: 1 }), 20)).toThrow();
    expect(() => planUnitRetry({ ...report([]), suites: [{ project: "p", file: "f", errors: 1, tests: [] }] }, 20)).toThrow();
    expect(() => planUnitRetry(report([test("a", "same"), test("b", "same", "passed")]), 20)).toThrow();
  });

  it("accepts a retry only when every selected case passes and no other case runs", () => {
    const plan = planUnitRetry(report([test("a", "a"), test("b", "b")]), 20);
    const pass = report([test("a", "a", "passed"), test("b", "b", "passed")], { reason: "passed" });
    expect(verifyUnitRetry(plan, pass)).toBe(true);
    expect(verifyUnitRetry(plan, report([test("a", "a", "passed")]))).toBe(false);
    expect(verifyUnitRetry(plan, report([test("a", "a", "passed"), test("b", "b", "skipped")]))).toBe(false);
    expect(verifyUnitRetry(plan, report([...pass.suites[0].tests, test("extra", "extra", "passed")]))).toBe(false);
    expect(verifyUnitRetry(plan, { ...pass, unhandledErrors: 1 })).toBe(false);
  });

  it("batches files only when their name filters cannot select a passing test", () => {
    const first = report([]);
    first.suites = [
      { project: "p", file: "/a", errors: 0, hookErrors: 0, tests: [test("a", "one"), test("pass-a", "other", "passed")] },
      { project: "p", file: "/b", errors: 0, hookErrors: 0, tests: [test("b", "two"), test("pass-b", "safe", "passed")] },
    ];
    const plan = planUnitRetry(first, 20);
    expect(groupUnitRetries(plan, first).map((group) => group.tests.length)).toEqual([2]);
    first.suites[1].tests[1].name = "one";
    expect(groupUnitRetries(plan, first).map((group) => group.tests.length)).toEqual([1, 1]);
  });
});

describe("E2E retry selection", () => {
  it("rejects a successful-looking E2E command when its report is incomplete", () => {
    const first = { status: "passed", complete: true, errors: 0, hookErrors: 0, tests: [{ id: "a", outcome: "expected" }] };
    expect(verifyInitialE2eRun(first)).toBe(true);
    expect(verifyInitialE2eRun({ ...first, complete: false })).toBe(false);
    expect(verifyInitialE2eRun({ ...first, tests: [] })).toBe(false);
    expect(verifyInitialE2eRun({ ...first, tests: [{ id: "a", outcome: "skipped" }] })).toBe(false);
  });
  it("does not reset a shutdown circuit after an abnormal close", () => {
    expect(canRetryAfterShutdown({ schemaVersion: 1, consecutiveAbnormalCloses: 0, open: false })).toBe(true);
    expect(canRetryAfterShutdown({ schemaVersion: 1, consecutiveAbnormalCloses: 1, open: false })).toBe(false);
    expect(canRetryAfterShutdown({ schemaVersion: 1, consecutiveAbnormalCloses: 2, open: true })).toBe(false);
    expect(canRetryAfterShutdown({})).toBe(false);
  });
  it("selects exactly the failed IDs, up to the slice budget", () => {
    for (let count = 1; count <= 20; count++) {
      const tests = Array.from({ length: count }, (_, i) => ({ id: `id${i}`, outcome: "unexpected", status: "failed", expectedStatus: "passed", unsafeFailure: false }));
      const first = { status: "failed", complete: true, errors: 0, hookErrors: 0, tests: [...tests, { id: "ok", outcome: "expected" }] };
      const plan = planE2eRetry(first, { status: "failed", failedTests: tests.map((item) => item.id) }, 20);
      expect(plan.tests).toEqual(tests);
      expect(verifyE2eRetry(plan, { status: "passed", complete: true, errors: 0, hookErrors: 0, tests: tests.map((item) => ({ ...item, outcome: "expected", status: "passed" })) })).toBe(true);
      expect(verifyE2eRetry(plan, { status: "passed", complete: true, errors: 0, hookErrors: 0, tests: [] })).toBe(false);
    }
  });

  it("rejects unrun tests, run errors, and excess failures", () => {
    const first = { status: "failed", complete: true, errors: 0, hookErrors: 0, tests: [{ id: "a", outcome: "unexpected", status: "failed", expectedStatus: "passed", unsafeFailure: false }] };
    expect(() => planE2eRetry(first, { status: "failed", failedTests: ["a", "unrun"] }, 20)).toThrow();
    expect(() => planE2eRetry({ ...first, hookErrors: 1 }, { status: "failed", failedTests: ["a"] }, 20)).toThrow();
    expect(() => planE2eRetry({ ...first, errors: 1 }, { status: "failed", failedTests: ["a"] }, 20)).toThrow();
    expect(() => planE2eRetry({ ...first, complete: false }, { status: "failed", failedTests: ["a"] }, 20)).toThrow();
    const tests = Array.from({ length: 21 }, (_, i) => ({ id: `${i}`, outcome: "unexpected", status: "failed", expectedStatus: "passed", unsafeFailure: false }));
    expect(() => planE2eRetry({ ...first, tests }, { status: "failed", failedTests: tests.map((item) => item.id) }, 20)).toThrow();
  });
});
