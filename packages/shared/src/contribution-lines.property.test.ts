import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  aggregateAuthorFlow,
  aggregateContributions,
  contributionLineCounts,
  contributionRows,
  contributionScaleCut,
  contributionTickStep,
  contributionWindow,
  type ContributionEvent,
  type ContributionRecord
} from "./contributions";

const window = contributionWindow(
  "2026-11-01",
  "2026-11-30",
  "UTC",
  new Date("2026-12-05T00:00:00Z")
);
const repos = ["R1", "R2", "R3"].map((id, index) => ({
  id,
  path: `sample-org-${index % 2}/widget-${id}`,
  owner: `sample-org-${index % 2}`,
  ownerId: `O${index % 2}`,
  ownerKind: "organization" as const,
  archived: false,
  fork: false,
  visibility: "PRIVATE"
}));
const lines = fc.option(fc.integer({ min: 0, max: 50_000 }), { nil: undefined });
const recordArb = fc.record({
  repo: fc.constantFrom(...repos),
  day: fc.integer({ min: 0, max: 29 }),
  hour: fc.integer({ min: 0, max: 23 }),
  commit: fc.boolean(),
  mergedBy: fc.constantFrom("U1", "U2"),
  author: fc.constantFrom("U1", "U2"),
  additions: lines,
  deletions: lines
});
const build = (
  values: (typeof recordArb extends fc.Arbitrary<infer T> ? T : never)[]
): ContributionRecord[] =>
  values.map((value, index) => ({
    id: `N${index}`,
    repo: value.repo,
    number: value.commit ? 0 : index + 1,
    mergedAt: new Date(
      Date.UTC(2026, 10, 1 + value.day, value.hour)
    ).toISOString(),
    mergedBy: value.commit ? "U1" : value.mergedBy,
    author: value.commit ? "U1" : value.author,
    ...(value.commit ? { kind: "commit" as const } : {}),
    ...(value.additions === undefined ? {} : { additions: value.additions }),
    ...(value.deletions === undefined ? {} : { deletions: value.deletions })
  }));

