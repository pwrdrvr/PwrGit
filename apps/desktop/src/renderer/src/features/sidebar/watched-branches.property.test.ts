import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LocalBranchSummary, RemoteBranchSummary } from "@pwrgit/shared";
import {
  applyWatchOverrides,
  indexWatchedLocals,
  parseUpstream,
  remoteBranchWatch,
  watchedMatches,
  watchedRefName,
  watchKey,
  type WatchedBranch
} from "./watched-branches";

// Ref-name-ish segments. Remote names may carry a slash ("my/fork"), which is
// what makes splitting an upstream ambiguous in the first place.
const segment = fc.constantFrom("origin", "my", "fork", "up", "main", "dev", "feature", "x", "a.b");
const path = (max: number) =>
  fc.array(segment, { minLength: 1, maxLength: max }).map((parts) => parts.join("/"));
const remoteName = path(2);
const branchName = path(3);
const watched: fc.Arbitrary<WatchedBranch> = fc.record({ remote: remoteName, branch: branchName });

/** Oracle: every way to read `upstream` as `<configured remote>/<branch>`,
 *  then the longest remote — the reading Git itself takes for refspecs. */
function oracleParse(upstream: string, remotes: readonly string[]): WatchedBranch | null {
  const readings: WatchedBranch[] = [];
  const parts = upstream.split("/");
  for (let cut = 1; cut < parts.length; cut += 1) {
    const remote = parts.slice(0, cut).join("/");
    const branch = parts.slice(cut).join("/");
    if (remotes.includes(remote) && branch !== "") readings.push({ remote, branch });
  }
  readings.sort((a, b) => b.remote.length - a.remote.length);
  return readings[0] ?? null;
}

const local = (name: string, upstream?: string): LocalBranchSummary =>
  ({
    name,
    fullName: `refs/heads/${name}`,
    head: "a".repeat(40),
    ahead: 0,
    behind: 0,
    tracking: upstream === undefined ? "unpublished" : "tracking",
    checkedOutWorktreeIds: [],
    ...(upstream === undefined ? {} : { upstream })
  }) as LocalBranchSummary;

describe("parseUpstream", () => {
  it("agrees with the every-reading oracle, slash remotes included", () => {
    fc.assert(
      fc.property(
        path(5),
        fc.array(remoteName, { maxLength: 3 }),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.boolean(),
        (upstream, others, takePrefix, reverse) => {
          // Nested remotes are the hard case, so configure some of the
          // upstream's own prefixes ("my", "my/fork") beside unrelated names.
          const parts = upstream.split("/");
          const prefixes = parts
            .map((_, cut) => parts.slice(0, cut + 1).join("/"))
            .filter((_, cut) => takePrefix[cut] === true);
          const remotes = [...prefixes, ...others];
          if (reverse) remotes.reverse();
          expect(parseUpstream(upstream, remotes)).toEqual(oracleParse(upstream, remotes));
        }
      )
    );
  });

  it("round-trips a watched branch whose remote is configured", () => {
    fc.assert(
      fc.property(watched, fc.array(remoteName, { maxLength: 3 }), (w, others) => {
        // Only remotes that are not longer prefixes of the ref can stand
        // beside it without changing the reading.
        const remotes = [w.remote, ...others.filter((r) => !watchedRefName(w).startsWith(`${r}/`) || r.length <= w.remote.length)];
        expect(parseUpstream(watchedRefName(w), remotes)).toEqual(w);
      })
    );
  });

  it("prefers my/fork over my for my/fork/x", () => {
    expect(parseUpstream("my/fork/x", ["my", "my/fork"])).toEqual({ remote: "my/fork", branch: "x" });
    expect(parseUpstream("my/fork/x", ["my"])).toEqual({ remote: "my", branch: "fork/x" });
    expect(parseUpstream("origin/", ["origin"])).toBeNull();
  });
});

describe("watchKey", () => {
  it("never gives two different pairs one key", () => {
    fc.assert(
      fc.property(watched, watched, (a, b) => {
        const same = a.remote === b.remote && a.branch === b.branch;
        expect(watchKey(a.remote, a.branch) === watchKey(b.remote, b.branch)).toBe(same);
      })
    );
  });
});

