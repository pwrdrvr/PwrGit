import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  branchChoices,
  checkoutChoices,
  checkoutVerdict,
  confirmNameMatches,
  decideAll,
  removalStatus,
  type RemovalBranch,
  type RemovalCheckout,
  type RemovalChoice,
  type RemovalDecisions,
  type RepoRemovalReview
} from "./repo-removal";

// The Remove repository dialog's rules, for any review. Each property is the
// rule a user ran into: a gate they could not pass with the name they were
// shown, a review of 27 branches that took 27 clicks, and a warning that grew
// with every branch.

const count = fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 40 }));

const checkoutArb = (id: string, isPrimary: boolean): fc.Arbitrary<RemovalCheckout> =>
  fc.record({
    worktreeId: fc.constant(id),
    branch: fc.oneof(fc.constant(""), fc.constant(`feat/${id}`)),
    head: fc.constant("abcdef1234567"),
    path: fc.constant(`/src/r-${id}`),
    isPrimary: fc.constant(isPrimary),
    missing: isPrimary ? fc.constant(false) : fc.boolean(),
    locked: fc.boolean(),
    uncommitted: count,
    untracked: count,
    conflicted: count,
    unpushed: count,
    upstream: fc.constantFrom(null, `origin/feat/${id}`),
    inProgress: fc.constantFrom(null, null, null, "rebase" as const),
    pushRemote: fc.constantFrom(null, "origin"),
    bytes: fc.constantFrom(null, 10, 1000),
    bytesPartial: fc.boolean(),
    inspectError: fc.constantFrom(null, null, null, "boom"),
    committedAt: fc.constantFrom(null, "2026-08-01T00:00:00Z")
  });

const branchArb = (name: string): fc.Arbitrary<RemovalBranch> =>
  fc.record({
    name: fc.constant(name),
    unpushed: fc.integer({ min: 1, max: 30 }),
    pushRemote: fc.constantFrom(null, "origin"),
    committedAt: fc.constantFrom(null, "2026-08-01T00:00:00Z")
  });

const reviewArb: fc.Arbitrary<RepoRemovalReview> = fc
  .record({
    linked: fc.integer({ min: 0, max: 6 }),
    branches: fc.integer({ min: 0, max: 30 }),
    stashes: fc.integer({ min: 0, max: 3 })
  })
  .chain(({ linked, branches, stashes }) =>
    fc.record({
      checkouts: fc.tuple(
        ...Array.from({ length: linked }, (_, i) => checkoutArb(`wt${i}`, false)),
        checkoutArb("main", true)
      ),
      branches: fc.tuple(...Array.from({ length: branches }, (_, i) => branchArb(`loose/${i}`))),
      stashes: fc.constant(stashes)
    })
  )
  .map(({ checkouts, branches, stashes }) => ({
    repoId: "r",
    profileId: "p",
    name: "PwrAgent",
    path: "/src/r",
    remotes: [],
    checkouts,
    stashes: {
      count: stashes,
      newestSubject: stashes > 0 ? "wip" : null,
      newestAt: null
    },
    branches,
    reviewedAt: "2026-12-01T00:00:00Z"
  }));

const choiceArb = fc.constantFrom<RemovalChoice>("push", "keep", "discard");
/** Answers a user might already have given before reaching for a bulk one. */
const decisionsFor = (review: RepoRemovalReview): fc.Arbitrary<RemovalDecisions> =>
  fc
    .record({
      checkouts: fc.tuple(...review.checkouts.map(() => fc.option(choiceArb))).map((answers) =>
        Object.fromEntries(
          review.checkouts.flatMap((c, i) => (answers[i] == null ? [] : [[c.worktreeId, answers[i]]]))
        )
      ),
      branches: fc.tuple(...review.branches.map(() => fc.option(choiceArb))).map((answers) =>
        Object.fromEntries(
          review.branches.flatMap((b, i) => (answers[i] == null ? [] : [[b.name, answers[i]]]))
        )
      ),
      stashes: fc.option(choiceArb, { nil: undefined })
    })
    .map(({ stashes, ...rest }) => (stashes === undefined ? rest : { ...rest, stashes }));

/** Flip the case of some letters and pad with spaces, as a person might type. */
const retyped = (name: string): fc.Arbitrary<string> =>
  fc
    .tuple(
      fc.array(fc.boolean(), { minLength: name.length, maxLength: name.length }),
      fc.constantFrom("", " ", "  "),
      fc.constantFrom("", " ", "\t")
    )
    .map(([flips, before, after]) =>
      before +
      [...name].map((ch, i) => (flips[i] ? ch.toUpperCase() : ch.toLowerCase())).join("") +
      after
    );