describe("line counts", () => {
  it("never reads an unknown count as 0, and agrees across intervals and groupings", () => {
    fc.assert(
      fc.property(
        fc.array(recordArb, { maxLength: 60 }),
        fc.constantFrom("merged", "authored") as fc.Arbitrary<"merged" | "authored">,
        (values, metric) => {
          const records = build(values);
          const counted = records.filter(
            (row) =>
              (metric === "merged" ? row.mergedBy : row.author) === "U1" &&
              typeof row.additions === "number" &&
              typeof row.deletions === "number"
          );
          const expected = {
            added: counted.reduce((sum, row) => sum + row.additions!, 0),
            deleted: counted.reduce((sum, row) => sum + row.deletions!, 0)
          };
          for (const interval of ["day", "week", "hour"] as const)
            for (const group of ["org", "repo"] as const) {
              const data = aggregateContributions(records, "U1", window, {
                metric,
                unit: "lines",
                interval,
                group
              });
              expect(data.counted).toBe(counted.length);
              expect(data.counted).toBeLessThanOrEqual(data.total);
              expect({ added: data.added, deleted: data.deleted }).toEqual(expected);
              const bucketAdded = data.buckets.reduce((sum, b) => sum + b.added, 0);
              expect(bucketAdded).toBe(expected.added);
              const seriesAdded = data.series.reduce((sum, s) => sum + s.added, 0);
              expect(seriesAdded).toBe(expected.added);
              for (const bucket of data.buckets) {
                expect(bucket.counted).toBeLessThanOrEqual(bucket.total);
                expect(
                  Object.values(bucket.deletedValues).reduce((a, b) => a + b, 0)
                ).toBe(bucket.deleted);
              }
            }
        }
      )
    );
  });

  it("keeps the PR unit unchanged: direct commits count only in Lines", () => {
    fc.assert(
      fc.property(fc.array(recordArb, { maxLength: 60 }), (values) => {
        const records = build(values);
        const prsOnly = records.filter((row) => row.kind !== "commit");
        const unitPrs = aggregateContributions(records, "U1", window);
        const before = aggregateContributions(prsOnly, "U1", window);
        expect(unitPrs.total).toBe(before.total);
        expect(unitPrs.days.map((d) => d.total)).toEqual(before.days.map((d) => d.total));
        const unitLines = aggregateContributions(records, "U1", window, { unit: "lines" });
        expect(unitLines.total - unitLines.commits).toBe(unitPrs.total);
        const viaPr = aggregateContributions(records, "U1", window, { unit: "lines", via: "pr" });
        const viaCommit = aggregateContributions(records, "U1", window, { unit: "lines", via: "commit" });
        expect(viaPr.total + viaCommit.total).toBe(unitLines.total);
        expect(viaPr.added + viaCommit.added).toBe(unitLines.added);
      })
    );
  });

  it("counts a promotion's re-landed lines once, whatever order its features merged in", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            added: fc.integer({ min: 0, max: 900 }),
            deleted: fc.integer({ min: 0, max: 900 }),
            minute: fc.integer({ min: 0, max: 600 })
          }),
          { minLength: 1, maxLength: 8 }
        ),
        fc.integer({ min: 0, max: 50 }),
        (features, ownAdded) => {
          const repo = repos[0]!;
          const base = Date.UTC(2026, 10, 10);
          const rows: ContributionRecord[] = features.map((feature, index) => ({
            id: `F${index}`,
            repo,
            number: index + 1,
            mergedAt: new Date(base + feature.minute * 60_000).toISOString(),
            mergedBy: "U1",
            author: "U1",
            baseRef: "develop",
            headRef: `feature-${index}`,
            additions: feature.added,
            deletions: feature.deleted
          }));
          const sumAdded = features.reduce((sum, f) => sum + f.added, 0);
          const sumDeleted = features.reduce((sum, f) => sum + f.deleted, 0);
          rows.push({
            id: "P",
            repo,
            number: 99,
            mergedAt: new Date(base + 601 * 60_000).toISOString(),
            mergedBy: "U1",
            author: "U1",
            baseRef: "main",
            headRef: "develop",
            additions: sumAdded + ownAdded,
            deletions: sumDeleted
          });
          const counts = contributionLineCounts(rows);
          expect(counts.get(`${repo.id}\nP`)).toEqual({ added: ownAdded, deleted: 0 });
          const total = [...counts.values()].reduce((sum, c) => sum + c.added, 0);
          expect(total).toBe(sumAdded + ownAdded);
          // An uncounted feature leaves the promotion uncounted, not full size.
          const unknown = rows.map((row) =>
            row.id === "F0" ? { ...row, additions: null } : row
          );
          expect(contributionLineCounts(unknown).has(`${repo.id}\nP`)).toBe(false);
        }
      )
    );
  });

  it("never takes a pull request into its own branch name for a promotion", () => {
    // A fork's `main` into this `main` names the same branch twice but brings
    // in no other pull request's lines.
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            added: fc.integer({ min: 0, max: 900 }),
            minute: fc.integer({ min: 0, max: 600 })
          }),
          { maxLength: 8 }
        ),
        fc.integer({ min: 0, max: 900 }),
        fc.integer({ min: 0, max: 700 }),
        (others, ownAdded, minute) => {
          const repo = repos[0]!;
          const base = Date.UTC(2026, 10, 10);
          const rows: ContributionRecord[] = others.map((other, index) => ({
            id: `F${index}`,
            repo,
            number: index + 1,
            mergedAt: new Date(base + other.minute * 60_000).toISOString(),
            mergedBy: "U1",
            author: "U1",
            baseRef: "main",
            headRef: `feature-${index}`,
            additions: other.added,
            deletions: 0
          }));
          rows.push({
            id: "SAME",
            repo,
            number: 99,
            mergedAt: new Date(base + minute * 60_000).toISOString(),
            mergedBy: "U1",
            author: "U1",
            baseRef: "main",
            headRef: "main",
            additions: ownAdded,
            deletions: 3
          });
          expect(contributionLineCounts(rows).get(`${repo.id}\nSAME`)).toEqual({
            added: ownAdded,
            deleted: 3
          });
        }
      )
    );
  });
});

