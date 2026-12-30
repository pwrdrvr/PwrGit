// Used only in a child process. Simulate an interrupted run or a failure
// after Vitest's result reporter has already handed back final results.
export default class ShutdownOracleReporter {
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
