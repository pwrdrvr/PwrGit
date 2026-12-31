import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

const nonNegativeInt = /^(?:0|[1-9]\d*)$/;

export function unitJobsPassed({ linux, windows, collector, replay, count, windowsScheduled }) {
  if (linux !== "success") return false;
  if (!windowsScheduled) return [windows, collector, replay].every((result) => result === "skipped");
  if (windows !== "success" || collector !== "success" || !nonNegativeInt.test(count)) return false;
  return replay === (count === "0" ? "skipped" : "success");
}

export function macosReleaseUnitJobsPassed({ macos, collector, replay, count }) {
  if (macos !== "success" || collector !== "success" || !nonNegativeInt.test(count)) return false;
  return replay === (count === "0" ? "skipped" : "success");
}

if (isCliEntrypoint(import.meta.url)) {
  if (process.argv[2] === "macos-release") {
    const results = {
      macos: process.env.MACOS_RESULT,
      collector: process.env.MACOS_COLLECTOR_RESULT,
      replay: process.env.MACOS_REPLAY_RESULT,
      count: process.env.MACOS_REPLAY_COUNT,
    };
    console.log("macOS release unit-test jobs:", results);
    if (!macosReleaseUnitJobsPassed(results)) process.exitCode = 1;
  } else {
    const results = {
      linux: process.env.LINUX_RESULT,
      windows: process.env.WINDOWS_RESULT,
      collector: process.env.WINDOWS_COLLECTOR_RESULT,
      replay: process.env.WINDOWS_REPLAY_RESULT,
      count: process.env.WINDOWS_REPLAY_COUNT,
      windowsScheduled: process.env.WINDOWS_SCHEDULED === "true",
    };
    console.log("Unit-test jobs:", results);
    if (!unitJobsPassed(results)) process.exitCode = 1;
  }
}