describe("scale cut", () => {
  const oracle = (values: number[]) => {
    const sorted = values.filter((v) => v > 0).sort((a, b) => b - a);
    const limit = Math.min(3, Math.max(1, Math.floor(sorted.length / 10)));
    for (let k = 1; k <= limit; k++)
      if (k < sorted.length && sorted[k - 1]! >= 3 * sorted[k]!) return k;
    return 0;
  };
  it("cuts only above a 3× jump, keeps every value in a band, and stays on its side", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 100_000 }), { maxLength: 120 }), (values) => {
        const cut = contributionScaleCut(values);
        expect(cut?.giants ?? 0).toBe(oracle(values));
        if (!cut) return;
        const above = values.filter((v) => v > cut.lowerMax);
        expect(above.length).toBe(cut.giants);
        expect(above.every((v) => v >= cut.upperMin && v <= cut.upperMax)).toBe(true);
        expect(cut.upperMin).toBeGreaterThanOrEqual(2.7 * cut.lowerMax - 1);
      })
    );
  });
  it("is not triggered by a merely tall day", () => {
    expect(contributionScaleCut([900, 400, 380, 200])).toBeNull();
    expect(contributionScaleCut([25_000, 6_000, 2_000, 900, 800, 700, 600, 500, 400, 300])).toEqual({
      giants: 1,
      lowerMax: 6_000,
      upperMin: 22_500,
      upperMax: 25_000
    });
  });
  it("picks round tick steps that cover the max", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000_000 }), (max) => {
        const step = contributionTickStep(max);
        expect(3 * step).toBeGreaterThanOrEqual(max);
        expect(Number.isInteger(step)).toBe(true);
        const mantissa = step / 10 ** Math.floor(Math.log10(step));
        expect([1, 2, 2.5, 5]).toContain(mantissa);
      })
    );
    expect(contributionTickStep(1_400)).toBe(500);
  });
});

