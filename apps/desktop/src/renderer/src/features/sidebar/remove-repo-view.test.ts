import { describe, expect, it } from "vitest";
import {
  removalStatus,
  type RemovalCheckout,
  type Repo,
  type RepoRemovalReview
} from "@pwrgit/shared";
import {
  checkoutFacts,
  commitAge,
  commitSpan,
  discardSummary,
  hiddenToast,
  lastCommitLabel,
  pushOffReason,
  removeButtonLabel,
  resultHeadline,
  statusLine,
  stepLabel
} from "./remove-repo-view";

const checkout = (over: Partial<RemovalCheckout> = {}): RemovalCheckout => ({
  worktreeId: "wt",
  branch: "feat/x",
  head: "abcdef1234",
  path: "/src/harbor-api-x",
  isPrimary: false,
  missing: false,
  locked: false,
  uncommitted: 0,
  untracked: 0,
  conflicted: 0,
  unpushed: 0,
  upstream: "origin/feat/x",
  inProgress: null,
  pushRemote: "origin",
  bytes: 1024 * 1024,
  bytesPartial: false,
  inspectError: null,
  committedAt: null,
  ...over
});

const primary = checkout({ worktreeId: "main", branch: "main", isPrimary: true, path: "/src/harbor-api" });

const review = (checkouts: RemovalCheckout[]): RepoRemovalReview => ({
  repoId: "r",
  profileId: "p",
  name: "harbor-api",
  path: "/src/harbor-api",
  remotes: [],
  checkouts,
  stashes: { count: 0, newestSubject: null, newestAt: null },
  branches: [],
  reviewedAt: ""
});

describe("remove-repo-view", () => {
  it("says what the review found, in one line", () => {
    expect(checkoutFacts(checkout())).toBe("Clean. Matches origin/feat/x.");
    expect(checkoutFacts(checkout({ upstream: null, unpushed: 2 }))).toBe("2 commits, never pushed");
    expect(checkoutFacts(checkout({ uncommitted: 1, untracked: 4 }))).toBe(
      "1 uncommitted file · 4 untracked files"
    );
    expect(checkoutFacts(checkout({ inProgress: "merge" }))).toBe(
      "A merge is in progress. Finish or abort the merge first."
    );
    expect(checkoutFacts(checkout({ missing: true }))).toContain("not mounted");
    expect(checkoutFacts(checkout({ missing: true, unpushed: 2 }))).toContain(
      "Its branch holds 2 commits on no remote."
    );
  });

  it("explains why Push first is missing", () => {
    expect(pushOffReason(checkout({ unpushed: 2 }))).toBeNull();
    expect(pushOffReason(checkout({ unpushed: 2, missing: true, pushRemote: null }))).toBeNull();
    expect(pushOffReason(checkout({ unpushed: 1, branch: "" }))).toBe(
      "Push first is off: a detached HEAD has no branch to push the 1 commit to."
    );
    expect(pushOffReason(checkout({ unpushed: 1, pushRemote: null }))).toBe(
      "Push first is off: this repository has no remote to push the 1 commit to."
    );
  });

  it("names the button for what it will do", () => {
    const clean = review([checkout(), primary]);
    expect(removeButtonLabel(clean, removalStatus(clean, { checkouts: {}, branches: {} }))).toBe(
      "Move 2 folders to Trash"
    );
    const kept = review([checkout({ uncommitted: 1 }), checkout({ worktreeId: "b" }), primary]);
    const status = removalStatus(kept, { checkouts: { wt: "keep" }, branches: {} });
    expect(removeButtonLabel(kept, status)).toBe("Remove 1 worktree");
    expect(statusLine(status)).toBe("1 safe");
    expect(
      statusLine(removalStatus(kept, { checkouts: {}, branches: {} }))
    ).toBe("1 needs a choice · 2 safe");
  });

  it("reports each outcome", () => {
    const r = review([checkout(), primary]);
    const step = { id: "wt", kind: "trash" as const, worktreeId: "wt", label: "feat/x", path: "/src/harbor-api-x", isPrimary: false };
    expect(stepLabel({ ...step, status: "pending" })).toBe("feat/x to the Trash");
    expect(
      resultHeadline(r, {
        outcome: "stopped",
        steps: [{ ...step, status: "failed" }, { ...step, id: "main", worktreeId: "main", isPrimary: true, status: "skipped" }]
      }).title
    ).toBe("Stopped: 1 folder could not be moved");
    expect(resultHeadline(r, { outcome: "partial", steps: [{ ...step, status: "done" }] })).toEqual({
      title: "Removed 1 worktree",
      message: "1 folder, 1 MB, is in the Trash. harbor-api stays in PwrGit."
    });
  });

  it("tells the hide toast how many worktrees went with it", () => {
    const repo: Repo = { id: "r", name: "harbor-api", path: "/x", profileId: "p", pinned: false, worktrees: [] };
    expect(hiddenToast(repo)).toEqual({
      title: "Hid harbor-api",
      message: "It stays on disk and out of this profile's sidebar, search, Fetch all and Try pull all."
    });
    const worktree = { repoId: "r", path: "/y", branch: "b", dirty: 0, ahead: 0, behind: 0, pinned: false, isPrimary: false } as Repo["worktrees"][number];
    expect(hiddenToast({ ...repo, worktrees: [worktree, { ...worktree, id: "2" }] }).message).toContain(
      "Its 2 worktrees are hidden with it."
    );
  });
});

