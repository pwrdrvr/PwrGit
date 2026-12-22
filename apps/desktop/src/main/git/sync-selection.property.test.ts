import { resolve } from "node:path";
import { ok, RECENT_MS } from "@pwrgit/shared";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { reviewedCoversTargetedPlan } from "./auto-fetch-coordinator";
import { CommandBus } from "../command-bus";
import { openDatabase } from "../persistence/db";
import { emitEvent } from "../ipc";
import {
  MAX_AUTHORED_BRANCHES_PER_REPO,
  buttonSelection,
  loadBranchSelections,
  registerBranchTracking,
  resolveAuthoredPrBranches,
  type BranchSelection
} from "./sync-selection";
import { planTargetedRemoteRefs, planTargetedReviewedFetch } from "./bulk-targeted-fetch";
import type { BulkSyncRepoInput } from "./bulk-sync";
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

it("auto-selects bounded current-user (and tracked bot) open-PR branches per profile, handles fork remotes, and skips unrelated authors or absent refs", () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`
      INSERT INTO profiles (id, name, email) VALUES ('p','One','a@test.invalid'), ('q','Two','b@test.invalid');
      INSERT INTO repos (id, profile_id, name, path) VALUES ('a','p','app','/a'), ('b','q','other','/b');
      INSERT INTO repo_open_pr_state (repo_id, forge_repo, remote, fetched_at, truncated) VALUES
        ('a', 'github.com/org/app', 'upstream', 1000, 0),
        ('a', 'github.com/me/app', 'origin', 1000, 0),
        ('b', 'github.com/org/other', 'origin', 1000, 0);
      INSERT INTO tracked_branches VALUES ('a', 'upstream', 'already-watched');
      INSERT INTO repo_open_pr (
        repo_id, forge_repo, head_forge_repo, number, url, title, state, host, repo_path, head_ref, author, updated_at
      ) VALUES
        -- Same-repo PR by current user (mixed case login)
        ('a', 'github.com/org/app', NULL, 10, 'https://github.com/org/app/pull/10', 'My PR', 'open', 'GitHub.com', 'org/app', 'codex/my-branch', 'MeUser', 500),
        -- Same-repo PR by a tracked bot persona
        ('a', 'github.com/org/app', NULL, 11, 'https://github.com/org/app/pull/11', 'Bot PR', 'open', 'github.com', 'org/app', 'bot/auto-fix', 'my-bot', 400),
        -- Fork PR by current user whose head_forge_repo matches local 'origin' remote
        ('a', 'github.com/org/app', 'github.com/me/app', 12, 'https://github.com/org/app/pull/12', 'Fork PR', 'open', 'github.com', 'org/app', 'feat/from-fork', 'meuser', 600),
        -- Fork PR from an unconfigured fork (no matching local remote -> must skip)
        ('a', 'github.com/org/app', 'github.com/stranger/app', 13, 'https://github.com/org/app/pull/13', 'Unknown fork', 'open', 'github.com', 'org/app', 'feat/unconfigured', 'meuser', 700),
        -- Already explicitly watched -> deduplicated out of authored
        ('a', 'github.com/org/app', NULL, 14, 'https://github.com/org/app/pull/14', 'Watched', 'open', 'github.com', 'org/app', 'already-watched', 'meuser', 800),
        -- Unrelated user's PR -> must NEVER be auto-selected
        ('a', 'github.com/org/app', NULL, 15, 'https://github.com/org/app/pull/15', 'Someone else', 'open', 'github.com', 'org/app', 'other/branch', 'someone-else', 900),
        -- Closed/merged PR -> must not be selected
        ('a', 'github.com/org/app', NULL, 16, 'https://github.com/org/app/pull/16', 'Merged', 'merged', 'github.com', 'org/app', 'old/merged', 'meuser', 950),
        -- Other profile's repo with same user -> isolated by profileId
        ('b', 'github.com/org/other', NULL, 20, 'https://github.com/org/other/pull/20', 'Profile Q PR', 'open', 'github.com', 'org/other', 'q/branch', 'meuser', 999);
    `);

    const authorsForHost = (host: string) =>
      host === "github.com" ? ["meuser", "my-bot"] : [];
    const repoA: BulkSyncRepoInput = { id: "a", path: "/a", name: "app", worktrees: [] };
    const repoB: BulkSyncRepoInput = { id: "b", path: "/b", name: "other", worktrees: [] };
    loadBranchSelections(db, "p", [repoA, repoB], Date.now(), false, authorsForHost);

    expect(repoA.selection?.tracked).toEqual([{ remote: "upstream", branch: "already-watched" }]);
    expect(repoA.selection?.authored).toEqual([
      { remote: "origin", branch: "feat/from-fork" },
      { remote: "upstream", branch: "codex/my-branch" },
      { remote: "upstream", branch: "bot/auto-fix" }
    ]);
    // Profile Q's repo must stay untouched when loading profile P.
    expect(repoB.selection?.authored).toBeUndefined();

    // Verify planTargetedRemoteRefs batches authored branches, respects knownAbsentRefs,
    // and does NOT enroll idle worktrees in fast-forward pulls.
    const remotes = ["origin", "upstream"].map(name => ({
      name, skipFetchAll: false, configError: false, standardMapping: true, noTags: true,
      fetchUrl: `https://github.com/${name === "origin" ? "me" : "org"}/app.git`, pushUrls: []
    }));
    const snapshot: BulkSyncSnapshot = {
      path: "/a",
      remotes,
      refs: new Map(),
      checkouts: new Map([
        ["/a/wt-idle", {
          path: "/a/wt-idle", oid: "abc", name: "refs/heads/codex/my-branch",
          remote: "upstream", remoteRef: "refs/heads/codex/my-branch",
          upstream: "refs/remotes/upstream/codex/my-branch", track: "", symbolic: ""
        }]
      ]),
      checkoutDependent: false,
      configuration: "[]"
    };
    const selectedPaths = new Set<string>();
    const watchOnlyPaths = new Set<string>();
    const knownAbsentRefs = new Map<string, ReadonlySet<string>>([
      ["upstream", new Set(["refs/heads/bot/auto-fix"])]
    ]);
    const plans = planTargetedRemoteRefs(snapshot, {
      selection: repoA.selection!,
      selectedPaths,
      watchOnlyPaths,
      knownAbsentRefs
    });
    expect(plans.get("origin")).toEqual({
      kind: "targeted",
      refs: [{ source: "refs/heads/feat/from-fork", destination: "refs/remotes/origin/feat/from-fork" }]
    });
    expect(plans.get("upstream")).toEqual({
      kind: "targeted",
      refs: [
        { source: "refs/heads/already-watched", destination: "refs/remotes/upstream/already-watched" },
        { source: "refs/heads/codex/my-branch", destination: "refs/remotes/upstream/codex/my-branch" }
      ]
    });
    // Idle checkout on an authored (not watched) branch is NOT enrolled in Pull fast-forward.
    expect(selectedPaths.size).toBe(0);
    expect(watchOnlyPaths.size).toBe(0);
  } finally {
    db.close();
  }
});