describe("the name gate", () => {
  it("accepts the name however it is capitalised, as the label (in uppercase) shows it", () => {
    fc.assert(
      fc.property(
        fc
          .constantFrom("PwrAgent", "harbor-api", "t3code", "docs.pwrgit.com")
          .chain((name) => fc.tuple(fc.constant(name), retyped(name))),
        ([name, typed]) => {
          expect(confirmNameMatches(typed, name)).toBe(true);
        }
      )
    );
    expect(confirmNameMatches("PWRAGENT", "PwrAgent")).toBe(true);
    expect(confirmNameMatches("pwragent", "PwrAgent")).toBe(true);
  });

  it("matches a name stored decomposed (as macOS can) against the composed text a keyboard types", () => {
    const decomposed = "Cafe\u0301-api";
    expect(confirmNameMatches("caf\u00e9-api", decomposed)).toBe(true);
    expect(confirmNameMatches("CAFE\u0301-API", "Caf\u00e9-api")).toBe(true);
  });

  it("does not fold by the host locale", () => {
    // Under a Turkish locale toLocaleLowerCase turns "I" into a dotless i;
    // the gate must not, or typing "inbox" for "Inbox" would never pass.
    const original = String.prototype.toLocaleLowerCase;
    String.prototype.toLocaleLowerCase = function (this: string) {
      return original.call(this, "tr");
    };
    try {
      expect(confirmNameMatches("inbox", "Inbox")).toBe(true);
    } finally {
      String.prototype.toLocaleLowerCase = original;
    }
  });

  it("refuses anything that is not the name, and an empty or missing answer", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), (typed) => {
        fc.pre(typed.trim().toLowerCase() !== "pwragent");
        expect(confirmNameMatches(typed, "PwrAgent")).toBe(false);
      })
    );
    expect(confirmNameMatches(undefined, "PwrAgent")).toBe(false);
    expect(confirmNameMatches("PwrAgen", "PwrAgent")).toBe(false);
    expect(confirmNameMatches("PwrAgentt", "PwrAgent")).toBe(false);
  });
});

describe("Discard all / Keep all, for any review and any earlier answers", () => {
  it("Discard all leaves nothing undecided, so only a blocked checkout still holds the button", () => {
    fc.assert(
      fc.property(
        reviewArb.chain((r) => fc.tuple(fc.constant(r), decisionsFor(r))),
        ([review, earlier]) => {
          const decided = decideAll(review, "discard", earlier);
          const status = removalStatus(review, decided);
          expect(status.undecided).toBe(0);
          expect(status.pushWorktreeIds).toEqual([]);
          expect(status.pushBranches).toEqual([]);
          if (status.blocked === 0 && (status.removePrimary || status.removeWorktreeIds.length > 0)) {
            expect(status.ready).toBe(true);
          }
          // With nothing blocked, Discard all is the whole answer: the
          // repository goes, and the name gate is all that is left.
          if (review.checkouts.every((c) => checkoutVerdict(c) !== "blocked")) {
            expect(status.partial).toBe(false);
            expect(status.ready).toBe(true);
            expect(status.removePrimary).toBe(true);
          }
        }
      )
    );
  });

  it("only ever sets an answer an item is offered, and keeps every other earlier answer", () => {
    fc.assert(
      fc.property(
        reviewArb.chain((r) => fc.tuple(fc.constant(r), decisionsFor(r), fc.constantFrom("keep" as const, "discard" as const))),
        ([review, earlier, choice]) => {
          const decided = decideAll(review, choice, earlier);
          for (const c of review.checkouts) {
            if (checkoutChoices(c).includes(choice)) {
              expect(decided.checkouts[c.worktreeId]).toBe(choice);
            } else {
              expect(decided.checkouts[c.worktreeId]).toBe(earlier.checkouts[c.worktreeId]);
            }
          }
          for (const b of review.branches) {
            expect(branchChoices(b)).toContain(choice);
            expect(decided.branches[b.name]).toBe(choice);
          }
          expect(decided.stashes).toBe(review.stashes.count > 0 ? choice : earlier.stashes);
        }
      )
    );
  });

  it("Keep all keeps the main checkout whenever anything was at risk", () => {
    fc.assert(
      fc.property(reviewArb, (review) => {
        const status = removalStatus(review, decideAll(review, "keep"));
        const anyAtRisk =
          review.checkouts.some((c) => checkoutVerdict(c) !== "safe") ||
          review.branches.length > 0 ||
          review.stashes.count > 0;
        expect(status.partial).toBe(anyAtRisk);
        expect(status.needsName).toBe(false);
        expect(status.discards).toEqual([]);
      })
    );
  });
});

describe("the discard totals", () => {
  it("add up exactly what the per-item list names, item for item", () => {
    fc.assert(
      fc.property(
        reviewArb.chain((r) => fc.tuple(fc.constant(r), decisionsFor(r))),
        ([review, decisions]) => {
          const status = removalStatus(review, decisions);
          const t = status.discardTotals;
          // One list entry per checkout, branch, and the stashes together.
          expect(status.discards.length).toBe(t.checkouts + t.branches + (t.stashes > 0 ? 1 : 0));

          // An oracle: the same sum, from the answers alone.
          const discarded = review.checkouts.filter((c) => {
            const answer = decisions.checkouts[c.worktreeId];
            if (answer !== "discard" || !checkoutChoices(c).includes("discard")) return false;
            return c.isPrimary ? status.removePrimary : true;
          });
          const branchLoss = status.removePrimary
            ? review.branches.filter((b) => decisions.branches[b.name] === "discard")
            : [];
          expect(t.checkouts).toBe(discarded.length);
          expect(t.branches).toBe(branchLoss.length);
          expect(t.commits).toBe(
            discarded.reduce((n, c) => n + c.unpushed, 0) +
              branchLoss.reduce((n, b) => n + b.unpushed, 0)
          );
          const present = discarded.filter((c) => !c.missing);
          expect(t.uncommitted).toBe(present.reduce((n, c) => n + c.uncommitted, 0));
          expect(t.untracked).toBe(present.reduce((n, c) => n + c.untracked, 0));
          expect(t.conflicted).toBe(present.reduce((n, c) => n + c.conflicted, 0));
          expect(t.stashes).toBe(
            status.removePrimary && decisions.stashes === "discard" ? review.stashes.count : 0
          );
          // Losses no count can show are still named.
          expect(t.uninspected).toBe(present.filter((c) => c.inspectError !== null).length);
          expect(t.records).toBe(discarded.filter((c) => c.missing && c.unpushed === 0).length);
        }
      )
    );
  });
});
