import { resolve } from "node:path";
import { ok, RECENT_MS } from "@pwrgit/shared";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { reviewedCoversTargetedPlan } from "./auto-fetch-coordinator";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { emitEvent } from "../ipc";
import { buttonSelection, registerBranchTracking, type BranchSelection } from "./sync-selection";
import { planTargetedRemoteRefs, planTargetedReviewedFetch } from "./bulk-targeted-fetch";
import type { BulkSyncSnapshot } from "./bulk-sync-preflight";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));

it("scopes explicit choices, visits, own commits and cached merge heads to the repository and profile", async () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`
      INSERT INTO profiles (id, name, email) VALUES ('p','One','a@test.invalid'), ('q','Two','b@test.invalid');
      INSERT INTO repos (id, profile_id, name, path) VALUES ('a','p','app','/a'), ('b','q','app','/b');
      INSERT INTO worktrees (id, repo_id, branch, path) VALUES ('1','a','one','/one'),('2','a','two','/two'),
        ('3','a','three','/three'), ('4','b','four','/four');
      INSERT INTO branch_pr (repo_id, branch, state, head_oid) VALUES ('a','one','merged','abc');
      INSERT INTO worktree_state(worktree_id,branch,last_authored_at) VALUES ('2','two','${new Date().toISOString()}');
      INSERT INTO tracked_branches VALUES ('b','origin','other');
    `);
    const now = Date.now();
    db.prepare("INSERT INTO app_meta(key,value) VALUES (?,?)").run("profile:p:navigation",
      JSON.stringify({ visits: { "1": now, "3": now - RECENT_MS - 1, "4": now } }));
    const bus = new CommandBus();
    registerBranchTracking(bus, db);
    bus.register("repo:remotes", () => ok([{ name: "origin", fetchUrl: "/local", pushUrl: "/local" }]));
    const add = { repoId: "a", remote: "origin", branch: "Release/next", tracked: true };
    for (const branch of ["", "a\nb", "invalid..branch", "bad:dest", "a/.bad", "x.lock/sub", "*"]) {
      expect((await bus.dispatch("repo:setBranchTracking", { ...add, branch })).ok).toBe(false);
    }
    expect((await bus.dispatch("repo:setBranchTracking", { ...add, remote: "missing" })).ok).toBe(false);
    expect(await bus.dispatch("repo:setBranchTracking", add)).toEqual(ok({ changed: true }));
    expect(await bus.dispatch("repo:setBranchTracking", add)).toEqual(ok({ changed: false }));
    expect(await bus.dispatch("repo:trackedBranches", { repoId: "a", query: "release" }))
      .toEqual(ok([{ remote: "origin", branch: "Release/next" }]));
    expect(await bus.dispatch("repo:trackedBranches", { repoId: "a", query: "other" })).toEqual(ok([]));
    expect(emitEvent).toHaveBeenCalledWith("repo:trackedBranchesChanged", { profileId: "p", repoId: "a" });
    const plan = buttonSelection(db, "p", "a", "/one").selection!;
    expect(plan.tracked).toEqual([{ remote: "origin", branch: "Release/next" }]);
    expect(plan.activity.get(resolve("/one"))).toEqual({ at: now, mergedHead: "abc" });
    expect([...plan.activity.keys()].sort()).toEqual([resolve("/one"), resolve("/two")].sort());
    expect(buttonSelection(db, "q", "a", "/one").selection?.tracked).toEqual([]);
    expect(await bus.dispatch("repo:setBranchTracking", { ...add, tracked: false })).toEqual(ok({ changed: true }));
    expect(buttonSelection(db, "p", "a", "/one").selection?.tracked).toEqual([]);
    // A second click can arrive while the first is validating the remote.
    const changes = await Promise.all([
      bus.dispatch("repo:setBranchTracking", add),
      bus.dispatch("repo:setBranchTracking", { ...add, tracked: false })
    ]);
    expect(changes.every(row => row.ok)).toBe(true);
    expect(await bus.dispatch("repo:trackedBranches", { repoId: "a" })).toEqual(ok([]));
    db.exec("DELETE FROM repos WHERE id = 'b'");
    expect(db.prepare("SELECT count(*) AS n FROM tracked_branches").get()).toEqual({ n: 0 });
  } finally { db.close(); }
});

