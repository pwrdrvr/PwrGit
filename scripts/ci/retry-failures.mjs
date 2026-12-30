// A missing linked-worktree record can race with Git's worktree enumeration.
// Require the whole diagnostic so other command exits still fail closed.
const missingWorktreeMetadata = /^TestCommandExitError: Command failed: git worktree list\r?\nfatal: Invalid path '(?:[^\r\n]+[/\\])?\.git[/\\]worktrees[/\\][^/\\\r\n]+': No such file or directory(?:\r?\n)?$/;

// Vitest serializes test and hook timeouts as plain Errors. Match its full
// test-body diagnostic because the report has no dedicated timeout status.
const vitestTestTimeout = /^Test timed out in \d+(?:\.\d+)?(?:e[+-]\d+)?ms\.\r?\nIf this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout"\.$/;

// fast-check wraps counterexample failures in a plain Error carrying the
// generated seed, shrink path and underlying cause. Only counterexamples whose
// seed matches the test's run-bound propertySeed can be replayed faithfully.
const fastCheckFailure = /^Property failed after \d+ tests\r?\n\{ seed: (-?\d+), path: "([^"]*)", endOnFailure: true \}\r?\nCounterexample: /;

export const unitRetryBudget = 20;

const infrastructure = /\b(?:EACCES|EPERM|ENOSPC|EMFILE|ENFILE|ENOMEM|EIO|EADDRINUSE|EADDRNOTAVAIL|ECONNREFUSED|ECONNRESET|EPIPE|ENOENT|ETIMEDOUT)\b|(?:browser|worker|process) (?:has )?(?:crashed|exited unexpectedly|closed unexpectedly)/i;