it("resolveAuthoredPrBranches enforces per-repo cap and author filtering under arbitrary PR sets", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          repoId: fc.constantFrom("repo-1", "repo-2"),
          author: fc.constantFrom("alice", "ALICE", "alice-bot", "bob", "charlie"),
          branchIndex: fc.integer({ min: 1, max: 60 })
        }),
        { minLength: 10, maxLength: 120 }
      ),
      (entries) => {
        const rows = entries.map((entry) => ({
          id: entry.repoId,
          host: "github.com",
          author: entry.author,
          headRef: `feat/branch-${entry.branchIndex}`,
          remote: "origin",
          headForgeRepo: null,
          headRemote: null
        }));
        const resolved = resolveAuthoredPrBranches(rows, () => ["alice", "alice-bot"]);
        for (const [repoId, list] of resolved) {
          expect(list.length).toBeLessThanOrEqual(MAX_AUTHORED_BRANCHES_PER_REPO);
          const unique = new Set(list.map((b) => `${b.remote}\0${b.branch}`));
          expect(unique.size).toBe(list.length);
          for (const item of list) {
            const matched = entries.some(
              (entry) =>
                entry.repoId === repoId &&
                `feat/branch-${entry.branchIndex}` === item.branch &&
                (entry.author.toLowerCase() === "alice" ||
                  entry.author.toLowerCase() === "alice-bot")
            );
            expect(matched).toBe(true);
          }
        }
      }
    ),
    { numRuns: 50 }
  );
});

it("authored PR branches never clobber a required Pull upstream or explicit watch on destination collision", () => {
  const remotes = [
    {
      name: "origin",
      skipFetchAll: false,
      configError: false,
      standardMapping: true,
      noTags: true,
      fetchUrl: "https://github.com/me/app.git",
      pushUrls: []
    },
    {
      name: "mirror",
      skipFetchAll: false,
      configError: false,
      standardMapping: false,
      fetchSpecs: ["+refs/heads/*:refs/remotes/origin/*"],
      noTags: true,
      fetchUrl: "https://github.com/org/app.git",
      pushUrls: []
    }
  ];
  const snapshot: BulkSyncSnapshot = {
    path: "/a",
    remotes,
    refs: new Map(),
    checkouts: new Map([
      [
        "/a/wt-main",
        {
          path: "/a/wt-main",
          oid: "aaa",
          name: "refs/heads/main",
          remote: "origin",
          remoteRef: "refs/heads/main",
          upstream: "refs/remotes/origin/main",
          track: "",
          symbolic: ""
        }
      ]
    ]),
    checkoutDependent: false,
    configuration: "[]"
  };
  const selection: BranchSelection = {
    tracked: [{ remote: "origin", branch: "watched-branch" }],
    // Both authored PR branches on `mirror` map to the SAME destinations under `refs/remotes/origin/*`!
    authored: [
      { remote: "mirror", branch: "main" },
      { remote: "mirror", branch: "watched-branch" },
      { remote: "mirror", branch: "unique-authored" }
    ],
    activity: new Map()
  };
  const plans = planTargetedRemoteRefs(snapshot, {
    selection,
    required: { remote: "origin", source: "refs/heads/main" }
  });
  const originPlan = plans.get("origin");
  expect(originPlan?.kind).toBe("targeted");
  if (originPlan?.kind === "targeted") {
    expect(originPlan.refs.map((r) => r.source)).toEqual([
      "refs/heads/main",
      "refs/heads/watched-branch"
    ]);
  }
  const mirrorPlan = plans.get("mirror");
  expect(mirrorPlan?.kind).toBe("targeted");
  if (mirrorPlan?.kind === "targeted") {
    expect(mirrorPlan.refs.map((r) => r.source)).toEqual(["refs/heads/unique-authored"]);
  }
});
