import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { BranchRef, PrSummary, Worktree, WorktreeState } from "@pwrgit/shared";
import { checkoutNotice, defaultTrackingRef } from "./checkout-notice";

const HEAD = "a".repeat(40);
const merged: PrSummary = {
  number: 141, url: "https://example.test/141", title: "Work", state: "merged",
  isDraft: false, forge: "github", headOid: HEAD
};
const row: Worktree = {
  id: "w", repoId: "r", branch: "feature", path: "/example/widgets", dirty: 0,
  ahead: 0, behind: 0, behindDefault: 0, defaultBranch: "main",
  mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: false,
  head: HEAD, tracking: "up_to_date", pinned: false, isPrimary: true
};
const snapshot: WorktreeState = {
  worktreeId: "w", branch: "feature", head: HEAD, hasUpstream: true,
  ahead: 0, behind: 0, dirty: 0, behindDefault: 0, defaultBranch: "main",
  mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: false,
  updatedAt: "2026-01-01T00:00:00.000Z"
};

const branch = fc.constantFrom("main", "feature", "fix/x", "detached@abcdef0", "");
const defaultBranch = fc.constantFrom("main", "trunk", "");
const upstream = fc.constantFrom("live", "gone", "none");
const pr = fc.constantFrom<PrSummary | undefined>(
  undefined, merged, { ...merged, state: "open" }, { ...merged, headOid: "b".repeat(40) }
);

/** One checkout as Git has it, told through the row or the live snapshot. */
const checkout = fc.record({ branch, defaultBranch, upstream, pr, missing: fc.boolean(), primary: fc.boolean() });
type Checkout = typeof checkout extends fc.Arbitrary<infer T> ? T : never;

const asRow = (c: Checkout): Worktree => {
  const { pr: _pr, ...rest } = row;
  return {
    ...rest, branch: c.branch, defaultBranch: c.defaultBranch, isPrimary: c.primary,
    isDefaultBranch: c.branch === c.defaultBranch, missing: c.missing,
    tracking: c.upstream === "gone" ? "upstream_missing" : c.upstream === "none" ? "unpublished" : "up_to_date",
    ...(c.pr === undefined ? {} : { pr: c.pr })
  };
};
const asState = (c: Checkout, worktreeId = "w"): WorktreeState => ({
  ...snapshot, worktreeId, branch: c.branch, defaultBranch: c.defaultBranch,
  isDefaultBranch: c.branch === c.defaultBranch, missing: c.missing,
  hasUpstream: c.upstream !== "none", upstreamGone: c.upstream === "gone"
});

describe("checkoutNotice", () => {
  it("shows exactly for a present primary checkout on a named branch other than the default", () => {
    fc.assert(fc.property(checkout, (c) => {
      const named = c.branch !== "" && !c.branch.startsWith("detached@");
      const expected = c.primary && !c.missing && named &&
        c.defaultBranch !== "" && c.branch !== c.defaultBranch;
      const notice = checkoutNotice(asState(c), asRow(c));
      expect(notice !== null).toBe(expected);
      if (notice === null) return;
      // The button must never offer the branch the checkout is already on.
      expect(notice.defaultBranch).not.toBe(notice.branch);
      expect(notice.kind === "gone").toBe(c.upstream === "gone");
      if (notice.pr !== undefined) expect(notice.pr.state).toBe("merged");
    }));
  });

  it("the indexed row and the live snapshot of one checkout agree", () => {
    fc.assert(fc.property(checkout, (c) => {
      expect(checkoutNotice(null, asRow(c))).toEqual(checkoutNotice(asState(c), asRow(c)));
    }));
  });

  it("another worktree's snapshot changes nothing", () => {
    fc.assert(fc.property(checkout, checkout, (c, other) => {
      expect(checkoutNotice(asState(other, "elsewhere"), asRow(c))).toEqual(checkoutNotice(null, asRow(c)));
    }));
  });

  it("does not credit the row's change request to a branch the snapshot has moved to", () => {
    const notice = checkoutNotice(
      { ...snapshot, branch: "newer", upstreamGone: true },
      { ...row, tracking: "upstream_missing", pr: merged }
    );
    expect(notice).toEqual({ kind: "gone", branch: "newer", defaultBranch: "main" });
  });

  it("names the merged change request behind a deleted upstream", () => {
    expect(checkoutNotice({ ...snapshot, upstreamGone: true }, { ...row, pr: merged }))
      .toEqual({ kind: "gone", branch: "feature", defaultBranch: "main", pr: merged });
  });
});

describe("defaultTrackingRef", () => {
  const local = (name: string): BranchRef => ({ name, isRemote: false, isCurrent: false });
  const copy = (remote: string, name: string): BranchRef => ({
    name: `${remote}/${name}`, isRemote: true, isCurrent: false, remote, remoteBranch: name
  });
  const refs = fc.uniqueArray(
    fc.oneof(
      fc.constantFrom("main", "feature").map(local),
      fc.tuple(fc.constantFrom("origin", "upstream", "team/fork"), fc.constantFrom("main", "feature", "team/main"))
        .map(([remote, name]) => copy(remote, name))
    ),
    { selector: (ref) => ref.name }
  );

  it("names one remote copy exactly when there is no local branch, origin's first", () => {
    fc.assert(fc.property(refs, (branches) => {
      const names = branches.map((b) => b.name);
      const copies = ["origin/main", "upstream/main", "team/fork/main"].filter((name) => names.includes(name));
      const ref = defaultTrackingRef(branches, "main");
      if (names.includes("main") || copies.length === 0) expect(ref).toBeUndefined();
      else if (copies.includes("origin/main")) expect(ref).toBe("refs/remotes/origin/main");
      else expect(copies.map((name) => `refs/remotes/${name}`)).toContain(ref);
    }));
  });
});
