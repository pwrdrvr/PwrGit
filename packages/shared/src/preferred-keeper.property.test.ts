import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { preferredKeeper, type CheckoutRelation } from "./duplicate-checkouts";

/** The same pair read from the other checkout's side. */
const flipped: Record<CheckoutRelation, CheckoutRelation> = {
  contains: "contained",
  contained: "contains",
  identical: "identical",
  diverged: "diverged",
  unrelated: "unrelated"
};

const side = fc.record({
  id: fc.stringMatching(/^[a-f0-9]{1,6}$/),
  worktrees: fc.integer({ min: 1, max: 6 })
});

// Both checkouts draw a project card, and each card offers consolidation in
// one direction only (design turn 4). If the two cards disagree on which
// checkout stays, each one offers "Bring it into this checkout", and the
// reader is told the opposite thing depending on where they hovered.
describe("preferredKeeper", () => {
  it("names the same checkout from either side", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<CheckoutRelation>("contains", "contained", "identical", "diverged", "unrelated"),
        side,
        side,
        (relation, a, b) => {
          fc.pre(a.id !== b.id);
          expect(preferredKeeper(relation, a, b)).toBe(
            preferredKeeper(flipped[relation], b, a)
          );
        }
      )
    );
  });

  it("keeps the one whose default branch contains the other's, and asks when they diverged", () => {
    fc.assert(
      fc.property(side, side, (a, b) => {
        fc.pre(a.id !== b.id);
        expect(preferredKeeper("contains", a, b)).toBe(a.id);
        expect(preferredKeeper("contained", a, b)).toBe(b.id);
        expect(preferredKeeper("diverged", a, b)).toBeNull();
        expect(preferredKeeper("unrelated", a, b)).toBeNull();
        const identical = preferredKeeper("identical", a, b);
        if (a.worktrees !== b.worktrees) {
          expect(identical).toBe(a.worktrees > b.worktrees ? a.id : b.id);
        }
      })
    );
  });
});
