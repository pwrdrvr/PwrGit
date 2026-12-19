import fc from "fast-check";
import { expect, it } from "vitest";
import { duplicateCheckouts, type RootedRepo } from "./duplicate-checkouts";

// Rule: two repositories are checkouts of one project exactly when they share
// a root commit, and the one-pass grouping says so for every repository. The
// oracle is the obvious quadratic comparison of every pair.

const repos = fc.uniqueArray(
  fc.record({
    id: fc.stringMatching(/^[a-f0-9]{6}$/),
    rootCommit: fc.option(fc.constantFrom("r1", "r2", "r3", ""), { nil: undefined })
  }),
  { selector: (repo) => repo.id, maxLength: 24 }
);

function oracle(list: readonly RootedRepo[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const a of list) {
    const others = list.filter((b) => b.id !== a.id && a.rootCommit && a.rootCommit === b.rootCommit).map((b) => b.id);
    if (others.length > 0) out.set(a.id, others);
  }
  return out;
}

it("pairs exactly the repositories that share a root", () => {
  fc.assert(fc.property(repos, (list) => {
    const got = duplicateCheckouts(list);
    expect(Object.fromEntries([...got].map(([id, others]) => [id, [...others]]))).toEqual(Object.fromEntries(oracle(list)));
  }));
});

it("keeps an unchanged group's array when something else changes", () => {
  fc.assert(fc.property(repos, fc.nat(), (list, pick) => {
    const before = duplicateCheckouts(list);
    if (list.length === 0) return;
    // Change one repository that is in no group into one with a fresh root.
    const loner = list.find((repo) => !before.has(repo.id));
    const next = loner === undefined
      ? list
      : list.map((repo) => (repo.id === loner.id ? { ...repo, rootCommit: `fresh-${pick}` } : repo));
    const after = duplicateCheckouts(next, before);
    for (const [id, others] of after) expect(others).toBe(before.get(id));
  }));
});
