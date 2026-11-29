import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  describeHistoryLimit,
  HISTORY_PRESETS,
  isNoCommitsInPeriodError,
  isShallowUnsupportedError,
  MAX_HISTORY_DAYS,
  MAX_HISTORY_DEPTH,
  parseHistoryDepth,
  validateHistoryLimit
} from "./shallow-history";

describe("parseHistoryDepth", () => {
  // Rule: a count reaches Git only when it is exactly the whole number the
  // user wrote, from 1 to MAX_HISTORY_DEPTH. Everything else is refused, never
  // rounded, clamped or reinterpreted.
  it("accepts exactly the whole numbers 1..MAX, as numbers or plain digits", () => {
    fc.assert(
      fc.property(fc.integer({ min: -MAX_HISTORY_DEPTH * 2, max: MAX_HISTORY_DEPTH * 2 }), (n) => {
        const expected = n >= 1 && n <= MAX_HISTORY_DEPTH ? n : null;
        expect(parseHistoryDepth(n)).toBe(expected);
        expect(parseHistoryDepth(String(n))).toBe(expected);
      })
    );
  });

  it("refuses any string that is not plain digits, even when Number() would parse it", () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const parsed = parseHistoryDepth(text);
        if (parsed !== null) {
          expect(text).toMatch(/^[0-9]+$/);
          expect(String(parsed)).toBe(String(Number(text)));
        }
      })
    );
    for (const text of ["1e3", "0x10", " 5", "5 ", "5.0", "+5", "-5", "", "0", "100001", "Infinity"]) {
      expect(parseHistoryDepth(text)).toBeNull();
    }
  });

  it("refuses non-integers and non-numbers", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: false }), (n) => {
        if (!Number.isInteger(n)) expect(parseHistoryDepth(n)).toBeNull();
      })
    );
    for (const value of [null, undefined, true, {}, [], [5], 5n]) {
      expect(parseHistoryDepth(value)).toBeNull();
    }
  });
});

describe("isShallowUnsupportedError", () => {
  it("recognises Git's own refusals and not ordinary failures", () => {
    expect(isShallowUnsupportedError("fatal: dumb http transport does not support shallow capabilities")).toBe(true);
    expect(isShallowUnsupportedError("fatal: Server does not support shallow clients")).toBe(true);
    expect(isShallowUnsupportedError("fatal: Server does not support --deepen")).toBe(true);
    expect(isShallowUnsupportedError("fatal: Authentication failed for 'https://example.com/'")).toBe(false);
    expect(isShallowUnsupportedError("fatal: repository 'x' not found")).toBe(false);
  });
});

describe("validateHistoryLimit", () => {
  // Rule: main passes on exactly the limit a caller sent — a whole number in
  // range of one of the two kinds — and refuses everything else, including a
  // string that would parse.
  it("returns the limit unchanged when valid, and null otherwise", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("days", "commits", "weeks"),
        fc.oneof(fc.integer({ min: -10, max: MAX_HISTORY_DEPTH + 10 }), fc.double(), fc.string()),
        (kind, amount) => {
          const field = kind === "days" ? "days" : "commits";
          const max = kind === "days" ? MAX_HISTORY_DAYS : MAX_HISTORY_DEPTH;
          const valid =
            kind !== "weeks" && typeof amount === "number" && Number.isInteger(amount) && amount >= 1 && amount <= max;
          const result = validateHistoryLimit({ kind, [field]: amount });
          expect(result).toEqual(valid ? { kind, [field]: amount } : null);
        }
      )
    );
    for (const value of [null, undefined, 5, "days", { kind: "days" }, { kind: "commits", days: 5 }]) {
      expect(validateHistoryLimit(value)).toBeNull();
    }
  });

  it("accepts every preset the dialog offers, and describes each in words", () => {
    for (const preset of HISTORY_PRESETS) {
      expect(validateHistoryLimit(preset.limit)).toEqual(preset.limit);
    }
    expect(HISTORY_PRESETS.map((preset) => describeHistoryLimit(preset.limit))).toEqual([
      "the last 90 days",
      "the last 180 days",
      "the last year",
      "the latest 100 commits",
      "the latest 1,000 commits",
      "the latest 5,000 commits"
    ]);
  });

  it("recognises Git's refusal of a period with no commits", () => {
    expect(isNoCommitsInPeriodError("fatal: no commits selected for shallow requests")).toBe(true);
    expect(isNoCommitsInPeriodError("fatal: Server does not support shallow clients")).toBe(false);
  });
});
