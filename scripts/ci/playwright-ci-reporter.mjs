import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sameTestIds, unsafeFailure } from "./retry-failures.mjs";

export default class CiRetryReporter {
  errors = 0;
  hookErrors = 0;

  onStepEnd(_test, _result, step) {
    if ((step.category === "hook" || step.category === "fixture") && step.error) this.hookErrors++;
  }

  onBegin(_config, suite) {
    this.suite = suite;
    const tests = suite.allTests();
    this.selectedIds = tests.map((test) => test.id);
    if (process.env.PWRGIT_PLAN_REPORT && process.env.PWRGIT_CI_TEST_REPORT === process.env.PWRGIT_PLAN_REPORT) {
      const plan = JSON.parse(process.env.PWRGIT_TEST_PLAN);
      const required = process.platform === "linux" ? plan.linuxSpecs : plan.nativeSpecs;
      // Filtered Playwright runs use one shard. A smoke test alone must
      // never clear a lane whose requested spec was absent from discovery.
      const discovered = new Set(tests.map((test) => path.resolve(test.location.file)));
      this.missingFiles = required.filter((file) => !discovered.has(path.resolve(process.env.GITHUB_WORKSPACE, file)));
      if (this.missingFiles.length) console.error("Playwright did not collect requested specs:", this.missingFiles);
    }
  }

  onError() {
    this.errors++;
  }

  onEnd(result) {
    const destination = process.env.PWRGIT_CI_TEST_REPORT;
    if (!destination) throw new Error("PWRGIT_CI_TEST_REPORT is required");
    mkdirSync(path.dirname(destination), { recursive: true });
    const tests = this.suite?.allTests().map((test) => ({
      id: test.id,
      name: test.titlePath().filter(Boolean).join(" > "),
      outcome: test.outcome(),
      expectedStatus: test.expectedStatus,
      status: test.results.length === 1 ? test.results[0].status : null,
      unsafeFailure: test.outcome() === "unexpected"
        ? unsafeFailure(test.results.flatMap((attempt) => attempt.errors ?? []), { allowCommandExit: true }) : false,
      completed: test.results.length === 1
        && test.results.every((attempt) => attempt.status !== "interrupted")
        && (test.outcome() !== "skipped" || test.expectedStatus === "skipped"),
    })) ?? [];
    writeFileSync(destination, JSON.stringify({
      status: result.status,
      complete: !this.missingFiles?.length && result.status !== "interrupted" && tests.length > 0
        && sameTestIds(this.selectedIds, tests.map((test) => test.id))
        && tests.every((test) => test.completed),
      errors: this.errors,
      hookErrors: this.hookErrors,
      tests,
    }));
  }
}
