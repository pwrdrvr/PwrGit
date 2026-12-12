import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppUpdateStatus } from "@pwrgit/shared";
import {
  DOWNLOAD_METER_RESERVE,
  UPDATE_STATUS_LINES,
  downloadMeter,
  isUpdateCheckInProgress,
  updateProgressCopy
} from "./update-progress";

describe("isUpdateCheckInProgress", () => {
  it("covers every status a check passes through before it has an answer", () => {
    expect(isUpdateCheckInProgress({ status: "checking" })).toBe(true);
    expect(
      isUpdateCheckInProgress({ status: "available", version: "1.0.0" })
    ).toBe(true);
    expect(
      isUpdateCheckInProgress({ status: "downloading", version: "1.0.0" })
    ).toBe(true);
  });

  it("excludes every settled one, so the live card comes down", () => {
    for (const status of [
      { status: "idle" },
      { status: "no-update", version: "1.0.0" },
      { status: "downloaded", version: "1.0.0" },
      { status: "canceled", version: "1.0.0" },
      { status: "skipped", reason: "not here" },
      { status: "error", message: "nope" }
    ] as const) {
      expect(isUpdateCheckInProgress(status)).toBe(false);
    }
  });
});

describe("updateProgressCopy", () => {
  it("sweeps while the release read is out, with nothing to cancel yet", () => {
    const copy = updateProgressCopy({ status: "checking" });

    expect(copy.title).toBe("Checking for updates");
    expect(copy.percent).toBeUndefined();
    expect(copy.cancelable).toBe(false);
    // Nothing to read about either: `checking` has no version yet, and that is
    // the one card that deliberately renders no release-notes link.
    expect(copy.notesUrl).toBeUndefined();
  });

  it("carries the release page for every phase that names a version", () => {
    expect(
      updateProgressCopy({ status: "available", version: "1.0.0" }).notesUrl
    ).toBe("https://github.com/pwrdrvr/PwrGit/releases/tag/v1.0.0");
    expect(
      updateProgressCopy({ status: "downloading", version: "1.0.0", percent: 42 })
        .notesUrl
    ).toBe("https://github.com/pwrdrvr/PwrGit/releases/tag/v1.0.0");
  });

  it("offers Cancel as soon as a download is the thing being waited on", () => {
    expect(
      updateProgressCopy({ status: "available", version: "1.0.0" }).cancelable
    ).toBe(true);
  });

  it("tags the version and gives the line to the meter once bytes move", () => {
    const copy = updateProgressCopy({
      status: "downloading",
      version: "1.0.0",
      percent: 42,
      transferred: 50_000_000,
      total: 118_000_000,
      bytesPerSecond: 3_300_000
    });

    expect(copy.tag).toBe("v1.0.0");
    expect(copy.message).toBeUndefined();
    expect(copy.percent).toBe(42);
    expect(copy.meter).toBe("47.7 MB of 112.5 MB · 3.1 MB/s · about 21 s left");
    expect(copy.cancelable).toBe(true);
  });

  it("states the percent in the line when the feed reports no bytes", () => {
    expect(
      updateProgressCopy({ status: "downloading", version: "1.0.0", percent: 41.6 }).message
    ).toBe("41% downloaded");
    // Not rounded up: "100% downloaded" beside a running download and a live
    // Cancel would claim a finish that has not happened.
    expect(
      updateProgressCopy({ status: "downloading", version: "1.0.0", percent: 99.7 }).message
    ).toBe("99% downloaded");
  });

  it("falls back to the sweep when the feed reports no percent", () => {
    // A provider that sends no content length leaves electron-updater nothing
    // to compute one from; a bar pinned at 0 would read as a stalled download.
    const copy = updateProgressCopy({ status: "downloading", version: "1.0.0" });

    expect(copy.message).toBe("Downloading…");
    expect(copy.percent).toBeUndefined();
    expect(copy.meter).toBeUndefined();
  });

  it("clamps a percent the feed overshot rather than overflowing the bar", () => {
    expect(
      updateProgressCopy({
        status: "downloading",
        version: "1.0.0",
        percent: 104
      }).percent
    ).toBe(100);
  });
});

describe("downloadMeter", () => {
  it("drops the half it does not know", () => {
    expect(downloadMeter({ transferred: 2_048 })).toBe("2.0 KB transferred");
    expect(downloadMeter({ bytesPerSecond: 500 })).toBe("500 B/s");
    expect(downloadMeter({})).toBeUndefined();
  });

  it("does not divide by a total the feed reported as zero", () => {
    expect(downloadMeter({ transferred: 1_024, total: 0 })).toBe(
      "1.0 KB transferred"
    );
  });

  it("ignores a rate of zero rather than printing a stalled one", () => {
    // electron-updater reports 0 B/s on the first tick, before it has two
    // samples to divide.
    expect(downloadMeter({ transferred: 0, total: 1_024, bytesPerSecond: 0 })).toBe(
      "0 B of 1.0 KB"
    );
  });
});

/**
 * The update card holds its height by stacking every status line it can show,
 * invisibly, under the visible one (`UPDATE_STATUS_LINES`). That only works if
 * the visible line is one of them, or no wider than the reserved line of its
 * own shape: a line the reserve does not cover can wrap where none of the
 * reserved ones did, and the card grows a row mid-check. A version in the line
 * would be such a line, which is why it rides in the tag.
 */
describe("the update card's status line is always covered by its reserve", () => {
  const version = fc.stringMatching(/^\d{1,3}\.\d{1,3}\.\d{1,3}(-(alpha|beta|rc)\.\d{1,3})?$/);
  const count = fc.oneof(fc.constant(undefined), fc.double({ min: -1e3, max: 5e9, noNaN: false }));
  const progress: fc.Arbitrary<AppUpdateStatus> = fc.oneof(
    fc.constant({ status: "checking" } as const),
    version.map((v) => ({ status: "available", version: v }) as const),
    fc.record({
      version,
      percent: count,
      transferred: count,
      total: count,
      bytesPerSecond: count
    }).map(({ version: v, ...rest }) => ({
      status: "downloading" as const,
      version: v,
      ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined))
    }))
  );
  const percentLine = /^(\d{1,3})% downloaded$/;

  it("for every phase and every report a feed can send", () => {
    fc.assert(
      fc.property(progress, (status) => {
        if (!isUpdateCheckInProgress(status)) return;
        const copy = updateProgressCopy(status);
        if (copy.message === undefined) {
          // The meter holds the line. It is `nowrap` (its length changes on
          // every report), so it is one line at any width, which the reserved
          // `DOWNLOAD_METER_RESERVE` line already holds.
          expect(copy.meter).toBeDefined();
          expect(copy.meter).not.toMatch(/\n/);
          expect(DOWNLOAD_METER_RESERVE).not.toMatch(/\n/);
          return;
        }
        if (UPDATE_STATUS_LINES.includes(copy.message)) return;
        const percent = percentLine.exec(copy.message);
        expect(percent, copy.message).not.toBeNull();
        expect(Number(percent![1])).toBeLessThanOrEqual(100);
        if ("version" in status) expect(copy.message).not.toContain(status.version);
      })
    );
  });
});