it("chooses the 20 most recently active distinct eligible upstreams plus all explicit choices", () => {
  const remote = (name: string) => ({ name, skipFetchAll: false, configError: false, standardMapping: true,
    noTags: false, fetchUrl: "/remote", pushUrls: [] });
  fc.assert(fc.property(fc.array(fc.record({
    age: fc.integer({ min: 1, max: 500 }), state: fc.constantFrom("live", "live", "idle", "merged", "reused"),
    tracked: fc.boolean()
  }), { minLength: 30, maxLength: 100 }), rows => {
    const snapshot: BulkSyncSnapshot = { path: "/repo", remotes: [remote("origin"), remote("upstream")],
      refs: new Map(), checkouts: new Map(), checkoutDependent: false, configuration: "[]" };
    const selection: BranchSelection = { tracked: [{ remote: "origin", branch: "offline" }], activity: new Map() };
    const inputs = rows.map((row, i) => ({ ...row, path: "/wt-" + i, branch: "b-" + i }));
    for (const row of inputs) {
      const { path, branch, state } = row;
      if (row.tracked) selection.tracked.push({ remote: "origin", branch });
      if (state !== "idle") selection.activity.set(path, { at: 501 - row.age,
        mergedHead: state === "merged" ? "tip" : state === "reused" ? "old" : null });
      snapshot.checkouts.set(path, { name: "refs/heads/local-" + branch, oid: "tip", path, remote: "origin",
        upstream: "refs/remotes/origin/" + branch, remoteRef: "refs/heads/" + branch, track: "", symbolic: "" });
    }
    const plans = planTargetedRemoteRefs(snapshot, { selection });
    const actual = plans.get("origin");
    const recent = inputs.filter(row => !row.tracked && row.state !== "idle" && row.state !== "merged")
      .sort((a,b) => a.age - b.age || a.path.localeCompare(b.path)).slice(0, 20);
    const expected = [...selection.tracked, ...recent].map(row => "refs/heads/" + row.branch);
    expect(actual?.kind === "targeted" && actual.refs.map(ref => ref.source).sort()).toEqual(expected.sort());
    expect(plans.get("upstream")?.kind).toBe("skip");
    const pull = planTargetedRemoteRefs(snapshot, {
      selection, required: { remote: "origin", source: "refs/heads/current" }
    }).get("origin");
    const expectedPull = ["refs/heads/current", ...[...selection.tracked, ...recent.slice(0, 19)]
      .map(row => "refs/heads/" + row.branch)].sort();
    expect(pull?.kind === "targeted" && pull.refs.map(ref => ref.source).sort()).toEqual(expectedPull);
  }), { numRuns: 70 });
});

it("a watch alone cannot enroll an idle checkout in fork sync or pull another idle checkout sharing an active upstream", () => {
  const remotes = ["origin", "upstream"].map(name => ({
    name, skipFetchAll: false, configError: false, standardMapping: true, noTags: true,
    fetchUrl: "/" + name, pushUrls: []
  }));
  const snapshot: BulkSyncSnapshot = {
    path: "/repo", remotes, refs: new Map(), checkouts: new Map(), checkoutDependent: false, configuration: "[]"
  };
  for (const path of ["/watched", "/other", "/live"]) {
    const branch = path === "/watched" ? "main" : "topic";
    snapshot.checkouts.set(path, {
      path, oid: "a", name: "refs/heads" + path, remote: "origin", remoteRef: "refs/heads/" + branch,
      upstream: "refs/remotes/origin/" + branch, track: "", symbolic: ""
    });
  }
  const selectedPaths = new Set<string>();
  const watchOnlyPaths = new Set<string>();
  const plans = planTargetedRemoteRefs(snapshot, {
    selectedPaths, watchOnlyPaths,
    selection: {
      tracked: [{ remote: "origin", branch: "main" }],
      activity: new Map([["/live", { at: 1, mergedHead: null }]])
    },
    forkSync: { mode: "sync", parent: null, hosts: {}, remoteIdentities: [], forkSyncPrefs: new Map() }
  });
  expect(selectedPaths).toEqual(new Set(["/live", "/watched"]));
  expect(watchOnlyPaths).toEqual(new Set(["/watched"]));
  expect(plans.get("upstream")?.kind).toBe("skip");
});

it("requires the same source when reusing a fetch after a custom mapping change", () => {
  const destination = "refs/remotes/team/stable";
  const ref = (branch: string) => ({ source: "refs/heads/" + branch, destination });
  for (const review of [
    planTargetedReviewedFetch([ref("release")], []),
    planTargetedReviewedFetch([ref("release")], [], new Map()),
    planTargetedReviewedFetch([ref("release")], [{ name: destination, symbolic: true, oid: "" }])
  ]) {
    expect(reviewedCoversTargetedPlan(review, { kind: "targeted", refs: [ref("release")] })).toBe(true);
    expect(reviewedCoversTargetedPlan(review, { kind: "targeted", refs: [ref("next")] })).toBe(false);
  }
});

it("invalidates repository membership only on the first watch and last removal", async () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`
      INSERT INTO profiles (id, name, email) VALUES ('p','One','a@test.invalid'), ('q','Two','b@test.invalid');
      INSERT INTO repos (id, profile_id, name, path) VALUES ('a','p','app','/a'), ('b','q','app','/b');
      INSERT INTO tracked_branches VALUES ('b','origin','other');
    `);
    const bus = new CommandBus();
    registerBranchTracking(bus, db);
    bus.register("repo:remotes", () => ok([{ name: "origin", fetchUrl: "/local", pushUrl: "/local" }]));
    vi.mocked(emitEvent).mockClear();
    const count = 10;
    for (const tracked of [true, false]) {
      for (let i = 0; i < count; i++) {
        expect(await bus.dispatch("repo:setBranchTracking", {
          repoId: "a", remote: "origin", branch: "topic-" + i, tracked
        })).toEqual(ok({ changed: true }));
      }
    }
    const calls = vi.mocked(emitEvent).mock.calls;
    expect(calls.filter(([name]) => name === "repo:trackedBranchesChanged")).toHaveLength(2 * count);
    expect(calls.filter(([name]) => name === "repo:changed")).toHaveLength(2);
  } finally { db.close(); }
});
