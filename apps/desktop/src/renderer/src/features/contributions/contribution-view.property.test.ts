import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  aggregateContributions,
  contributionWindow,
  dayStart,
  localContributionDate,
  shiftContributionDate,
  type ContributionRecord
} from "@pwrgit/shared";
import {
  completeDayStatistics,
  contributionView,
  prepareContributionAccounts
} from "./contribution-view";
import { contributionFixture, contributionLedgerFixture } from "./contribution-fixture";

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

describe("line counts across view windows", () => {
  it("counts a promotion the same whether or not its features fall in the window", () => {
    // The view narrows to rows on or after its start before aggregating; a
    // promotion whose features merged earlier lost them from its subtraction
    // and counted their lines again in the chart.
    fc.assert(
      fc.property(
        fc.array(fc.record({ day: fc.integer({ min: 1, max: 31 }), added: fc.integer({ min: 1, max: 900 }) }), {
          minLength: 1,
          maxLength: 6
        }),
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 12, max: 30 }),
        (features, own, startDay) => {
          const ledger = contributionLedgerFixture();
          const repo = ledger.records[0]!.repo;
          const viewer = ledger.identity.id;
          const row = (id: string, mergedAt: string, extra: Partial<ContributionRecord>): ContributionRecord => ({
            id,
            repo,
            number: 0,
            mergedAt,
            mergedBy: viewer,
            author: viewer,
            ...extra
          });
          const records: ContributionRecord[] = features.map((feature, index) =>
            row(`LF${index}`, `2026-08-${String(feature.day).padStart(2, "0")}T12:00:00Z`, {
              number: 7000 + index,
              baseRef: "develop",
              headRef: `feature-${index}`,
              additions: feature.added,
              deletions: 0
            })
          );
          const sum = features.reduce((total, feature) => total + feature.added, 0);
          records.push(
            row("LPROMO", "2026-10-01T12:00:00Z", {
              number: 7999,
              baseRef: "main",
              headRef: "develop",
              additions: sum + own,
              deletions: 0
            })
          );
          const accounts = [{ ...ledger, records }];
          const now = new Date("2026-10-11T16:00:00Z");
          const today = contributionWindow("2026-10-11", "2026-10-11", "UTC", now);
          const promotionDay = (start: string) => {
            const view = contributionView(
              accounts,
              contributionWindow(start, "2026-10-10", "UTC", now),
              today,
              new Map(),
              { unit: "lines" }
            );
            const day = view.data.days.find((entry) => entry.date === "2026-10-01");
            // The chart agrees with the row the table shows.
            expect(day?.added).toBe(view.linesOf(records.at(-1)!)?.added);
            return day?.added;
          };
          expect(promotionDay(`2026-09-${startDay}`)).toBe(own);
          expect(promotionDay("2026-08-01")).toBe(own);
        }
      )
    );
  });
});