describe("commit ages", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  it("tells this morning from last spring", () => {
    expect(commitAge(ago(20_000), now)).toBe("just now");
    expect(commitAge(ago(5 * 60_000), now)).toBe("5 minutes ago");
    expect(commitAge(ago(3 * HOUR), now)).toBe("3 hours ago");
    expect(commitAge(ago(1 * HOUR), now)).toBe("1 hour ago");
    expect(commitAge(ago(30 * HOUR), now)).toBe("yesterday");
    expect(commitAge(ago(4 * DAY), now)).toBe("4 days ago");
    expect(commitAge(ago(15 * DAY), now)).toBe("2 weeks ago");
    expect(commitAge(ago(95 * DAY), now)).toBe("3 months ago");
    expect(commitAge(ago(800 * DAY), now)).toBe("2 years ago");
    expect(commitAge(ago(362 * DAY), now)).toBe("11 months ago");
  });

  it("says nothing for an unknown or unreadable date, and never a future one", () => {
    expect(commitAge(null, now)).toBeNull();
    expect(commitAge("not a date", now)).toBeNull();
    expect(lastCommitLabel(null, now)).toBeNull();
    expect(commitAge(new Date(now + DAY).toISOString(), now)).toBe("just now");
  });

  it("spans the oldest and newest of a set, ignoring unknowns", () => {
    expect(lastCommitLabel(ago(95 * DAY), now)).toBe("last commit 3 months ago");
    expect(commitSpan([ago(150 * DAY), null, ago(3 * HOUR), ago(40 * DAY)], now)).toBe(
      "last commits 5 months ago to 3 hours ago"
    );
    expect(commitSpan([ago(95 * DAY), ago(96 * DAY)], now)).toBe("last commit 3 months ago");
    expect(commitSpan([null, null], now)).toBeNull();
  });
});

describe("discardSummary", () => {
  const zero = {
    uncommitted: 0,
    untracked: 0,
    conflicted: 0,
    commits: 0,
    stashes: 0,
    checkouts: 0,
    branches: 0,
    uninspected: 0,
    records: 0
  };

  it("says what goes in one sentence, however many branches it comes from", () => {
    expect(
      discardSummary({ ...zero, uncommitted: 6, untracked: 5, commits: 112, checkouts: 1, branches: 26 })
    ).toBe(
      "This discards 6 uncommitted files, 5 untracked files and 112 commits across 1 checkout and 26 branches. None of it is on a remote."
    );
    expect(discardSummary({ ...zero, commits: 2, checkouts: 1 })).toBe(
      "This discards 2 commits. None of it is on a remote."
    );
    expect(discardSummary({ ...zero, stashes: 1 })).toBe(
      "This discards 1 stash. None of it is on a remote."
    );
  });

  it("names a checkout Git could not inspect and a missing worktree's record, beside other losses", () => {
    expect(
      discardSummary({ ...zero, commits: 3, branches: 1, checkouts: 2, uninspected: 1, records: 1 })
    ).toBe(
      "This discards 3 commits, everything in 1 checkout Git could not inspect and the record of 1 missing worktree across 2 checkouts and 1 branch. None of it is on a remote."
    );
  });
});