describe("scaling work bounds and author flow oracle", () => {
  it("parses each landing timestamp at most once in contributionLineCounts and hoists bounds in contributionRows", () => {
    const records: ContributionRecord[] = Array.from({ length: 400 }, (_, i) => ({
      id: `SC_${i}`,
      repo: repos[i % repos.length]!,
      number: i + 1,
      mergedAt: new Date(Date.UTC(2026, 10, 1 + (i % 28), i % 24, i % 60)).toISOString(),
      mergedBy: "U1",
      author: "U1",
      baseRef: i % 15 === 0 ? "main" : "develop",
      headRef: i % 15 === 0 ? "develop" : `feat-${i}`,
      additions: 100 + i,
      deletions: 20 + (i % 30)
    }));

    const parseSpy = vi.spyOn(Date, "parse");
    try {
      parseSpy.mockClear();
      contributionLineCounts(records);
      // Schwartzian pre-parse: O(N) Date.parse calls, never O(N log N) inside sort.
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(records.length);

      parseSpy.mockClear();
      contributionRows(records, "U1", window, { unit: "lines" });
      // Window start/end parsed once, not per row.
      expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(records.length + 2);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("aggregateAuthorFlow matches an independent per-PR state oracle across lifecycles and bounds Date.parse", () => {
    const baseMs = Date.UTC(2026, 9, 25, 0, 0, 0);
    const prArb = fc.record({
      // Spans before start (Oct 25), inside window (Nov 1..30), and after end (Dec 1..5).
      createdOffsetH: fc.integer({ min: 0, max: 42 * 24 }),
      transitions: fc.array(
        fc.record({
          kind: fc.constantFrom<"closed" | "reopened">("closed", "reopened"),
          deltaH: fc.integer({ min: 1, max: 48 })
        }),
        { maxLength: 4 }
      ),
      reverseEvents: fc.boolean(),
      frozen: fc.option(fc.constantFrom<"OPEN" | "CLOSED">("OPEN", "CLOSED"), { nil: undefined }),
      mergeDeltaH: fc.option(fc.integer({ min: 1, max: 72 }), { nil: null }),
      mergeCloseLagMs: fc.option(fc.integer({ min: -3_000, max: 3_000 }), { nil: null })
    });

    const naiveStateAt = (row: ContributionRecord, cutoff: number): "OPEN" | "CLOSED" | "MERGED" | null => {
      if (Date.parse(row.lifecycle!.createdAt) >= cutoff) return null;
      if (row.mergedAt && Date.parse(row.mergedAt) < cutoff) return "MERGED";
      if (row.lifecycle!.frozenState) return row.lifecycle!.frozenState;
      let state: "OPEN" | "CLOSED" = "OPEN";
      const mergeMs = row.mergedAt ? Date.parse(row.mergedAt) : null;
      for (const ev of [...row.lifecycle!.events].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const at = Date.parse(ev.at);
        if (at >= cutoff) break;
        if (ev.kind === "merged") continue;
        if (ev.kind === "closed" && mergeMs !== null && Math.abs(at - mergeMs) <= 5_000) continue;
        state = ev.kind === "closed" ? "CLOSED" : "OPEN";
      }
      return state;
    };

    fc.assert(
      fc.property(fc.array(prArb, { maxLength: 30 }), (specs) => {
        const records: ContributionRecord[] = specs.map((spec, index) => {
          let t = baseMs + spec.createdOffsetH * 3_600_000;
          const createdAt = new Date(t).toISOString();
          // frozenState only exists on historical PRs created before the window start.
          const frozen = t < Date.parse(window.start) ? spec.frozen : undefined;
          const events: ContributionEvent[] = [];
          let state: "OPEN" | "CLOSED" | "MERGED" = "OPEN";
          let evIdx = 0;
          if (!frozen) {
            for (const tr of spec.transitions) {
              t += tr.deltaH * 3_600_000;
              if (tr.kind === "closed" && state === "OPEN") {
                events.push({ id: `E${index}_${evIdx++}`, kind: "closed", at: new Date(t).toISOString() });
                state = "CLOSED";
              } else if (tr.kind === "reopened" && state === "CLOSED") {
                events.push({ id: `E${index}_${evIdx++}`, kind: "reopened", at: new Date(t).toISOString() });
                state = "OPEN";
              }
            }
          } else {
            state = frozen;
          }
          let mergedAt: string | null = null;
          if (!frozen && spec.mergeDeltaH !== null) {
            if (state === "CLOSED") {
              t += 3_600_000;
              events.push({ id: `E${index}_${evIdx++}`, kind: "reopened", at: new Date(t).toISOString() });
            }
            t += spec.mergeDeltaH * 3_600_000;
            mergedAt = new Date(t).toISOString();
            events.push({ id: `E${index}_${evIdx++}`, kind: "merged", at: mergedAt });
            if (spec.mergeCloseLagMs !== null) {
              events.push({
                id: `E${index}_${evIdx++}`,
                kind: "closed",
                at: new Date(t + spec.mergeCloseLagMs).toISOString()
              });
            }
            state = "MERGED";
          }
          return {
            id: `AF_${index}`,
            repo: repos[index % repos.length]!,
            number: index + 1,
            mergedAt,
            mergedBy: mergedAt ? "U1" : null,
            author: "U1",
            lifecycle: {
              createdAt,
              updatedAt: new Date(t).toISOString(),
              closedAt: state === "OPEN" ? null : new Date(t).toISOString(),
              state,
              events: spec.reverseEvents ? [...events].reverse() : events,
              complete: true,
              cursor: null,
              ...(frozen ? { frozenState: frozen } : {})
            }
          };
        });

        const totalEvents = records.reduce((sum, r) => sum + r.lifecycle!.events.length, 0);
        const parseSpy = vi.spyOn(Date, "parse");
        let flow: ReturnType<typeof aggregateAuthorFlow>;
        try {
          parseSpy.mockClear();
          flow = aggregateAuthorFlow(records, "U1", window);
          // Linear Date.parse bound: each record's createdAt/mergedAt and each event parsed at most once,
          // plus window/dayStart lookups (never 6× stateAt per row).
          expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(
            2 * records.length + totalEvents + 100
          );
        } finally {
          parseSpy.mockRestore();
        }

        const start = Date.parse(window.start);
        const end = Date.parse(window.end);
        const startStates = records.map((r) => naiveStateAt(r, start));
        const endStates = records.map((r) => naiveStateAt(r, end));
        const cohort = records.filter((r) => {
          const c = Date.parse(r.lifecycle!.createdAt);
          return c >= start && c < end;
        });

        expect(flow.baseline).toBe(startStates.filter((s) => s === "OPEN").length);
        expect(flow.ending).toBe(endStates.filter((s) => s === "OPEN").length);
        expect(flow.closedBaseline).toBe(startStates.filter((s) => s === "CLOSED").length);
        expect(flow.closedEnding).toBe(endStates.filter((s) => s === "CLOSED").length);
        expect(flow.unmergedBaseline).toBe(startStates.filter((s) => s === "OPEN" || s === "CLOSED").length);
        expect(flow.unmergedEnding).toBe(endStates.filter((s) => s === "OPEN" || s === "CLOSED").length);
        expect(flow.cohortCreated).toBe(cohort.length);
        expect(flow.cohortMerged).toBe(
          cohort.filter((r) => r.mergedAt && Date.parse(r.mergedAt) < end).length
        );
        expect(flow.cohortClosed).toBe(
          cohort.filter((r) => naiveStateAt(r, end) === "CLOSED").length
        );
      }),
      { numRuns: 100 }
    );
  });
});