describe("typical-by-now pace oracle and prepared-account reuse", () => {
  it("matches the ICU wall-clock oracle across DST transitions and uses zero ICU calls on standard 24h windows", () => {
    const tzArb = fc.constantFrom(
      "America/New_York",
      "UTC",
      "Asia/Tokyo",
      "Australia/Lord_Howe"
    );
    // Cover DST spring-forward (Mar 8), DST fall-back (Nov 1), and a standard date (Oct 11).
    const todayArb = fc.constantFrom(
      "2026-03-08",
      "2026-03-15",
      "2026-10-11",
      "2026-11-01",
      "2026-11-10"
    );
    const { identity, repos } = contributionFixture();
    fc.assert(
      fc.property(
        tzArb,
        todayArb,
        fc.integer({ min: 0, max: 23 * 3600 + 3599 }),
        fc.array(
          fc.record({
            daysAgo: fc.integer({ min: 1, max: 30 }),
            secOfDay: fc.integer({ min: 0, max: 23 * 3600 + 3599 }),
            added: fc.integer({ min: 1, max: 500 })
          }),
          { minLength: 1, maxLength: 30 }
        ),
        (timezone, todayDate, nowSec, events) => {
          const todayStartMs = Date.parse(dayStart(todayDate, timezone));
          const todayEndLimit = Date.parse(
            dayStart(shiftContributionDate(todayDate, 1), timezone)
          );
          const now = new Date(
            Math.min(todayStartMs + nowSec * 1000, todayEndLimit - 1000)
          );
          const todayWin = contributionWindow(todayDate, todayDate, timezone, now);
          const startDate = shiftContributionDate(todayDate, -30);
          const viewWin = contributionWindow(startDate, todayDate, timezone, now);
          const records: ContributionRecord[] = events.map((ev, index) => {
            const d = shiftContributionDate(todayDate, -ev.daysAgo);
            const dStart = Date.parse(dayStart(d, timezone));
            const dEnd = Date.parse(dayStart(shiftContributionDate(d, 1), timezone));
            const at = new Date(Math.min(dStart + ev.secOfDay * 1000, dEnd - 1000));
            return {
              id: `PACE_${index}`,
              number: index + 1,
              repo: repos[0]!,
              author: identity.id,
              mergedBy: identity.id,
              mergedAt: at.toISOString(),
              additions: ev.added,
              deletions: 0
            };
          });
          const ledger = {
            ...contributionLedgerFixture(),
            identity,
            records,
            coverage: [{ start: viewWin.start, end: todayWin.end }],
            coveredFrom: viewWin.start,
            syncedThrough: todayWin.end
          };
          const view = contributionView(
            [ledger],
            viewWin,
            todayWin,
            new Map(),
            { metric: "merged", interval: "day", unit: "lines" }
          );

          // Independent naive ICU oracle.
          const clock = new Intl.DateTimeFormat("en-GB", {
            timeZone: timezone,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23"
          });
          const cutoff = clock.format(new Date(todayWin.end));
          let oracleCount = 0;
          let oracleAdded = 0;
          for (const rec of records) {
            const dt = new Date(rec.mergedAt!);
            const localDay = localContributionDate(dt, timezone);
            if (
              localDay >= startDate &&
              localDay < todayDate &&
              clock.format(dt) <= cutoff
            ) {
              oracleCount++;
              oracleAdded += rec.additions!;
            }
          }
          expect(view.typical).toBeCloseTo(oracleCount / 30, 10);
          expect(view.typicalAdded).toBeCloseTo(oracleAdded / 30, 10);
        }
      ),
      { numRuns: 80 }
    );
  });

  it("reusing prepareContributionAccounts matches uncached contributionView and avoids full-ledger Date.parse churn", () => {
    const base = contributionLedgerFixture();
    // Give every merged PR a baseRef so contributionLineCounts parses all of them.
    const ledger = {
      ...base,
      records: base.records.map((record) =>
        record.mergedAt
          ? { ...record, baseRef: "main", additions: 42, deletions: 7 }
          : record
      )
    };
    const mergedCount = ledger.records.filter((r) => r.mergedAt !== null).length;
    expect(mergedCount).toBeGreaterThan(100);
    const now = new Date("2026-10-11T16:00:00Z");
    const tz = "America/New_York";
    const todayWin = contributionWindow("2026-10-11", "2026-10-11", tz, now);
    const w30 = contributionWindow(
      shiftContributionDate("2026-10-11", -30),
      "2026-10-11",
      tz,
      now
    );
    const prepared = prepareContributionAccounts([ledger]);
    const parseSpy = vi.spyOn(Date, "parse");
    let direct: ReturnType<typeof contributionView>;
    let reused: ReturnType<typeof contributionView>;
    let directParseCalls = 0;
    let reusedParseCalls = 0;
    try {
      parseSpy.mockClear();
      direct = contributionView([ledger], w30, todayWin, new Map(), {
        metric: "merged",
        interval: "day",
        unit: "lines"
      });
      directParseCalls = parseSpy.mock.calls.length;

      parseSpy.mockClear();
      reused = contributionView(
        [ledger],
        w30,
        todayWin,
        new Map(),
        { metric: "merged", interval: "day", unit: "lines" },
        prepared
      );
      reusedParseCalls = parseSpy.mock.calls.length;
    } finally {
      parseSpy.mockRestore();
    }
    expect(reused.lines).toBe(prepared.lines);
    expect(directParseCalls - reusedParseCalls).toBeGreaterThanOrEqual(mergedCount);
    expect(reused.data).toEqual(direct.data);
    expect(reused.stats).toEqual(direct.stats);
    expect(reused.typical).toBe(direct.typical);
    expect(reused.typicalAdded).toBe(direct.typicalAdded);

    // Warm pass on a standard 24h window invokes zero Intl.DateTimeFormat calls
    // (neither `format` nor `formatToParts`).
    let intlCalls = 0;
    const fmtDesc = Object.getOwnPropertyDescriptor(
      Intl.DateTimeFormat.prototype,
      "format"
    )!;
    const origFmtParts = Intl.DateTimeFormat.prototype.formatToParts;
    Intl.DateTimeFormat.prototype.formatToParts = function (...args) {
      intlCalls++;
      return origFmtParts.apply(this, args);
    };
    Object.defineProperty(Intl.DateTimeFormat.prototype, "format", {
      configurable: true,
      get() {
        const bound = fmtDesc.get!.call(this);
        return (...args: Parameters<Intl.DateTimeFormat["format"]>) => {
          intlCalls++;
          return bound(...args);
        };
      }
    });
    try {
      contributionView(
        [ledger],
        w30,
        todayWin,
        new Map(),
        { metric: "merged", interval: "day", unit: "lines" },
        prepared
      );
      expect(intlCalls).toBe(0);
    } finally {
      Intl.DateTimeFormat.prototype.formatToParts = origFmtParts;
      Object.defineProperty(Intl.DateTimeFormat.prototype, "format", fmtDesc);
    }
  });
});
