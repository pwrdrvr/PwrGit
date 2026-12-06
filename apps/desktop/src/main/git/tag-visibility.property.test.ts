import fc from "fast-check";
import type { RemoteTagMode } from "@pwrgit/shared";
import { afterAll, describe, expect, it } from "vitest";
import { openDatabase, type DB } from "../persistence/db";
import { TagSourceStore, type ListedTag } from "./tag-sources";
import { hiddenRemoteTags, noteMovedOn, readTagVisibility, writeTagVisibility } from "./tag-visibility";

/*
 * Properties and a model for tag-visibility.ts
 * (docs/property-model-oracle-testing.md). The real-git oracle, through the
 * handlers, is hidden-tags.git.test.ts.
 *
 * Rules (design: Upstream Tags After Moving On, turns 1c and 4a):
 *  - a local tag is hidden for remote R exactly when the publisher's listing
 *    exists and lacks the name, and R (a hiding remote, not the publisher,
 *    listed) lists the name at the local tag's object;
 *  - a setting the user picked is never replaced by the moved-on answer, and
 *    changing that answer back ends only a hide the answer made.
 */

const NAMES = ["v0.27.1", "v1.0.0", "v1.5.0", "mine", "nightly"];
const IDS = ["a", "b", "c"].map((c) => c.repeat(40));
const REMOTES = ["origin", "upstream", "mirror"];

const listing = fc
  .uniqueArray(fc.record({ name: fc.constantFrom(...NAMES), objectId: fc.constantFrom(...IDS) }), {
    selector: (tag) => tag.name
  })
  .map((tags) => new Map(tags.map((tag) => [tag.name, tag])));
const maybeListing = fc.option(listing, { nil: null });
const localTags = fc.uniqueArray(
  fc.record({ name: fc.constantFrom(...NAMES), objectId: fc.constantFrom(...IDS) }),
  { selector: (tag) => tag.name }
);

/** The rule, written out per tag and independently of the implementation. */
function oracle(
  tag: { name: string; objectId: string },
  publisher: string | null,
  published: Map<string, { objectId: string }> | null,
  hiding: [string, Map<string, { objectId: string }> | null][]
): string | undefined {
  if (published === null) return undefined;
  if (published.has(tag.name)) return undefined;
  for (const [remote, listed] of hiding) {
    if (remote === publisher || listed === null) continue;
    if (listed.get(tag.name)?.objectId === tag.objectId) return remote;
  }
  return undefined;
}

describe("which local tags are a hidden remote's", () => {
  it("hides exactly the tags the rule names, each for the first matching remote", () => {
    fc.assert(
      fc.property(
        localTags,
        fc.option(fc.constantFrom(...REMOTES), { nil: null }),
        maybeListing,
        fc.uniqueArray(fc.tuple(fc.constantFrom(...REMOTES), maybeListing), { selector: ([remote]) => remote }),
        (local, publisher, published, hiding) => {
          const hidden = hiddenRemoteTags(local, publisher, published, new Map(hiding));
          for (const tag of local) {
            expect(hidden.get(tag.name), tag.name).toBe(oracle(tag, publisher, published, hiding));
          }
          // Nothing that is not a local tag is ever reported.
          for (const name of hidden.keys()) expect(local.some((tag) => tag.name === name)).toBe(true);
        }
      )
    );
  });

  it("hides nothing until the publisher has a successful listing", () => {
    fc.assert(
      fc.property(localTags, listing, (local, upstream) => {
        expect(hiddenRemoteTags(local, "origin", null, new Map([["upstream", upstream]])).size).toBe(0);
      })
    );
  });

  it("never hides a tag the publisher lists, whatever object either side has", () => {
    fc.assert(
      fc.property(localTags, listing, listing, (local, origin, upstream) => {
        const hidden = hiddenRemoteTags(local, "origin", origin, new Map([["upstream", upstream]]));
        for (const name of origin.keys()) expect(hidden.has(name)).toBe(false);
      })
    );
  });
});

/*
 * The stored setting as a model: random sequences of the user's picks and
 * the moved-on answer, on two repositories in two profiles. The model is the
 * contract table (turn 4a); the other repository never changes.
 */
