import { isCliEntrypoint } from "../lib/cli-entrypoint.mjs";

export function unitJobsPassed({ linux, windows, collector, replay, count, windowsScheduled }) {
  if (linux !== "success") return false;
  if (!windowsScheduled) return [windows, collector, replay].every((result) => result === "skipped");
  if (windows !== "success" || collector !== "success" || !/^(?:0|[1-9]\d*)$/.test(count)) return false;
  return replay === (count === "0" ? "skipped" : "success");
}

if (isCliEntrypoint(import.meta.url)) {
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
