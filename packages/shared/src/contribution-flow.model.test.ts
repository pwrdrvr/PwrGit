import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { contributionLineCounts, type ContributionRecord } from "./contributions";

/*
 * A reference model of one repository's branch flow. Every unit of work is a
 * feature pull request or a push; a promotion pull request (develop → main)
 * re-lands what its head has that its base lacks. The promise: each unit's
 * lines are counted at most once across every record, and a promotion made
 * only of recorded units counts 0.
 */
const BRANCHES = ["main", "develop", "staging"] as const;
type Branch = (typeof BRANCHES)[number];
type Op =
  | { kind: "feature"; into: Branch; added: number; seconds: number }
  | { kind: "push"; to: Branch; added: number; seconds: number }
  | { kind: "promote"; from: Branch; to: Branch; seconds: number };

const branch = fc.constantFrom(...BRANCHES);
const seconds = fc.integer({ min: 1, max: 600 });
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("feature" as const), into: branch, added: fc.integer({ min: 1, max: 99 }), seconds }),
  fc.record({ kind: fc.constant("push" as const), to: branch, added: fc.integer({ min: 1, max: 99 }), seconds }),
  fc.record({ kind: fc.constant("promote" as const), from: branch, to: branch, seconds })
);

const repo = {
  id: "R1",
  path: "sample-org/widget",
  owner: "sample-org",
  ownerId: "O1",
  ownerKind: "organization" as const,
  archived: false,
  fork: false,
  visibility: "PRIVATE"
};

export type FlowResult = { records: ContributionRecord[]; units: Map<string, number> };

/** Replays `ops` against branches holding sets of work units. A push to the
 *  default branch is a direct commit; a push elsewhere is recorded nowhere
 *  until a promotion carries it. */
export function replayFlow(ops: readonly Op[], defaultBranch: Branch = "main"): FlowResult {
  const content = new Map<Branch, Set<string>>(BRANCHES.map((name) => [name, new Set()]));
  const units = new Map<string, number>();
  const records: ContributionRecord[] = [];
  let time = Date.UTC(2026, 10, 10);
  const at = (step: number) => new Date((time += step * 1000)).toISOString();
  const pr = (id: string, base: string, head: string, added: number, step: number): ContributionRecord => ({
    id,
    repo,
    number: records.length + 1,
    mergedAt: at(step),
    mergedBy: "U1",
    author: "U1",
    baseRef: base,
    headRef: head,
    additions: added,
    deletions: 0
  });
  ops.forEach((step, index) => {
    if (step.kind === "feature") {
      const unit = `F${index}`;
      units.set(unit, step.added);
      content.get(step.into)!.add(unit);
      records.push(pr(unit, step.into, `feature-${index}`, step.added, step.seconds));
    } else if (step.kind === "push") {
      const unit = `C${index}`;
      units.set(unit, step.added);
      content.get(step.to)!.add(unit);
      if (step.to === defaultBranch)
        records.push({
          id: unit,
          kind: "commit",
          repo,
          number: 0,
          mergedAt: at(step.seconds),
          mergedBy: "U1",
          author: "U1",
          baseRef: defaultBranch,
          additions: step.added,
          deletions: 0
        });
      else time += step.seconds * 1000;
    } else {
      const from = content.get(step.from)!;
      const to = content.get(step.to)!;
      const carried = [...from].filter((unit) => !to.has(unit));
      // GitHub refuses a pull request with nothing to merge.
      if (step.from === step.to || !carried.length) return;
      const added = carried.reduce((sum, unit) => sum + units.get(unit)!, 0);
      for (const unit of carried) to.add(unit);
      records.push(pr(`P${index}`, step.to, step.from, added, step.seconds));
    }
  });
  return { records, units };
}

const counted = (records: readonly ContributionRecord[]) =>
  [...contributionLineCounts(records).values()].reduce((sum, lines) => sum + lines.added, 0);

describe("branch flow model", () => {
  it("never counts a unit of work twice, whatever promotes into what", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 24 }), branch, (ops, defaultBranch) => {
        const { records, units } = replayFlow(ops, defaultBranch);
        const work = [...units.values()].reduce((sum, added) => sum + added, 0);
        expect(counted(records)).toBeLessThanOrEqual(work);
      }),
      { numRuns: 300 }
    );
  });

  const exactlyOnce = (ops: Op[], defaultBranch: Branch = "main") => {
    const { records, units } = replayFlow(ops, defaultBranch);
    expect(counted(records)).toBe([...units.values()].reduce((sum, added) => sum + added, 0));
  };

  it("counts a direct commit once when its default branch is promoted", () => {
    // main → production counted the commit again: it subtracted only pull
    // requests merged into main.
    exactlyOnce([
      { kind: "push", to: "main", added: 1, seconds: 1 },
      { kind: "promote", from: "main", to: "staging", seconds: 1 }
    ]);
  });

  it("counts what one head carries into two bases once", () => {
    // Git-flow's release finish: release → main, then release → develop.
    exactlyOnce([
      { kind: "push", to: "staging", added: 1, seconds: 1 },
      { kind: "promote", from: "staging", to: "main", seconds: 1 },
      { kind: "promote", from: "staging", to: "develop", seconds: 1 }
    ]);
  });

  it("measures a promotion from its last merge into the same base", () => {
    // develop → staging subtracted only what landed after develop → main.
    exactlyOnce([
      { kind: "feature", into: "develop", added: 5, seconds: 1 },
      { kind: "promote", from: "develop", to: "main", seconds: 1 },
      { kind: "feature", into: "develop", added: 7, seconds: 1 },
      { kind: "promote", from: "develop", to: "staging", seconds: 1 }
    ]);
  });

  it("keeps a pull request into its own branch name whole beside promotions of that branch", () => {
    const { records } = replayFlow([
      { kind: "feature", into: "main", added: 4, seconds: 1 },
      { kind: "promote", from: "main", to: "staging", seconds: 1 }
    ]);
    records.push({ ...records[0]!, id: "SAME", number: 50, headRef: "main", additions: 9 });
    expect(contributionLineCounts(records).get("R1\nSAME")).toEqual({ added: 9, deleted: 0 });
  });

  it("reads each merge time a bounded number of times as deploys pile up", () => {
    // n features into main with a main → production deploy after every
    // fifth: each deploy used to re-read every feature merged into main.
    const reads = (n: number) => {
      const ops: Op[] = [];
      for (let index = 0; index < n; index++) {
        ops.push({ kind: "feature", into: "main", added: 3, seconds: 60 });
        if (index % 5 === 4) ops.push({ kind: "promote", from: "main", to: "staging", seconds: 60 });
      }
      let count = 0;
      const records = replayFlow(ops).records.map((row) => {
        const mergedAt = row.mergedAt;
        return Object.defineProperty({ ...row }, "mergedAt", {
          get: () => (count++, mergedAt),
          enumerable: true
        });
      });
      contributionLineCounts(records);
      return count;
    };
    const small = reads(500),
      large = reads(2000);
    // Sorting grows as n log n (≈ 4.9× here); a walk per deploy grows 16×.
    expect(large / small).toBeLessThan(6);
  });
});