type Step =
  | { kind: "pick"; repo: "r1" | "r2"; remote: string; mode: RemoteTagMode }
  | { kind: "movedOn"; repo: "r1" | "r2"; remote: string; movedOn: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("pick" as const),
    repo: fc.constantFrom("r1" as const, "r2" as const),
    remote: fc.constantFrom("upstream", "mirror"),
    mode: fc.constantFrom<RemoteTagMode>("show", "hide", "skip")
  }),
  fc.record({
    kind: fc.constant("movedOn" as const),
    repo: fc.constantFrom("r1" as const, "r2" as const),
    remote: fc.constantFrom("upstream", "mirror"),
    movedOn: fc.boolean()
  })
);

const dbs: DB[] = [];
afterAll(() => {
  for (const db of dbs) db.close();
});

function database(): DB {
  const db = openDatabase(":memory:");
  dbs.push(db);
  db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p1', 'P', 'p@example.com')").run();
  db.prepare("INSERT INTO profiles (id, name, email) VALUES ('p2', 'Other', 'other@example.com')").run();
  // Same name and remotes in another profile: settings are per repository.
  db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r1', 'p1', 'PwrDisk', '/a/PwrDisk')").run();
  db.prepare("INSERT INTO repos (id, profile_id, name, path) VALUES ('r2', 'p2', 'PwrDisk', '/b/PwrDisk')").run();
  return db;
}

describe("the stored setting", () => {
  it("follows the contract through any sequence of picks and moved-on answers", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 12 }), (steps) => {
        const db = database();
        type Setting = { mode: RemoteTagMode; auto: boolean };
        const model = new Map<string, Setting>();
        const key = (repo: string, remote: string) => `${repo}\0${remote}`;
        for (const s of steps) {
          const k = key(s.repo, s.remote);
          if (s.kind === "pick") {
            writeTagVisibility(db, s.repo, s.remote, { mode: s.mode, auto: false, tagOptSetByPwrGit: false });
            model.set(k, { mode: s.mode, auto: false });
          } else {
            const before = model.get(k);
            const changed = noteMovedOn(db, s.repo, s.remote, s.movedOn);
            if (s.movedOn && before === undefined) model.set(k, { mode: "hide", auto: true });
            if (!s.movedOn && before?.auto === true) model.delete(k);
            expect(changed).toBe(JSON.stringify(before) !== JSON.stringify(model.get(k)));
          }
          for (const repo of ["r1", "r2"]) {
            const stored = readTagVisibility(db, repo);
            const expected = [...model]
              .filter(([k2]) => k2.startsWith(`${repo}\0`))
              .map(([k2, v]) => [k2.slice(repo.length + 1), v] as const);
            expect(
              new Map([...stored].map(([remote, v]) => [remote, { mode: v.mode, auto: v.auto }])),
              repo
            ).toEqual(new Map(expected));
          }
        }
      })
    );
  });
});

