import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  aggregateContributions,
  contributionWindow,
  localContributionDate,
  shiftContributionDate,
  type ContributionRecord
} from "@pwrgit/shared";
import { completeDayStatistics } from "./contribution-view";
import { contributionFixture } from "./contribution-fixture";

describe("contribution time oracles", () => {
  it("complete-day metrics use covered dates and discard today's events", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ total: fc.nat(30), covered: fc.boolean() }), {
          minLength: 1,
          maxLength: 90
        }),
        fc.nat(1000),
        (history, todayTotal) => {
          const start = "2026-08-01";
          const today = shiftContributionDate(start, history.length);
          const covered = new Set(
            history.flatMap((day, index) =>
              day.covered ? [shiftContributionDate(start, index)] : []
            )
          );
          const days = [
            ...history.map(({ total }, index) => ({
              total,
              date: shiftContributionDate(start, index)
            })),
            { date: today, total: todayTotal }
          ];
          const counts = history
            .filter((day) => day.covered)
            .map((day) => day.total);
          const expectedStreak = history
            .map((day) => (day.covered && day.total ? "x" : "."))
            .join("")
            .split(".")
            .reduce((best, run) => Math.max(best, run.length), 0);
          const result = completeDayStatistics(days, today, (date) =>
            covered.has(date)
          );
          expect(result.average).toBe(
            counts.length
              ? counts.reduce((sum, value) => sum + value, 0) / counts.length
              : null
          );
          expect(result.active).toBe(counts.filter(Boolean).length);
          expect(result.longest).toBe(expectedStreak);
          expect(result.busiest?.total ?? 0).toBe(Math.max(0, ...counts));
        }
      )
    );
  });

  it.each([
    ["2026-03-08", 23],
    ["2026-11-01", 25]
  ])("assigns every real hour once on %s", (date, hours) => {
    const window = contributionWindow(
      date,
      date,
      "America/New_York",
      new Date("2026-12-01T16:00:00Z")
    );
    const { identity, repos } = contributionFixture();
    const records: ContributionRecord[] = Array.from(
      { length: hours },
      (_, index) => ({
        id: String(index),
        number: 1 + index,
        repo: repos[0]!,
        author: null,
        mergedBy: identity.id,
        mergedAt: new Date(
          Date.parse(window.start) + index * 3_600_000 + 15 * 60_000
        ).toISOString()
      })
    );
    const result = aggregateContributions(records, identity.id, window, {
      interval: "hour"
    });
    expect(result.total).toBe(hours);
    expect(result.buckets.map((bucket) => bucket.total)).toEqual(
      Array(hours).fill(1)
    );
    expect(
      records.every(
        (record) =>
          localContributionDate(new Date(record.mergedAt!), window.timezone) ===
          date
      )
    ).toBe(true);
  });
});
