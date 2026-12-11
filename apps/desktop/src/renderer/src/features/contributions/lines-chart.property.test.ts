import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LINES_PLOT, diffBlocks, formatLines, linesGeometry } from "./lines-chart";

const buckets = fc.array(
  fc.record({
    added: fc.oneof(fc.integer({ min: 0, max: 900 }), fc.integer({ min: 0, max: 400_000 })),
    deleted: fc.oneof(fc.integer({ min: 0, max: 900 }), fc.integer({ min: 0, max: 400_000 }))
  }),
  { maxLength: 60 }
);

describe("lines chart geometry", () => {
  it("keeps every bar inside the plot, monotone, with one shared step on both sides", () => {
    fc.assert(
      fc.property(buckets, fc.boolean(), (values, cut) => {
        const g = linesGeometry(values, cut);
        expect(g.zero).toBeGreaterThanOrEqual(0);
        expect(g.zero).toBeLessThanOrEqual(g.height);
        for (const bucket of values) {
          const up = g.add(bucket.added);
          const down = g.del(bucket.deleted);
          expect(g.zero + up).toBeLessThanOrEqual(g.height + 1e-6);
          expect(g.zero - down).toBeGreaterThanOrEqual(-1e-6);
          // Monotone, so stacked segments never overlap or invert.
          expect(g.add(bucket.added + 1)).toBeGreaterThanOrEqual(up);
          expect(g.del(bucket.deleted + 1)).toBeGreaterThanOrEqual(down);
        }
        // Below the cut both sides use the same pixels per line.
        const shared = Math.min(g.step, g.upCut?.lowerMax ?? Infinity, g.downCut?.lowerMax ?? Infinity);
        expect(g.add(shared)).toBeCloseTo(g.del(shared), 9);
        if (!cut) expect(g.upCut ?? g.downCut).toBeNull();
      })
    );
  });

  it("puts giants above the gap and everything else below it", () => {
    fc.assert(
      fc.property(buckets, (values) => {
        const g = linesGeometry(values, true);
        if (!g.upCut) return;
        const top = g.up * g.px;
        for (const { added } of values) {
          if (added > g.upCut.lowerMax)
            expect(g.add(added)).toBeGreaterThanOrEqual(top + LINES_PLOT.gap);
          else expect(g.add(added)).toBeLessThanOrEqual(top + 1e-6);
        }
      })
    );
  });

  it("never draws a value above a tick label larger than it", () => {
    // The other side's large step can make a cut side's giants fit under its
    // top tick; a cut there would lift them over a bigger label.
    const check = (values: { added: number; deleted: number }[]) => {
      const g = linesGeometry(values, true);
      for (const { added, deleted } of values) {
        if (added <= g.up * g.step) expect(g.add(added)).toBeLessThanOrEqual(g.up * g.px + 1e-6);
        if (deleted <= g.down * g.step)
          expect(g.del(deleted)).toBeLessThanOrEqual(g.down * g.px + 1e-6);
      }
    };
    check([
      ...Array.from({ length: 10 }, () => ({ added: 10, deleted: 0 })),
      { added: 30, deleted: 0 },
      { added: 0, deleted: 1_500 }
    ]);
    fc.assert(fc.property(buckets, check));
  });

  it("never draws an empty bar's diffstat as additions or deletions", () => {
    expect(diffBlocks(0, 0)).toEqual({ added: 0, deleted: 0, empty: 5 });
    fc.assert(
      fc.property(fc.nat(), fc.nat(), (a, d) => {
        const blocks = diffBlocks(a, d);
        expect(blocks.added + blocks.deleted + blocks.empty).toBe(5);
        if (a + d > 0) expect(blocks.empty).toBe(0);
      })
    );
    expect(formatLines(25_000)).toBe("25k");
    expect(formatLines(9_999)).toBe("9,999");
  });
});
