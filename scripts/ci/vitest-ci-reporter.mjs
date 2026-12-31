import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { failureDetails, isUnitRunComplete } from "./retry-failures.mjs";
import { unitFilesForPlatform } from "./test-plan.mjs";
import { retryPropertySeedKey, retryTestBodyStarted } from "./vitest-test-body.ts";

function matchName(test) {
  const parts = [test.name];
  for (let parent = test.parent; parent && parent.type !== "module"; parent = parent.parent) parts.unshift(parent.name);
  return parts.join(" ");
}

function ranTestBody(test) {
  if (test.meta()[retryTestBodyStarted] !== true) return false;
  // A marker from an earlier in-process attempt cannot identify the failing attempt.
  const diagnostic = test.diagnostic();
  return diagnostic?.retryCount === 0 && diagnostic.repeatCount === 0;
}

function writeReport(destination, report) {
  mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  const contents = JSON.stringify(report);
  writeFileSync(temporary, contents);
  try {
    renameSync(temporary, destination);
  } catch (error) {
    try {
      // Windows may hold the destination open for reads while denying rename.
      writeFileSync(destination, contents);
    } finally {
      try {
        rmSync(temporary, { force: true });
      } catch (cleanupError) {
        console.warn("Could not remove temporary Vitest report:", cleanupError.message);
      }
    }
    console.warn("Could not atomically replace Vitest report:", error.message);
  }
}

// Keep this report separate from the JSON timings report and from console logs.
export default class CiRetryReporter {
  planned = [];
  finished = [];
  collected = [];
  startedTests = new Set();
  finishedTests = new Set();
  activeHooks = new Map();
  lastSnapshot = 0;

  onInit(context) {
    this.context = context;
  }

  async onTestRunStart(specifications) {
    // Vitest announces the full workspace here, then applies the configured
    // sequencer's shard inside the pool. Use that same selection so the
    // completeness check covers this lane rather than every lane.
    if (process.env.PWRGIT_PLAN_REPORT && process.env.PWRGIT_CI_TEST_REPORT === process.env.PWRGIT_PLAN_REPORT) {
      const required = unitFilesForPlatform(JSON.parse(process.env.PWRGIT_TEST_PLAN), process.platform);
      const discovered = new Set(specifications.map((spec) => path.resolve(spec.moduleId)));
      this.missingFiles = required.filter((file) => !discovered.has(path.resolve(file)));
      if (this.missingFiles.length) console.error("Vitest did not collect requested suites:", this.missingFiles);
    }
    const selected = this.context.config.shard
      ? await new this.context.config.sequence.sequencer(this.context).shard([...specifications])
      : specifications;
    this.planned = selected.map((specification) => JSON.stringify([specification.project.name, specification.moduleId]));
    this.snapshot();
  }

  onTestModuleEnd(module) {
    this.finished.push(JSON.stringify([module.project.name, module.moduleId]));
    this.snapshot();
  }

  completion(reportedTests) {
    const completedModules = new Set(this.finished);
    return {
      plannedModules: this.planned.length,
      finishedModules: this.finished.length,
      collectedTests: this.collected.reduce((sum, item) => sum + item.ids.length, 0),
      reportedTests,
      unfinishedModules: this.planned.filter((key) => !completedModules.has(key)).map((key) => JSON.parse(key)),
    };
  }

  snapshot() {
    const destination = process.env.PWRGIT_CI_TEST_REPORT;
    if (!destination || Date.now() - this.lastSnapshot < 10_000) return;
    this.lastSnapshot = Date.now();
    try {
      writeReport(destination, { reason: "running", complete: false, shutdownComplete: false,
        completion: this.completion(this.finishedTests.size) });
    } catch (error) {
      console.warn("Could not write Vitest progress:", error.message);
    }
  }

  onTestModuleCollected(module) {
    this.collected.push({
      key: JSON.stringify([module.project.name, module.moduleId]),
      ids: [...module.children.allTests()].map((test) => test.id),
    });
  }

  onHookStart(hook) {
    const key = JSON.stringify([hook.entity.id, hook.name]);
    this.activeHooks.set(key, (this.activeHooks.get(key) ?? 0) + 1);
  }

  onHookEnd(hook) {
    const key = JSON.stringify([hook.entity.id, hook.name]);
    this.activeHooks.set(key, (this.activeHooks.get(key) ?? 0) - 1);
  }

  onTestCaseReady(test) {
    this.startedTests.add(test.id);
  }

  onTestCaseResult(test) {
    this.finishedTests.add(test.id);
  }

  onTestRunEnd(modules, unhandledErrors, reason) {
    const destination = process.env.PWRGIT_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRGIT_CI_TEST_REPORT is required");
    const suites = modules.map((module) => ({
      project: module.project.name,
      file: module.moduleId,
      key: JSON.stringify([module.project.name, module.moduleId]),
      errors: module.errors().length
        + [...module.children.allSuites()].reduce((sum, suite) => sum + suite.errors().length, 0),
      tests: [...module.children.allTests()].map((test) => {
        const propertySeed = test.meta?.()[retryPropertySeedKey];
        return {
          id: test.id,
          name: test.fullName,
          matchName: matchName(test),
          state: test.result().state,
          ...(test.result().state === "failed"
            ? failureDetails(test.result().errors, { allowVitestTimeout: ranTestBody(test), propertySeed }) : {}),
          propertySeed,
          mode: test.options.mode,
          started: this.startedTests.has(test.id),
          completed: this.finishedTests.has(test.id),
        };
      }),
    }));
    const report = {
      complete: !this.missingFiles?.length && isUnitRunComplete({ reason, planned: this.planned, finished: this.finished, modules: suites, collected: this.collected }),
      reason,
      shutdownComplete: false,
      completion: this.completion(suites.reduce((sum, suite) => sum + suite.tests.length, 0)),
      unhandledErrors: unhandledErrors.length,
      hookErrors: [...this.activeHooks.values()].reduce((sum, count) => sum + Math.abs(count), 0),
      suites,
    };
    writeReport(destination, report);
    this.observeShutdown(destination, report);
  }

  observeShutdown(destination, report) {
    const expected = report.reason === "failed" ? 1 : 0;
    if (!report.complete || (process.exitCode ?? 0) !== expected) return;
    // Vitest uses 1 for test and teardown failures. Keep the test-failure code
    // distinct until the event loop drains; forced exit does not emit beforeExit.
    const sentinel = expected === 1 ? 2 : 0;
    if (sentinel) process.exitCode = sentinel;
    let drained = false;
    process.once("beforeExit", () => { drained = true; });
    process.once("exit", (code) => {
      if (!drained || code !== sentinel) return;
      if (sentinel) process.exitCode = expected;
      try {
        writeReport(destination, { ...report, shutdownComplete: true });
      } catch (error) {
        if (expected !== 0) throw error;
        console.warn("Could not record normal Vitest shutdown:", error.message);
      }
    });
  }
}
