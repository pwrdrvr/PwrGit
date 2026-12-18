import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CheckoutRelation, ProjectCardCheckout } from "@pwrgit/shared";
import { consolidateOffer, remoteStateLabel, splitCardPath } from "./project-card";

const flipped: Record<CheckoutRelation, CheckoutRelation> = {
  contains: "contained",
  contained: "contains",
  identical: "identical",
  diverged: "diverged",
  unrelated: "unrelated"
};

const checkout = fc.record({
  id: fc.stringMatching(/^[a-f0-9]{1,6}$/),
  worktrees: fc.integer({ min: 1, max: 6 }),
  path: fc.constantFrom("/Users/me/github/PwrGit", "/Users/me/gitlab/PwrGit", "C:/src/PwrGit")
});

const seen = (
  other: { id: string; worktrees: number; path: string },
  relation: CheckoutRelation
): ProjectCardCheckout => ({
  repoId: other.id,
  name: "PwrGit",
  path: other.path,
  worktrees: other.worktrees,
  relation
});

// Design turn 4: each checkout's card offers consolidation in one direction,
// worded so neither needs a picker. The two cards of one pair must agree.
describe("consolidateOffer", () => {
  it("offers the same direction on both cards, and asks only when diverged", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<CheckoutRelation>("contains", "contained", "identical", "diverged", "unrelated"),
        checkout,
        checkout,
        (relation, a, b) => {
          fc.pre(a.id !== b.id);
          const onA = consolidateOffer(a, seen(b, relation), "darwin");
          const onB = consolidateOffer(b, seen(a, flipped[relation]), "darwin");
          if (relation === "unrelated") {
            expect(onA).toBeNull();
            expect(onB).toBeNull();
            return;
          }
          expect(onA?.keptId).toBe(onB?.keptId);
          if (relation === "diverged") {
            expect(onA).toEqual({ label: "Consolidate…", keptId: null });
            return;
          }
          // The keeper's card brings the other in; the other's names the keeper.
          const keeperCard = onA?.keptId === a.id ? onA : onB;
          const goingCard = onA?.keptId === a.id ? onB : onA;
          expect(keeperCard?.label).toBe("Bring it into this checkout…");
          expect(goingCard?.label).toMatch(/^Consolidate into .+…$/);
        }
      )
    );
  });
});

describe("remoteStateLabel", () => {
  it("never claims a mirror is in sync without a read that says so", () => {
    expect(
      remoteStateLabel({ name: "gitlab", fetchUrl: "x", role: "mirror", mirrorState: { kind: "unfetched" } })
    ).toBe("mirror");
    expect(remoteStateLabel({ name: "gitlab", fetchUrl: "x", role: "mirror" })).toBe("mirror");
    expect(
      remoteStateLabel({ name: "gitlab", fetchUrl: "x", role: "mirror", mirrorState: { kind: "in_sync" } })
    ).toBe("mirror · in sync");
    expect(remoteStateLabel({ name: "origin", fetchUrl: "x", role: "origin" })).toBe("origin");
  });
});

describe("splitCardPath", () => {
  it("rebuilds the path, and keeps the folder name whole", () => {
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[A-Za-z0-9._-]{1,8}$/), { minLength: 1, maxLength: 5 }),
        fc.constantFrom("/", "\\"),
        (segments, sep) => {
          const path = `${sep}${segments.join(sep)}`;
          const { head, tail } = splitCardPath(path);
          expect(head + tail).toBe(path);
          // A folder at the root keeps its separator: there is no head to cut.
          if (segments.length > 1) expect(tail).toBe(segments.at(-1));
        }
      )
    );
  });
});