describe("the store", () => {
  const tag = (name: string, objectId: string): ListedTag => ({ name, objectId, targetId: objectId, annotated: false });
  const [A, B, C] = IDS as [string, string, string];

  it("reads hidden tags per repository, only while a remote is hiding", () => {
    const db = database();
    const store = new TagSourceStore(db);
    for (const repo of ["r1", "r2"]) {
      store.recordListing(repo, "origin", "/o.git", [tag("v0.27.1", A)], 1);
      store.recordListing(repo, "upstream", "/u.git", [tag("v1.5.0", A), tag("v1.0.0", B)], 1);
    }
    const local = [
      { name: "v0.27.1", objectId: A },
      { name: "v1.5.0", objectId: A },
      { name: "v1.0.0", objectId: A } // a different object than upstream's
    ];
    const remotes = ["origin", "upstream"];
    expect(store.hidden("r1", remotes, local).size).toBe(0);
    writeTagVisibility(db, "r1", "upstream", { mode: "hide", auto: false, tagOptSetByPwrGit: false });
    expect([...store.hidden("r1", remotes, local)]).toEqual([["v1.5.0", "upstream"]]);
    // The other profile's repository, same names and listings, is untouched.
    expect(store.hidden("r2", remotes, local).size).toBe(0);
    // A remote that is no longer configured hides nothing.
    expect(store.hidden("r1", ["origin"], local).size).toBe(0);
    // The publisher cannot be hidden.
    writeTagVisibility(db, "r1", "origin", { mode: "hide", auto: false, tagOptSetByPwrGit: false });
    expect([...store.hidden("r1", remotes, local)]).toEqual([["v1.5.0", "upstream"]]);
  });

  it("asks for a hidden remote's listing when it is missing, old, or cannot explain a new tag", () => {
    const db = database();
    const store = new TagSourceStore(db);
    const remotes = ["origin", "upstream"];
    writeTagVisibility(db, "r1", "upstream", { mode: "hide", auto: true, tagOptSetByPwrGit: false });
    store.recordListing("r1", "origin", "/o.git", [tag("v0.27.1", A)], 1_000);
    const local = [{ name: "v0.27.1", objectId: A }, { name: "v1.5.0", objectId: A }];
    expect(store.hiddenListingsDue("r1", remotes, local, 1_000, 500)).toEqual(["upstream"]);
    store.recordListing("r1", "upstream", "/u.git", [tag("v1.5.0", A)], 1_000);
    expect(store.hiddenListingsDue("r1", remotes, local, 1_100, 500)).toEqual([]);
    // A fetch brought v1.6.0: neither listing explains it yet.
    expect(store.hiddenListingsDue("r1", remotes, [...local, { name: "v1.6.0", objectId: B }], 1_100, 500))
      .toEqual(["upstream"]);
    expect(store.hiddenListingsDue("r1", remotes, local, 2_000, 500)).toEqual(["upstream"]);
    // Nothing is due for a repository that hides nothing.
    expect(store.hiddenListingsDue("r2", remotes, local, 2_000, 500)).toEqual([]);
  });

  // Review of #740: the user's own unpublished tags are missing from every
  // listing, and listed the hidden remote on every Tags-tab open and Fetch.
  // Then a fix that remembered a name when it was *asked about* left a tag
  // the hidden remote had just brought visible until the TTL whenever that
  // listing did not run (paused for the user's operation, or backed off).
  //
  // Model: within the TTL, a listing is due exactly when some local tag that
  // neither listing explains first appeared after the hidden remote's last
  // listing. So every name gets one listing that landed after it arrived, and
  // no more.
  type Step = { own: string[]; upstream: string[]; lands: boolean };
  const step = fc.record({
    // The user's own tags present at this call.
    own: fc.subarray(["wip-1", "wip-2", "wip-3"]),
    // Tags the hidden remote publishes at this call (a fetch brings them).
    upstream: fc.subarray(["v1.5.0", "v1.6.0"]),
    // Whether a due listing runs and lands (paused, backed off or failed if not).
    lands: fc.boolean()
  });

  function replayDue(steps: Step[]): void {
    const db = database();
    const store = new TagSourceStore(db);
    const remotes = ["origin", "upstream"];
    writeTagVisibility(db, "r1", "upstream", { mode: "hide", auto: true, tagOptSetByPwrGit: false });
    store.recordListing("r1", "origin", "/o.git", [tag("v0.27.1", A)], 1_000);
    store.recordListing("r1", "upstream", "/u.git", [], 1_000);
    let listedAt = 1_000;
    let listed = new Set<string>();
    const firstSeen = new Map<string, number>();
    let now = 1_000;
    for (const { own, upstream, lands } of steps) {
      now += 1;
      const names = [...own, ...upstream];
      const local = [{ name: "v0.27.1", objectId: A }, ...names.map((name) => ({ name, objectId: C }))];
      const misses = names.filter((name) => !listed.has(name));
      for (const name of [...firstSeen.keys()]) if (!misses.includes(name)) firstSeen.delete(name);
      for (const name of misses) if (!firstSeen.has(name)) firstSeen.set(name, now);
      const expected = misses.some((name) => firstSeen.get(name)! > listedAt);
      const due = store.hiddenListingsDue("r1", remotes, local, now, 1_000_000).length > 0;
      expect(due, `call at ${now}: misses ${misses.join(",")}, listed at ${listedAt}`).toBe(expected);
      if (due && lands) {
        listedAt = now;
        listed = new Set(upstream);
        store.recordListing("r1", "upstream", "/u.git", upstream.map((name) => tag(name, C)), now);
      }
    }
  }

  it("lists a hidden remote exactly when an unexplained tag arrived after its last listing", () => {
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), replayDue));
  });

  it("asks again after a listing that did not run", () => {
    // Shrunk: v1.6.0 arrives, the listing is paused, and it must still be due.
    replayDue([
      { own: [], upstream: ["v1.6.0"], lands: false },
      { own: [], upstream: ["v1.6.0"], lands: true },
      { own: [], upstream: ["v1.6.0"], lands: true }
    ]);
  });

  it("lists once for the user's own tag, not on every call", () => {
    replayDue([
      { own: ["wip-1"], upstream: [], lands: true },
      { own: ["wip-1"], upstream: [], lands: true },
      { own: ["wip-1"], upstream: [], lands: true }
    ]);
  });
});
