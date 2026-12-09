import fc from "fast-check";
import { expect, it } from "vitest";
import {
  contributionDayLookup,
  localContributionDate,
  shiftContributionDate
} from "./contributions";

// Aggregation buckets rows with a binary search over cached midnights instead
// of formatting each instant with ICU. The oracle is the ICU answer itself,
// across DST zones, half-hour offsets and a 30-minute DST shift.
const ZONES = [
  "America/New_York",
  "Europe/London",
  "Asia/Tokyo",
  "Asia/Kolkata",
  "America/St_Johns",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "UTC"
];

it("finds the same civil date as ICU for every instant, and none outside the window", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(...ZONES),
      fc.integer({ min: 0, max: 900 }),
      fc.integer({ min: 0, max: 400 }),
      fc.array(fc.integer({ min: -3 * 86_400_000, max: 410 * 86_400_000 }), { minLength: 1, maxLength: 40 }),
      (timezone, startOffset, span, offsets) => {
        const startDate = shiftContributionDate("2025-01-01", startOffset);
        const endDate = shiftContributionDate(startDate, span);
        const lookup = contributionDayLookup({ startDate, endDate, timezone });
        const origin = Date.parse(`${startDate}T00:00:00Z`);
        for (const offset of offsets) {
          const instant = origin + offset;
          const local = localContributionDate(new Date(instant), timezone);
          const inside = local >= startDate && local <= endDate;
          expect(lookup(instant)).toBe(inside ? local : null);
        }
      }
    ),
    { numRuns: Number(process.env["PWRGIT_PROPERTY_RUNS"] ?? 60) }
  );
});
