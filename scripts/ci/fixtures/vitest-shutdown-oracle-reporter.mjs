import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// Used only in a child process. Simulate an interrupted run or a failure
// after Vitest's result reporter has already handed back final results.
export default class ShutdownOracleReporter {
  onInit() {
    if (process.env.PWRGIT_SHUTDOWN_ORACLE !== "rename-denied") return;
    const rename = fs.renameSync;
    fs.renameSync = (source, destination) => {
      if (destination === process.env.PWRGIT_CI_TEST_REPORT) {
        throw Object.assign(new Error("simulated report rename lock"), { code: "EPERM" });
      }
      return rename(source, destination);
    };
    syncBuiltinESMExports();
  }

  onTestModuleCollected() {
    if (process.env.PWRGIT_SHUTDOWN_ORACLE === "interrupt") process.exit(1);
  }

  onTestRunEnd() {
    if (process.env.PWRGIT_SHUTDOWN_ORACLE === "forced") process.exit(1);
    if (process.env.PWRGIT_SHUTDOWN_ORACLE === "late-error") {
      process.once("beforeExit", () => { process.exitCode = 1; });
    }
  }
}