const errorMessage = (error) => String(error?.message ?? error?.value ?? "").replace(/\x1b\[[0-9;]*m/g, "");

function hasInfrastructureError(error, seen = new Set()) {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  if (infrastructure.test(`${error.code ?? ""} ${errorMessage(error)}`)) return true;
  return error.cause ? hasInfrastructureError(error.cause, seen) : false;
}

// Vitest's default reporter mutates error.cause.name in place by prepending
// "Caused by: " before later reporters run onTestRunEnd.
const causeName = (error) => String(error?.name ?? "").replace(/^(?:Caused by:\s*)+/, "");

function isCleanAssertionError(error, { allowCausePrefix = false } = {}) {
  if (!error || typeof error !== "object" || hasInfrastructureError(error)) return false;
  const name = allowCausePrefix ? causeName(error) : error.name;
  const message = errorMessage(error);
  return name === "AssertionError" || /^Error:\s*expect\(/.test(message);
}

export function parseFastCheckFailure(error) {
  if (!error || typeof error !== "object" || error.name !== "Error" || error.code !== undefined) return null;
  const match = fastCheckFailure.exec(errorMessage(error));
  if (!match) return null;
  const seed = Number(match[1]);
  if (!Number.isSafeInteger(seed)) return null;
  return { seed, path: match[2] };
}

function isFastCheckAssertion(error, propertySeed) {
  const parsed = parseFastCheckFailure(error);
  if (!parsed || !Number.isSafeInteger(propertySeed) || parsed.seed !== propertySeed) return false;
  if (hasInfrastructureError(error)) return false;
  const cause = error.cause;
  if (!cause || typeof cause !== "object") return false;
  if (isCleanAssertionError(cause, { allowCausePrefix: true })) return true;
  return causeName(cause) === "Error" && cause.code === undefined
    && errorMessage(cause) === "Property failed by returning false";
}

function formatErrorMessage(error) {
  const message = errorMessage(error);
  if (!error?.cause || typeof error.cause !== "object") return message;
  const causeMessage = errorMessage(error.cause);
  if (!causeMessage || message.includes(causeMessage)) return message;
  const normalizedName = causeName(error.cause);
  const prefix = normalizedName ? `${normalizedName}: ` : "";
  return `${message}\nCause: ${prefix}${causeMessage}`;
}

// A runner can attach OS and process failures to an individual test rather
// than emitting a global error. Do not use those failures as retry candidates.
export function classifyFailure(errors, { allowCommandExit = false, allowVitestTimeout = false, propertySeed } = {}) {
  if (!Array.isArray(errors) || errors.length === 0) return "unsafe";
  const kinds = errors.map((error) => {
    const message = errorMessage(error);
    if (!error || hasInfrastructureError(error)) return "unsafe";
    if (/^Property failed after \d+ tests\r?\n/.test(message)) {
      return isFastCheckAssertion(error, propertySeed) ? "assertion" : "unsafe";
    }
    if (isCleanAssertionError(error)) return "assertion";
    if (allowCommandExit && missingWorktreeMetadata.test(message)) return "command-exit";
    if (allowVitestTimeout && error.name === "Error" && error.code === undefined && vitestTestTimeout.test(message)) return "body-timeout";
    return "unsafe";
  });
  if (kinds.includes("unsafe")) return "unsafe";
  if (kinds.every((kind) => kind === "body-timeout")) return "body-timeout";
  return kinds.includes("assertion") ? "assertion" : "command-exit";
}

export function failureDetails(errors, options) {
  const failureKind = classifyFailure(errors, options);
  const paths = failureKind === "assertion"
    ? (errors ?? []).map(parseFastCheckFailure).filter((parsed) => parsed !== null).map((parsed) => parsed.path)
    : [];
  const uniquePaths = [...new Set(paths)];
  return {
    failureKind,
    unsafeFailure: failureKind === "unsafe",
    message: (errors ?? []).map(formatErrorMessage).join("\n").slice(0, 1024),
    ...(uniquePaths.length === 1 && uniquePaths[0] ? { propertyPath: uniquePaths[0] } : {}),
  };
}

export function unsafeFailure(errors, options) {
  return classifyFailure(errors, options) === "unsafe";
}

export function sameTestIds(expected, actual) {
  if (!Array.isArray(expected) || !Array.isArray(actual) || expected.length !== actual.length) return false;
  const ids = new Set(expected);
  return ids.size === expected.length && actual.every((id) => typeof id === "string" && id.length > 0 && ids.delete(id))
    && ids.size === 0;
}

export function isUnitRunComplete({ reason, planned, finished, modules, collected }) {
  if ((reason !== "passed" && reason !== "failed") || !Array.isArray(planned) || !planned.length
    || !Array.isArray(finished) || !Array.isArray(modules) || !Array.isArray(collected)) return false;
  const expected = new Set(planned);
  if (expected.size !== planned.length || finished.length !== expected.size || modules.length !== expected.size
    || new Set(finished).size !== expected.size || finished.some((key) => !expected.has(key))) return false;
  const selectedTests = new Map();
  for (const item of collected) {
    if (!expected.has(item.key) || selectedTests.has(item.key)) return false;
    selectedTests.set(item.key, item.ids);
  }
  if (selectedTests.size !== expected.size) return false;
  const found = new Set();
  for (const module of modules) {
    if (!expected.has(module.key) || found.has(module.key) || !Array.isArray(module.tests)) return false;
    found.add(module.key);
    if (!sameTestIds(selectedTests.get(module.key), module.tests.map((test) => test.id))) return false;
    for (const test of module.tests) {
      if (!test.completed || !["passed", "failed", "skipped"].includes(test.state)
        || (test.state === "skipped" && test.mode === "run" && !test.started)) return false;
    }
  }
  return true;
}

export function unitRetryNamePattern(tests) {
  return `^(?:${tests.map((test) => (test.matchName ?? test.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
}

export function planUnitRetry(report, budget) {
  if (report?.reason !== "failed" || !report.complete || report.shutdownComplete !== true || report.unhandledErrors !== 0 || report.hookErrors !== 0 || !Array.isArray(report.suites)) {
    throw new Error("The first run did not finish cleanly enough to select retries");
  }
  const tests = [];
  const ids = new Set();
  for (const suite of report.suites) {
    if (suite.errors || typeof suite.project !== "string" || !suite.file || !Array.isArray(suite.tests)) {
      throw new Error("A suite failed outside an individual test");
    }
    const nameCounts = new Map();
    for (const candidate of suite.tests) {
      const key = candidate.matchName ?? candidate.name;
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    for (const test of suite.tests) {
      if (!["passed", "failed", "skipped"].includes(test.state)) {
        throw new Error("The first run left an unfinished test");
      }
      if (test.state !== "failed") continue;
      if (test.unsafeFailure !== false) throw new Error(`Infrastructure or unclassified failure: ${test.name}${test.message ? ` — ${test.message}` : ""}`);
      if (!test.id || !test.name || ids.has(test.id)) throw new Error("Ambiguous test identity");
      if (nameCounts.get(test.matchName ?? test.name) !== 1) {
        throw new Error(`Cannot select duplicate test name: ${test.name}`);
      }
      ids.add(test.id);
      tests.push({ ...test, project: suite.project, file: suite.file });
    }
  }
  if (!tests.length || tests.length > budget) {
    throw new Error(`Cannot retry ${tests.length} failed tests (budget: ${budget})`);
  }
  return { tests };
}

export function verifyInitialUnitRun(report, { requireShutdown = false } = {}) {
  return report?.reason === "passed" && report.complete === true
    && (!requireShutdown || report.shutdownComplete === true)
    && report.unhandledErrors === 0 && report.hookErrors === 0
    && Array.isArray(report.suites) && report.suites.length > 0
    && report.suites.every((suite) => suite.errors === 0 && Array.isArray(suite.tests)
      && suite.tests.every((test) => test.state === "passed" || test.state === "skipped"))
    && report.suites.some((suite) => suite.tests.some((test) => test.state === "passed"));
}

export function canRetryAfterShutdown(state) {
  return state?.schemaVersion === 1 && state.consecutiveAbnormalCloses === 0 && state.open === false;
}

export function groupUnitRetries(plan, report) {
  const projects = new Map();
  for (const test of plan.tests) {
    projects.set(test.project, [...(projects.get(test.project) ?? []), test]);
  }
  const groups = [];
  for (const [project, tests] of projects) {
    const files = new Set(tests.map((test) => test.file));
    const names = new Set(tests.map((test) => test.matchName ?? test.name));
    const conflict = report.suites.some((suite) => suite.project === project && files.has(suite.file)
      && suite.tests.some((test) => test.state !== "failed" && names.has(test.matchName ?? test.name)));
    if (!conflict) {
      groups.push({ project, files: [...files], tests });
      continue;
    }
    for (const file of files) {
      groups.push({ project, files: [file], tests: tests.filter((test) => test.file === file) });
    }
  }
  return groups;
}

export function planE2eRetry(report, lastRun, budget) {
  if (report?.status !== "failed" || report.complete !== true || report.errors !== 0 || report.hookErrors !== 0 || !Array.isArray(report.tests)
    || lastRun?.status !== "failed" || !Array.isArray(lastRun.failedTests)) {
    throw new Error("The first E2E run did not produce a complete failure report");
  }
  const failed = report.tests.filter((test) => test.outcome === "unexpected");
  const ids = new Set(failed.map((test) => test.id));
  if (failed.some((test) => test.expectedStatus !== "passed" || test.status !== "failed" || test.unsafeFailure !== false)) throw new Error("An E2E test reported an infrastructure or unclassified failure");
  if (!failed.length || failed.length > budget || ids.size !== failed.length
    || !sameTestIds([...ids], lastRun.failedTests)) {
    throw new Error(`Cannot retry ${failed.length} failed E2E tests (budget: ${budget}); selection is incomplete or ambiguous`);
  }
  return { tests: failed };
}

export function verifyInitialE2eRun(report) {
  return report?.status === "passed" && report.complete === true && report.errors === 0 && report.hookErrors === 0
    && Array.isArray(report.tests) && report.tests.length > 0
    && report.tests.every((test) => test.outcome === "expected" || test.outcome === "skipped")
    && report.tests.some((test) => test.outcome === "expected");
}

export function verifyE2eRetry(plan, report) {
  if (report?.status !== "passed" || report.complete !== true || report.errors !== 0 || report.hookErrors !== 0 || !Array.isArray(report.tests)) return false;
  const expected = new Map(plan.tests.map((test) => [test.id, test]));
  return report.tests.length === expected.size
    && report.tests.every((test) => {
      const initial = expected.get(test.id);
      return initial && initial.name === test.name && expected.delete(test.id) && test.outcome === "expected" && test.status === "passed" && test.expectedStatus === "passed";
    })
    && expected.size === 0;
}

function exactUnitRetryResults(plan, report) {
  if (!report?.complete || report.shutdownComplete !== true || report.unhandledErrors !== 0 || report.hookErrors !== 0
    || !Array.isArray(report.suites) || !["passed", "failed"].includes(report.reason)) return null;
  const expected = new Map(plan.tests.map((test) => [test.id, test]));
  const results = [];
  for (const suite of report.suites) {
    if (suite.errors !== 0 || !Array.isArray(suite.tests)) return null;
    for (const test of suite.tests) {
      const initial = expected.get(test.id);
      if (!initial && test.state === "skipped") continue;
      if (!initial || !["passed", "failed"].includes(test.state) || test.name !== initial.name
        || suite.file !== initial.file || suite.project !== initial.project
        || initial.propertySeed !== test.propertySeed) return null;
      results.push({ initial, retry: test });
      expected.delete(test.id);
    }
  }
  if (expected.size || !results.length || results.some(({ retry }) => retry.state === "failed") !== (report.reason === "failed")) return null;
  return results;
}

export function verifyUnitRetry(plan, report) {
  return report?.reason === "passed" && exactUnitRetryResults(plan, report) !== null;
}

export function unitRetryOutcome(plan, report, status) {
  const results = exactUnitRetryResults(plan, report);
  if (!results || status !== (report.reason === "passed" ? 0 : 1)) {
    return { outcome: "incomplete", reason: "Retry process status or complete test identity did not match the selection", tests: [] };
  }
  const failed = results.filter(({ retry }) => retry.state === "failed");
  return failed.length ? { outcome: "persistent", reason: "Selected tests still failed", tests: failed }
    : { outcome: "recovered", reason: "Every selected test passed on retry", tests: [] };
}

export function decideUnitOutcome({ first, retry, retryStatus, firstPassed = false, requireShutdown = false, budget = unitRetryBudget }) {
  const outcome = (status, reason, tests = []) => ({ outcome: status, reason, tests });
  if (firstPassed && verifyInitialUnitRun(first, { requireShutdown })) return outcome("passed", "First run passed");
  if (first?.complete !== true || first.shutdownComplete !== true) {
    return outcome("incomplete", "First run did not report complete inventory and normal process shutdown");
  }
  let plan;
  try {
    plan = planUnitRetry(first, budget);
  } catch (error) {
    return outcome("refused", error.message);
  }
  if (retryStatus === undefined) return outcome("eligible", "Exact failed test selection", plan.tests);
  return unitRetryOutcome(plan, retry, retryStatus);
}