describe("remoteBranchWatch", () => {
  it("recovers the pair a remote-tracking summary was made from", () => {
    fc.assert(
      fc.property(watched, (w) => {
        const summary = {
          name: w.branch,
          qualifiedName: watchedRefName(w),
          fullName: `refs/remotes/${watchedRefName(w)}`,
          head: "b".repeat(40)
        } as RemoteBranchSummary;
        expect(remoteBranchWatch(summary)).toEqual(w);
      })
    );
  });

  it("refuses a summary whose qualified name does not end in its name", () => {
    const odd = { name: "dev", qualifiedName: "origin/main", fullName: "", head: "" } as RemoteBranchSummary;
    expect(remoteBranchWatch(odd)).toBeNull();
    expect(remoteBranchWatch({ ...odd, qualifiedName: "/dev" })).toBeNull();
  });
});

describe("applyWatchOverrides", () => {
  // Model: the watched set is main's set, then each pending toggle sets or
  // clears its key; the output is that set, sorted, with no duplicates.
  it("is main's set with each pending toggle applied", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(watched, { selector: (w) => watchKey(w.remote, w.branch), maxLength: 6 }),
        // A toggle names either a listed row (by index) or a fresh branch:
        // re-watching a listed one is the case that could duplicate it.
        fc.array(fc.tuple(fc.oneof(fc.nat(), watched), fc.boolean()), { maxLength: 6 }),
        (rows, toggles) => {
          const overrides = new Map<string, { watched: WatchedBranch; on: boolean }>();
          for (const [pick, on] of toggles) {
            const w = typeof pick === "number" ? rows[pick % Math.max(rows.length, 1)] : pick;
            if (w !== undefined) overrides.set(watchKey(w.remote, w.branch), { watched: w, on });
          }

          const model = new Set(rows.map((w) => watchKey(w.remote, w.branch)));
          for (const [key, { on }] of overrides) {
            if (on) model.add(key);
            else model.delete(key);
          }

          const out = applyWatchOverrides(rows, overrides);
          const keys = out.map((w) => watchKey(w.remote, w.branch));
          expect(new Set(keys)).toEqual(model);
          expect(keys.length).toBe(model.size);
          const sorted = [...out].sort(
            (a, b) => a.remote.localeCompare(b.remote) || a.branch.localeCompare(b.branch)
          );
          expect(out).toEqual(sorted);
        }
      )
    );
  });
});

describe("indexWatchedLocals", () => {
  const localForWatched = (locals: LocalBranchSummary[], watched: WatchedBranch, remotes: string[]) =>
    indexWatchedLocals(locals, remotes)(watched).local;
  it("looks up watched branches without rescanning local upstreams", () => {
    let reads = 0;
    const branches = Array.from({ length: 100 }, (_, n) => ({
      ...local(String(n)), get upstream() { reads++; return "origin/" + n; }
    }));
    const lookup = indexWatchedLocals(branches, ["origin"]);
    const before = reads;
    for (let n = 0; n < 100; n++) {
      expect(lookup({ remote: "origin", branch: String(n) }).local).toBe(branches[n]);
    }
    expect(reads).toBe(before);
  });
  it("prefers the local branch whose upstream it is over a same-named one", () => {
    fc.assert(
      fc.property(watched, fc.string({ minLength: 1, maxLength: 6 }), (w, other) => {
        const remotes = [w.remote];
        const sameName = local(w.branch);
        const tracker = local(`${other}-${w.branch}`, watchedRefName(w));
        for (const locals of [[sameName, tracker], [tracker, sameName]]) {
          expect(localForWatched(locals, w, remotes)).toBe(tracker);
        }
      })
    );
  });

  it("falls back to a same-named branch only when it tracks nothing", () => {
    const w = { remote: "origin", branch: "dev" };
    expect(localForWatched([local("dev")], w, ["origin", "upstream"])?.name).toBe("dev");
    expect(localForWatched([local("dev", "upstream/dev")], w, ["origin", "upstream"])).toBeUndefined();
    expect(localForWatched([local("dev", "my/fork/dev")], { remote: "my/fork", branch: "dev" }, ["my", "my/fork"])?.name).toBe("dev");
  });
});

describe("watchedMatches", () => {
  it("matches any case-folded substring of remote/branch, and everything on blank", () => {
    fc.assert(
      fc.property(watched, fc.nat(), fc.nat(), (w, i, j) => {
        const ref = watchedRefName(w);
        const start = i % ref.length;
        const needle = ref.slice(start, start + 1 + (j % (ref.length - start)));
        expect(watchedMatches(w, needle.toUpperCase())).toBe(true);
        expect(watchedMatches(w, "  ")).toBe(true);
      })
    );
    expect(watchedMatches({ remote: "origin", branch: "dev" }, "main")).toBe(false);
  });
});
