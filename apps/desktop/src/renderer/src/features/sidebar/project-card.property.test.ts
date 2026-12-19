import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { CheckoutRelation, ProjectCardCheckout } from "@pwrgit/shared";
import { placeViewportTooltip } from "../../lib/useViewportTooltip";
import {
  PROJECT_CARD_WIDTH,
  cardFitsBeside,
  consolidateOffer,
  remoteStateLabel,
  splitCardPath
} from "./project-card";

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

describe("the project card opens beside its trigger, never over it", () => {
  // A card the placement clamps back over its row swallows the row's clicks
  // (CI: pinned-repos.spec.ts could not press a pin under the card). The
  // guard and the real placement must agree: whenever the card may open, it
  // lands wholly to the right of the trigger.
  it("never opens where placement would cover the trigger", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1600 }),
        fc.integer({ min: 1, max: 900 }),
        fc.integer({ min: 0, max: 800 }),
        fc.integer({ min: 20, max: 40 }),
        fc.integer({ min: 320, max: 2400 }),
        fc.integer({ min: 300, max: 1400 }),
        fc.integer({ min: 60, max: 600 }),
        (left, width, top, height, viewportWidth, viewportHeight, cardHeight) => {
          const target = { left, right: left + width, top, bottom: top + height };
          if (!cardFitsBeside(target.right, viewportWidth)) return;
          const placed = placeViewportTooltip({
            target,
            tooltip: { width: PROJECT_CARD_WIDTH, height: cardHeight },
            viewport: { width: viewportWidth, height: viewportHeight },
            anchor: { x: target.right, y: target.top }
          });
          expect(placed.left).toBeGreaterThanOrEqual(target.right);
        }
      )
    );
  });

  it("opens wherever there is room beside the trigger", () => {
    expect(cardFitsBeside(560, 1360)).toBe(true);
    // pinned-repos' harness: the sidebar fills the window.
    expect(cardFitsBeside(430, 430)).toBe(false);
  });
});
